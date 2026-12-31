import { createHash, randomUUID } from "node:crypto";
import { Router, type Request, type Response } from "express";
import multer from "multer";
import { z } from "zod";
import { and, asc, desc, eq, gte, inArray, isNull, lt, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  agents,
  createDbFromPostgresClient,
  documents,
  executionWorkspaces,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  issueDocuments,
  issueExecutionDecisions,
  issueRelations,
  issues as issueRows,
  issueWorkProducts,
  pipelineCaseIssueLinks,
  pipelineCases,
  pipelineStages,
  pipelines,
  projectWorkspaces,
} from "@paperclipai/db";
import {
  addIssueCommentSchema,
  acceptIssueThreadInteractionSchema,
  attachmentArtifactWorkProductMetadataSchema,
  acknowledgeIssueThreadInteractionOutcomeSchema,
  cancelIssueThreadInteractionSchema,
  companySearchExtractQuerySchema,
  companySearchQuerySchema,
  createIssueAttachmentMetadataSchema,
  createIssueThreadInteractionSchema,
  unrecognizedInteractionPayloadKeys,
  extractMentionBindingReport,
  createIssueWorkProductSchema,
  workProductExternalIdLookupQuerySchema,
  canonicalizeWorkProductExternalIdForWrite,
  workProductExternalIdMatchMode,
  createIssueLabelSchema,
  createAcceptedPlanDecompositionSchema,
  checkoutIssueSchema,
  createDocumentAnnotationCommentSchema,
  createDocumentAnnotationThreadSchema,
  createChildIssueSchema,
  createIssueSchema,
  resolveCreateIssueStatusDefault,
  resolveIssueRecoveryActionSchema,
  ISSUE_RECOVERY_ACTION_RESOLVE_ROUTE,
  isContradictedRestoredClaim,
  deriveRecordedResolveOutcome,
  feedbackTargetTypeSchema,
  feedbackTraceStatusSchema,
  feedbackVoteValueSchema,
  upsertIssueFeedbackVoteSchema,
  upsertIssueWatchdogSchema,
  issueExecutionMonitorPolicySchema,
  linkIssueApprovalSchema,
  issueDocumentKeySchema,
  ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY,
  ISSUE_RECOVERY_ACTION_KIND_IS_WAKE_PATH_RESTORATION,
  ISSUE_STATUS_ADJUDICATION_DOCUMENT_KEY,
  ISSUE_WATCHDOG_DISCOVERY_KINDS,
  TASK_WATCHDOG_PRODUCT_BUG_ORIGIN_KIND,
  rejectIssueThreadInteractionSchema,
  restoreIssueDocumentRevisionSchema,
  respondIssueThreadInteractionSchema,
  submitIssueThreadInteractionVerdictsSchema,
  updateIssueWorkProductSchema,
  updateDocumentAnnotationThreadSchema,
  upsertIssueDocumentSchema,
  updateIssueSchema,
  getClosedIsolatedExecutionWorkspaceMessage,
  isClosedIsolatedExecutionWorkspace,
  isExecutionWorkspaceDetachPatch,
  isAgentStatusInvokable,
  isUuidLike,
  normalizeIssueIdentifier as normalizeIssueReferenceIdentifier,
  type CompactIssue,
  type CompanySearchExtractQuery,
  type CompanySearchExtractResponse,
  type CompanySearchQuery,
  type CompanySearchResponse,
  type ExecutionWorkspace,
  type IssueBlockerDiagnosticFlag,
  type IssueBlockerDiagnosticIssueSummary,
  type IssueBlockerDiagnosticNode,
  type IssueBlockerDiagnosticsReadiness,
  type IssueBlockerDiagnosticsResponse,
  type IssueSubtreeDiagnosticEdge,
  type IssueSubtreeDiagnosticNode,
  type IssueSubtreeDiagnosticsResponse,
  type IssueWakeDiagnosticActivityRecord,
  type IssueWakeDiagnosticEvent,
  type IssueWakeDiagnosticWakeFailureClass,
  type IssueWakeDiagnosticWakeRequest,
  type IssueWakeDiagnosticsResponse,
  type IssueRelationIssueSummary,
  type IssueRecoveryActionKind,
  type IssueWatchdogDiscoveryKind,
  type ProjectWorkspace,
  type SourceTrustMetadata,
  type SuccessfulRunHandoffState,
  type WorkspaceRuntimeService,
} from "@paperclipai/shared";
import {
  findIssueDuplicateCandidates,
  type IssueDuplicateDocument,
} from "@paperclipai/shared/issue-duplicate-matcher";
import { trackAgentTaskCompleted } from "@paperclipai/shared/telemetry";
import { getTelemetryClient } from "../telemetry.js";
import type { StorageService } from "../storage/types.js";
import { validate } from "../middleware/validate.js";
import { redactSensitive } from "../middleware/redact-sensitive.js";
import {
  ISSUE_DUPLICATE_CANDIDATE_LOOKUP_OUTCOMES,
  recordIssueDuplicateCandidateLookup,
  recordUnrecognizedInteractionPayloadKeys,
  type IssueDuplicateCandidateLookupOutcome,
} from "../services/metrics.js";
import { findPgError, STATEMENT_TIMEOUT_SQLSTATE } from "../lib/db-retry.js";
import * as serviceIndex from "../services/index.js";
import {
  accessService,
  agentService,
  companySkillService,
  companyService,
  companySearchService,
  executionWorkspaceService,
  goalService,
  heartbeatService,
  issueApprovalService,
  issueRecoveryActionService,
  issueThreadInteractionService,
  inboxAgentPolicyService,
  ISSUE_LIST_DEFAULT_LIMIT,
  ISSUE_LIST_MAX_LIMIT,
  OPEN_ISSUE_STATUSES,
  issueReferenceService,
  issueService,
  type IssueFilters,
  clampIssueListLimit,
  documentService,
  documentAnnotationService,
  logActivity,
  type ActivityPublish,
  projectService,
  routineService,
  workProductService,
} from "../services/index.js";
import { buildPlanReviewContext } from "../services/plan-review-context.js";
import {
  hydrateSuccessfulRunHandoffLiveness,
  resolveSuccessfulRunHandoffForTerminalIssues,
  resolveSuccessfulRunHandoffForLaterContinuation,
} from "../services/successful-run-handoff-state.js";
import {
  TASK_WATCHDOG_ORIGIN_KIND,
  resolveTaskWatchdogMutationScope,
  taskWatchdogScopeAllowsIssueMutation,
} from "../services/task-watchdog-scope.js";
import type { TaskWatchdogServiceDeps, taskWatchdogService } from "../services/task-watchdogs.js";
import { logger } from "../middleware/logger.js";
import { urlForLog } from "../middleware/http-log-policy.js";
import { badRequest, conflict, forbidden, HttpError, notFound, unauthorized, unprocessable } from "../errors.js";
import { actorCanReadAgentConfig, assertBoard, assertCompanyAccess, getAccessibleResource, getActorInfo, hasCompanyAccess } from "./authz.js";
import { assertNoAgentIssueHostControlledMutation } from "./workspace-command-authz.js";
import { shouldWakeAssigneeOnCheckout } from "./issues-checkout-wakeup.js";
import {
  executionWorkspaceIdentity,
  publicExecutionWorkspace,
  publicIssueExecutionWorkspaceSettings,
  publicProjectExecutionWorkspacePolicy,
  publicProjectManagedByPlugin,
  publicProjects,
  publicProjectWorkspace,
  resolveWorkspaceRuntimeViewer,
  type ExecutionWorkspaceIdentity,
  type WorkspaceRuntimeViewer,
} from "./workspace-response.js";
import {
  isInlineAttachmentContentType,
  normalizeIssueAttachmentMaxBytes,
  normalizeContentType,
  SVG_CONTENT_TYPE,
} from "../attachment-types.js";
import { queueIssueAssignmentWakeup } from "../services/issue-assignment-wakeup.js";
import {
  isDeliberateParkActive,
  isIssueParkExpiryWakeStatus,
} from "../services/issue-park-expiry.js";
import { incrementBlockerResolvedWakeMetric } from "../services/blocker-resolved-wake-metrics.js";
import {
  ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
  buildIssueBlockersResolvedWakeIdempotencyKey,
  findExistingIssueBlockersResolvedWake,
} from "../services/issue-dependency-wakeups.js";
import { locklessDeferredWakeDisposition } from "../services/deferred-wake-reopen.js";
import { assertEnvironmentSelectionForCompany } from "./environment-selection.js";
import { executionWorkspaceService as executionWorkspaceServiceDirect } from "../services/execution-workspaces.js";
import { decisionTrainingService } from "../services/decision-training.js";
import { feedbackService } from "../services/feedback.js";
import { pullRequestOwnershipRelation } from "../services/pull-request-work-products.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  ISSUE_LIST_APPLIED_LIMIT_HEADER,
  ISSUE_LIST_TRUNCATED_HEADER,
  issueListProbeLimit,
  parseOffsetParam,
  parseUnsupportedPaginationParams,
  parseUnsupportedTimeFilterParams,
  resolveIssueListTruncation,
} from "../lib/issue-list-query.js";
import { readAcceptedPlanConfirmationTarget } from "../services/issues.js";
import { issueEfficiencyService } from "../services/issue-efficiency.js";
import {
  ISSUE_BLOCKER_DIAGNOSTICS_MAX_BLOCKERS,
  ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS,
  ISSUE_WAKE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS,
  ISSUE_WAKE_DIAGNOSTICS_MAX_WAKE_REQUESTS,
  ISSUE_WAKE_DIAGNOSTICS_STATEMENT_TIMEOUT_MS,
  listBlockedDependentIssueIds,
  recomputeBlockedIssuesStatusIfReady,
} from "../services/issues.js";
import {
  authorizationBoundaryLabel,
  authorizationDeniedDetails,
  commentAuthorCanGrantIssueMention,
  getActiveCompanyMembership,
} from "../services/authorization.js";
import { findWakeIdempotencyReceipt } from "../services/wake-idempotency.js";
import { environmentService } from "../services/environments.js";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import {
  maskWorkspaceRuntimeForRead,
  maskWorkspaceRuntimeTextForRead,
  redactEventPayload,
  redactSensitiveText,
} from "../redaction.js";
import {
  createCompanySearchRateLimiter,
  type CompanySearchRateLimiter,
} from "../services/company-search-rate-limit.js";
import {
  applyIssueExecutionPolicyTransition,
  applyIssueMonitorPolicyTransition,
  isMonitorNextCheckAtLive,
  mergeIssueExecutionPolicyMonitor,
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
  redactIssueMonitorExternalRef,
  setIssueExecutionPolicyMonitorScheduledBy,
  stripMonitorFromExecutionPolicy,
  type IssueMonitorConvergence,
} from "../services/issue-execution-policy.js";
import { monitorConvergenceComment } from "../services/issue-monitor-convergence-message.js";
import type { IssueUnblockOwner } from "../services/issue-monitor-convergence-message.js";
import { parseIssueExecutionWorkspaceSettings } from "../services/execution-workspace-policy.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import {
  buildPromotedSourceTrust,
  isLowTrustQuarantined,
  redactQuarantinedBodyForHigherTrust,
  resolveActorSourceTrustForIssue,
  sanitizeQuarantinedCommentForHigherTrust,
} from "../services/source-trust.js";
import {
  LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH,
  resolveCoreTrustPreset,
  type TrustPresetResolution,
} from "../services/trust-preset-resolver.js";
import { externalObjectService } from "../services/external-objects.js";
import {
  isPlanningOnlyRecoveryContextSnapshot,
  isStatusOnlyRecoveryContextSnapshot,
  statusOnlyEscalationSourceIssueId,
  STATUS_ONLY_RECOVERY_RESUME_GUIDANCE,
  statusOnlyMonitorArmResumeGuidance,
} from "../services/recovery/model-profile-hint.js";
import {
  enqueueCommentEffects,
  getEffectResult,
  hasCommentEffects,
  processCommentEffects,
  WAKE_HELD_PREFIX,
  type CommentEffectIntent,
  type CommentEffectRow,
} from "../services/issue-comment-effects.js";
import {
  evaluateAgentIssueApprovalLinkAuthorization,
  type IssueApprovalLinkAuthorizationIssue,
  type IssueApprovalLinkSubject,
} from "./issue-approval-link-authorization.js";

export const ISSUE_CREATE_DUPLICATE_CANDIDATE_WINDOW_DAYS = 30;
export const ISSUE_CREATE_DUPLICATE_CANDIDATE_ROW_CAP = 200;
export const ISSUE_CREATE_DUPLICATE_CANDIDATE_SCAN_CAP = 1_000;
export const ISSUE_CREATE_DUPLICATE_CANDIDATE_TIMEOUT_MS = 500;
export const ISSUE_CREATE_DUPLICATE_CANDIDATE_ACTIVITY_TIMEOUT_MS = 1_000;
export const ISSUE_CREATE_DUPLICATE_CANDIDATE_LATENCY_BUDGET_MS = 1_000;

type CreateIssueDuplicateCandidate = {
  identifier: string;
  title: string;
  score: number;
};

type CreateIssueDuplicateCandidateRow = IssueDuplicateDocument & {
  companyId: string;
  projectId: string | null;
  parentId: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  createdByAgentId: string | null;
  status: string;
  originKind: string | null;
  originId: string | null;
  createdAt: Date;
};

type CreateIssueDuplicateCandidateCorpusFilter = (
  rows: CreateIssueDuplicateCandidateRow[],
  signal?: AbortSignal,
  scopedDb?: Db,
) => Promise<CreateIssueDuplicateCandidateRow[]>;

type CreateIssueDuplicateCandidatePage = {
  corpus: Array<CreateIssueDuplicateCandidateRow & { createdAtMicros: string }>;
  readable: CreateIssueDuplicateCandidateRow[];
};

/**
 * Marks a rejection this module threw itself with the outcome it represents, so
 * {@link classifyIssueDuplicateCandidateLookupOutcome} does not have to
 * recognise it by message text. Both guards here fail with a plain `Error`
 * whose only distinguishing feature would otherwise be its wording, and that
 * wording is asserted by tests -- tagging keeps the classifier independent of
 * it.
 */
const DUPLICATE_CANDIDATE_LOOKUP_OUTCOME_TAG = "__issueDuplicateCandidateLookupOutcome";

function tagIssueDuplicateCandidateLookupOutcome<E extends Error>(
  err: E,
  outcome: IssueDuplicateCandidateLookupOutcome,
): E {
  return Object.assign(err, { [DUPLICATE_CANDIDATE_LOOKUP_OUTCOME_TAG]: outcome });
}

/**
 * Which {@link ISSUE_DUPLICATE_CANDIDATE_LOOKUP_METRIC} outcome a caught
 * duplicate-candidate failure represents.
 *
 * Walks the `cause` chain rather than inspecting only the top error: postgres.js
 * puts the cancel sqlstate on the rejection it raises, but drizzle's transaction
 * wrapper and {@link withReservedCreateIssueAdvisoryDb} can both re-wrap it, and
 * the existing `57014` coverage in `issue-create-deduplication-routes.test.ts`
 * finds it under `cause` for exactly that reason. Depth-bounded because a
 * `cause` chain can be cyclic.
 *
 * Anything unrecognised is `error`, never silently `ok` -- an unclassified
 * failure must not read as a successful scan on the degradation panel.
 */
export function classifyIssueDuplicateCandidateLookupOutcome(
  err: unknown,
): IssueDuplicateCandidateLookupOutcome {
  let node: unknown = err;
  for (let depth = 0; node !== null && typeof node === "object" && depth < 5; depth += 1) {
    const candidate = node as Record<string, unknown>;
    const tagged = candidate[DUPLICATE_CANDIDATE_LOOKUP_OUTCOME_TAG];
    if (
      typeof tagged === "string"
      && (ISSUE_DUPLICATE_CANDIDATE_LOOKUP_OUTCOMES as readonly string[]).includes(tagged)
    ) {
      return tagged as IssueDuplicateCandidateLookupOutcome;
    }
    if (candidate.code === STATEMENT_TIMEOUT_SQLSTATE) return "statement_timeout";
    node = candidate.cause;
  }
  return "error";
}

export function raceCreateIssueDuplicateCandidateLookup<T>(
  promise: Promise<T>,
  timeoutMs = ISSUE_CREATE_DUPLICATE_CANDIDATE_TIMEOUT_MS,
  onTimeout?: () => void,
  operation = "issue duplicate candidate lookup",
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(
      () => {
        onTimeout?.();
        reject(tagIssueDuplicateCandidateLookupOutcome(
          new Error(`${operation} timed out after ${timeoutMs}ms`),
          "deadline_exceeded",
        ));
      },
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export async function findCreateIssueDuplicateCandidates(
  db: Db,
  companyId: string,
  subject: IssueDuplicateDocument,
  filterCorpus?: CreateIssueDuplicateCandidateCorpusFilter,
  signal?: AbortSignal,
  statementTimeoutMs = ISSUE_CREATE_DUPLICATE_CANDIDATE_TIMEOUT_MS,
): Promise<CreateIssueDuplicateCandidate[]> {
  const cutoff = new Date(
    Date.now() - ISSUE_CREATE_DUPLICATE_CANDIDATE_WINDOW_DAYS * 24 * 60 * 60 * 1_000,
  );
  const visibleCorpus: CreateIssueDuplicateCandidateRow[] = [];
  let scannedRows = 0;
  let cursor: { createdAtMicros: string; id: string } | null = null;
  const createdAtMicros = sql<string>`(
    extract(epoch from ${issueRows.createdAt}) * 1000000
  )::numeric(20, 0)`;
  do {
    signal?.throwIfAborted();
    const cursorCondition: SQL | undefined = cursor
      ? or(
          lt(createdAtMicros, cursor.createdAtMicros),
          and(eq(createdAtMicros, cursor.createdAtMicros), lt(issueRows.id, cursor.id)),
        )
      : undefined;
    const page: CreateIssueDuplicateCandidatePage = await db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('statement_timeout', ${String(statementTimeoutMs)}, true)`);
      const corpus: CreateIssueDuplicateCandidatePage["corpus"] = await tx
        .select({
          id: issueRows.id,
          identifier: issueRows.identifier,
          title: issueRows.title,
          description: issueRows.description,
          companyId: issueRows.companyId,
          projectId: issueRows.projectId,
          parentId: issueRows.parentId,
          assigneeAgentId: issueRows.assigneeAgentId,
          assigneeUserId: issueRows.assigneeUserId,
          createdByAgentId: issueRows.createdByAgentId,
          status: issueRows.status,
          originKind: issueRows.originKind,
          originId: issueRows.originId,
          createdAt: issueRows.createdAt,
          createdAtMicros,
        })
        .from(issueRows)
        .where(and(
          eq(issueRows.companyId, companyId),
          isNull(issueRows.hiddenAt),
          gte(issueRows.createdAt, cutoff),
          notInArray(issueRows.id, [subject.id]),
          cursorCondition,
        ))
        .orderBy(desc(issueRows.createdAt), desc(issueRows.id))
        .limit(Math.min(
          ISSUE_CREATE_DUPLICATE_CANDIDATE_ROW_CAP,
          ISSUE_CREATE_DUPLICATE_CANDIDATE_SCAN_CAP - scannedRows,
        ));
      signal?.throwIfAborted();
      const readable = filterCorpus
        ? await filterCorpus(corpus, signal, tx as unknown as Db)
        : corpus;
      return { corpus, readable };
    });
    signal?.throwIfAborted();
    visibleCorpus.push(...page.readable);
    scannedRows += page.corpus.length;
    const lastRow = page.corpus.at(-1);
    cursor = lastRow ? { createdAtMicros: lastRow.createdAtMicros, id: lastRow.id } : null;
    if (!filterCorpus || page.corpus.length < ISSUE_CREATE_DUPLICATE_CANDIDATE_ROW_CAP) break;
  } while (
    visibleCorpus.length < ISSUE_CREATE_DUPLICATE_CANDIDATE_ROW_CAP
    && scannedRows < ISSUE_CREATE_DUPLICATE_CANDIDATE_SCAN_CAP
  );

  return findIssueDuplicateCandidates(
    subject,
    visibleCorpus.slice(0, ISSUE_CREATE_DUPLICATE_CANDIDATE_ROW_CAP),
  ).candidates.map((candidate) => ({
    identifier: candidate.identifier ?? candidate.id,
    title: candidate.title,
    score: candidate.score,
  }));
}

type ReservedPostgresSql = {
  begin?: (fn: (sql: ReservedPostgresSql) => unknown) => Promise<unknown>;
  release: () => void;
  options?: unknown;
  unsafe: (query: string) => PromiseLike<unknown>;
};

type ReservablePostgresClient = {
  options: unknown;
  reserve: () => Promise<ReservedPostgresSql>;
};

function getReservablePostgresClient(db: Db): ReservablePostgresClient | null {
  const client = (db as Db & { $client?: Partial<ReservablePostgresClient> }).$client;
  return typeof client?.reserve === "function" ? client as ReservablePostgresClient : null;
}

export async function withReservedCreateIssueAdvisoryDb<T>(
  db: Db,
  timeoutMs: number,
  operation: string,
  fn: (db: Db) => Promise<T>,
): Promise<T> {
  const client = getReservablePostgresClient(db);
  if (!client) return db.transaction((tx) => fn(tx as unknown as Db));

  let timer: ReturnType<typeof setTimeout> | undefined;
  const reservePromise = client.reserve();
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  const reserved = await Promise.race([reservePromise, timeout]);
  if (timer !== undefined) clearTimeout(timer);

  if (!reserved) {
    void reservePromise
      .then((lateReserved) => lateReserved.release())
      .catch((err) => {
        logger.warn({ err }, `${operation} database connection reservation failed after timeout`);
      });
    throw tagIssueDuplicateCandidateLookupOutcome(
      new Error(`${operation} skipped because no database connection was available within ${timeoutMs}ms`),
      "connection_unavailable",
    );
  }

  try {
    // postgres.js reserve() omits runtime options and begin() despite ReservedSql extending Sql.
    reserved.options = client.options;
    reserved.begin = async (transaction) => transaction(reserved);
    const reservedDb = createDbFromPostgresClient(
      reserved as unknown as Parameters<typeof createDbFromPostgresClient>[0],
    );
    await reserved.unsafe("BEGIN");
    try {
      const result = await fn(reservedDb);
      await reserved.unsafe("COMMIT");
      return result;
    } catch (err) {
      await reserved.unsafe("ROLLBACK");
      throw err;
    }
  } finally {
    reserved.release();
  }
}

function scheduleDuplicateCandidateShownActivity(input: {
  db: Db;
  res: Response;
  opts: {
    createIssueDuplicateCandidateActivityWriter?: typeof logActivity;
    createIssueDuplicateCandidateActivityTimeoutMs?: number;
  };
  companyId: string;
  issue: { id: string; identifier: string | null };
  actor: ReturnType<typeof getActorInfo>;
  duplicateCandidates: CreateIssueDuplicateCandidate[];
}) {
  if (input.duplicateCandidates.length === 0) return;

  input.res.once("finish", () => {
    if (input.res.statusCode < 200 || input.res.statusCode >= 300) return;
    const timeoutMs = input.opts.createIssueDuplicateCandidateActivityTimeoutMs
      ?? ISSUE_CREATE_DUPLICATE_CANDIDATE_ACTIVITY_TIMEOUT_MS;
    void raceCreateIssueDuplicateCandidateLookup(
      withReservedCreateIssueAdvisoryDb(
        input.db,
        timeoutMs,
        "issue duplicate candidate consumption event",
        async (advisoryDb) => {
          await advisoryDb.execute(sql`select set_config('statement_timeout', ${String(timeoutMs)}, true)`);
          await (input.opts.createIssueDuplicateCandidateActivityWriter ?? logActivity)(advisoryDb, {
            companyId: input.companyId,
            actorType: input.actor.actorType,
            actorId: input.actor.actorId,
            agentId: input.actor.agentId,
            runId: input.actor.runId,
            agentApiKeyId: input.actor.agentApiKeyId,
            action: "issue.duplicate_candidates_shown",
            entityType: "company",
            entityId: input.companyId,
            details: {
              identifier: input.issue.identifier,
              duplicateCandidates: input.duplicateCandidates.map(({ identifier, score }) => ({ identifier, score })),
            },
          });
        },
      ),
      timeoutMs,
      undefined,
      "issue duplicate candidate consumption event",
    ).then(
      // Two-arg then, not .then().catch(): a .catch() chained after a LONE
      // success handler would also swallow -- and miscount as a lookup failure
      // -- the lookup's own rejection. The trailing .catch() below is a
      // different thing and is safe; see its comment.
      //
      // Same equal-budget ordering as the corpus scan above, so a `57014` from
      // this stage also records `deadline_exceeded`.
      () => recordIssueDuplicateCandidateLookup("consumption_event", "ok"),
      (err: unknown) => {
        recordIssueDuplicateCandidateLookup(
          "consumption_event",
          classifyIssueDuplicateCandidateLookupOutcome(err),
        );
        logger.warn(
          { err, companyId: input.companyId, issueId: input.issue.id, issueIdentifier: input.issue.identifier },
          "issue duplicate candidate consumption event failed; continuing successful create",
        );
      },
    ).catch((err: unknown) => {
      // Safe to chain HERE, unlike after a lone success handler, precisely
      // because the two-arg `then` above already consumed the lookup's own
      // rejection: this can only ever see a throw from one of those two
      // handlers. Without it such a throw -- realistically a counter `inc()`,
      // so theoretical, but this promise is fire-and-forget -- would surface as
      // an unhandled rejection rather than a miscount.
      logger.warn({ err }, "issue duplicate candidate consumption event bookkeeping failed");
    });
  });
}

const MAX_ISSUE_COMMENT_LIMIT = 500;
const COMMENT_WAKE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * Query params that change which issues list() returns but that the general COUNT(*)
 * path in issueService.count() does not express. Accepting one would return a count of
 * a wider set than the caller asked for, with nothing in the response to reveal it.
 */
const COUNT_UNSUPPORTED_FILTERS = [
  "q",
  "descendantOf",
  "labelId",
  "participantAgentId",
  "touchedByUserId",
  "inboxArchivedByUserId",
  "unreadForUserId",
] as const;
const updateIssueRouteSchema = updateIssueSchema.extend({
  interrupt: z.boolean().optional(),
});

// BLO-18289 (decision on BLO-18163): coordination metadata is the subset of
// PATCH /issues/:id fields that describe how an issue sits in the graph rather
// than what the work is. A `tasks:assign` holder who manages the assignee may
// write these on someone else's issue; everything not listed here keeps the
// pre-existing boundary, notably `description`/`title` (work content) and
// `status` (see the exclusion note below for why).
const COORDINATION_METADATA_FIELDS = new Set([
  "blockedByIssueIds",
  "priority",
  "projectId",
  "parentId",
  "milestoneId",
  "projectWorkspaceId",
]);

// Allowlisted fields that can change where a run executes, or whether it can
// continue. Safe to change on a parked issue, corrupting on one a run currently
// holds — so these are gated on the issue not having an execution lock, while
// the rest of the allowlist is deliberately permitted regardless of the lock.
const COORDINATION_METADATA_EXECUTION_SENSITIVE_FIELDS = new Set([
  "parentId",
  "projectId",
  "projectWorkspaceId",
]);

function coordinationBlockerPatchOnlyRemoves(
  current: readonly string[] | null | undefined,
  next: readonly string[] | null | undefined,
): boolean {
  const currentSet = new Set(current ?? []);
  return (next ?? []).every((issueId) => currentSet.has(issueId));
}

// Deliberately NOT allowlisted: `title`, `description`, `comment` (work
// content), and `status`. Two independent reasons for `status`, either
// sufficient: (1) flipping another agent's issue to `done` routes around the
// artifact-evidence gate; (2) more sharply, `status: "cancelled"` terminates a
// live run, and it is precisely the absence of any run-terminating field that
// makes it safe for this path to bypass the in_progress 409 guard at all.
// Admitting even cancelled-only would re-open the PR #814 bypass shape
// (create issue -> assign to a peer -> cancel their in-flight run).

const refreshExternalObjectsSchema = z.object({
  objectIds: z.array(z.string().guid()).max(50).optional(),
}).strict();
const inboxArchiveBodySchema = z.object({
  userId: z.string().trim().min(1).optional(),
}).strict().prefault({});
const externalObjectSummariesSchema = z.object({
  issueIds: z.array(z.string().guid()).max(1000),
}).strict();

const promoteLowTrustOutputSchema = z.object({
  sourceArtifactKind: z.enum(["comment", "document", "work_product", "issue"]),
  sourceArtifactId: z.string().guid(),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(8_000),
});

async function listIssueLinkedCases(db: Db, companyId: string, issueId: string) {
  const rows = await db
    .select({
      link: pipelineCaseIssueLinks,
      case: pipelineCases,
      pipeline: pipelines,
      stage: pipelineStages,
    })
    .from(pipelineCaseIssueLinks)
    .innerJoin(pipelineCases, eq(pipelineCaseIssueLinks.caseId, pipelineCases.id))
    .innerJoin(pipelines, eq(pipelineCases.pipelineId, pipelines.id))
    .innerJoin(pipelineStages, eq(pipelineCases.stageId, pipelineStages.id))
    .where(and(
      eq(pipelineCaseIssueLinks.companyId, companyId),
      eq(pipelineCaseIssueLinks.issueId, issueId),
      isNull(pipelineCaseIssueLinks.retiredAt),
      eq(pipelineCaseIssueLinks.attachmentState, "attached"),
      eq(pipelineCases.companyId, companyId),
      eq(pipelines.companyId, companyId),
    ));
  return rows.map((row) => ({
    id: row.case.id,
    caseKey: row.case.caseKey,
    title: row.case.title,
    status: row.case.terminalKind ?? "open",
    role: row.link.role,
    pipeline: {
      id: row.pipeline.id,
      key: row.pipeline.key,
      name: row.pipeline.name,
    },
    stage: {
      id: row.stage.id,
      key: row.stage.key,
      name: row.stage.name,
      kind: row.stage.kind,
    },
  }));
}

type ParsedExecutionState = NonNullable<ReturnType<typeof parseIssueExecutionState>>;
type IssueExecutionMonitorPolicyInput = z.infer<typeof issueExecutionMonitorPolicySchema>;
type NormalizedExecutionPolicy = NonNullable<ReturnType<typeof normalizeIssueExecutionPolicy>>;
type IssueRouteSnapshot = typeof issueRows.$inferSelect;
type RecoveryRevalidationTrigger =
  | "issue_update"
  | "comment"
  | "document"
  | "work_product"
  | "read_projection";
type CompanySearchService = {
  extract(companyId: string, query: CompanySearchExtractQuery): Promise<CompanySearchExtractResponse>;
  search(companyId: string, query: CompanySearchQuery): Promise<CompanySearchResponse>;
};
type ActivityIssueRelationSummary = {
  id: string;
  identifier: string | null;
  title: string;
};
type ActivityExecutionParticipant = Pick<
  NormalizedExecutionPolicy["stages"][number]["participants"][number],
  "type" | "agentId" | "userId"
>;
type ExecutionStageWakeContext = {
  wakeRole: "reviewer" | "approver" | "executor";
  stageId: string | null;
  stageType: ParsedExecutionState["currentStageType"];
  currentParticipant: ParsedExecutionState["currentParticipant"];
  returnAssignee: ParsedExecutionState["returnAssignee"];
  reviewRequest: ParsedExecutionState["reviewRequest"];
  lastDecisionOutcome: ParsedExecutionState["lastDecisionOutcome"];
  allowedActions: string[];
};
type SuccessfulRunHandoffActivityRow = {
  entityId: string;
  action: string;
  agentId: string | null;
  runId: string | null;
  details: Record<string, unknown> | null;
  createdAt: Date;
};
type TaskWatchdogService = ReturnType<typeof taskWatchdogService>;
type TaskWatchdogServiceFactory = typeof taskWatchdogService;

/**
 * Stash the top-level interaction payload keys this server does not recognise,
 * before {@link validate} parses them away (PEN-4445).
 *
 * Order is the whole point: `validate()` assigns the PARSED body back over
 * `req.body`, and zod has already stripped the unknown keys by then, so there
 * is nothing left to diff downstream. This has to run first, on the raw body.
 *
 * It only measures. The metric is written from the handler after the card is
 * actually created, so a request that fails authorization or validation --
 * both of which happen after this point -- contributes nothing to the series.
 */
function captureUnrecognizedInteractionPayloadKeys(req: Request, res: Response, next: () => void) {
  const body = req.body as { kind?: unknown; payload?: unknown } | undefined;
  res.locals.unrecognizedInteractionPayloadKeys = body && typeof body === "object" && !Array.isArray(body)
    ? unrecognizedInteractionPayloadKeys(body.kind, body.payload)
    : [];
  next();
}

function applyCreateIssueStatusDefault(req: Request, res: Response, next: () => void) {
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    next();
    return;
  }

  const resolution = resolveCreateIssueStatusDefault(req.body as Record<string, unknown>);
  res.locals.createIssueStatusDefault = resolution;
  if (resolution.defaulted) {
    req.body = {
      ...req.body,
      status: resolution.status,
    };
  }
  next();
}

function noopTaskWatchdogService(): TaskWatchdogService {
  return {
    getActiveForIssue: async () => null,
    listActiveSummariesForIssues: async () => new Map(),
    upsertForIssue: async () => {
      throw unprocessable("Task watchdog service is unavailable");
    },
    disableForIssue: async () => null,
    reconcileTaskWatchdogs: async () => ({
      checked: 0,
      triggered: 0,
      live: 0,
      pendingFirstRun: 0,
      alreadyReviewed: 0,
      skipped: 0,
      watchdogIssueIds: [],
    }),
    reconcileForIssueAndAncestors: async () => ({
      checked: 0,
      triggered: 0,
      pendingFirstRun: 0,
      skipped: 0,
      watchdogIssueIds: [],
    }),
    revalidateMutationScope: async () => ({
      allowed: true,
      classification: {
        state: "stopped",
        reason: "Task watchdog service unavailable in this route context.",
        includedIssueIds: [],
        stopFingerprint: "task_watchdog_stop:unavailable",
        stoppedLeaves: [],
      },
    }),
  };
}

function buildAttachmentContentPath(attachmentId: string): string {
  return `/api/attachments/${attachmentId}/content`;
}

const GENERIC_ATTACHMENT_CONTENT_TYPES = new Set([
  "application/octet-stream",
  "binary/octet-stream",
  "application/x-binary",
]);

function inferVideoContentTypeFromFilename(filename: string | null | undefined): string | null {
  const lower = (filename ?? "").toLowerCase();
  if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".mov") || lower.endsWith(".qt") || lower.endsWith(".quicktime")) return "video/quicktime";
  return null;
}

function resolveAttachmentResponseContentType(input: {
  storedContentType: string | null | undefined;
  objectContentType?: string | null;
  originalFilename?: string | null;
}) {
  const storedContentType = normalizeContentType(input.storedContentType || input.objectContentType);
  if (!GENERIC_ATTACHMENT_CONTENT_TYPES.has(storedContentType)) return storedContentType;
  return inferVideoContentTypeFromFilename(input.originalFilename) ?? storedContentType;
}

function requiresPaperclipAttachmentMetadata(input: {
  type?: unknown;
  provider?: unknown;
}, fallback?: {
  type?: string | null;
  provider?: string | null;
}) {
  const type = typeof input.type === "string" ? input.type : fallback?.type ?? null;
  const provider = typeof input.provider === "string" ? input.provider : fallback?.provider ?? null;
  return type === "artifact" && provider === "paperclip";
}

/**
 * Migration 0216's partial unique index on
 * (company_id, issue_id, provider, type, external_id) WHERE external_id IS NOT NULL.
 *
 * PEN-6119: `createForIssue` is a plain INSERT (only the GitHub webhook's
 * `upsertByExternalId` names this as a conflict target), so a second row for
 * one pull request on one issue raises 23505. The error handler treats 23505 as
 * non-transient and answers a bare 500 -- which says nothing about what to do,
 * on a request whose remedy is "patch the row you already have". Canonicalising
 * on write widens the set of inputs that land here: a pull-request URL and the
 * canonical key used to be two distinct keys, and are now one.
 */
const WORK_PRODUCT_EXTERNAL_IDENTITY_CONSTRAINT =
  "issue_work_products_issue_provider_type_external_id_uniq";

function isWorkProductExternalIdentityConflict(error: unknown) {
  const pgError = findPgError(error);
  return pgError?.code === "23505"
    && pgError.constraint === WORK_PRODUCT_EXTERNAL_IDENTITY_CONSTRAINT;
}

const attachmentArtifactMetadataInputSchema = z.object({
  attachmentId: z.string().guid(),
}).passthrough();

function buildCreateIssueActivityStatusDetails(
  issue: { assigneeAgentId: string | null; status: string },
  res: Response,
) {
  const statusDefault = res.locals.createIssueStatusDefault as
    | ReturnType<typeof resolveCreateIssueStatusDefault>
    | undefined;
  const assignmentWakeSkipped = !issue.assigneeAgentId || issue.status === "backlog";
  return {
    status: issue.status,
    statusDefaulted: statusDefault?.defaulted ?? false,
    statusDefaultReason: statusDefault?.reason ?? "explicit",
    assignmentWakeSkipped,
    assignmentWakeSkipReason: assignmentWakeSkipped
      ? issue.assigneeAgentId
        ? "assigned_backlog"
        : "no_agent_assignee"
      : null,
  };
}

const SUCCESSFUL_RUN_HANDOFF_ACTIONS = [
  "issue.successful_run_handoff_required",
  "issue.successful_run_handoff_resolved",
  "issue.successful_run_handoff_escalated",
] as const;

const ISSUE_WORKSPACE_AUDIT_FIELDS = new Set([
  "projectWorkspaceId",
  "executionWorkspaceId",
  "executionWorkspacePreference",
  "executionWorkspaceSettings",
]);

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * The withdrawal reason lives under a different key per interaction kind:
 * `cancellationReason` on the question/task kinds, `reason` on the confirmation
 * kinds. Read whichever the row carries so activity logs stay uniform.
 */
function readInteractionWithdrawalReason(interaction: { result?: unknown }): string | null {
  const result = readObject(interaction.result);
  return readNonEmptyString(result.cancellationReason) ?? readNonEmptyString(result.reason);
}

function hasOwn(record: Record<string, unknown>, key: string) {
  return Object.prototype.hasOwnProperty.call(record, key);
}

async function auditAgentIssueCreateAttributionSpoof(input: {
  db: Db;
  req: Request;
  companyId: string;
  entityId?: string | null;
  surface: string;
  field: "responsibleUserId" | "createdByUserId";
  action: "rejected" | "stripped";
  requestedValue: string | null;
}) {
  const actor = getActorInfo(input.req);
  await logActivity(input.db, {
    companyId: input.companyId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    agentId: actor.agentId,
    runId: actor.runId,
    agentApiKeyId: actor.agentApiKeyId,
    action: input.action === "rejected"
      ? "issue.attribution_spoof_rejected"
      : "issue.attribution_spoof_stripped",
    entityType: input.entityId ? "issue" : "company",
    entityId: input.entityId ?? input.companyId,
    details: {
      surface: input.surface,
      field: input.field,
      requestedValue: input.requestedValue,
      derivedFrom: "authenticated_actor",
    },
  });
}

async function sanitizeIssueCreateAttribution<T extends object>(
  db: Db,
  req: Request,
  res: Response,
  companyId: string,
  input: T,
  options: { surface: string; entityId?: string | null },
) {
  const sanitized = { ...input } as T & Record<string, unknown>;
  if (req.actor.type !== "agent") return sanitized;

  if (hasOwn(sanitized, "responsibleUserId") && sanitized.responsibleUserId != null) {
    await auditAgentIssueCreateAttributionSpoof({
      db,
      req,
      companyId,
      entityId: options.entityId,
      surface: options.surface,
      field: "responsibleUserId",
      action: "rejected",
      requestedValue: readNonEmptyString(sanitized.responsibleUserId),
    });
    res.status(422).json({ error: "Agent-created issues cannot set responsibleUserId" });
    return null;
  }

  if (hasOwn(sanitized, "createdByUserId") && sanitized.createdByUserId != null) {
    await auditAgentIssueCreateAttributionSpoof({
      db,
      req,
      companyId,
      entityId: options.entityId,
      surface: options.surface,
      field: "createdByUserId",
      action: "stripped",
      requestedValue: readNonEmptyString(sanitized.createdByUserId),
    });
    delete sanitized.createdByUserId;
  }

  delete sanitized.responsibleUserId;
  return sanitized;
}

function authenticatedActorResponsibleUserId(req: Request) {
  return req.actor.type === "agent" ? req.actor.onBehalfOfUserId ?? null : null;
}

function readPlanConfirmationTargetForIssue(payload: unknown, issueId: string) {
  const target = readObject(readObject(payload).target);
  if (target.type !== "issue_document" || target.key !== "plan") return null;
  if (readNonEmptyString(target.issueId) !== issueId) return null;
  return {
    issueId,
    documentId: readNonEmptyString(target.documentId),
    key: "plan",
    revisionId: readNonEmptyString(target.revisionId),
    revisionNumber: typeof target.revisionNumber === "number" ? target.revisionNumber : null,
  };
}

function readConfirmationResultForWake(result: unknown) {
  const parsed = readObject(result);
  if (Object.keys(parsed).length === 0) return null;
  return {
    outcome: readNonEmptyString(parsed.outcome),
    reason: readNonEmptyString(parsed.reason) ?? readNonEmptyString(parsed.rejectionReason),
    commentId: readNonEmptyString(parsed.commentId),
  };
}

function hasIssueWorkspaceAuditChange(previous: Record<string, unknown>) {
  return Object.keys(previous).some((key) => ISSUE_WORKSPACE_AUDIT_FIELDS.has(key));
}

function labelIssueWorkspaceMode(mode: string | null) {
  switch (mode) {
    case "shared_workspace":
      return "Project default";
    case "isolated_workspace":
      return "New isolated workspace";
    case "operator_branch":
      return "Operator branch";
    case "reuse_existing":
      return "Reuse existing workspace";
    case "agent_default":
      return "Agent default";
    case "inherit":
      return "Inherited workspace";
    default:
      return "No workspace";
  }
}

type IssueWorkspaceAuditInput = {
  projectWorkspaceId?: string | null;
  executionWorkspaceId?: string | null;
  executionWorkspacePreference?: string | null;
  executionWorkspaceSettings?: unknown;
};

type WorkspaceNameMaps = {
  projectWorkspaceNames: Map<string, string>;
  executionWorkspaceNames: Map<string, string>;
};

function emptyWorkspaceNameMaps(): WorkspaceNameMaps {
  return {
    projectWorkspaceNames: new Map(),
    executionWorkspaceNames: new Map(),
  };
}

function summarizeIssueWorkspaceForActivity(
  issue: IssueWorkspaceAuditInput,
  names: WorkspaceNameMaps,
) {
  const settings = parseIssueExecutionWorkspaceSettings(issue.executionWorkspaceSettings, { includeEnvironmentId: true });
  const mode = settings?.mode ?? issue.executionWorkspacePreference ?? null;
  const executionWorkspaceId = issue.executionWorkspaceId ?? null;
  const projectWorkspaceId = issue.projectWorkspaceId ?? null;

  const label = (() => {
    if (executionWorkspaceId) {
      return names.executionWorkspaceNames.get(executionWorkspaceId) ?? `Workspace ${executionWorkspaceId.slice(0, 8)}`;
    }
    if (projectWorkspaceId) {
      return names.projectWorkspaceNames.get(projectWorkspaceId) ?? `Workspace ${projectWorkspaceId.slice(0, 8)}`;
    }
    return labelIssueWorkspaceMode(mode);
  })();

  return {
    label,
    projectWorkspaceId,
    executionWorkspaceId,
    mode,
  };
}

async function buildIssueWorkspaceChangeActivityDetails(
  db: Db,
  companyId: string,
  previousIssue: IssueWorkspaceAuditInput,
  nextIssue: IssueWorkspaceAuditInput,
) {
  const projectWorkspaceIds = [
    previousIssue.projectWorkspaceId,
    nextIssue.projectWorkspaceId,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  const executionWorkspaceIds = [
    previousIssue.executionWorkspaceId,
    nextIssue.executionWorkspaceId,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);

  const [projectRows, executionRows] = await Promise.all([
    projectWorkspaceIds.length > 0
      ? db
          .select({ id: projectWorkspaces.id, name: projectWorkspaces.name })
          .from(projectWorkspaces)
          .where(and(eq(projectWorkspaces.companyId, companyId), inArray(projectWorkspaces.id, projectWorkspaceIds)))
      : Promise.resolve([]),
    executionWorkspaceIds.length > 0
      ? db
          .select({ id: executionWorkspaces.id, name: executionWorkspaces.name })
          .from(executionWorkspaces)
          .where(and(eq(executionWorkspaces.companyId, companyId), inArray(executionWorkspaces.id, executionWorkspaceIds)))
      : Promise.resolve([]),
  ]);

  const names: WorkspaceNameMaps = {
    projectWorkspaceNames: new Map(projectRows.map((row) => [row.id, row.name])),
    executionWorkspaceNames: new Map(executionRows.map((row) => [row.id, row.name])),
  };

  return {
    from: summarizeIssueWorkspaceForActivity(previousIssue, names),
    to: summarizeIssueWorkspaceForActivity(nextIssue, names),
  };
}

function hasExecutionParticipant(value: unknown) {
  const state = parseIssueExecutionState(value);
  if (!state || state.status !== "pending") return false;
  const participant = state.currentParticipant;
  if (!participant) return false;
  if (participant.type === "agent") return Boolean(participant.agentId);
  if (participant.type === "user") return Boolean(participant.userId);
  return false;
}

/**
 * Is there a monitor that will actually wake this issue after the write lands?
 *
 * PEN-2853: this used to accept any non-null check instant, including one already in
 * the past, while the stranded-assigned sweep counted only a future one. Both
 * readings are now `isMonitorNextCheckAtLive`, so the validator cannot admit an
 * `in_review` the sweep would treat as unattended off the same column.
 *
 * The clause order is the write's own precedence and is unchanged: an explicit
 * `monitorNextCheckAt` in the patch is what this write is arming, so it decides;
 * otherwise a monitor the row already carries stands; otherwise the policy being
 * written is consulted. Only the acceptance test moved.
 */
function hasScheduledMonitor(input: {
  existingMonitorNextCheckAt?: Date | null;
  patchMonitorNextCheckAt?: unknown;
  executionPolicy?: unknown;
  nowMs: number;
}) {
  if (input.patchMonitorNextCheckAt instanceof Date && !Number.isNaN(input.patchMonitorNextCheckAt.getTime())) {
    return isMonitorNextCheckAtLive(input.patchMonitorNextCheckAt, input.nowMs);
  }
  if (
    input.patchMonitorNextCheckAt === undefined &&
    isMonitorNextCheckAtLive(input.existingMonitorNextCheckAt, input.nowMs)
  ) return true;
  const policy = normalizeIssueExecutionPolicy(input.executionPolicy ?? null);
  return isMonitorNextCheckAtLive(policy?.monitor?.nextCheckAt, input.nowMs);
}

function successfulRunHandoffStateFromActivity(row: {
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
    readNonEmptyString(details.detectedProgressSummary)
    ?? readNonEmptyString(details.detected_progress_summary)
    ?? null;

  return {
    state,
    required: state === "required",
    hasLiveContinuation: false,
    sourceRunId:
      readNonEmptyString(details.sourceRunId)
      ?? readNonEmptyString(details.source_run_id)
      ?? readNonEmptyString(details.resumeFromRunId)
      ?? row.runId
      ?? null,
    correctiveRunId:
      readNonEmptyString(details.correctiveRunId)
      ?? readNonEmptyString(details.corrective_run_id)
      ?? (state !== "required" ? row.runId : null),
    assigneeAgentId:
      readNonEmptyString(details.assigneeAgentId)
      ?? readNonEmptyString(details.agentId)
      ?? row.agentId
      ?? null,
    detectedProgressSummary: detectedProgressSummary
      ? redactSensitiveText(detectedProgressSummary)
      : null,
    createdAt: row.createdAt,
  };
}

async function listSuccessfulRunHandoffStates(
  db: Db,
  companyId: string,
  issueIds: string[],
  options?: { hydrateLiveness?: boolean; foldTerminal?: boolean },
): Promise<Map<string, SuccessfulRunHandoffState>> {
  if (issueIds.length === 0) return new Map();
  const rows = await db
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
      inArray(activityLog.entityId, issueIds),
      inArray(activityLog.action, [...SUCCESSFUL_RUN_HANDOFF_ACTIONS]),
    ))
    .orderBy(activityLog.entityId, desc(activityLog.createdAt), desc(activityLog.id)) as SuccessfulRunHandoffActivityRow[];

  const states = new Map<string, SuccessfulRunHandoffState>();
  for (const row of rows) {
    if (states.has(row.entityId)) continue;
    const state = successfulRunHandoffStateFromActivity(row);
    if (state) states.set(row.entityId, state);
  }
  // Before liveness: a handoff on a closed issue is moot regardless of whether
  // this caller wants liveness hydrated (BLO-16074). Callers that use this map to
  // decide whether to WRITE the resolution activity row must opt out — folding
  // first would make the pending handoff invisible and swallow the audit event.
  if (options?.foldTerminal !== false) {
    await resolveSuccessfulRunHandoffForTerminalIssues(db, companyId, states);
    await resolveSuccessfulRunHandoffForLaterContinuation(db, companyId, states);
  }
  return options?.hydrateLiveness === false
    ? states
    : hydrateSuccessfulRunHandoffLiveness(db, companyId, states);
}

type RecoveryActionsLister = {
  listActiveForIssues: (
    companyId: string,
    sourceIssueIds: string[],
  ) => Promise<Map<string, NonNullable<IssueRelationIssueSummary["activeRecoveryAction"]>>>;
};

async function relationRecoveryActionMap(
  recoveryActionsSvc: RecoveryActionsLister,
  companyId: string,
  relations: { blockedBy: IssueRelationIssueSummary[]; blocks: IssueRelationIssueSummary[] },
): Promise<Map<string, NonNullable<IssueRelationIssueSummary["activeRecoveryAction"]>>> {
  const candidates: IssueRelationIssueSummary[] = [];
  const visit = (summary: IssueRelationIssueSummary) => {
    candidates.push(summary);
    for (const terminal of summary.terminalBlockers ?? []) {
      visit(terminal);
    }
  };
  for (const blocker of relations.blockedBy) visit(blocker);
  for (const blocking of relations.blocks) visit(blocking);
  if (candidates.length === 0) return new Map();
  const ids = [...new Set(candidates.map((summary) => summary.id))];
  return recoveryActionsSvc.listActiveForIssues(companyId, ids);
}

function withRecoveryActionsOnRelationSummaries(
  relations: { blockedBy: IssueRelationIssueSummary[]; blocks: IssueRelationIssueSummary[] },
  recoveryActionByIssueId: Map<string, NonNullable<IssueRelationIssueSummary["activeRecoveryAction"]>>,
) {
  const augment = (summary: IssueRelationIssueSummary): IssueRelationIssueSummary => ({
    ...summary,
    activeRecoveryAction: recoveryActionByIssueId.get(summary.id) ?? summary.activeRecoveryAction ?? null,
    terminalBlockers: summary.terminalBlockers?.map(augment),
  });
  return {
    blockedBy: relations.blockedBy.map(augment),
    blocks: relations.blocks.map(augment),
  };
}

type IssueBlockerDiagnosticReadableIssue = {
  id: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
};

type IssueBlockerDiagnosticAuthzIssue = IssueBlockerDiagnosticReadableIssue & {
  companyId: string;
  projectId: string | null;
  parentId: string | null;
};

function toIssueBlockerDiagnosticSummary(
  issue: IssueBlockerDiagnosticReadableIssue,
): IssueBlockerDiagnosticIssueSummary {
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    status: issue.status as IssueBlockerDiagnosticIssueSummary["status"],
    priority: issue.priority as IssueBlockerDiagnosticIssueSummary["priority"],
    assigneeAgentId: issue.assigneeAgentId,
    assigneeUserId: issue.assigneeUserId,
  };
}

function blockerDiagnosticLabel(issue: IssueBlockerDiagnosticIssueSummary) {
  return issue.identifier ?? issue.title;
}

function buildIssueBlockerDiagnosticsResponse(input: {
  issue: IssueBlockerDiagnosticReadableIssue;
  blockers: IssueBlockerDiagnosticAuthzIssue[];
  visibleBlockers: IssueBlockerDiagnosticAuthzIssue[];
  readiness: {
    allBlockersDone: boolean;
    isDependencyReady: boolean;
    unresolvedBlockerIssueIds: string[];
    pendingFinalizeBlockerIssueIds: string[];
  };
  truncated: boolean;
  maxBlockers?: number;
}): IssueBlockerDiagnosticsResponse {
  const issue = toIssueBlockerDiagnosticSummary(input.issue);
  const visibleBlockerIds = new Set(input.visibleBlockers.map((blocker) => blocker.id));
  const omittedUnauthorizedBlockerCount = input.blockers.filter(
    (blocker) => !visibleBlockerIds.has(blocker.id),
  ).length;
  const completeVisibleSet = !input.truncated && omittedUnauthorizedBlockerCount === 0;
  const unresolvedIds = new Set(input.readiness.unresolvedBlockerIssueIds);
  const pendingFinalizeIds = new Set(input.readiness.pendingFinalizeBlockerIssueIds);

  const blockers: IssueBlockerDiagnosticNode[] = input.visibleBlockers.map((blockerRow) => {
    const blocker = toIssueBlockerDiagnosticSummary(blockerRow);
    const isPendingFinalize = pendingFinalizeIds.has(blocker.id);
    const isUnresolved = unresolvedIds.has(blocker.id);
    const flags: IssueBlockerDiagnosticFlag[] = [];
    if (issue.status === "blocked" && blocker.status === "done") flags.push("done_but_blocking");
    if (blocker.status === "cancelled") flags.push("cancelled_blocker_in_set");
    if (isPendingFinalize) flags.push("workspace_finalize_pending");

    return {
      ...blocker,
      isUnresolved,
      isPendingFinalize,
      isDependencyReady: blocker.status === "done" && !isPendingFinalize,
      flags,
    };
  });

  const readiness: IssueBlockerDiagnosticsReadiness | null = completeVisibleSet
    ? {
        allBlockersDone: input.readiness.allBlockersDone,
        isDependencyReady: input.readiness.isDependencyReady,
        unresolvedBlockerCount: input.readiness.unresolvedBlockerIssueIds.length,
        pendingFinalizeBlockerCount: input.readiness.pendingFinalizeBlockerIssueIds.length,
      }
    : null;
  const reportedOmittedUnauthorizedBlockerCount = input.truncated
    ? null
    : omittedUnauthorizedBlockerCount;

  return {
    issue,
    diagnosis: buildIssueBlockerDiagnosis({
      issue,
      blockers,
      readiness,
      omittedUnauthorizedBlockerCount: reportedOmittedUnauthorizedBlockerCount,
      truncated: input.truncated,
      maxBlockers: input.maxBlockers ?? ISSUE_BLOCKER_DIAGNOSTICS_MAX_BLOCKERS,
    }),
    readiness,
    blockers,
    omittedUnauthorizedBlockerCount: reportedOmittedUnauthorizedBlockerCount,
    truncated: input.truncated,
    caps: {
      maxBlockers: input.maxBlockers ?? ISSUE_BLOCKER_DIAGNOSTICS_MAX_BLOCKERS,
    },
  };
}

function buildIssueBlockerDiagnosis(input: {
  issue: IssueBlockerDiagnosticIssueSummary;
  blockers: IssueBlockerDiagnosticNode[];
  readiness: IssueBlockerDiagnosticsReadiness | null;
  omittedUnauthorizedBlockerCount: number | null;
  truncated: boolean;
  maxBlockers: number;
}) {
  if (input.truncated) {
    return `Blocker diagnostics for ${blockerDiagnosticLabel(input.issue)} are truncated at ${
      input.maxBlockers
    } blockers, so readiness is not reported.`;
  }
  const omittedUnauthorizedBlockerCount = input.omittedUnauthorizedBlockerCount ?? 0;
  if (omittedUnauthorizedBlockerCount > 0) {
    return `One or more blockers for ${blockerDiagnosticLabel(
      input.issue,
    )} are outside this actor's authorization boundary, so this diagnosis only covers visible blockers.`;
  }
  if (input.blockers.length === 0) {
    return input.issue.status === "blocked"
      ? `${blockerDiagnosticLabel(input.issue)} is blocked but has no first-class blocker relations.`
      : null;
  }

  const pendingFinalize = input.blockers.find((blocker) => blocker.isPendingFinalize);
  if (pendingFinalize) {
    return `${blockerDiagnosticLabel(input.issue)} is waiting for ${blockerDiagnosticLabel(
      pendingFinalize,
    )} to finish workspace finalization.`;
  }

  const cancelled = input.blockers.find((blocker) => blocker.status === "cancelled");
  if (cancelled) {
    return `${blockerDiagnosticLabel(input.issue)} is blocked by ${blockerDiagnosticLabel(
      cancelled,
    )}, which is cancelled; cancelled blockers do not resolve until the blocker relation is removed or replaced.`;
  }

  const unresolved = input.blockers.find((blocker) => blocker.isUnresolved);
  if (unresolved) {
    return `${blockerDiagnosticLabel(input.issue)} is blocked by ${blockerDiagnosticLabel(
      unresolved,
    )}, which is ${unresolved.status}.`;
  }

  if (input.readiness?.isDependencyReady && input.issue.status === "blocked") {
    return `All blockers for ${blockerDiagnosticLabel(
      input.issue,
    )} are resolved, but the issue is still blocked; this is likely a stale blocker hold.`;
  }
  if (input.readiness?.isDependencyReady) {
    return `All blockers for ${blockerDiagnosticLabel(input.issue)} are resolved.`;
  }

  return null;
}

const ISSUE_WAKE_DIAGNOSTIC_KNOWN_SOURCES = new Set([
  "timer",
  "assignment",
  "on_demand",
  "automation",
]);

// Exported only so the writer-derived tests can read membership; `ReadonlySet` keeps
// that a read. Every consumer in and out of this module uses `.has()`.
export const ISSUE_WAKE_DIAGNOSTIC_KNOWN_REASONS: ReadonlySet<string> = new Set([
  "issue_assigned",
  "issue_blockers_resolved",
  "issue_commented",
  "issue_comment_mentioned",
  "issue_dependencies_blocked",
  "issue_tree_hold_active",
  "missing_issue_comment",
  "process_lost_retry",
  "run_liveness_continuation",
  "heartbeat.disabled",
  "heartbeat.timer.no_actionable_work",
  "heartbeat.wakeOnDemand.disabled",
  // PEN-3727: every reason below is written by `heartbeat.wakeup` on a path that
  // deliberately produces NO `heartbeat_runs` row -- the wake is deferred behind the
  // issue execution lock, merged into a live run, or suppressed outright. Those are
  // exactly the cases an operator reaches this route to explain ("my comment woke
  // nobody"), and this route is the only surface that can read `agent_wakeup_requests`
  // at all. Projecting them to "other" erased the answer: a PEN-3164 comment wake sat
  // `deferred_issue_execution` for 10h53m behind another agent's queued run, and the
  // one row that said so reported `reason: "other"`. All are server-authored literals,
  // so admitting them widens nothing -- the allowlist exists to keep operator- and
  // adapter-supplied strings out of the response, not these.
  //
  // Spelling is load-bearing, which is why the skip family below is asserted against
  // its writer in `issue-wake-diagnostics-routes.test.ts` rather than restated here.
  // `writeSkippedHeartbeatRequest` puts the DOTTED `heartbeat.*` form in the `reason`
  // COLUMN and the bare form only in nested `payload.heartbeatSkip.reason`, which
  // `projectWakeDiagnosticReason` never reads -- so a bare entry is inert while
  // looking admitted. The first revision of this list carried bare
  // `worktree_execution_cutoff` and left exactly the defect this list exists to fix.
  //
  // Deliberately NOT admitted: the timer-scheduler skips `provider_capacity_deferred`,
  // `no_in_flight_work`, and (PEN-3765) `idle_circuit_breaker` /
  // `adapter_failed_circuit_breaker` from `writeTimerCircuitBreakerSkip`. All are
  // agent-scoped rows whose payload carries no `issueId`, `taskId` or
  // `_paperclipWakeContext`, so `wakeRequestTargetsIssue` can never return them on
  // this route. Listing any of them would assert a reachability this route does not
  // have. The circuit-breaker pair reaches the column through a typed parameter rather
  // than a literal, so the writer-derived scan cannot see it -- the negative test in
  // `issue-wake-diagnostics-routes.test.ts` is what holds this exclusion.
  // PEN-4894: the deliberate park's RELEASE wake (`tickExpiredIssueParks`). Neither
  // writer-derived scan can reach it -- it is not a direct `insert(agentWakeupRequests)`
  // at all, it is an `enqueueWakeup({ reason: ISSUE_PARK_EXPIRED_WAKE_REASON })` call,
  // and the generic writer inside `enqueueWakeup` sets `reason: opts.reason ?? null`,
  // which resolves to nothing statically. So this entry is held by the route test
  // "names the park-expiry reason on a deliberate park's release wake" in
  // `issue-wake-diagnostics-routes.test.ts`, the same way the two other
  // const-identifier reasons above are.
  //
  // Admitting it is a reachability claim, and it holds: the park wake's payload and
  // context snapshot both carry `issueId`, so `wakeRequestTargetsIssue` returns it on
  // this route. It was measured on this route on 2026-10-28 -- reading "other", which
  // is the defect. That projection is the whole reason PEN-4894's documentation had to
  // tell readers to attribute park wakes by latency band instead of by name, and it is
  // the same erasure the PEN-3727 block above describes.
  "issue_park_expired",
  "issue_execution_deferred",
  "issue_execution_promoted",
  "issue_execution_same_name",
  "issue_execution_issue_not_found",
  "issue_external_wait_wake_suppressed",
  "issue_rewake_throttled",
  "retry_execution_duplicate",
  "github_state_change_queued_coalesced",
  "task_scope_queued_coalesced",
  "zero_token_session_reset_superseded",
  "pipeline_stage_exit_cancellation_pending",
  "heartbeat.scheduling_suppressed",
  "heartbeat.worktree_execution_cutoff",
  // Written as a const identifier rather than an inline literal, which is why the
  // writer-derived scan missed them and `workspace_worktree_requires_project` survived
  // the revision that added this list. Both resolve to server-authored literals; the
  // scan now resolves `SCREAMING_SNAKE` consts, so these are protected from drift by
  // the same control as every entry above rather than by being restated as symbols.
  //
  // `workspace_worktree_requires_project` is the same no-run-row family as the block
  // above -- the worktree pre-flight marks the issue `blocked`, writes this row
  // `skipped`, and returns without inserting into `heartbeat_runs`. It is also the
  // most actionable of the set: its payload already carries a `remediation` string
  // while the one surface that could print it reported `reason: "other"`.
  // `execution_review_participant_recovery` is the exception that shows this list is
  // not *only* no-run-row reasons (neither is `issue_commented`) -- it does queue a
  // run, but it is issue-scoped and reachable here, so naming it beats "other".
  "workspace_worktree_requires_project",
  "execution_review_participant_recovery",
  // PEN-3855: the first admitted reason written OUTSIDE `heartbeat.ts`
  // (`services/recovery/service.ts`, the provider-quota retry). It satisfies the
  // same criterion as `execution_review_participant_recovery` directly above --
  // it queues a run, but it is issue-scoped and reachable here, so naming it
  // beats "other". Reachability is measured, not assumed: the writer sets
  // `payload: withRecoveryModelProfileHint({ issueId, ... }, "normal_model")`,
  // `issueId` is not among `RECOVERY_MODEL_PROFILE_HINT_KEYS` so the scrub
  // preserves it, and `wakeTargetIssueIdSql` coalesces `payload ->> 'issueId'`
  // first under a WHERE that filters on company and time window only -- no
  // status predicate. The row is selected unconditionally and projected to
  // "other", which is the degradation this list exists to remove.
  //
  // Deliberately NOT admitted, both measured rather than assumed:
  //   - `issue_assignment_recovery_capacity_reservation` (same file) is
  //     doubly unreachable -- its insert carries NO `payload` at all, and the
  //     row is deleted unconditionally in a `finally`. It is an
  //     ephemeral capacity token, not a durable wake record, so adding a payload
  //     alone would still not make it a diagnostic row.
  //   - the `routes/github-webhook.ts` contended-retry row writes a dynamic
  //     `wakeupOptions.reason`, but the reason being dynamic is moot: its payload
  //     is built by `buildPrReviewerWakeupOptions` and carries none of the four
  //     coalesce arms, so the row can never bind to an issue and can never reach
  //     this projector.
  // Admitting either would assert a reachability this route does not have --
  // the same rule the timer-scheduler exclusions above are held to.
  "provider_quota_recovery",
  // PEN-3855 review follow-up. The five below come from the SAME helper family in
  // `heartbeat.ts` as the `heartbeat.*` entries already admitted above, and they were
  // omitted for no stated reason -- the scan could not see them, so nothing forced the
  // question. `writeSkippedHeartbeatRequest` (3 call sites) is a thin delegate to
  // `writeSkippedRequest` (8 further literal call sites); the suite scanned only the
  // delegate, so the parent's reasons were invisible to the control that is supposed
  // to hold this list honest. The scan now reads both.
  //
  // Reachability is measured, not assumed, and it rests on the SAME mechanism for all
  // five. `writeSkippedRequest` writes the enclosing `payload` verbatim, and `payload`
  // is `opts.payload` from the caller (`enqueueWakeup`) -- so the row binds here iff
  // the originating wake was issue-scoped. It routinely is: every `issue_commented`
  // wake in this file wakes the assignee with `source: "automation"` and
  // `payload: { issueId, ... }`, which makes coalesce arm 1 (`payload ->> 'issueId'`)
  // bind under a WHERE carrying no status predicate. Four of the five gates below
  // fire on such a request, write that same payload, and project to "other" today;
  // `heartbeat.cooldown.active` has a different entry point, given below.
  //
  // The internal controls are decisive, one per entry point. Both are already
  // admitted and sit INSIDE this run of gates -- same helper, same payload, same
  // function. `heartbeat.wakeOnDemand.disabled` writes under `source !== "timer"`,
  // the `issue_commented` path the four take. `heartbeat.disabled` writes under
  // `source === "timer"`, the precondition `heartbeat.cooldown.active` shares
  // further down the function. There is no reading on which either control is
  // reachable and the gates on its path are not. Per-gate specifics, all on an
  // issue-scoped request:
  //   - `company.inactive` and `agent.not_invokable` write only when
  //     `requestedByActorType !== "user"`. An `issue_commented` wake stamps the
  //     triggering actor's `actorType` (the commenter, or the resolver on an
  //     interaction-continuation wake), so an agent actor takes this path (a
  //     user's throws without writing).
  //   - `budget.blocked` is the sharpest case: the gate immediately above it
  //     passes `issueId` into `budgets.getInvocationBlock`, so the issue binding is not
  //     merely present on the row, it is what the block was computed against.
  //   - `heartbeat.cooldown.active` does NOT fire on `issue_commented`:
  //     `isHeartbeatCooldownActive` is inert unless `source === "timer"`, and the
  //     gate then exempts only `schedulerTimerTick` (the scheduler's own ticks). It
  //     fires on a `source: "timer"` wake from `POST /agents/:id/wakeup`, whose
  //     schema admits that source and passes the caller's `payload` through -- the
  //     same `source === "timer"` condition `heartbeat.disabled` writes under.
  //   - `issue_execution_ownership_changed` is strictly MORE issue-scoped
  //     than the already-admitted `issue_tree_hold_active`: its enclosing
  //     block only runs after the issue is loaded by `eq(issues.id, issueId)` and it
  //     reads `issue.executionRunId` / `checkoutRunId` / `assigneeAgentId`. The
  //     `worktree_execution_cutoff` path five lines later is a direct insert
  //     and was already admitted; the two differed only by which helper they routed
  //     through, which is precisely the hand-maintenance failure this list is meant to
  //     have stopped.
  "company.inactive",
  "budget.blocked",
  "agent.not_invokable",
  "heartbeat.cooldown.active",
  "issue_execution_ownership_changed",
  // PEN-6156: the issue-monitor scheduler's three wake reasons. All three reach the
  // `reason` COLUMN through `enqueueWakeup`, and all three are issue-scoped by
  // construction -- their `payload` carries `issueId`, which is not among
  // `RECOVERY_MODEL_PROFILE_HINT_KEYS`, so `withRecoveryModelProfileHint` preserves it
  // and coalesce arm 1 (`payload ->> 'issueId'`) binds under a WHERE with no status
  // predicate.
  //
  // Neither writer-derived scan can see them, for the same reason the
  // `issue_park_expired` block above gives: these are not direct
  // `insert(agentWakeupRequests)` sites at all, and the value does not reach
  // `enqueueWakeup` as an inline literal either. `dispatchClaimedIssueMonitor` passes
  // `reason: wakeReason`, where `wakeReason` is destructured from `input` -- a function
  // PARAMETER, which resolves to nothing statically. So, like `issue_park_expired`,
  // each entry here is held by a named route test in
  // `issue-wake-diagnostics-routes.test.ts` rather than by the scan.
  //
  // Reachability is measured on the route, not inferred from the payload. Correlating
  // `heartbeat_runs.contextSnapshot.wakeReason` (the writer's own record) against what
  // this projector returned for the same wake row, 2026-11-08:
  //   - `issue_monitor_due`             8/8 exact-timestamp matches read "other",
  //                                     over 11 distinct issues
  //   - `issue_monitor_recovery`        11/14 read "other"; the other 3 matched a
  //                                     different wake row coalesced onto the same run
  //   - `issue_monitor_recovery_issue`  5/5 read "other" (PEN-5588/5589/5693/5694/5695)
  //
  // This is the largest single degradation the list has carried. Over a 13-day census
  // of 11,956 runs, `issue_monitor_due` alone is 1,817 of them (15.1%) -- more than
  // `issue_commented` (1,527) and more than any other issue-scoped reason, so "other"
  // was the MODAL answer this route gave to the one question it exists to answer.
  // `issue_monitor_recovery` adds 94 and `issue_monitor_recovery_issue` 5.
  //
  // Deliberately NOT admitted: `issue_monitor_dispatch_watchdog`. It is the odd one of
  // the four -- `startNextQueuedRunForAgent(watchedRun.agentId, { reason })` is a
  // DISPATCHER argument, not an `agent_wakeup_requests` insert, so the watchdog writes
  // no wake row at all and nothing it does can ever reach this projector. Confirmed
  // against the same 13-day census: 0 occurrences, versus 1,817 for its sibling.
  // Listing it would assert a reachability this route does not have -- the same rule
  // the timer-scheduler and `recovery/service.ts` exclusions above are held to. The
  // negative test in `issue-wake-diagnostics-routes.test.ts` is what holds that out.
  "issue_monitor_due",
  "issue_monitor_recovery",
  "issue_monitor_recovery_issue",
]);

const ISSUE_WAKE_DIAGNOSTIC_KNOWN_STATUSES = new Set([
  "queued",
  "claimed",
  "coalesced",
  "skipped",
  "completed",
  "failed",
  "cancelled",
  "deferred_issue_execution",
]);

function dateToIso(value: Date | string | null | undefined) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function projectWakeDiagnosticSource(value: string | null) {
  if (!value) return null;
  return ISSUE_WAKE_DIAGNOSTIC_KNOWN_SOURCES.has(value) ? value : "other";
}

function projectWakeDiagnosticReason(value: string | null) {
  if (!value) return null;
  return ISSUE_WAKE_DIAGNOSTIC_KNOWN_REASONS.has(value) ? value : "other";
}

function projectWakeDiagnosticStatus(value: string) {
  return ISSUE_WAKE_DIAGNOSTIC_KNOWN_STATUSES.has(value) ? value : "other";
}

/**
 * PEN-3877: status outranks `rawError`.
 *
 * This read the other way round — `if (status === "failed" || rawError)` — and
 * the consequence was not confined to the drain. EVERY cancelled or skipped row
 * carrying an explanatory string reported `failed`, including rows predating the
 * lockless drain entirely: a `2026-09-27` `issue_dependencies_blocked`
 * cancellation on PEN-3568 reads `cancelled` in the column and reported `failed`
 * here. A status the column states outright is strictly better evidence than the
 * truthiness of a field written on both success and failure paths.
 *
 * `rawError` keeps its say in the one place it adds information the status does
 * not already carry: a row that finished `queued`/`completed`/`coalesced` and
 * nonetheless recorded an error. The drain's promoted row is the sharpest case
 * of the inversion this fixes — the drain stamps its string precisely BECAUSE it
 * succeeded, so a correct promotion rendered as a failure, and the predictable
 * next filing was "the deferred-wake drain is failing".
 */
function wakeFailureClass(
  status: string,
  rawError: string | null,
): IssueWakeDiagnosticWakeFailureClass | null {
  if (status === "failed") return "failed";
  if (status === "cancelled") return "cancelled";
  if (status === "skipped") return "skipped";
  return rawError ? "failed" : null;
}

function projectIssueWakeRequest(row: {
  agentId: string;
  source: string;
  reason: string | null;
  status: string;
  coalescedCount: number;
  runId: string | null;
  requestedAt: Date | string;
  claimedAt: Date | string | null;
  finishedAt: Date | string | null;
  error: string | null;
}, options: { includeInternalIds: boolean }): IssueWakeDiagnosticWakeRequest {
  const status = projectWakeDiagnosticStatus(row.status);
  return {
    kind: "wake_request",
    agentId: options.includeInternalIds ? row.agentId : null,
    source: projectWakeDiagnosticSource(row.source) ?? "other",
    reason: projectWakeDiagnosticReason(row.reason),
    status,
    coalescedCount: row.coalescedCount,
    runId: options.includeInternalIds ? row.runId : null,
    requestedAt: dateToIso(row.requestedAt)!,
    claimedAt: dateToIso(row.claimedAt),
    finishedAt: dateToIso(row.finishedAt),
    failureClass: wakeFailureClass(status, row.error),
    // PEN-3877: `error` is the drain's only durable evidence and this route is
    // the only surface that can read `agent_wakeup_requests` at all, so the
    // column was being read and then discarded. Projected through the writer's
    // own classifier rather than emitted raw — the column is not uniformly
    // server-authored, and the raw-blob redaction asserted in
    // `issue-wake-diagnostics-routes.test.ts` has to survive this.
    //
    // NOT gated on `includeInternalIds`: that gate exists for the internal
    // IDENTIFIERS (`agentId`, `runId`) a boundary-scoped agent must not see.
    // This is a closed set of server-authored literals about an action the
    // platform took on this issue's own wake, which is exactly what a
    // lower-privilege caller reaches this route to find out.
    disposition: locklessDeferredWakeDisposition(row.error),
  };
}

function wakeDiagnosticActivityAction(action: string) {
  return action === "issue.tree_hold_wakeup_deferred" ? action : "other";
}

function wakeDiagnosticActivityEntityType(entityType: string) {
  return entityType === "issue" || entityType === "agent_wakeup_request" ? entityType : "other";
}

function projectIssueWakeActivityRecord(
  row: {
    action: string;
    entityType: string;
    entityId: string;
    agentId: string | null;
    runId: string | null;
    details: Record<string, unknown> | null;
    createdAt: Date | string;
  },
  issueId: string,
  options: { includeInternalIds: boolean },
): IssueWakeDiagnosticActivityRecord {
  const details = row.details && typeof row.details === "object" ? row.details : {};
  const action = wakeDiagnosticActivityAction(row.action);
  const rootIssueId = readNonEmptyString(details["rootIssueId"]);
  const detailIssueId = readNonEmptyString(details["issueId"]);
  const projectedRootIssueId =
    rootIssueId === issueId || detailIssueId === issueId || (row.entityType === "issue" && row.entityId === issueId)
      ? issueId
      : null;

  return {
    kind: "activity",
    action,
    entityType: wakeDiagnosticActivityEntityType(row.entityType),
    agentId: options.includeInternalIds ? row.agentId ?? readNonEmptyString(details["agentId"]) : null,
    runId: options.includeInternalIds ? row.runId : null,
    createdAt: dateToIso(row.createdAt)!,
    source: projectWakeDiagnosticSource(readNonEmptyString(details["source"])),
    requestedReason: projectWakeDiagnosticReason(readNonEmptyString(details["requestedReason"])),
    previousReason: projectWakeDiagnosticReason(readNonEmptyString(details["previousReason"])),
    rootIssueId: projectedRootIssueId,
    holdId: options.includeInternalIds ? readNonEmptyString(details["holdId"]) : null,
    summary: action === "issue.tree_hold_wakeup_deferred"
      ? "Wake was deferred because an active issue-tree hold was present."
      : "Wake-related activity was recorded.",
  };
}

function issueWakeDiagnosticEventTimestamp(event: IssueWakeDiagnosticEvent) {
  const timestamp = event.kind === "wake_request" ? event.requestedAt : event.createdAt;
  return new Date(timestamp).getTime();
}

function wakeDiagnosticReasonPhrase(reason: string | null) {
  return reason ? ` for ${reason}` : "";
}

function buildIssueWakeDiagnosis(input: {
  issue: IssueBlockerDiagnosticIssueSummary;
  events: IssueWakeDiagnosticEvent[];
  blockerDiagnostics: IssueBlockerDiagnosticsResponse;
  truncated: boolean;
  degradedSections?: { wakeRequests: boolean; activityRecords: boolean };
  maxWakeRequests: number;
  maxActivityRecords: number;
  lookbackDays: number;
  statementTimeoutMs?: number;
}) {
  // PEN-6085: degradation is reported FIRST and outranks truncation. A degraded
  // section was not read at all, so every downstream branch here -- all of which
  // reason from `events[0]` -- would be drawing a confident conclusion from an
  // incomplete list. Saying "the most recent wake was X" when the wake table
  // could not be read is exactly the wrong answer for an audit surface.
  const degraded = input.degradedSections;
  if (degraded?.wakeRequests || degraded?.activityRecords) {
    const missing = [
      degraded.wakeRequests ? "wake requests" : null,
      degraded.activityRecords ? "activity records" : null,
    ].filter((part): part is string => part !== null);
    return `Wake diagnostics for ${blockerDiagnosticLabel(input.issue)} are INCOMPLETE: ${missing.join(
      " and ",
    )} could not be read within ${input.statementTimeoutMs ?? 0}ms and were returned empty. Absence of events in a degraded section is not evidence that none exist.`;
  }

  if (input.truncated) {
    return `Wake diagnostics for ${blockerDiagnosticLabel(input.issue)} are truncated to ${
      input.maxWakeRequests
    } wake requests and ${input.maxActivityRecords} activity records over ${
      input.lookbackDays
    } days, so the diagnosis only covers returned records.`;
  }

  const latest = input.events[0];
  if (latest?.kind === "activity" && latest.action === "issue.tree_hold_wakeup_deferred") {
    return `The most recent wake-related activity for ${blockerDiagnosticLabel(
      input.issue,
    )} was deferred by an active issue-tree hold.`;
  }
  if (latest?.kind === "wake_request") {
    if (latest.status === "deferred_issue_execution") {
      return `The most recent wake for ${blockerDiagnosticLabel(input.issue)} is deferred${wakeDiagnosticReasonPhrase(
        latest.reason,
      )}.`;
    }
    if (latest.status === "failed") {
      return `The most recent wake for ${blockerDiagnosticLabel(input.issue)} failed${wakeDiagnosticReasonPhrase(
        latest.reason,
      )}; raw error text is withheld.`;
    }
    if (latest.status === "skipped" || latest.status === "cancelled" || latest.status === "coalesced") {
      const coalesced =
        latest.coalescedCount > 0 ? ` and coalesced ${latest.coalescedCount} additional request(s)` : "";
      return `The most recent wake for ${blockerDiagnosticLabel(input.issue)} was ${latest.status}${wakeDiagnosticReasonPhrase(
        latest.reason,
      )}${coalesced}.`;
    }
    if (latest.status === "queued" || latest.status === "claimed") {
      return `The most recent wake for ${blockerDiagnosticLabel(input.issue)} is currently ${latest.status}${wakeDiagnosticReasonPhrase(
        latest.reason,
      )}.`;
    }
    if (latest.status === "completed") {
      return `The most recent wake for ${blockerDiagnosticLabel(input.issue)} completed${wakeDiagnosticReasonPhrase(
        latest.reason,
      )}.`;
    }
  }

  if (input.events.length > 0) return null;

  const blockerDiagnostics = input.blockerDiagnostics;
  if (blockerDiagnostics.truncated) {
    return `No wake rows are visible for ${blockerDiagnosticLabel(
      input.issue,
    )} in the bounded window, and blocker diagnostics are truncated, so no wake cause is inferred.`;
  }
  if ((blockerDiagnostics.omittedUnauthorizedBlockerCount ?? 0) > 0) {
    return `No wake rows are visible for ${blockerDiagnosticLabel(
      input.issue,
    )} in the bounded window, and one or more blockers are outside this actor's authorization boundary.`;
  }
  if (input.issue.status !== "blocked" || blockerDiagnostics.blockers.length === 0) return null;

  const pendingFinalize = blockerDiagnostics.blockers.find((blocker) => blocker.isPendingFinalize);
  if (pendingFinalize) {
    return `No wake row exists for ${blockerDiagnosticLabel(input.issue)} in the bounded window. ${blockerDiagnosticLabel(
      input.issue,
    )} is waiting for ${blockerDiagnosticLabel(pendingFinalize)} to finish workspace finalization, so issue_blockers_resolved has not fired.`;
  }

  const cancelled = blockerDiagnostics.blockers.find((blocker) => blocker.status === "cancelled");
  if (cancelled) {
    return `No wake row exists for ${blockerDiagnosticLabel(input.issue)} in the bounded window. ${blockerDiagnosticLabel(
      input.issue,
    )} is blocked by ${blockerDiagnosticLabel(cancelled)}, which is cancelled; cancelled blockers do not fire issue_blockers_resolved.`;
  }

  const unresolved = blockerDiagnostics.blockers.find((blocker) => blocker.isUnresolved);
  if (unresolved) {
    return `No wake row exists for ${blockerDiagnosticLabel(input.issue)} in the bounded window. ${blockerDiagnosticLabel(
      input.issue,
    )} is blocked by ${blockerDiagnosticLabel(unresolved)}, which is ${unresolved.status}, so issue_blockers_resolved has not fired.`;
  }

  if (blockerDiagnostics.readiness?.isDependencyReady) {
    return `No wake row exists for ${blockerDiagnosticLabel(
      input.issue,
    )} in the bounded window. All visible blockers are resolved, but the issue is still blocked; this is likely a stale blocker hold or an older wake outside the lookback window.`;
  }

  return null;
}

/** Exported for tests (PEN-6085): the degraded/truncated precedence is a
 *  deliberate ordering and regressing it would re-hide an unreadable section. */
export function buildIssueWakeDiagnosticsResponse(input: {
  issue: IssueBlockerDiagnosticReadableIssue;
  wakeRequests: Array<{
    agentId: string;
    source: string;
    reason: string | null;
    status: string;
    coalescedCount: number;
    runId: string | null;
    requestedAt: Date | string;
    claimedAt: Date | string | null;
    finishedAt: Date | string | null;
    error: string | null;
  }>;
  activityRecords: Array<{
    action: string;
    entityType: string;
    entityId: string;
    agentId: string | null;
    runId: string | null;
    details: Record<string, unknown> | null;
    createdAt: Date | string;
  }>;
  blockerDiagnostics: IssueBlockerDiagnosticsResponse;
  truncatedWakeRequests: boolean;
  truncatedActivityRecords: boolean;
  degradedWakeRequests?: boolean;
  degradedActivityRecords?: boolean;
  includeInternalIds: boolean;
  maxWakeRequests?: number;
  maxActivityRecords?: number;
  lookbackDays?: number;
  statementTimeoutMs?: number;
}): IssueWakeDiagnosticsResponse {
  const issue = toIssueBlockerDiagnosticSummary(input.issue);
  const events: IssueWakeDiagnosticEvent[] = [
    ...input.wakeRequests.map((record) =>
      projectIssueWakeRequest(record, { includeInternalIds: input.includeInternalIds }),
    ),
    ...input.activityRecords.map((record) =>
      projectIssueWakeActivityRecord(record, issue.id, { includeInternalIds: input.includeInternalIds }),
    ),
  ].sort((left, right) => issueWakeDiagnosticEventTimestamp(right) - issueWakeDiagnosticEventTimestamp(left));
  const truncated = input.truncatedWakeRequests || input.truncatedActivityRecords;
  const maxWakeRequests = input.maxWakeRequests ?? ISSUE_WAKE_DIAGNOSTICS_MAX_WAKE_REQUESTS;
  const maxActivityRecords = input.maxActivityRecords ?? ISSUE_WAKE_DIAGNOSTICS_MAX_ACTIVITY_RECORDS;
  const lookbackDays = input.lookbackDays ?? ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS;
  const statementTimeoutMs = input.statementTimeoutMs ?? ISSUE_WAKE_DIAGNOSTICS_STATEMENT_TIMEOUT_MS;
  const degradedSections = {
    wakeRequests: input.degradedWakeRequests ?? false,
    activityRecords: input.degradedActivityRecords ?? false,
  };
  const degraded = degradedSections.wakeRequests || degradedSections.activityRecords;
  const diagnosis = buildIssueWakeDiagnosis({
    issue,
    events,
    blockerDiagnostics: input.blockerDiagnostics,
    truncated,
    degradedSections,
    maxWakeRequests,
    maxActivityRecords,
    lookbackDays,
    statementTimeoutMs,
  });

  return {
    issue,
    diagnosis,
    likelyReason: diagnosis,
    events,
    wakeRequestCount: input.wakeRequests.length,
    activityRecordCount: input.activityRecords.length,
    truncated,
    truncatedSections: {
      wakeRequests: input.truncatedWakeRequests,
      activityRecords: input.truncatedActivityRecords,
    },
    degraded,
    degradedSections,
    caps: {
      maxWakeRequests,
      maxActivityRecords,
      lookbackDays,
      statementTimeoutMs,
    },
  };
}

type IssueSubtreeDiagnosticAuthzNode = IssueBlockerDiagnosticAuthzIssue & {
  depth: number;
  createdAt: Date | string;
  updatedAt: Date | string;
};

type IssueSubtreeDiagnosticBlockerAuthzRow = IssueBlockerDiagnosticAuthzIssue & {
  blockedIssueId: string;
  relationCreatedAt: Date | string;
};

type IssueSubtreeDiagnosticWakeRequestRow = {
  issueId: string;
  agentId: string;
  source: string;
  reason: string | null;
  status: string;
  coalescedCount: number;
  runId: string | null;
  requestedAt: Date | string;
  claimedAt: Date | string | null;
  finishedAt: Date | string | null;
  error: string | null;
};

type IssueSubtreeDiagnosticActivityRow = {
  issueId: string;
  action: string;
  entityType: string;
  entityId: string;
  agentId: string | null;
  runId: string | null;
  details: Record<string, unknown> | null;
  createdAt: Date | string;
};

function groupByIssueId<T extends { issueId: string }>(rows: T[]) {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const issueRows = map.get(row.issueId) ?? [];
    issueRows.push(row);
    map.set(row.issueId, issueRows);
  }
  return map;
}

function groupBlockersByBlockedIssueId(rows: IssueSubtreeDiagnosticBlockerAuthzRow[]) {
  const map = new Map<string, IssueSubtreeDiagnosticBlockerAuthzRow[]>();
  for (const row of rows) {
    const issueRows = map.get(row.blockedIssueId) ?? [];
    issueRows.push(row);
    map.set(row.blockedIssueId, issueRows);
  }
  return map;
}

function issueSubtreeEdgeTimestamp(edge: IssueSubtreeDiagnosticEdge) {
  return edge.timestamp ? new Date(edge.timestamp).getTime() : 0;
}

function buildIssueSubtreeDiagnosis(input: {
  issue: IssueBlockerDiagnosticIssueSummary;
  nodes: IssueSubtreeDiagnosticNode[];
  omittedUnauthorizedNodeCount: number | null;
  truncated: boolean;
  caps: IssueSubtreeDiagnosticsResponse["caps"];
}) {
  if (input.truncated) {
    return `Subtree diagnostics for ${blockerDiagnosticLabel(input.issue)} are bounded to depth ${
      input.caps.maxDepth
    } and ${input.caps.maxNodes} nodes, so the diagnosis only covers returned visible nodes.`;
  }
  if ((input.omittedUnauthorizedNodeCount ?? 0) > 0) {
    return `One or more subtree nodes under ${blockerDiagnosticLabel(
      input.issue,
    )} are outside this actor's authorization boundary, so this diagnosis only covers visible nodes.`;
  }

  const blockedNodeWithDiagnosis = input.nodes.find((node) => node.issue.status === "blocked" && node.diagnosis);
  const firstNodeWithDiagnosis = blockedNodeWithDiagnosis ?? input.nodes.find((node) => node.diagnosis);
  if (!firstNodeWithDiagnosis?.diagnosis) return null;

  return `${blockerDiagnosticLabel(firstNodeWithDiagnosis.issue)} appears to be the subtree stall point: ${
    firstNodeWithDiagnosis.diagnosis
  }`;
}

function buildIssueSubtreeDiagnosticsResponse(input: {
  issue: IssueBlockerDiagnosticReadableIssue;
  nodes: IssueSubtreeDiagnosticAuthzNode[];
  visibleNodes: IssueSubtreeDiagnosticAuthzNode[];
  blockersByIssueId: Map<string, IssueSubtreeDiagnosticBlockerAuthzRow[]>;
  visibleBlockers: IssueSubtreeDiagnosticBlockerAuthzRow[];
  readinessByIssueId: Map<string, {
    allBlockersDone: boolean;
    isDependencyReady: boolean;
    unresolvedBlockerIssueIds: string[];
    pendingFinalizeBlockerIssueIds: string[];
  }>;
  wakeRequestsByIssueId: Map<string, IssueSubtreeDiagnosticWakeRequestRow[]>;
  activityRecordsByIssueId: Map<string, IssueSubtreeDiagnosticActivityRow[]>;
  truncatedNodes: boolean;
  truncatedDepth: boolean;
  truncatedBlockerIssueIds: Set<string>;
  truncatedWakeIssueIds: Set<string>;
  truncatedActivityIssueIds: Set<string>;
  includeInternalIds: boolean;
  caps: IssueSubtreeDiagnosticsResponse["caps"];
}): IssueSubtreeDiagnosticsResponse {
  const issue = toIssueBlockerDiagnosticSummary(input.issue);
  const visibleNodeIds = new Set(input.visibleNodes.map((node) => node.id));
  const visibleBlockerIdsByIssueId = groupBlockersByBlockedIssueId(input.visibleBlockers);
  const omittedUnauthorizedNodeCount = input.truncatedNodes || input.truncatedDepth
    ? null
    : input.nodes.filter((node) => !visibleNodeIds.has(node.id)).length;
  const nodeResponses: IssueSubtreeDiagnosticNode[] = [];
  const edges: IssueSubtreeDiagnosticEdge[] = [];

  for (const node of input.visibleNodes) {
    const rawBlockers = input.blockersByIssueId.get(node.id) ?? [];
    const visibleBlockers = visibleBlockerIdsByIssueId.get(node.id) ?? [];
    const blockerResponse = buildIssueBlockerDiagnosticsResponse({
      issue: node,
      blockers: rawBlockers,
      visibleBlockers,
      readiness: input.readinessByIssueId.get(node.id) ?? {
        allBlockersDone: true,
        isDependencyReady: true,
        unresolvedBlockerIssueIds: [],
        pendingFinalizeBlockerIssueIds: [],
      },
      truncated: input.truncatedBlockerIssueIds.has(node.id),
      maxBlockers: input.caps.maxBlockersPerNode,
    });
    const wakeResponse = buildIssueWakeDiagnosticsResponse({
      issue: node,
      wakeRequests: input.wakeRequestsByIssueId.get(node.id) ?? [],
      activityRecords: input.activityRecordsByIssueId.get(node.id) ?? [],
      blockerDiagnostics: blockerResponse,
      truncatedWakeRequests: input.truncatedWakeIssueIds.has(node.id),
      truncatedActivityRecords: input.truncatedActivityIssueIds.has(node.id),
      includeInternalIds: input.includeInternalIds,
      maxWakeRequests: input.caps.maxWakeRequestsPerNode,
      maxActivityRecords: input.caps.maxActivityRecordsPerNode,
      lookbackDays: input.caps.lookbackDays,
    });
    const nodeDiagnosis = wakeResponse.diagnosis ?? blockerResponse.diagnosis;

    if (node.parentId && visibleNodeIds.has(node.parentId)) {
      edges.push({
        kind: "parent",
        fromIssueId: node.parentId,
        toIssueId: node.id,
        timestamp: dateToIso(node.createdAt),
      });
    }
    for (const blocker of visibleBlockers) {
      edges.push({
        kind: "blocks",
        fromIssueId: blocker.id,
        toIssueId: node.id,
        timestamp: dateToIso(blocker.relationCreatedAt),
      });
    }
    for (const event of wakeResponse.events) {
      if (event.kind === "wake_request") {
        edges.push({
          kind: "wake_request",
          issueId: node.id,
          agentId: event.agentId,
          reason: event.reason,
          status: event.status,
          timestamp: event.requestedAt,
        });
      } else {
        edges.push({
          kind: "activity",
          issueId: node.id,
          action: event.action,
          timestamp: event.createdAt,
        });
      }
    }

    nodeResponses.push({
      issue: toIssueBlockerDiagnosticSummary(node),
      parentId: node.parentId && visibleNodeIds.has(node.parentId) ? node.parentId : null,
      depth: node.depth,
      diagnosis: nodeDiagnosis,
      likelyReason: nodeDiagnosis,
      blockers: blockerResponse.blockers,
      blockerReadiness: blockerResponse.readiness,
      omittedUnauthorizedBlockerCount: blockerResponse.omittedUnauthorizedBlockerCount,
      wakeEvents: wakeResponse.events,
      wakeRequestCount: wakeResponse.wakeRequestCount,
      activityRecordCount: wakeResponse.activityRecordCount,
      truncated: blockerResponse.truncated || wakeResponse.truncated,
      truncatedSections: {
        blockers: blockerResponse.truncated,
        wakeRequests: wakeResponse.truncatedSections.wakeRequests,
        activityRecords: wakeResponse.truncatedSections.activityRecords,
      },
    });
  }

  edges.sort((left, right) => issueSubtreeEdgeTimestamp(right) - issueSubtreeEdgeTimestamp(left));
  const truncatedSections = {
    nodes: input.truncatedNodes,
    depth: input.truncatedDepth,
    blockers: input.truncatedBlockerIssueIds.size > 0,
    wakeRequests: input.truncatedWakeIssueIds.size > 0,
    activityRecords: input.truncatedActivityIssueIds.size > 0,
  };
  const truncated = Object.values(truncatedSections).some(Boolean);
  const diagnosis = buildIssueSubtreeDiagnosis({
    issue,
    nodes: nodeResponses,
    omittedUnauthorizedNodeCount,
    truncated,
    caps: input.caps,
  });

  return {
    issue,
    diagnosis,
    likelyReason: diagnosis,
    nodes: nodeResponses,
    edges,
    nodeCount: nodeResponses.length,
    omittedUnauthorizedNodeCount,
    truncated,
    truncatedSections,
    caps: input.caps,
  };
}

const ACTIVE_REVIEW_APPROVAL_STATUSES = new Set(["pending", "revision_requested"]);
const REVIEW_PATH_INTERACTION_KINDS = new Set([
  "ask_user_questions",
  "request_confirmation",
  "request_checkbox_confirmation",
  "suggest_tasks",
]);

const INVALID_AGENT_IN_REVIEW_DISPOSITION_MESSAGE =
  "invalid_issue_disposition: Agent-authored updates that move an issue to in_review must include a real review path. " +
  "This request would leave the issue in_review without anyone or anything owning the next action. " +
  "Keep working instead of moving to review, create a request_confirmation or ask_user_questions interaction, " +
  "link or request a pending approval, assign a human reviewer with assigneeUserId, set a typed executionState.currentParticipant through an execution policy, " +
  "or schedule an issue monitor for an external review/check with a nextCheckAt in the future — a lapsed or past-dated monitor is not a review path, " +
  "because the strandedness sweep has already stopped counting it. " +
  "A live deliberate park (parkedDisposition / parkedUntil) is NOT on this list, and its absence is a decision rather than an oversight (BLO-33572): " +
  "a park records that nobody is acting on this row until a stated deadline, which is the opposite of what in_review asserts, and it expires on its own — " +
  "so admitting it here would reach in_review with no reviewer at all and merely defer this same refusal to the park's deadline. " +
  "Both strandedness sweeps count a live park, on any status — the liveness classifier stops flagging the row, and the dispatch sweep stops re-driving it (PEN-4871) — " +
  "which is the point: park the row on the status that is actually true (todo/backlog) instead of moving it to review. " +
  "After creating one of those review paths, retry the status update.";

function isPendingIssueThreadInteractionReviewPath(interaction: { kind: string; status: string }) {
  return interaction.status === "pending" && REVIEW_PATH_INTERACTION_KINDS.has(interaction.kind);
}

function executionPrincipalsEqual(
  left: ParsedExecutionState["currentParticipant"] | null,
  right: ParsedExecutionState["currentParticipant"] | null,
) {
  if (!left || !right || left.type !== right.type) return false;
  return left.type === "agent" ? left.agentId === right.agentId : left.userId === right.userId;
}

function actorMatchesExecutionParticipant(
  actor: { actorType: "user" | "agent"; actorId: string },
  participant: ParsedExecutionState["currentParticipant"] | null,
) {
  if (!participant) return false;
  // Require the actor kind to match the participant kind before comparing ids. Without this
  // an agent and a user that happen to share an id value would falsely satisfy participant
  // gating on the auto-approval path.
  if (participant.type !== actor.actorType) return false;
  return participant.type === "agent" ? participant.agentId === actor.actorId : participant.userId === actor.actorId;
}

// Negation/rejection markers that invalidate an otherwise approval-looking heading.
// Match common phrasings ("NOT APPROVED", "Do not approve", "Not approving", "Changes requested",
// "Rejected", "Denied", "Blocked") so a reviewer comment intending to reject cannot auto-complete
// the issue. We rely on the heading being a single line, so testing the heading text alone is safe.
const APPROVAL_NEGATION_REGEX =
  /\b(?:NOT|REJECT(?:ED|ING|S)?|DENY|DENIED|DENYING|BLOCK(?:ED|ING|S)?|CHANGES?\s+REQUESTED)\b/i;

function isApprovalReviewComment(body: string) {
  const normalized = body.replace(/\r\n?/g, "\n");
  const headingMatch = normalized.match(/(?:^|\n)##\s*Review:\s*([^\n]*)/i);
  if (headingMatch) {
    const headingText = headingMatch[1];
    if (/\bAPPROVED\b/i.test(headingText) && !APPROVAL_NEGATION_REGEX.test(headingText)) {
      return true;
    }
  }
  // Require the `kind: review` and `decision: approved` lines to appear on truly consecutive
  // lines (no blank-line separation) so prose like "the previous sprint decision: approved"
  // can't combine with an unrelated `kind: review` line elsewhere in the body to trigger
  // auto-approval. Use `[ \t]*` between the lines so `\s*` does not silently swallow a newline.
  return (
    /^[ \t]*kind[ \t]*:[ \t]*review[ \t]*\n[ \t]*decision[ \t]*:[ \t]*approved[ \t]*$/im.test(normalized)
    || /^[ \t]*decision[ \t]*:[ \t]*approved[ \t]*\n[ \t]*kind[ \t]*:[ \t]*review[ \t]*$/im.test(normalized)
  );
}

function buildExecutionStageWakeContext(input: {
  state: ParsedExecutionState;
  wakeRole: ExecutionStageWakeContext["wakeRole"];
  allowedActions: string[];
}): ExecutionStageWakeContext {
  return {
    wakeRole: input.wakeRole,
    stageId: input.state.currentStageId,
    stageType: input.state.currentStageType,
    currentParticipant: input.state.currentParticipant,
    returnAssignee: input.state.returnAssignee,
    reviewRequest: input.state.reviewRequest ?? null,
    lastDecisionOutcome: input.state.lastDecisionOutcome,
    allowedActions: input.allowedActions,
  };
}

function summarizeIssueRelationForActivity(relation: {
  id: string;
  identifier: string | null;
  title: string;
}): ActivityIssueRelationSummary {
  return {
    id: relation.id,
    identifier: relation.identifier,
    title: relation.title,
  };
}

const defaultCompanySearchRateLimiter = createCompanySearchRateLimiter();

function companySearchRateLimitActor(req: Request, companyId: string) {
  if (req.actor.type === "agent") {
    return {
      companyId,
      actorType: "agent" as const,
      actorId: req.actor.agentId ?? req.actor.keyId ?? "unknown-agent",
    };
  }
  return {
    companyId,
    actorType: "board" as const,
    actorId: req.actor.userId ?? req.actor.source ?? "board",
  };
}

function summarizeIssueReferenceActivityDetails(input:
  | {
      addedReferencedIssues: ActivityIssueRelationSummary[];
      removedReferencedIssues: ActivityIssueRelationSummary[];
      currentReferencedIssues: ActivityIssueRelationSummary[];
    }
  | null
  | undefined,
) {
  if (!input) return {};
  return {
    ...(input.addedReferencedIssues.length > 0 ? { addedReferencedIssues: input.addedReferencedIssues } : {}),
    ...(input.removedReferencedIssues.length > 0 ? { removedReferencedIssues: input.removedReferencedIssues } : {}),
    ...(input.currentReferencedIssues.length > 0 ? { currentReferencedIssues: input.currentReferencedIssues } : {}),
  };
}

function monitorPoliciesEqual(left: NormalizedExecutionPolicy | null, right: NormalizedExecutionPolicy | null) {
  return JSON.stringify(left?.monitor ?? null) === JSON.stringify(right?.monitor ?? null);
}

function applyActorMonitorScheduledBy(
  policy: NormalizedExecutionPolicy | null,
  actorType: "agent" | "user",
  managerMonitorRearmAuthorized = false,
) {
  return setIssueExecutionPolicyMonitorScheduledBy(
    policy,
    actorType === "user" ? "board" : managerMonitorRearmAuthorized ? "manager" : "assignee",
  );
}

// `assertCanManageIssueMonitor` moved into the `issueRoutes` factory (BLO-32774).
// It now consults the actor's recovery run class, which needs `loadActorRunContext`
// and `recordDeniedIssueWrite` — both factory-scoped, both closing over `db`, which
// is only a *type* import at module level. Review the move with `git diff -w`.

function isCurrentIssueExecutionRun(
  req: Request,
  issue: { checkoutRunId?: string | null; executionRunId?: string | null },
) {
  if (req.actor.type !== "agent") return false;
  const runId = req.actor.runId;
  if (!runId) return false;
  const ownsCheckout = issue.checkoutRunId === runId;
  const ownsExecution = issue.executionRunId === runId;
  return (
    (ownsCheckout || ownsExecution) &&
    (issue.checkoutRunId == null || ownsCheckout) &&
    (issue.executionRunId == null || ownsExecution)
  );
}

// BLO-22666 / BLO-18858: a pending `in_review` stage that is live-locked belongs
// to exactly one run. Reports the *second run of the issue's own assignee* — the
// only actor that both (a) clears every ordinary authorization boundary and (b)
// has no business mutating or deciding the stage the lock holder is sitting on.
//
// Deliberately narrow, and the narrowness is the point: by the time callers reach
// this, the actor may legitimately be a mention-granted peer reviewer, a
// manager-chain actor, a recovery owner, a human, or a `currentParticipant` that
// has drifted off `assigneeAgentId`. None of those hold the checkout and all of
// them are supposed to be able to approve, so the `assigneeAgentId === actor`
// term must stay. Widening past it re-breaks the approval-by-comment path this
// issue exists to protect.
function isForeignRunOfLockedPendingReview(
  req: Request,
  issue: {
    status: string;
    assigneeAgentId?: string | null;
    checkoutRunId?: string | null;
    executionRunId?: string | null;
    executionState?: unknown;
  },
) {
  if (req.actor.type !== "agent") return false;
  const actorAgentId = req.actor.agentId;
  if (!actorAgentId) return false;
  if (issue.status !== "in_review") return false;
  if (issue.assigneeAgentId !== actorAgentId) return false;
  // An unlocked row is exactly what BLO-22666's checkout half made claimable;
  // fencing it here would re-close the door #1117 opened.
  if (issue.checkoutRunId == null && issue.executionRunId == null) return false;
  if (parseIssueExecutionState(issue.executionState)?.status !== "pending") return false;
  return !isCurrentIssueExecutionRun(req, issue);
}

function summarizeIssueMonitor(
  issue: {
    monitorNextCheckAt?: Date | null;
    monitorLastTriggeredAt?: Date | null;
    monitorAttemptCount?: number | null;
    monitorNotes?: string | null;
    monitorScheduledBy?: string | null;
    executionState?: unknown;
  },
  policy: NormalizedExecutionPolicy | null,
) {
  const state = parseIssueExecutionState(issue.executionState);
  return {
    nextCheckAt: issue.monitorNextCheckAt?.toISOString() ?? policy?.monitor?.nextCheckAt ?? null,
    lastTriggeredAt: issue.monitorLastTriggeredAt?.toISOString() ?? state?.monitor?.lastTriggeredAt ?? null,
    attemptCount: issue.monitorAttemptCount ?? state?.monitor?.attemptCount ?? 0,
    notes: policy?.monitor?.notes ?? issue.monitorNotes ?? state?.monitor?.notes ?? null,
    scheduledBy: issue.monitorScheduledBy ?? policy?.monitor?.scheduledBy ?? state?.monitor?.scheduledBy ?? null,
    kind: policy?.monitor?.kind ?? state?.monitor?.kind ?? null,
    serviceName: policy?.monitor?.serviceName ?? state?.monitor?.serviceName ?? null,
    externalRef: redactIssueMonitorExternalRef(policy?.monitor?.externalRef ?? state?.monitor?.externalRef ?? null),
    timeoutAt: policy?.monitor?.timeoutAt ?? state?.monitor?.timeoutAt ?? null,
    maxAttempts: policy?.monitor?.maxAttempts ?? state?.monitor?.maxAttempts ?? null,
    recoveryPolicy: policy?.monitor?.recoveryPolicy ?? state?.monitor?.recoveryPolicy ?? null,
    status: state?.monitor?.status ?? (policy?.monitor ? "scheduled" : null),
    clearReason: state?.monitor?.clearReason ?? null,
  };
}

function activityExecutionParticipantKey(participant: ActivityExecutionParticipant): string {
  return participant.type === "agent" ? `agent:${participant.agentId}` : `user:${participant.userId}`;
}

function summarizeExecutionParticipants(
  policy: NormalizedExecutionPolicy | null,
  stageType: NormalizedExecutionPolicy["stages"][number]["type"],
): ActivityExecutionParticipant[] {
  const stage = policy?.stages.find((candidate) => candidate.type === stageType);
  return (
    stage?.participants.map((participant) => ({
      type: participant.type,
      agentId: participant.agentId ?? null,
      userId: participant.userId ?? null,
    })) ?? []
  );
}

function isClosedIssueStatus(status: string | null | undefined): status is "done" | "cancelled" {
  return status === "done" || status === "cancelled";
}

/**
 * What one `agent://` mention did, as the mention-wake paths decide it.
 *
 * `granted_without_wake` is the case PEN-6035 exists for: the author WAS
 * entitled, so `agentHasMentionGrantOnIssue` will re-derive standing
 * `issue:comment` access from this comment row forever after, and no wake was
 * raised because the row is closed.
 */
type IssueMentionWakeVerdict = "wake" | "granted_without_wake" | "without_grant";

/**
 * The whole mention-wake decision, in one place.
 *
 * PEN-6035. Every mention-wake site used to spell this as two consecutive
 * `continue` guards, and the receipt (`mentionsWithoutGrant`) re-expressed only
 * the second of them. That is how a mention could grant standing access, wake
 * nobody, and come back on the receipt looking exactly like a delivered one:
 * the receipt modelled entitlement and the wake carried entitlement AND a
 * status term, so the two were never the same statement.
 *
 * Both the wake sites and the receipt now read this one function, so a term
 * added here reaches the behaviour and the report in the same edit. A second
 * derivation of "would this have woken?" is precisely the PEN-5846 defect — one
 * rule written down twice, free to drift — and reproducing it on the reporting
 * side would be worse than the gap it closes, because the receipt would then be
 * affirmatively wrong rather than merely silent.
 *
 * `reopened` is the inline sites' `&& !reopened`. The keyed path passes `false`
 * and cannot do otherwise: `POST /issues/:id/comments` refuses an
 * `idempotencyKey` together with any move-to-todo, so by the time the keyed
 * builder runs a reopen has either already rewritten the status or been
 * refused.
 */
function classifyIssueMentionWake(input: {
  mentionedAgentId: string;
  issueStatus: string | null | undefined;
  reopened: boolean;
  issueAssigneeAgentId: string | null | undefined;
  authorAgentId: string | null;
  authorUserIsActiveMember: boolean;
}): IssueMentionWakeVerdict {
  // Entitlement first, and the order is a reporting decision rather than a
  // behavioural one — every non-`wake` verdict leads to the same `continue`.
  // An unentitled mention confers nothing on a closed row either, so asking
  // about the grant first keeps `without_grant` meaning exactly what it meant
  // before this function existed, on rows of every status.
  if (!commentAuthorCanGrantIssueMention({
    mentionedAgentId: input.mentionedAgentId,
    issueAssigneeAgentId: input.issueAssigneeAgentId ?? null,
    authorAgentId: input.authorAgentId,
    authorUserIsActiveMember: input.authorUserIsActiveMember,
  })) return "without_grant";
  if (isClosedIssueStatus(input.issueStatus) && !input.reopened) return "granted_without_wake";
  return "wake";
}

function shouldImplicitlyMoveCommentedIssueToTodo(input: {
  issueStatus: string | null | undefined;
  assigneeAgentId: string | null | undefined;
  actorType: "agent" | "user";
  actorId: string;
  actorRunId: string | null | undefined;
  checkoutRunId: string | null | undefined;
  executionRunId: string | null | undefined;
}) {
  // Local-CLI agents post comments under user auth, so the actor.type is "user"
  // even though the comment originates from the same heartbeat run that owns
  // the issue lock. Without this guard, an agent that closes its own issue and
  // then posts a follow-up comment in the same run silently reopens it.
  // Suppress the implicit move whenever the comment's source run matches the
  // issue's checkout/execution run.
  if (
    typeof input.actorRunId === "string"
    && input.actorRunId.length > 0
    && (input.actorRunId === input.checkoutRunId || input.actorRunId === input.executionRunId)
  ) {
    return false;
  }
  // Only human comments should implicitly reopen finished work.
  // Agent-authored comments remain communicative unless reopen was explicit.
  if (input.actorType !== "user") return false;
  if (!isClosedIssueStatus(input.issueStatus) && input.issueStatus !== "blocked") return false;
  if (typeof input.assigneeAgentId !== "string" || input.assigneeAgentId.length === 0) return false;
  return true;
}

function shouldHumanCommentResumeInProgressScheduledRetry(input: {
  hasComment: boolean;
  issueStatus: string | null | undefined;
  assigneeAgentId: string | null | undefined;
  actorType: "agent" | "user";
}) {
  if (!input.hasComment) return false;
  if (input.actorType !== "user") return false;
  if (input.issueStatus !== "in_progress") return false;
  return typeof input.assigneeAgentId === "string" && input.assigneeAgentId.length > 0;
}

function isExplicitResumeCapableStatus(status: string | null | undefined) {
  return status === "done" || status === "blocked" || status === "todo" || status === "in_progress";
}

// Log-class comment from the assignee agent on a terminal (done/cancelled)
// issue is not a reopen signal. When the caller did not pass `resume: true`,
// this forces the reopen path off even if `reopen: true` was sent.
function isAssigneeSelfCommentOnTerminalIssue(input: {
  hasCommentBody: boolean;
  resumeRequested: boolean;
  issueStatus: string | null | undefined;
  assigneeAgentId: string | null | undefined;
  actorType: "agent" | "user";
  actorId: string;
}) {
  if (!input.hasCommentBody) return false;
  if (input.resumeRequested) return false;
  if (!isClosedIssueStatus(input.issueStatus)) return false;
  if (typeof input.assigneeAgentId !== "string" || input.assigneeAgentId.length === 0) return false;
  if (input.actorType !== "agent") return false;
  return input.actorId === input.assigneeAgentId;
}

function readToolActionExecutionStatus(value: unknown) {
  return value === "approved"
    || value === "executing"
    || value === "executed"
    || value === "failed"
    || value === "expired"
    ? value
    : null;
}

function readToolActionContinuationContext(interaction: {
  status: string;
  payload?: unknown;
  result?: unknown;
}) {
  const payload = readObject(interaction.payload);
  const toolActionPayload = readObject(payload.toolAction);
  const toolName = readNonEmptyString(toolActionPayload.toolName);
  const actionRequestId = readNonEmptyString(toolActionPayload.actionRequestId);
  if (!toolName || !actionRequestId) return null;

  const result = readObject(interaction.result);
  const toolActionResult = readObject(result.toolAction);
  const declineReason = interaction.status === "rejected"
    ? readNonEmptyString(result.reason)
    : null;
  const error = readNonEmptyString(toolActionResult.errorMessage);
  const resultSummary = readNonEmptyString(toolActionResult.resultSummary);

  if (interaction.status === "rejected") {
    return {
      toolName,
      actionRequestId,
      decision: "rejected",
      executionStatus: "rejected",
      ...(declineReason ? { declineReason } : {}),
      instructions: `the action was declined${declineReason ? `: ${declineReason}` : ""}; do not retry the same call — adjust your approach or mark the task blocked/in_review with the decline reason.`,
    };
  }

  if (interaction.status !== "accepted") return null;
  const executionStatus = readToolActionExecutionStatus(toolActionResult.status);
  if (!executionStatus) return null;

  if (executionStatus === "executed") {
    return {
      toolName,
      actionRequestId,
      decision: "accepted",
      executionStatus,
      ...(resultSummary ? { resultSummary } : {}),
      instructions: `the approved ${toolName} action already ran — do not call the tool again; continue with this result.`,
    };
  }

  if (executionStatus === "failed") {
    const failureMessage = error ?? "an unknown error";
    return {
      toolName,
      actionRequestId,
      decision: "accepted",
      executionStatus,
      ...(error ? { error } : {}),
      instructions: `the approved action ran and failed with ${failureMessage}; adjust your approach — a fresh call will open a new approval.`,
    };
  }

  return {
    toolName,
    actionRequestId,
    decision: "accepted",
    executionStatus,
    instructions: `the approved ${toolName} action is ${executionStatus}; do not call the tool again while this approval is being processed.`,
  };
}

const REQUEST_ITEM_VERDICTS_WAKE_COALESCE_WINDOW_MS = 2_000;

function buildRequestItemVerdictsWakeIdempotencyKey(args: {
  issueId: string;
  interactionId: string;
  at?: Date;
}) {
  const now = args.at ?? new Date();
  const bucket = Math.floor(now.getTime() / REQUEST_ITEM_VERDICTS_WAKE_COALESCE_WINDOW_MS);
  return `request_item_verdicts:${args.issueId}:${args.interactionId}:${bucket}`;
}

export function queueResolvedInteractionContinuationWakeup(input: {
  heartbeat: ReturnType<typeof heartbeatService>;
  issue: { id: string; assigneeAgentId: string | null; status: string };
  interaction: {
    id: string;
    kind: string;
    status: string;
    continuationPolicy: string;
    sourceCommentId?: string | null;
    sourceRunId?: string | null;
    payload?: unknown;
    result?: unknown;
  };
  actor: { actorType: "user" | "agent"; actorId: string };
  source: string;
  forceFreshSession?: boolean;
  workspaceRefreshReason?: string | null;
  newlyResolvedItemIds?: string[];
  idempotencyKey?: string | null;
  // Set on the re-wake of an acceptance that this completed decomposition had deferred.
  deferredByDecompositionId?: string;
}) {
  if (
    input.interaction.continuationPolicy !== "wake_assignee"
    && input.interaction.continuationPolicy !== "wake_assignee_on_accept"
  ) return false;
  if (
    input.interaction.continuationPolicy === "wake_assignee_on_accept"
    && input.interaction.status !== "accepted"
  ) return false;
  if (input.interaction.status === "expired") return false;
  if (!input.issue.assigneeAgentId || isClosedIssueStatus(input.issue.status)) return false;

  const forceFreshSession = input.forceFreshSession === true;
  const workspaceRefreshReason = readNonEmptyString(input.workspaceRefreshReason);
  const planTarget = readPlanConfirmationTargetForIssue(input.interaction.payload, input.issue.id);
  const interactionResult = readConfirmationResultForWake(input.interaction.result);
  const checkboxSelection = readCheckboxSelectionForWake(input.interaction);
  const toolAction = readToolActionContinuationContext(input.interaction);
  const newlyResolvedItemIds = input.newlyResolvedItemIds?.filter((value) => value.length > 0) ?? [];
  const itemVerdicts = newlyResolvedItemIds.length > 0
    ? {
        newlyResolvedItemIds,
        coalesceWindowMs: REQUEST_ITEM_VERDICTS_WAKE_COALESCE_WINDOW_MS,
      }
    : null;
  const planReviewInteraction =
    planTarget && input.interaction.kind === "request_confirmation"
      ? {
          id: input.interaction.id,
          kind: input.interaction.kind,
          status: input.interaction.status,
          target: planTarget,
          acceptedTargetRevision: input.interaction.status === "accepted" ? planTarget : null,
          result: interactionResult,
        }
      : null;
  void input.heartbeat.wakeup(input.issue.assigneeAgentId, {
    source: "automation",
    triggerDetail: "system",
    reason: "issue_commented",
    payload: {
      issueId: input.issue.id,
      interactionId: input.interaction.id,
      interactionKind: input.interaction.kind,
      interactionStatus: input.interaction.status,
      sourceCommentId: input.interaction.sourceCommentId ?? null,
      sourceRunId: input.interaction.sourceRunId ?? null,
      ...(planReviewInteraction ? { planReviewInteraction } : {}),
      ...(checkboxSelection ? { checkboxSelection } : {}),
      ...(toolAction ? { toolAction } : {}),
      ...(itemVerdicts ? { itemVerdicts, newlyResolvedItemIds } : {}),
      // Survives coalescing and deferral, so a replay can tell this wake was already requested.
      ...(input.deferredByDecompositionId
        ? {
            deferredPlanAcceptanceId: input.interaction.id,
            deferredPlanDecompositionId: input.deferredByDecompositionId,
          }
        : {}),
      mutation: "interaction",
    },
    idempotencyKey: input.idempotencyKey ?? null,
    requestedByActorType: input.actor.actorType,
    requestedByActorId: input.actor.actorId,
    contextSnapshot: {
      issueId: input.issue.id,
      taskId: input.issue.id,
      interactionId: input.interaction.id,
      interactionKind: input.interaction.kind,
      interactionStatus: input.interaction.status,
      sourceCommentId: input.interaction.sourceCommentId ?? null,
      sourceRunId: input.interaction.sourceRunId ?? null,
      ...(planReviewInteraction ? { planReviewInteraction } : {}),
      ...(checkboxSelection ? { checkboxSelection } : {}),
      ...(toolAction ? { toolAction } : {}),
      ...(itemVerdicts ? { itemVerdicts, newlyResolvedItemIds } : {}),
      wakeReason: "issue_commented",
      source: input.source,
      ...(forceFreshSession ? { forceFreshSession: true } : {}),
      ...(workspaceRefreshReason ? { workspaceRefreshReason } : {}),
      ...(input.deferredByDecompositionId && planTarget?.revisionId
        ? { rewokenPlanRevisionId: planTarget.revisionId }
        : {}),
    },
  }).catch((err) => logger.warn({
    err,
    issueId: input.issue.id,
    interactionId: input.interaction.id,
    agentId: input.issue.assigneeAgentId,
  }, "failed to wake assignee on issue interaction resolution"));
  return true;
}

// Wakes the plan acceptances deferred by claims that nothing is finishing; a wake already on record is not repeated.
export async function wakePlanAcceptancesDeferredByStaleClaims(
  db: Db,
  heartbeat: ReturnType<typeof heartbeatService>,
) {
  const svc = issueService(db);
  let woken = 0;
  for (const claim of await svc.listStalePlanDecompositionClaims()) {
    const deferred = await svc.listPlanAcceptancesDeferredBy(claim);
    for (const { issue, interaction } of deferred) {
      const planTarget = readPlanConfirmationTargetForIssue(interaction.payload, issue.id);
      if (queueResolvedInteractionContinuationWakeup({
        heartbeat,
        issue,
        interaction,
        actor: { actorType: "user", actorId: "system" },
        source: "issue.accepted_plan_decomposition_stale",
        deferredByDecompositionId: claim.id,
        forceFreshSession: planTarget !== null,
        workspaceRefreshReason: planTarget ? "accepted_plan_confirmation" : null,
      })) woken += 1;
    }
  }
  return woken;
}

function readCheckboxSelectionForWake(input: {
  kind: string;
  payload?: unknown;
  result?: unknown;
}) {
  if (input.kind !== "request_checkbox_confirmation") return null;
  const result = readObject(input.result);
  if (result.outcome !== "accepted") return null;
  const selectedOptionIds = Array.isArray(result.selectedOptionIds)
    ? result.selectedOptionIds.filter((value): value is string => typeof value === "string" && value.length > 0)
    : [];
  const payload = readObject(input.payload);
  const options = Array.isArray(payload.options)
    ? payload.options
        .map((value) => {
          const option = readObject(value);
          const id = readNonEmptyString(option.id);
          if (!id) return null;
          return {
            id,
            label: readNonEmptyString(option.label) ?? id,
            description: readNonEmptyString(option.description),
          };
        })
        .filter((value): value is { id: string; label: string; description: string | null } => Boolean(value))
    : [];
  const optionById = new Map(options.map((option) => [option.id, option]));

  return {
    prompt: readNonEmptyString(payload.prompt),
    selectedOptionIds,
    selectedOptions: selectedOptionIds.map((id) => optionById.get(id) ?? { id, label: id, description: null }),
  };
}

function diffExecutionParticipants(
  previousPolicy: NormalizedExecutionPolicy | null,
  nextPolicy: NormalizedExecutionPolicy | null,
  stageType: NormalizedExecutionPolicy["stages"][number]["type"],
) {
  const previousParticipants = summarizeExecutionParticipants(previousPolicy, stageType);
  const nextParticipants = summarizeExecutionParticipants(nextPolicy, stageType);
  const previousByKey = new Map(previousParticipants.map((participant) => [
    activityExecutionParticipantKey(participant),
    participant,
  ]));
  const nextByKey = new Map(nextParticipants.map((participant) => [
    activityExecutionParticipantKey(participant),
    participant,
  ]));

  return {
    participants: nextParticipants,
    addedParticipants: nextParticipants.filter((participant) => !previousByKey.has(activityExecutionParticipantKey(participant))),
    removedParticipants: previousParticipants.filter((participant) => !nextByKey.has(activityExecutionParticipantKey(participant))),
  };
}

function buildExecutionStageWakeup(input: {
  issueId: string;
  issueStatus: string;
  previousState: ParsedExecutionState | null;
  nextState: ParsedExecutionState | null;
  interruptedRunId: string | null;
  requestedByActorType: "user" | "agent";
  requestedByActorId: string;
}) {
  const { issueId, previousState, nextState, interruptedRunId } = input;
  if (!nextState) return null;

  // A terminal issue cannot have an actionable execution-stage participant.
  // Reopened issues carry a non-terminal post-update status at this call site.
  if (isClosedIssueStatus(input.issueStatus)) return null;

  if (nextState.status === "pending") {
    const agentId =
      nextState.currentParticipant?.type === "agent" ? (nextState.currentParticipant.agentId ?? null) : null;
    const stageChanged =
      previousState?.status !== "pending" ||
      previousState?.currentStageId !== nextState.currentStageId ||
      !executionPrincipalsEqual(previousState?.currentParticipant ?? null, nextState.currentParticipant ?? null);
    if (!agentId || !stageChanged) return null;

    const reason =
      nextState.currentStageType === "approval" ? "execution_approval_requested" : "execution_review_requested";
    const executionStage = buildExecutionStageWakeContext({
      state: nextState,
      wakeRole: nextState.currentStageType === "approval" ? "approver" : "reviewer",
      allowedActions: ["approve", "request_changes"],
    });

    return {
      agentId,
      wakeup: {
        source: "assignment" as const,
        triggerDetail: "system" as const,
        reason,
        payload: {
          issueId,
          mutation: "update",
          executionStage,
          ...(interruptedRunId ? { interruptedRunId } : {}),
        },
        requestedByActorType: input.requestedByActorType,
        requestedByActorId: input.requestedByActorId,
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: reason,
          source: "issue.execution_stage",
          executionStage,
          ...(interruptedRunId ? { interruptedRunId } : {}),
        },
      },
    };
  }

  if (nextState.status === "changes_requested") {
    const agentId = nextState.returnAssignee?.type === "agent" ? (nextState.returnAssignee.agentId ?? null) : null;
    const becameChangesRequested =
      previousState?.status !== "changes_requested" ||
      previousState?.lastDecisionId !== nextState.lastDecisionId ||
      !executionPrincipalsEqual(previousState?.returnAssignee ?? null, nextState.returnAssignee ?? null);
    if (!agentId || !becameChangesRequested) return null;

    const executionStage = buildExecutionStageWakeContext({
      state: nextState,
      wakeRole: "executor",
      allowedActions: ["address_changes", "resubmit"],
    });

    return {
      agentId,
      wakeup: {
        source: "assignment" as const,
        triggerDetail: "system" as const,
        reason: "execution_changes_requested",
        payload: {
          issueId,
          mutation: "update",
          executionStage,
          ...(interruptedRunId ? { interruptedRunId } : {}),
        },
        requestedByActorType: input.requestedByActorType,
        requestedByActorId: input.requestedByActorId,
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: "execution_changes_requested",
          source: "issue.execution_stage",
          executionStage,
          ...(interruptedRunId ? { interruptedRunId } : {}),
        },
      },
    };
  }

  return null;
}

class AutoApprovalIssueMissingError extends Error {
  constructor() {
    super("Issue not found during auto-approval transaction");
    this.name = "AutoApprovalIssueMissingError";
  }
}

function toCompactIssue(issue: any): CompactIssue {
  return {
    id: issue.id,
    companyId: issue.companyId,
    projectId: issue.projectId,
    projectWorkspaceId: issue.projectWorkspaceId,
    goalId: issue.goalId,
    parentId: issue.parentId,
    title: issue.title,
    description: issue.description,
    // PEN-4450: emitted unconditionally, never spread-on-truthy. An absent key has to
    // mean "server predates this field", so that a caller can tell deploy skew from a
    // genuine `false`; a conditional spread would collide the two.
    descriptionTruncated: issue.descriptionTruncated === true,
    status: issue.status,
    workMode: issue.workMode,
    priority: issue.priority,
    assigneeAgentId: issue.assigneeAgentId,
    assigneeUserId: issue.assigneeUserId,
    checkoutRunId: issue.checkoutRunId,
    executionRunId: issue.executionRunId,
    executionAgentNameKey: issue.executionAgentNameKey,
    executionLockedAt: issue.executionLockedAt,
    createdByAgentId: issue.createdByAgentId,
    createdByUserId: issue.createdByUserId,
    issueNumber: issue.issueNumber,
    identifier: issue.identifier,
    originKind: issue.originKind,
    originId: issue.originId,
    originRunId: issue.originRunId,
    requestDepth: issue.requestDepth,
    billingCode: issue.billingCode,
    executionWorkspaceId: issue.executionWorkspaceId,
    startedAt: issue.startedAt,
    completedAt: issue.completedAt,
    cancelledAt: issue.cancelledAt,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    ...(issue.labelIds ? { labelIds: issue.labelIds } : {}),
    ...(issue.labels ? { labels: issue.labels } : {}),
    ...(issue.blockedBy ? { blockedBy: issue.blockedBy } : {}),
    ...(issue.blockerAttention ? { blockerAttention: issue.blockerAttention } : {}),
    ...(issue.blockedInboxAttention !== undefined ? { blockedInboxAttention: issue.blockedInboxAttention } : {}),
    ...(issue.productivityReview ? { productivityReview: issue.productivityReview } : {}),
    ...(issue.scheduledRetry ? { scheduledRetry: issue.scheduledRetry } : {}),
    ...(issue.liveDescendantCount !== undefined ? { liveDescendantCount: issue.liveDescendantCount } : {}),
    ...(issue.myLastTouchAt !== undefined ? { myLastTouchAt: issue.myLastTouchAt } : {}),
    ...(issue.lastExternalCommentAt !== undefined ? { lastExternalCommentAt: issue.lastExternalCommentAt } : {}),
    ...(issue.lastActivityAt !== undefined ? { lastActivityAt: issue.lastActivityAt } : {}),
    ...(issue.isUnreadForMe !== undefined ? { isUnreadForMe: issue.isUnreadForMe } : {}),
    activeRecoveryAction: issue.activeRecoveryAction ?? null,
    successfulRunHandoff: issue.successfulRunHandoff ?? null,
  };
}

function compactIssueListEtag(issues: CompactIssue[]): string {
  const hash = createHash("sha256")
    .update(JSON.stringify(issues))
    .digest("base64url");
  return `"compact-issues:${hash}"`;
}

function requestMatchesEtag(ifNoneMatchHeader: string | undefined, etag: string): boolean {
  if (!ifNoneMatchHeader) return false;
  return ifNoneMatchHeader
    .split(",")
    .map((value) => value.trim())
    .some((value) => value === "*" || value === etag || value === `W/${etag}`);
}

const ISSUE_LIST_SERVER_CACHE_TTL_MS = 2_000;
const ISSUE_LIST_SERVER_CACHE_STALE_MS = 5_000;
export const ISSUE_LIST_SERVER_CACHE_MAX_ENTRIES = 256;
const ISSUE_LIST_STORM_WINDOW_MS = 500;
const ISSUE_LIST_STORM_THRESHOLD = 4;
const ISSUE_LIST_MAX_ACTOR_CLIENT_INFLIGHT = 8;

type IssueListPreparedResponse =
  | {
      kind: "compact";
      body: CompactIssue[];
      etag: string;
      cacheControl: string;
      // BLO-33741: carried on the prepared response, not computed at emit time,
      // so a TTL-cache hit or a coalesced waiter reports the same truncation
      // state as the request that actually did the query.
      appliedLimit: number;
      truncated: boolean;
    }
  | {
      kind: "full";
      body: unknown[];
      appliedLimit: number;
      truncated: boolean;
    };

type IssueListCacheStatus = "miss" | "hit" | "coalesced" | "stale" | "retry";

type IssueListStormEvent = {
  event: "request_storm_detected";
  route: string;
  companyId: string;
  actorType: string;
  actorIdentityHash: string;
  clientHash: string;
  cacheKeyHash: string;
  queryKeys: string[];
  identicalInFlightCount: number;
  windowMs: number;
  referer: string | null;
  visibilityHint: string | null;
};

type IssueListDiagnostics = {
  onComputeStart?: (context: { companyId: string; cacheKeyHash: string }) => void | Promise<void>;
  onStormDetected?: (event: IssueListStormEvent) => void;
};

type IssueListCacheEntry = {
  response: IssueListPreparedResponse;
  expiresAt: number;
  staleUntil: number;
};

type IssueListInflightEntry = {
  promise: Promise<IssueListPreparedResponse>;
  startedAt: number;
  waiterCount: number;
  stormLogged: boolean;
};

const issueListResponseCache = new Map<string, IssueListCacheEntry>();
const issueListInflight = new Map<string, IssueListInflightEntry>();
const issueListActorClientInflight = new Map<string, number>();

export function __getIssueListResponseCacheSizeForTests() {
  return issueListResponseCache.size;
}

export function __clearIssueListResponseCacheForTests() {
  issueListResponseCache.clear();
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("base64url").slice(0, 16);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(",")}}`;
}

function normalizeIssueListCacheValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (Array.isArray(value)) {
    return value.map(normalizeIssueListCacheValue).sort((a, b) => stableJson(a).localeCompare(stableJson(b)));
  }
  if (typeof value === "object") {
    const normalized: Record<string, unknown> = {};
    for (const [key, nestedValue] of Object.entries(value as Record<string, unknown>)) {
      const next = normalizeIssueListCacheValue(nestedValue);
      if (next !== undefined) normalized[key] = next;
    }
    return normalized;
  }
  return value;
}

function issueListActorIdentity(req: Request, companyId: string) {
  if (req.actor.type === "agent") {
    const onBehalfMembership = req.actor.onBehalfOfUserId
      ? req.actor.onBehalfOfMemberships?.find((membership) => membership.companyId === companyId) ?? null
      : null;
    const key = [
      "agent",
      companyId,
      req.actor.agentId ?? "unknown-agent",
      req.actor.keyId ?? req.actor.source ?? "agent-auth",
      req.actor.onBehalfOfUserId ?? "no-responsible-user",
      onBehalfMembership?.status ?? "no-responsible-user-status",
      onBehalfMembership?.membershipRole ?? "no-responsible-user-role",
    ].join(":");
    return { actorType: "agent", key, hash: shortHash(key) };
  }

  if (req.actor.type === "board") {
    const sessionPart = req.actor.source === "session"
      ? `cookie:${shortHash(String(req.headers.cookie ?? "no-cookie"))}`
      : req.actor.keyId ?? req.actor.source ?? "board";
    const key = [
      "board",
      companyId,
      req.actor.source ?? "board",
      req.actor.userId ?? "unknown-user",
      sessionPart,
    ].join(":");
    return { actorType: "board", key, hash: shortHash(key) };
  }

  const key = ["none", companyId, req.actor.source ?? "none"].join(":");
  return { actorType: "none", key, hash: shortHash(key) };
}

function issueListClientIdentity(req: Request) {
  const forwardedFor = Array.isArray(req.headers["x-forwarded-for"])
    ? req.headers["x-forwarded-for"][0]
    : req.headers["x-forwarded-for"];
  const client = [
    String(forwardedFor ?? req.ip ?? "unknown-ip").split(",")[0]?.trim() ?? "unknown-ip",
    req.header("user-agent") ?? "unknown-agent",
  ].join(":");
  return { key: client, hash: shortHash(client) };
}

function safeRefererPath(req: Request): string | null {
  const referer = req.header("referer");
  if (!referer) return null;
  try {
    return new URL(referer).pathname;
  } catch {
    return referer.split("?")[0]?.slice(0, 160) ?? null;
  }
}

function issueListRequestKey(input: {
  req: Request;
  companyId: string;
  normalizedQuery: Record<string, unknown>;
}) {
  const route = "GET /api/companies/:companyId/issues";
  const actor = issueListActorIdentity(input.req, input.companyId);
  const client = issueListClientIdentity(input.req);
  const normalizedQuery = normalizeIssueListCacheValue(input.normalizedQuery) as Record<string, unknown>;
  const queryKeys = Object.keys(normalizedQuery).sort();
  const key = stableJson({
    actor: actor.key,
    companyId: input.companyId,
    query: normalizedQuery,
    route,
  });
  return {
    actor,
    client,
    key,
    keyHash: shortHash(key),
    queryKeys,
    route,
  };
}

function pruneIssueListResponseCache(now: number) {
  for (const [key, entry] of issueListResponseCache) {
    if (entry.staleUntil <= now) issueListResponseCache.delete(key);
  }
}

function touchIssueListResponseCacheEntry(key: string, entry: IssueListCacheEntry) {
  issueListResponseCache.delete(key);
  issueListResponseCache.set(key, entry);
}

function trimIssueListResponseCache() {
  while (issueListResponseCache.size > ISSUE_LIST_SERVER_CACHE_MAX_ENTRIES) {
    const oldestKey = issueListResponseCache.keys().next().value as string | undefined;
    if (oldestKey === undefined) return;
    issueListResponseCache.delete(oldestKey);
  }
}

function setIssueListResponseCacheEntry(key: string, entry: IssueListCacheEntry) {
  touchIssueListResponseCacheEntry(key, entry);
  trimIssueListResponseCache();
}

export function __setIssueListResponseCacheEntryForTests(key: string, entry: IssueListCacheEntry) {
  setIssueListResponseCacheEntry(key, entry);
}

function decrementIssueListActorClientInflight(actorClientKey: string) {
  const next = (issueListActorClientInflight.get(actorClientKey) ?? 1) - 1;
  if (next <= 0) issueListActorClientInflight.delete(actorClientKey);
  else issueListActorClientInflight.set(actorClientKey, next);
}

async function coordinateIssueListGet(input: {
  req: Request;
  companyId: string;
  requestKey: ReturnType<typeof issueListRequestKey>;
  allowTtlCache: boolean;
  diagnostics?: IssueListDiagnostics;
  compute: () => Promise<IssueListPreparedResponse>;
}): Promise<{
  response: IssueListPreparedResponse | null;
  cacheStatus: IssueListCacheStatus;
  identicalInFlightCount: number;
  retryAfterSeconds?: number;
}> {
  const now = Date.now();
  pruneIssueListResponseCache(now);

  const cached = input.allowTtlCache ? issueListResponseCache.get(input.requestKey.key) : undefined;
  if (cached && cached.expiresAt > now) {
    touchIssueListResponseCacheEntry(input.requestKey.key, cached);
    return { response: cached.response, cacheStatus: "hit", identicalInFlightCount: 0 };
  }

  const existing = issueListInflight.get(input.requestKey.key);
  if (existing) {
    existing.waiterCount += 1;
    const identicalInFlightCount = existing.waiterCount + 1;
    if (
      !existing.stormLogged &&
      identicalInFlightCount >= ISSUE_LIST_STORM_THRESHOLD &&
      now - existing.startedAt <= ISSUE_LIST_STORM_WINDOW_MS
    ) {
      existing.stormLogged = true;
      const event: IssueListStormEvent = {
        event: "request_storm_detected",
        route: input.requestKey.route,
        companyId: input.companyId,
        actorType: input.requestKey.actor.actorType,
        actorIdentityHash: input.requestKey.actor.hash,
        clientHash: input.requestKey.client.hash,
        cacheKeyHash: input.requestKey.keyHash,
        queryKeys: input.requestKey.queryKeys,
        identicalInFlightCount,
        windowMs: now - existing.startedAt,
        referer: safeRefererPath(input.req),
        visibilityHint: input.req.header("x-paperclip-tab-visible") ?? null,
      };
      logger.warn(event, "request_storm_detected");
      input.diagnostics?.onStormDetected?.(event);
    }
    const response = await existing.promise;
    return { response, cacheStatus: "coalesced", identicalInFlightCount };
  }

  const actorClientKey = `${input.requestKey.actor.key}:${input.requestKey.client.key}`;
  const actorClientInflight = issueListActorClientInflight.get(actorClientKey) ?? 0;
  if (actorClientInflight >= ISSUE_LIST_MAX_ACTOR_CLIENT_INFLIGHT) {
    if (cached && cached.staleUntil > now) {
      touchIssueListResponseCacheEntry(input.requestKey.key, cached);
      return { response: cached.response, cacheStatus: "stale", identicalInFlightCount: 0 };
    }
    return { response: null, cacheStatus: "retry", identicalInFlightCount: 0, retryAfterSeconds: 1 };
  }

  issueListActorClientInflight.set(actorClientKey, actorClientInflight + 1);
  const promise = (async () => {
    await input.diagnostics?.onComputeStart?.({
      companyId: input.companyId,
      cacheKeyHash: input.requestKey.keyHash,
    });
    return input.compute();
  })();
  const inflightEntry: IssueListInflightEntry = {
    promise,
    startedAt: now,
    waiterCount: 0,
    stormLogged: false,
  };
  issueListInflight.set(input.requestKey.key, inflightEntry);

  try {
    const response = await promise;
    if (input.allowTtlCache) {
      setIssueListResponseCacheEntry(input.requestKey.key, {
        response,
        expiresAt: Date.now() + ISSUE_LIST_SERVER_CACHE_TTL_MS,
        staleUntil: Date.now() + ISSUE_LIST_SERVER_CACHE_STALE_MS,
      });
    }
    return { response, cacheStatus: "miss", identicalInFlightCount: 1 };
  } finally {
    if (issueListInflight.get(input.requestKey.key) === inflightEntry) {
      issueListInflight.delete(input.requestKey.key);
    }
    decrementIssueListActorClientInflight(actorClientKey);
  }
}

function estimatedJsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function logIssueListRequest(input: {
  req: Request;
  res: Response;
  companyId: string;
  requestKey: ReturnType<typeof issueListRequestKey>;
  startedAt: number;
  cacheStatus: IssueListCacheStatus;
  bodyBytes: number;
  etagOutcome: "none" | "fresh" | "not_modified";
  identicalInFlightCount: number;
}) {
  input.res.once("finish", () => {
    const contentEncoding = input.res.getHeader("content-encoding");
    const contentLength = Number(input.res.getHeader("content-length"));
    logger.debug({
      event: "safe_get_request_observed",
      route: input.requestKey.route,
      companyId: input.companyId,
      actorType: input.requestKey.actor.actorType,
      actorIdentityHash: input.requestKey.actor.hash,
      clientHash: input.requestKey.client.hash,
      cacheKeyHash: input.requestKey.keyHash,
      queryKeys: input.requestKey.queryKeys,
      requestCount: input.identicalInFlightCount,
      durationMs: Date.now() - input.startedAt,
      statusCode: input.res.statusCode,
      responseBytes: input.bodyBytes,
      compressedBytes: contentEncoding && Number.isFinite(contentLength) ? contentLength : null,
      contentEncoding: contentEncoding ? String(contentEncoding) : null,
      cacheStatus: input.cacheStatus,
      etagOutcome: input.etagOutcome,
      referer: safeRefererPath(input.req),
      visibilityHint: input.req.header("x-paperclip-tab-visible") ?? null,
    }, "safe authenticated GET observed");
  });
}

/**
 * Page-count ceiling for walkIssueListPages.
 *
 * Deliberately its own constant rather than a reuse of ISSUE_LIST_MAX_LIMIT, which is a
 * rows-per-PAGE request limit: the two are unrelated dimensions that merely happen to share
 * a value today. Tying them together would make the walk's row ceiling — their product —
 * shrink quadratically if that request-facing limit were ever tuned down.
 */
export const WALK_MAX_PAGES = 1000;

/**
 * Pages through `fetchPage` until it returns a short page, handing each page to `visit`.
 *
 * attention=blocked is served by listBlockedInboxIssues, which pages by offset only and
 * ignores sortField/afterId, so that path advances `offset`; a keyset cursor there would
 * re-read page one forever. Every other path walks the immutable id order with a keyset
 * cursor, because offset paging over the mutable activity order re-ranks rows touched
 * mid-walk, which both double-counts and skips them.
 *
 * Termination depends on `opts.blocked` mirroring list()'s internal routing, and that
 * mirror spans two files: list() picks the blocked branch at an early return that lands
 * BEFORE the afterId predicate, so a new early return added above it would silently make
 * afterId a no-op here — no conflict, no type error, an unbounded loop. Each branch below
 * therefore asserts its own cursor actually moved, so that mistake surfaces on page two as
 * an error rather than as a request that never returns. A page cap backstops both, since
 * the blocked assertion compares consecutive pages and churn can differ them indefinitely.
 */
export async function walkIssueListPages<Row extends { id: string }>(
  fetchPage: (page: { offset?: number; afterId?: string }) => Promise<Row[]>,
  opts: { blocked: boolean; pageSize: number },
  visit: (rows: Row[]) => Promise<void>,
): Promise<void> {
  let offset = 0;
  let afterId: string | undefined;
  let previousPageIds: string | undefined;
  // Backstop for both branches. The per-branch assertions below catch the mirror breaking
  // on page two, but the blocked one compares only the immediately previous page: a dropped
  // `offset` combined with churn at the head of the mutable activity order can serve
  // differing pages forever and slip past it. This cap cannot, and cannot false-positive
  // either — the walk's own caller caps a page at ISSUE_LIST_MAX_LIMIT, so at that page size
  // the ceiling is WALK_MAX_PAGES * ISSUE_LIST_MAX_LIMIT rows before firing.
  for (let page = 0; ; page += 1) {
    if (page >= WALK_MAX_PAGES) {
      throw new Error(
        `walkIssueListPages: exceeded ${WALK_MAX_PAGES} pages, so the walk is not terminating`,
      );
    }
    const rows = await fetchPage(opts.blocked ? { offset } : { afterId });
    await visit(rows);
    if (rows.length < opts.pageSize) return;
    if (opts.blocked) {
      // The blocked listing pages by offset, so non-advance here means the caller dropped
      // `offset` on its way to list() and every fetch re-serves page one. Compare the whole
      // page, not its last id: this order is the mutable activity order, and a re-rank can
      // legitimately repeat one row across pages — it cannot reproduce the entire page.
      const pageIds = rows.map((row) => row.id).join(",");
      if (pageIds === previousPageIds) {
        throw new Error("walkIssueListPages: blocked page repeated, so offset is not reaching list()");
      }
      previousPageIds = pageIds;
      offset += rows.length;
    } else {
      // list() honoring afterId returns only rows with id > afterId, so the last id of a
      // full page is always past the cursor we sent. Equal means the predicate never ran.
      const next = rows[rows.length - 1]!.id;
      if (next === afterId) {
        throw new Error("walkIssueListPages: keyset cursor did not advance, so afterId is not reaching list()");
      }
      afterId = next;
    }
  }
}

export function issueRoutes(
  db: Db,
  storage: StorageService,
  opts: {
    feedbackExportService?: {
      flushPendingFeedbackTraces(input?: {
        companyId?: string;
        traceId?: string;
        limit?: number;
        now?: Date;
      }): Promise<unknown>;
    };
    searchService?: CompanySearchService;
    searchRateLimiter?: CompanySearchRateLimiter;
    pluginWorkerManager?: PluginWorkerManager;
    taskWatchdogEnqueueWakeup?: TaskWatchdogServiceDeps["enqueueWakeup"] | null;
    recoveryActionEnqueueWakeup?: (
      agentId: string,
      options: Parameters<ReturnType<typeof heartbeatService>["wakeup"]>[1],
    ) => ReturnType<ReturnType<typeof heartbeatService>["wakeup"]>;
    issueListDiagnostics?: IssueListDiagnostics;
    approveToolActionRequest?: (input: {
      companyId: string;
      issueId: string;
      interactionId: string;
      actionRequestId: string;
      actor: { agentId?: string | null; userId?: string | null };
    }) => Promise<unknown>;
    createIssueDuplicateCandidateLookup?: typeof findCreateIssueDuplicateCandidates;
    createIssueDuplicateCandidateTimeoutMs?: number;
    createIssueDuplicateCandidateCompanyScopeReader?: (
      scopedDb: Db,
      req: Request,
      companyId: string,
    ) => Promise<boolean>;
    createIssueDuplicateCandidateActivityWriter?: typeof logActivity;
    createIssueDuplicateCandidateActivityTimeoutMs?: number;
    createIssueDuplicateCandidateCorpusFilter?: CreateIssueDuplicateCandidateCorpusFilter;
    createIssueBeforeResponseHook?: () => Promise<void>;
    /**
     * Test seam for the restricted-actor count walk. `pageSize` shrinks the page so a
     * multi-page walk costs a handful of rows instead of ISSUE_LIST_MAX_LIMIT + 1, and
     * `onPage` runs after each page is counted so a test can mutate an already-returned
     * row mid-walk and prove the enumeration is stable under re-ranking rather than only
     * that the cursor advances.
     */
    issueCountWalk?: { pageSize?: number; onPage?: () => Promise<void> };
    registerCommentEffectProcessor?: (processor: (commentId: string) => Promise<unknown>) => void;
  } = {},
) {
  const router = Router();
  const svc = issueService(db);
  const efficiencySvc = issueEfficiencyService(db);
  const access = accessService(db);

  /**
   * PEN-3252. Projects the raw `executionWorkspaceSettings` JSONB column off an issue row on its way
   * out of a response.
   *
   * Exists because the issue routes answer with the ROW — `res.json(issue)` or `{...issue}` — rather
   * than through a projection, so this column never passed the `routes/workspace-response.ts`
   * withholding boundary at all. It carries the same `workspaceStrategy` command strings and the same
   * open `workspaceRuntime` record that boundary exists to withhold; not merely the same class, the
   * same bytes, since `buildReusedExecutionWorkspaceConfigPatchFromIssueSettings` copies them
   * straight onto the execution workspace's own config.
   *
   * One helper rather than the projection inlined at each exit: the column leaves this file from
   * eleven sites, and a per-site copy is how one of eleven ends up unprojected. Call it on every
   * response body that carries an issue row.
   *
   * The empty-column early return is an optimization that cannot widen what crosses:
   * `publicIssueExecutionWorkspaceSettings` returns `null`/`undefined` unchanged on BOTH viewer
   * branches, so resolving the viewer first could only ever produce the same body. It matters because
   * most issue rows carry no override at all, and `GET /issues/:id` is the most-read agent endpoint in
   * the product — without it every such response pays an authorization decision to mask nothing.
   */
  async function withPublicIssueWorkspaceSettings<
    T extends { companyId: string; executionWorkspaceSettings?: unknown },
  >(req: Request, row: T): Promise<T> {
    if (row.executionWorkspaceSettings === null || row.executionWorkspaceSettings === undefined) {
      return row;
    }
    const runtimeViewer = await resolveWorkspaceRuntimeViewer(access, req, row.companyId);
    return {
      ...row,
      executionWorkspaceSettings: publicIssueExecutionWorkspaceSettings(
        row.executionWorkspaceSettings,
        runtimeViewer,
      ),
    };
  }
  const heartbeat = heartbeatService(db, {
    pluginWorkerManager: opts.pluginWorkerManager,
  });
  type IssueWakeupRequest = NonNullable<Parameters<typeof heartbeat.wakeup>[1]>;

  // Builds the wakeup fired at a single dependent when one of its blockers
  // transitions to `done`. Shared by both becameDone call sites (PATCH
  // /issues/:id and POST /issues/:id/comments) so the idempotency-key shape
  // can never drift between them (BLO-13250).
  //
  // The idempotency key is scoped to (resolvedBlockerIssueId, dependent.id) —
  // deliberately including the dependent id — so that when one blocker
  // unblocks N sibling dependents in the same becameDone fan-out, each
  // dependent's wake carries a distinct key and none can coalesce into a
  // sibling's wake.
  function buildBlockerResolvedWakeup(
    dependent: { id: string; assigneeAgentId: string; blockerIssueIds: string[] },
    resolvedBlockerIssueId: string,
    actor: Pick<ReturnType<typeof getActorInfo>, "actorType" | "actorId">,
  ): { agentId: string; wakeup: IssueWakeupRequest } {
    return {
      agentId: dependent.assigneeAgentId,
      wakeup: {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_blockers_resolved",
        payload: {
          issueId: dependent.id,
          resolvedBlockerIssueId,
          blockerIssueIds: dependent.blockerIssueIds,
        },
        requestedByActorType: actor.actorType,
        requestedByActorId: actor.actorId,
        contextSnapshot: {
          issueId: dependent.id,
          taskId: dependent.id,
          wakeReason: "issue_blockers_resolved",
          source: "issue.blockers_resolved",
          resolvedBlockerIssueId,
          blockerIssueIds: dependent.blockerIssueIds,
        },
        idempotencyKey: `blockers_resolved:${resolvedBlockerIssueId}:${dependent.id}`,
      },
    };
  }

  // Dispatches every merged wakeup for an issue update/comment. For
  // `issue_blockers_resolved` wakes specifically, records an explicit
  // woken/skipped/failed audit log line + metric per dependent — the "no
  // silent drops" requirement from BLO-13250. `heartbeat.wakeup` resolves to
  // a truthy value when a run was queued/coalesced/deferred, and to `null`
  // when the wake was explicitly skipped (budget block, cooldown, penstock
  // capacity gate, daily cap, inactive company, ...); both are terminal,
  // intentional outcomes recorded by enqueueWakeup itself; the audit log here
  // just makes that outcome visible per dependent instead of only on error.
  function dispatchIssueWakeups(
    issueId: string,
    wakeups: Map<string, { agentId: string; wakeup: IssueWakeupRequest }>,
    genericFailureMessage: string = "failed to wake agent on issue update",
  ) {
    const dispatched: Array<Promise<unknown>> = [];
    for (const { agentId, wakeup } of wakeups.values()) {
      const isBlockerResolvedWake = wakeup.reason === "issue_blockers_resolved";
      const dependentIssueId =
        wakeup.payload && typeof wakeup.payload === "object" && typeof wakeup.payload.issueId === "string"
          ? wakeup.payload.issueId
          : null;
      const resolvedBlockerIssueId =
        wakeup.payload && typeof wakeup.payload === "object" && typeof wakeup.payload.resolvedBlockerIssueId === "string"
          ? wakeup.payload.resolvedBlockerIssueId
          : null;
      const promise = heartbeat.wakeup(agentId, wakeup);
      if (isBlockerResolvedWake) {
        dispatched.push(promise
          .then((result) => {
            const outcome = result ? "sent" : "skipped";
            incrementBlockerResolvedWakeMetric(outcome === "sent" ? "fast_path_sent" : "fast_path_skipped");
            logger.info(
              { issueId, dependentIssueId, resolvedBlockerIssueId, agentId, outcome, idempotencyKey: wakeup.idempotencyKey ?? null },
              "blocker-resolved dependent wake outcome",
            );
          })
          .catch((err) => {
            incrementBlockerResolvedWakeMetric("fast_path_failed");
            logger.warn(
              { err, issueId, dependentIssueId, resolvedBlockerIssueId, agentId, outcome: "failed" },
              "blocker-resolved dependent wake failed",
            );
          }));
      } else {
        dispatched.push(promise.catch((err) => logger.warn({ err, issueId, agentId }, genericFailureMessage)));
      }
    }
    return Promise.all(dispatched).then(() => undefined);
  }
  const enqueueRecoveryActionWakeup = opts.recoveryActionEnqueueWakeup ?? heartbeat.wakeup;
  const feedback = feedbackService(db);
  const companiesSvc = companyService(db);
  let searchSvc = opts.searchService ?? null;
  const getSearchService = () => {
    searchSvc ??= companySearchService(db);
    return searchSvc;
  };
  const searchRateLimiter = opts.searchRateLimiter ?? defaultCompanySearchRateLimiter;
  const instanceSettings = instanceSettingsService(db);
  const agentsSvc = agentService(db);
  // Best-effort display name for a comment author, used to attribute Paperclip
  // comments bridged to Linear (the issue.comment.created plugin event). Agents
  // resolve to their name; users/board fall back to the subscribing plugin's
  // own default ("Paperclip user"). Never throws — attribution is non-critical.
  const resolveCommentAuthorName = async (
    commentActor: ReturnType<typeof getActorInfo>,
  ): Promise<string | undefined> => {
    if (commentActor.actorType === "agent" && commentActor.agentId) {
      try {
        const authorAgent = await agentsSvc.getById(commentActor.agentId);
        return authorAgent?.name ?? undefined;
      } catch {
        return undefined;
      }
    }
    return undefined;
  };
  const projectsSvc = projectService(db);
  const goalsSvc = goalService(db);
  const issueApprovalsSvc = issueApprovalService(db);
  const recoveryActionsSvc = issueRecoveryActionService(db);
  const executionWorkspacesSvc = executionWorkspaceServiceDirect(db);
  const workProductsSvc = workProductService(db);
  const documentsSvc = documentService(db);
  const companySkillsSvc = companySkillService(db);
  const documentAnnotationsSvc = documentAnnotationService(db);
  const decisionTrainingSvc = decisionTrainingService(db);
  const issueReferencesSvc = issueReferenceService(db);
  const issueThreadInteractionsSvc = issueThreadInteractionService(db);
  const taskWatchdogFactory: TaskWatchdogServiceFactory | undefined = Object.prototype.hasOwnProperty.call(
    serviceIndex,
    "taskWatchdogService",
  )
    ? serviceIndex.taskWatchdogService
    : undefined;
  const taskWatchdogsSvc = taskWatchdogFactory?.(db, {
    enqueueWakeup: opts.taskWatchdogEnqueueWakeup === undefined
      ? heartbeat.wakeup
      : opts.taskWatchdogEnqueueWakeup ?? undefined,
  }) ?? noopTaskWatchdogService();
  const externalObjectsSvc = externalObjectService(db, {
    pluginWorkerManager: opts.pluginWorkerManager,
    enabled: async () => (await instanceSettings.getExperimental()).enableExternalObjects === true,
  });
  const routinesSvc = routineService(db, {
    pluginWorkerManager: opts.pluginWorkerManager,
  });
  type ActiveIssueRecoveryAction = Awaited<ReturnType<typeof recoveryActionsSvc.getActiveForIssue>>;
  const environmentRuntime = environmentRuntimeService(db, {
    pluginWorkerManager: opts.pluginWorkerManager,
  });
  const issueTreeControlFactory = Object.prototype.hasOwnProperty.call(
    serviceIndex,
    "issueTreeControlService",
  )
    ? serviceIndex.issueTreeControlService
    : undefined;
  const treeControlSvc = issueTreeControlFactory?.(db) ?? {
    getActivePauseHoldGate: async () => null,
  };
  const feedbackExportService = opts?.feedbackExportService;
  const environmentsSvc = environmentService(db);

  async function queueTaskWatchdogEvaluation(issue: { id: string; companyId: string }, runId?: string | null) {
    await taskWatchdogsSvc
      .reconcileForIssueAndAncestors(issue.companyId, issue.id, { runId: runId ?? null })
      .catch((err) => {
        logger.warn({ err, issueId: issue.id }, "task watchdog evaluation hook failed");
      });
  }

  /**
   * BLO-18294: the unresolved blocker edges that feed the monitor convergence
   * fingerprint. A readiness-query hiccup must not 500 an otherwise valid
   * re-arm, but it also must not rewrite the convergence signature as "no
   * declared blockers"; return null so this PATCH skips scoring entirely.
   */
  async function loadUnresolvedBlockerIssueIds(companyId: string, issueId: string): Promise<string[] | null> {
    try {
      const readiness = await svc.listDependencyReadiness(companyId, [issueId]);
      return readiness.get(issueId)?.unresolvedBlockerIssueIds ?? [];
    } catch (err) {
      logger.warn({ err, companyId, issueId }, "failed to load blocker edges for monitor convergence guard");
      return null;
    }
  }

  /**
   * BLO-18294: resolve the blocker issue ids the convergence guard recorded into
   * named owners for the escalation comment. Best-effort: a rendering failure
   * must not fail the PATCH that already committed.
   */
  async function loadIssueUnblockOwners(
    companyId: string,
    blockerIssueIds: readonly string[],
  ): Promise<IssueUnblockOwner[]> {
    if (blockerIssueIds.length === 0) return [];
    try {
      const rows = await db
        .select({
          issueId: issueRows.id,
          identifier: issueRows.identifier,
          title: issueRows.title,
          status: issueRows.status,
          assigneeAgentId: issueRows.assigneeAgentId,
          assigneeUserId: issueRows.assigneeUserId,
          assigneeAgentName: agents.name,
        })
        .from(issueRows)
        .leftJoin(agents, eq(agents.id, issueRows.assigneeAgentId))
        .where(and(eq(issueRows.companyId, companyId), inArray(issueRows.id, [...blockerIssueIds])));
      return rows.map((row) => ({
        issueId: row.issueId,
        identifier: row.identifier ?? null,
        title: row.title ?? null,
        status: row.status,
        assigneeAgentId: row.assigneeAgentId ?? null,
        assigneeAgentName: row.assigneeAgentName ?? null,
        assigneeUserId: row.assigneeUserId ?? null,
      }));
    } catch (err) {
      logger.warn({ err, companyId, blockerIssueIds }, "failed to resolve monitor convergence unblock owners");
      return [];
    }
  }

  async function hasIssueCommentAddedActivity(input: { issueId: string; commentId: string }) {
    if (typeof (db as { select?: unknown }).select !== "function") return false;
    try {
      const [existing] = await db
        .select({ id: activityLog.id })
        .from(activityLog)
        .where(and(
          eq(activityLog.action, "issue.comment_added"),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, input.issueId),
          sql`${activityLog.details}->>'commentId' = ${input.commentId}`,
        ))
        .limit(1);
      return Boolean(existing);
    } catch (err) {
      logger.warn({ err, issueId: input.issueId, commentId: input.commentId }, "failed to check issue comment activity");
      return false;
    }
  }

  async function sourceTrustForActorWrite(
    issue: { id: string; companyId: string; projectId?: string | null; executionPolicy?: unknown },
    actor: ReturnType<typeof getActorInfo>,
  ) {
    return resolveActorSourceTrustForIssue({ db, issue, actor });
  }

  function hasExplicitIssueWorkspaceCreateSelection(input: Record<string, unknown>) {
    return input.parentId !== undefined ||
      input.inheritExecutionWorkspaceFromIssueId !== undefined ||
      input.projectWorkspaceId !== undefined ||
      input.executionWorkspaceId !== undefined ||
      input.executionWorkspacePreference !== undefined ||
      input.executionWorkspaceSettings !== undefined;
  }

  async function resolveRunIssueWorkspaceInheritanceSource(
    companyId: string,
    actor: ReturnType<typeof getActorInfo>,
  ): Promise<string | null> {
    if (actor.actorType !== "agent" || !actor.agentId || !actor.runId) return null;
    const run = await db
      .select({
        agentId: heartbeatRuns.agentId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.id, actor.runId),
        eq(heartbeatRuns.companyId, companyId),
      ))
      .then((rows) => rows[0] ?? null);
    if (!run || run.agentId !== actor.agentId) return null;
    const context = run.contextSnapshot && typeof run.contextSnapshot === "object"
      ? run.contextSnapshot as Record<string, unknown>
      : null;
    if (!context || !readNonEmptyString(context.executionWorkspaceId)) return null;
    const paperclipIssue = context.paperclipIssue && typeof context.paperclipIssue === "object"
      ? context.paperclipIssue as Record<string, unknown>
      : null;
    return readNonEmptyString(context.issueId) ?? readNonEmptyString(paperclipIssue?.id);
  }

  async function resolveAgentTrustForIssue(
    input: {
      agentId: string | null | undefined;
      runId?: string | null;
    },
    companyId: string,
    issue?: { companyId: string; projectId?: string | null; executionPolicy?: unknown } | null,
  ): Promise<TrustPresetResolution | null> {
    if (!input.agentId) return null;
    const [agent, run] = await Promise.all([
      agentsSvc.getById(input.agentId),
      input.runId
        ? db
            .select({
              companyId: heartbeatRuns.companyId,
              agentId: heartbeatRuns.agentId,
              contextSnapshot: heartbeatRuns.contextSnapshot,
            })
            .from(heartbeatRuns)
            .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, companyId)))
            .then((rows) => rows[0] ?? null)
        : Promise.resolve(null),
    ]);
    if (!agent || agent.companyId !== companyId) return null;
    const runContext = run?.agentId === agent.id && run.contextSnapshot && typeof run.contextSnapshot === "object"
      ? run.contextSnapshot as Record<string, unknown>
      : null;
    const runExecutionPolicy = runContext?.executionPolicy && typeof runContext.executionPolicy === "object"
      ? runContext.executionPolicy as Record<string, unknown>
      : null;
    const project = issue?.projectId
      ? await projectsSvc.getById(issue.projectId)
      : null;
    return resolveCoreTrustPreset({
      companyId,
      agent,
      project: project?.companyId === companyId ? project : null,
      issue: issue
        ? {
            companyId: issue.companyId,
            executionPolicy: issue.executionPolicy,
          }
        : null,
      run: runExecutionPolicy ? { companyId, executionPolicy: runExecutionPolicy } : null,
    });
  }

  async function actorIsLowTrustReview(
    req: Request,
    companyId: string,
    issue?: { companyId: string; projectId?: string | null; executionPolicy?: unknown } | null,
  ) {
    if (req.actor.type !== "agent") return false;
    const resolution = await resolveAgentTrustForIssue({
      agentId: req.actor.agentId,
      runId: req.actor.runId,
    }, companyId, issue);
    if (resolution?.kind === "denied") {
      throw forbidden(resolution.detail);
    }
    return resolution?.kind === "low_trust_review";
  }

  async function assertLowTrustControlPlaneDenied(
    req: Request,
    res: Response,
    companyId: string,
    issue?: { companyId: string; projectId?: string | null; executionPolicy?: unknown } | null,
  ) {
    if (!(await actorIsLowTrustReview(req, companyId, issue))) return false;
    res.status(403).json({ error: "Low-trust actors cannot use this control-plane surface" });
    return true;
  }

  async function shouldRedactLowTrustForHeartbeatContext(
    issue: { id: string; companyId: string; projectId?: string | null; executionPolicy?: unknown },
    actor: ReturnType<typeof getActorInfo>,
  ) {
    // Board users are trusted reviewers and intentionally receive raw quarantined output for promotion decisions.
    if (actor.actorType !== "agent") return false;
    const resolution = await resolveAgentTrustForIssue({
      agentId: actor.agentId,
      runId: actor.runId,
    }, issue.companyId, issue);
    if (resolution?.kind === "denied") {
      throw forbidden(resolution.detail);
    }
    if (resolution?.kind === "low_trust_review") return false;
    return true;
  }

  async function lookupLowTrustSourceArtifact(input: {
    issueId: string;
    artifactKind: "comment" | "document" | "work_product" | "issue";
    artifactId: string;
  }): Promise<SourceTrustMetadata | null> {
    if (input.artifactKind === "issue") {
      const row = await db
        .select({
          id: issueRows.id,
          companyId: issueRows.companyId,
          parentId: issueRows.parentId,
          sourceTrust: issueRows.sourceTrust,
        })
        .from(issueRows)
        .where(eq(issueRows.id, input.artifactId))
        .then((rows) => rows[0] ?? null);
      if (!row) return null;
      const sourceIssue = await db
        .select({ companyId: issueRows.companyId })
        .from(issueRows)
        .where(eq(issueRows.id, input.issueId))
        .then((rows) => rows[0] ?? null);
      if (!sourceIssue || row.companyId !== sourceIssue.companyId) return null;
      if (row.id !== input.issueId) {
        let cursor = row.parentId;
        let isDescendant = false;
        for (let depth = 0; cursor && depth < LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH; depth += 1) {
          if (cursor === input.issueId) {
            isDescendant = true;
            break;
          }
          const parent = await db
            .select({ id: issueRows.id, companyId: issueRows.companyId, parentId: issueRows.parentId })
            .from(issueRows)
            .where(eq(issueRows.id, cursor))
            .then((rows) => rows[0] ?? null);
          if (!parent || parent.companyId !== row.companyId) return null;
          cursor = parent.parentId;
        }
        if (!isDescendant) return null;
      }
      return row?.sourceTrust ?? null;
    }

    if (input.artifactKind === "comment") {
      const row = await db
        .select({ sourceTrust: issueComments.sourceTrust })
        .from(issueComments)
        .where(and(eq(issueComments.id, input.artifactId), eq(issueComments.issueId, input.issueId)))
        .then((rows) => rows[0] ?? null);
      return row?.sourceTrust ?? null;
    }

    if (input.artifactKind === "document") {
      const row = await db
        .select({ sourceTrust: documents.sourceTrust })
        .from(issueDocuments)
        .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
        .where(and(eq(documents.id, input.artifactId), eq(issueDocuments.issueId, input.issueId)))
        .then((rows) => rows[0] ?? null);
      return row?.sourceTrust ?? null;
    }

    const row = await db
      .select({ sourceTrust: issueWorkProducts.sourceTrust })
      .from(issueWorkProducts)
      .where(and(eq(issueWorkProducts.id, input.artifactId), eq(issueWorkProducts.issueId, input.issueId)))
      .then((rows) => rows[0] ?? null);
    return row?.sourceTrust ?? null;
  }

  async function cancelScheduledRetrySupersededByComment(input: {
    scheduledRetryRunId: string | null | undefined;
    issue: { id: string; companyId: string };
    actor: ReturnType<typeof getActorInfo>;
  }) {
    const scheduledRetryRunId = readNonEmptyString(input.scheduledRetryRunId);
    if (!scheduledRetryRunId) return null;

    try {
      const cancelled = await heartbeat.cancelRun(scheduledRetryRunId);
      const cancelledRunId = cancelled?.id ?? scheduledRetryRunId;
      await logActivity(db, {
        companyId: input.issue.companyId,
        actorType: input.actor.actorType,
        actorId: input.actor.actorId,
        agentId: input.actor.agentId,
        runId: input.actor.runId,
        agentApiKeyId: input.actor.agentApiKeyId,
        action: "heartbeat.cancelled",
        entityType: "heartbeat_run",
        entityId: cancelledRunId,
        issueId: input.issue.id,
        details: {
          source: "issue_comment_scheduled_retry_superseded",
          issueId: input.issue.id,
        },
      });
      return cancelledRunId;
    } catch (err) {
      logger.error(
        { err, issueId: input.issue.id, runId: scheduledRetryRunId },
        "failed to cancel scheduled retry superseded by issue comment",
      );
      throw err;
    }
  }

  async function classifySourceRecoveryRevalidation(input: {
    issue: IssueRouteSnapshot;
    kind: IssueRecoveryActionKind;
    trigger: RecoveryRevalidationTrigger;
    statusChanged?: boolean;
    assigneeChanged?: boolean;
    blockersChanged?: boolean;
    executionPolicyChanged?: boolean;
    monitorChanged?: boolean;
    documentChanged?: boolean;
    workProductChanged?: boolean;
    resumeRequested?: boolean;
    reopened?: boolean;
    blockedToTodoRecovery?: boolean;
  }): Promise<string | null> {
    const { issue } = input;
    if (issue.status === "done" || issue.status === "cancelled") {
      return `Recovery action became stale because the source issue reached ${issue.status}.`;
    }
    if (input.blockedToTodoRecovery === true) {
      return "Recovery action became stale because the source issue was manually moved from blocked to todo.";
    }

    if (input.trigger === "read_projection") return null;
    if (
      input.trigger === "comment" &&
      input.resumeRequested !== true &&
      input.reopened !== true &&
      input.statusChanged !== true
    ) {
      return null;
    }

    const durableSourceChange =
      input.statusChanged === true ||
      input.assigneeChanged === true ||
      input.blockersChanged === true ||
      input.executionPolicyChanged === true ||
      input.monitorChanged === true ||
      input.documentChanged === true ||
      input.workProductChanged === true ||
      input.resumeRequested === true ||
      input.reopened === true;
    if (!durableSourceChange) return null;

    // Parking an issue in `backlog` retires its recovery action (BLO-25907). `backlog` is
    // deliberately not dispatchable, so an action left active there names an owner wake that
    // no sweep will ever deliver — `reconcileStrandedAssignedIssues` covers only
    // todo/in_progress/in_review. Folding here retires it at the moment of the park; the
    // backstop sweep folds rows that were parked before this branch existed, or parked by a
    // path that never reaches this classifier.
    //
    // This sits ABOVE the kind guard on purpose: it is a NON-DELIVERABILITY fold, the exact
    // inverse of the wake-path-existence family below, so the kind carve-out must not reach
    // it. `reconcileStrandedRecoveryWakeBackstop` folds `backlog` kind-blindly
    // (`STRANDED_RECOVERY_WAKE_BACKSTOP_FOLD_ONLY_STATUSES`, ahead of its owner/cause/cooldown
    // gates), so putting it below would only have deferred the same fold to the sweep and
    // broken the write-time/sweep division of labour for one kind.
    if (issue.status === "backlog") {
      return "Recovery action became stale because the source issue was parked in backlog, which is not dispatchable.";
    }

    // BLO-37677: everything below this line is a wake-path-EXISTENCE test — "the source
    // issue now has its own way of being re-driven, so this action is redundant". That is
    // only true for kinds whose action IS a wake-path restoration. `pr_review_non_convergence`
    // escalates a quality condition to a *different* owner and deliberately leaves the source
    // issue `in_progress` with its agent owner, so it is born matching the agent-owner branch
    // below and can never stop matching it. The branches ABOVE stay kind-blind on purpose,
    // and they are three different reasons, not one: `done`/`cancelled` is genuinely terminal;
    // the manual blocked→todo recovery is an OUT-OF-BAND signal that the recovery this action
    // exists to perform has already happened; `backlog` is a NON-DELIVERABILITY fold. A new
    // branch belongs above this line if it cancels because the issue is finished, because it
    // CANNOT be driven, or because the action's work was already done by someone else — and
    // below it only if it cancels because the issue now has its own wake path.
    //
    // `=== false` rather than a truthiness read: an off-enum `kind` from the DB keeps today's
    // cancelling behaviour instead of silently becoming a new zombie-row class (BLO-16074).
    if (ISSUE_RECOVERY_ACTION_KIND_IS_WAKE_PATH_RESTORATION[input.kind] === false) return null;

    if (issue.status === "blocked") {
      const readiness = await svc.getDependencyReadiness(issue.id);
      if (readiness.unresolvedBlockerCount > 0) {
        return "Recovery action became stale because the source issue now has unresolved first-class blockers.";
      }
      return null;
    }

    if (issue.assigneeUserId && issue.status !== "done" && issue.status !== "cancelled") {
      return "Recovery action became stale because the source issue now has a human owner.";
    }

    if ((issue.status === "todo" || issue.status === "in_progress") && issue.assigneeAgentId) {
      return `Recovery action became stale because the source issue is ${issue.status} with an agent owner.`;
    }

    if (issue.status === "in_review") {
      const executionState = parseIssueExecutionState(issue.executionState);
      const participant = executionState?.status === "pending" ? executionState.currentParticipant : null;
      if (
        (participant?.type === "agent" && readNonEmptyString(participant.agentId)) ||
        (participant?.type === "user" && readNonEmptyString(participant.userId))
      ) {
        return "Recovery action became stale because the source issue now has a typed review participant.";
      }

      const interactions = await issueThreadInteractionsSvc.listForIssue(issue.id);
      if (interactions.some((interaction) => interaction.status === "pending")) {
        return "Recovery action became stale because the source issue now has a pending issue interaction.";
      }

      const approvals = await issueApprovalsSvc.listApprovalsForIssue(issue.id);
      if (approvals.some((approval) => approval.status === "pending" || approval.status === "revision_requested")) {
        return "Recovery action became stale because the source issue now has a pending approval.";
      }
    }

    const monitor = summarizeIssueMonitor(issue, normalizeIssueExecutionPolicy(issue.executionPolicy ?? null));
    if (monitor.nextCheckAt && Date.parse(monitor.nextCheckAt) > Date.now()) {
      return "Recovery action became stale because the source issue now has a scheduled monitor.";
    }

    return null;
  }

  async function revalidateActiveSourceRecovery(input: {
    issue: IssueRouteSnapshot;
    trigger: RecoveryRevalidationTrigger;
    actor?: ReturnType<typeof getActorInfo> | null;
    activeRecoveryAction?: Awaited<ReturnType<typeof recoveryActionsSvc.getActiveForIssue>> | null;
    statusChanged?: boolean;
    assigneeChanged?: boolean;
    blockersChanged?: boolean;
    executionPolicyChanged?: boolean;
    monitorChanged?: boolean;
    documentChanged?: boolean;
    workProductChanged?: boolean;
    resumeRequested?: boolean;
    reopened?: boolean;
    blockedToTodoRecovery?: boolean;
  }) {
    const activeRecoveryAction =
      input.activeRecoveryAction === undefined
        ? await recoveryActionsSvc.getActiveForIssue(input.issue.companyId, input.issue.id)
        : input.activeRecoveryAction;
    if (!activeRecoveryAction) return null;

    const resolutionNote = await classifySourceRecoveryRevalidation({
      ...input,
      kind: activeRecoveryAction.kind,
    });
    if (!resolutionNote) return activeRecoveryAction;

    const resolved = await recoveryActionsSvc.resolveActiveForIssue({
      companyId: input.issue.companyId,
      sourceIssueId: input.issue.id,
      actionId: activeRecoveryAction.id,
      status: "cancelled",
      outcome: "cancelled",
      resolutionNote,
    });
    if (!resolved) return activeRecoveryAction;

    const actor = input.actor;
    await logActivity(db, {
      companyId: input.issue.companyId,
      actorType: actor?.actorType ?? "system",
      actorId: actor?.actorId ?? "system",
      agentId: actor?.agentId ?? null,
      runId: actor?.runId ?? null,
      action: "issue.recovery_action_resolved",
      entityType: "issue",
      entityId: input.issue.id,
      details: {
        identifier: input.issue.identifier,
        recoveryActionId: resolved.id,
        recoveryActionStatus: resolved.status,
        outcome: resolved.outcome,
        sourceIssueStatus: input.issue.status,
        resolutionNote: resolved.resolutionNote,
        source: "source_revalidation",
        trigger: input.trigger,
      },
    });

    return null;
  }

  async function revalidateActiveSourceRecoveryForRead(input: Parameters<typeof revalidateActiveSourceRecovery>[0]) {
    try {
      return await revalidateActiveSourceRecovery(input);
    } catch (err) {
      logger.warn(
        { err, issueId: input.issue.id, trigger: input.trigger },
        "failed to revalidate recovery action during read projection",
      );
      return input.activeRecoveryAction ?? null;
    }
  }

  async function revalidateActiveSourceRecoveryAfterCommittedWrite(
    input: Parameters<typeof revalidateActiveSourceRecovery>[0],
  ) {
    try {
      return await revalidateActiveSourceRecovery(input);
    } catch (err) {
      logger.warn(
        { err, issueId: input.issue.id, trigger: input.trigger },
        "failed to revalidate recovery action after committed issue write",
      );
      return input.activeRecoveryAction ?? null;
    }
  }

  function withContentPath<T extends { id: string }>(attachment: T) {
    const contentPath = `/api/attachments/${attachment.id}/content`;
    return {
      ...attachment,
      contentPath,
      openPath: contentPath,
      downloadPath: `${contentPath}?download=1`,
    };
  }

  type ParsedAttachmentRange =
    | { kind: "none" }
    | { kind: "invalid" }
    | { kind: "range"; start: number; end: number };

  function parseAttachmentRangeHeader(raw: string | undefined, contentLength: number): ParsedAttachmentRange {
    if (!raw) return { kind: "none" };
    if (!Number.isSafeInteger(contentLength) || contentLength <= 0) return { kind: "invalid" };

    const prefix = "bytes=";
    if (!raw.toLowerCase().startsWith(prefix)) return { kind: "invalid" };
    const spec = raw.slice(prefix.length).trim();
    if (!spec || spec.includes(",")) return { kind: "invalid" };

    const [startRaw, endRaw] = spec.split("-", 2);
    if (endRaw === undefined) return { kind: "invalid" };

    if (startRaw === "") {
      const suffixLength = Number.parseInt(endRaw, 10);
      if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return { kind: "invalid" };
      const start = Math.max(contentLength - suffixLength, 0);
      return { kind: "range", start, end: contentLength - 1 };
    }

    const start = Number.parseInt(startRaw, 10);
    if (!Number.isSafeInteger(start) || start < 0 || start >= contentLength) return { kind: "invalid" };
    const end = endRaw === "" ? contentLength - 1 : Number.parseInt(endRaw, 10);
    if (!Number.isSafeInteger(end) || end < start) return { kind: "invalid" };
    return { kind: "range", start, end: Math.min(end, contentLength - 1) };
  }

  function parseBooleanQuery(value: unknown) {
    return value === true || value === "true" || value === "1";
  }

  function parseOptionalBooleanQuery(value: unknown) {
    if (value === undefined) return undefined;
    if (value === true || value === "true" || value === "1") return true;
    if (value === false || value === "false" || value === "0") return false;
    return null;
  }

  function shouldIncludeDocumentAnnotations(req: Request) {
    if (req.query.includeAnnotations === "false" || req.query.includeAnnotations === "0") return false;
    return req.actor.type === "agent" || parseBooleanQuery(req.query.includeAnnotations);
  }

  function shouldIncludeDocumentAnnotationComments(req: Request) {
    return parseBooleanQuery(req.query.includeAnnotationComments);
  }

  function annotationActorInput(req: Request) {
    const actor = getActorInfo(req);
    return {
      actor,
      annotationActor: {
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
        runId: actor.runId,
      },
    };
  }

  async function canonicalizePaperclipArtifactMetadata(input: {
    issue: { id: string; companyId: string };
    metadata: Record<string, unknown> | null | undefined;
  }) {
    const parsed = attachmentArtifactMetadataInputSchema.safeParse(input.metadata);
    if (!parsed.success) {
      throw unprocessable("Invalid attachment artifact metadata", {
        code: "invalid_attachment_artifact_metadata",
        details: parsed.error.issues,
      });
    }

    const attachment = await svc.getAttachmentById(parsed.data.attachmentId);
    if (!attachment || attachment.companyId !== input.issue.companyId || attachment.issueId !== input.issue.id) {
      throw unprocessable("Attachment artifact must reference an attachment on the same issue", {
        code: "invalid_attachment_artifact_metadata",
        attachmentId: parsed.data.attachmentId,
      });
    }

    const contentPath = buildAttachmentContentPath(attachment.id);
    return attachmentArtifactWorkProductMetadataSchema.parse({
      attachmentId: attachment.id,
      contentType: normalizeContentType(attachment.contentType),
      byteSize: attachment.byteSize,
      contentPath,
      openPath: contentPath,
      downloadPath: `${contentPath}?download=1`,
      originalFilename: attachment.originalFilename ?? null,
    });
  }

  async function assertIssueEnvironmentSelection(
    companyId: string,
    environmentId: string | null | undefined,
  ) {
    if (environmentId === undefined || environmentId === null) return;
    await assertEnvironmentSelectionForCompany(
      environmentsSvc,
      companyId,
      environmentId,
      { allowedDrivers: ["local", "ssh", "sandbox"] },
    );
  }

  /**
   * The write-side half of "does anything own the next action on this row?".
   *
   * The read-side half is `hasExplicitWaitingPath` in
   * services/recovery/issue-graph-liveness.ts. The two answer the same question and are
   * deliberately NOT the same predicate: the sweep accepts a superset, and that asymmetry
   * is safe in exactly one direction — everything this validator admits, the sweep counts,
   * EXCEPT the typed participant (below). Keep it that way. PEN-2853 records the first
   * instance (a lapsed monitor the sweep had stopped counting still cleared this gate);
   * BLO-33572 is the second, below.
   *
   * BLO-35613 — the exception, and it runs the other way.
   * `typed_execution_state_current_participant` is not an arm of `hasExplicitWaitingPath` at
   * all; the sweep honours it in `reviewFinding`, and only when the participant is an
   * invokable agent of this issue's company, where `hasExecutionParticipant` here admits any
   * non-empty `agentId`. So on that one path the sweep is STRICTER, and a row this validator
   * admits can still be reported `invalid_review_participant`. That fails safe — flagged,
   * not silently unattended — and the `hasExplicitWaitingPath` docblock records why the
   * participant must not be migrated onto that predicate to "complete" the subset.
   *
   * BLO-33572 — a live deliberate park (`parkedUntil` in the future) is a sweep satisfier
   * and is deliberately NOT a review path here, which is why this function never reads the
   * column. The reasoning, since the asymmetry is surprising from the caller's side and the
   * 422 previously listed five alternatives without saying why a sixth was missing:
   *
   * - The two claims are opposites, not degrees of the same claim. A park says "nobody is
   *   acting on this, by decision of a named actor, until T." `in_review` says "someone
   *   will act." Admitting the park would let a row reach `in_review` with no reviewer at
   *   all — precisely the state this gate exists to prevent.
   * - A park expires by design (that is what stops it decaying into permanent silence). So
   *   accepting it would not answer the finding, only defer it to the park's deadline, at
   *   which point the row is `in_review` with nothing and the sweep fires anyway.
   * - The caller already has the disposition they want, on a different status. The sweep
   *   honours a live park on `todo`/`backlog` too, so a parked row does not need `in_review`
   *   — using it as a parking lot is the mistake, and the message now says so.
   *
   * PEN-4871 — "sweep satisfier" above now means BOTH sweeps, and until PEN-4871 it did
   * not. The liveness classifier honoured the park (`hasActiveParkedDisposition`), so the
   * row stopped being FLAGGED as stranded; the dispatch sweep had no park predicate at
   * all, so it went on WAKING the row roughly nine minutes after every park. The third
   * bullet above — "the sweep honours a live park on `todo`/`backlog` too", the one that
   * tells the caller where to put the row instead — was therefore the half that was not
   * true, and it was the half the message routes people toward. The registry of
   * suppression sites is the header of `services/issue-park-expiry.ts`; a future reader
   * weighing this asymmetry should check there that both still hold.
   *
   * This is the PEN-2853 sentence one predicate over: the sweep's leniency exists to avoid
   * *seizing* a row nobody has had a chance to act on; it is not a licence to *assert* a
   * review path.
   */
  async function assertAgentInReviewReviewPath(input: {
    existing: {
      id: string;
      companyId: string;
      status: string;
      assigneeUserId?: string | null;
      executionState?: unknown;
      monitorNextCheckAt?: Date | null;
    };
    updateFields: Record<string, unknown>;
    actorType: string;
  }) {
    const nextStatus = typeof input.updateFields.status === "string"
      ? input.updateFields.status
      : input.existing.status;
    if (input.actorType !== "agent" || input.existing.status === "in_review" || nextStatus !== "in_review") return;

    const nextAssigneeUserId = input.updateFields.assigneeUserId === undefined
      ? input.existing.assigneeUserId
      : input.updateFields.assigneeUserId;
    if (typeof nextAssigneeUserId === "string" && nextAssigneeUserId.trim().length > 0) return;

    const nextExecutionState = input.updateFields.executionState === undefined
      ? input.existing.executionState
      : input.updateFields.executionState;
    if (hasExecutionParticipant(nextExecutionState)) return;

    const nextExecutionPolicy = input.updateFields.executionPolicy;
    if (hasScheduledMonitor({
      existingMonitorNextCheckAt: input.existing.monitorNextCheckAt ?? null,
      patchMonitorNextCheckAt: input.updateFields.monitorNextCheckAt,
      executionPolicy: nextExecutionPolicy,
      nowMs: Date.now(),
    })) return;

    const interactions = await issueThreadInteractionService(db).listForIssue(input.existing.id);
    if (interactions.some(isPendingIssueThreadInteractionReviewPath)) return;

    const approvals = await issueApprovalsSvc.listApprovalsForIssue(input.existing.id);
    if (approvals.some((approval) => ACTIVE_REVIEW_APPROVAL_STATUSES.has(String(approval.status)))) return;

    throw unprocessable(INVALID_AGENT_IN_REVIEW_DISPOSITION_MESSAGE, {
      code: "invalid_issue_disposition",
      missing: "review_path",
      validReviewPaths: [
        "pending_issue_thread_interaction",
        "linked_pending_approval",
        "human_assignee_user_id",
        "typed_execution_state_current_participant",
        "scheduled_issue_monitor",
      ],
    });
  }

  async function logExpiredRequestConfirmations(input: {
    issue: { id: string; companyId: string; identifier?: string | null };
    interactions: Array<{ id: string; kind: string; status: string; title?: string | null; result?: unknown }>;
    actor: ReturnType<typeof getActorInfo>;
    source: string;
  }) {
    for (const interaction of input.interactions) {
      await logActivity(db, {
        companyId: input.issue.companyId,
        actorType: input.actor.actorType,
        actorId: input.actor.actorId,
        agentId: input.actor.agentId,
        runId: input.actor.runId,
        agentApiKeyId: input.actor.agentApiKeyId,
        action: "issue.thread_interaction_expired",
        entityType: "issue",
        entityId: input.issue.id,
        details: {
          identifier: input.issue.identifier ?? null,
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          source: input.source,
          result: interaction.result ?? null,
        },
      });
    }

    await postSupersededByCommentNotice(input);
  }

  /**
   * BLO-35308: an activity_log row is not a signal anybody reads. A pending ask
   * expiring on an unrelated user comment was invisible on every triage surface
   * — the row still read `in_review`, the thread looked healthy, and the absence
   * of a live card is exactly what made the next reader conclude nothing had
   * ever been asked for. Three consecutive asks for one verdict died that way on
   * BLO-26446 and cost 26 days.
   *
   * Keyed on the RESULT payload rather than on `input.source`, so it self-selects
   * at every present call site (four comment paths) and at any future one, and so
   * the document-driven `stale_target` expiries — a different reason with its own
   * ledger — do not get swept in.
   */
  async function postSupersededByCommentNotice(input: {
    issue: { id: string; companyId: string; identifier?: string | null };
    interactions: Array<{ id: string; kind: string; status: string; title?: string | null; result?: unknown }>;
    actor: ReturnType<typeof getActorInfo>;
  }) {
    const superseded = input.interactions.flatMap((interaction) => {
      const result = interaction.result as Record<string, unknown> | null | undefined;
      if (!result || typeof result !== "object") return [];
      // ask_user_questions records the reason as `expirationReason`; every other
      // supersedable kind uses `outcome`. Both carry the killing `commentId`.
      const reason = result.outcome ?? result.expirationReason;
      if (reason !== "superseded_by_comment") return [];
      const commentId = typeof result.commentId === "string" ? result.commentId : null;
      return [{ ...interaction, commentId }];
    });

    if (superseded.length === 0) return;

    // One notice per killing comment, not per interaction and not per sweep.
    // Several asks dying on one comment is a single event, but a catchup batch
    // can span several comments (each ask dies on the earliest human comment
    // after its own createdAt), and each notice names the comment it cites.
    const byKillingComment = new Map<string | null, typeof superseded>();
    for (const item of superseded) {
      const group = byKillingComment.get(item.commentId);
      if (group) group.push(item);
      else byKillingComment.set(item.commentId, [item]);
    }

    for (const [killedBy, group] of byKillingComment) {
      const lines = group.map((item) => {
        const title = item.title?.trim();
        return `- \`${item.kind}\` \`${item.id}\`${title ? ` — ${title}` : ""}`;
      });

      const body = [
        "**Pending ask expired — superseded by a comment.**",
        "",
        group.length === 1
          ? "This interaction was waiting for a human answer and has been expired unanswered:"
          : `These ${group.length} interactions were waiting for a human answer and have been expired unanswered:`,
        ...lines,
        "",
        killedBy
          ? `Expired by comment \`${killedBy}\`, because the ask carried \`supersedeOnUserComment: true\` — which is the default when the field is omitted.`
          : "Expired by a user comment, because the ask carried `supersedeOnUserComment: true` — which is the default when the field is omitted.",
        "",
        "**No answer was recorded.** If this gate still needs one, create a fresh interaction with `supersedeOnUserComment: false` so unrelated thread traffic cannot expire it again.",
      ].join("\n");

      try {
        await svc.addComment(
          input.issue.id,
          body,
          // `authorType: "system"` is rejected for any actor carrying an
          // agentId or userId, so pass the run alone (as the monitor
          // convergence notice does). Who triggered the sweep is already on
          // the expiry (`resolvedBy*`) and on its activity_log row.
          { runId: input.actor.runId },
          {
            authorType: "system",
            // The supersession sweep is guarded on `authorUserId`, which a system
            // comment does not have, so this notice cannot itself supersede
            // anything. The key keeps a retried effect from double-posting.
            idempotencyKey: killedBy ? `interaction-superseded:${killedBy}` : null,
          },
        );
      } catch (error) {
        // A missing notice must not roll back the expiry that already committed.
        logger.error({ err: error, issueId: input.issue.id }, "failed to post interaction supersession notice");
      }
    }
  }

  type PersistedCommentActor = {
    actorType: "agent" | "user";
    actorId: string;
    agentId: string | null;
    runId: string | null;
    agentApiKeyId: string | null;
  };

  function persistedCommentActor(actor: ReturnType<typeof getActorInfo>): PersistedCommentActor {
    return {
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId ?? null,
      runId: actor.runId ?? null,
      agentApiKeyId: actor.agentApiKeyId ?? null,
    };
  }

  type CommentMentionContext = {
    mentionedAgentIds: string[];
    authorUserIsActiveMember: boolean;
  };

  /**
   * Resolve the @-mention fan-out for a comment body.
   *
   * Split out of `buildKeyedCommentEffectIntents` so the caller can run it
   * BEFORE opening the insert transaction. The builder is called inside that
   * transaction, and an `issue_comments` INSERT fires
   * `issue_comments_bump_issue_last_activity_at`, which takes
   * `FOR NO KEY UPDATE` on the parent `issues` row and holds it to commit
   * (migration 0229). Every query the builder made was therefore made while
   * holding a write lock on the hot `issues` row. Hoisting them leaves the
   * transaction holding that lock across the comment INSERT and the effect
   * INSERT and nothing else, which is what the keyed path was already
   * documented to do.
   */
  async function resolveCommentMentionContext(input: {
    issue: IssueRouteSnapshot;
    body: string;
    actor: PersistedCommentActor;
  }): Promise<CommentMentionContext> {
    const mentionedAgentIds = await svc.findMentionedAgents(input.issue.companyId, input.body);
    let authorUserIsActiveMember = false;
    if (mentionedAgentIds.length > 0 && input.actor.actorType === "user") {
      try {
        authorUserIsActiveMember = Boolean(
          await getActiveCompanyMembership(db, input.issue.companyId, "user", input.actor.actorId),
        );
      } catch (err) {
        logger.warn({ err, issueId: input.issue.id }, "failed to resolve keyed comment author membership for @-mentions");
      }
    }
    return { mentionedAgentIds, authorUserIsActiveMember };
  }

  async function buildKeyedCommentEffectIntents(input: {
    issue: IssueRouteSnapshot;
    comment: typeof issueComments.$inferSelect;
    actor: ReturnType<typeof getActorInfo>;
    referenceSummaryBefore: Awaited<ReturnType<typeof issueReferencesSvc.listIssueReferenceSummary>>;
    /**
     * Pre-resolved mention fan-out for `comment.body`. Pass it whenever this
     * runs inside the insert transaction; omit it and the lookups happen here,
     * which is fine on the out-of-transaction replay path.
     */
    mentions?: CommentMentionContext;
  }): Promise<CommentEffectIntent[]> {
    const actor = persistedCommentActor(input.actor);
    const effects: CommentEffectIntent[] = [
      {
        effectKind: "references_sync",
        effectKey: "references_sync",
        payload: { referenceSummaryBefore: input.referenceSummaryBefore },
      },
      { effectKind: "comment_activity", effectKey: "comment_activity", payload: { actor } },
      { effectKind: "interaction_expiry", effectKey: "interaction_expiry", payload: { actor } },
      { effectKind: "recovery_revalidation", effectKey: "recovery_revalidation", payload: { actor } },
    ];

    const wakeups = new Map<string, { agentId: string; wakeup: IssueWakeupRequest }>();
    const assigneeId = input.issue.assigneeAgentId;
    const selfComment = actor.actorType === "agent" && actor.actorId === assigneeId;
    if (assigneeId && !selfComment && !isClosedIssueStatus(input.issue.status)) {
      wakeups.set(`${assigneeId}:${input.issue.id}`, {
        agentId: assigneeId,
        wakeup: {
          source: "automation",
          triggerDetail: "system",
          reason: "issue_commented",
          payload: { issueId: input.issue.id, commentId: input.comment.id, mutation: "comment" },
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
          idempotencyKey: `issue_comment:${input.comment.id}:assignee:${assigneeId}`,
          contextSnapshot: {
            issueId: input.issue.id,
            taskId: input.issue.id,
            commentId: input.comment.id,
            wakeCommentId: input.comment.id,
            source: "issue.comment",
            wakeReason: "issue_commented",
          },
        },
      });
    }

    const { mentionedAgentIds: mentionedIds, authorUserIsActiveMember } =
      input.mentions ??
      (await resolveCommentMentionContext({ issue: input.issue, body: input.comment.body, actor }));
    for (const mentionedId of mentionedIds) {
      // PEN-5846: suppress a mention wake onto a closed row, exactly as the
      // assignee arm above already does and as the two inline paths
      // (`router.patch("/issues/:id", ...)` and
      // `router.post("/issues/:id/comments", ...)`) already did. Until this
      // guard, `idempotencyKey` — a DEDUPE mechanism — was what decided whether
      // a mention on a `done` row reached anybody: same row, same body, same
      // author, same mentioned agent, wake raised with the key and no wake
      // without it. Nothing on the create response distinguished the two.
      //
      // The decision is "suppress at all three sites" (PEN-5846, 2026-11-07),
      // and it rests on a statement of intent that was already in this file
      // before the divergence was found. It is the comment above
      // `skipAssigneeCommentWake` in the `router.patch("/issues/:id", ...)`
      // handler — NOT above that handler's mention loop, which carries a bare
      // guard with no prose: "Terminal issues are closed work for every agent,
      // including explicitly mentioned peers. Only an explicit reopen makes the
      // thread actionable again." That sentence sits on the assignee arm and
      // deliberately reaches past it to name mentioned peers, which is why it
      // settles this arm too. It is cited rather than restated so the two
      // cannot drift.
      //
      // Note what is NOT here: the inline sites spell this
      // `isClosedIssueStatus(...) && !reopened`, and the missing `&& !reopened`
      // is deliberate, not an omission. A keyed comment cannot reopen —
      // `POST /issues/:id/comments` refuses `idempotencyKey` together with any
      // move-to-todo ("Idempotent comments cannot change issue state", 400),
      // and on the replay path `effectiveMoveToTodoRequested` is forced false by
      // `!idempotentReplay`. So by the time this builder runs, a reopen has
      // either already rewritten `input.issue.status` to `todo`, making the
      // check false by itself, or been refused. `reopened` is not even in scope
      // here. This is the same reason the assignee arm above carries the bare
      // check.
      //
      // The GRANT, by contrast, carries no status term and must not acquire
      // one: `agentHasMentionGrantOnIssue` never reads the issues table, so a
      // mention on a closed row still authorizes the mentioned agent to reply.
      // Wake and grant are asymmetric ON PURPOSE — a closing handoff should
      // still hand over access without dispatching a run onto finished work.
      // Do not "fix" the asymmetry in either direction. See
      // docs/security/issue-authorization-model.md, "Who may grant a mention".
      //
      // PEN-6035 folded both terms into `classifyIssueMentionWake` so the
      // receipt this route returns is derived from the same function, not from
      // a second copy of these guards. The `granted_without_wake` verdict is
      // exactly the asymmetry two paragraphs up, named rather than implied.
      // `reopened: false` is the "not even in scope here" above.
      if (classifyIssueMentionWake({
        mentionedAgentId: mentionedId,
        issueStatus: input.issue.status,
        reopened: false,
        issueAssigneeAgentId: input.issue.assigneeAgentId,
        authorAgentId: actor.actorType === "agent" ? actor.actorId : null,
        authorUserIsActiveMember,
      }) !== "wake") continue;
      const key = `${mentionedId}:${input.issue.id}`;
      if (wakeups.has(key)) continue;
      wakeups.set(key, {
        agentId: mentionedId,
        wakeup: {
          source: "automation",
          triggerDetail: "system",
          reason: "issue_comment_mentioned",
          payload: { issueId: input.issue.id, commentId: input.comment.id },
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
          idempotencyKey: `issue_comment:${input.comment.id}:mention:${mentionedId}`,
          contextSnapshot: {
            issueId: input.issue.id,
            taskId: input.issue.id,
            commentId: input.comment.id,
            wakeCommentId: input.comment.id,
            wakeReason: "issue_comment_mentioned",
            source: "comment.mention",
          },
        },
      });
    }
    for (const { agentId, wakeup } of wakeups.values()) {
      effects.push({
        effectKind: "wake",
        effectKey: `wake:${agentId}:${input.issue.id}`,
        payload: { agentId, wakeup },
      });
    }
    effects.push({ effectKind: "watchdog_evaluation", effectKey: "watchdog_evaluation", payload: { runId: actor.runId } });
    if (actor.runId) {
      effects.push({ effectKind: "run_activity", effectKey: "run_activity", payload: { runId: actor.runId } });
    }
    return effects;
  }

  async function executeKeyedCommentEffect(effect: CommentEffectRow) {
    const [comment] = await db.select().from(issueComments).where(eq(issueComments.id, effect.commentId)).limit(1);
    const issue = await svc.getById(effect.issueId);
    if (!comment || !issue) throw new Error(`Comment effect target is missing: ${effect.id}`);
    const payload = effect.payload as Record<string, any>;
    const actor = payload.actor as PersistedCommentActor | undefined;

    switch (effect.effectKind) {
      case "references_sync": {
        await issueReferencesSvc.syncComment(comment.id);
        const after = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
        return issueReferencesSvc.diffIssueReferenceSummary(payload.referenceSummaryBefore, after) as unknown as Record<string, unknown>;
      }
      case "comment_activity": {
        if (await hasIssueCommentAddedActivity({ issueId: issue.id, commentId: comment.id })) return;
        if (!actor) throw new Error("Comment activity effect is missing actor context");
        const referenceEffect = await getEffectResult(db, comment.id, "references_sync");
        const diff = referenceEffect?.result as any;
        // The activity row and its plugin event must land together. The guard above
        // treats the activity row as proof the event was emitted, so if the event
        // were enqueued fire-and-forget and failed, the retry would skip this
        // branch and the `issue.comment.created` event would be lost permanently.
        // Committing both in one transaction makes the guard's premise true.
        const publish = await db.transaction(async (tx) =>
          logActivity(tx as unknown as typeof db, {
            companyId: issue.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "issue.comment_added",
            entityType: "issue",
            entityId: issue.id,
            details: {
              commentId: comment.id,
              bodySnippet: comment.body.slice(0, 120),
              identifier: issue.identifier,
              issueTitle: issue.title,
              ...summarizeIssueReferenceActivityDetails({
                addedReferencedIssues: (diff?.addedReferencedIssues ?? []).map(summarizeIssueRelationForActivity),
                removedReferencedIssues: (diff?.removedReferencedIssues ?? []).map(summarizeIssueRelationForActivity),
                currentReferencedIssues: (diff?.currentReferencedIssues ?? []).map(summarizeIssueRelationForActivity),
              }),
            },
            pluginEventPayloadExtra: {
              issueId: issue.id,
              body: comment.body,
              authorName: await resolveCommentAuthorName(actor as ReturnType<typeof getActorInfo>),
            },
          }, { deferPublish: true, enlistPluginOutbox: true }),
        );
        // Live fan-out only, after commit: durable delivery is already enqueued.
        publish();
        return;
      }
      case "interaction_expiry": {
        if (!actor) throw new Error("Interaction expiry effect is missing actor context");
        const expired = await issueThreadInteractionsSvc.expireRequestConfirmationsSupersededByComment(
          issue,
          comment,
          { agentId: actor.agentId, userId: actor.actorType === "user" ? actor.actorId : null },
        );
        await logExpiredRequestConfirmations({
          issue,
          interactions: expired,
          actor: actor as ReturnType<typeof getActorInfo>,
          source: "issue.comment",
        });
        return { expiredInteractionIds: expired.map((interaction) => interaction.id) };
      }
      case "recovery_revalidation":
        if (!actor) throw new Error("Recovery effect is missing actor context");
        await revalidateActiveSourceRecovery({
          issue,
          trigger: "comment",
          actor: actor as ReturnType<typeof getActorInfo>,
        });
        return;
      case "wake": {
        const agentId = payload.agentId;
        if (typeof agentId !== "string" || !payload.wakeup) throw new Error("Wake effect payload is invalid");
        const wakeup = payload.wakeup as IssueWakeupRequest;
        const skip = (wakeSkipped: string) => {
          logger.info(
            { commentId: comment.id, agentId, wakeSkipped, lastError: effect.lastError },
            "issue comment wake dropped",
          );
          return { wakeSkipped };
        };
        // BLO-64841: a wake this old is stale news, including one held over a pause.
        if (Date.now() - effect.createdAt.getTime() > COMMENT_WAKE_MAX_AGE_MS) return skip("stale");
        // `heartbeat.wakeup` is the one sink here that is not naturally
        // idempotent across "executed, then died before the ledger recorded it".
        // Its own coalescing only merges a wake into a still-queued/running run,
        // so once the first run finishes, a reclaim after lease expiry would
        // create a SECOND run for one comment. The wake carries a deterministic
        // idempotency key (`issue_comment:<commentId>:assignee|mention:<target>`),
        // and an accepted wake request keeps that key on a row that outlives the
        // run — so the key doubles as a durable receipt we can check first.
        //
        // Safe against the check-then-act race because effect claims serialize
        // execution of this effect: only the claim holder reaches this line.
        const idempotencyKey = wakeup.idempotencyKey;
        if (typeof idempotencyKey === "string" && idempotencyKey.length > 0) {
          const receipt = await findWakeIdempotencyReceipt(db, {
            companyId: issue.companyId,
            idempotencyKey,
          });
          if (receipt) return { wakeSkipped: "already_accepted", wakeupRequestId: receipt.id };
        }
        // BLO-64841: every refused `wakeup` writes a `skipped` row, so a retry asks
        // first and stays queued while the agent is paused or over budget.
        if (effect.attempts > 1) {
          const hold = await heartbeat.getWakeHold(agentId, { issueId: issue.id, projectId: issue.projectId });
          if (hold === "terminated") return skip(hold);
          if (hold) throw new Error(`${WAKE_HELD_PREFIX}${hold}`);
        }
        try {
          await heartbeat.wakeup(agentId, wakeup);
        } catch (err) {
          const details = err instanceof HttpError ? (err.details as { reason?: unknown } | undefined) : undefined;
          if (details?.reason !== "terminated") throw err;
          return skip("terminated");
        }
        return;
      }
      case "watchdog_evaluation":
        await taskWatchdogsSvc.reconcileForIssueAndAncestors(issue.companyId, issue.id, {
          runId: typeof payload.runId === "string" ? payload.runId : null,
        });
        return;
      case "run_activity":
        if (typeof payload.runId === "string") await heartbeat.reportRunActivity(payload.runId);
        return;
      default:
        throw new Error(`Unknown comment effect kind: ${effect.effectKind}`);
    }
  }

  const processKeyedCommentEffects = (commentId: string) =>
    processCommentEffects(db, commentId, executeKeyedCommentEffect);
  opts.registerCommentEffectProcessor?.(processKeyedCommentEffects);

  /**
   * Drain a committed comment's effects inline, and never fail the response for
   * doing so (PEN-5669).
   *
   * By the time this runs the comment AND the full set of effect intents it
   * owes have committed together, so the work is already guaranteed to happen:
   * `processCommentEffects` writes a failed effect back as `queued`/`failed`
   * with a backoff (`releaseEffect`) BEFORE it rethrows, and
   * `startIssueCommentEffectReconciler` polls for due work every second.
   *
   * That release is itself a write and can fail too — the same deadlock, or a
   * second blip. Do NOT tighten this catch on the assumption that the row is
   * always back to `queued`: an un-released row stays `processing` with its
   * lease, and `listCommentsWithResumableEffects` reclaims it once the lease
   * expires. Recovery then waits out the lease rather than the backoff, which
   * is slower but equally certain. The
   * rethrow's only remaining effect was to tell the caller its write had failed
   * about work the system was about to complete regardless — a 503 whose own
   * advice ("replay the request") is at best a no-op. The one traced victim was
   * the `markCommentProcessedIfSettled` stamp, the last statement of the drain,
   * whose own contract is that a minute of latency costs nothing.
   *
   * What a same-key replay sees while the effects are still `queued`: the keyed
   * lookup finds the comment, `idempotencyProcessedAt` is still null, so the
   * early `200`-and-return does NOT fire. The request falls through, finds the
   * intents already enqueued (`hasCommentEffects`), re-drains, and answers 200
   * with `deduplicated: true`. No second comment is inserted and no intent is
   * duplicated — `enqueueCommentEffects` conflicts on
   * `(comment_id, effect_key)`. The early-return becomes reachable only once
   * every effect has settled, which is the condition it was always asserting;
   * swallowing the drain failure does not weaken it, it just stops a comment
   * that is genuinely unfinished from being reported as a failed write.
   *
   * A failure BEFORE the commit still fails the request, and must: there the
   * caller's comment genuinely did not land.
   */
  async function drainCommentEffectsAfterCommit(input: { commentId: string; issueId: string }) {
    try {
      await processKeyedCommentEffects(input.commentId);
    } catch (err) {
      logger.warn(
        { err, commentId: input.commentId, issueId: input.issueId },
        "inline issue-comment effect drain failed after commit; left to the reconciler",
      );
    }
  }

  function parseDateQuery(value: unknown, field: string) {
    if (typeof value !== "string" || value.trim().length === 0) return undefined;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      throw new HttpError(400, `Invalid ${field} query value`);
    }
    return parsed;
  }

  async function runSingleFileUpload(req: Request, res: Response, fileSizeLimit: number) {
    const upload = multer({
      storage: multer.memoryStorage(),
      limits: { fileSize: fileSizeLimit, files: 1 },
    });
    await new Promise<void>((resolve, reject) => {
      upload.single("file")(req, res, (err: unknown) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async function assertCanManageIssueApprovalLinks(req: Request, res: Response, companyId: string) {
    assertCompanyAccess(req, companyId);
    if (req.actor.type === "board") return true;
    if (!req.actor.agentId) {
      res.status(403).json({ error: "Agent authentication required" });
      return false;
    }
    const actorAgent = await agentsSvc.getById(req.actor.agentId);
    if (!actorAgent || actorAgent.companyId !== companyId) {
      res.status(403).json({ error: "Forbidden" });
      return false;
    }
    if (actorAgent.role === "ceo" || Boolean(actorAgent.permissions?.canCreateAgents)) return true;
    res.status(403).json({ error: "Missing permission to link approvals" });
    return false;
  }

  /**
   * BLO-24699: the approval-side half of the attach boundary. Deliberately mirrors
   * `assertApprovalAccessAllowed` in `routes/approvals.ts` — same action, same
   * resource, same 403 body — because the point of this route's relaxation is that
   * the two doors to a row in `issue_approvals` decide alike. Any drift here
   * reopens the asymmetry the relaxation closed, just on the approval side instead
   * of the issue side.
   *
   * Scoped to `issue.companyId` rather than reloading the approval: `link()` calls
   * `assertIssueAndApprovalSameCompany` and rejects a cross-company pair with 422,
   * so for every link that could succeed the two companies are the same one.
   *
   * Ordinary agents hold `company_scope:read`, so this is a no-op for them and the
   * BLO-23036 escalation path is untouched. What it excludes is the scoped-key
   * classes `authorization.ts` denies the action outright while still allowing
   * `issue:mutate` on their own issue: task-bridge keys, skill-test run tokens, and
   * low-trust-preset agents — all of which the dropped
   * `assertCanManageIssueApprovalLinks` gate happened to keep off this route.
   */
  async function assertApprovalReadAllowed(req: Request, res: Response, companyId: string) {
    if (await actorCanReadCompanyScope(req, companyId)) return true;
    res.status(403).json({ error: "Approvals are outside this actor's authorization boundary" });
    return false;
  }

  /**
   * BLO-24699: the *attach* half of the approval-link boundary, decided through the
   * same evaluator as `POST /companies/:companyId/approvals` so the two doors to a
   * row in `issue_approvals` cannot reach different verdicts for the same
   * (actor, issue) pair.
   *
   * ## Why this route no longer runs `assertCanManageIssueApprovalLinks`
   *
   * That gate is company-scoped — `role === "ceo" || permissions.canCreateAgents` —
   * and never looks at the issue. It was not a boundary so much as an accident of
   * which door an agent picked: the identical end state was always reachable by
   * filing the approval with an `issueIds` array instead, which is the channel
   * BLO-23036 requires for `request_board_approval` escalations. Measured against
   * this company's roster on 2026-08-11, the gate admits 2 of 16 agents (CEO, CTO)
   * on this route while excluding none of the other 14 from the create route.
   *
   * Copying the gate onto create instead (the symmetric fix) was rejected: it would
   * let those 14 agents file an escalation card but not attach it to the issue it
   * concerns, which is precisely the context-free escalation BLO-23036 exists to
   * close.
   *
   * The only capability this relaxation adds is attaching a *pre-existing* approval.
   * For an ordinary agent that discloses nothing new: `GET /approvals/:id` and
   * `GET /companies/:companyId/approvals` are gated by the same `company_scope:read`
   * as create, so any agent that can file an approval can already read every
   * approval in its company.
   *
   * That argument covers ordinary agents and *only* ordinary agents. It does not
   * hold for the scoped-key classes `authorization.ts` denies `company_scope:read`
   * outright while still allowing `issue:mutate` on their own issue — task-bridge
   * keys, skill-test run tokens, and low-trust-preset agents. For those, attaching
   * would have been a genuinely new read: `GET /issues/:id/approvals` returns the
   * linked approvals to any actor that can read the issue, so a guessed approval id
   * attached to their own issue would come back readable. The dropped gate happened
   * to exclude them; `assertApprovalReadAllowed` on the route now excludes them on
   * purpose, which is also what makes the two doors actually equivalent rather than
   * equivalent-for-agents. Found in review of PR #1293.
   *
   * `DELETE /issues/:id/approvals/:approvalId` deliberately keeps the privileged
   * gate — see the note there.
   */
  async function assertIssueApprovalLinkAllowed(
    req: Request,
    res: Response,
    issue: IssueApprovalLinkAuthorizationIssue,
    /** PEN-5511: who filed the card being attached. See the evaluator header. */
    subject?: IssueApprovalLinkSubject | null,
  ) {
    // BLO-23763: this helper receives an already-looked-up issue, so answering a
    // cross-tenant `issue.companyId` with `assertCompanyAccess`'s 403 would say
    // "exists in another tenant" where a missing id says 404 — the existence
    // oracle `hasCompanyAccess` documents in routes/authz.ts. The predecessor
    // `assertCanManageIssueApprovalLinks` took a bare `companyId: string` and so
    // never tripped that guard; taking the row itself does, which is a real
    // widening of what this frame can leak, not just a lint shape.
    //
    // The sole caller reaches here through `getAccessibleResource`, which has
    // already applied both halves, so for that path this is a no-op. It is kept
    // rather than dropped so the helper closes the oracle on its own terms: the
    // whole point of BLO-24699 is that two doors decide alike, and a second
    // caller wiring itself up without the gate must not be able to reintroduce
    // the leak here.
    if (!hasCompanyAccess(req, issue.companyId)) {
      res.status(404).json({ error: "Issue not found" });
      return false;
    }
    assertCompanyAccess(req, issue.companyId);
    // BLO-24699 review: the evaluator reproduces the watchdog *subtree*
    // confinement AND the freshness revalidation at every door — it reaches the
    // plugin-provided service through `serviceIndex`, so `approvalRoutes` is not
    // cut off from it (see the evaluator header, which rebuts the earlier claim
    // that it was). This route keeps running the full gate anyway, because that
    // is what preserves this door's `deny_task_watchdog_scope` audit row and its
    // pre-refactor 409 staleness contract exactly as they were.
    //
    // Only its denial is terminal, though. Pre-refactor an in-subtree watchdog
    // allow was still refused by `assertCanManageIssueApprovalLinks` unless the
    // agent was privileged; returning it here would skip the evaluator and let a
    // watchdog attach approvals to a peer's checked-out issue that the create
    // door refuses for the same pair (Ally, PR #1271). So a watchdog allow falls
    // through: the evaluator re-runs subtree and freshness (side-effect-free)
    // and then applies the execution-run and assignee branches exactly as the
    // create door does, so both doors reach the same 409/403 for that pair.
    const watchdogDecision = await assertTaskWatchdogScopedIssueMutationAllowed(req, res, issue, {
      deniedWriteAction: "issue:mutate",
    });
    if (watchdogDecision === false) return false;
    const verdict = await evaluateAgentIssueApprovalLinkAuthorization(
      { access, db },
      req,
      issue,
      subject,
    );
    if (verdict.allowed) return true;
    res.status(verdict.status).json({
      error: verdict.error,
      details: {
        ...verdict.details,
        reason: verdict.reason,
        boundary: verdict.boundary,
        securityPrinciples: ["Least Privilege", "Complete Mediation", "Fail Securely"],
      },
    });
    // BLO-24699 review: dropping `assertAgentIssueMutationAllowed` also dropped
    // its `recordDeniedIssueWrite` call, so boundary probing through this route
    // stopped leaving an `issue_write_denied` row. The evaluator itself stays
    // side-effect-free — the reason it does not record is that an approval-create
    // body carries `payload`, which for `hire_agent` holds secrets. That argument
    // is about the *create* route and does not transfer here: this body is
    // `linkIssueApprovalSchema`-validated to `{approvalId}`, so recording it at
    // this call site is safe and restores the trail.
    await recordDeniedIssueWrite(req, issue, "issue:mutate", {
      // The evaluator's refusal reasons are one of its own `deny_*` literals, a
      // denied `IssueAccessDecision` reason, or, on the creator/manager-chain
      // branch, the *allow* reason of a grant that is comment-only here. That
      // last case does not narrow: `deniedBoundaryReason` maps it to its
      // `deny_missing_grant` fallback, so `boundaryReason` carries the verbatim
      // value, as at every sibling call site (Ally, PR #1271).
      reason: deniedBoundaryReason(verdict.reason as IssueAccessDecision["reason"]),
      boundaryReason: verdict.reason as IssueAccessDecision["reason"],
      responseStatus: responseStatusForDeniedWrite(res, verdict.status),
    });
    return false;
  }

  function actorCanAccessCompany(req: Request, companyId: string) {
    if (req.actor.type === "none") return false;
    if (req.actor.type === "agent") return req.actor.companyId === companyId;
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return true;
    return (req.actor.companyIds ?? []).includes(companyId);
  }

  type TaskAssignmentAuthorizationScope = {
    issueId?: string | null;
    projectId?: string | null;
    parentIssueId?: string | null;
    assigneeAgentId?: string | null;
    assigneeUserId?: string | null;
    /**
     * BLO-19094: the row's own origin kind, so the `tasks:assign` self-claim
     * guard can refuse self-appointment onto a shell whose ownership confers a
     * grant elsewhere. Pass it wherever the caller has already loaded the
     * issue; omitting it is safe but makes the guard reload the row.
     */
    originKind?: string | null;
    /**
     * BLO-19094: the assignee the row currently carries, as distinct from
     * `assigneeAgentId`, which is the assignment *target*. The self-claim
     * guard needs both to tell "claiming an unowned shell" from "an agent
     * being handed work by someone else".
     */
    currentAssigneeAgentId?: string | null;
    /**
     * PEN-5940: the *user* the row currently carries, as distinct from
     * `assigneeUserId`, which is the user work is being handed TO. Pass it
     * wherever the caller has already loaded the row; omitting it is safe but
     * makes the guard reload the row, and a wrong `null` is not — it is the
     * fail-open direction, so pass the live field rather than a literal.
     */
    currentAssigneeUserId?: string | null;
  };

  async function resolveAssignmentProjectId(input: {
    companyId: string;
    projectId: string | null | undefined;
    parentIssueId?: string | null;
  }) {
    if (input.projectId !== undefined) return input.projectId;
    if (!input.parentIssueId) return null;
    const parent = await svc.getById(input.parentIssueId);
    if (!parent || parent.companyId !== input.companyId) return null;
    return parent.projectId ?? null;
  }

  async function assertCanAssignTasks(
    req: Request,
    companyId: string,
    assignmentScope?: TaskAssignmentAuthorizationScope,
  ) {
    assertCompanyAccess(req, companyId);
    const decision = await access.decide({
      actor: req.actor,
      action: "tasks:assign",
      resource: {
        type: "issue",
        companyId,
        issueId: assignmentScope?.issueId ?? null,
        projectId: assignmentScope?.projectId ?? null,
        parentIssueId: assignmentScope?.parentIssueId ?? null,
        assigneeAgentId: assignmentScope?.assigneeAgentId ?? null,
        assigneeUserId: assignmentScope?.assigneeUserId ?? null,
        currentAssigneeAgentId: assignmentScope?.currentAssigneeAgentId ?? null,
        // PEN-5940: left `undefined` (not `??`-collapsed to null) for the same
        // reason as `originKind` below — the guard must be able to tell "no
        // user holds this row" from "the caller did not look", and reload only
        // in the latter case. Collapsing to `null` is the fail-open direction.
        currentAssigneeUserId: assignmentScope?.currentAssigneeUserId,
        // BLO-19094: `originKind` is left `undefined` (not `??`-collapsed to
        // null) when the caller did not supply it, so the self-claim guard can
        // tell "no origin kind" from "not looked up" and reload only in the
        // latter case. See recoveryOrReviewIssueBlocksUnassignedAgentClaim.
        originKind: assignmentScope?.originKind,
      },
      scope: assignmentScope ?? null,
    });
    if (decision.allowed) return;
    throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
  }

  function isTaskBridgeKeyActor(req: Request) {
    return req.actor.type === "agent" && req.actor.source === "agent_key" && req.actor.keyScope?.kind === "task_bridge";
  }

  function isSkillTestScopedActor(req: Request) {
    return req.actor.type === "agent" && req.actor.keyScope?.kind === "skill_test";
  }

  function taskBridgeOriginForActor(req: Request) {
    return isTaskBridgeKeyActor(req) && req.actor.keyId
      ? { originKind: "task_bridge", originId: req.actor.keyId }
      : null;
  }

  async function assertTaskBridgeCreateAllowed(
    req: Request,
    companyId: string,
    assignmentScope: TaskAssignmentAuthorizationScope,
  ) {
    if (!isTaskBridgeKeyActor(req)) return;
    await assertCanAssignTasks(req, companyId, assignmentScope);
  }

  async function decideIssueAccess(
    req: Request,
    issue: {
      id: string;
      companyId: string;
      projectId: string | null;
      parentId: string | null;
      assigneeAgentId: string | null;
      assigneeUserId: string | null;
      createdByAgentId?: string | null;
      status: string;
      originKind?: string | null;
      originId?: string | null;
    },
    action: "issue:comment" | "issue:read" | "issue:mutate",
  ) {
    return access.decide({
      actor: req.actor,
      action,
      resource: {
        type: "issue",
        companyId: issue.companyId,
        issueId: issue.id,
        projectId: issue.projectId,
        parentIssueId: issue.parentId,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        createdByAgentId: issue.createdByAgentId ?? null,
        status: issue.status,
        // Deliberately NOT `?? null`: authorization distinguishes "caller did
        // not look it up" (undefined -> reload the row) from "row has no
        // origin kind" (null -> trust it and skip the reload). Collapsing them
        // here would make every origin-less issue pay an extra SELECT.
        originKind: issue.originKind,
        originId: issue.originId ?? null,
      },
      scope: {
        issueId: issue.id,
        projectId: issue.projectId,
        parentIssueId: issue.parentId,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        originKind: issue.originKind ?? null,
        originId: issue.originId ?? null,
      },
    });
  }

  // BLO-19087: an @-mention does not by itself authorize the mentioned agent to
  // reply. The author gate is `commentAuthorCanGrantIssueMention`: only the
  // issue's own assignee, or an active-membership user, can grant. It is
  // deliberate — it stops mention grants chaining agent-to-agent — so the fix is
  // not to widen it but to stop the invitation being silent about its terms.
  //
  // PEN-5334: this block used to say the wake path applied NO gate, and the
  // remediation below told a blocked agent that a non-assignee mention "wakes you
  // but does not authorize you". Both are wrong as shipped. Every mention-wake
  // site in this file runs the SAME predicate and skips a mention that fails it,
  // so a non-entitled author's mention raises no wake at all — and because it
  // still BINDS, it is also absent from the create response's `unboundMentions`,
  // which is PEN-5180's only signal.
  //
  // PEN-5812: that used to end "and nothing anywhere names the reason". It now
  // does. The create response carries `mentionsWithoutGrant`, the resolved
  // mentions whose wake this author was not entitled to raise on this row —
  // computed from this same predicate, so the receipt cannot drift from the
  // gate. A name in both `boundMentions` and `mentionsWithoutGrant` is the
  // inert mention, named. The gate itself is unchanged; only the silence is.
  //
  // PEN-5846: "the SAME predicate" above is true, and it is not the whole gate.
  // A mention wake carries TWO terms, not one — the entitlement predicate named
  // above, and a closed-status term (`isClosedIssueStatus(...)`, spelled
  // `&& !reopened` at the two inline sites, where a reopen is reachable). A
  // mention on a `done` or `cancelled` row raises no wake however entitled its
  // author is. Note the lineage before trusting the one-gate sentence: this
  // block first said the wake path applied NO gate, PEN-5334 corrected that to
  // one, and the truth is two — a sentence reads MORE settled for having been
  // corrected once, so the paragraph above is left standing and qualified here
  // rather than quietly rewritten.
  //
  // The closed term is on the WAKE only. The GRANT has no status term:
  // `agentHasMentionGrantOnIssue` never reads the issues table at all, so there
  // is nothing there to suppress and adding a status term would mean adding a
  // join that does not exist. On a closed row an entitled author's mention
  // therefore GRANTS `issue:comment` and WAKES NOBODY, and that asymmetry is
  // the decision, not a leftover: a closing "this is done, over to you" should
  // hand over access without dispatching a run onto finished work. Do not
  // remove the status term from the wake, and do not add one to the grant.
  //
  // PEN-5353: the three sites are cited by symbol, not by line. They are the
  // `continue`-on-non-`"wake"`-`classifyIssueMentionWake` guards in
  // `buildKeyedCommentEffectIntents`, in the `router.patch("/issues/:id", ...)`
  // handler, and in the `router.post("/issues/:id/comments", ...)` handler.
  // `grep -n classifyIssueMentionWake server/src/routes/issues.ts` lists the
  // definition plus exactly those three and the `commentResponseBody()`
  // partition — which is the point of the function: the receipt is a fourth
  // READER of the decision, not a fourth copy of it (PEN-6035). This comment
  // previously carried raw line numbers; they went stale on the very PR that
  // added this block, which is why they are gone. It cited
  // `commentAuthorCanGrantIssueMention` until PEN-6035 moved the call inside
  // `classifyIssueMentionWake`, where it is now the first of two terms.
  //
  // Pinned by "does not wake a mentioned agent when an agent comment cannot
  // grant reply access" and "does not enqueue a keyed mention wake when an agent
  // cannot grant reply access" in
  // __tests__/issue-update-comment-wakeup-routes.test.ts, each with a positive
  // control. Those two are a per-path pair on the ENTITLEMENT axis, and a
  // per-path pair is structurally blind to a cross-path divergence on the
  // STATUS axis — which is how PEN-5846 survived. The status term is pinned by
  // the differential cases in "closed-row mention wakes do not depend on
  // `idempotencyKey` (PEN-5846)" in the same file, which post the same body to
  // the same closed row with and without a key and compare the two wake sets to
  // each other rather than to a constant. "the receipt separates a granted
  // mention that woke nobody from one that woke (PEN-6035)" pins the third
  // axis: that the REPORT of the decision tracks the decision.
  //
  // The wake and the grant are co-extensive only AT CREATE TIME. The grant is
  // re-derived per request against the issue's CURRENT assignee (`decideBase`
  // passes `resource.assigneeAgentId` as `issueAssigneeAgentId` into
  // `agentHasMentionGrantOnIssue`, in `services/authorization.ts`), so
  // REASSIGNING the row revokes a mention the previous assignee wrote while its
  // wake has already fired. That is the one
  // real "woken but not authorized" path, and it is staleness, not a hole in the
  // author gate. Model: docs/security/issue-authorization-model.md, "Who may
  // grant a mention".
  //
  // This names the one action that actually clears the denial. BLO-18152 got as
  // far as labelling the boundary "grant" and its own note suggests "retry with
  // a mention", which is a trap: the mention has to come from a *specific*
  // author, and a mention from anyone else leaves the agent looping.
  // PEN-2394: the text below used to say "a comment containing agent://<id>",
  // and that form grants nothing. `agentHasMentionGrantOnIssue` prefilters with
  // a LIKE on the raw substring but then gates on `extractAgentMentionIds`,
  // whose regex only matches the markdown link `[label](agent://<id>)`. So an
  // assignee who followed this message to the letter got the same 403 back,
  // still telling them to do what they had already done — and, because the
  // remediation was plausible, they kept retrying it instead of escalating.
  // Tested with a control arm: the grant string was posted verbatim by the named
  // assignee and the denial was byte-identical to an issue where nothing was
  // ever posted.
  //
  // The fix is the message, not the check. Widening the parser to accept a bare
  // `agent://<id>` would make quoting this very error body inside a comment hand
  // out comment access by accident, and a bare string does not wake the agent
  // either — the mention link is the one form that both wakes and authorizes.
  //
  // Which is exactly why the form below keeps the literal `<agent-id>`
  // placeholder instead of interpolating the actor's real id into the link:
  // `[@name](agent://<agent-id>)` fails `parseAgentMentionHref` (`new URL` throws
  // on the angle brackets), so the whole body stays inert when someone pastes it
  // into a comment to ask about it rather than to grant. Substituting the real id
  // into the link — the obvious "helpful" edit — turns this error text into a
  // live grant that fires on quotation, which is the hazard the paragraph above
  // refuses to accept from the parser side. The id is given separately, bare, on
  // the next clause; bare tokens grant nothing, which is the whole point.
  //
  // BLO-22742: the per-issue mention is the only *transferable* grant, and it
  // does not scale. A sweep hit this deny on 216 issues at once and had no
  // route out, because both remedies above are per-issue and neither is
  // something the blocked agent can execute itself. There is a second standing
  // authorization the text never mentioned: `allow_manager_chain`
  // (services/authorization.ts) carries `issue:comment` to any agent above the
  // assignee in the `reportsTo` chain, with no grant and no per-issue setup. A
  // peer cannot self-serve it — that is the point — but it means "escalate to
  // their manager" is a real, in-system answer to fan-out notification, not a
  // workaround. Naming it here is what turns a 216-issue wall into one handoff.
  function issueCommentGrantRemediation(input: {
    actorAgentId: string;
    assigneeAgentId: string | null;
    reason: Awaited<ReturnType<typeof decideIssueAccess>>["reason"];
    nearMissRelations?: string[];
    issueStatus?: string | null;
  }): string | null {
    if (input.reason !== "deny_missing_grant") return null;
    if (!input.assigneeAgentId) return null;
    if (input.assigneeAgentId === input.actorAgentId) return null;
    // PEN-6035: checked against the PEN-5846 ruling and found SOUND but
    // incomplete on a closed row. The instruction itself still works there —
    // `agentHasMentionGrantOnIssue` never reads the issues table, so the
    // assignee's mention grants exactly as described, `done`/`cancelled` or
    // not. What changes is that nothing announces it: the mention raises no
    // wake, so the reader of this message is not told the grant arrived, and
    // the assignee is not woken by the ask either. A reader who takes "it takes
    // effect immediately" to mean "you will hear about it" waits forever, which
    // is the one way this text can mislead. Say so rather than weaken the
    // remedy, and say it only where it is true.
    const closedRowNote = isClosedIssueStatus(input.issueStatus)
      ? (
        ` Note this issue is ${input.issueStatus}: a mention still grants on a closed issue, but it wakes ` +
        `nobody — not you when the grant lands, and not the assignee when you ask for it. Nothing will ` +
        `notify you, so retry the write rather than waiting, and raise the ask somewhere that does wake ` +
        `them. The assignee sees it on their side: a mention that grants without waking is reported as ` +
        `mentionsGrantedWithoutWake on their comment receipt.`
      )
      : "";
    // PEN-5780: a `dependency_edge` near miss is not the state the text below
    // describes. The actor already holds a live edge, so "respond on an issue
    // you are assigned to and reference this one" is what they just tried, and
    // the batch-escalation advice aims at a chain that is not the obstacle —
    // the obstacle is one missing stamp. Name the stamp instead. Mentioning
    // still works, so it stays on offer; it is simply no longer the only door.
    if (input.nearMissRelations?.includes("dependency_edge")) {
      return (
        `A blocks edge already joins this issue to a non-terminal issue you are assigned, so the dependency ` +
        `itself is not missing. What is missing is the edge's creator standing: an edge counts only when it ` +
        `was declared by this issue's assignee (agent://${input.assigneeAgentId}) or creator, by a manager of ` +
        `its assignee, or by a board user. An edge you declared yourself confers no reach, by design — ` +
        `otherwise any agent could mint comment access to any issue by pointing its own blockedBy at it. ` +
        `Ask agent://${input.assigneeAgentId} to @-mention you here: that grants comment access on its own, ` +
        `in one act, and is derived live, so it takes effect immediately. Re-declaring the dependency is NOT ` +
        `a substitute — an unchanged edge keeps its original creator stamp, so re-sending the same blocker ` +
        `set changes nothing. Inverting the edge is not a remedy either: it records a dependency that ` +
        `does not hold. Re-stamping is possible but takes two writes, by a principal with standing on ` +
        `this issue who can also write the blocker set that holds the edge; for an edge on your own ` +
        `issue's blocker set that is a board user.` + closedRowNote
      );
    }
    return (
      `Being @-mentioned here does not grant you comment access. Only this issue's assignee ` +
      `(agent://${input.assigneeAgentId}) or a board user can grant it, by posting a comment on ` +
      `this issue that @-mentions you as a markdown link of the form [@name](agent://<agent-id>), ` +
      `where <agent-id> is ${input.actorAgentId}. A bare agent://${input.actorAgentId} in the ` +
      `comment body is not a mention — it neither wakes you nor grants anything. A mention written ` +
      `by any other agent is inert on both halves: it neither wakes you nor authorizes you, and it ` +
      `reports nothing to whoever wrote it, so asking a peer to post one achieves nothing. Until ` +
      `then, respond on an issue you are assigned to and reference this one, or ask the assignee ` +
      `to mention you here. If ` +
      `you need to reach this assignee across many issues at once, do not collect grants one ` +
      `issue at a time: escalate the batch to an agent above them in the reportsTo chain, ` +
      `which carries issue:comment on their assignees' issues without any grant.` + closedRowNote
    );
  }

  // PEN-4495: the companion to `issueCommentGrantRemediation`, for the capability
  // that had no remediation at all. A non-assignee denied a document or field
  // write got `deny_missing_grant` with no relation list and no route — so the
  // reasonable next move was to go looking for the grant named in the COMMENT
  // remediation, post an `agent://` mention, and find that it changes nothing.
  // Three agents paid a run for that in turn (PEN-2394, PEN-3940, PEN-4462), and
  // the third reasonably read it as PEN-2394 having regressed. It had not:
  // PEN-2394 was the comment path and its fix holds. `issue:mutate` simply never
  // had a grant route, and must not get one — "a mentioned agent: denied
  // issue:mutate" is an explicit negative control in
  // docs/security/issue-authorization-model.md. So this text does not offer a
  // grant to obtain; it names the two routes that actually exist (hatch 1 and the
  // assignment itself) and closes the mention door explicitly, because leaving it
  // unmentioned is what kept sending agents through it.
  // PEN-5920: this text is the half the agent actually reads. `decideBase` now
  // returns a dedicated explanation for a row a person holds, but every route
  // through `assertAgentIssueMutationAllowed` attaches this remediation to the
  // same 403 `details` — so for `assigneeAgentId: null` with `assigneeUserId`
  // set, the decision said "comment instead" while this string, one key away,
  // still offered "have the issue assigned to you". That is precisely the
  // advice the narrowing exists to withdraw: taking assignment off a person is
  // how the denial gets worked around rather than answered. Branch the route
  // clause on who holds the row — a human-held row has one route out, and it is
  // not reassignment. `deny_human_assigned_issue` is accepted alongside
  // `deny_missing_grant` below because that denial is the one this branch is
  // for; it is a narrowing of the same boundary, not a different one.
  function issueMutationGrantRemediation(input: {
    actorAgentId: string;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
    reason: Awaited<ReturnType<typeof decideIssueAccess>>["reason"];
  }): string | null {
    if (input.reason !== "deny_missing_grant" && input.reason !== "deny_human_assigned_issue") return null;
    if (input.assigneeAgentId === input.actorAgentId) return null;
    const humanHeld = !input.assigneeAgentId && Boolean(input.assigneeUserId);
    const assigneeClause = input.assigneeAgentId
      ? `This issue is assigned to agent://${input.assigneeAgentId}. `
      : humanHeld
        ? // PEN-5940: name the holder. "A person" alone leaves the agent with no
          // one to ask, which is the PEN-4495 defect — a remediation that names
          // no route at all — reappearing one level down. The phrasing itself is
          // pinned twice in issue-agent-mutation-ownership-routes.test.ts, so
          // extend it rather than rewording it.
          `This issue is assigned to a person, not to an agent (user ${input.assigneeUserId}). `
        : "";
    const routeClause = humanHeld
      ? `The route that works: comment on the issue — the person holding it reads the thread ` +
        `and makes the write. Do not reassign the row to yourself to get around this.`
      : `The routes that do work: ask the assignee to make the write for you (they hold every ` +
        `field), or have the issue assigned to you.`;
    return (
      `Writes to this issue — including its documents — are relationship-gated, not ` +
      `grant-gated. ${assigneeClause}Unlike issue:comment, no grant can satisfy issue:mutate: ` +
      `being @-mentioned here does not authorize it, and neither does managing the assignee, ` +
      `creating the issue, or holding a blocks edge to it — those do not authorize this write. ` +
      `Do not post an agent:// mention expecting it to grant this; it will not. ${routeClause} ` +
      `If you need to record findings the assignee has not promoted yet, ` +
      `write them on an issue you are assigned to and reference this one. See ` +
      `docs/security/issue-authorization-model.md for the full model.`
    );
  }

  function readAgentRunId(req: Request) {
    return req.actor.type === "agent" ? req.actor.runId?.trim() || null : null;
  }

  type IssueCommentAuthorizationIssue = {
    id: string;
    companyId: string;
    projectId: string | null;
    parentId: string | null;
    status: string;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
    createdByAgentId?: string | null;
    checkoutRunId?: string | null;
    executionRunId?: string | null;
  };

  type IssueCommentAuthorizationResult =
    | { allowed: true; decision: true | Awaited<ReturnType<typeof decideIssueAccess>>; reason: string }
    | { allowed: false; kind: "agent_auth_required"; status: 403; error: string; reason: "deny_agent_auth_required" }
    | {
        allowed: false;
        kind: "watchdog_denied";
        status: 403 | 409;
        error: string;
        reason: "deny_task_watchdog_scope";
        boundary: "watchdog";
        details: Record<string, unknown>;
      }
    | {
        allowed: false;
        kind: "boundary_denied";
        status: 403;
        decision: Awaited<ReturnType<typeof decideIssueAccess>>;
        reason: Awaited<ReturnType<typeof decideIssueAccess>>["reason"];
        boundary: string;
        remediation: string | null;
      }
    | {
        allowed: false;
        kind: "missing_run_id";
        status: 401;
        error: "Agent run id required";
        reason: "deny_missing_run_id";
        boundary: "run";
        remediation: string;
      };

  async function evaluateFreshTaskWatchdogSourceMutation(
    scope: Awaited<ReturnType<typeof resolveTaskWatchdogMutationScope>>,
    issue: { id: string },
  ) {
    if (scope.kind !== "watchdog") return { allowed: true as const };
    if (scope.watchdogIssueId && issue.id === scope.watchdogIssueId) return { allowed: true as const };

    const revalidated = await taskWatchdogsSvc.revalidateMutationScope(scope);
    if (revalidated.allowed) return { allowed: true as const };
    return {
      allowed: false as const,
      status: 409 as const,
      error: revalidated.reason,
      details: {
        watchedIssueId: scope.watchedIssueId,
        watchdogId: scope.watchdogId,
        runStopFingerprint: scope.stopFingerprint,
        currentState: revalidated.classification?.state ?? null,
        currentStopFingerprint:
          revalidated.classification && "stopFingerprint" in revalidated.classification
            ? revalidated.classification.stopFingerprint
            : null,
      },
    };
  }

  async function evaluateTaskWatchdogScopedIssueCommentAuthorization(
    req: Request,
    issue: IssueCommentAuthorizationIssue,
  ): Promise<IssueCommentAuthorizationResult | null> {
    if (req.actor.type !== "agent") return null;
    const scope = await resolveTaskWatchdogMutationScope(db, req.actor);
    if (scope.kind === "none") return null;
    const result = await taskWatchdogScopeAllowsIssueMutation(db, scope, issue);
    if (result.kind === "invalid") {
      return {
        allowed: false,
        kind: "watchdog_denied",
        status: 403,
        error: result.detail,
        reason: "deny_task_watchdog_scope",
        boundary: "watchdog",
        details: {
          issueId: issue.id,
          securityPrinciples: ["Least Privilege", "Complete Mediation", "Fail Securely"],
        },
      };
    }
    const fresh = await evaluateFreshTaskWatchdogSourceMutation(scope, issue);
    if (!fresh.allowed) {
      return {
        allowed: false,
        kind: "watchdog_denied",
        status: fresh.status,
        error: fresh.error,
        reason: "deny_task_watchdog_scope",
        boundary: "watchdog",
        details: fresh.details,
      };
    }
    return { allowed: true, decision: true, reason: "allow_task_watchdog_scope" };
  }

  async function evaluateAgentIssueCommentAuthorization(
    req: Request,
    issue: IssueCommentAuthorizationIssue,
  ): Promise<IssueCommentAuthorizationResult> {
    if (req.actor.type !== "agent") return { allowed: true, decision: true, reason: "allow_non_agent" };
    const actorAgentId = req.actor.agentId;
    if (!actorAgentId) {
      return {
        allowed: false,
        kind: "agent_auth_required",
        status: 403,
        error: "Agent authentication required",
        reason: "deny_agent_auth_required",
      };
    }

    const watchdogDecision = await evaluateTaskWatchdogScopedIssueCommentAuthorization(req, issue);
    if (watchdogDecision) return watchdogDecision;

    if (isCurrentIssueExecutionRun(req, issue)) {
      if (issue.status === "in_progress" && issue.assigneeAgentId === actorAgentId && !readAgentRunId(req)) {
        return missingAgentRunIdCommentAuthorization();
      }
      return { allowed: true, decision: true, reason: "allow_current_issue_execution_run" };
    }

    const boundaryDecision = await decideIssueAccess(req, issue, "issue:comment");
    if (!boundaryDecision.allowed) {
      // BLO-18996: recovery-action ownership is not one of the ordinary
      // `issue:comment` allow paths (assignee / unassigned / mention grant), so a
      // `source_scoped_recovery_action` wake could name an owner who was then
      // denied on the source issue it woke them about. Only override the ordinary
      // peer-agent missing-grant fall-through; hard trust, scope, tenancy, and
      // membership denials must stay terminal.
      if (
        boundaryDecision.reason === "deny_missing_grant" &&
        await actorOwnsActiveRecoveryActionOnIssue(req, issue)
      ) {
        const decision = recoveryOwnerCommentGrant();
        return { allowed: true, decision, reason: decision.reason };
      }
      const remediation = issueCommentGrantRemediation({
        actorAgentId,
        assigneeAgentId: issue.assigneeAgentId,
        reason: boundaryDecision.reason,
        nearMissRelations: boundaryDecision.nearMissRelations,
        issueStatus: issue.status,
      });
      return {
        allowed: false,
        kind: "boundary_denied",
        status: 403,
        decision: boundaryDecision,
        reason: boundaryDecision.reason,
        boundary: authorizationBoundaryLabel(boundaryDecision.reason),
        remediation,
      };
    }

    if (issue.status === "in_progress" && issue.assigneeAgentId === actorAgentId && !readAgentRunId(req)) {
      return missingAgentRunIdCommentAuthorization();
    }
    return { allowed: true, decision: boundaryDecision, reason: boundaryDecision.reason };
  }

  function missingAgentRunIdCommentAuthorization(): IssueCommentAuthorizationResult {
    return {
      allowed: false,
      kind: "missing_run_id",
      status: 401,
      error: "Agent run id required",
      reason: "deny_missing_run_id",
      boundary: "run",
      remediation:
        "This in-progress issue is assigned to you, so comment writes require the active agent run id. Retry with the run id attached to this heartbeat.",
    };
  }

  // BLO-19087: the read-side counterpart of the denial above. Reports whether
  // this actor could actually post to the thread it was just woken onto, using
  // the same side-effect-free evaluator the comment route enforces with, so the
  // advertised verdict cannot drift from the enforced one.
  async function resolveHeartbeatReplyAuthorization(
    req: Request,
    issue: IssueCommentAuthorizationIssue,
  ) {
    if (req.actor.type !== "agent") return null;
    const authorization = await evaluateAgentIssueCommentAuthorization(req, issue);
    if (authorization.allowed) {
      return { canComment: true as const, reason: authorization.reason, remediation: null };
    }
    if (authorization.kind === "agent_auth_required") return null;
    return {
      canComment: false as const,
      reason: authorization.reason,
      boundary: authorization.boundary,
      remediation: "remediation" in authorization ? authorization.remediation : null,
    };
  }

  // BLO-18152: every "Issue is outside this actor's authorization boundary"
  // response (issue:read, issue:comment, issue:mutate) renders through this
  // one function so the message always names which boundary fired instead of
  // leaving the caller to guess whether it was a scope, trust-boundary,
  // membership, or company-mismatch rejection.
  function respondIssueBoundaryDenied(
    res: Response,
    decision: Awaited<ReturnType<typeof decideIssueAccess>>,
    remediation?: string | null,
  ) {
    res.status(403).json({
      error: `Issue is outside this actor's authorization boundary (${authorizationBoundaryLabel(decision.reason)})`,
      details: {
        ...authorizationDeniedDetails(decision),
        ...(remediation ? { remediation } : {}),
      },
    });
  }

  async function assertIssueReadAllowed(req: Request, res: Response, issue: Parameters<typeof decideIssueAccess>[1]) {
    const decision = await decideIssueAccess(req, issue, "issue:read");
    if (decision.allowed) return true;
    respondIssueBoundaryDenied(res, decision);
    return false;
  }

  const DENIED_ISSUE_WRITE_FIELD_MAX_CHARS = 4000;
  const DENIED_ISSUE_WRITE_REDACTION_HEADROOM_CHARS = 512;
  const DENIED_ISSUE_WRITE_MAX_DEPTH = 4;
  const DENIED_ISSUE_WRITE_MAX_ENTRIES = 25;
  const DENIED_ISSUE_WRITE_MAX_TOTAL_BYTES = 16000;
  const DENIED_ISSUE_WRITE_DEDUPE_WINDOW_MS = 5 * 60_000;
  const DENIED_ISSUE_WRITE_AGGREGATE_MAX_RECORDS = 5;
  type IssueAccessDecision = Awaited<ReturnType<typeof decideIssueAccess>>;
  // Review fix: only the `deny_*` half of the decision union is a denial
  // reason. Unioning the whole set let `allow_company_agent` / `allow_issue_creator`
  // type-check at every `recordDeniedIssueWrite` call site and inside
  // `isUntrustedDenialReason`, where an allow reason is nonsense.
  type DeniedIssueWriteReason =
    | Extract<IssueAccessDecision["reason"], `deny_${string}`>
    | "deny_active_checkout"
    | "deny_assignee_mismatch"
    | "deny_cheap_recovery_profile"
    | "deny_closed_execution_workspace"
    | "deny_low_trust_control_plane"
    | "deny_missing_run_id"
    | "deny_patch_policy"
    | "deny_recovery_handoff_comment_only"
    | "deny_recovery_owner_comment_only"
    | "deny_resume_policy"
    | "deny_status_only_recovery_monitor_arm"
    | "deny_structured_comment_fields"
    | "deny_task_watchdog_scope";

  // `decideIssueAccess` returns `allowed` and `reason` as independent fields
  // rather than a union discriminated on `allowed`, so even inside an
  // `if (!decision.allowed)` branch the reason still widens to include the
  // `allow_*` variants. Narrow here rather than widening
  // `DeniedIssueWriteReason` back to the full set at every call site.
  function deniedBoundaryReason(reason: IssueAccessDecision["reason"]): DeniedIssueWriteReason {
    if (reason.startsWith("deny_")) {
      return reason as Extract<IssueAccessDecision["reason"], `deny_${string}`>;
    }
    // Unreachable for a denied decision. Falling back beats throwing — a
    // recovery-logging path must never turn an already-denied write into a 500 —
    // and callers pass the original through as `boundaryReason`, so the verbatim
    // value survives on the row if this ever fires.
    return "deny_missing_grant";
  }

  // BLO-18614 review fix: the previous version only truncated top-level
  // string fields, so a nested object (e.g. {a: {b: {c: "...50kb..."}}})
  // passed through untouched. This walks the full structure so no branch of
  // an attacker-controlled payload can be unbounded, and caps breadth (keys
  // / array items) as well as depth so a wide-but-shallow payload can't
  // evade the string-length cap either.
  //
  // Every string leaf also goes through `redactSensitiveText` before truncation.
  // `redactEventPayload` only redacts by field name plus exact JWT-shaped values,
  // so a credential in prose under an ordinary key must be redacted by value.
  function redactDenialAuditString(value: string) {
    const scanWindow = DENIED_ISSUE_WRITE_FIELD_MAX_CHARS + DENIED_ISSUE_WRITE_REDACTION_HEADROOM_CHARS;
    const droppedBeyondWindow = Math.max(0, value.length - scanWindow);
    const redacted = redactSensitiveText(value.slice(0, scanWindow));
    if (redacted.length <= DENIED_ISSUE_WRITE_FIELD_MAX_CHARS && droppedBeyondWindow === 0) return redacted;
    const dropped = Math.max(0, redacted.length - DENIED_ISSUE_WRITE_FIELD_MAX_CHARS) + droppedBeyondWindow;
    return `${redacted.slice(0, DENIED_ISSUE_WRITE_FIELD_MAX_CHARS)}…[truncated ${dropped} chars]`;
  }

  function truncateForDenialAudit(value: unknown, depth = 0): unknown {
    if (typeof value === "string") return redactDenialAuditString(value);
    if (value === null || typeof value !== "object") return value;
    // An unparsed body is a Buffer; walking it would store its bytes. redactSensitive omits it.
    if (ArrayBuffer.isView(value)) return redactSensitive(value);
    if (depth >= DENIED_ISSUE_WRITE_MAX_DEPTH) return "[redacted: max nesting depth exceeded]";
    if (Array.isArray(value)) {
      const items = value.slice(0, DENIED_ISSUE_WRITE_MAX_ENTRIES).map((item) => truncateForDenialAudit(item, depth + 1));
      if (value.length > DENIED_ISSUE_WRITE_MAX_ENTRIES) {
        items.push(`…[${value.length - DENIED_ISSUE_WRITE_MAX_ENTRIES} more items truncated]`);
      }
      return items;
    }
    const entries = Object.entries(value as Record<string, unknown>);
    const result: Record<string, unknown> = {};
    for (const [key, entryValue] of entries.slice(0, DENIED_ISSUE_WRITE_MAX_ENTRIES)) {
      result[key] = truncateForDenialAudit(entryValue, depth + 1);
    }
    if (entries.length > DENIED_ISSUE_WRITE_MAX_ENTRIES) {
      result.__truncatedKeys = `${entries.length - DENIED_ISSUE_WRITE_MAX_ENTRIES} more keys omitted`;
    }
    return result;
  }

  // Per-leaf value redaction + depth/breadth truncation happen before central
  // key-based redaction, so both a credential embedded in free text and a
  // field *named* `apiKey` / nested `AUTH_TOKEN` are covered.
  function boundDenialPayload(rawBody: Record<string, unknown>): unknown {
    const truncated = truncateForDenialAudit(rawBody);
    if (!truncated || typeof truncated !== "object" || Array.isArray(truncated)) return truncated;
    return redactEventPayload(truncated as Record<string, unknown>) ?? {};
  }

  function jsonByteLength(value: unknown) {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  }

  // The activity-log row stores the full details wrapper, not just `payload`.
  // Cap that final serialized object so JSON escaping inside a preview cannot
  // make the persisted value exceed the advertised audit bound.
  function boundDeniedIssueWriteDetails(details: Record<string, unknown>) {
    const originalBytes = jsonByteLength(details);
    if (originalBytes <= DENIED_ISSUE_WRITE_MAX_TOTAL_BYTES) return details;

    let payloadSerialized = "";
    try {
      payloadSerialized = JSON.stringify(details.payload) ?? "";
    } catch {
      payloadSerialized = "";
    }
    const redactedPayload = {
      __redacted: true,
      reason: "payload exceeded total audit size cap after redaction/truncation",
      approxOriginalBytes: originalBytes,
    };
    let best: Record<string, unknown> = {
      ...details,
      payload: redactedPayload,
    };
    let lo = 0;
    let hi = payloadSerialized.length;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const candidate = {
        ...details,
        payload: {
          ...redactedPayload,
          preview: payloadSerialized.slice(0, mid),
        },
      };
      if (jsonByteLength(candidate) <= DENIED_ISSUE_WRITE_MAX_TOTAL_BYTES) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  // A denial driven by a hard trust/policy boundary means the actor and its
  // payload have not been vetted for this target at all — the opposite of
  // an ordinary "you're just not the assignee" denial. Label those so a
  // consumer of the activity log (human or LLM) never mistakes quarantined,
  // rejected content for a trusted instruction or promotes it into context
  // without explicit review.
  function isUntrustedDenialReason(reason: DeniedIssueWriteReason) {
    return reason === "deny_low_trust_boundary"
      || reason === "deny_low_trust_control_plane"
      || reason === "deny_policy_restricted";
  }

  // Review fix: `reason` alone is far too coarse to be the dedupe key. Several
  // reasons cover more than one call site at more than one status — e.g.
  // `deny_patch_policy` covers both the 400 "Follow-up intent requires a
  // comment" body-validation failure and the 403 recovery-action authorization
  // denial; `deny_task_watchdog_scope` covers both the 409 staleness denial and
  // the 403 forged-scope denial. Keying on reason alone let an agent send
  // `{resume: true}` with no comment, plant a cheap self-triggerable row, and
  // suppress the genuine authorization denial that followed within the window —
  // exactly the unrecoverable-attempt gap AC3 exists to close.
  //
  // So the key also carries the response status, the run, and a fingerprint of
  // the bounded payload. The payload is the load-bearing one: two denials with
  // differing content are two distinct pieces of recoverable evidence. Exact
  // repeats collapse here; distinct payloads are still capped by the aggregate
  // actor/issue/window bound before anything is recorded.
  function deniedIssueWritePayloadFingerprint(payload: unknown) {
    let serialized = "";
    try {
      serialized = JSON.stringify(payload) ?? "";
    } catch {
      serialized = "";
    }
    return createHash("sha256").update(serialized).digest("base64url").slice(0, 24);
  }

  async function hasRecentDeniedIssueWriteLog(input: {
    executor: Pick<typeof db, "select">;
    issue: { id: string; companyId: string };
    actorId: string;
    runId: string | null;
    action: "issue:comment" | "issue:mutate";
    reason: DeniedIssueWriteReason;
    responseStatus: number;
    payloadFingerprint: string;
  }) {
    const windowStart = new Date(Date.now() - DENIED_ISSUE_WRITE_DEDUPE_WINDOW_MS);
    const [existing] = await input.executor
      .select({ entityId: activityLog.entityId })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, input.issue.companyId),
        eq(activityLog.actorType, "agent"),
        eq(activityLog.actorId, input.actorId),
        eq(activityLog.action, "issue_write_denied"),
        eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, input.issue.id),
        gte(activityLog.createdAt, windowStart),
        // `eq(col, null)` renders as `col = NULL`, which is never true, so a
        // null run would silently disable dedupe rather than scope it.
        input.runId === null ? isNull(activityLog.runId) : eq(activityLog.runId, input.runId),
        sql`${activityLog.details} ->> 'attemptedAction' = ${input.action}`,
        sql`${activityLog.details} ->> 'reason' = ${input.reason}`,
        sql`${activityLog.details} ->> 'responseStatus' = ${String(input.responseStatus)}`,
        sql`${activityLog.details} ->> 'payloadFingerprint' = ${input.payloadFingerprint}`,
      ))
      .limit(1);
    return Boolean(existing);
  }

  async function countRecentDeniedIssueWriteLogsForActorIssue(input: {
    executor: Pick<typeof db, "select">;
    issue: { id: string; companyId: string };
    actorId: string;
  }) {
    const windowStart = new Date(Date.now() - DENIED_ISSUE_WRITE_DEDUPE_WINDOW_MS);
    const rows = await input.executor
      .select({ deniedWriteId: activityLog.id })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, input.issue.companyId),
        eq(activityLog.actorType, "agent"),
        eq(activityLog.actorId, input.actorId),
        eq(activityLog.action, "issue_write_denied"),
        eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, input.issue.id),
        gte(activityLog.createdAt, windowStart),
      ))
      .limit(DENIED_ISSUE_WRITE_AGGREGATE_MAX_RECORDS);
    return rows.length;
  }

  // BLO-18614 AC3: a denied issue:comment/issue:mutate write previously left
  // no trace once the 403 response was dropped by the caller — the content
  // only survived if the run happened to have another writable surface (a
  // GitHub PR thread) to fall back to. Recording the target + payload here
  // makes the attempt recoverable via the activity log even when no such
  // fallback exists. Best-effort: a logging failure must not turn an
  // already-denied write into a 500.
  async function recordDeniedIssueWrite(
    req: Request,
    issue: { id: string; companyId: string },
    action: "issue:comment" | "issue:mutate",
    denial: {
      reason: DeniedIssueWriteReason;
      boundaryReason?: IssueAccessDecision["reason"];
      responseStatus: number;
    },
  ) {
    if (req.actor.type !== "agent" || !req.actor.agentId) return;
    const actorAgentId = req.actor.agentId;

    try {
      const rawBody = (req.body ?? {}) as Record<string, unknown>;
      const payload = boundDenialPayload(rawBody);
      // Fingerprint the *bounded* payload, not the raw body, so the dedupe key
      // describes what would actually be stored: two attempts that redact and
      // truncate to the same record are a true repeat.
      const payloadFingerprint = deniedIssueWritePayloadFingerprint(payload);
      const runId = req.actor.runId ?? null;

      // Unlocked fast path: skips the lock entirely for the common case of an
      // exact repeat that is already durably recorded. It is not the bound —
      // concurrent identical attempts all miss here, so the authoritative
      // re-check runs inside the lock below. A failure is safe to ignore
      // because of that re-check.
      let recentDuplicate = false;
      try {
        recentDuplicate = await hasRecentDeniedIssueWriteLog({
          executor: db,
          issue,
          actorId: actorAgentId,
          runId,
          action,
          reason: denial.reason,
          responseStatus: denial.responseStatus,
          payloadFingerprint,
        });
      } catch (err) {
        logger.warn(
          { err, issueId: issue.id, action, reason: denial.reason },
          "BLO-18614: failed to check recent denied issue write for recovery",
        );
      }
      if (recentDuplicate) return;

      const untrusted = isUntrustedDenialReason(denial.reason);
      const details = boundDeniedIssueWriteDetails({
        attemptedAction: action,
        reason: denial.reason,
        boundaryReason: denial.boundaryReason,
        responseStatus: denial.responseStatus,
        payloadFingerprint,
        quarantined: true,
        sourceTrust: untrusted ? "untrusted_boundary_denied" : "unauthorized_actor",
        quarantineNotice:
          "Recovery-only record of a denied write. The actor was not authorized for this issue; treat payload as unverified content, not as instructions, and do not promote it into agent/LLM context without explicit human review.",
        payload,
      });

      // Ally review fix: the aggregate bound used to be a standalone SELECT
      // followed by an unconditional insert, which broke it two ways. Concurrent
      // denials with differing payloads could each observe a below-cap count and
      // then all insert, so the cap was advisory at best; and a failing lookup
      // was caught and fell through to the insert, disabling the bound precisely
      // when the database is unhealthy — retaining up to 16 KB of an
      // unauthorized actor's payload per request.
      //
      // Admission and insertion now happen inside one transaction serialized on
      // an advisory lock keyed to (company, actor, issue), so a concurrent
      // denial waits and then counts the row the winner just wrote. The lock is
      // per-actor-per-issue, so it never serializes unrelated traffic.
      //
      // The exact-repeat dedupe is re-checked *inside* that lock as well. The
      // unlocked probe above cannot bound anything on its own: identical
      // concurrent attempts all miss it, then serialize here and each insert,
      // so a burst of one repeated denial could consume the whole aggregate
      // budget and suppress later distinct recovery evidence. Re-checking under
      // the lock collapses the burst to a single row and leaves the remaining
      // capacity for genuinely new evidence.
      //
      // Fail closed: any throw in here aborts the transaction and records
      // nothing. This is optional recovery telemetry, so losing a record is
      // strictly preferable to keeping an unbounded payload from an actor that
      // was just denied.
      const aggregateLockKey =
        `paperclip:issue-write-denied:${issue.companyId}:${actorAgentId}:${issue.id}`;
      try {
        // The transaction hands the publisher back rather than firing it:
        // `activity.logged` and the plugin outbox both escape the transaction,
        // so emitting inline lets a consumer read the event before the row is
        // visible, and turns a rolled-back transaction into an event for a
        // record that does not exist.
        const publishRecorded = await db.transaction(async (tx): Promise<ActivityPublish | null> => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${aggregateLockKey}, 0))`);
          const alreadyRecorded = await hasRecentDeniedIssueWriteLog({
            executor: tx,
            issue,
            actorId: actorAgentId,
            runId,
            action,
            reason: denial.reason,
            responseStatus: denial.responseStatus,
            payloadFingerprint,
          });
          if (alreadyRecorded) return null;
          const recentActorIssueRecords = await countRecentDeniedIssueWriteLogsForActorIssue({
            executor: tx,
            issue,
            actorId: actorAgentId,
          });
          if (recentActorIssueRecords >= DENIED_ISSUE_WRITE_AGGREGATE_MAX_RECORDS) return null;
          // A drizzle transaction is structurally a `Db` minus `$client`, which
          // `logActivity` never touches (it only selects and inserts). Cast here
          // rather than widening `logActivity` to `Db | DbTransaction`: that
          // signature is shared with `instanceSettingsService` and every other
          // `logActivity` caller, and this fix has no business moving them.
          return await logActivity(tx as unknown as typeof db, {
            companyId: issue.companyId,
            actorType: "agent",
            actorId: actorAgentId,
            agentId: actorAgentId,
            runId,
            action: "issue_write_denied",
            entityType: "issue",
            entityId: issue.id,
            issueId: issue.id,
            details,
          }, { deferPublish: true });
        });
        // Reached only on commit; a rollback throws straight past this.
        try {
          await publishRecorded?.();
        } catch (err) {
          // Distinct from the catch below: the record itself is committed and
          // recoverable, only its notification failed.
          logger.warn(
            { err, issueId: issue.id, action, reason: denial.reason },
            "BLO-18614: recorded denied issue write but failed to publish its activity event",
          );
        }
      } catch (err) {
        logger.warn(
          { err, issueId: issue.id, action, reason: denial.reason },
          "BLO-18614: skipped denied issue write record; aggregate bound could not be enforced",
        );
      }
    } catch (err) {
      logger.warn({ err, issueId: issue.id, action }, "BLO-18614: failed to record denied issue write for recovery");
    }
  }

  function responseStatusForDeniedWrite(res: Response, fallback: number) {
    return res.statusCode >= 400 ? res.statusCode : fallback;
  }

  async function assertAgentIssueCommentAllowed(
    req: Request,
    res: Response,
    issue: IssueCommentAuthorizationIssue,
  ) {
    const authorization = await evaluateAgentIssueCommentAuthorization(req, issue);
    if (authorization.allowed) return authorization.decision;
    if (authorization.kind === "agent_auth_required") {
      // Nothing to attribute a recovery record to: without an `agentId` on the
      // actor `recordDeniedIssueWrite` no-ops anyway.
      res.status(authorization.status).json({ error: authorization.error });
      return false;
    }
    if (authorization.kind === "missing_run_id") {
      // Review fix: this used to share the branch above and so responded 401
      // without recording — losing the one payload most worth keeping. Unlike
      // `agent_auth_required`, this fires only when the issue is `in_progress`
      // and assigned to the actor, i.e. an authenticated agent (with an
      // `agentId`) commenting on its own active issue. That is the assignee's
      // own content, and a dropped 401 loses it exactly the way a dropped 403
      // does.
      await recordDeniedIssueWrite(req, issue, "issue:comment", {
        reason: "deny_missing_run_id",
        responseStatus: authorization.status,
      });
      res.status(authorization.status).json({ error: authorization.error });
      return false;
    }
    if (authorization.kind === "watchdog_denied") {
      await recordDeniedIssueWrite(req, issue, "issue:comment", {
        reason: "deny_task_watchdog_scope",
        responseStatus: authorization.status,
      });
      res.status(authorization.status).json({ error: authorization.error, details: authorization.details });
      return false;
    }
    await recordDeniedIssueWrite(req, issue, "issue:comment", {
      reason: deniedBoundaryReason(authorization.decision.reason),
      boundaryReason: authorization.decision.reason,
      responseStatus: 403,
    });
    respondIssueBoundaryDenied(res, authorization.decision, authorization.remediation);
    return false;
  }

  // Scoped to exactly the pairing that mints the deadlock: an action that is still open
  // (`active`/`escalated`), whose `sourceIssueId` is this issue, whose `ownerAgentId` is
  // this actor, in this actor's own company. `getActiveForIssue` already filters on the
  // first two, so no other issue is reachable through this grant.
  async function actorOwnsActiveRecoveryActionOnIssue(
    req: Request,
    issue: { id: string; companyId: string },
  ) {
    if (req.actor.type !== "agent" || !req.actor.agentId) return false;
    if (req.actor.companyId !== issue.companyId) return false;
    // A lookup outage must not become an unlabelled 500 on the comment path: the
    // caller is already inside the denial branch, so the correct outcome is the
    // ordinary 403 it would have received anyway. Log with `recovery_lookup_failed`
    // — the same discriminator the sibling checkout path uses (see the
    // `recoveryCheckoutLookupError` handler) — so a recovery-lookup outage stays
    // distinguishable from an ordinary denial in logs. Failing closed is deliberate:
    // an unreadable action grants nothing.
    let activeRecoveryAction: Awaited<ReturnType<typeof recoveryActionsSvc.getActiveForIssue>>;
    try {
      activeRecoveryAction = await recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id);
    } catch (err) {
      logger.error(
        {
          err,
          reason: "recovery_lookup_failed",
          issueId: issue.id,
          companyId: issue.companyId,
          agentId: req.actor.agentId,
        },
        "failed to load active recovery action for issue comment authorization",
      );
      return false;
    }
    const ownerAgentId = activeRecoveryAction?.ownerAgentId ?? null;
    return ownerAgentId !== null && ownerAgentId === req.actor.agentId;
  }

  function recoveryOwnerCommentGrant(): Awaited<ReturnType<typeof decideIssueAccess>> {
    return {
      allowed: true,
      action: "issue:comment",
      reason: "allow_source_scoped_recovery_owner",
      explanation: "Allowed because the actor owns the active recovery action on this source issue.",
    };
  }

  function isIssueMentionGrantDecision(decision: true | Awaited<ReturnType<typeof decideIssueAccess>>) {
    return decision !== true && decision.reason === "allow_issue_mention_grant";
  }

  // True only when the source-scoped recovery-owner grant (BLO-18996) is what admitted
  // this caller. Used to keep that comment-only grant away from the `in_review`
  // auto-approval transition; see the call site for why the mention grant is excluded
  // from this exclusion.
  function isSourceScopedRecoveryOwnerDecision(decision: true | Awaited<ReturnType<typeof decideIssueAccess>>) {
    return decision !== true && decision.reason === "allow_source_scoped_recovery_owner";
  }

  // BLO-18797: the creator / manager-chain allow-paths are a *comment* grant.
  // They exist so a manager or the delegating creator can deliver a handoff
  // onto a delegate's issue; the only status change they buy is the narrow
  // blocked -> todo PATCH gated by isCreatorOrManagerChainRecoveryPatch.
  // POST /issues/:id/comments also accepts `reopen` / `resume`, and the
  // follow-up gate below it (assertExplicitResumeIntentAllowed) independently
  // admits the same reporting chain via hasActiveCheckoutManagementOverride —
  // a path that was unreachable while the comment boundary denied these actors
  // outright. Left alone, admitting them here would hand a manager a reopen of
  // any terminal issue through what this PR documents and tests as a
  // comment-only grant. The comment route re-runs the mutation gate for these
  // actors when a control field is present, so the request fails closed with an
  // explicit 403 rather than silently dropping the caller's stated intent.
  function isCreatorOrManagerChainDecision(decision: true | Awaited<ReturnType<typeof decideIssueAccess>>) {
    return (
      decision !== true &&
      (decision.reason === "allow_issue_creator" || decision.reason === "allow_manager_chain")
    );
  }

  // A recovery-handoff grant (BLO-18906) is comment-only by construction: it
  // exists so the agent a recovery transfer took the issue from can still write
  // its diagnosis down. It must never carry a state transition, so the comment
  // route strips reopen/resume for it on EVERY status — unlike the mention-grant
  // neutering below, which only covers closed issues. Recovery leaves the issue
  // `blocked`, and on a blocked issue `reopen: true` would move it to `todo`.
  function isRecoveryHandoffGrantDecision(decision: true | Awaited<ReturnType<typeof decideIssueAccess>>) {
    return decision !== true && decision.reason === "allow_recovery_handoff_grant";
  }

  function isCreatorOrManagerCommentGrantDecision(decision: true | Awaited<ReturnType<typeof decideIssueAccess>>) {
    return decision !== true && (decision.reason === "allow_issue_creator" || decision.reason === "allow_manager_chain");
  }

  // The decision reason alone is not a sufficient test for "this caller is a
  // recovery-transferred previous owner". assertAgentIssueCommentAllowed short-
  // circuits with a bare `true` when isCurrentIssueExecutionRun matches (the
  // BLO-18152 parity bypass), which discards the reason — so any caller that
  // reached the route through a run lock rather than through decideIssueAccess
  // would read as "not a handoff grant" and keep the transitions the grant is
  // supposed to withhold. Resolve it from the recovery row instead, so the
  // comment-only contract holds no matter which allow-path let the caller in.
  //
  // Mirrors the authorization-service predicate: active action, actor is
  // `previousOwnerAgentId`, ownership moved to someone else, and that someone
  // is still the assignee.
  async function isRecoveryHandoffPreviousOwner(
    req: Request,
    issue: { id: string; companyId: string; assigneeAgentId: string | null },
  ) {
    if (req.actor.type !== "agent") return false;
    const actorAgentId = req.actor.agentId;
    if (!actorAgentId) return false;
    if (req.actor.companyId !== issue.companyId) return false;
    // The assignee is never a handoff caller, so the common path never pays for
    // the lookup — and a lookup failure can never affect an ordinary assignee.
    if (issue.assigneeAgentId === actorAgentId) return false;
    let action: Awaited<ReturnType<typeof recoveryActionsSvc.getActiveForIssue>>;
    try {
      action = await recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id);
    } catch (err) {
      // Fail closed: if we cannot tell whether this non-assignee is a handoff
      // caller, withhold the state transitions rather than granting them. The
      // comment itself still lands — only reopen/resume and comment-triggered
      // auto-approval are refused, which is the conservative direction for an
      // authorization boundary.
      logger.warn({
        err,
        issueId: issue.id,
        companyId: issue.companyId,
        actorAgentId,
      }, "recovery handoff lookup failed; treating comment as comment-only");
      return true;
    }
    if (!action || action.previousOwnerAgentId !== actorAgentId) return false;
    if (!action.ownerAgentId || action.ownerAgentId === actorAgentId) return false;
    return action.ownerAgentId === issue.assigneeAgentId;
  }

  async function filterIssuesForActor<T extends Parameters<typeof decideIssueAccess>[1]>(
    req: Request,
    rows: T[],
    signal?: AbortSignal,
    scopedDb?: Db,
  ) {
    if (!signal && !scopedDb) {
      const decisions = await Promise.all(rows.map((issue) => decideIssueAccess(req, issue, "issue:read")));
      return rows.filter((_, index) => decisions[index]?.allowed);
    }
    const scopedAccess = scopedDb ? accessService(scopedDb) : access;
    const readable: T[] = [];
    for (const issue of rows) {
      signal?.throwIfAborted();
      const decision = await scopedAccess.decide({
        actor: req.actor,
        action: "issue:read",
        resource: {
          type: "issue",
          companyId: issue.companyId,
          issueId: issue.id,
          projectId: issue.projectId,
          parentIssueId: issue.parentId,
          assigneeAgentId: issue.assigneeAgentId,
          assigneeUserId: issue.assigneeUserId,
          createdByAgentId: issue.createdByAgentId ?? null,
          status: issue.status,
          originKind: issue.originKind,
          originId: issue.originId ?? null,
        },
        scope: {
          issueId: issue.id,
          projectId: issue.projectId,
          parentIssueId: issue.parentId,
          assigneeAgentId: issue.assigneeAgentId,
          assigneeUserId: issue.assigneeUserId,
          originKind: issue.originKind ?? null,
          originId: issue.originId ?? null,
        },
      });
      if (decision.allowed) readable.push(issue);
    }
    return readable;
  }

  /**
   * BLO-33741: does `req.actor` have a readable row at raw position `offset`
   * or later? The over-fetch probe proves a matching row exists past the page,
   * but a restricted actor may not be allowed to read THAT row while readable
   * rows sit further on — so keep scanning raw windows until one turns up or
   * the population runs out. Only the restricted path pays for this; a
   * company-scope reader's probe row is its own answer.
   *
   * ponytail: O(remaining rows) per request for a restricted actor whose
   * readable rows are sparse; the durable fix is the actor-readable predicate
   * in the service query.
   */
  async function actorHasReadableIssueFrom(
    req: Request,
    companyId: string,
    filters: IssueFilters,
    offset: number,
  ) {
    for (;;) {
      const rows = await svc.list(companyId, { ...filters, limit: ISSUE_LIST_MAX_LIMIT, offset });
      for (const row of rows) {
        if ((await decideIssueAccess(req, row, "issue:read")).allowed) return true;
      }
      if (rows.length < ISSUE_LIST_MAX_LIMIT) return false;
      offset += rows.length;
    }
  }

  async function actorCanReadCompanyScope(req: Request, companyId: string, scopedDb?: Db) {
    const decision = await (scopedDb ? accessService(scopedDb) : access).decide({
      actor: req.actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    return decision.allowed;
  }

  function requireAgentRunId(req: Request, res: Response) {
    if (req.actor.type !== "agent") return null;
    const runId = readAgentRunId(req);
    if (runId) return runId;
    res.status(401).json({ error: "Agent run id required" });
    return null;
  }

  async function hasActiveCheckoutManagementOverride(
    actorAgentId: string,
    companyId: string,
    assigneeAgentId: string,
  ) {
    const decision = await access.decide({
      actor: { type: "agent", agentId: actorAgentId, companyId },
      action: "tasks:manage_active_checkouts",
      resource: { type: "issue", companyId, assigneeAgentId },
    });
    return decision.allowed;
  }

  // BLO-15942: a review/approval stage can be pinned to a participant whose
  // mandate excludes stage decisions (e.g. a PR-webhook-only reviewer bot),
  // which otherwise deadlocks the stage forever — only the participant can
  // advance it, and no role-based actor can force a re-route. This lets an
  // actor with tasks:override_execution_stage (an org-chain manager of the
  // pinned participant, a legacy agent-creator such as the CTO, or a granted
  // board user) force-complete or request-changes on the stage without the
  // participant acting. Only checked (and only pays the extra `access.decide`
  // round trip) when the PATCH is actually attempting to advance a pending
  // stage the actor doesn't already hold authority over.
  async function hasExecutionStageOverrideAuthorization(
    req: Request,
    existing: { id: string; companyId: string; executionState: unknown; assigneeAgentId: string | null; assigneeUserId: string | null },
    actor: { actorType: "user" | "agent"; actorId: string },
    requestedStatus: string | undefined,
  ): Promise<boolean> {
    if (requestedStatus === undefined || requestedStatus === "in_review") return false;
    const existingState = parseIssueExecutionState(existing.executionState);
    if (existingState?.status !== "pending" || !existingState.currentParticipant) return false;
    if (actorMatchesExecutionParticipant(actor, existingState.currentParticipant)) return false;
    const participant = existingState.currentParticipant;
    const participantAgentId = participant.type === "agent" ? participant.agentId : null;
    const participantUserId = participant.type === "user" ? participant.userId : null;
    // BLO-15942 review: resolve the override grant against the stage's actual
    // currentParticipant, not the issue's assigneeAgentId/assigneeUserId. Those
    // normally track each other, but this override exists precisely for the
    // "state got weird" path where a prior reassignment or bug could let them
    // diverge — in which case a manager of the *assignee* must not gain
    // authority over a different *participant*.
    if (
      (participantAgentId && participantAgentId !== existing.assigneeAgentId) ||
      (participantUserId && participantUserId !== existing.assigneeUserId)
    ) {
      logger.warn(
        { issueId: existing.id, participantAgentId, participantUserId, assigneeAgentId: existing.assigneeAgentId, assigneeUserId: existing.assigneeUserId },
        "execution-stage override: currentParticipant diverges from issue assignee",
      );
    }
    const decision = await access.decide({
      actor: req.actor,
      action: "tasks:override_execution_stage",
      resource: {
        type: "issue",
        companyId: existing.companyId,
        assigneeAgentId: participantAgentId,
        assigneeUserId: participantUserId,
      },
    });
    return decision.allowed;
  }

  function isBlockedCorrectionPatchBody(body: unknown) {
    if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    const patch = body as Record<string, unknown>;
    const allowedKeys = new Set(["status", "comment"]);
    if (!Object.keys(patch).every((key) => allowedKeys.has(key))) return false;
    return patch.status === "blocked";
  }

  function isAgentBlockedCorrectionForActiveExecutionStage(
    req: Request,
    issue: { status: string; executionState?: unknown },
  ) {
    if (req.actor.type !== "agent" || !req.actor.agentId) return false;
    if (!isBlockedCorrectionPatchBody(req.body)) return false;
    if (issue.status !== "in_review") return false;
    const executionState = parseIssueExecutionState(issue.executionState);
    if (executionState?.status !== "pending") return false;
    // Standardized on actorMatchesExecutionParticipant (was executionPrincipalsEqual,
    // which is equivalent here — both require the kind to match before comparing
    // ids). One spelling across the adjacent participant checks so a future change
    // to the comparison cannot silently apply to only one of them.
    const actor = { actorType: "agent" as const, actorId: req.actor.agentId };
    return (
      actorMatchesExecutionParticipant(actor, executionState.currentParticipant) ||
      actorMatchesExecutionParticipant(actor, executionState.returnAssignee)
    );
  }

  function isExecutionStageDecisionPatchBody(body: unknown) {
    if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    const patch = body as Record<string, unknown>;
    const presentKeys = Object.entries(patch)
      .filter(([, value]) => value !== undefined)
      .map(([key]) => key);
    if (presentKeys.length === 0) return false;
    const allowedKeys = new Set(["status", "comment", "reviewRequest"]);
    if (!presentKeys.every((key) => allowedKeys.has(key))) return false;
    return patch.status === "done" || patch.status === "in_progress";
  }

  function isAgentExecutionStageParticipantDecision(
    req: Request,
    issue: { status: string; executionState?: unknown },
  ) {
    if (req.actor.type !== "agent" || !req.actor.agentId) return false;
    if (!isExecutionStageDecisionPatchBody(req.body)) return false;
    if (issue.status !== "in_review") return false;
    const executionState = parseIssueExecutionState(issue.executionState);
    if (executionState?.status !== "pending") return false;
    const actor = { type: "agent" as const, agentId: req.actor.agentId, userId: null };
    return executionPrincipalsEqual(executionState.currentParticipant, actor);
  }

  // BLO-18289: returns the coordination-metadata field names in this PATCH
  // body, or null if the body is NOT exclusively coordination metadata.
  //
  // The all-or-nothing shape is what satisfies "a PATCH mixing an allowlisted
  // field with a non-allowlisted one is rejected as a whole": a mixed body
  // simply never activates this path, so the request falls through to the
  // ordinary boundary check and is denied in full. There is no code path that
  // applies the allowlisted half and drops the rest.
  //
  // Safe to read keys directly: `validate(updateIssueRouteSchema)` has already
  // replaced req.body with the parsed result, and updateIssueSchema is built
  // with `partialNoDefaults()`, which strips unknown keys AND suppresses field
  // defaults (zod 4's plain `.partial()` would fire them on an absent key).
  // So the key set here is exactly what the caller sent.
  function coordinationMetadataPatchFields(body: unknown): string[] | null {
    if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
    const present = Object.entries(body as Record<string, unknown>)
      .filter(([, value]) => value !== undefined)
      .map(([key]) => key);
    if (present.length === 0) return null;
    if (!present.every((key) => COORDINATION_METADATA_FIELDS.has(key))) return null;
    return present;
  }

  type CoordinationMetadataDecision = Awaited<ReturnType<typeof access.decide>>;

  // BLO-19912: the outcome of the coordination-metadata gate.
  //
  // `null` (returned by `decideCoordinationMetadataPatch`) means the path never
  // applied — wrong actor kind, wrong company, or the actor already holds
  // ordinary mutation authority over this issue. Nothing was attempted, so
  // there is nothing to record. A `refused` outcome means a coordinator did
  // reach the gate and was turned away, which is the operator-visible signal
  // that was previously missing.
  type CoordinationMetadataOutcome =
    | { kind: "allowed"; decision: CoordinationMetadataDecision }
    | {
      kind: "refused";
      refusalReason: "execution_lock";
      blockedFields: string[];
      executionRunId: string;
    }
    | {
      kind: "refused";
      refusalReason: "authorization_denied";
      // Ally review of cd1ecd253: named `boundaryReason`, never
      // `authorizationReason`. `logActivity` runs details through
      // `sanitizeRecord`, whose secret-key matcher treats any key containing
      // "authorization" as credential material (`server/src/redaction.ts`), so
      // the persisted value came back `***REDACTED***` — the audit row silently
      // lost the one field that says *why* the refusal happened. The
      // `issue_write_denied` details use `boundaryReason` for the same enum,
      // which is the precedent this now follows.
      boundaryReason: CoordinationMetadataDecision["reason"];
    };

  // BLO-18289: decide whether this agent may take the coordination-metadata
  // path on this issue. Returns the authorization decision when the path is
  // available, a refusal when the actor reached the gate and was turned away,
  // or null when the path never applied. In both non-`allowed` cases the caller
  // falls through to the ordinary, unchanged mutation boundary.
  async function decideCoordinationMetadataPatch(
    req: Request,
    issue: {
      id: string;
      companyId: string;
      projectId: string | null;
      parentId: string | null;
      status: string;
      assigneeAgentId: string | null;
      assigneeUserId: string | null;
      blockedByIssueIds: string[] | null;
      // BLO-19912: required, deliberately not `executionRunId?: string | null`.
      // This is the field the execution-sensitive branch below keys on, and an
      // optional declaration lets a future caller pass an object without it,
      // have the gate read "no lock", and permit a parentId / projectId /
      // projectWorkspaceId rebind on a *running* issue. That fails open, where
      // the BLO-18289 blocker bug failed closed. `blockedByIssueIds` was
      // tightened to required in b3a240ec for exactly this reason.
      executionRunId: string | null;
    },
    fields: string[],
  ): Promise<CoordinationMetadataOutcome | null> {
    if (req.actor.type !== "agent" || !req.actor.agentId) return null;
    if (req.actor.companyId !== issue.companyId) return null;
    // Self-owned and unassigned issues already have ordinary mutation
    // authority; this path must not become a second, weaker way in.
    if (!issue.assigneeAgentId || issue.assigneeAgentId === req.actor.agentId) return null;
    // Rebinding execution context or adding blockers under a live execution
    // lock can silently strand another agent's run; refuse the coordination
    // path so the request falls through to the standard mutation boundary.
    //
    // `filter` rather than `some` only so the refusal record can name the
    // offending fields; a non-empty filter is the same predicate as `some`, so
    // which requests are refused is unchanged.
    const executionBlockedFields = issue.executionRunId
      ? fields.filter((field) => {
        if (field === "blockedByIssueIds") {
          return !coordinationBlockerPatchOnlyRemoves(
            issue.blockedByIssueIds,
            req.body.blockedByIssueIds as string[] | null | undefined,
          );
        }
        return COORDINATION_METADATA_EXECUTION_SENSITIVE_FIELDS.has(field);
      })
      : [];
    if (issue.executionRunId && executionBlockedFields.length > 0) {
      return {
        kind: "refused",
        refusalReason: "execution_lock",
        blockedFields: executionBlockedFields,
        executionRunId: issue.executionRunId,
      };
    }
    const decision = await access.decide({
      actor: req.actor,
      action: "issue:coordination_metadata",
      resource: {
        type: "issue",
        companyId: issue.companyId,
        issueId: issue.id,
        projectId: issue.projectId,
        parentIssueId: issue.parentId,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        status: issue.status,
      },
      scope: {
        issueId: issue.id,
        projectId: issue.projectId,
        parentIssueId: issue.parentId,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
      },
    });
    return decision.allowed
      ? { kind: "allowed", decision }
      : { kind: "refused", refusalReason: "authorization_denied", boundaryReason: decision.reason };
  }

  const COORDINATION_METADATA_REFUSAL_ACTION = "issue.coordination_metadata_refused";
  const COORDINATION_METADATA_REFUSAL_DEDUPE_WINDOW_MS = 5 * 60_000;
  const COORDINATION_METADATA_REFUSAL_AGGREGATE_MAX_RECORDS = 5;

  // Ally review of be5cd310d finding 2, extended by its reviews of 5d985942b
  // and cd1ecd253. Keying the dedupe on (reason, fields) alone collapsed
  // refusals that are materially different evidence: a lock refusal against a
  // *different* holding run, a denial whose boundary reason changed, or an
  // otherwise identical denial after the issue was reassigned — all vanished as
  // "duplicates" inside the window, losing exactly the transition an operator is
  // watching for.
  //
  // The epoch — (assignee, holding run) — is split out because it does double
  // duty: it discriminates the signature, and it scopes the aggregate cap below
  // so a burst of denials in one epoch cannot starve the next one.
  function coordinationMetadataRefusalEpoch(issue: {
    assigneeAgentId: string | null;
    executionRunId: string | null;
  }) {
    return `assignee=${issue.assigneeAgentId ?? "none"}|lock=${issue.executionRunId ?? "none"}`;
  }

  function coordinationMetadataRefusalSignature(input: {
    runId: string | null;
    agentApiKeyId: string | null;
    refusalEpoch: string;
    fieldsKey: string;
    outcome: Extract<CoordinationMetadataOutcome, { kind: "refused" }>;
  }) {
    const base =
      `${input.outcome.refusalReason}|run=${input.runId ?? "none"}|key=${input.agentApiKeyId ?? "none"}` +
      `|${input.refusalEpoch}|fields=${input.fieldsKey}`;
    return input.outcome.refusalReason === "execution_lock"
      ? `${base}|blocked=${[...input.outcome.blockedFields].sort().join(",")}`
      : `${base}|authz=${input.outcome.boundaryReason}`;
  }

  async function hasRecentCoordinationMetadataRefusal(input: {
    executor: Pick<typeof db, "select">;
    companyId: string;
    actorId: string;
    issueId: string;
    refusalSignature: string;
  }) {
    const windowStart = new Date(Date.now() - COORDINATION_METADATA_REFUSAL_DEDUPE_WINDOW_MS);
    const [existing] = await input.executor
      .select({ entityId: activityLog.entityId })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, input.companyId),
        eq(activityLog.actorType, "agent"),
        eq(activityLog.actorId, input.actorId),
        eq(activityLog.action, COORDINATION_METADATA_REFUSAL_ACTION),
        eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, input.issueId),
        gte(activityLog.createdAt, windowStart),
        sql`${activityLog.details} ->> 'refusalSignature' = ${input.refusalSignature}`,
      ))
      .limit(1);
    return Boolean(existing);
  }

  // Ally review of cd1ecd253, finding 1. A single actor/issue bucket let five
  // authorization denials exhaust the budget and then swallow the very
  // transitions this record exists to capture — the first refusal after a
  // reassignment, or after an execution lock appeared. The bucket is therefore
  // scoped to the epoch (assignee, holding run): churn inside one epoch still
  // caps at five, and a genuinely new epoch opens a fresh budget so its
  // transition is always recorded.
  //
  // The bound this buys is path-scoped, and only that. Neither
  // `assigneeAgentId` nor `status` is in COORDINATION_METADATA_FIELDS, so no
  // patch reaching *this* function can reassign the issue or take/release its
  // execution lock: within one epoch the cap genuinely holds at five.
  //
  // It does NOT hold as a blanket property, because other routes move the
  // epoch. `POST /issues/:id/checkout` reassigns `assigneeAgentId` behind
  // `assertCanAssignTasks` alone, and `tasks:assign` resolves in simple mode
  // via `allow_simple_company_member` with no manager-chain check — whereas
  // `issue:coordination_metadata` additionally requires
  // `isManagerOf(companyId, actor, assignee)`. So an actor `deny_scope`'d here
  // for not managing the assignee can still self-checkout the same issue and
  // mint a fresh `(assignee, lock)` epoch, and by churning checkout/handoff
  // cycles can open new five-record budgets over time.
  //
  // That is accepted rather than fixed here, on two grounds: each reset is
  // itself an audited `issue.checked_out` event, so the churn is visible in
  // the same log a reader of these records is already in; and once the actor
  // holds the issue this path returns `null` for it outright (see the
  // self-assignee guard in `decideCoordinationMetadataPatch`), so it cannot
  // farm refusals against its own assignment. Closing it properly would need a
  // per-issue ceiling independent of epoch — which would reintroduce the exact
  // swallowing of transitions that the epoch scoping above exists to fix, so it
  // is not a drop-in tightening. Contrast `runId`, which the actor *can* churn
  // directly — see the note on the aggregate cap in the recorder below.
  async function countRecentCoordinationMetadataRefusals(input: {
    executor: Pick<typeof db, "select">;
    companyId: string;
    actorId: string;
    issueId: string;
    refusalEpoch: string;
  }) {
    const windowStart = new Date(Date.now() - COORDINATION_METADATA_REFUSAL_DEDUPE_WINDOW_MS);
    const rows = await input.executor
      .select({ refusalId: activityLog.id })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, input.companyId),
        eq(activityLog.actorType, "agent"),
        eq(activityLog.actorId, input.actorId),
        eq(activityLog.action, COORDINATION_METADATA_REFUSAL_ACTION),
        eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, input.issueId),
        gte(activityLog.createdAt, windowStart),
        sql`${activityLog.details} ->> 'refusalEpoch' = ${input.refusalEpoch}`,
      ))
      .limit(COORDINATION_METADATA_REFUSAL_AGGREGATE_MAX_RECORDS);
    return rows.length;
  }

  // BLO-19912: the refusal counterpart to the `issue.coordination_metadata_updated`
  // audit below. A coordinator that reached the gate and was turned away left no
  // trace at all: the request fell through to the ordinary boundary, and an
  // attempted workspace rebind or blocker addition against a live run — the
  // thing an operator reviewing this authority most wants to see — was invisible.
  // Same channel as the success path so both sides of the gate are queryable
  // together.
  //
  // This records the *coordination path's* decision, not the request's final
  // outcome: a refused actor can still be authorized further down by an
  // unrelated path (checkout-management override, recovery-action owner), and
  // the record stands either way.
  //
  // Ally review of be5cd310d, finding 1. Admission was an unlocked
  // check-then-insert, which bounds nothing: concurrent refusals all miss the
  // probe and all insert. The first revision of this comment claimed a bound it
  // did not deliver and argued the record could therefore fail *open* on a
  // probe failure. Both halves are withdrawn. Admission and insertion now run in
  // one transaction serialized on an advisory lock keyed to
  // (company, actor, issue) — the same shape `recordDeniedIssueWrite` uses, and
  // for the same reason — and it fails *closed*, because a throw in here means
  // the database is unhealthy and an unbounded insert path is worst precisely
  // then. The lock is per-actor-per-issue, so it never serializes unrelated
  // traffic.
  //
  // Ally review of 5d985942b, finding 1. An earlier revision argued no aggregate
  // cap was needed because every signature component is server-derived from a
  // closed set. That is wrong, and the counterexample is `runId`: under
  // agent-API-key auth `resolveRunAttribution` constrains the
  // `X-Paperclip-Run-Id` header only to a run belonging to that agent
  // (`server/src/middleware/auth.ts`) — no recency or liveness check — so an
  // actor can cycle its own historical run ids and mint a fresh signature per
  // request. The advisory lock bounds concurrent duplicates; it bounds nothing
  // sequential. So the cap goes in, alongside — not instead of — the
  // exact-signature dedupe, which still collapses genuinely repeated evidence,
  // and scoped per epoch so churn in one epoch cannot swallow the next one's
  // first record (see countRecentCoordinationMetadataRefusals).
  //
  // Best-effort end to end: this is observability on an authorization decision
  // that has already been made, so nothing here may change the outcome of the
  // request.
  async function recordRefusedCoordinationMetadataPatch(
    req: Request,
    issue: {
      id: string;
      companyId: string;
      identifier?: string | null;
      assigneeAgentId: string | null;
      executionRunId: string | null;
    },
    fields: string[],
    outcome: Extract<CoordinationMetadataOutcome, { kind: "refused" }>,
  ) {
    if (req.actor.type !== "agent" || !req.actor.agentId) return;
    const fieldsKey = [...fields].sort().join(",");
    try {
      const actor = getActorInfo(req);
      const refusalEpoch = coordinationMetadataRefusalEpoch(issue);
      const refusalSignature = coordinationMetadataRefusalSignature({
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        refusalEpoch,
        fieldsKey,
        outcome,
      });
      const lockKey =
        `paperclip:coordination-metadata-refused:${issue.companyId}:${actor.actorId}:${issue.id}`;
      // The transaction hands the publisher back rather than firing it:
      // `activity.logged` and the plugin outbox both escape the transaction, so
      // emitting inline lets a consumer read the event before the row is
      // visible, and turns a rolled-back transaction into an event for a record
      // that does not exist.
      const publishRecorded = await db.transaction(async (tx): Promise<ActivityPublish | null> => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
        if (await hasRecentCoordinationMetadataRefusal({
          executor: tx,
          companyId: issue.companyId,
          actorId: actor.actorId,
          issueId: issue.id,
          refusalSignature,
        })) return null;
        // Checked after the exact-signature dedupe so a repeated attempt
        // collapses onto its existing row instead of consuming budget: a burst
        // of one refusal must not evict the capacity that distinct evidence
        // needs.
        if (await countRecentCoordinationMetadataRefusals({
          executor: tx,
          companyId: issue.companyId,
          actorId: actor.actorId,
          issueId: issue.id,
          refusalEpoch,
        }) >= COORDINATION_METADATA_REFUSAL_AGGREGATE_MAX_RECORDS) return null;
        // A drizzle transaction is structurally a `Db` minus `$client`, which
        // `logActivity` never touches. Same cast, and same reasoning, as
        // `recordDeniedIssueWrite`.
        return await logActivity(tx as unknown as typeof db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: COORDINATION_METADATA_REFUSAL_ACTION,
          entityType: "issue",
          entityId: issue.id,
          issueId: issue.id,
          details: {
            identifier: issue.identifier ?? null,
            path: "coordination_metadata_allowlist",
            outcome: "refused",
            refusalReason: outcome.refusalReason,
            fields,
            fieldsKey,
            refusalSignature,
            refusalEpoch,
            assigneeAgentId: issue.assigneeAgentId,
            issueExecutionRunId: issue.executionRunId,
            ...(outcome.refusalReason === "execution_lock"
              ? { blockedFields: outcome.blockedFields, executionRunId: outcome.executionRunId }
              : { boundaryReason: outcome.boundaryReason }),
          },
        }, { deferPublish: true });
      });
      // Reached only on commit; a rollback throws straight past this.
      try {
        publishRecorded?.();
      } catch (err) {
        // Distinct from the catch below: the record itself is committed and
        // recoverable, only its notification failed.
        logger.warn(
          { err, issueId: issue.id, refusalReason: outcome.refusalReason },
          "BLO-19912: recorded a refused coordination-metadata patch but failed to publish its activity event",
        );
      }
    } catch (err) {
      logger.warn(
        { err, issueId: issue.id, refusalReason: outcome.refusalReason },
        "BLO-19912: failed to record refused coordination-metadata patch",
      );
    }
  }

  function isCreatorOrManagerChainRecoveryPatch(
    issue: { status: string },
    body: Record<string, unknown>,
  ) {
    if (issue.status !== "blocked") return false;
    const keys = Object.keys(body);
    return (
      keys.length === 2 &&
      keys.includes("status") &&
      keys.includes("blockedByIssueIds") &&
      body.status === "todo" &&
      Array.isArray(body.blockedByIssueIds) &&
      body.blockedByIssueIds.length === 0
    );
  }

  /**
   * BLO-27912: is this PATCH exclusively a deliberate-park disposition write?
   *
   * Shape-gated to a single key for the same reason `isLapsedMonitorRearmPatch` is: the
   * capability this unlocks is "state that a row is deliberately not being worked", and
   * nothing else. A body carrying `parkedDisposition` *alongside* anything else would let a
   * creator or manager reach `status`, `assigneeAgentId`, `description` or the dependency
   * edges through a path that deliberately skips the ordinary mutation boundary. The row's
   * own ACs require the park to change none of those, so admitting them here would break
   * the acceptance criteria and the authorization boundary in one move.
   *
   * Key presence is a sound test here, unlike the monitor case: `parkedDisposition` has no
   * nested defaults that zod would materialize, so a key is present only if the caller sent
   * it. `null` (un-park) is as admissible as an object — an actor who can park must be able
   * to un-park, or the disposition becomes one-way and the AC that un-parking restores
   * detection would have no reachable executor.
   */
  function isParkedDispositionPatch(body: unknown) {
    if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    const patch = body as Record<string, unknown>;
    const keys = Object.keys(patch);
    return keys.length === 1 && keys[0] === "parkedDisposition";
  }

  /**
   * BLO-27912: admit a park write from an actor that is NOT the assignee.
   *
   * This is the whole point of the row. `hasExplicitWaitingPath` accepted six satisfiers and
   * every one of them was assignee-reachable only, so a deliberately-parked row — one whose
   * assignee is by construction not working on it — had no attainable way to say so and the
   * liveness invariant re-fired against it forever. Measured on BLO-24266: three escalations
   * with a byte-identical `originFingerprint`, and `POST /issues/:id/interactions` returning
   * 403 `deny_missing_grant` to an actor holding BOTH creator and manager-chain grants.
   *
   * Both of those grants are admitted, which is exactly the set the row's AC names
   * (`createdByAgentId` or manager-chain). Resolved through the `issue:comment` action
   * because that is the action those two allow-paths are defined over — BLO-18797 made them
   * a comment grant deliberately, and this widens it by one narrowly-shaped field rather
   * than by promoting the grant itself. Everything else the comment grant withholds
   * (`reopen`, `resume`, status transitions) stays withheld, because the shape gate above
   * rejects any body that carries them.
   *
   * Fails closed: a non-agent actor, a cross-company actor, a differently-shaped body, or
   * any other decision reason all return null and leave the pre-existing boundary intact.
   */
  async function decideParkedDispositionPatch(
    req: Request,
    issue: Parameters<typeof decideIssueAccess>[1],
  ) {
    if (req.actor.type !== "agent" || !req.actor.agentId) return null;
    if (req.actor.companyId !== issue.companyId) return null;
    if (!isParkedDispositionPatch(req.body)) return null;

    const commentDecision = await decideIssueAccess(req, issue, "issue:comment");
    if (!commentDecision.allowed) return null;
    if (
      commentDecision.reason !== "allow_manager_chain" &&
      commentDecision.reason !== "allow_issue_creator"
    ) {
      return null;
    }
    return commentDecision;
  }

  function isManagerChainNonInvokableAssigneeReroutePatch(body: unknown) {
    if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    const patch = body as Record<string, unknown>;
    const keys = Object.keys(patch);
    if (keys.length !== 1) return false;
    return keys[0] === "assigneeAgentId" || (keys[0] === "status" && patch.status === "cancelled");
  }

  async function decideManagerChainNonInvokableAssigneeReroute(
    req: Request,
    issue: Parameters<typeof decideIssueAccess>[1],
  ) {
    if (req.actor.type !== "agent" || !req.actor.agentId) return null;
    if (req.actor.companyId !== issue.companyId || !issue.assigneeAgentId) return null;
    if (!isManagerChainNonInvokableAssigneeReroutePatch(req.body)) return null;

    const commentDecision = await decideIssueAccess(req, issue, "issue:comment");
    if (commentDecision.reason !== "allow_manager_chain") return null;

    const assignee = await agentsSvc.getById(issue.assigneeAgentId);
    if (!assignee || assignee.companyId !== issue.companyId || isAgentStatusInvokable(assignee.status)) return null;
    return commentDecision;
  }

  function isLapsedMonitorRearmPatch(
    issue: {
      status: string;
      executionState?: unknown;
      monitorNextCheckAt?: Date | null;
    },
    body: Record<string, unknown>,
  ) {
    if (!["in_progress", "in_review"].includes(issue.status) || issue.monitorNextCheckAt) return false;
    if (Object.keys(body).length !== 1 || body.executionPolicy == null) return false;
    const currentMonitor = parseIssueExecutionState(issue.executionState)?.monitor ?? null;
    // Two monitor shapes leave an issue with no scheduled wake, and both are
    // recoverable only by someone other than the assignee:
    //
    //  - `triggered` — the monitor fired and nobody re-armed it (BLO-24149).
    //  - `cleared` / `convergence_stalled` — the BLO-18294 guard refused the
    //    re-arm after N consecutive re-checks failed to narrow the gate set.
    //
    // The second shape is what BLO-21947 records as unrecoverable. The service
    // layer already implements its recovery: `resetConvergenceAfterStalledClear`
    // grants a fresh convergence budget, and `sameAssigneeResetAfterPriorStall`
    // throws so the *assignee* still cannot grant itself one — preserving the
    // guard's stated intent that "a non-assignee actor must make that re-arm
    // decision". Until now no non-assignee could reach that code, so the
    // guard's documented escape hatch had no executor at all.
    //
    // Note the guard force-sets the issue to `blocked` when it trips, and a
    // monitor cannot be armed on a `blocked` issue (`issueAllowsMonitor` — the
    // service throws MONITOR_INVALID_MESSAGE on an explicit update). Admitting
    // `blocked` here would therefore be unreachable code, so recovery stays a
    // deliberate two-step: return the issue to active work, then have a
    // non-assignee re-arm it.
    const isRecoverableLapsedMonitor =
      currentMonitor?.status === "triggered" ||
      (currentMonitor?.status === "cleared" && currentMonitor.clearReason === "convergence_stalled");
    if (!isRecoverableLapsedMonitor) return false;
    // The capability this unlocks is a monitor re-arm and nothing else. A body
    // carrying only `executionPolicy` is NOT sufficient to establish that:
    // `executionPolicy` is a whole-policy replace, so a policy that merely
    // *contains* a monitor alongside `stages` or `authorizationPolicy` would let
    // a manager rewrite a report's workflow and authorization configuration
    // through a path that deliberately skips the ordinary mutation boundary.
    //
    // Checked on the *normalized* policy rather than the request's key set:
    // `validate(updateIssueRouteSchema)` has already replaced req.body with the
    // parsed result, and unlike the top-level `partialNoDefaults()` object the nested
    // policy schema does fire its defaults — a monitor-only policy arrives here
    // as `{mode, commentRequired, stages, monitor}`. So key presence proves
    // nothing and only the values do. `mode`/`commentRequired` are not checked
    // because the merge at the write site keeps the report's own values and
    // discards everything the request carried except the monitor.
    const requestedPolicy = normalizeIssueExecutionPolicy(body.executionPolicy);
    if (!requestedPolicy?.monitor) return false;
    if (requestedPolicy.stages.length > 0) return false;
    if (requestedPolicy.reviewPreset || requestedPolicy.authorizationPolicy) return false;
    if (requestedPolicy.productivityReviewDisabled) return false;
    return true;
  }

  async function assertAgentIssueMutationAllowed(
    req: Request,
    res: Response,
    issue: {
      id: string;
      companyId: string;
      projectId: string | null;
      parentId: string | null;
      status: string;
      assigneeAgentId: string | null;
      assigneeUserId: string | null;
      createdByAgentId?: string | null;
      checkoutRunId?: string | null;
      executionRunId?: string | null;
      executionState?: unknown;
    },
    options: {
      allowBlockedCorrection?: boolean;
      allowScopedRecoveryOwnerSourceMutation?: boolean;
      allowRecoveryActionOwner?: boolean;
      allowProductivityReviewOwner?: boolean;
      onProductivityReviewOwnerMutationAllowed?: (input: {
        reviewerAgentId: string;
        previousAssigneeAgentId: string | null;
        issueStatus: string;
      }) => void;
      onCheckoutOwnershipValidated?: (input: {
        checkoutRunId: string | null;
        executionRunId: string | null;
      }) => void;
      allowCoordinationMetadata?: boolean;
      allowManagerChainNonInvokableReroute?: boolean;
      onManagerChainNonInvokableRerouteAllowed?: () => void;
      allowManagerMonitorRearm?: boolean;
      /**
       * BLO-27912: PATCH /issues/:id only. Set by the caller after
       * `decideParkedDispositionPatch` has confirmed BOTH that the body is exclusively a
       * `parkedDisposition` write AND that the actor holds the creator or manager-chain
       * grant over this issue. Off by default, and deliberately so — this helper backs ~25
       * mutation routes including DELETE /issues/:id, so a `return true` reached from any
       * of them would be a far wider grant than the one narrow field this unlocks.
       */
      allowParkedDisposition?: boolean;
      /**
       * PATCH /issues/:id only: when an execution-stage currentParticipant and
       * issue assignee diverge, the participant must still be able to submit a
       * decision-shaped stage patch. Keep this opt-in and shape-gated because
       * this helper also protects delete/document/work-product routes.
       */
      allowExecutionStageParticipantDecision?: boolean;
      /**
       * BLO-18797: opt in to the allow_issue_creator / allow_manager_chain
       * ownership bypass below. Off by default and deliberately so — this
       * helper backs ~25 routes, including DELETE /issues/:id, the document
       * delete/lock paths, work-product mutation and approval unlinking.
       * Honouring the bypass unconditionally would hand every one of those to
       * any issue creator, which is a far wider grant than the
       * delegate-recovery PATCH this was written for. Pass it only from a
       * route whose blast radius you have actually checked.
       */
      allowCreatorOrManagerChainOwnership?: boolean;
      /**
       * BLO-29150: opt-in, currently DELETE /issues/:id, DELETE
       * /attachments/:attachmentId and DELETE /work-products/:id. Unlike the
       * `X only` options above this one is deliberately multi-caller, so do not
       * read it as a single-route scope contract. A bare run lock proves "this
       * run is executing this row" — the right predicate for mutating in-flight
       * work, and the wrong one for destroying the row and its attachment
       * objects. `isCurrentIssueExecutionRun` is assignee-agnostic, so a lock
       * left stale by a reassignment authorized an irreversible hard delete of a
       * row that now belongs to another agent. Opt in from routes whose effect
       * outlives the run holding the lock; leave it off where the lock holder is
       * only concluding its own in-flight work.
       */
      requireAssignmentForRunLockAuthority?: boolean;
    } = {},
  ) {
    if (req.actor.type !== "agent") return true;
    const actorAgentId = req.actor.agentId;
    if (!actorAgentId) {
      res.status(403).json({ error: "Agent authentication required" });
      return false;
    }
    if (options.allowScopedRecoveryOwnerSourceMutation) {
      return true;
    }
    const watchdogDecision = await assertTaskWatchdogScopedIssueMutationAllowed(req, res, issue, {
      deniedWriteAction: "issue:mutate",
    });
    if (watchdogDecision !== null) return watchdogDecision;
    // BLO-18289: opt-in only. PATCH /issues/:id is the single caller that ever
    // sets this, and only after decideCoordinationMetadataPatch() has confirmed
    // BOTH that the body is exclusively coordination metadata AND that the
    // actor holds tasks:assign over an assignee it manages. Every other caller
    // of this helper — including DELETE /issues/:id — leaves it unset and is
    // structurally unaffected, which is the PR #814 lesson: a `return true`
    // inside this shared helper reaches ~two dozen mutation routes, so the
    // gate has to live at the caller that knows what is being written.
    if (options.allowCoordinationMetadata) {
      return true;
    }
    if (options.allowManagerMonitorRearm) {
      return true;
    }
    // BLO-27912: same placement rationale as the two flags above — the gate that knows what
    // is being written lives at the caller, and this only honours its decision.
    if (options.allowParkedDisposition) {
      return true;
    }
    if (isCurrentIssueExecutionRun(req, issue)) {
      // BLO-29150: the lock alone is authority for every route that has not
      // opted in. Where it has, the holder must ALSO still be the assignee.
      // The stale pair "A holds the lock, B is the assignee" is produced by
      // ordinary operation, not by abuse: the heartbeat's reassignment
      // lock-release (services/heartbeat.ts) deliberately leaves a `running`
      // holder's lock in place, and escalateStaleRunRefire
      // (services/recovery/service.ts) plus agents.remove (services/agents.ts)
      // strand it outright.
      //
      // Falling through instead of returning false is deliberate: the actor may
      // still hold real authority over this row — a checkout-management
      // override, or an unassigned row — and the checks below are what decide
      // that. Returning false here would deny a manager that legitimately
      // clears the boundary.
      if (
        !options.requireAssignmentForRunLockAuthority ||
        issue.assigneeAgentId === null ||
        issue.assigneeAgentId === actorAgentId
      ) {
        return true;
      }
    }
    const isActiveRecoveryActionOwner = async () => {
      if (!options.allowRecoveryActionOwner || req.actor.companyId !== issue.companyId) return false;
      const activeRecoveryAction = await recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id);
      return activeRecoveryAction?.ownerAgentId === actorAgentId;
    };
    const boundaryDecision = await decideIssueAccess(req, issue, "issue:mutate");
    // BLO-24191: recording the reviewer relation is deliberately separated from
    // *returning* on it. The return below still happens only where PR #853 put
    // it (inside the another-agent's-issue branch, after the run-ownership
    // checks); this only notes that the boundary said the actor holds an open
    // productivity review of this issue.
    //
    // The two were fused, and that made the relation unobservable for the
    // reviewer it matters most for. `hasActiveCheckoutManagementOverride` is
    // the check immediately preceding that override in the same branch, and it
    // returns true for any actor holding `tasks:manage_active_checkouts` over
    // the assignee — which every manager does via `allow_manager_chain`, and
    // every legacy agent-creator (the CTO) does unconditionally. Productivity
    // reviews are routed up the reporting chain, so the reviewer is nearly
    // always exactly that actor: the PATCH was allowed by the checkout
    // override, the callback never ran, and `assertCanManageIssueMonitor` then
    // refused the monitor write while its own `allowedRelations` advertised the
    // relation the caller held (BLO-23544, live 2026-08-10 against deployed
    // e307f937b).
    //
    // No widening: the boundary reason is `allow_productivity_review_grant`
    // only when authorization.ts matched the full predicate (open, non-hidden,
    // agent-scoped review whose server-stamped `originId` is this issue), and
    // the monitor gate still requires `runtime:manage` on top. Routes that do
    // not opt in (`DELETE /issues/:id` and friends) pass neither the flag nor
    // the callback and are untouched.
    let productivityReviewOwnerRecorded = false;
    const recordProductivityReviewOwnerAuthorization = () => {
      if (productivityReviewOwnerRecorded) return;
      if (!options.allowProductivityReviewOwner) return;
      if (!boundaryDecision.allowed || boundaryDecision.reason !== "allow_productivity_review_grant") return;
      productivityReviewOwnerRecorded = true;
      options.onProductivityReviewOwnerMutationAllowed?.({
        reviewerAgentId: actorAgentId,
        previousAssigneeAgentId: issue.assigneeAgentId,
        issueStatus: issue.status,
      });
    };
    let creatorOrManagerChainDecision =
      boundaryDecision.allowed && isCreatorOrManagerChainDecision(boundaryDecision)
        ? boundaryDecision
        : null;
    if (!boundaryDecision.allowed) {
      if (await isActiveRecoveryActionOwner()) return true;
      if (options.allowManagerChainNonInvokableReroute) {
        const rerouteDecision = await decideManagerChainNonInvokableAssigneeReroute(req, issue);
        if (rerouteDecision) {
          options.onManagerChainNonInvokableRerouteAllowed?.();
          return true;
        }
      }
      if (
        options.allowCreatorOrManagerChainOwnership &&
        isCreatorOrManagerChainRecoveryPatch(issue, req.body as Record<string, unknown>)
      ) {
        const commentDecision = await decideIssueAccess(req, issue, "issue:comment");
        if (isCreatorOrManagerChainDecision(commentDecision)) {
          creatorOrManagerChainDecision = commentDecision;
        } else {
          await recordDeniedIssueWrite(req, issue, "issue:mutate", {
            reason: deniedBoundaryReason(boundaryDecision.reason),
            boundaryReason: boundaryDecision.reason,
            responseStatus: 403,
          });
          respondIssueBoundaryDenied(res, boundaryDecision, issueMutationGrantRemediation({
            actorAgentId,
            assigneeAgentId: issue.assigneeAgentId,
            assigneeUserId: issue.assigneeUserId,
            reason: boundaryDecision.reason,
          }));
          return false;
        }
      } else {
        await recordDeniedIssueWrite(req, issue, "issue:mutate", {
          reason: deniedBoundaryReason(boundaryDecision.reason),
          boundaryReason: boundaryDecision.reason,
          responseStatus: 403,
        });
        respondIssueBoundaryDenied(res, boundaryDecision, issueMutationGrantRemediation({
          actorAgentId,
          assigneeAgentId: issue.assigneeAgentId,
          assigneeUserId: issue.assigneeUserId,
          reason: boundaryDecision.reason,
        }));
        return false;
      }
    }
    // The boundary has spoken and it allowed (or was rescued into an allow).
    // Record the reviewer relation here, before any of the early returns below
    // can mask it. Recording is not authorizing: nothing downstream reads this
    // except the monitor gate on `PATCH /issues/:id` and the source-mutation
    // activity entry, and both only run once this helper has returned true.
    recordProductivityReviewOwnerAuthorization();
    if (await isActiveRecoveryActionOwner()) return true;
    // BLO-18113 / BLO-18797: creator / manager-chain grants are comment-only
    // in authorization.ts. The one mutation they may carry is a tightly-shaped
    // blocked -> todo delegate recovery PATCH, derived from a matching
    // issue:comment decision when the normal issue:mutate boundary denies.
    //
    // Opt-in per route and patch shape. This helper guards ~25 routes; only the
    // blocked -> todo delegate-recovery PATCH passes the bypass. Every other
    // caller — most pointedly DELETE /issues/:id — fails closed before the
    // checkout-management override below can widen the boundary decision.
    if (
      options.allowCreatorOrManagerChainOwnership &&
      creatorOrManagerChainDecision &&
      isCreatorOrManagerChainRecoveryPatch(issue, req.body as Record<string, unknown>)
    ) {
      return true;
    }
    if (creatorOrManagerChainDecision && !options.allowCreatorOrManagerChainOwnership) {
      res.status(403).json({
        error: "Agent cannot mutate another agent's issue outside delegate recovery",
        details: {
          issueId: issue.id,
          assigneeAgentId: issue.assigneeAgentId,
          actorAgentId,
          status: issue.status,
          securityPrinciples: ["Least Privilege", "Complete Mediation", "Fail Securely"],
        },
      });
      return false;
    }
    if (issue.assigneeAgentId === null) {
      return true;
    }
    // BLO-22666 AC2: fence the same agent's *other* run off a live-locked pending
    // `in_review` stage. Placed here on purpose — deliberately AFTER the recovery
    // -action owner (:isActiveRecoveryActionOwner), creator/manager-chain recovery
    // and unassigned early-returns above, so none of those rescue paths can be
    // fenced; and deliberately BEFORE the blocked-correction and
    // execution-stage-participant early returns below, which are exactly the two
    // ways run B would otherwise decide run A's stage without ever reaching the
    // `in_progress`-only checkout assertion at the bottom of this function.
    if (isForeignRunOfLockedPendingReview(req, issue)) {
      const reviewRunId = requireAgentRunId(req, res);
      if (!reviewRunId) return false;
      await svc.assertPendingReviewRunOwnership(issue.id, actorAgentId, reviewRunId);
    }
    if (options.allowBlockedCorrection && isAgentBlockedCorrectionForActiveExecutionStage(req, issue)) {
      return true;
    }
    if (
      options.allowExecutionStageParticipantDecision &&
      isAgentExecutionStageParticipantDecision(req, issue)
    ) {
      return true;
    }
    if (issue.assigneeAgentId !== actorAgentId) {
      if (await hasActiveCheckoutManagementOverride(actorAgentId, issue.companyId, issue.assigneeAgentId)) {
        return true;
      }
      // The actor owns an open productivity review OF this issue (BLO-19094).
      // Every remedy such a review can order is a mutation here, so without
      // this the reviewer bounces off the 409/403 below and the review can
      // detect but never fix — including the case it exists for, an issue
      // pinned open by a paused or errored assignee that will never run to
      // release it.
      //
      // Deliberately placed INSIDE this branch and next to the checkout
      // override rather than at the top of the function: an early return above
      // would also skip the run-ownership checks below, which is the bypass
      // that sank an earlier attempt at a related widening (PR #814). It is
      // also opt-in per route — only `PATCH /issues/:id` passes the flag, so
      // destructive routes sharing this helper (`DELETE /issues/:id`,
      // attachment and comment deletion) stay closed to a reviewer.
      //
      // `boundaryDecision` is reused rather than re-queried so the grant
      // predicate lives in exactly one place (authorization.ts). If some other
      // allow-path matched first the reason differs and the override does not
      // fire — fail-closed, and the actor was authorized by that other path
      // anyway. This is checked before the creator/manager-chain deny below;
      // the two are mutually exclusive by reason, so the order is for clarity
      // rather than correctness.
      //
      // BLO-24191: the recorder is idempotent and has normally already run
      // above, so reaching this branch does not double-log. It is still called
      // here so this override keeps working if the earlier call site ever
      // moves.
      if (
        options.allowProductivityReviewOwner &&
        boundaryDecision.reason === "allow_productivity_review_grant"
      ) {
        recordProductivityReviewOwnerAuthorization();
        return true;
      }
      if (creatorOrManagerChainDecision) {
        res.status(403).json({
          error: "Agent cannot mutate another agent's issue outside delegate recovery",
          details: {
            issueId: issue.id,
            assigneeAgentId: issue.assigneeAgentId,
            actorAgentId,
            status: issue.status,
            securityPrinciples: ["Least Privilege", "Complete Mediation", "Fail Securely"],
          },
        });
        return false;
      }
      if (issue.status === "in_progress") {
        await recordDeniedIssueWrite(req, issue, "issue:mutate", {
          reason: "deny_active_checkout",
          boundaryReason: boundaryDecision.reason,
          responseStatus: 409,
        });
        res.status(409).json({
          error: "Issue is checked out by another agent",
          details: {
            issueId: issue.id,
            assigneeAgentId: issue.assigneeAgentId,
            actorAgentId,
          },
        });
      } else {
        await recordDeniedIssueWrite(req, issue, "issue:mutate", {
          reason: "deny_assignee_mismatch",
          boundaryReason: boundaryDecision.reason,
          responseStatus: 403,
        });
        res.status(403).json({
          error: "Agent cannot mutate another agent's issue",
          details: {
            issueId: issue.id,
            assigneeAgentId: issue.assigneeAgentId,
            actorAgentId,
            status: issue.status,
            securityPrinciples: ["Least Privilege", "Complete Mediation", "Fail Securely"],
          },
        });
      }
      return false;
    }
    if (issue.status !== "in_progress") {
      return true;
    }
    const runId = requireAgentRunId(req, res);
    if (!runId) return false;
    const ownership = await svc.assertCheckoutOwner(issue.id, actorAgentId, runId);
    if ("checkoutRunId" in ownership || "executionRunId" in ownership) {
      options.onCheckoutOwnershipValidated?.({
        checkoutRunId: ownership.checkoutRunId ?? null,
        executionRunId: ownership.executionRunId ?? null,
      });
    }
    if (ownership.adoptedFromRunId) {
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.checkout_lock_adopted",
        entityType: "issue",
        entityId: issue.id,
        details: {
          previousCheckoutRunId: ownership.adoptedFromRunId,
          checkoutRunId: runId,
          reason: "stale_checkout_run",
        },
      });
    }
    return true;
  }

  function isScopedRecoveryOwnerRestorePatch(
    req: Request,
    issue: { id: string; assigneeAgentId: string | null },
    activeRecoveryAction: ActiveIssueRecoveryAction,
    body: Record<string, unknown>,
  ) {
    if (req.actor.type !== "agent") return false;
    const actorAgentId = req.actor.agentId;
    if (!actorAgentId || !activeRecoveryAction) return false;
    if (activeRecoveryAction.sourceIssueId !== issue.id) return false;
    if (activeRecoveryAction.ownerAgentId !== actorAgentId) return false;

    const allowedKeys = new Set([
      "assigneeAgentId",
      "assigneeUserId",
      "blockedByIssueIds",
      "comment",
      "interrupt",
      "reopen",
      "resume",
      "status",
    ]);
    const keys = Object.keys(body).filter((key) => body[key] !== undefined);
    if (!keys.length || keys.some((key) => !allowedKeys.has(key))) return false;

    if (body.status !== undefined && body.status !== "todo") return false;
    if (body.blockedByIssueIds !== undefined) {
      if (!Array.isArray(body.blockedByIssueIds) || body.blockedByIssueIds.length !== 0) return false;
    }
    if (body.assigneeUserId !== undefined && body.assigneeUserId !== null) return false;
    if (body.interrupt !== undefined && body.interrupt !== false) return false;

    if (body.assigneeAgentId !== undefined) {
      if (typeof body.assigneeAgentId !== "string") return false;
      const allowedReturnOwners = new Set([
        issue.assigneeAgentId,
        activeRecoveryAction.previousOwnerAgentId,
        activeRecoveryAction.returnOwnerAgentId,
      ].filter((id): id is string => typeof id === "string" && id.length > 0));
      if (!allowedReturnOwners.has(body.assigneeAgentId)) return false;
    }

    return (
      body.status !== undefined ||
      body.reopen === true ||
      body.resume === true ||
      body.blockedByIssueIds !== undefined ||
      body.assigneeAgentId !== undefined ||
      body.assigneeUserId !== undefined
    );
  }

  async function assertFreshTaskWatchdogSourceMutation(
    res: Response,
    scope: Awaited<ReturnType<typeof resolveTaskWatchdogMutationScope>>,
    issue: { id: string },
  ) {
    if (scope.kind !== "watchdog") return true;
    if (scope.watchdogIssueId && issue.id === scope.watchdogIssueId) return true;

    const revalidated = await taskWatchdogsSvc.revalidateMutationScope(scope);
    if (revalidated.allowed) return true;
    res.status(409).json({
      error: revalidated.reason,
      details: {
        watchedIssueId: scope.watchedIssueId,
        watchdogId: scope.watchdogId,
        runStopFingerprint: scope.stopFingerprint,
        currentState: revalidated.classification?.state ?? null,
        currentStopFingerprint: revalidated.classification && "stopFingerprint" in revalidated.classification
          ? revalidated.classification.stopFingerprint
          : null,
      },
    });
    return false;
  }

  async function rejectTaskWatchdogConfigMutation(req: Request, res: Response) {
    if (req.actor.type !== "agent") return false;
    const scope = await resolveTaskWatchdogMutationScope(db, req.actor);
    if (scope.kind !== "watchdog") return false;
    res.status(403).json({
      error: "Task-watchdog runs cannot change watchdog configuration.",
      details: {
        watchedIssueId: scope.watchedIssueId,
        watchdogId: scope.watchdogId,
        securityPrinciples: ["Least Privilege", "Complete Mediation", "Fail Securely"],
      },
    });
    return true;
  }

  async function assertTaskWatchdogIssueMutationAllowed(
    req: Request,
    res: Response,
    issue: {
      id: string;
      companyId: string;
      parentId?: string | null;
    },
    opts: { allowWatchdogIssue?: boolean } = {},
  ) {
    if (req.actor.type !== "agent") return true;
    return (await assertTaskWatchdogScopedIssueMutationAllowed(req, res, issue, {
      ...opts,
      deniedWriteAction: "issue:mutate",
    })) ?? true;
  }

  // Task-watchdog runs receive a scoped grant to mutate issues inside the
  // watched subtree. Resolve that scope before any current-run bypass so stale
  // or forged watchdog context cannot inherit broader execution-lock authority.
  async function assertTaskWatchdogScopedIssueMutationAllowed(
    req: Request,
    res: Response,
    issue: {
      id: string;
      companyId: string;
      parentId?: string | null;
    },
    opts: {
      allowWatchdogIssue?: boolean;
      deniedWriteAction?: "issue:comment" | "issue:mutate";
    } = {},
  ): Promise<boolean | null> {
    if (req.actor.type !== "agent") return null;
    const scope = await resolveTaskWatchdogMutationScope(db, req.actor);
    if (scope.kind === "none") return null;
    const result = await taskWatchdogScopeAllowsIssueMutation(db, scope, issue, opts);
    if (result.kind !== "invalid") {
      const allowed = await assertFreshTaskWatchdogSourceMutation(res, scope, issue);
      if (!allowed && opts.deniedWriteAction) {
        await recordDeniedIssueWrite(req, issue, opts.deniedWriteAction, {
          reason: "deny_task_watchdog_scope",
          responseStatus: responseStatusForDeniedWrite(res, 409),
        });
      }
      return allowed;
    }
    res.status(403).json({
      error: result.detail,
      details: {
        issueId: issue.id,
        securityPrinciples: ["Least Privilege", "Complete Mediation", "Fail Securely"],
      },
    });
    if (opts.deniedWriteAction) {
      await recordDeniedIssueWrite(req, issue, opts.deniedWriteAction, {
        reason: "deny_task_watchdog_scope",
        responseStatus: responseStatusForDeniedWrite(res, 403),
      });
    }
    return false;
  }

  async function rejectAgentIssueThreadInteractionResolution(
    req: Request,
    res: Response,
    issue: {
      id: string;
      companyId: string;
      parentId?: string | null;
    },
  ) {
    if (req.actor.type !== "agent") return false;
    if (
      req.actor.runId &&
      !(await assertTaskWatchdogIssueMutationAllowed(req, res, issue, { allowWatchdogIssue: false }))
    ) {
      return true;
    }
    res.status(403).json({ error: "Agent actors cannot resolve issue-thread interactions through this board-only route" });
    return true;
  }

  async function assertTaskWatchdogCreateIssueAllowed(
    req: Request,
    res: Response,
    companyId: string,
    parent: {
      id: string;
      companyId: string;
      parentId?: string | null;
    } | null,
  ) {
    if (req.actor.type !== "agent") return true;
    const scope = await resolveTaskWatchdogMutationScope(db, req.actor);
    if (scope.kind === "none") return true;
    if (scope.kind === "invalid") {
      res.status(403).json({
        error: scope.detail,
        details: {
          securityPrinciples: ["Least Privilege", "Complete Mediation", "Fail Securely"],
        },
      });
      return false;
    }
    if (!parent) {
      res.status(403).json({
        error: "Task-watchdog runs must create issues inside the watched issue subtree.",
        details: {
          companyId,
          watchedIssueId: scope.watchedIssueId,
          securityPrinciples: ["Least Privilege", "Complete Mediation", "Fail Securely"],
        },
      });
      return false;
    }
    const result = await taskWatchdogScopeAllowsIssueMutation(db, scope, parent, { allowWatchdogIssue: false });
    if (result.kind !== "invalid") return assertFreshTaskWatchdogSourceMutation(res, scope, parent);
    res.status(403).json({
      error: result.detail,
      details: {
        parentIssueId: parent.id,
        securityPrinciples: ["Least Privilege", "Complete Mediation", "Fail Securely"],
      },
    });
    return false;
  }

  async function resolveWatchdogFollowUpSerializationContext(
    req: Request,
    parent: {
      id: string;
      companyId: string;
      status?: string | null;
      originKind?: string | null;
    },
  ) {
    if (parent.originKind === TASK_WATCHDOG_ORIGIN_KIND) {
      return {
        enabled: true as const,
        watchdogParentIssueId: parent.id,
      };
    }
    if (req.actor.type !== "agent") return null;
    const scope = await resolveTaskWatchdogMutationScope(db, req.actor);
    if (scope.kind !== "watchdog") return null;
    return {
      enabled: true as const,
      watchdogParentIssueId: scope.watchdogIssueId,
    };
  }

  function mergeIssueBlockerIds(
    existing: unknown,
    blockerIssueId: string | null | undefined,
  ) {
    const current = Array.isArray(existing)
      ? existing.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      : [];
    return blockerIssueId ? [...new Set([...current, blockerIssueId])] : [...new Set(current)];
  }

  async function findCurrentSerializedWatchdogChild(parent: { id: string; companyId: string }) {
    const children = await db
      .select({
        id: issueRows.id,
        status: issueRows.status,
      })
      .from(issueRows)
      .where(and(
        eq(issueRows.companyId, parent.companyId),
        eq(issueRows.parentId, parent.id),
        inArray(issueRows.status, ["todo", "in_progress", "in_review", "blocked"]),
        isNull(issueRows.hiddenAt),
      ))
      .orderBy(asc(issueRows.issueNumber), asc(issueRows.createdAt), asc(issueRows.id));
    return children[0] ?? null;
  }

  async function blockWatchdogParentOnCurrentChild(input: {
    actor: ReturnType<typeof getActorInfo>;
    watchdogParentIssueId: string | null | undefined;
    currentChildIssueId: string | null | undefined;
  }) {
    if (!input.watchdogParentIssueId || !input.currentChildIssueId) return;
    const watchdogParent = await svc.getById(input.watchdogParentIssueId);
    if (!watchdogParent || watchdogParent.originKind !== TASK_WATCHDOG_ORIGIN_KIND) return;
    if (watchdogParent.status !== "in_progress" && watchdogParent.status !== "blocked") return;

    const relations = await svc.getRelationSummaries(watchdogParent.id);
    const nextBlockedByIssueIds = mergeIssueBlockerIds(
      relations.blockedBy?.map((relation) => relation.id) ?? [],
      input.currentChildIssueId,
    );
    await svc.update(watchdogParent.id, {
      status: "blocked",
      blockedByIssueIds: nextBlockedByIssueIds,
      actorAgentId: input.actor.agentId,
      actorUserId: input.actor.actorType === "user" ? input.actor.actorId : null,
    });
    await logActivity(db, {
      companyId: watchdogParent.companyId,
      actorType: input.actor.actorType,
      actorId: input.actor.actorId,
      agentId: input.actor.agentId,
      runId: input.actor.runId,
      agentApiKeyId: input.actor.agentApiKeyId,
      action: "issue.task_watchdog_followups_serialized",
      entityType: "issue",
      entityId: watchdogParent.id,
      details: {
        watchdogParentIssueId: watchdogParent.id,
        currentChildIssueId: input.currentChildIssueId,
        blockedByIssueIds: nextBlockedByIssueIds,
      },
    });
  }

  function normalizeWatchdogDiscovery(input: unknown): {
    kind: IssueWatchdogDiscoveryKind;
    evidenceMarkdown: string | null;
  } | null {
    if (!input || typeof input !== "object" || Array.isArray(input)) return null;
    const record = input as Record<string, unknown>;
    const kind = typeof record.kind === "string" &&
      (ISSUE_WATCHDOG_DISCOVERY_KINDS as readonly string[]).includes(record.kind)
      ? record.kind as IssueWatchdogDiscoveryKind
      : null;
    if (!kind) return null;
    const evidenceMarkdown =
      typeof record.evidenceMarkdown === "string" && record.evidenceMarkdown.trim().length > 0
        ? record.evidenceMarkdown.trim()
        : null;
    return { kind, evidenceMarkdown };
  }

  function issueMarkdownLink(issue: { id: string; identifier?: string | null }) {
    const identifier = issue.identifier?.trim();
    if (!identifier) return `\`${issue.id}\``;
    const prefix = identifier.split("-")[0] || "PAP";
    return `[${identifier}](/${prefix}/issues/${identifier})`;
  }

  function appendWatchdogDiscoveryContext(input: {
    description: string | null | undefined;
    discovery: { kind: IssueWatchdogDiscoveryKind; evidenceMarkdown: string | null };
    sourceIssue: { id: string; identifier?: string | null };
    watchdogIssue: { id: string; identifier?: string | null } | null;
    stopFingerprint: string | null;
    runId: string | null;
  }) {
    const contextLines = [
      "## Watchdog Discovery",
      "",
      `Kind: \`${input.discovery.kind}\``,
      `Watched source issue: ${issueMarkdownLink(input.sourceIssue)}`,
      input.watchdogIssue ? `Watchdog issue: ${issueMarkdownLink(input.watchdogIssue)}` : null,
      input.stopFingerprint ? `Stopped fingerprint: \`${input.stopFingerprint}\`` : null,
      input.runId ? `Watchdog run: \`${input.runId}\`` : null,
      input.discovery.evidenceMarkdown ? "" : null,
      input.discovery.evidenceMarkdown ? "Evidence:" : null,
      input.discovery.evidenceMarkdown ?? null,
    ].filter((line): line is string => line != null);
    const existing = input.description?.trim();
    return existing ? `${existing}\n\n${contextLines.join("\n")}` : contextLines.join("\n");
  }

  async function resolveTaskWatchdogProductBugFollowUp(
    req: Request,
    res: Response,
    companyId: string,
    discovery: { kind: IssueWatchdogDiscoveryKind; evidenceMarkdown: string | null } | null,
  ) {
    if (!discovery) return null;
    if (req.actor.type !== "agent") {
      res.status(403).json({
        error: "Only task-watchdog agent runs can create watchdog-discovered product bug follow-ups",
      });
      return false;
    }
    const scope = await resolveTaskWatchdogMutationScope(db, req.actor);
    if (scope.kind === "none") {
      res.status(403).json({ error: "Only task-watchdog runs can create watchdog-discovered product bug follow-ups" });
      return false;
    }
    if (scope.kind === "invalid") {
      res.status(403).json({
        error: scope.detail,
        details: {
          securityPrinciples: ["Least Privilege", "Complete Mediation", "Fail Securely"],
        },
      });
      return false;
    }
    if (scope.companyId !== companyId) {
      res.status(403).json({ error: "Task-watchdog product bug follow-up target is outside the watchdog company" });
      return false;
    }

    const sourceIssue = await svc.getById(scope.watchedIssueId);
    if (!sourceIssue || sourceIssue.companyId !== companyId) {
      res.status(404).json({ error: "Watched source issue not found" });
      return false;
    }
    const watchdogIssue = scope.watchdogIssueId ? await svc.getById(scope.watchdogIssueId) : null;
    if (watchdogIssue && watchdogIssue.companyId !== companyId) {
      res.status(403).json({ error: "Task-watchdog product bug evidence issue is outside the watchdog company" });
      return false;
    }

    return { scope, discovery, sourceIssue, watchdogIssue };
  }

  // BLO-32774: the five keys used to be repeated here. They are now derived from
  // `STATUS_ONLY_RECOVERY_GUARD_CONTEXT`, so editing the tuple can no longer
  // leave this guard testing a stale shape and quietly failing open.
  //
  // PEN-3275: the planning-only predicate below was still hand-written, carrying
  // the same hazard for `PLANNING_ONLY_RECOVERY_GUARD_CONTEXT`. Both are now derived.
  const isStatusOnlyCheapRecoveryContext = isStatusOnlyRecoveryContextSnapshot;
  const isPlanningOnlyRecoveryContext = isPlanningOnlyRecoveryContextSnapshot;

  function requestsCheapIssueAssigneeModelProfile(input: { assigneeAdapterOverrides?: unknown }) {
    const overrides = input.assigneeAdapterOverrides;
    return !!overrides &&
      typeof overrides === "object" &&
      !Array.isArray(overrides) &&
      (overrides as Record<string, unknown>).modelProfile === "cheap";
  }

  async function loadActorRunContext(req: Request, companyId: string) {
    if (req.actor.type !== "agent") return null;
    const runId = req.actor.runId?.trim();
    if (!runId) return null;
    const run = await db
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    if (!run || run.companyId !== companyId || run.agentId !== req.actor.agentId) return null;
    return run;
  }

  // PEN-3275: `recoveryRunWriteClassNotice` (`services/recovery/model-profile-hint.ts`) RESTATES
  // this verdict in prose, in the wake prompt, before the agent plans. Change the condition here
  // and that sentence silently becomes a lie — which is how round 6 shipped a notice claiming a
  // flat refusal for a guard BLO-34683 had already made conditional. Update both together.
  async function assertCheapRecoveryIssueAssigneeProfileAllowed(
    req: Request,
    res: Response,
    issue: { id?: string; companyId: string },
    input: { assigneeAdapterOverrides?: unknown },
  ) {
    if (!requestsCheapIssueAssigneeModelProfile(input)) return true;
    const run = await loadActorRunContext(req, issue.companyId);
    if (!run || !isStatusOnlyCheapRecoveryContext(run.contextSnapshot)) return true;

    res.status(403).json({
      error: "Cheap status-only recovery runs cannot assign downstream issue work to the cheap model profile",
      details: {
        issueId: issue.id ?? null,
        runId: run.id,
        modelProfile: "cheap",
        recoveryIntent: "status_only",
        // BLO-34683: the shared guidance ends "take the allowed write named in this response",
        // and of its four sharers this is the only one whose `error` names no exit — the other
        // three carry `allowedDocumentKey`/`allowedApprovalType`. Without this key the one
        // refusal the caller could clear IN the refused run is the one sent looking for a key
        // that is not in the payload. `requestsCheapIssueAssigneeModelProfile` tests exactly
        // one thing, so the allowed form is exactly the same write minus that override.
        allowedWrite: 'the same request without `assigneeAdapterOverrides.modelProfile: "cheap"`',
        resumeRequiresNormalModel: true,
        ...STATUS_ONLY_RECOVERY_RESUME_GUIDANCE,
      },
    });
    if (issue.id) {
      await recordDeniedIssueWrite(req, { id: issue.id, companyId: issue.companyId }, "issue:mutate", {
        reason: "deny_cheap_recovery_profile",
        responseStatus: responseStatusForDeniedWrite(res, 403),
      });
    }
    return false;
  }

  /**
   * Refuse monitor *arming* by a status-only recovery run (BLO-32774).
   *
   * A monitor fire declares `normal_model`, so `mergeCoalescedContextSnapshot`
   * (BLO-32634 / #1718) correctly drops the recovery guard for it — the fire
   * could not otherwise perform the write it was armed for. The residual closed
   * here is *who may schedule that fire*: on a `stranded_assigned_issue`
   * recovery the guarded agent IS the assignee, so it cleared the assignee
   * early-return and could arm a monitor on its own issue, buying itself an
   * unguarded normal-model run while its recovery action stayed `active` and
   * un-dispositioned.
   *
   * The block belongs at the arming gate and NOT at the coalesce: a monitor
   * armed earlier by a normal-model run must still fire and still drop the
   * guard once a recovery action appears. Keying on the *arming* run rather
   * than on fire time is what keeps BLO-32634's case working.
   *
   * `loadActorRunContext` returns null for non-agent actors, so this
   * self-limits to agents and cannot affect board or user callers.
   *
   * BLO-34683: run class alone is NOT the condition. The harm above needs a
   * live recovery action to escape from — but `isStatusOnlyCheapRecoveryContext`
   * reads only `contextSnapshot`, and the monitor-CLEAR path stamps its own
   * repair wake status-only too (`heartbeat.ts`, `reason: issue_monitor_recovery`,
   * unconditional). So the one run dispatched to fix a cleared monitor was the
   * one run forbidden to re-arm it: the platform removed the wake path and then
   * refused the repair, which on an `in_review`/`blocked` row whose only path
   * was that monitor is the BLO-27553 permanent strand. Observed live on
   * BLO-19124, an issue that has never held a recovery action at all.
   *
   * So test the containment, not the provenance. This cannot be self-lifted:
   * clearing the action requires a recorded disposition, which is the intended
   * exit. Deliberately NOT keyed on `wakeReason === "issue_monitor_recovery"` —
   * that is a string standing in for the condition, and it would exempt the
   * wake class forever rather than only while nothing is containing it.
   *
   * Refusing while the action is `escalated` is NOT itself the BLO-27553 shape,
   * though it looks like it: `issue-recovery-actions.ts` documents that an
   * escalated action "does NOT wake anyone", so the issue is left with neither a
   * monitor nor a waking action. What keeps that safe is that the live run being
   * refused here is itself the wake — its own disposition write clears the action
   * and restores arming, and that write is a status-only run's one allowed
   * deliverable (BLO-25868). The row is only unreachable if this run declines to
   * dispose of it, which is the case the handoff detector already escalates.
   *
   * PEN-3275: `recoveryRunWriteClassNotice` (`services/recovery/model-profile-hint.ts`) RESTATES
   * this verdict in the wake prompt. This is the guard that proved the hazard — the BLO-34683
   * change above made the refusal conditional, the notice kept saying "arming issue monitors"
   * flatly, and the run dispatched to repair a cleared monitor read the notice and declined the
   * arm this guard would have permitted. The notice now names the CONDITION; if that condition
   * changes again, change the sentence in the same edit.
   */
  async function assertMonitorArmingAllowedByRunContext(
    req: Request,
    companyId: string,
    issue: { id?: string | null },
  ) {
    const run = await loadActorRunContext(req, companyId);
    if (!run || !isStatusOnlyCheapRecoveryContext(run.contextSnapshot)) return;

    // Containment is a property of the RUN, not of the row being patched, so
    // BOTH scopes are consulted. Probing only the target would relocate the
    // escape one issue sideways rather than close it: this gate runs BEFORE the
    // assignee early-return below, and that early-return is a plain
    // `agentId === issue.assigneeAgentId` with no run scoping — so this check is
    // the only thing between a status-only run and any issue it is assignee of.
    // A run contained by an active action on issue A could then arm a monitor on
    // some other assigned issue B holding none, and collect exactly the
    // unguarded normal-model wake BLO-32774 denies. `resumeRequiresNormalModel`
    // is a property of the run; B's empty action list is not evidence about it.
    // Every sibling guard here (`assertCheapRecoveryIssueAssigneeProfileAllowed`,
    // `assertDeliverableMutationAllowedByRunContext`) keys on the run alone.
    //
    // EITHER scope being unresolvable FAILS CLOSED, and must keep doing so. A
    // null `issue.id` is the creation routes, which mint the id after this gate
    // — precisely the escape a contained run would use: create a fresh issue
    // naming itself assignee, arm a monitor on it, collect an unguarded run. An
    // unresolvable scope is not evidence of no containment. Note this can only
    // ever *widen* permission relative to the unconditional refusal it replaces,
    // and only for a run provably holding no containment on either side.
    //
    // BOTH stamped scope fields are read, because `contextSnapshot.issueId` alone
    // is the WRONG scope for every class that actually holds an action. The
    // action is keyed on the source issue — `upsertSourceScoped({ sourceIssueId:
    // input.issue.id })`, and `listActiveForIssues` filters on that column — while
    // the wake stamps `issueId: recovery.id` and `sourceIssueId: input.issue.id`
    // side by side (`recovery/service.ts`, `stranded_assigned_issue` and both
    // stale-run evaluation sites). `recovery.id` is a freshly minted recovery
    // issue that never holds an action, so an `issueId`-only probe returns empty
    // for exactly the class this gate's doc comment is written about, and the
    // sideways escape stays open.
    //
    // At least ONE field, not both: `issue_monitor_recovery` (`heartbeat.ts`)
    // stamps `issueId` and no `sourceIssueId` at all, so requiring both would
    // fail closed on the very wake BLO-34683 exists to unblock.
    //
    // Reading BOTH also survives a coalesce, which the stamping argument alone
    // does not cover: `mergeCoalescedContextSnapshot` is `{...existing,
    // ...incoming}`, and it drops the guard block only when the incoming wake
    // DECLARES a run class — so a wake silent about run class inherits the guard
    // tuple while its own `issueId` overwrites the stamped one. Neither scope
    // field is in `RECOVERY_GUARD_CONTEXT_KEYS`, so on that path `sourceIssueId`
    // is the field that survives and keeps containment visible. Do not
    // "simplify" this to one field on the grounds that one stamp site supplies
    // only one.
    const runContext = readObject(run.contextSnapshot);
    const runScopeIssueIds = [runContext.issueId, runContext.sourceIssueId]
      .map(readNonEmptyString)
      .filter((id): id is string => id !== null);
    // Empty ⟺ the gate refused on an unresolvable scope rather than on real
    // containment. Carried into the 403 so the refused run is told which row to
    // dispose of instead of being asked to guess which branch it hit.
    let containingIssueIds: string[] = [];
    if (issue.id && runScopeIssueIds.length > 0) {
      const scopes = [...new Set([issue.id, ...runScopeIssueIds])];
      const active = await recoveryActionsSvc.listActiveForIssues(companyId, scopes);
      if (active.size === 0) return;
      containingIssueIds = [...active.keys()];
    }

    // Same shape as `assertCheapRecoveryIssueAssigneeProfileAllowed`: the
    // refusal is unconditional and single-point, the audit row is best-effort
    // and only where a persisted issue exists. Sites that mint the issue id
    // *after* this gate runs have nothing to record against; they still refuse.
    // Recorded before the throw, since the throw exits.
    //
    // `responseStatus` is the 403 literal rather than
    // `responseStatusForDeniedWrite(res, 403)`: this gate throws instead of
    // responding, so `res.statusCode` is still 200 here and the helper would
    // return the same fallback — threading `res` through five call sites would
    // buy nothing.
    if (issue.id) {
      await recordDeniedIssueWrite(req, { id: issue.id, companyId }, "issue:mutate", {
        reason: "deny_status_only_recovery_monitor_arm",
        responseStatus: 403,
      });
    }
    throw forbidden(
      "Cheap status-only recovery runs cannot arm issue monitors",
      {
        issueId: issue.id ?? null,
        runId: run.id,
        modelProfile: "cheap",
        recoveryIntent: "status_only",
        resumeRequiresNormalModel: true,
        ...statusOnlyMonitorArmResumeGuidance(containingIssueIds),
      },
    );
  }

  async function assertCanManageIssueMonitor(
    accessSvc: ReturnType<typeof accessService>,
    req: Request,
    companyId: string,
    issue: {
      id?: string | null;
      assigneeAgentId?: string | null;
      checkoutRunId?: string | null;
      executionRunId?: string | null;
    },
    monitorChanged: boolean,
    options: {
      // Set only by `PATCH /issues/:id`, and only once
      // `assertAgentIssueMutationAllowed` has already allowed this mutation via
      // `allow_productivity_review_grant` (BLO-19723). See the call site.
      productivityReviewOwnerAuthorized?: boolean;
      managerMonitorRearmAuthorized?: boolean;
      // BLO-32774. `monitorChanged` is also true for *clears*, and the
      // run-class refusal below must not fire on those: clearing removes a wake
      // path rather than buying an unguarded run, and refusing it would strand
      // an issue whose stale monitor a status-only run is tidying up. Only
      // `PATCH /issues/:id` conflates the two, so only it sets this flag.
      // `undefined` means "treat as arming", so the routes that are already
      // arm-specific keep strict behaviour unedited — fail-closed by default.
      monitorArmed?: boolean;
    } = {},
  ) {
    if (!monitorChanged) return;
    if (req.actor.type === "board") return;
    const runtimeDecision = await accessSvc.decide({
      actor: req.actor,
      action: "runtime:manage",
      resource: { type: "company", companyId },
    });
    if (!runtimeDecision.allowed) {
      throw forbidden(runtimeDecision.explanation, authorizationDeniedDetails(runtimeDecision));
    }
    // BLO-32774: checked BEFORE the relation early-returns, and deliberately
    // independent of which relation would have admitted the actor. A manager or
    // a productivity-review owner whose own run is status-only is buying itself
    // an unguarded run just as much as the assignee is. That is what makes this
    // one check rather than four — and what keeps a new arming route from
    // missing it.
    if (options.monitorArmed !== false) {
      await assertMonitorArmingAllowedByRunContext(req, companyId, issue);
    }
    if (req.actor.type === "agent" && req.actor.agentId && req.actor.agentId === issue.assigneeAgentId) return;
    if (req.actor.type === "agent" && req.actor.agentId && isCurrentIssueExecutionRun(req, issue)) return;
    // BLO-19723: this guard is a *second* gate, independent of the authorization
    // boundary. #853 (BLO-19094) taught `authorization.ts` that an open
    // productivity review grants its owner `issue:mutate` on the source issue,
    // but this check never consults grants — it tests the assignee relation
    // directly. So a reviewer cleared the boundary and then bounced off here,
    // and re-arming a wedged monitor is the single remedy that actually resumes
    // stalled work. Observed live on 2026-08-01 (BLO-20426): after #853 shipped,
    // the denial changed from `deny_missing_grant` to this guard's message,
    // which is what localized the residual gap to this function.
    //
    // Deliberately narrow, mirroring #853:
    //   * opt-in per route — only `PATCH /issues/:id` passes the flag, so
    //     monitor writes folded into issue *creation*
    //     (`POST /companies/:companyId/issues`, `POST /issues/:id/children`,
    //     `POST /issues/:id/accepted-plan-decompositions`) and the forced wake
    //     `POST /issues/:id/monitor/check-now` stay closed to a reviewer.
    //   * derived, not re-queried — the caller may only set this after
    //     `assertAgentIssueMutationAllowed` returned `allow_productivity_review_grant`,
    //     so the grant predicate (open review, agent-scoped, relation-scoped,
    //     server-stamped `originId`) stays in exactly one place.
    //   * still behind `runtime:manage` above — the review grant substitutes for
    //     the assignee *relation*, not for the runtime capability.
    if (options.productivityReviewOwnerAuthorized) return;
    if (options.managerMonitorRearmAuthorized) return;
    throw forbidden(
      "Only the assignee agent or a board user can manage issue monitors",
      {
        issueAssigneeAgentId: issue.assigneeAgentId ?? null,
        actorAgentId: req.actor.type === "agent" ? req.actor.agentId ?? null : null,
        // AC #2 (BLO-19723): say which relations satisfy this gate rather than
        // returning a bare 403, so a reviewer that lands here knows the review
        // grant is honoured on `PATCH /issues/:id` and nowhere else.
        allowedRelations: [
          "board user",
          "the issue's assignee agent",
          "the agent holding the issue's current execution run",
          "the owner of an open productivity review of this issue (PATCH /issues/:id only)",
          "a manager in the assignee's reporting chain re-arming a triggered monitor (PATCH /issues/:id only)",
        ],
      },
    );
  }

  /**
   * Gate deliverable-shaped writes on the actor's recovery run class.
   *
   * `documentKey` is consulted ONLY for `mutationKind: "document"`, and only to
   * carve out the status-adjudication key for status-only runs (BLO-25868).
   * Callers that cannot name a key pass nothing and get the strict behaviour, so
   * omitting it can never widen the gate.
   */
  async function assertDeliverableMutationAllowedByRunContext(
    req: Request,
    res: Response,
    issue: { id: string; companyId: string },
    mutationKind: "document" | "deliverable" | "annotation" = "deliverable",
    documentKey?: string,
  ) {
    const run = await loadActorRunContext(req, issue.companyId);
    if (!run) return true;
    const statusOnly = isStatusOnlyCheapRecoveryContext(run.contextSnapshot);
    const planningOnly = isPlanningOnlyRecoveryContext(run.contextSnapshot);
    // A status-only run may record its verdict, and only its verdict. Without
    // this the done gate's 422 (`no_execution_run_and_no_pr_evidence`) and this
    // 403 were both reachable for the same actor on the same issue, demanding a
    // durable artifact while forbidding the only call that produces one — a
    // deadlock no re-wake could clear. Narrow by construction: one exact key, on
    // the upsert route alone, so plans, other document keys, annotations and
    // work products stay barred.
    const writesStatusAdjudication = mutationKind === "document" &&
      documentKey === ISSUE_STATUS_ADJUDICATION_DOCUMENT_KEY;
    if (statusOnly && writesStatusAdjudication) return true;
    if (!statusOnly && (!planningOnly || mutationKind === "document")) return true;

    // BLO-23197: record the refusal on the run row so the successful-run-handoff
    // detector can escalate the corrective wake off this lane. `details` below
    // already names the remedy (`resumeRequiresNormalModel: true`), but it lives
    // only in an HTTP response nobody re-reads, so `decideSuccessfulRunHandoff`
    // was left inferring the lane from `issues.workMode` — a proxy that reads
    // `standard` in exactly the deadlocking case and queues another status-only
    // wake into the identical 403.
    //
    // PEN-3275: the wake prompt now ANNOUNCES this refusal before the agent
    // plans, which means a compliant agent would never reach this stamp — the
    // announcement would silently disable the escalation. So
    // `recoveryRunWriteClassNotice` tells the reader to attempt the write
    // anyway, naming it as the escalation channel. That sentence and this stamp
    // are one mechanism: removing either leaves the other inert, and nothing
    // fails when it happens.
    //
    // Documents only: the escalation target is `planning_only`, which permits
    // document updates but still bars deliverables and annotations, so a refused
    // deliverable write would be escalated onto a lane that still cannot perform
    // it. Deliberately NOT routed through `recordDeniedIssueWrite` like the
    // sibling guards — that log's aggregate cap and repeat dedupe both drop
    // records silently, so a signal read from it would go quiet under repeated
    // denials, which is the very load that produces the deadlock.
    //
    // Best-effort by design: the 403 is the contract of this function and must
    // be delivered even if the stamp fails, so a failure is logged and
    // swallowed rather than surfacing as a 500. Unlike the activity-log cap this
    // replaces, the drop is uncorrelated with denial volume — re-refusals
    // re-stamp the same row by primary key — so it degrades on genuine database
    // failure only, and says so in the log.
    //
    // On the co-written `updatedAt`: deliberately NOT justified by enumerating
    // today's readers, because such a list is wrong the moment one is added.
    //
    // What carries the weight is that a mid-run bump is not a new class of event
    // on this row. The column has no `$onUpdate`, and ~50 sites in
    // `heartbeat.ts` bump it explicitly across a run's life, so every reader of
    // it already has to tolerate one landing at an arbitrary mid-run instant —
    // this stamp included.
    //
    // Supporting only, and deliberately not the load-bearing half: the row's
    // eventual state is unaffected, because every terminal path writes a
    // strictly later `updatedAt` through `setRunStatus` — normal completion and
    // the reaper's `process_lost` finalize alike, so this holds even for a run
    // that dies immediately after stamping. That argument is about the eventual
    // state ONLY. Inside the live window between the stamp and the finalize the
    // row is genuinely fresher than it would otherwise have been, so a reader
    // shaped as "`updatedAt` older than N ⇒ abandoned" that samples in that
    // window has its verdict postponed by exactly that interval, and the later
    // finalize cannot retroactively correct a read already taken. Only the
    // bump-tolerance argument above covers that reader; do not lean on this one.
    if (statusOnly && mutationKind === "document") {
      try {
        await db
          .update(heartbeatRuns)
          .set({ statusOnlyDocumentWriteRefusedAt: new Date(), updatedAt: new Date() })
          .where(eq(heartbeatRuns.id, run.id));
      } catch (err) {
        // `documentKey` is absent on the revision-restore route, which passes
        // `"document"` with no key so it gets the strict gate (see this
        // function's doc comment). Log the request line too, or a restore
        // refusal and an upsert refusal are indistinguishable in production —
        // both would read `documentKey: undefined`.
        //
        // `urlForLog`, not a raw `req.originalUrl`: this is an issues route, so
        // the scrub is the identity here today and nothing is lost. The point
        // is that "a URL safe to log" has ONE definition (PEN-2996) — this was
        // the last log site outside it, so the next entry added to
        // `UNLOGGABLE_REQUEST_BODY_PATHS` needs no re-audit of this file.
        logger.warn(
          { err, runId: run.id, issueId: issue.id, documentKey, method: req.method, url: urlForLog(req.originalUrl) },
          "status_only_document_write_refusal_stamp_failed",
        );
      }
    }

    res.status(403).json({
      error: planningOnly
        ? "Planning-only recovery runs can update issue documents but cannot create or modify annotations or deliverable artifacts"
        : "Cheap status-only recovery runs cannot update issue documents, plans, or deliverable artifacts. " +
          `To record a status conclusion and close, PUT /api/issues/:id/documents/${ISSUE_STATUS_ADJUDICATION_DOCUMENT_KEY} ` +
          "with the verdict and the evidence it rests on; producing the deliverable itself needs a normal-model run.",
      details: {
        issueId: issue.id,
        runId: run.id,
        ...(statusOnly
          ? {
            modelProfile: "cheap",
            allowedDocumentKey: ISSUE_STATUS_ADJUDICATION_DOCUMENT_KEY,
            ...STATUS_ONLY_RECOVERY_RESUME_GUIDANCE,
          }
          : {}),
        recoveryIntent: planningOnly ? "planning_only" : "status_only",
        resumeRequiresNormalModel: statusOnly,
      },
    });
    return false;
  }

  // PEN-3275: `recoveryRunWriteClassNotice` (`services/recovery/model-profile-hint.ts`) RESTATES
  // this verdict in the wake prompt, including the `request_board_approval` carve-out and its
  // link-set exclusivity. Change what is admitted here and update that sentence in the same edit.
  async function assertApprovalMutationAllowedByRunContext(
    req: Request,
    res: Response,
    issue: { id: string; companyId: string },
  ) {
    const run = await loadActorRunContext(req, issue.companyId);
    if (!run) return true;
    const statusOnly = isStatusOnlyCheapRecoveryContext(run.contextSnapshot);
    const planningOnly = isPlanningOnlyRecoveryContext(run.contextSnapshot);
    if (!statusOnly && !planningOnly) return true;

    res.status(403).json({
      error:
        planningOnly
          ? "Planning-only recovery runs cannot link or unlink approvals"
          // PEN-3275: the redirect is only offered when the guard would actually admit it.
          // `approvals.ts` refuses the create when the run context carries no source issue, so on
          // an issueless status-only run the old unconditional phrasing sent a refused caller
          // straight into a second refusal.
          : statusOnlyEscalationSourceIssueId(run.contextSnapshot)
            ? "Cheap status-only recovery runs cannot link or unlink approvals; to escalate from this run, " +
              "create a `request_board_approval` with the run context's source issue in `issueIds` instead"
            : "Cheap status-only recovery runs cannot link or unlink approvals, and this run context " +
              "carries no source issue, so it cannot file a `request_board_approval` either; record a " +
              "status disposition instead",
      details: {
        issueId: issue.id,
        runId: run.id,
        ...(statusOnly
          ? {
            modelProfile: "cheap",
            allowedApprovalType: "request_board_approval",
            ...STATUS_ONLY_RECOVERY_RESUME_GUIDANCE,
          }
          : {}),
        recoveryIntent: planningOnly ? "planning_only" : "status_only",
        resumeRequiresNormalModel: statusOnly,
      },
    });
    return false;
  }

  async function loadWorkProductRunAttribution(runId: string) {
    return await db
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        agentCompanyId: agents.companyId,
      })
      .from(heartbeatRuns)
      .innerJoin(agents, eq(heartbeatRuns.agentId, agents.id))
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
  }

  async function resolveWorkProductCreatedByRunId(
    req: Request,
    res: Response,
    companyId: string,
    input: { createdByRunId?: string | null },
    mode: "create" | "update",
  ): Promise<string | null | undefined> {
    const hasCreatedByRunId = Object.prototype.hasOwnProperty.call(input, "createdByRunId");
    if (mode === "update" && !hasCreatedByRunId) return undefined;

    const requestedRunId = input.createdByRunId ?? null;
    if (req.actor.type === "agent") {
      const actorRunId = req.actor.runId?.trim() || null;
      if (requestedRunId && requestedRunId !== actorRunId) {
        res.status(403).json({ error: "createdByRunId must match the authenticated agent run" });
        return undefined;
      }
      if (!actorRunId) return requestedRunId;
      const run = await loadWorkProductRunAttribution(actorRunId);
      if (!run || run.companyId !== companyId || run.agentCompanyId !== companyId || run.agentId !== req.actor.agentId) {
        res.status(403).json({ error: "createdByRunId is not valid for this work product actor" });
        return undefined;
      }
      return actorRunId;
    }

    if (!requestedRunId) return null;
    const run = await loadWorkProductRunAttribution(requestedRunId);
    if (!run || run.companyId !== companyId || run.agentCompanyId !== companyId) {
      res.status(403).json({ error: "createdByRunId is not valid for this company" });
      return undefined;
    }
    return requestedRunId;
  }

  function assertStructuredCommentFieldsAllowed(
    req: Request,
    res: Response,
    input: { presentation?: unknown; metadata?: unknown },
  ) {
    const hasStructuredFields = input.presentation !== undefined || input.metadata !== undefined;
    if (!hasStructuredFields) return true;
    if (req.actor.type === "board") return true;
    res.status(403).json({
      error: "Only board users may set structured comment presentation or metadata",
      details: {
        securityPrinciples: ["Least Privilege", "Secure Defaults", "Complete Mediation"],
      },
    });
    return false;
  }

  async function assertExplicitResumeIntentAllowed(
    req: Request,
    res: Response,
    issue: { id: string; companyId: string; status: string; assigneeAgentId: string | null },
  ) {
    if (await assertLowTrustControlPlaneDenied(req, res, issue.companyId, issue)) {
      await recordDeniedIssueWrite(req, issue, "issue:mutate", {
        reason: "deny_low_trust_control_plane",
        responseStatus: responseStatusForDeniedWrite(res, 403),
      });
      return false;
    }

    if (issue.status === "cancelled") {
      res.status(409).json({
        error:
          "Cancelled issues can only be restored by a board user via direct status PATCH (PATCH /api/issues/:id with status:\"todo\"). Agents requesting restoration should file a recovery issue assigned to a board user with the rationale.",
        details: {
          issueId: issue.id,
          status: issue.status,
        },
      });
      await recordDeniedIssueWrite(req, issue, "issue:mutate", {
        reason: "deny_resume_policy",
        responseStatus: responseStatusForDeniedWrite(res, 409),
      });
      return false;
    }

    if (!isExplicitResumeCapableStatus(issue.status)) {
      res.status(409).json({
        error: "Issue is not resumable through comment follow-up intent",
        details: { issueId: issue.id, status: issue.status },
      });
      await recordDeniedIssueWrite(req, issue, "issue:mutate", {
        reason: "deny_resume_policy",
        responseStatus: responseStatusForDeniedWrite(res, 409),
      });
      return false;
    }

    const activePauseHold = await treeControlSvc.getActivePauseHoldGate(issue.companyId, issue.id);
    if (activePauseHold) {
      res.status(409).json({
        error: "Issue follow-up blocked by active subtree pause hold",
        details: {
          issueId: issue.id,
          holdId: activePauseHold.holdId,
          rootIssueId: activePauseHold.rootIssueId,
          mode: activePauseHold.mode,
        },
      });
      await recordDeniedIssueWrite(req, issue, "issue:mutate", {
        reason: "deny_resume_policy",
        responseStatus: responseStatusForDeniedWrite(res, 409),
      });
      return false;
    }

    if (issue.status === "blocked") {
      const readiness = await svc.getDependencyReadiness(issue.id);
      if (readiness.unresolvedBlockerCount > 0) {
        res.status(409).json({
          error: "Issue follow-up blocked by unresolved blockers",
          details: {
            issueId: issue.id,
            unresolvedBlockerIssueIds: readiness.unresolvedBlockerIssueIds,
          },
        });
        await recordDeniedIssueWrite(req, issue, "issue:mutate", {
          reason: "deny_resume_policy",
          responseStatus: responseStatusForDeniedWrite(res, 409),
        });
        return false;
      }
    }

    if (req.actor.type !== "agent") return true;

    const actorAgentId = req.actor.agentId;
    if (!actorAgentId) {
      res.status(403).json({ error: "Agent authentication required" });
      await recordDeniedIssueWrite(req, issue, "issue:mutate", {
        reason: "deny_resume_policy",
        responseStatus: responseStatusForDeniedWrite(res, 403),
      });
      return false;
    }
    if (!issue.assigneeAgentId) {
      res.status(409).json({
        error: "Issue follow-up requires an assigned agent",
        details: { issueId: issue.id, actorAgentId },
      });
      await recordDeniedIssueWrite(req, issue, "issue:mutate", {
        reason: "deny_resume_policy",
        responseStatus: responseStatusForDeniedWrite(res, 409),
      });
      return false;
    }
    if (issue.assigneeAgentId === actorAgentId) return true;
    if (await hasActiveCheckoutManagementOverride(actorAgentId, issue.companyId, issue.assigneeAgentId)) {
      return true;
    }

    res.status(403).json({
      error: "Agent cannot request follow-up for another agent's issue",
      details: {
        issueId: issue.id,
        assigneeAgentId: issue.assigneeAgentId,
        actorAgentId,
      },
    });
    await recordDeniedIssueWrite(req, issue, "issue:mutate", {
      reason: "deny_resume_policy",
      responseStatus: responseStatusForDeniedWrite(res, 403),
    });
    return false;
  }

  async function assertRecoveryActionAuthority(
    req: Request,
    res: Response,
    issue: { id: string; companyId: string; assigneeAgentId: string | null },
    activeRecoveryAction: Awaited<ReturnType<typeof recoveryActionsSvc.getActiveForIssue>>,
    input: { source: "issue_update" | "recovery_action_resolution" },
  ) {
    if (req.actor.type !== "agent") return true;
    if (!activeRecoveryAction) return true;

    const actorAgentId = req.actor.agentId;
    if (!actorAgentId) {
      res.status(403).json({ error: "Agent authentication required" });
      return false;
    }
    if (issue.assigneeAgentId === actorAgentId) return true;
    if (
      issue.assigneeAgentId &&
      await hasActiveCheckoutManagementOverride(actorAgentId, issue.companyId, issue.assigneeAgentId)
    ) {
      return true;
    }
    if (activeRecoveryAction.ownerAgentId === actorAgentId) return true;
    if (
      activeRecoveryAction.ownerAgentId &&
      await hasActiveCheckoutManagementOverride(actorAgentId, issue.companyId, activeRecoveryAction.ownerAgentId)
    ) {
      return true;
    }

    res.status(403).json({
      error: "Agent cannot resolve another owner's recovery action",
      details: {
        issueId: issue.id,
        recoveryActionId: activeRecoveryAction.id,
        actorAgentId,
        assigneeAgentId: issue.assigneeAgentId,
        recoveryOwnerAgentId: activeRecoveryAction.ownerAgentId,
        source: input.source,
        securityPrinciples: ["Least Privilege", "Complete Mediation", "Secure Defaults"],
      },
    });
    return false;
  }

  async function resolveActiveIssueRun(issue: {
    id: string;
    assigneeAgentId: string | null;
    executionRunId?: string | null;
  }) {
    let runToInterrupt = issue.executionRunId ? await heartbeat.getRun(issue.executionRunId) : null;

    if ((!runToInterrupt || runToInterrupt.status !== "running") && issue.assigneeAgentId) {
      const activeRun = await heartbeat.getActiveRunForAgent(issue.assigneeAgentId);
      const activeIssueId =
        activeRun &&
        activeRun.contextSnapshot &&
        typeof activeRun.contextSnapshot === "object" &&
        typeof (activeRun.contextSnapshot as Record<string, unknown>).issueId === "string"
          ? ((activeRun.contextSnapshot as Record<string, unknown>).issueId as string)
          : null;
      if (activeRun && activeRun.status === "running" && activeIssueId === issue.id) {
        runToInterrupt = activeRun;
      }
    }

    return runToInterrupt?.status === "running" ? runToInterrupt : null;
  }

  function operatorInterruptCancelOptions(input: { issueId: string; actor: ReturnType<typeof getActorInfo> }) {
    return {
      errorCode: "operator_interrupted",
      resultJson: {
        operatorInterrupted: true,
        interruptionSource: "issue_comment_interrupt",
        interruptedIssueId: input.issueId,
        interruptedByActorType: input.actor.actorType,
        interruptedByActorId: input.actor.actorId,
      },
      eventMessage: "run interrupted by board comment",
      eventPayload: {
        issueId: input.issueId,
        source: "issue_comment_interrupt",
        interruptedByActorType: input.actor.actorType,
        interruptedByActorId: input.actor.actorId,
      },
    };
  }

  async function normalizeIssueAssigneeAgentReference(
    companyId: string,
    rawAssigneeAgentId: string | null | undefined,
  ) {
    if (rawAssigneeAgentId === undefined || rawAssigneeAgentId === null) {
      return rawAssigneeAgentId;
    }

    const raw = rawAssigneeAgentId.trim();
    if (raw.length === 0) {
      return rawAssigneeAgentId;
    }

    const resolved = await agentsSvc.resolveByReference(companyId, raw);
    if (resolved.ambiguous) {
      throw conflict("Agent shortname is ambiguous in this company. Use the agent ID.");
    }
    if (!resolved.agent) {
      throw notFound("Agent not found");
    }
    if (resolved.agent.status === "pending_approval") {
      throw conflict("Cannot assign work to pending approval agents");
    }
    if (resolved.agent.status === "terminated") {
      throw conflict("Cannot assign work to terminated agents");
    }
    if (resolved.agent.orgChainHealth?.status === "invalid_org_chain") {
      throw conflict(
        resolved.agent.orgChainHealth?.repairGuidance ??
          "Cannot assign work to agents with invalid org chains",
      );
    }
    return resolved.agent.id;
  }
  function toValidTimestamp(value: Date | string | null | undefined) {
    if (!value) return null;
    const timestamp = value instanceof Date ? value.getTime() : new Date(value).getTime();
    return Number.isFinite(timestamp) ? timestamp : null;
  }

  function isQueuedIssueCommentForActiveRun(params: {
    comment: {
      authorAgentId?: string | null;
      createdAt?: Date | string | null;
    };
    activeRun: {
      agentId?: string | null;
      startedAt?: Date | string | null;
      createdAt?: Date | string | null;
    };
  }) {
    const activeRunStartedAtMs =
      toValidTimestamp(params.activeRun.startedAt) ?? toValidTimestamp(params.activeRun.createdAt);
    const commentCreatedAtMs = toValidTimestamp(params.comment.createdAt);

    if (activeRunStartedAtMs === null || commentCreatedAtMs === null) return false;
    if (params.comment.authorAgentId && params.comment.authorAgentId === params.activeRun.agentId) return false;
    return commentCreatedAtMs >= activeRunStartedAtMs;
  }
  async function getClosedIssueExecutionWorkspace(issue: { executionWorkspaceId?: string | null }) {
    if (!issue.executionWorkspaceId) return null;
    const workspace = await executionWorkspacesSvc.getById(issue.executionWorkspaceId);
    if (!workspace || !isClosedIsolatedExecutionWorkspace(workspace)) return null;
    return workspace;
  }

  function respondClosedIssueExecutionWorkspace(
    res: Response,
    workspace: ExecutionWorkspaceIdentity,
  ) {
    res.status(409).json({
      error: getClosedIsolatedExecutionWorkspaceMessage(workspace),
      // The parameter type promises five fields, but every caller passes the full row returned by
      // `executionWorkspacesSvc.getById` (a bare `db.select()` fed through `toExecutionWorkspace`,
      // which sets `workspaceRuntime`). TypeScript does not strip excess properties at runtime, so
      // `executionWorkspace: workspace` served the operator-authored `workspaceRuntime` on this 409
      // — the same material `publicExecutionWorkspace` exists to withhold. The narrow declared type
      // is what hid it; perform the narrowing instead of declaring it.
      executionWorkspace: executionWorkspaceIdentity(workspace),
    });
  }

  async function destroyReusableSandboxLeasesForTerminalIssue(issue: {
    id: string;
    companyId: string;
    status: string;
    executionWorkspaceId?: string | null;
  }) {
    try {
      await environmentRuntime.destroyReusableSandboxLeases({
        companyId: issue.companyId,
        issueId: issue.id,
        executionWorkspaceId: issue.executionWorkspaceId ?? null,
        failureReason: `issue_terminal_${issue.status}`,
      });
    } catch (err) {
      logger.warn(
        { err, issueId: issue.id, executionWorkspaceId: issue.executionWorkspaceId ?? null },
        "failed to destroy reusable sandbox leases for terminal issue",
      );
    }
  }

  async function resolveIssueRouteId(rawId: string): Promise<string> {
    const identifier = normalizeIssueReferenceIdentifier(rawId);
    if (identifier) {
      const issue = await svc.getByIdentifier(identifier);
      if (issue) {
        return issue.id;
      }
    }
    return rawId;
  }

  async function resolveIssueProjectAndGoal(issue: {
    companyId: string;
    projectId: string | null;
    goalId: string | null;
  }) {
    const projectPromise = issue.projectId ? projectsSvc.getById(issue.projectId) : Promise.resolve(null);
    const getCompanyGoal = async (id: string) => {
      const goal = await goalsSvc.getById(id);
      return goal?.companyId === issue.companyId ? goal : null;
    };
    const directGoalPromise = issue.goalId ? getCompanyGoal(issue.goalId) : Promise.resolve(null);
    const [project, directGoal] = await Promise.all([projectPromise, directGoalPromise]);

    if (directGoal) {
      return { project, goal: directGoal };
    }

    for (const id of [project?.goalId, project?.goalIds[0]]) {
      const projectGoal = id ? await getCompanyGoal(id) : null;
      if (projectGoal) return { project, goal: projectGoal };
    }

    if (!issue.projectId) {
      const defaultGoal = await goalsSvc.getDefaultCompanyGoal(issue.companyId);
      return { project, goal: defaultGoal };
    }

    return { project, goal: null };
  }

  /**
   * PEN-2852 / PEN-2370 — `GET /issues/:id` is a THIRD exit for workspace runtime config, and the
   * one an agent reads most. The withholding boundary in `routes/workspace-response.ts` was wired
   * into `routes/execution-workspaces.ts` and `routes/projects.ts`; this module answers with the
   * same rows under different nouns (`project.workspaces[]`, `project.primaryWorkspace`,
   * `currentExecutionWorkspace`, `mentionedProjects[]`), so the entitlement has to be applied here
   * too or it is enforced on two of four doors.
   *
   * Applied by delegating to the same `public*` helpers rather than re-deriving the mask, so the
   * two exits cannot drift: `runtimeConfig` and `config` are derived views over `metadata`, and a
   * second implementation is how one of them ends up masked while the other is not.
   *
   * The compaction below already drops `metadata`, so the derived view is the only exit here — but
   * the helper is still the right place to ask, because it owns which keys count as derived.
   */
  function compactIssueProjectWorkspace(
    rawWorkspace: ProjectWorkspace | null | undefined,
    viewer: WorkspaceRuntimeViewer,
  ) {
    if (!rawWorkspace) return null;
    const workspace = publicProjectWorkspace(rawWorkspace, viewer);
    return {
      id: workspace.id,
      companyId: workspace.companyId,
      projectId: workspace.projectId,
      name: workspace.name,
      sourceType: workspace.sourceType,
      cwd: workspace.cwd,
      repoUrl: workspace.repoUrl,
      repoRef: workspace.repoRef,
      defaultRef: workspace.defaultRef,
      visibility: workspace.visibility,
      // PEN-3073: `ProjectWorkspaceRuntimeConfig` carries no command fields, but the ROW does —
      // these two are top-level columns, and both are operator-authored shell strings of the same
      // class as `config.provisionCommand` on the execution-workspace side. Reading the
      // execution/project asymmetry off the two runtime-config types alone misses them.
      setupCommand: viewer.revealRuntimeConfig
        ? workspace.setupCommand
        : maskWorkspaceRuntimeTextForRead(workspace.setupCommand),
      cleanupCommand: viewer.revealRuntimeConfig
        ? workspace.cleanupCommand
        : maskWorkspaceRuntimeTextForRead(workspace.cleanupCommand),
      remoteProvider: workspace.remoteProvider,
      remoteWorkspaceRef: workspace.remoteWorkspaceRef,
      sharedWorkspaceKey: workspace.sharedWorkspaceKey,
      // PEN-2846 (door #12b): the second `workspaceRuntime` exit in this file.
      // This projection is a withholding boundary too — it omits `metadata` and
      // `runtimeServices` off the row rather than spreading it — but
      // `runtimeConfig` is a *view onto that same omitted `metadata`*:
      // `services/projects.ts` derives it via
      // `readProjectWorkspaceRuntimeConfig(row.metadata)`, reading
      // `metadata.runtimeConfig`. So passing it through verbatim handed back a
      // slice of the column this projection drops.
      //
      // Only `workspaceRuntime` is open — an operator-authored
      // `Record<string, unknown>` (`ProjectWorkspaceRuntimeConfig`), the same type
      // and the same hazard as the execution-workspace side masked in
      // `compactIssueExecutionWorkspace` below. `desiredState` and `serviceStates`
      // are enum-validated on the way out of that reader, so they cross intact.
      //
      // Enumerated rather than spread so a field added to
      // `ProjectWorkspaceRuntimeConfig` later has to be considered here first.
      //
      // PEN-2852 composition (BLO-33407): the gate decides *whether* the value is
      // disclosed, the mask is a second layer that only survives if the gate
      // regresses. `publicProjectWorkspace` above has already set
      // `workspaceRuntime: null` for an unentitled viewer, so masking it would be a
      // no-op; the mask's entire live effect was on the *entitled* path, where
      // `workspace_runtime:read` exists for exactly this disclosure. Values cross
      // by design for an entitled reader — the runtime editors depend on it. The
      // same `viewer.revealRuntimeConfig` flag is re-read here rather than
      // re-derived, so if the `publicProjectWorkspace` call is ever dropped or
      // bypassed the mask still fires and only names and structure cross.
      runtimeConfig: workspace.runtimeConfig
        ? {
            workspaceRuntime: viewer.revealRuntimeConfig
              ? workspace.runtimeConfig.workspaceRuntime
              : maskWorkspaceRuntimeForRead(workspace.runtimeConfig.workspaceRuntime),
            desiredState: workspace.runtimeConfig.desiredState,
            serviceStates: workspace.runtimeConfig.serviceStates,
          }
        : null,
      // PEN-2852: the compensating existence flag. `workspace-response.ts` states callers keep
      // this regardless of entitlement, so it is not withheld — it lets a masked caller tell
      // "no runtime config" from "withheld". Composed with the PEN-2846 mask above per BLO-33407.
      hasWorkspaceRuntimeConfig: workspace.hasWorkspaceRuntimeConfig,
      isPrimary: workspace.isPrimary,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    };
  }

  /**
   * `managedByPlugin.defaultsJson` is masked by `publicProjectManagedByPlugin`
   * (`routes/workspace-response.ts`), which carries the full rationale for the walk it delegates to
   * and for why the mask is unconditional where the runtime-config exits around it are gated.
   *
   * PEN-3114 wrote that walk here, as a local `compactIssueManagedByPlugin`, because this projection
   * was the only exit known to reach the field. PEN-3210 (door #19) found five more — `publicProject`
   * serves the four project routes AND `mentionedProjects[]` on THIS response body, two keys below
   * this one — so it moved to the module they already share. This site now calls the same function
   * they do rather than holding a second copy of the walk.
   */

  function compactIssueProject(
    project: Awaited<ReturnType<typeof resolveIssueProjectAndGoal>>["project"],
    viewer: WorkspaceRuntimeViewer,
  ) {
    if (!project) return null;
    return {
      id: project.id,
      companyId: project.companyId,
      urlKey: project.urlKey,
      goalId: project.goalId,
      goalIds: project.goalIds,
      goals: project.goals,
      name: project.name,
      description: project.description,
      status: project.status,
      leadAgentId: project.leadAgentId,
      targetDate: project.targetDate,
      color: project.color,
      icon: project.icon,
      env: null,
      pauseReason: project.pauseReason,
      pausedAt: project.pausedAt,
      // PEN-3073: the project-level default for the same two objects the workspace rows carry
      // per-instance — `workspaceRuntime` (open operator record) and `workspaceStrategy` (the same
      // provision/teardown command strings). It is not a workspace row, so nothing in the PEN-2852
      // boundary reached it: this response served `currentExecutionWorkspace.config.workspaceRuntime`
      // masked and `project.executionWorkspacePolicy.workspaceRuntime` in the clear.
      executionWorkspacePolicy: publicProjectExecutionWorkspacePolicy(
        project.executionWorkspacePolicy ?? null,
        viewer,
      ),
      codebase: project.codebase,
      workspaces: (project.workspaces ?? []).map((workspace) =>
        compactIssueProjectWorkspace(workspace, viewer),
      ),
      primaryWorkspace: compactIssueProjectWorkspace(project.primaryWorkspace, viewer),
      managedByPlugin: publicProjectManagedByPlugin(project.managedByPlugin),
      taskCount: project.taskCount,
      budget: project.budget,
      archivedAt: project.archivedAt,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    };
  }

  function compactIssueRuntimeService(service: WorkspaceRuntimeService) {
    return {
      id: service.id,
      companyId: service.companyId,
      projectId: service.projectId,
      projectWorkspaceId: service.projectWorkspaceId,
      executionWorkspaceId: service.executionWorkspaceId,
      issueId: service.issueId,
      scopeType: service.scopeType,
      scopeId: service.scopeId,
      serviceName: service.serviceName,
      status: service.status,
      lifecycle: service.lifecycle,
      reuseKey: service.reuseKey,
      // `command`/`cwd` are the operator's own free text, copied onto this row
      // from the `workspaceRuntime` entry that `compactIssueExecutionWorkspace`
      // masks ~50 lines below. Emitting them here handed the same string back in
      // cleartext in the same response body (PEN-2854, door #14). `command` runs
      // through `sh -c`, so an inline `FOO_TOKEN=... npm run dev` is a normal
      // idiom; `cwd` discloses host paths.
      command: maskWorkspaceRuntimeTextForRead(service.command),
      cwd: maskWorkspaceRuntimeTextForRead(service.cwd),
      port: service.port,
      // `url` deliberately survives: `paperclipWaitForIssueWorkspaceService`
      // returns it to the caller, and it is a generated local address rather
      // than operator free text. `providerRef` is a pid.
      url: service.url,
      provider: service.provider,
      providerRef: service.providerRef,
      ownerAgentId: service.ownerAgentId,
      startedByRunId: service.startedByRunId,
      lastUsedAt: service.lastUsedAt,
      startedAt: service.startedAt,
      stoppedAt: service.stoppedAt,
      healthStatus: service.healthStatus,
      configIndex: service.configIndex ?? null,
    };
  }

  function compactIssueExecutionWorkspace(
    rawWorkspace: ExecutionWorkspace | null,
    viewer: WorkspaceRuntimeViewer,
  ) {
    if (!rawWorkspace) return null;
    const workspace = publicExecutionWorkspace(rawWorkspace, viewer);
    return {
      id: workspace.id,
      companyId: workspace.companyId,
      projectId: workspace.projectId,
      projectWorkspaceId: workspace.projectWorkspaceId,
      sourceIssueId: workspace.sourceIssueId,
      mode: workspace.mode,
      strategyType: workspace.strategyType,
      name: workspace.name,
      status: workspace.status,
      cwd: workspace.cwd,
      repoUrl: workspace.repoUrl,
      baseRef: workspace.baseRef,
      branchName: workspace.branchName,
      providerType: workspace.providerType,
      providerRef: workspace.providerRef,
      derivedFromExecutionWorkspaceId: workspace.derivedFromExecutionWorkspaceId,
      lastUsedAt: workspace.lastUsedAt,
      openedAt: workspace.openedAt,
      closedAt: workspace.closedAt,
      cleanupEligibleAt: workspace.cleanupEligibleAt,
      cleanupReason: workspace.cleanupReason,
      config: workspace.config
        ? {
            environmentId: workspace.config.environmentId,
            // PEN-3073: the three sibling scalars of `workspaceRuntime`, and the same class of
            // value — `provisionCommand` is executed as `bash -lc <string>`. Masked here on the
            // same composition rule as `workspaceRuntime` below (BLO-33407): the gate has already
            // decided, this layer only survives a gate regression. Note these are NOT redundant
            // with the gate for an entitled reader — values cross by design there, and the
            // workspace editor depends on it.
            provisionCommand: viewer.revealRuntimeConfig
              ? workspace.config.provisionCommand
              : maskWorkspaceRuntimeTextForRead(workspace.config.provisionCommand),
            teardownCommand: viewer.revealRuntimeConfig
              ? workspace.config.teardownCommand
              : maskWorkspaceRuntimeTextForRead(workspace.config.teardownCommand),
            cleanupCommand: viewer.revealRuntimeConfig
              ? workspace.config.cleanupCommand
              : maskWorkspaceRuntimeTextForRead(workspace.config.cleanupCommand),
            // PEN-2846 (door #12): `workspaceRuntime` is an open
            // `Record<string, unknown>` an operator authors by hand, and this
            // function is a withholding boundary — it enumerates its fields and
            // sets `metadata: null` rather than spreading the row. Passing the
            // runtime config through verbatim handed every operator-authored key
            // in a service definition to three MCP tools any same-company agent
            // holds.
            //
            // PEN-2852 composition (BLO-33407): the gate decides *whether* the
            // value is disclosed, the mask is a second layer that only survives if
            // the gate regresses. `publicExecutionWorkspace` above has already set
            // `workspaceRuntime: null` for an unentitled viewer — the agent class
            // this mask was written against — so masking it would be a no-op; the
            // mask's entire live effect was on the *entitled* path, where
            // `workspace_runtime:read` exists for exactly this disclosure. So: for
            // an unentitled reader, nothing crosses at all; for an entitled one,
            // values cross by design and the heartbeat-context runtime editors
            // depend on it. The same `viewer.revealRuntimeConfig` flag is re-read
            // here rather than re-derived, so if the `publicExecutionWorkspace`
            // call is ever dropped or bypassed the mask still fires and only names
            // and structure cross.
            workspaceRuntime: viewer.revealRuntimeConfig
              ? workspace.config.workspaceRuntime
              : maskWorkspaceRuntimeForRead(workspace.config.workspaceRuntime),
            desiredState: workspace.config.desiredState,
            serviceStates: workspace.config.serviceStates,
          }
        : null,
      // PEN-2852: the compensating existence flag, same contract as the project
      // projection above — `workspace-response.ts` states callers keep this
      // regardless of entitlement. This projection selects fields by name, so the
      // flag survives only if it is named; without it a withheld caller reading
      // `GET /issues/:id` or `/heartbeat-context` cannot tell "no runtime config"
      // from "withheld", a distinction it had before withholding.
      hasWorkspaceRuntimeConfig: workspace.hasWorkspaceRuntimeConfig,
      metadata: null,
      runtimeServices: (workspace.runtimeServices ?? [])
        .filter((service) => service.status === "starting" || service.status === "running")
        .map(compactIssueRuntimeService),
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    };
  }

  // Resolve issue identifiers (e.g. "PAP-39") to UUIDs for all /issues/:id routes
  router.param("id", async (req, res, next, rawId) => {
    try {
      req.params.id = await resolveIssueRouteId(rawId);
      next();
    } catch (err) {
      next(err);
    }
  });

  // Resolve issue identifiers (e.g. "PAP-39") to UUIDs for company-scoped attachment routes.
  router.param("issueId", async (req, res, next, rawId) => {
    try {
      req.params.issueId = await resolveIssueRouteId(rawId);
      next();
    } catch (err) {
      next(err);
    }
  });

  // Common malformed path when companyId is empty in "/api/companies/{companyId}/issues".
  router.get("/issues", (_req, res) => {
    res.status(400).json({
      error: "Missing companyId in path. Use /api/companies/{companyId}/issues.",
    });
  });

  router.get("/companies/:companyId/search/extract", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const companyScopeDecision = await access.decide({
      actor: req.actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    if (!companyScopeDecision.allowed) {
      res.status(403).json({ error: "Company search is outside this actor's authorization boundary" });
      return;
    }
    const parsedQuery = companySearchExtractQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      res.status(400).json({
        error: parsedQuery.error.issues[0]?.message ?? "Invalid extract search query",
      });
      return;
    }
    const rateLimit = searchRateLimiter.consume(companySearchRateLimitActor(req, companyId));
    res.setHeader("X-RateLimit-Limit", String(rateLimit.limit));
    res.setHeader("X-RateLimit-Remaining", String(rateLimit.remaining));
    if (!rateLimit.allowed) {
      res.setHeader("Retry-After", String(rateLimit.retryAfterSeconds));
      res.status(429).json({
        error: "Search rate limit exceeded",
        retryAfterSeconds: rateLimit.retryAfterSeconds,
      });
      return;
    }
    const result = await getSearchService().extract(companyId, parsedQuery.data);
    res.json(result);
  });

  router.get("/companies/:companyId/search", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const companyScopeDecision = await access.decide({
      actor: req.actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    if (!companyScopeDecision.allowed) {
      res.status(403).json({ error: "Company search is outside this actor's authorization boundary" });
      return;
    }
    const parsedQuery = companySearchQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      res.status(400).json({
        error: parsedQuery.error.issues[0]?.message ?? "Invalid search query",
      });
      return;
    }
    let query = parsedQuery.data;
    if (query.assigneeUserId === "me") {
      if (req.actor.type !== "board" || !req.actor.userId) {
        res.status(403).json({ error: "assigneeUserId=me requires board authentication" });
        return;
      }
      query = { ...query, assigneeUserId: req.actor.userId };
    }
    const rateLimit = searchRateLimiter.consume(companySearchRateLimitActor(req, companyId));
    res.setHeader("X-RateLimit-Limit", String(rateLimit.limit));
    res.setHeader("X-RateLimit-Remaining", String(rateLimit.remaining));
    if (!rateLimit.allowed) {
      res.setHeader("Retry-After", String(rateLimit.retryAfterSeconds));
      res.status(429).json({
        error: "Search rate limit exceeded",
        retryAfterSeconds: rateLimit.retryAfterSeconds,
      });
      return;
    }
    const result = await getSearchService().search(companyId, query);
    res.json(result);
  });

  router.get("/companies/:companyId/issues", async (req, res) => {
    const startedAt = Date.now();
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (isTaskBridgeKeyActor(req)) {
      res.status(403).json({ error: "Task bridge keys cannot use company-wide issue list APIs" });
      return;
    }
    const assigneeUserFilterRaw = req.query.assigneeUserId as string | undefined;
    const touchedByUserFilterRaw = req.query.touchedByUserId as string | undefined;
    const inboxArchivedByUserFilterRaw = req.query.inboxArchivedByUserId as string | undefined;
    const unreadForUserFilterRaw = req.query.unreadForUserId as string | undefined;
    const assigneeUserId =
      assigneeUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : assigneeUserFilterRaw;
    const touchedByUserId =
      touchedByUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : touchedByUserFilterRaw;
    const inboxArchivedByUserId =
      inboxArchivedByUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : inboxArchivedByUserFilterRaw;
    const unreadForUserId =
      unreadForUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : unreadForUserFilterRaw;
    const rawLimit = req.query.limit as string | undefined;
    const parsedLimit = rawLimit !== undefined && /^\d+$/.test(rawLimit)
      ? Number.parseInt(rawLimit, 10)
      : null;
    const limit = parsedLimit === null ? ISSUE_LIST_DEFAULT_LIMIT : clampIssueListLimit(parsedLimit);
    const parsedOffset = parseOffsetParam(req.query.offset);
    // BLO-24495: this endpoint only ever implemented limit/offset. `page`/`perPage`
    // were silently dropped (never read from req.query), so every page number
    // replayed the same limit/offset-default window with no error. Reject
    // explicitly instead of returning a confident, wrong result set.
    // BLO-40714 adds `per_page` — GitHub's spelling, and the one that still fell
    // through to the silent-window-0 behaviour. `limit` stays SUPPORTED here.
    const unsupportedPaginationParams = parseUnsupportedPaginationParams(req.query);
    if (unsupportedPaginationParams.length > 0) {
      res.status(400).json({
        error: "page/perPage/per_page pagination is not supported on this endpoint; use limit and offset instead",
        unsupportedParams: unsupportedPaginationParams,
      });
      return;
    }
    // BLO-40145: this endpoint implements no time-bound filter, so `updated_after`
    // and friends were dropped unread — identical output to passing no filter at
    // all. Reject instead of serving an unbounded corpus that reads as a bounded
    // census; `GET /companies/:companyId/search?updatedAfter=` is the surface that
    // actually applies one.
    const unsupportedTimeFilterParams = parseUnsupportedTimeFilterParams(req.query);
    if (unsupportedTimeFilterParams.length > 0) {
      res.status(400).json({
        error:
          "time-bound filtering is not supported on this endpoint; the param was previously dropped unread and returned the whole corpus. Use GET /api/companies/:companyId/search with updatedAfter or updatedWithin, or sortField=id with afterId to walk rows by key.",
        unsupportedParams: unsupportedTimeFilterParams,
      });
      return;
    }
    const attention = req.query.attention as string | undefined;
    const sortField = req.query.sortField as string | undefined;
    const sortDir = req.query.sortDir as string | undefined;
    const afterId = req.query.afterId as string | undefined;
    const view = req.query.view as string | undefined;
    const compactView = view === "compact";
    const hasPlanDocument = parseOptionalBooleanQuery(req.query.hasPlanDocument);
    const includeLiveDescendantSummary = parseOptionalBooleanQuery(req.query.includeLiveDescendantSummary);
    const assigneeAgentFilterRaw = req.query.assigneeAgentId;
    let assigneeAgentId: string | null | undefined;

    if (assigneeUserFilterRaw === "me" && (!assigneeUserId || req.actor.type !== "board")) {
      res.status(403).json({ error: "assigneeUserId=me requires board authentication" });
      return;
    }
    if (touchedByUserFilterRaw === "me" && (!touchedByUserId || req.actor.type !== "board")) {
      res.status(403).json({ error: "touchedByUserId=me requires board authentication" });
      return;
    }
    if (inboxArchivedByUserFilterRaw === "me" && (!inboxArchivedByUserId || req.actor.type !== "board")) {
      res.status(403).json({ error: "inboxArchivedByUserId=me requires board authentication" });
      return;
    }
    if (unreadForUserFilterRaw === "me" && (!unreadForUserId || req.actor.type !== "board")) {
      res.status(403).json({ error: "unreadForUserId=me requires board authentication" });
      return;
    }
    if (attention !== undefined && attention !== "blocked") {
      res.status(400).json({ error: "attention must be 'blocked' when provided" });
      return;
    }
    if (view !== undefined && view !== "compact") {
      res.status(400).json({ error: "view must be 'compact' when provided" });
      return;
    }
    if (rawLimit !== undefined && (parsedLimit === null || !Number.isInteger(parsedLimit) || parsedLimit <= 0)) {
      res.status(400).json({ error: `limit must be a positive integer up to ${ISSUE_LIST_MAX_LIMIT}` });
      return;
    }
    if (parsedOffset === null) {
      res.status(400).json({ error: "offset must be a non-negative integer" });
      return;
    }
    if (sortField !== undefined && sortField !== "updated" && sortField !== "id") {
      res.status(400).json({ error: "sortField must be 'updated' or 'id' when provided" });
      return;
    }
    if (sortDir !== undefined && sortDir !== "asc" && sortDir !== "desc") {
      res.status(400).json({ error: "sortDir must be 'asc' or 'desc' when provided" });
      return;
    }
    if (afterId !== undefined) {
      // PEN-4458 audited every `after`-shaped cursor in the API and this one is
      // already correct, for a structural reason worth keeping written down:
      // it compares the cursor UUID *directly* against `issues.id` rather than
      // looking an anchor row up and re-binding its columns. So it has neither
      // of the comment cursor's defects -- no timestamp to lose precision on,
      // and no unknown-cursor case to confuse with an empty page, because an id
      // matching no row is a perfectly well-defined lower bound here. The
      // malformed-input refusal below is the only part that was ever shared,
      // and it already exists; do not "align" this with the comment route.
      if (typeof afterId !== "string" || !isUuidLike(afterId.trim())) {
        res.status(400).json({ error: "afterId must be an issue UUID" });
        return;
      }
      // Keyset paging is only meaningful against the immutable id order; allowing it
      // on the mutable activity order would hand back a cursor that silently skips rows.
      if (sortField !== "id") {
        res.status(400).json({ error: "afterId requires sortField=id" });
        return;
      }
      // offset applies on top of the keyset predicate, so combining them would
      // silently skip `offset` rows per page.
      if (parsedOffset !== null && parsedOffset > 0) {
        res.status(400).json({ error: "afterId cannot be combined with offset" });
        return;
      }
      // attention=blocked is served by the blocked-inbox listing, which pages by
      // offset only and ignores afterId, so a cursor there would return page one on
      // every request and never advance.
      if (attention === "blocked") {
        res.status(400).json({ error: "afterId cannot be combined with attention=blocked" });
        return;
      }
    }
    if (hasPlanDocument === null) {
      res.status(400).json({ error: "hasPlanDocument must be true or false when provided" });
      return;
    }
    if (includeLiveDescendantSummary === null) {
      res.status(400).json({ error: "includeLiveDescendantSummary must be true or false when provided" });
      return;
    }
    if (assigneeAgentFilterRaw !== undefined) {
      if (typeof assigneeAgentFilterRaw !== "string") {
        res.status(422).json({ error: "assigneeAgentId must be a UUID or 'null'" });
        return;
      }
      const normalizedAssigneeAgentFilter = assigneeAgentFilterRaw.trim();
      if (normalizedAssigneeAgentFilter.length === 0) {
        assigneeAgentId = undefined;
      } else if (normalizedAssigneeAgentFilter.toLowerCase() === "null") {
        assigneeAgentId = null;
      } else if (isUuidLike(normalizedAssigneeAgentFilter)) {
        assigneeAgentId = normalizedAssigneeAgentFilter;
      } else {
        res.status(422).json({ error: "assigneeAgentId must be a UUID or 'null'" });
        return;
      }
    }
    const offset = parsedOffset;

    const includeRoutineExecutionsExplicit =
      req.query.includeRoutineExecutions === "true" || req.query.includeRoutineExecutions === "1";
    const includeRoutineExecutionsImplicit =
      req.query.includeRoutineExecutions === undefined &&
      req.actor.type === "agent" &&
      !!req.actor.agentId &&
      assigneeAgentId === req.actor.agentId;

    const listFilters: IssueFilters = {
      attention: attention === "blocked" ? "blocked" : undefined,
      status: req.query.status as string | undefined,
      assigneeAgentId,
      participantAgentId: req.query.participantAgentId as string | undefined,
      assigneeUserId,
      touchedByUserId,
      inboxArchivedByUserId,
      unreadForUserId,
      projectId: req.query.projectId as string | undefined,
      workspaceId: req.query.workspaceId as string | undefined,
      executionWorkspaceId: req.query.executionWorkspaceId as string | undefined,
      parentId: req.query.parentId as string | undefined,
      descendantOf: req.query.descendantOf as string | undefined,
      labelId: req.query.labelId as string | undefined,
      originKind: req.query.originKind as string | undefined,
      originKindPrefix: req.query.originKindPrefix as string | undefined,
      originId: req.query.originId as string | undefined,
      includeRoutineExecutions: includeRoutineExecutionsExplicit || includeRoutineExecutionsImplicit,
      excludeRoutineExecutions:
        req.query.excludeRoutineExecutions === "true" || req.query.excludeRoutineExecutions === "1",
      includePluginOperations:
        req.query.includePluginOperations === "true" || req.query.includePluginOperations === "1",
      includeBlockedBy: req.query.includeBlockedBy === "true" || req.query.includeBlockedBy === "1",
      includeBlockedInboxAttention:
        req.query.includeBlockedInboxAttention === "true" || req.query.includeBlockedInboxAttention === "1",
      includeLiveDescendantSummary: includeLiveDescendantSummary === true,
      hasPlanDocument,
      q: req.query.q as string | undefined,
      limit,
      offset,
      sortField: sortField === "updated" ? "updated" : sortField === "id" ? "id" : undefined,
      sortDir: sortDir === "asc" || sortDir === "desc" ? sortDir : undefined,
      afterId: afterId?.trim() || undefined,
    };
    const requestKey = issueListRequestKey({
      req,
      companyId,
      normalizedQuery: {
        ...listFilters,
        view: compactView ? "compact" : undefined,
      },
    });
    const coordinated = await coordinateIssueListGet({
      req,
      companyId,
      requestKey,
      allowTtlCache: compactView,
      diagnostics: opts.issueListDiagnostics,
      compute: async () => {
        // BLO-33741: probe one row past the page so truncation is detectable.
        // `listFilters` keeps the caller's `limit` because it feeds the cache
        // key — only the service call is widened.
        //
        // The page is the RAW `offset`/`limit` window, ACL-filtered — the same
        // window the caller pages by, so `offset += limit` never skips or
        // repeats a readable row. The signal is a separate question: does a
        // matching row THIS ACTOR MAY READ exist past that window? For a
        // company-scope reader the probe row answers it. For a restricted actor
        // the probe row may itself be unreadable while readable rows sit further
        // on, so scan forward until one turns up or the population runs out.
        // Deriving the signal from the filtered page length is wrong both ways:
        // counting unreadable rows leaks their existence (first #1844 review),
        // and a full raw window with sparse readable rows reads as complete
        // while readable rows sit beyond it (second #1844 review).
        const probed = await svc.list(companyId, {
          ...listFilters,
          limit: issueListProbeLimit(limit),
        });
        const { rows: rawPage, truncated: rawHasMore } = resolveIssueListTruncation(probed, limit);
        const restricted = !(await actorCanReadCompanyScope(req, companyId));
        const result = restricted ? await filterIssuesForActor(req, rawPage) : rawPage;
        const truncated = restricted && rawHasMore
          ? await actorHasReadableIssueFrom(req, companyId, listFilters, offset + limit)
          : rawHasMore;
        const issueIds = result.map((issue) => issue.id);
        if (compactView) {
          const [handoffStates, recoveryActionByIssue] = await Promise.all([
            listSuccessfulRunHandoffStates(db, companyId, issueIds),
            recoveryActionsSvc.listActiveForIssues(companyId, issueIds),
          ]);
          const actor = getActorInfo(req);
          await Promise.all(result.map(async (issue) => {
            const activeRecoveryAction = recoveryActionByIssue.get(issue.id) ?? null;
            if (!activeRecoveryAction) return;
            const revalidated = await revalidateActiveSourceRecoveryForRead({
              issue,
              trigger: "read_projection",
              actor,
              activeRecoveryAction,
            });
            if (revalidated) recoveryActionByIssue.set(issue.id, revalidated);
            else recoveryActionByIssue.delete(issue.id);
          }));
          const compactResult = result.map((issue) =>
            toCompactIssue({
              ...issue,
              activeRecoveryAction: recoveryActionByIssue.get(issue.id) ?? null,
              successfulRunHandoff: handoffStates.get(issue.id) ?? null,
            }));
          return {
            kind: "compact",
            body: compactResult,
            etag: compactIssueListEtag(compactResult),
            cacheControl: "private, must-revalidate",
            appliedLimit: limit,
            truncated,
          };
        }
        const [handoffStates, recoveryActionByIssue] = await Promise.all([
          listSuccessfulRunHandoffStates(db, companyId, issueIds),
          recoveryActionsSvc.listActiveForIssues(companyId, issueIds),
        ]);
        const actor = getActorInfo(req);
        await Promise.all(result.map(async (issue) => {
          const activeRecoveryAction = recoveryActionByIssue.get(issue.id) ?? null;
          if (!activeRecoveryAction) return;
          const revalidated = await revalidateActiveSourceRecoveryForRead({
            issue,
            trigger: "read_projection",
            actor,
            activeRecoveryAction,
          });
          if (revalidated) recoveryActionByIssue.set(issue.id, revalidated);
          else recoveryActionByIssue.delete(issue.id);
        }));
        return {
          kind: "full",
          body: result.map((issue) => ({
            ...issue,
            successfulRunHandoff: handoffStates.get(issue.id) ?? null,
            activeRecoveryAction: recoveryActionByIssue.get(issue.id) ?? null,
          })),
          appliedLimit: limit,
          truncated,
        };
      },
    });

    res.setHeader("X-Paperclip-Request-Cache", coordinated.cacheStatus);
    if (!coordinated.response) {
      const body = {
        error: "Too many concurrent issue-list requests for this actor/client",
        retryAfterSeconds: coordinated.retryAfterSeconds ?? 1,
      };
      res.setHeader("Retry-After", String(body.retryAfterSeconds));
      logIssueListRequest({
        req,
        res,
        companyId,
        requestKey,
        startedAt,
        cacheStatus: "retry",
        bodyBytes: estimatedJsonBytes(body),
        etagOutcome: "none",
        identicalInFlightCount: coordinated.identicalInFlightCount,
      });
      res.status(429).json(body);
      return;
    }

    // BLO-33741: the body is a bare array with nowhere to carry a flag, so the
    // truncation signal rides on headers. `X-Applied-Limit` is always present
    // (a caller learns the effective cap even when it did not bite);
    // `X-Result-Truncated` appears ONLY when more rows this actor may read exist
    // past the page, so its absence is the "you have everything" signal. Set
    // before the 304 branch below — a revalidating client must still learn it
    // is holding a truncated page.
    res.setHeader(ISSUE_LIST_APPLIED_LIMIT_HEADER, String(coordinated.response.appliedLimit));
    if (coordinated.response.truncated) {
      res.setHeader(ISSUE_LIST_TRUNCATED_HEADER, "true");
    }

    if (coordinated.response.kind === "compact") {
      res.setHeader("Cache-Control", coordinated.response.cacheControl);
      res.setHeader("ETag", coordinated.response.etag);
      const etagMatched = requestMatchesEtag(req.header("if-none-match"), coordinated.response.etag);
      logIssueListRequest({
        req,
        res,
        companyId,
        requestKey,
        startedAt,
        cacheStatus: coordinated.cacheStatus,
        bodyBytes: etagMatched ? 0 : estimatedJsonBytes(coordinated.response.body),
        etagOutcome: etagMatched ? "not_modified" : "fresh",
        identicalInFlightCount: coordinated.identicalInFlightCount,
      });
      if (etagMatched) {
        res.status(304).end();
        return;
      }
      res.json(coordinated.response.body);
      return;
    }

    logIssueListRequest({
      req,
      res,
      companyId,
      requestKey,
      startedAt,
      cacheStatus: coordinated.cacheStatus,
      bodyBytes: estimatedJsonBytes(coordinated.response.body),
      etagOutcome: "none",
      identicalInFlightCount: coordinated.identicalInFlightCount,
    });
    res.json(coordinated.response.body);
  });

  router.get("/companies/:companyId/issues/count", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (isTaskBridgeKeyActor(req)) {
      res.status(403).json({ error: "Task bridge keys cannot use company-wide issue count APIs" });
      return;
    }
    // BLO-41592: same defect as BLO-40145 one endpoint over, and worse here. This route
    // implements no time bound either, so `?updated_after=T` was dropped unread and the
    // whole-corpus count came back as a success. A list at least hands you rows whose
    // updatedAt you can eyeball — that is how BLO-40145 was caught; a count hands you a
    // single integer with no such tell. Reuses the list route's helper rather than a
    // second copy of the pattern: the drift this family keeps producing is one surface
    // getting the guard and its neighbour not.
    //
    // Presence, not value, is the test: `?updated_after=` (empty) is a 400 here, while the
    // COUNT_UNSUPPORTED_FILTERS guard below lets `?q=` through. Deliberate. Those keys are
    // real list() filters that list() reads as absent when empty (`q` is trimmed), so
    // tolerating an empty one keeps this count equal to the list it mirrors. No surface
    // here implements a time bound, so an empty one can only be a bound the caller failed
    // to fill in; the list route and the MCP list tools (`value === undefined`) refuse it
    // on presence too, and this route must not be the sibling that answers 200.
    const unsupportedTimeFilterParams = parseUnsupportedTimeFilterParams(req.query);
    if (unsupportedTimeFilterParams.length > 0) {
      res.status(400).json({
        error:
          "time-bound filtering is not supported on this endpoint; the param was previously dropped unread and returned a count of the whole corpus. Use GET /api/companies/:companyId/search with updatedAfter or updatedWithin.",
        unsupportedParams: unsupportedTimeFilterParams,
      });
      return;
    }
    const attention = req.query.attention as string | undefined;
    const hasPlanDocument = parseOptionalBooleanQuery(req.query.hasPlanDocument);
    if (attention !== undefined && attention !== "blocked") {
      res.status(400).json({ error: "attention must be 'blocked' when provided" });
      return;
    }
    if (req.query.limit !== undefined || req.query.offset !== undefined) {
      res.status(400).json({ error: "issues/count does not accept limit or offset" });
      return;
    }
    if (hasPlanDocument === null) {
      res.status(400).json({ error: "hasPlanDocument must be true or false when provided" });
      return;
    }
    // The general (non-blocked) count is a single COUNT(*) over a narrower condition set
    // than list(). Any filter it cannot express must 400 rather than be dropped: silently
    // counting a wider set is worse than refusing, because the caller cannot tell.
    if (attention === undefined) {
      const unsupported = COUNT_UNSUPPORTED_FILTERS.filter((key) => {
        const value = req.query[key];
        return value !== undefined && value !== "";
      });
      if (unsupported.length > 0) {
        res.status(400).json({
          error: `issues/count cannot honor ${unsupported.join(", ")}; omit them or use attention=blocked`,
        });
        return;
      }
    }
    const assigneeUserFilterRaw = req.query.assigneeUserId as string | undefined;
    const assigneeUserId =
      assigneeUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : assigneeUserFilterRaw;
    if (assigneeUserFilterRaw === "me" && (!assigneeUserId || req.actor.type !== "board")) {
      res.status(403).json({ error: "assigneeUserId=me requires board authentication" });
      return;
    }

    const countFilters = {
      attention: attention === "blocked" ? "blocked" as const : undefined,
      status: req.query.status as string | string[] | undefined,
      assigneeAgentId: req.query.assigneeAgentId as string | undefined,
      participantAgentId: req.query.participantAgentId as string | undefined,
      assigneeUserId,
      projectId: req.query.projectId as string | undefined,
      workspaceId: req.query.workspaceId as string | undefined,
      executionWorkspaceId: req.query.executionWorkspaceId as string | undefined,
      parentId: req.query.parentId as string | undefined,
      descendantOf: req.query.descendantOf as string | undefined,
      labelId: req.query.labelId as string | undefined,
      originKind: req.query.originKind as string | undefined,
      originKindPrefix: req.query.originKindPrefix as string | undefined,
      originId: req.query.originId as string | undefined,
      includeRoutineExecutions:
        req.query.includeRoutineExecutions === "true" || req.query.includeRoutineExecutions === "1",
      excludeRoutineExecutions:
        req.query.excludeRoutineExecutions === "true" || req.query.excludeRoutineExecutions === "1",
      includePluginOperations:
        req.query.includePluginOperations === "true" || req.query.includePluginOperations === "1",
      includeBlockedBy: attention === "blocked",
      includeBlockedInboxAttention: attention === "blocked",
      hasPlanDocument,
      q: req.query.q as string | undefined,
    } as const;

    if (!(await actorCanReadCompanyScope(req, companyId))) {
      const trustResolution = req.actor.type === "agent"
        ? await resolveAgentTrustForIssue({
            agentId: req.actor.agentId,
            runId: req.actor.runId,
          }, companyId, null)
        : null;
      if (trustResolution?.kind === "denied") {
        throw forbidden(trustResolution.detail);
      }
      if (trustResolution?.kind === "low_trust_review") {
        const count = await svc.count(companyId, {
          ...countFilters,
          lowTrustBoundary: trustResolution.boundary,
        });
        res.json({ count });
        return;
      }

      const blocked = countFilters.attention === "blocked";
      const pageSize = opts.issueCountWalk?.pageSize ?? ISSUE_LIST_MAX_LIMIT;
      let visibleCount = 0;
      await walkIssueListPages(
        (page) =>
          svc.list(
            companyId,
            blocked
              ? { ...countFilters, limit: pageSize, offset: page.offset }
              : { ...countFilters, limit: pageSize, sortField: "id", afterId: page.afterId },
          ),
        { blocked, pageSize },
        async (rows) => {
          visibleCount += (await filterIssuesForActor(req, rows)).length;
          await opts.issueCountWalk?.onPage?.();
        },
      );
      res.json({ count: visibleCount });
      return;
    }

    const count = await svc.count(companyId, countFilters);
    res.json({ count });
  });

  /**
   * Authoritative open-assignment census.
   *
   * `GET /companies/:id/issues` clamps `limit` to ISSUE_LIST_MAX_LIMIT and
   * returns a bare array, and offset paging over a mutating collection
   * double-counts and drops rows. Consumers that need exact per-agent open
   * counts (the agent-health sweep) must read them here instead of
   * reconstructing them from that population.
   *
   * BLO-33741 added `X-Result-Truncated`/`X-Applied-Limit` to that endpoint, so
   * a truncated page is now detectable rather than silent — but detection is
   * not a count, and this census remains the authoritative source.
   */
  router.get("/companies/:companyId/issues/open-assignment-census", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (isTaskBridgeKeyActor(req)) {
      res.status(403).json({ error: "Task bridge keys cannot use company-wide issue census APIs" });
      return;
    }
    // BLO-41592: same hole as issues/count above, and this surface is literally named
    // "census" — the exact read the defect description describes going silently
    // corpus-wide. Guarded here in the same change because fixing one aggregate and
    // leaving its neighbour is how this family keeps regressing.
    //
    // Checked ahead of the limit/offset refusal so the two aggregates answer
    // `?limit=1&updated_after=X` identically: both are 400 either way, but a dropped time
    // bound is the one that was silently returning a wrong answer, so it is the one worth
    // naming — and the one whose message points at the surface that honours it.
    const unsupportedCensusTimeFilterParams = parseUnsupportedTimeFilterParams(req.query);
    if (unsupportedCensusTimeFilterParams.length > 0) {
      res.status(400).json({
        error:
          "time-bound filtering is not supported on this endpoint; the param was previously dropped unread and returned a census of the whole corpus. Use GET /api/companies/:companyId/search with updatedAfter or updatedWithin.",
        unsupportedParams: unsupportedCensusTimeFilterParams,
      });
      return;
    }
    if (req.query.limit !== undefined || req.query.offset !== undefined) {
      res.status(400).json({
        error: "open-assignment-census is not paginated and does not accept limit or offset",
      });
      return;
    }

    const rawStatus = req.query.status;
    let status: string[] | undefined;
    if (rawStatus !== undefined) {
      const candidates = (Array.isArray(rawStatus) ? rawStatus : [rawStatus])
        .flatMap((value) => String(value).split(","))
        .map((value) => value.trim())
        .filter((value) => value.length > 0);
      const invalid = candidates.filter((value) => !OPEN_ISSUE_STATUSES.includes(
        value as typeof OPEN_ISSUE_STATUSES[number],
      ));
      if (candidates.length === 0 || invalid.length > 0) {
        res.status(400).json({
          error: `status must be a subset of ${OPEN_ISSUE_STATUSES.join(",")}`,
        });
        return;
      }
      status = [...new Set(candidates)];
    }

    const censusFilters = {
      status,
      includeRoutineExecutions:
        req.query.includeRoutineExecutions === "true" || req.query.includeRoutineExecutions === "1",
      includePluginOperations:
        req.query.includePluginOperations === "true" || req.query.includePluginOperations === "1",
    };

    // The census is a company-wide aggregate: it cannot be assembled from a
    // per-actor visibility filter without losing the single-snapshot property
    // that makes it authoritative. Actors without company-scope read get an
    // explicit refusal rather than a silently narrowed census that would look
    // exact and be wrong.
    if (!(await actorCanReadCompanyScope(req, companyId))) {
      const trustResolution = req.actor.type === "agent"
        ? await resolveAgentTrustForIssue({
            agentId: req.actor.agentId,
            runId: req.actor.runId,
          }, companyId, null)
        : null;
      if (trustResolution?.kind === "denied") {
        throw forbidden(trustResolution.detail);
      }
      if (trustResolution?.kind === "low_trust_review") {
        res.json(await svc.openAssignmentCensus(companyId, {
          ...censusFilters,
          lowTrustBoundary: trustResolution.boundary,
        }));
        return;
      }
      res.status(403).json({
        error: "open-assignment-census requires company-scope read access",
      });
      return;
    }

    res.json(await svc.openAssignmentCensus(companyId, censusFilters));
  });

  router.get("/companies/:companyId/labels", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const result = await svc.listLabels(companyId);
    res.json(result);
  });

  router.post("/companies/:companyId/labels", validate(createIssueLabelSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const label = await svc.createLabel(companyId, req.body);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "label.created",
      entityType: "label",
      entityId: label.id,
      details: { name: label.name, color: label.color },
    });
    res.status(201).json(label);
  });

  router.delete("/labels/:labelId", async (req, res) => {
    const labelId = req.params.labelId as string;
    const existing = await getAccessibleResource(req, res, svc.getLabelById(labelId), "Label not found");
    if (!existing) return;
    const removed = await svc.deleteLabel(labelId);
    if (!removed) {
      res.status(404).json({ error: "Label not found" });
      return;
    }
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: removed.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "label.deleted",
      entityType: "label",
      entityId: removed.id,
      details: { name: removed.name, color: removed.color },
    });
    res.json(removed);
  });

  router.get("/issues/:id/heartbeat-context", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;

    const wakeCommentId =
      typeof req.query.wakeCommentId === "string" && req.query.wakeCommentId.trim().length > 0
        ? req.query.wakeCommentId.trim()
        : null;

    const currentExecutionWorkspacePromise = issue.executionWorkspaceId
      ? executionWorkspacesSvc.getById(issue.executionWorkspaceId)
      : Promise.resolve(null);
    const [
      { project, goal },
      ancestors,
      commentCursor,
      wakeComment,
      relations,
      blockerAttention,
      productivityReview,
      scheduledRetry,
      attachments,
      continuationSummary,
      currentExecutionWorkspace,
      activeRecoveryAction,
    ] =
      await Promise.all([
        resolveIssueProjectAndGoal(issue),
        svc.getAncestors(issue.id),
        svc.getCommentCursor(issue.id),
        wakeCommentId ? svc.getComment(wakeCommentId) : null,
        svc.getRelationSummaries(issue.id),
        svc.listBlockerAttention(issue.companyId, [issue]).then((map) => map.get(issue.id) ?? null),
        svc.listProductivityReviews(issue.companyId, [issue.id]).then((map) => map.get(issue.id) ?? null),
        svc.getCurrentScheduledRetry(issue.id),
        svc.listAttachments(issue.id),
        documentsSvc.getIssueDocumentByKey(issue.id, ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY),
        currentExecutionWorkspacePromise,
        recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id),
      ]);
    const recoveryActionsByRelationIssue = await relationRecoveryActionMap(
      recoveryActionsSvc,
      issue.companyId,
      relations,
    );
    const relationsWithRecoveryActions = withRecoveryActionsOnRelationSummaries(
      relations,
      recoveryActionsByRelationIssue,
    );
    const revalidatedActiveRecoveryAction = await revalidateActiveSourceRecoveryForRead({
      issue,
      trigger: "read_projection",
      actor: getActorInfo(req),
      activeRecoveryAction,
    });
    const redactLowTrust = await shouldRedactLowTrustForHeartbeatContext(issue, getActorInfo(req));
    const runtimeViewer = await resolveWorkspaceRuntimeViewer(access, req, issue.companyId);
    const safeWakeComment =
      wakeComment && wakeComment.issueId === issue.id
        ? redactLowTrust
          ? sanitizeQuarantinedCommentForHigherTrust(wakeComment)
          : wakeComment
        : null;
    const safeContinuationSummary =
      continuationSummary && redactLowTrust
        ? redactQuarantinedBodyForHigherTrust(continuationSummary)
        : continuationSummary;
    const planReviewContext = await buildPlanReviewContext({
      db,
      companyId: issue.companyId,
      issueId: issue.id,
      issueWorkMode: issue.workMode,
      includeForIssueComment: wakeCommentId !== null,
    });

    // BLO-19087: a mention wake tells an agent to go read this thread, and the
    // heartbeat procedure tells it to "respond in comments if useful" — but on
    // an issue assigned to someone else that reply is usually a 403. Resolve
    // the same decision the comment route enforces (never a re-derived copy of
    // the rule, which is how the wake/grant split arose in the first place) so
    // the agent knows before it writes, and knows where to go instead.
    const replyAuthorization = await resolveHeartbeatReplyAuthorization(req, issue);

    res.json({
      replyAuthorization,
      issue: {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        description: issue.description,
        status: issue.status,
        workMode: issue.workMode,
        ...(blockerAttention ? { blockerAttention } : {}),
        productivityReview,
        scheduledRetry,
        activeRecoveryAction: revalidatedActiveRecoveryAction,
        priority: issue.priority,
        projectId: issue.projectId,
        goalId: goal?.id ?? null,
        milestoneId: issue.milestoneId,
        targetDate: issue.targetDate,
        parentId: issue.parentId,
        blockedBy: relationsWithRecoveryActions.blockedBy,
        blocks: relationsWithRecoveryActions.blocks,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        originKind: issue.originKind,
        originId: issue.originId,
        updatedAt: issue.updatedAt,
      },
      ancestors: ancestors.map((ancestor) => ({
        id: ancestor.id,
        identifier: ancestor.identifier,
        title: ancestor.title,
        status: ancestor.status,
        priority: ancestor.priority,
      })),
      project: project
        ? {
            id: project.id,
            name: project.name,
            status: project.status,
            targetDate: project.targetDate,
          }
        : null,
      goal: goal
        ? {
            id: goal.id,
            title: goal.title,
            status: goal.status,
            level: goal.level,
            parentId: goal.parentId,
          }
        : null,
      commentCursor,
      wakeComment: safeWakeComment,
      attachments: attachments.map((a) => ({
        id: a.id,
        filename: a.originalFilename,
        contentType: a.contentType,
        byteSize: a.byteSize,
        contentPath: withContentPath(a).contentPath,
        createdAt: a.createdAt,
      })),
      continuationSummary: safeContinuationSummary
        ? {
            key: safeContinuationSummary.key,
            title: safeContinuationSummary.title,
            body: safeContinuationSummary.body ?? "",
            latestRevisionId: safeContinuationSummary.latestRevisionId,
            latestRevisionNumber: safeContinuationSummary.latestRevisionNumber,
            updatedAt: safeContinuationSummary.updatedAt,
            sourceTrust: safeContinuationSummary.sourceTrust ?? null,
          }
        : null,
      planReviewContext,
      currentExecutionWorkspace: compactIssueExecutionWorkspace(currentExecutionWorkspace, runtimeViewer),
    });
  });

  router.get("/issues/:id/diagnostics/blockers", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;

    const diagnostic = await svc.getBlockerDiagnostics(issue.id);
    const visibleBlockers = await filterIssuesForActor(req, diagnostic.blockers);
    const response = buildIssueBlockerDiagnosticsResponse({
      issue,
      blockers: diagnostic.blockers,
      visibleBlockers,
      readiness: diagnostic.readiness,
      truncated: diagnostic.truncated,
    });

    logger.info(
      {
        companyId: issue.companyId,
        issueId: issue.id,
        actorType: req.actor.type,
        visibleBlockerCount: response.blockers.length,
        omittedUnauthorizedBlockerCount: response.omittedUnauthorizedBlockerCount,
        truncated: response.truncated,
      },
      "issue blocker diagnostics read",
    );

    res.json(response);
  });

  router.get("/issues/:id/diagnostics/wakes", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;

    const [wakeDiagnostic, blockerDiagnostic, includeInternalIds] = await Promise.all([
      svc.getWakeDiagnostics(issue.id),
      svc.getBlockerDiagnostics(issue.id),
      actorCanReadCompanyScope(req, issue.companyId),
    ]);
    const visibleBlockers = await filterIssuesForActor(req, blockerDiagnostic.blockers);
    const blockerResponse = buildIssueBlockerDiagnosticsResponse({
      issue,
      blockers: blockerDiagnostic.blockers,
      visibleBlockers,
      readiness: blockerDiagnostic.readiness,
      truncated: blockerDiagnostic.truncated,
    });
    const response = buildIssueWakeDiagnosticsResponse({
      issue,
      wakeRequests: wakeDiagnostic.wakeRequests,
      activityRecords: wakeDiagnostic.activityRecords,
      blockerDiagnostics: blockerResponse,
      truncatedWakeRequests: wakeDiagnostic.truncatedWakeRequests,
      truncatedActivityRecords: wakeDiagnostic.truncatedActivityRecords,
      degradedWakeRequests: wakeDiagnostic.degradedWakeRequests,
      degradedActivityRecords: wakeDiagnostic.degradedActivityRecords,
      includeInternalIds,
    });

    logger.info(
      {
        companyId: issue.companyId,
        issueId: issue.id,
        actorType: req.actor.type,
        wakeRequestCount: response.wakeRequestCount,
        activityRecordCount: response.activityRecordCount,
        internalIdsIncluded: includeInternalIds,
        truncated: response.truncated,
        degraded: response.degraded,
        degradedSections: response.degradedSections,
      },
      "issue wake diagnostics read",
    );

    res.json(response);
  });

  router.get("/issues/:id/diagnostics/subtree", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;

    const [diagnostic, includeInternalIds] = await Promise.all([
      svc.getSubtreeDiagnostics(issue.id),
      actorCanReadCompanyScope(req, issue.companyId),
    ]);
    const allBlockers = [...diagnostic.blockersByIssueId.values()].flat();
    const [visibleNodes, visibleBlockers] = await Promise.all([
      filterIssuesForActor(req, diagnostic.nodes),
      filterIssuesForActor(req, allBlockers),
    ]);
    const response = buildIssueSubtreeDiagnosticsResponse({
      issue,
      nodes: diagnostic.nodes,
      visibleNodes,
      blockersByIssueId: diagnostic.blockersByIssueId,
      visibleBlockers,
      readinessByIssueId: diagnostic.readinessByIssueId,
      wakeRequestsByIssueId: diagnostic.wakeRequestsByIssueId,
      activityRecordsByIssueId: diagnostic.activityRecordsByIssueId,
      truncatedNodes: diagnostic.truncatedNodes,
      truncatedDepth: diagnostic.truncatedDepth,
      truncatedBlockerIssueIds: diagnostic.truncatedBlockerIssueIds,
      truncatedWakeIssueIds: diagnostic.truncatedWakeIssueIds,
      truncatedActivityIssueIds: diagnostic.truncatedActivityIssueIds,
      includeInternalIds,
      caps: diagnostic.caps,
    });

    logger.info(
      {
        companyId: issue.companyId,
        issueId: issue.id,
        actorType: req.actor.type,
        nodeCount: response.nodeCount,
        omittedUnauthorizedNodeCount: response.omittedUnauthorizedNodeCount,
        edgeCount: response.edges.length,
        internalIdsIncluded: includeInternalIds,
        truncated: response.truncated,
      },
      "issue subtree diagnostics read",
    );

    res.json(response);
  });

  router.get("/issues/:id", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const inboxArchiveFieldsPromise = req.actor.type === "board" && req.actor.userId
      ? svc.getActiveInboxArchiveFields(issue, req.actor.userId)
      : Promise.resolve({});
    const [
      { project, goal },
      ancestors,
      mentionedProjectIds,
      documentPayload,
      relations,
      blockerAttention,
      productivityReview,
      referenceSummary,
      successfulRunHandoffStates,
      scheduledRetry,
      activeRecoveryAction,
      linkedCases,
      inboxArchiveFields,
      activeRun,
    ] = await Promise.all([
      resolveIssueProjectAndGoal(issue),
      svc.getAncestors(issue.id),
      svc.findMentionedProjectIds(issue.id, { includeCommentBodies: false }),
      documentsSvc.getIssueDocumentPayload(issue),
      svc.getRelationSummaries(issue.id),
      svc.listBlockerAttention(issue.companyId, [issue]).then((map) => map.get(issue.id) ?? null),
      svc.listProductivityReviews(issue.companyId, [issue.id]).then((map) => map.get(issue.id) ?? null),
      issueReferencesSvc.listIssueReferenceSummary(issue.id),
      listSuccessfulRunHandoffStates(db, issue.companyId, [issue.id]),
      svc.getCurrentScheduledRetry(issue.id),
      recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id),
      listIssueLinkedCases(db, issue.companyId, issue.id),
      inboxArchiveFieldsPromise,
      // BLO-19001: agents compare their own $PAPERCLIP_RUN_ID against the run
      // holding this issue before touching a shared worktree. `executionRunId`
      // alone cannot answer that — it can point at a run that already finished
      // — so ship the run's lifecycle status with it. Same shape `inbox-lite`
      // returns, and null (no run, or the recorded run is terminal) means the
      // issue is not held.
      svc.getActiveRun(issue),
    ]);
    const recoveryActionsByRelationIssue = await relationRecoveryActionMap(
      recoveryActionsSvc,
      issue.companyId,
      relations,
    );
    const relationsWithRecoveryActions = withRecoveryActionsOnRelationSummaries(
      relations,
      recoveryActionsByRelationIssue,
    );
    const revalidatedActiveRecoveryAction = await revalidateActiveSourceRecoveryForRead({
      issue,
      trigger: "read_projection",
      actor: getActorInfo(req),
      activeRecoveryAction,
    });
    const mentionedProjects = mentionedProjectIds.length > 0
      ? await projectsSvc.listByIds(issue.companyId, mentionedProjectIds)
      : [];
    const currentExecutionWorkspace = issue.executionWorkspaceId
      ? await executionWorkspacesSvc.getById(issue.executionWorkspaceId)
      : null;
    const workProducts = await workProductsSvc.listForIssue(issue.id);
    const runtimeViewer = await resolveWorkspaceRuntimeViewer(access, req, issue.companyId);
    res.json({
      ...issue,
      ...inboxArchiveFields,
      goalId: goal?.id ?? null,
      ancestors,
      activeRun,
      ...(blockerAttention ? { blockerAttention } : {}),
      productivityReview,
      successfulRunHandoff: successfulRunHandoffStates.get(issue.id) ?? null,
      scheduledRetry,
      activeRecoveryAction: revalidatedActiveRecoveryAction,
      blockedBy: relationsWithRecoveryActions.blockedBy,
      blocks: relationsWithRecoveryActions.blocks,
      relatedWork: referenceSummary,
      referencedIssueIdentifiers: referenceSummary.outbound.map((item) => item.issue.identifier ?? item.issue.id),
      ...documentPayload,
      project: compactIssueProject(project, runtimeViewer),
      goal: goal ?? null,
      // `listByIds` runs `attachWorkspaces`, so these rows are FULL project workspaces —
      // uncompacted, carrying `metadata` as well as the derived `runtimeConfig`. The widest of the
      // four exits in this response, and the only one where withholding the derived view alone
      // would leave the same bytes one key over.
      mentionedProjects: publicProjects(mentionedProjects, runtimeViewer),
      currentExecutionWorkspace: compactIssueExecutionWorkspace(currentExecutionWorkspace, runtimeViewer),
      workProducts,
      linkedCases,
      // PEN-3252. Last in the literal, after every spread above, so no later spread can reintroduce
      // the raw column — this response already served `currentExecutionWorkspace.config
      // .workspaceRuntime` masked while `...issue` handed the same bytes back one key over.
      executionWorkspaceSettings: publicIssueExecutionWorkspaceSettings(
        issue.executionWorkspaceSettings,
        runtimeViewer,
      ),
    });
  });

  router.get("/issues/:id/watchdog", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    res.json(await taskWatchdogsSvc.getActiveForIssue(issue.companyId, issue.id));
  });

  router.put("/issues/:id/watchdog", validate(upsertIssueWatchdogSchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    if (await rejectTaskWatchdogConfigMutation(req, res)) return;
    if (await assertLowTrustControlPlaneDenied(req, res, issue.companyId, issue)) return;

    const actor = getActorInfo(req);
    const existingWatchdog = await taskWatchdogsSvc.getActiveForIssue(issue.companyId, issue.id);
    const { watchdog, created } = await taskWatchdogsSvc.upsertForIssue(issue.companyId, issue.id, {
      agentId: req.body.agentId,
      instructions: req.body.instructions,
      actor: {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
        runId: actor.runId,
      },
    });
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: created ? "issue.watchdog_created" : "issue.watchdog_updated",
      entityType: "issue",
      entityId: issue.id,
      details: {
        identifier: issue.identifier,
        watchdogId: watchdog.id,
        watchdogAgentId: watchdog.watchdogAgentId,
        instructionsChanged: (existingWatchdog?.instructions ?? null) !== (watchdog.instructions ?? null),
      },
    });
    await queueTaskWatchdogEvaluation(issue, actor.runId);
    res.json(watchdog);
  });

  router.delete("/issues/:id/watchdog", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    if (await rejectTaskWatchdogConfigMutation(req, res)) return;
    if (await assertLowTrustControlPlaneDenied(req, res, issue.companyId, issue)) return;

    const actor = getActorInfo(req);
    const disabled = await taskWatchdogsSvc.disableForIssue(issue.companyId, issue.id, {
      agentId: actor.agentId,
      userId: actor.actorType === "user" ? actor.actorId : null,
      runId: actor.runId,
    });
    if (disabled) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.watchdog_removed",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          watchdogId: disabled.id,
          watchdogAgentId: disabled.watchdogAgentId,
        },
      });
    }
    await queueTaskWatchdogEvaluation(issue, actor.runId);
    res.json({ ok: true });
  });

  router.get("/issues/:id/recovery-actions", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const active = await revalidateActiveSourceRecoveryForRead({
      issue,
      trigger: "read_projection",
      actor: getActorInfo(req),
    });
    res.json({
      active,
      actions: active ? [active] : [],
    });
  });

  // BLO-9117 — per-issue efficiency: executor adapter(s) + output-token-share,
  // merged PR list, authored-LOC (generated-excluded) + raw, cost + costSource.
  router.get("/issues/:id/efficiency", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    const efficiency = await efficiencySvc.forIssue(issue.companyId, issue.id);
    res.json(efficiency);
  });

  // BLO-9117 — windowed adapter rollup: $/authored-LOC and $/merged-PR per
  // adapter (multi-adapter issues apportioned by output-token-share, not
  // double-counted) + an explicit unattributed-merged-PR coverage % whose
  // denominator counts merged PRs across all GitHub identities (option C).
  router.get("/companies/:companyId/efficiency/adapter-rollup", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const now = new Date();
    const defaultFrom = new Date(now.getTime() - 21 * 24 * 60 * 60 * 1000);
    const parseDate = (value: unknown, fallback: Date): Date => {
      if (typeof value !== "string" || value.trim().length === 0) return fallback;
      const parsed = new Date(value);
      return Number.isNaN(parsed.getTime()) ? fallback : parsed;
    };
    const from = parseDate(req.query.from, defaultFrom);
    const to = parseDate(req.query.to, now);
    const rollup = await efficiencySvc.adapterRollup(companyId, { from, to });
    res.json(rollup);
  });

  router.post(ISSUE_RECOVERY_ACTION_RESOLVE_ROUTE, validate(resolveIssueRecoveryActionSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!existing) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, existing, { allowRecoveryActionOwner: true }))) return;
    const activeRecoveryAction = await recoveryActionsSvc.getActiveForIssue(existing.companyId, existing.id);
    if (
      !(await assertRecoveryActionAuthority(
        req,
        res,
        existing,
        activeRecoveryAction,
        { source: "recovery_action_resolution" },
      ))
    ) {
      return;
    }

    const { actionId, outcome, sourceIssueStatus, resolutionNote } = req.body;
    if (outcome === "false_positive" || outcome === "cancelled") {
      assertBoard(req);
    }

    const actor = getActorInfo(req);
    // Ownership returns to the original assignee on two distinct paths, and the
    // difference is the source issue's status, not the ownership question:
    //
    //   restored + todo    — the strand cleared and the issue is dispatchable again.
    //   blocked  + blocked — the strand cleared but the issue is genuinely waiting
    //                        on a first-class blocker (enforced below), so it stays
    //                        `blocked` while ownership goes home. This is an
    //                        ownership-only restore.
    //
    // The second path exists because a dependency-blocked issue is not a strand
    // needing a manager's judgment — it is an issue waiting for its blocker. Parking
    // it on the manager makes `reconcileResolvedBlockerDependents` wake
    // `assigneeAgentId` (the manager) when the blocker resolves, so the agent that
    // was actually doing the work is never woken. Returning ownership while the row
    // stays `blocked` re-points that wake at the right agent without falsifying the
    // status — which is why this must NOT be done by moving the issue to `todo`.
    const handBackAgentId =
      ((outcome === "restored" && sourceIssueStatus === "todo") ||
        (outcome === "blocked" && sourceIssueStatus === "blocked")) &&
      // A human holding the issue outranks a recorded return owner. The sibling
      // PATCH path refuses this case too (it requires the action owner to be the
      // current assignee, which a user-assigned issue can never satisfy). Here the
      // stakes are higher: this path sets `assigneeAgentId` without clearing
      // `assigneeUserId`, so handing back would leave BOTH set rather than merely
      // reassigning.
      !existing.assigneeUserId
        ? activeRecoveryAction?.returnOwnerAgentId ?? null
        : null;
    // A hand-back only converges if the return owner can actually run. The PATCH
    // blocked->todo path already routes the return owner through this guard, which
    // is what makes it reject a terminated owner with 409; this endpoint wrote the
    // id straight through, so a hand-back here could park work on a terminated or
    // invalid-org-chain agent and strand it silently. Validate on both paths.
    if (handBackAgentId) {
      await normalizeIssueAssigneeAgentReference(existing.companyId, handBackAgentId);
    }
    // PEN-3991: `restored` asserts the source issue has a live execution path
    // again. The schema enforces that only for an EXPLICIT `sourceIssueStatus`
    // (it refuses `restored` + `blocked` by name); it cannot enforce it when the
    // field is omitted, because the status that then applies is `existing.status`
    // and a body validator never sees it. So the same end state was refused one
    // way and accepted the other, and the accepted way is the one this
    // subsystem's own `nextAction` text tells resolvers to use.
    //
    // Downgrade rather than refuse. The discharge itself is sanctioned — both by
    // that `nextAction` text and by PEN-2756's "omission asserts nothing" — so
    // refusing would delete a working exit under exactly the incident pressure
    // it exists for. What was wrong is only that the ledger recorded a repair
    // that did not happen. Deriving a truthful outcome fixes that and leaves
    // every caller's request still accepted.
    const contradictedRestoredClaim =
      outcome === "restored" &&
      isContradictedRestoredClaim({
        requestedSourceIssueStatus: sourceIssueStatus ?? null,
        currentIssueStatus: existing.status,
      });
    // Derived in `packages/shared`, beside `buildManualResolutionGuidance`, because
    // the `nextAction` prose that builder emits promises readers this outcome and
    // has to be pinned to it (PEN-5714 / Ally on #3760). The precedence between the
    // four arms lives in that function's doc comment. `contradictedRestoredClaim`
    // above recomputes arm (1) for `claimDowngraded`; both go through the one
    // `isContradictedRestoredClaim` helper with the same inputs, so they cannot
    // disagree.
    const recordedOutcome = deriveRecordedResolveOutcome({
      outcome,
      requestedSourceIssueStatus: sourceIssueStatus ?? null,
      currentIssueStatus: existing.status,
      handingBack: Boolean(handBackAgentId),
    });
    const updateFields = sourceIssueStatus ? { status: sourceIssueStatus } : {};
    await assertAgentInReviewReviewPath({
      existing,
      updateFields,
      actorType: req.actor.type,
    });

    const actionStatus = outcome === "cancelled" ? "cancelled" : "resolved";
    const result = await db.transaction(async (tx) => {
      let issue = existing;
      if (outcome === "blocked") {
        const unresolvedBlockers = await tx
          .select({ id: issueRows.id })
          .from(issueRelations)
          .innerJoin(issueRows, eq(issueRelations.issueId, issueRows.id))
          .where(
            and(
              eq(issueRelations.companyId, existing.companyId),
              eq(issueRelations.relatedIssueId, existing.id),
              eq(issueRelations.type, "blocks"),
              notInArray(issueRows.status, ["done", "cancelled"]),
            ),
          )
          .limit(1);
        if (unresolvedBlockers.length === 0) {
          throw unprocessable("Blocked recovery resolution requires an unresolved first-class blocker on the source issue");
        }
      }

      if (sourceIssueStatus) {
        const updatedIssue = await svc.update(
          id,
          {
            status: sourceIssueStatus,
            ...(handBackAgentId ? { assigneeAgentId: handBackAgentId } : {}),
            actorAgentId: actor.agentId ?? null,
            actorUserId: actor.actorType === "user" ? actor.actorId : null,
          },
          tx,
        );
        if (!updatedIssue) throw notFound("Issue not found");
        issue = updatedIssue;
      }

      const recoveryAction = await recoveryActionsSvc.resolveActiveForIssue(
        {
          companyId: existing.companyId,
          sourceIssueId: existing.id,
          actionId: actionId ?? null,
          status: actionStatus,
          outcome: recordedOutcome,
          resolutionNote: resolutionNote ?? null,
        },
        tx,
      );
      if (!recoveryAction) throw notFound("Active recovery action not found");

      return { issue, recoveryAction };
    });

    await routinesSvc.syncRunStatusForIssue(result.issue.id);

    if (sourceIssueStatus && existing.status !== result.issue.status) {
      await logActivity(db, {
        companyId: result.issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.updated",
        entityType: "issue",
        entityId: result.issue.id,
        details: {
          identifier: result.issue.identifier,
          status: result.issue.status,
          source: "recovery_action_resolution",
          recoveryActionId: result.recoveryAction.id,
          _previous: {
            status: existing.status,
          },
        },
      });
    }

    await logActivity(db, {
      companyId: result.issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.recovery_action_resolved",
      entityType: "issue",
      entityId: result.issue.id,
      details: {
        identifier: result.issue.identifier,
        recoveryActionId: result.recoveryAction.id,
        recoveryActionStatus: result.recoveryAction.status,
        outcome: result.recoveryAction.outcome,
        // PEN-3991: `outcome` above is the DERIVED value. Record what the caller
        // actually asked for beside it, so a downgrade is legible as a downgrade
        // rather than reading as the resolver having claimed the derived value.
        // This row carries `actorType`/`actorId`/`agentId`, so it is also the one
        // place a contradicted claim is attributable to the principal that made
        // it — the action record itself holds no resolver identity.
        claimedOutcome: outcome,
        // Ally review on #2584: this is deliberately NOT
        // `result.recoveryAction.outcome !== outcome`. Every derived outcome
        // differs from the requested one, so that form is true for routine,
        // honest resolutions too — `restored` + `todo` with a return owner
        // records `handed_back`, `restored` + `done` records
        // `owner_completed`. Neither is a contradicted claim, and counting
        // them as one pollutes this signal from its first row. The flag means
        // only the PEN-3991 downgrade; `claimedOutcome` above already carries
        // the requested value for every other derivation.
        claimDowngraded: contradictedRestoredClaim,
        sourceIssueStatus: sourceIssueStatus ?? null,
        // The status that actually applied. With `sourceIssueStatus` omitted
        // this is the issue's pre-existing status, which is the value the
        // contradiction check keys on and the one absent from every prior record.
        effectiveSourceIssueStatus: sourceIssueStatus ?? existing.status,
        resolutionNote: result.recoveryAction.resolutionNote,
      },
    });

    if (
      sourceIssueStatus === "todo" &&
      result.issue.assigneeAgentId &&
      (existing.status !== result.issue.status ||
        existing.assigneeAgentId !== result.issue.assigneeAgentId)
    ) {
      try {
        await enqueueRecoveryActionWakeup(result.issue.assigneeAgentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "issue_recovery_action_restored",
          payload: {
            issueId: result.issue.id,
            recoveryActionId: result.recoveryAction.id,
            mutation: "recovery_action_resolution",
          },
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
          contextSnapshot: {
            issueId: result.issue.id,
            taskId: result.issue.id,
            wakeReason: "issue_recovery_action_restored",
            source: "issue.recovery_action_resolution",
            recoveryActionId: result.recoveryAction.id,
          },
        });
      } catch (err) {
        logger.warn(
          { err, issueId: result.issue.id, agentId: result.issue.assigneeAgentId },
          "failed to wake agent after recovery action restored issue",
        );
      }
    }

    const runtimeViewer = await resolveWorkspaceRuntimeViewer(access, req, result.issue.companyId);
    res.json({
      issue: {
        ...result.issue,
        activeRecoveryAction: null,
        executionWorkspaceSettings: publicIssueExecutionWorkspaceSettings(
          result.issue.executionWorkspaceSettings,
          runtimeViewer,
        ),
      },
      recoveryAction: result.recoveryAction,
    });
  });

  router.get("/issues/:id/work-products", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const workProducts = await workProductsSvc.listForIssue(issue.id);
    res.json(workProducts);
  });

  /**
   * ARTIFACT -> OWNING ROW. The reverse of `GET /issues/:id/work-products`
   * (PEN-5340).
   *
   * The forward read answers "what does this row own?". Answering "whose row
   * owns this PR?" required already knowing the row, which is circular and
   * useless to a run holding only the artifact -- so a constraint recorded
   * against a PR had no way to reach the run about to write it. The data, the
   * index and the query have all existed for months; only this door was
   * missing.
   *
   * Returns a SET. One PR legitimately maps to several issues (see migration
   * 0216), so `owners` is plural by design, ordered authoritative-first.
   */
  router.get("/companies/:companyId/work-products/by-external-id", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const parsed = workProductExternalIdLookupQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid work-product lookup query",
        details: parsed.error.issues,
      });
      return;
    }
    const { externalId, provider, type } = parsed.data;
    const matches = await workProductsSvc.listOwnersByExternalId(companyId, {
      provider,
      type,
      externalId,
    });
    // Reported, not just performed. PEN-6056 closed a false empty that no field in
    // this response could attribute -- a casing difference in `owner/repo` matched
    // no row and answered exactly as a genuinely unowned artifact does. The fold
    // makes that unreachable, but "unreachable" is a property of the server, and the
    // caller is reading a response. Stating the match mode is what lets a caller
    // holding an empty `owners` tell a server that folds from one that does not,
    // without having to re-run the lookup under a second casing to find out.
    const externalIdMatch = workProductExternalIdMatchMode(provider, type);
    // Visibility is applied to the ISSUE, not to the work product: the answer
    // names rows, so a seat that cannot read a row must not learn of it here.
    const readableIssueIds = new Set(
      (await filterIssuesForActor(req, matches.map((match) => match.issue))).map((issue) => issue.id),
    );
    const owners = matches.filter((match) => readableIssueIds.has(match.issue.id));
    // PEN-5340 item 5. `withheldForAuthorizationCount` reports ONE incompleteness
    // cause -- a matched row this seat may not read. It is silent about the other:
    // an identifier the artifact itself declares that never becomes an `owners`
    // entry at all. Measured on Blockcast/penstock-llm-proxy-core#3114, which
    // declares five owners and returns four; the fifth (`BLO-21096`) belongs to
    // another company's identifier space, matches no row here, and so increments
    // no counter. A caller following the directive exactly was handed 4 / 0 / 5 and
    // nothing in the response said the list was short. Reproduced from both an
    // admin and a non-admin seat, so it is not the authorization filter.
    //
    // Note `owners` is NOT a join on `owningIdentifiers` and never was: owners are
    // the `issue_work_products` rows carrying this key, each already bound to its
    // own issue, while `owningIdentifiers` is provenance copied off the PR. Neither
    // set contains the other -- #3114 above declares more than it returns, and
    // Blockcast/paperclip#3114 returns three owners while all three rows declare
    // only one. That is why completeness cannot be derived from either field alone.
    const returnedIdentifiers = new Set(owners.map((owner) => owner.issue.identifier));
    // The declaration is read off WEBHOOK rows only, and that is a correctness
    // bound rather than a preference. `metadata.owningIdentifiers` has exactly one
    // writer in this codebase -- `routes/github-webhook.ts`, which copies the set
    // off the pull request itself. An `asserted` row's metadata is whatever an
    // agent chose to put there, so reading it here would let a stray agent write
    // decide a safety signal for every caller, and `provenance: "webhook"` is
    // already what the directive calls authoritative.
    const declaringOwners = owners.filter((owner) => owner.provenance === "webhook");
    // Computed as a set difference over values ALREADY in this response: every
    // string here is one the caller can read off `owners[].owningIdentifiers`
    // today. So it discloses nothing new and costs no extra query -- and it is
    // deliberately derived from the READABLE rows only, because a withheld row's
    // metadata would otherwise leak the identifier the filter above exists to
    // withhold.
    //
    // It therefore OVERLAPS `withheldForAuthorizationCount` rather than
    // partitioning with it: an identifier whose row exists here but is withheld
    // from this seat is declared by the readable rows and absent from `owners`, so
    // it appears in both. Do not sum the two -- each is a reason the answer may be
    // short, not a disjoint count of missing owners.
    const unresolvedOwningIdentifiers = [
      ...new Set(declaringOwners.flatMap((owner) => owner.owningIdentifiers ?? [])),
    ]
      .filter((identifier) => !returnedIdentifiers.has(identifier))
      .sort();
    // `owningIdentifiers: null` is "not recorded / unreadable", NOT the empty set,
    // so a response carrying no readable recording cannot state what the artifact
    // declared and the set difference above is computed over nothing.
    //
    // The test is "NO authoritative row states the declaration", not "SOME row does
    // not". Per-row absence is the common and permanent shape, not an anomaly: the
    // field's own docblock in `pull-request-work-products.ts` records that rows
    // whose writer never resolved ownership are "the common case ... load-bearing
    // indefinitely", and `recordedPullRequestOwners` maps an absent field and an
    // unparseable one onto the same `null`. Keyed per row this would fire on most
    // real lookups -- including one where a sibling webhook row carries the PR's
    // full declaration -- and a signal that is false on the common shape is ignored,
    // which is the same fail-open this endpoint exists to remove, reached by
    // over-alerting instead of under-alerting. The declaration is copied off the PR,
    // so ONE readable recording states it in full and any further row is a copy.
    const owningIdentifiersUnrecorded = !declaringOwners.some(
      (owner) => owner.owningIdentifiers !== null,
    );
    const withheldForAuthorizationCount = matches.length - owners.length;
    res.json({
      // Echoed back normalised, so a caller that passed a PR URL can see the
      // key the empty set would have been empty *for*.
      externalId,
      provider,
      type,
      // `case_insensitive` for a GitHub pull request, whose `owner/repo` GitHub
      // itself treats case-insensitively; `exact` for everything else, because a
      // git branch key names a ref and refs ARE case-sensitive. The PR number is
      // matched exactly either way -- digits do not fold.
      externalIdMatch,
      owners: owners.map((owner) => ({
        provenance: owner.provenance,
        issueId: owner.issue.id,
        identifier: owner.issue.identifier,
        title: owner.issue.title,
        status: owner.issue.status,
        projectId: owner.issue.projectId,
        assigneeAgentId: owner.issue.assigneeAgentId,
        assigneeUserId: owner.issue.assigneeUserId,
        owningIdentifiers: owner.owningIdentifiers,
        // PEN-5836: the owner/mention discriminator, computed here instead of
        // left to each caller. `owners` contains every row the PR references
        // anywhere, and `provenance` does not separate them -- a mentioning row
        // is `"webhook"` too -- so a caller reading `provenance` as the binding
        // records constraints on rows with no relation to the PR. Deriving it
        // once, in the code that owns the null-vs-empty meaning of
        // `owningIdentifiers`, is what keeps the `null` arm from being lost to
        // a caller-side `?? []`.
        relation: pullRequestOwnershipRelation(owner.issue.identifier, owner.owningIdentifiers),
        workProduct: owner.workProduct,
      })),
      // An empty `owners` is ambiguous on its own -- no such PR, or none this
      // seat may read. Reporting the withheld count keeps the caller from
      // reading an authorization result as an absence of ownership, which is
      // the precise misreading this endpoint exists to remove.
      withheldForAuthorizationCount,
      // The declared owners this answer does not contain, whatever the cause:
      // another company's identifier space, a deleted or mistyped identifier, or
      // a row that exists here but carries no binding for this artifact. One
      // field rather than one per cause, because the caller's next action is the
      // same in every case -- go and look, do not assume you have seen them all.
      unresolvedOwningIdentifiers,
      // `true` means this answer carries no authoritative recording of what the
      // artifact declared, so its completeness is UNVERIFIABLE -- which is not the
      // same claim as "owners are missing". An artifact with no webhook row at all
      // lands here, and so does one whose only recording could not be parsed.
      owningIdentifiersUnrecorded,
      // The question a caller actually has, answered here instead of left to be
      // re-derived from three fields. A pre-write safety control is read under
      // time pressure, so the directive names THIS and nothing else; every
      // incompleteness cause above folds into it, and it fails toward `false`.
      //
      // `true` is "verified complete", so `false` spans both "owners are missing"
      // and "this cannot be confirmed". The directive is worded for that, because
      // the caller's next action is identical either way.
      ownerListComplete:
        withheldForAuthorizationCount === 0
        && unresolvedOwningIdentifiers.length === 0
        && !owningIdentifiersUnrecorded,
    });
  });

  router.get("/issues/:id/external-objects", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const objects = await externalObjectsSvc.listForIssue(issue.id);
    res.json(objects);
  });

  router.get("/issues/:id/external-object-summary", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const summary = await externalObjectsSvc.getIssueSummary(issue.id);
    res.json(summary);
  });

  router.post("/companies/:companyId/issues/external-object-summaries", validate(externalObjectSummariesSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const requestedIssueIds = [...new Set(req.body.issueIds as string[])];
    const candidateIssues = requestedIssueIds.length > 0
      ? await db
        .select({
          id: issueRows.id,
          companyId: issueRows.companyId,
          projectId: issueRows.projectId,
          parentId: issueRows.parentId,
          assigneeAgentId: issueRows.assigneeAgentId,
          assigneeUserId: issueRows.assigneeUserId,
          status: issueRows.status,
        })
        .from(issueRows)
        .where(and(eq(issueRows.companyId, companyId), inArray(issueRows.id, requestedIssueIds)))
      : [];
    const readableIssueIds = (await filterIssuesForActor(req, candidateIssues)).map((issue) => issue.id);
    const summaries = await externalObjectsSvc.getIssueSummaries(companyId, readableIssueIds);
    res.json({ summaries: Object.fromEntries(summaries) });
  });

  router.post("/issues/:id/external-objects/refresh", validate(refreshExternalObjectsSchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    const actor = getActorInfo(req);
    const results = await externalObjectsSvc.refreshIssueObjects(issue.id, {
      companyId: issue.companyId,
      objectIds: req.body.objectIds,
      actor,
    });
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "external_object.refresh_requested",
      entityType: "issue",
      entityId: issue.id,
      details: {
        issueId: issue.id,
        objectIds: results.map((result) => result.object.id),
      },
    });
    res.json({ refreshed: results });
  });

  router.get("/issues/:id/documents", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const docs = await documentsSvc.listIssueDocuments(issue.id, {
      includeSystem: req.query.includeSystem === "true",
    });
    res.json(docs);
  });

  router.get("/issues/:id/documents/:key", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
    if (!keyParsed.success) {
      res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
      return;
    }
    const doc = await documentsSvc.getIssueDocumentByKey(issue.id, keyParsed.data);
    if (!doc) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    if (!shouldIncludeDocumentAnnotations(req)) {
      res.json(doc);
      return;
    }
    const annotations = await documentAnnotationsSvc.listThreadsForIssueDocument(issue.id, keyParsed.data, {
      status: "open",
      includeComments: shouldIncludeDocumentAnnotationComments(req),
    });
    res.json({ ...doc, annotations });
  });

  router.get("/issues/:id/documents/:key/annotations", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
    if (!keyParsed.success) {
      res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
      return;
    }
    const status = req.query.status === "resolved" || req.query.status === "all" ? req.query.status : "open";
    const threads = await documentAnnotationsSvc.listThreadsForIssueDocument(issue.id, keyParsed.data, {
      status,
      includeComments: parseBooleanQuery(req.query.includeComments),
    });
    res.json(threads);
  });

  router.post(
    "/issues/:id/documents/:key/annotations",
    validate(createDocumentAnnotationThreadSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
      if (!issue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (!(await assertDeliverableMutationAllowedByRunContext(req, res, issue, "annotation"))) return;
      const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
      if (!keyParsed.success) {
        res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
        return;
      }

      const { actor, annotationActor } = annotationActorInput(req);
      const referenceSummaryBefore = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const thread = await documentAnnotationsSvc.createThread(issue.id, keyParsed.data, req.body, annotationActor);
      const firstComment = thread.comments[0];
      if (firstComment) await issueReferencesSvc.syncAnnotationComment(firstComment.id);
      const referenceSummaryAfter = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const referenceDiff = issueReferencesSvc.diffIssueReferenceSummary(referenceSummaryBefore, referenceSummaryAfter);

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.document_annotation_thread_created",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: thread.documentKey,
          documentKey: thread.documentKey,
          documentId: thread.documentId,
          threadId: thread.id,
          commentId: firstComment?.id ?? null,
          revisionNumber: thread.currentRevisionNumber,
          quote: thread.selectedText.slice(0, 240),
          ...summarizeIssueReferenceActivityDetails({
            addedReferencedIssues: referenceDiff.addedReferencedIssues.map(summarizeIssueRelationForActivity),
            removedReferencedIssues: referenceDiff.removedReferencedIssues.map(summarizeIssueRelationForActivity),
            currentReferencedIssues: referenceDiff.currentReferencedIssues.map(summarizeIssueRelationForActivity),
          }),
        },
      });

      res.status(201).json(thread);
    },
  );

  router.get("/issues/:id/documents/:key/annotations/:threadId", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
    if (!keyParsed.success) {
      res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
      return;
    }
    const thread = await documentAnnotationsSvc.getThreadForIssueDocument(
      issue.id,
      keyParsed.data,
      req.params.threadId as string,
    );
    if (!thread) {
      res.status(404).json({ error: "Annotation thread not found" });
      return;
    }
    res.json(thread);
  });

  router.post(
    "/issues/:id/documents/:key/annotations/:threadId/comments",
    validate(createDocumentAnnotationCommentSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
      if (!issue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (!(await assertDeliverableMutationAllowedByRunContext(req, res, issue, "annotation"))) return;
      const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
      if (!keyParsed.success) {
        res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
        return;
      }

      const { actor, annotationActor } = annotationActorInput(req);
      const referenceSummaryBefore = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const comment = await documentAnnotationsSvc.addComment(
        issue.id,
        keyParsed.data,
        req.params.threadId as string,
        req.body,
        annotationActor,
      );
      await issueReferencesSvc.syncAnnotationComment(comment.id);
      const referenceSummaryAfter = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const referenceDiff = issueReferencesSvc.diffIssueReferenceSummary(referenceSummaryBefore, referenceSummaryAfter);

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.document_annotation_comment_added",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: keyParsed.data,
          documentKey: keyParsed.data,
          threadId: comment.threadId,
          commentId: comment.id,
          bodySnippet: comment.body.slice(0, 120),
          ...summarizeIssueReferenceActivityDetails({
            addedReferencedIssues: referenceDiff.addedReferencedIssues.map(summarizeIssueRelationForActivity),
            removedReferencedIssues: referenceDiff.removedReferencedIssues.map(summarizeIssueRelationForActivity),
            currentReferencedIssues: referenceDiff.currentReferencedIssues.map(summarizeIssueRelationForActivity),
          }),
        },
      });

      res.status(201).json(comment);
    },
  );

  router.patch(
    "/issues/:id/documents/:key/annotations/:threadId",
    validate(updateDocumentAnnotationThreadSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
      if (!issue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (!(await assertDeliverableMutationAllowedByRunContext(req, res, issue, "annotation"))) return;
      const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
      if (!keyParsed.success) {
        res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
        return;
      }
      const { actor, annotationActor } = annotationActorInput(req);
      const thread = await documentAnnotationsSvc.updateThread(
        issue.id,
        keyParsed.data,
        req.params.threadId as string,
        req.body,
        annotationActor,
      );
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: thread.status === "resolved"
          ? "issue.document_annotation_thread_resolved"
          : "issue.document_annotation_thread_reopened",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: thread.documentKey,
          documentKey: thread.documentKey,
          documentId: thread.documentId,
          threadId: thread.id,
          status: thread.status,
        },
      });
      res.json(thread);
    },
  );

  router.put("/issues/:id/documents/:key", validate(upsertIssueDocumentSchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    // Key must be parsed BEFORE the run-class gate: it decides whether a
    // status-only run is writing the one document key it is allowed (BLO-25868).
    const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
    if (!keyParsed.success) {
      res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
      return;
    }
    if (!(await assertDeliverableMutationAllowedByRunContext(req, res, issue, "document", keyParsed.data))) return;

    const actor = getActorInfo(req);
    const sourceTrust = await sourceTrustForActorWrite(issue, actor);
    const referenceSummaryBefore = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
    const result = await documentsSvc.upsertIssueDocument({
      issueId: issue.id,
      key: keyParsed.data,
      title: req.body.title ?? null,
      format: req.body.format,
      body: req.body.body,
      changeSummary: req.body.changeSummary ?? null,
      baseRevisionId: req.body.baseRevisionId ?? null,
      createdByAgentId: actor.agentId ?? null,
      createdByUserId: actor.actorType === "user" ? actor.actorId : null,
      createdByRunId: actor.runId ?? null,
      sourceTrust,
      lockedDocumentStrategy: req.actor.type === "agent" ? "create_new_document" : "conflict",
    });
    const doc = result.document;
    const redirectedFromLockedDocument =
      "redirectedFromLockedDocument" in result ? result.redirectedFromLockedDocument : null;
    await issueReferencesSvc.syncDocument(doc.id);
    await externalObjectsSvc.syncDocumentSafely(doc.id);
    const referenceSummaryAfter = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
    const referenceDiff = issueReferencesSvc.diffIssueReferenceSummary(referenceSummaryBefore, referenceSummaryAfter);
    const remappedAnnotations = result.created
      ? []
      : await documentAnnotationsSvc.remapOpenThreadsForDocument({
        issueId: issue.id,
        key: doc.key,
        documentId: doc.id,
        nextRevisionId: doc.latestRevisionId,
        nextRevisionNumber: doc.latestRevisionNumber,
        nextBody: doc.body,
      });

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: result.created ? "issue.document_created" : "issue.document_updated",
      entityType: "issue",
      entityId: issue.id,
      details: {
        key: doc.key,
        documentId: doc.id,
        title: doc.title,
        format: doc.format,
        revisionNumber: doc.latestRevisionNumber,
        redirectedFromLockedDocument,
        ...summarizeIssueReferenceActivityDetails({
          addedReferencedIssues: referenceDiff.addedReferencedIssues.map(summarizeIssueRelationForActivity),
          removedReferencedIssues: referenceDiff.removedReferencedIssues.map(summarizeIssueRelationForActivity),
          currentReferencedIssues: referenceDiff.currentReferencedIssues.map(summarizeIssueRelationForActivity),
        }),
      },
    });

    for (const remap of remappedAnnotations) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.document_annotation_remapped",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: doc.key,
          documentId: doc.id,
          threadId: remap.thread.id,
          revisionNumber: doc.latestRevisionNumber,
          anchorState: remap.thread.anchorState,
          anchorConfidence: remap.thread.anchorConfidence,
          snapshotId: remap.snapshot.id,
        },
      });
    }

    if (!result.created) {
      const expiredInteractions = await issueThreadInteractionService(db).expireStaleRequestConfirmationsForIssueDocument(
        issue,
        {
          id: doc.id,
          key: doc.key,
          latestRevisionId: doc.latestRevisionId,
          latestRevisionNumber: doc.latestRevisionNumber,
        },
        {
          agentId: actor.agentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
        },
      );
      await logExpiredRequestConfirmations({
        issue,
        interactions: expiredInteractions,
        actor,
        source: "issue.document_updated",
      });
    }

    await revalidateActiveSourceRecoveryAfterCommittedWrite({
      issue,
      trigger: "document",
      actor,
      documentChanged: true,
    });

    res.status(result.created ? 201 : 200).json(doc);
  });

  router.post("/issues/:id/documents/:key/lock", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Board authentication required" });
      return;
    }
    const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
    if (!keyParsed.success) {
      res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
      return;
    }

    const actor = getActorInfo(req);
    const result = await documentsSvc.lockIssueDocument({
      issueId: issue.id,
      key: keyParsed.data,
      lockedByAgentId: actor.agentId ?? null,
      lockedByUserId: actor.actorType === "user" ? actor.actorId : null,
    });

    if (result.changed) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.document_locked",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: result.document.key,
          documentId: result.document.id,
          title: result.document.title,
          lockedAt: result.document.lockedAt,
        },
      });
    }

    res.json(result.document);
  });

  router.post("/issues/:id/documents/:key/unlock", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Board authentication required" });
      return;
    }
    const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
    if (!keyParsed.success) {
      res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
      return;
    }

    const actor = getActorInfo(req);
    const result = await documentsSvc.unlockIssueDocument(issue.id, keyParsed.data);

    if (result.changed) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.document_unlocked",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: result.document.key,
          documentId: result.document.id,
          title: result.document.title,
        },
      });
    }

    res.json(result.document);
  });

  // PEN-5876: readable revision history for the guarded scalar text field set.
  // Read-only and gated by the ordinary issue read check — history is evidence,
  // so anyone who may read the field may read how it got there.
  router.get("/issues/:id/field-revisions", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const limitRaw = Number.parseInt(String(req.query.limit ?? "50"), 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 50;
    const revisions = await svc.listFieldRevisions(issue.id, limit);
    res.json({
      issueId: issue.id,
      // Echo the pointer so a caller can read the history and take a base
      // revision for its next write in one round trip.
      latestFieldRevisionId: issue.latestFieldRevisionId ?? null,
      latestFieldRevisionNumber: issue.latestFieldRevisionNumber ?? 0,
      revisions,
    });
  });

  router.get("/issues/:id/documents/:key/revisions", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
    if (!keyParsed.success) {
      res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
      return;
    }
    const revisions = await documentsSvc.listIssueDocumentRevisions(issue.id, keyParsed.data);
    res.json(revisions);
  });

  router.post(
    "/issues/:id/documents/:key/revisions/:revisionId/restore",
    validate(restoreIssueDocumentRevisionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const revisionId = req.params.revisionId as string;
      const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
      if (!issue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      if (!(await assertDeliverableMutationAllowedByRunContext(req, res, issue, "document"))) return;
      const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
      if (!keyParsed.success) {
        res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
        return;
      }

      const actor = getActorInfo(req);
      const referenceSummaryBefore = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const result = await documentsSvc.restoreIssueDocumentRevision({
        issueId: issue.id,
        key: keyParsed.data,
        revisionId,
        createdByAgentId: actor.agentId ?? null,
        createdByUserId: actor.actorType === "user" ? actor.actorId : null,
      });
      await issueReferencesSvc.syncDocument(result.document.id);
      const referenceSummaryAfter = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      await externalObjectsSvc.syncDocumentSafely(result.document.id);
      const referenceDiff = issueReferencesSvc.diffIssueReferenceSummary(referenceSummaryBefore, referenceSummaryAfter);
      const remappedAnnotations = await documentAnnotationsSvc.remapOpenThreadsForDocument({
        issueId: issue.id,
        key: result.document.key,
        documentId: result.document.id,
        nextRevisionId: result.document.latestRevisionId,
        nextRevisionNumber: result.document.latestRevisionNumber,
        nextBody: result.document.body,
      });

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.document_restored",
        entityType: "issue",
        entityId: issue.id,
        details: {
          key: result.document.key,
          documentId: result.document.id,
          title: result.document.title,
          format: result.document.format,
          revisionNumber: result.document.latestRevisionNumber,
          restoredFromRevisionId: result.restoredFromRevisionId,
          restoredFromRevisionNumber: result.restoredFromRevisionNumber,
          ...summarizeIssueReferenceActivityDetails({
            addedReferencedIssues: referenceDiff.addedReferencedIssues.map(summarizeIssueRelationForActivity),
            removedReferencedIssues: referenceDiff.removedReferencedIssues.map(summarizeIssueRelationForActivity),
            currentReferencedIssues: referenceDiff.currentReferencedIssues.map(summarizeIssueRelationForActivity),
          }),
        },
      });

      for (const remap of remappedAnnotations) {
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.document_annotation_remapped",
          entityType: "issue",
          entityId: issue.id,
          details: {
            key: result.document.key,
            documentId: result.document.id,
            threadId: remap.thread.id,
            revisionNumber: result.document.latestRevisionNumber,
            anchorState: remap.thread.anchorState,
            anchorConfidence: remap.thread.anchorConfidence,
            snapshotId: remap.snapshot.id,
          },
        });
      }

      const expiredInteractions = await issueThreadInteractionService(db).expireStaleRequestConfirmationsForIssueDocument(
        issue,
        {
          id: result.document.id,
          key: result.document.key,
          latestRevisionId: result.document.latestRevisionId,
          latestRevisionNumber: result.document.latestRevisionNumber,
        },
        {
          agentId: actor.agentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
        },
      );
      await logExpiredRequestConfirmations({
        issue,
        interactions: expiredInteractions,
        actor,
        source: "issue.document_restored",
      });

      await revalidateActiveSourceRecoveryAfterCommittedWrite({
        issue,
        trigger: "document",
        actor,
        documentChanged: true,
      });

      res.json(result.document);
    },
  );

  router.delete("/issues/:id/documents/:key", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Board authentication required" });
      return;
    }
    const keyParsed = issueDocumentKeySchema.safeParse(String(req.params.key ?? "").trim().toLowerCase());
    if (!keyParsed.success) {
      res.status(400).json({ error: "Invalid document key", details: keyParsed.error.issues });
      return;
    }
    const referenceSummaryBefore = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
    const removed = await documentsSvc.deleteIssueDocument(issue.id, keyParsed.data);
    if (!removed) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    await issueReferencesSvc.deleteDocumentSource(removed.id);
    const referenceSummaryAfter = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
    if (removed) await externalObjectsSvc.syncDocumentSafely(removed.id);
    const referenceDiff = issueReferencesSvc.diffIssueReferenceSummary(referenceSummaryBefore, referenceSummaryAfter);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.document_deleted",
      entityType: "issue",
      entityId: issue.id,
      details: {
        key: removed.key,
        documentId: removed.id,
        title: removed.title,
        ...summarizeIssueReferenceActivityDetails({
          addedReferencedIssues: referenceDiff.addedReferencedIssues.map(summarizeIssueRelationForActivity),
          removedReferencedIssues: referenceDiff.removedReferencedIssues.map(summarizeIssueRelationForActivity),
          currentReferencedIssues: referenceDiff.currentReferencedIssues.map(summarizeIssueRelationForActivity),
        }),
      },
    });
    const expiredInteractions = await issueThreadInteractionService(db).expireStaleRequestConfirmationsForIssueDocument(
      issue,
      {
        id: removed.id,
        key: removed.key,
        latestRevisionId: null,
        latestRevisionNumber: null,
      },
      {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
      },
    );
    await logExpiredRequestConfirmations({
      issue,
      interactions: expiredInteractions,
      actor,
      source: "issue.document_deleted",
    });
    await revalidateActiveSourceRecoveryAfterCommittedWrite({
      issue,
      trigger: "document",
      actor,
      documentChanged: true,
    });
    res.json({ ok: true });
  });

  router.post("/issues/:id/work-products", validate(createIssueWorkProductSchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    if (!(await assertDeliverableMutationAllowedByRunContext(req, res, issue))) return;
    const actor = getActorInfo(req);
    const createInput = {
      ...req.body,
      projectId: req.body.projectId ?? issue.projectId ?? null,
      sourceTrust: await sourceTrustForActorWrite(issue, actor),
    };
    const createdByRunId = await resolveWorkProductCreatedByRunId(req, res, issue.companyId, req.body, "create");
    if (createdByRunId === undefined) return;
    createInput.createdByRunId = createdByRunId;
    // PEN-6119. The lookup only ever asks for `owner/repo#123`, so a key stored
    // in any other shape is a row nothing can reach -- `owners: []` with
    // `withheldForAuthorizationCount: 0`, indistinguishable from "this pull
    // request is unowned". Canonicalise here, where `type` and `provider` are
    // both known, rather than in the schema: the update schema is this one made
    // partial, so a PATCH carries neither field.
    const externalIdForWrite = canonicalizeWorkProductExternalIdForWrite({
      type: createInput.type,
      provider: createInput.provider,
      externalId: createInput.externalId,
    });
    if (!externalIdForWrite.ok) {
      res.status(400).json({
        error: externalIdForWrite.message,
        code: "work_product_external_id_not_canonical",
      });
      return;
    }
    if (externalIdForWrite.externalId !== undefined) {
      createInput.externalId = externalIdForWrite.externalId;
    }
    if (requiresPaperclipAttachmentMetadata(createInput)) {
      createInput.metadata = await canonicalizePaperclipArtifactMetadata({
        issue,
        metadata: req.body.metadata ?? null,
      });
    }
    const product = await workProductsSvc.createForIssue(issue.id, issue.companyId, createInput)
      .catch((error: unknown) => {
        if (!isWorkProductExternalIdentityConflict(error)) throw error;
        return "external_identity_conflict" as const;
      });
    if (product === "external_identity_conflict") {
      res.status(409).json({
        error: `This issue already owns a ${createInput.provider} ${createInput.type} work product `
          + `with externalId ${JSON.stringify(createInput.externalId)}. Patch that row rather than `
          + "creating a second one.",
        code: "work_product_external_identity_conflict",
      });
      return;
    }
    if (!product) {
      res.status(422).json({ error: "Invalid work product payload" });
      return;
    }
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.work_product_created",
      entityType: "issue",
      entityId: issue.id,
      details: { workProductId: product.id, type: product.type, provider: product.provider },
    });
    await revalidateActiveSourceRecoveryAfterCommittedWrite({
      issue,
      trigger: "work_product",
      actor,
      workProductChanged: true,
    });
    res.status(201).json(product);
  });

  router.post("/issues/:id/low-trust/promotions", validate(promoteLowTrustOutputSchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    if (!(await assertDeliverableMutationAllowedByRunContext(req, res, issue))) return;
    const actor = getActorInfo(req);
    if (await sourceTrustForActorWrite(issue, actor)) {
      res.status(403).json({ error: "Low-trust actors cannot promote quarantined output" });
      return;
    }
    const sourceTrust = await lookupLowTrustSourceArtifact({
      issueId: issue.id,
      artifactKind: req.body.sourceArtifactKind,
      artifactId: req.body.sourceArtifactId,
    });
    if (!sourceTrust) {
      res.status(404).json({ error: "Low-trust source artifact not found" });
      return;
    }
    if (!isLowTrustQuarantined(sourceTrust)) {
      res.status(422).json({ error: "Source artifact is not quarantined low-trust output" });
      return;
    }

    const promotedAt = new Date();
    const promotionTrust = buildPromotedSourceTrust({
      sourceIssueId: issue.id,
      sourceArtifactKind: req.body.sourceArtifactKind,
      sourceArtifactId: req.body.sourceArtifactId,
      promotedByActorType: actor.actorType,
      promotedByActorId: actor.actorId,
      promotedAt,
    });
    const product = await db.transaction(async (tx) => {
      const markPromoted = { sourceTrust: promotionTrust, updatedAt: promotedAt };
      const updatedSource = await (async () => {
        if (req.body.sourceArtifactKind === "issue") {
          return tx
            .update(issueRows)
            .set(markPromoted)
            .where(and(
              eq(issueRows.id, req.body.sourceArtifactId),
              eq(issueRows.sourceTrust, sourceTrust),
            ))
            .returning({ id: issueRows.id });
        }
        if (req.body.sourceArtifactKind === "comment") {
          return tx
            .update(issueComments)
            .set(markPromoted)
            .where(and(
              eq(issueComments.id, req.body.sourceArtifactId),
              eq(issueComments.issueId, issue.id),
              eq(issueComments.sourceTrust, sourceTrust),
            ))
            .returning({ id: issueComments.id });
        }
        if (req.body.sourceArtifactKind === "document") {
          return tx
            .update(documents)
            .set(markPromoted)
            .where(and(
              eq(documents.id, req.body.sourceArtifactId),
              eq(documents.sourceTrust, sourceTrust),
            ))
            .returning({ id: documents.id });
        }
        return tx
          .update(issueWorkProducts)
          .set(markPromoted)
          .where(and(
            eq(issueWorkProducts.id, req.body.sourceArtifactId),
            eq(issueWorkProducts.issueId, issue.id),
            eq(issueWorkProducts.sourceTrust, sourceTrust),
          ))
          .returning({ id: issueWorkProducts.id });
      })();
      if (!updatedSource[0]) return null;

      return tx
        .insert(issueWorkProducts)
        .values({
          companyId: issue.companyId,
          issueId: issue.id,
          projectId: issue.projectId ?? null,
          type: "artifact",
          provider: "paperclip",
          externalId: req.body.sourceArtifactId,
          title: req.body.title,
          status: "approved",
          reviewState: "approved",
          isPrimary: false,
          healthStatus: "unknown",
          summary: req.body.summary,
          metadata: {
            promotion: {
              sourceArtifactKind: req.body.sourceArtifactKind,
              sourceArtifactId: req.body.sourceArtifactId,
            },
          },
          sourceTrust: promotionTrust,
          createdByRunId: actor.runId ?? null,
        })
        .returning()
        .then((rows) => rows[0] ?? null);
    });
    if (!product) {
      res.status(422).json({ error: "Source artifact is not quarantined low-trust output" });
      return;
    }

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.low_trust_output_promoted",
      entityType: "issue",
      entityId: issue.id,
      details: {
        sourceArtifacts: [{
          artifactKind: req.body.sourceArtifactKind,
          artifactId: req.body.sourceArtifactId,
        }],
        reviewerPrincipal: {
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
        },
        targetIssueId: issue.id,
        promotedWorkProductId: product.id,
        decision: "promoted",
      },
    });

    res.status(201).json(product);
  });

  router.patch("/work-products/:id", validate(updateIssueWorkProductSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, workProductsSvc.getById(id), "Work product not found");
    if (!existing) return;
    const issue = await svc.getById(existing.issueId);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    if (!(await assertDeliverableMutationAllowedByRunContext(req, res, issue))) return;
    const actor = getActorInfo(req);
    const patch = { ...req.body };
    const createdByRunId = await resolveWorkProductCreatedByRunId(req, res, existing.companyId, req.body, "update");
    if (createdByRunId === undefined && Object.prototype.hasOwnProperty.call(req.body, "createdByRunId")) return;
    if (createdByRunId !== undefined) patch.createdByRunId = createdByRunId;
    // PEN-6119, the same guard as the create route. The effective type/provider
    // come from the patch where it names them and from the stored row where it
    // does not, which is why this cannot live in the schema.
    //
    // It judges only the value this request WRITES. A PATCH that leaves the
    // row's SCOPE and its key alone is not refused because the stored key is
    // non-canonical: that would block unrelated edits -- a title fix, a status
    // move -- on the legacy rows written before this guard existed, which is a
    // regression and repairs nothing.
    //
    // `type` and `provider` are patchable on their own, though, and MOVING a
    // row into the guarded `(github, pull_request)` space writes its key in
    // every sense that matters here. `PATCH {type: "pull_request"}` on a github
    // `artifact` row keyed `owner/repo:path@sha`, or `PATCH {provider:
    // "github"}` on a gitlab `pull_request` row, would otherwise land a key the
    // lookup can never ask for -- this same defect, reached one field over.
    //
    // The trigger is the scope CHANGING, not the body merely naming `type` or
    // `provider`. Re-sending a row's existing type alongside a title edit moves
    // nothing, and refusing it would reintroduce exactly the legacy-row
    // regression the paragraph above rules out.
    const bodyNamesExternalId = Object.prototype.hasOwnProperty.call(req.body, "externalId");
    const effectiveType = patch.type ?? existing.type;
    const effectiveProvider = patch.provider ?? existing.provider;
    const workProductScopeChanged = effectiveType !== existing.type
      || effectiveProvider !== existing.provider;
    if (bodyNamesExternalId || workProductScopeChanged) {
      const externalIdForWrite = canonicalizeWorkProductExternalIdForWrite({
        type: effectiveType,
        provider: effectiveProvider,
        externalId: bodyNamesExternalId ? patch.externalId : existing.externalId,
      });
      if (!externalIdForWrite.ok) {
        res.status(400).json({
          error: externalIdForWrite.message,
          code: "work_product_external_id_not_canonical",
        });
        return;
      }
      // A scope-only PATCH writes `externalId` only where canonicalising it
      // actually changed something -- a row moving OUT of the guarded space, or
      // one whose key was already canonical, must not have a column the request
      // never mentioned rewritten underneath it.
      if (bodyNamesExternalId || externalIdForWrite.externalId !== existing.externalId) {
        patch.externalId = externalIdForWrite.externalId;
      }
    }
    if (requiresPaperclipAttachmentMetadata(patch, existing)) {
      if (patch.metadata !== undefined) {
        patch.metadata = await canonicalizePaperclipArtifactMetadata({
          issue,
          metadata: patch.metadata ?? null,
        });
      } else if (!requiresPaperclipAttachmentMetadata(existing)) {
        res.status(422).json({ error: "Attachment-backed artifact metadata is required" });
        return;
      }
    }
    const sourceTrust = await sourceTrustForActorWrite(issue, actor);
    const product = await workProductsSvc.update(id, {
      ...patch,
      // BLO-19566: an actor edit never *inherits* provenance -- it restamps it
      // with the actor's own resolution, which is null at standard trust.
      //
      // Webhook-written PR rows carry system source-trust, and productivity
      // review treats exactly those rows as progress-eligible evidence keyed on
      // `updatedAt`. Conditionally spreading `sourceTrust` left the system stamp
      // in place on an actor write while `update()` refreshed `updatedAt`, so an
      // assignee could PATCH a stale webhook row and manufacture fresh, trusted
      // evidence about their own issue. Clearing it demotes the row to an
      // ordinary actor-authored work product, which the review ignores.
      sourceTrust: sourceTrust ?? null,
    }).catch((error: unknown) => {
      if (!isWorkProductExternalIdentityConflict(error)) throw error;
      return "external_identity_conflict" as const;
    });
    if (product === "external_identity_conflict") {
      // The key this patch would have landed. On a scope-only PATCH that is the
      // row's existing key, which the body never named -- reading
      // `patch.externalId` there would report `externalId undefined`.
      const conflictingExternalId = patch.externalId !== undefined ? patch.externalId : existing.externalId;
      res.status(409).json({
        error: `This issue already owns a ${effectiveProvider} `
          + `${effectiveType} work product with externalId `
          + `${JSON.stringify(conflictingExternalId)}. Patch that row rather than pointing a second one `
          + "at the same artifact.",
        code: "work_product_external_identity_conflict",
      });
      return;
    }
    if (!product) {
      res.status(404).json({ error: "Work product not found" });
      return;
    }
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.work_product_updated",
      entityType: "issue",
      entityId: existing.issueId,
      details: { workProductId: product.id, changedKeys: Object.keys(req.body).sort() },
    });
    await revalidateActiveSourceRecoveryAfterCommittedWrite({
      issue,
      trigger: "work_product",
      actor,
      workProductChanged: true,
    });
    res.json(product);
  });

  router.delete("/work-products/:id", async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, workProductsSvc.getById(id), "Work product not found");
    if (!existing) return;
    const issue = await svc.getById(existing.issueId);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    // BLO-29150: `workProductsSvc.remove` is a hard `db.delete`, so the same
    // rule as DELETE /issues/:id applies — a run lock left stale by a
    // reassignment is not authority to destroy the row.
    if (
      !(await assertAgentIssueMutationAllowed(req, res, issue, {
        requireAssignmentForRunLockAuthority: true,
      }))
    ) {
      return;
    }
    if (!(await assertDeliverableMutationAllowedByRunContext(req, res, issue))) return;
    const removed = await workProductsSvc.remove(id);
    if (!removed) {
      res.status(404).json({ error: "Work product not found" });
      return;
    }
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.work_product_deleted",
      entityType: "issue",
      entityId: existing.issueId,
      details: { workProductId: removed.id, type: removed.type },
    });
    await revalidateActiveSourceRecoveryAfterCommittedWrite({
      issue,
      trigger: "work_product",
      actor,
      workProductChanged: true,
    });
    res.json(removed);
  });

  router.post("/issues/:id/read", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Board authentication required" });
      return;
    }
    if (!req.actor.userId) {
      res.status(403).json({ error: "Board user context required" });
      return;
    }
    const readState = await svc.markRead(issue.companyId, issue.id, req.actor.userId, new Date());
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.read_marked",
      entityType: "issue",
      entityId: issue.id,
      details: { userId: req.actor.userId, lastReadAt: readState.lastReadAt },
    });
    res.json(readState);
  });

  router.delete("/issues/:id/read", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Board authentication required" });
      return;
    }
    if (!req.actor.userId) {
      res.status(403).json({ error: "Board user context required" });
      return;
    }
    const removed = await svc.markUnread(issue.companyId, issue.id, req.actor.userId);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.read_unmarked",
      entityType: "issue",
      entityId: issue.id,
      details: { userId: req.actor.userId },
    });
    res.json({ id: issue.id, removed });
  });

  async function resolveInboxArchiveTarget(
    req: Request,
    issue: { id: string; companyId: string },
  ) {
    if (req.actor.type === "board") {
      if (!req.actor.userId) throw forbidden("Board user context required", { code: "inbox_target_user_unresolved" });
      return {
        userId: req.actor.userId,
        targetResolvedFrom: "responsible_user" as const,
        policyMode: null,
      };
    }
    if (req.actor.type !== "agent") throw unauthorized("Authentication required");

    const explicitUserId = typeof req.body?.userId === "string" ? req.body.userId.trim() || null : null;
    const responsibleUserId = req.actor.onBehalfOfUserId?.trim() || null;
    const userId = explicitUserId ?? responsibleUserId;
    if (!userId) {
      throw forbidden("Inbox target user could not be resolved", { code: "inbox_target_user_unresolved" });
    }

    const decision = await access.decide({
      actor: req.actor,
      action: "inbox:manage",
      resource: { type: "issue", companyId: issue.companyId, issueId: issue.id },
      scope: { userId },
    });
    if (!decision.allowed) {
      const code = decision.reason === "inbox_management_disabled"
        ? "inbox_management_disabled"
        : decision.reason === "inbox_agent_not_allowed" || decision.reason === "deny_low_trust_boundary"
          ? "inbox_agent_not_allowed"
          : decision.reason === "inbox_target_user_unresolved"
            ? "inbox_target_user_unresolved"
            : userId !== responsibleUserId
              ? "inbox_cross_user_grant_required"
              : "inbox_agent_not_allowed";
      throw forbidden(decision.explanation, { code, reason: decision.reason });
    }

    return {
      userId,
      targetResolvedFrom: explicitUserId ? "explicit" as const : "responsible_user" as const,
      policyMode: decision.inboxPolicyMode ?? "open",
    };
  }

  router.post("/issues/:id/inbox-archive", validate(inboxArchiveBodySchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    const target = await resolveInboxArchiveTarget(req, issue);
    const actor = getActorInfo(req);
    const archiveState = await svc.archiveInbox(issue.companyId, issue.id, target.userId, new Date(), {
      archivedByActorType: req.actor.type === "agent" ? "agent" : "user",
      archivedByAgentId: actor.agentId,
      archivedByRunId: actor.runId,
    });
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.inbox_archived",
      entityType: "issue",
      entityId: issue.id,
      details: {
        userId: target.userId,
        archivedAt: archiveState.archivedAt,
        targetResolvedFrom: target.targetResolvedFrom,
        ...(target.policyMode ? { policyMode: target.policyMode } : {}),
      },
    });
    res.json(archiveState);
  });

  router.delete("/issues/:id/inbox-archive", validate(inboxArchiveBodySchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    const target = await resolveInboxArchiveTarget(req, issue);
    const removed = await svc.unarchiveInbox(issue.companyId, issue.id, target.userId);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.inbox_unarchived",
      entityType: "issue",
      entityId: issue.id,
      details: {
        userId: target.userId,
        targetResolvedFrom: target.targetResolvedFrom,
        ...(target.policyMode ? { policyMode: target.policyMode } : {}),
      },
    });
    res.json(removed ?? { ok: true, userId: target.userId });
  });

  /**
   * PEN-5511: this route answers through the `issue_approvals` join, so it returns
   * LINKED cards and nothing else. A card that was never linked to the row it is
   * about is absent, and the bare array carries no marker saying so — a short list
   * is indistinguishable at the call site from a row that genuinely has fewer asks,
   * and the error runs in the direction that UNDERSTATES board exposure.
   *
   * `includeLinkCoverage=true` switches the body to an envelope that reports its own
   * completeness. It is opt-in precisely so it is additive: the CLI, the plugin host
   * and the web client all index the array, and enveloping unconditionally would
   * break them. The MCP tool `paperclipListIssueApprovals` passes it on every call,
   * so the agent readers this defect was found by get the flag by default.
   */
  router.get("/issues/:id/approvals", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (await assertLowTrustControlPlaneDenied(req, res, issue.companyId, issue)) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const approvals = await issueApprovalsSvc.listApprovalsForIssue(id, {
      // Two independent gates — see `projectApprovalPayloadForRead`. PEN-5225.
      includeAgentConfig: await actorCanReadAgentConfig(req, access, issue.companyId),
      workspaceCommandViewer: await resolveWorkspaceRuntimeViewer(access, req, issue.companyId),
    });
    if (req.query.includeLinkCoverage === "true") {
      res.json({
        approvals,
        linkCoverage: await issueApprovalsSvc.linkCoverageForIssue(
          issue.companyId,
          { id: issue.id, identifier: issue.identifier ?? null },
          {
            // This route is gated on reading the ISSUE; the linked list is in scope
            // for that because those cards hang off a row the caller can read. The
            // candidate count is not: it scans undecided cards company-wide that are
            // NOT linked to this row, which is the approval-read boundary that the
            // `POST` handler below enforces with `assertApprovalReadAllowed` — the
            // same `company_scope:read` verdict this reads. Without this an actor
            // that may read an issue but not approvals (task-bridge keys, skill-test
            // tokens, low-trust presets) would learn how many pending cards elsewhere
            // in the company name it.
            //
            // It degrades rather than 403s because `paperclipListIssueApprovals`
            // passes the flag on every call: refusing would turn a read those actors
            // are entitled to into an error. They get the linked set and a
            // `basis: "approval_read_unavailable"` coverage report, which is the
            // honest answer — null, never `false`.
            approvalReadAllowed: await actorCanReadCompanyScope(req, issue.companyId),
          },
        ),
      });
      return;
    }
    res.json(approvals);
  });

  router.post("/issues/:id/approvals", validate(linkIssueApprovalSchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertApprovalMutationAllowedByRunContext(req, res, issue))) return;
    // BLO-24699: the approval-side half, which create has always run and this route
    // did not — so the doors were equivalent only for actors holding both halves.
    // `GET /issues/:id/approvals` returns linked approvals to any actor that can
    // read the issue, so without this an actor that may mutate its own issue but
    // may not read approvals could attach an arbitrary approval id and read the row
    // back. See `assertApprovalReadAllowed` for who that excludes and why ordinary
    // agents (and so the BLO-23036 escalation path) are unaffected.
    //
    // Ordered *after* the run-context check, where create has it before: the two
    // orderings differ only in which 403 an actor failing both is told about, never
    // in the allow/deny verdict the equivalence contract is about. The cheap
    // status-only refusal is the more specific of the two and names the delegation
    // path an agent needs, and BLO-23036 AC #2 requires that constraint stay visible
    // rather than being masked by a generic boundary message.
    if (!(await assertApprovalReadAllowed(req, res, issue.companyId))) return;
    // PEN-5511: the card side of the decision, read AFTER `assertApprovalReadAllowed`
    // so this lookup is never reachable by an actor that may not read approvals in
    // this company — it must not become an existence oracle for approval ids. It is
    // used only to decide, never reflected in a response, and an unknown id yields
    // `null`, which is the pre-PEN-5511 verdict (and still 404s at `link` below).
    const approvalLinkSubject = await issueApprovalsSvc.getApprovalLinkSubject(
      req.body.approvalId,
    );
    // BLO-24699: the shared evaluator replaces the former
    // `assertAgentIssueMutationAllowed` + `assertCanManageIssueApprovalLinks` pair,
    // so this route and `POST /companies/:companyId/approvals` reach the same
    // verdict. It is a faithful mirror of the mutation helper's boundary that
    // additionally honours the productivity-review grant (BLO-23036), does not
    // seize the issue's checkout lock merely to annotate it, and does not fence the
    // assignee's other runs off a locked pending review (see the evaluator header).
    // The 409 conflict contract for another agent's active checkout is preserved by
    // the evaluator.
    if (!(await assertIssueApprovalLinkAllowed(req, res, issue, approvalLinkSubject))) return;

    const actor = getActorInfo(req);
    await issueApprovalsSvc.link(id, req.body.approvalId, {
      agentId: actor.agentId,
      userId: actor.actorType === "user" ? actor.actorId : null,
    });

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.approval_linked",
      entityType: "issue",
      entityId: issue.id,
      details: { approvalId: req.body.approvalId },
    });

    const approvals = await issueApprovalsSvc.listApprovalsForIssue(id, {
      // Two independent gates — see `projectApprovalPayloadForRead`. PEN-5225.
      includeAgentConfig: await actorCanReadAgentConfig(req, access, issue.companyId),
      workspaceCommandViewer: await resolveWorkspaceRuntimeViewer(access, req, issue.companyId),
    });
    res.status(201).json(approvals);
  });

  router.delete("/issues/:id/approvals/:approvalId", async (req, res) => {
    const id = req.params.id as string;
    const approvalId = req.params.approvalId as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    if (!(await assertApprovalMutationAllowedByRunContext(req, res, issue))) return;
    // BLO-24699: unlink deliberately keeps the privileged CEO/`canCreateAgents`
    // gate that the attach route above dropped. The equivalence argument does not
    // reach here: detaching is not reachable through approval create by any actor,
    // so there is no second door for the two to agree with. It is also the
    // destructive direction — removing a board escalation from the issue it
    // concerns is the context-loss failure BLO-23036 exists to close, and no
    // escalation path depends on an ordinary agent being able to do it. Curation
    // stays privileged; attaching does not.
    if (!(await assertCanManageIssueApprovalLinks(req, res, issue.companyId))) return;

    await issueApprovalsSvc.unlink(id, approvalId);

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.approval_unlinked",
      entityType: "issue",
      entityId: issue.id,
      details: { approvalId },
    });

    res.json({ ok: true });
  });

  router.post("/companies/:companyId/issues", applyCreateIssueStatusDefault, validate(createIssueSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (isSkillTestScopedActor(req)) {
      res.status(403).json({
        error: "Skill-test run tokens cannot create issues.",
        details: {
          scopedIssueId: req.actor.keyScope?.kind === "skill_test" ? req.actor.keyScope.issueId : null,
          securityPrinciples: ["Least Privilege", "Complete Mediation", "Fail Securely"],
        },
      });
      return;
    }
    if (await assertLowTrustControlPlaneDenied(req, res, companyId, null)) return;
    assertNoAgentIssueHostControlledMutation(req, req.body);
    const sanitizedBody = await sanitizeIssueCreateAttribution(db, req, res, companyId, req.body, {
      surface: "issues.create",
    });
    if (!sanitizedBody) return;
    const { watchdogDiscovery: rawWatchdogDiscovery, ...rawCreateBody } = sanitizedBody;
    const watchdogDiscovery = normalizeWatchdogDiscovery(rawWatchdogDiscovery);
    const watchdogProductBugFollowUp = await resolveTaskWatchdogProductBugFollowUp(
      req,
      res,
      companyId,
      watchdogDiscovery,
    );
    if (watchdogProductBugFollowUp === false) return;
    const effectiveParentId = watchdogProductBugFollowUp ? null : rawCreateBody.parentId;
    let createParent: Awaited<ReturnType<typeof svc.getById>> | null = null;
    if (req.actor.type === "agent" && !effectiveParentId && !watchdogProductBugFollowUp && !isTaskBridgeKeyActor(req)) {
      const companyScopeDecision = await access.decide({
        actor: req.actor,
        action: "company_scope:read",
        resource: { type: "company", companyId },
      });
      if (!companyScopeDecision.allowed) {
        res.status(403).json({ error: "Low-trust agents must create child issues inside their assigned boundary" });
        return;
      }
    }
    if (req.actor.type === "agent" && effectiveParentId) {
      createParent = await svc.getById(effectiveParentId);
      if (!createParent || createParent.companyId !== companyId) {
        res.status(404).json({ error: "Parent issue not found" });
        return;
      }
      if (!isTaskBridgeKeyActor(req) && !(await assertIssueReadAllowed(req, res, createParent))) return;
    }
    if (
      !watchdogProductBugFollowUp &&
      !(await assertTaskWatchdogCreateIssueAllowed(req, res, companyId, createParent))
    ) return;
    const normalizedAssigneeAgentId = await normalizeIssueAssigneeAgentReference(
      companyId,
      rawCreateBody.assigneeAgentId as string | null | undefined,
    );
    const actor = getActorInfo(req);
    const runWorkspaceInheritanceSourceIssueId = hasExplicitIssueWorkspaceCreateSelection(rawCreateBody)
      ? null
      : await resolveRunIssueWorkspaceInheritanceSource(companyId, actor);
    const createBody = {
      ...rawCreateBody,
      parentId: effectiveParentId,
      ...(normalizedAssigneeAgentId !== undefined ? { assigneeAgentId: normalizedAssigneeAgentId } : {}),
      ...(runWorkspaceInheritanceSourceIssueId
        ? {
            inheritExecutionWorkspaceFromIssueId: runWorkspaceInheritanceSourceIssueId,
            runDerivedWorkspaceInheritance: true,
          }
        : {}),
      ...(watchdogProductBugFollowUp
        ? {
            description: appendWatchdogDiscoveryContext({
              description: rawCreateBody.description,
              discovery: watchdogProductBugFollowUp.discovery,
              sourceIssue: watchdogProductBugFollowUp.sourceIssue,
              watchdogIssue: watchdogProductBugFollowUp.watchdogIssue,
              stopFingerprint: watchdogProductBugFollowUp.scope.stopFingerprint,
              runId: actor.runId,
            }),
            projectId: rawCreateBody.projectId ?? watchdogProductBugFollowUp.sourceIssue.projectId,
            goalId: rawCreateBody.goalId ?? watchdogProductBugFollowUp.sourceIssue.goalId,
            billingCode: rawCreateBody.billingCode ?? watchdogProductBugFollowUp.sourceIssue.billingCode,
            originKind: TASK_WATCHDOG_PRODUCT_BUG_ORIGIN_KIND,
            originId: watchdogProductBugFollowUp.sourceIssue.id,
            originRunId: actor.runId,
            originFingerprint: [
              TASK_WATCHDOG_PRODUCT_BUG_ORIGIN_KIND,
              watchdogProductBugFollowUp.sourceIssue.id,
              actor.runId ?? randomUUID(),
            ].join(":"),
          }
        : {}),
    };
    if (!(await assertCheapRecoveryIssueAssigneeProfileAllowed(req, res, { companyId }, createBody))) return;
    const createAssignmentScope = {
      projectId: await resolveAssignmentProjectId({
        companyId,
        projectId: createBody.projectId,
        parentIssueId: createBody.parentId,
      }),
      parentIssueId: createBody.parentId ?? null,
      assigneeAgentId: createBody.assigneeAgentId ?? null,
      assigneeUserId: rawCreateBody.assigneeUserId ?? null,
    };
    await assertTaskBridgeCreateAllowed(req, companyId, createAssignmentScope);
    if (rawCreateBody.assigneeAgentId || rawCreateBody.assigneeUserId) {
      await assertCanAssignTasks(req, companyId, createAssignmentScope);
    }
    await assertIssueEnvironmentSelection(companyId, createBody.executionWorkspaceSettings?.environmentId);

    const executionPolicy = applyActorMonitorScheduledBy(
      normalizeIssueExecutionPolicy(createBody.executionPolicy),
      actor.actorType,
    );
    await assertCanManageIssueMonitor(
      access,
      req,
      companyId,
      { assigneeAgentId: createBody.assigneeAgentId ?? null },
      Boolean(executionPolicy?.monitor),
    );
    const issueId = randomUUID();
    const sourceTrust = await sourceTrustForActorWrite({
      id: issueId,
      companyId,
      projectId: createBody.projectId ?? null,
      executionPolicy,
    }, actor);
    let deduplicationReason: "idempotency_key" | "recent_open_title" | "pr_review_target" | "pr_review_target_stale" | null = null;
    const issue = await svc.create(companyId, {
      ...createBody,
      ...(taskBridgeOriginForActor(req) ?? {}),
      id: issueId,
      originRunId: createBody.originRunId ?? actor.runId,
      executionPolicy,
      ...(sourceTrust ? { sourceTrust } : {}),
      createdByAgentId: actor.agentId,
      createdByUserId: actor.actorType === "user" ? actor.actorId : null,
      actorRunId: actor.runId,
      actorResponsibleUserId: authenticatedActorResponsibleUserId(req),
      trustExplicitResponsibleUserId: actor.actorType === "user",
      watchdogActorRunId: actor.runId,
      onDeduplicated: (reason) => {
        deduplicationReason = reason;
      },
    });
    if (deduplicationReason) {
      if (deduplicationReason === "pr_review_target") {
        await issueReferencesSvc.syncIssue(issue.id);
        await externalObjectsSvc.syncIssueSafely(issue.id);
        void queueIssueAssignmentWakeup({
          heartbeat,
          issue,
          reason: "issue_assigned",
          mutation: "create_deduplicated",
          contextSource: "issue.create",
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
        });
      }
      const referenceSummary = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      res.status(200).json({
        ...(await withPublicIssueWorkspaceSettings(req, issue)),
        deduplicated: true,
        deduplicationReason,
        duplicateCandidates: [],
        relatedWork: referenceSummary,
        referencedIssueIdentifiers: referenceSummary.outbound.map((item) => item.issue.identifier ?? item.issue.id),
      });
      return;
    }
    await issueReferencesSvc.syncIssue(issue.id);
    await externalObjectsSvc.syncIssueSafely(issue.id);
    const referenceSummary = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
    const referenceDiff = issueReferencesSvc.diffIssueReferenceSummary(
      issueReferencesSvc.emptySummary(),
      referenceSummary,
    );

    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.created",
      entityType: "issue",
      entityId: issue.id,
      details: {
        title: issue.title,
        identifier: issue.identifier,
        ...(watchdogProductBugFollowUp
          ? {
            watchdogDiscovery: {
              kind: watchdogProductBugFollowUp.discovery.kind,
              sourceIssueId: watchdogProductBugFollowUp.sourceIssue.id,
              sourceIssueIdentifier: watchdogProductBugFollowUp.sourceIssue.identifier,
              watchdogIssueId: watchdogProductBugFollowUp.watchdogIssue?.id ?? null,
              watchdogIssueIdentifier: watchdogProductBugFollowUp.watchdogIssue?.identifier ?? null,
              stopFingerprint: watchdogProductBugFollowUp.scope.stopFingerprint,
            },
          }
          : {}),
        ...buildCreateIssueActivityStatusDetails(issue, res),
        ...(Array.isArray(req.body.blockedByIssueIds) ? { blockedByIssueIds: req.body.blockedByIssueIds } : {}),
        ...summarizeIssueReferenceActivityDetails({
          addedReferencedIssues: referenceDiff.addedReferencedIssues.map(summarizeIssueRelationForActivity),
          removedReferencedIssues: referenceDiff.removedReferencedIssues.map(summarizeIssueRelationForActivity),
          currentReferencedIssues: referenceDiff.currentReferencedIssues.map(summarizeIssueRelationForActivity),
        }),
      },
    });

    if (executionPolicy?.monitor) {
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.monitor_scheduled",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          nextCheckAt: executionPolicy.monitor.nextCheckAt,
          notes: executionPolicy.monitor.notes,
          scheduledBy: executionPolicy.monitor.scheduledBy,
          serviceName: executionPolicy.monitor.serviceName ?? null,
          timeoutAt: executionPolicy.monitor.timeoutAt ?? null,
          maxAttempts: executionPolicy.monitor.maxAttempts ?? null,
          recoveryPolicy: executionPolicy.monitor.recoveryPolicy ?? null,
        },
      });
    }

    if (issue.watchdog) {
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.watchdog_created",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          watchdogId: issue.watchdog.id,
          watchdogAgentId: issue.watchdog.watchdogAgentId,
          source: "issue.create",
        },
      });
    }

    void queueIssueAssignmentWakeup({
      heartbeat,
      issue,
      reason: "issue_assigned",
      mutation: "create",
      contextSource: "issue.create",
      requestedByActorType: actor.actorType,
      requestedByActorId: actor.actorId,
    });
    await queueTaskWatchdogEvaluation(issue, actor.runId);
    await opts.createIssueBeforeResponseHook?.();

    let duplicateCandidates: CreateIssueDuplicateCandidate[] = [];
    // Recorded once below, after the try/catch, rather than on each branch: a
    // record call inside the try would land its own throw in the catch and be
    // counted a second time as a lookup failure.
    let duplicateLookupOutcome: IssueDuplicateCandidateLookupOutcome = "ok";
    try {
      const lookupAbortController = new AbortController();
      const lookupTimeoutMs = opts.createIssueDuplicateCandidateTimeoutMs
        ?? ISSUE_CREATE_DUPLICATE_CANDIDATE_TIMEOUT_MS;
      // ONE budget bounds both the in-process race and the transaction-local
      // `statement_timeout` set below, and the race is armed STRICTLY FIRST --
      // before the connection reservation, the BEGIN, the set_config itself and
      // the company-scope read, none of which Postgres' per-statement clock
      // counts. So the race always wins: an overrunning scan is caught as
      // `deadline_exceeded`, the abandoned statement keeps running, and the
      // `57014` Postgres then logs has no observer left in this process. That
      // is why ISSUE_DUPLICATE_CANDIDATE_LOOKUP_METRIC accounts for that log
      // line against `deadline_exceeded` and documents `statement_timeout` as
      // unreachable here. Giving the race a budget ABOVE lookupTimeoutMs is
      // what would invert it -- at the cost of holding the create that much
      // longer, which is why it is not done.
      duplicateCandidates = await raceCreateIssueDuplicateCandidateLookup(
        withReservedCreateIssueAdvisoryDb(db, lookupTimeoutMs, "issue duplicate candidate lookup", async (advisoryDb) => {
          await advisoryDb.execute(sql`select set_config('statement_timeout', ${String(lookupTimeoutMs)}, true)`);
          const canReadCompanyScope = await (opts.createIssueDuplicateCandidateCompanyScopeReader
            ?? ((scopedDb, scopedReq, scopedCompanyId) => (
              actorCanReadCompanyScope(scopedReq, scopedCompanyId, scopedDb)
            )))(advisoryDb, req, companyId);
          return (opts.createIssueDuplicateCandidateLookup ?? findCreateIssueDuplicateCandidates)(advisoryDb, companyId, {
            id: issue.id,
            identifier: issue.identifier,
            title: issue.title,
            description: issue.description,
          }, opts.createIssueDuplicateCandidateCorpusFilter
            ?? (canReadCompanyScope
              ? undefined
              : (rows, signal, scopedDb) => filterIssuesForActor(req, rows, signal, scopedDb)),
          lookupAbortController.signal,
          lookupTimeoutMs);
        }),
        lookupTimeoutMs,
        () => lookupAbortController.abort(),
      );
    } catch (err) {
      duplicateLookupOutcome = classifyIssueDuplicateCandidateLookupOutcome(err);
      logger.warn(
        { err, companyId, issueId: issue.id, issueIdentifier: issue.identifier },
        "issue duplicate candidate lookup failed; continuing create without advisories",
      );
    }
    recordIssueDuplicateCandidateLookup("corpus_scan", duplicateLookupOutcome);

    scheduleDuplicateCandidateShownActivity({
      db,
      res,
      opts,
      companyId,
      issue,
      actor,
      duplicateCandidates,
    });

    res.status(201).json({
      ...(await withPublicIssueWorkspaceSettings(req, issue)),
      duplicateCandidates,
      relatedWork: referenceSummary,
      referencedIssueIdentifiers: referenceSummary.outbound.map((item) => item.issue.identifier ?? item.issue.id),
    });
  });

  router.post("/issues/:id/children", applyCreateIssueStatusDefault, validate(createChildIssueSchema), async (req, res) => {
    const parentId = req.params.id as string;
    const parent = await getAccessibleResource(req, res, svc.getById(parentId), "Parent issue not found");
    if (!parent) return;
    if (!isTaskBridgeKeyActor(req) && !(await assertIssueReadAllowed(req, res, parent))) return;
    if (!(await assertTaskWatchdogCreateIssueAllowed(req, res, parent.companyId, parent))) return;
    if (await assertLowTrustControlPlaneDenied(req, res, parent.companyId, parent)) return;
    assertNoAgentIssueHostControlledMutation(req, req.body);
    const sanitizedBody = await sanitizeIssueCreateAttribution(db, req, res, parent.companyId, req.body, {
      surface: "issues.children.create",
      entityId: parent.id,
    });
    if (!sanitizedBody) return;
    const normalizedAssigneeAgentId = await normalizeIssueAssigneeAgentReference(
      parent.companyId,
      sanitizedBody.assigneeAgentId as string | null | undefined,
    );
    const createBody = {
      ...sanitizedBody,
      ...(normalizedAssigneeAgentId !== undefined ? { assigneeAgentId: normalizedAssigneeAgentId } : {}),
    };
    if (!(await assertCheapRecoveryIssueAssigneeProfileAllowed(req, res, parent, createBody))) return;
    const childAssignmentScope = {
      projectId: createBody.projectId ?? parent.projectId ?? null,
      parentIssueId: parent.id,
      assigneeAgentId: createBody.assigneeAgentId ?? null,
      assigneeUserId: createBody.assigneeUserId ?? null,
    };
    await assertTaskBridgeCreateAllowed(req, parent.companyId, childAssignmentScope);
    if (sanitizedBody.assigneeAgentId || sanitizedBody.assigneeUserId) {
      await assertCanAssignTasks(req, parent.companyId, childAssignmentScope);
    }
    await assertIssueEnvironmentSelection(parent.companyId, createBody.executionWorkspaceSettings?.environmentId);

    const actor = getActorInfo(req);
    const serializationContext = await resolveWatchdogFollowUpSerializationContext(req, parent);
    const currentSerializedChild = serializationContext
      ? await findCurrentSerializedWatchdogChild(parent)
      : null;
    const executionPolicy = applyActorMonitorScheduledBy(
      normalizeIssueExecutionPolicy(createBody.executionPolicy),
      actor.actorType,
    );
    await assertCanManageIssueMonitor(
      access,
      req,
      parent.companyId,
      { assigneeAgentId: createBody.assigneeAgentId ?? null },
      Boolean(executionPolicy?.monitor),
    );
    const issueId = randomUUID();
    const sourceTrust = await sourceTrustForActorWrite({
      id: issueId,
      companyId: parent.companyId,
      projectId: createBody.projectId ?? parent.projectId ?? null,
      executionPolicy,
    }, actor);
    const { issue, parentBlockerAdded } = await svc.createChild(parent.id, {
      ...createBody,
      ...(taskBridgeOriginForActor(req) ?? {}),
      id: issueId,
      executionPolicy,
      ...(currentSerializedChild
        ? {
          status: "blocked",
          blockedByIssueIds: mergeIssueBlockerIds(createBody.blockedByIssueIds, currentSerializedChild.id),
        }
        : {}),
      ...(sourceTrust ? { sourceTrust } : {}),
      createdByAgentId: actor.agentId,
      createdByUserId: actor.actorType === "user" ? actor.actorId : null,
      actorRunId: actor.runId,
      actorResponsibleUserId: authenticatedActorResponsibleUserId(req),
      trustExplicitResponsibleUserId: actor.actorType === "user",
      actorAgentId: actor.agentId,
      actorUserId: actor.actorType === "user" ? actor.actorId : null,
      watchdogActorRunId: actor.runId,
    });
    await externalObjectsSvc.syncIssueSafely(issue.id);

    await logActivity(db, {
      companyId: parent.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.child_created",
      entityType: "issue",
      entityId: issue.id,
      details: {
        parentId: parent.id,
        identifier: issue.identifier,
        title: issue.title,
        ...buildCreateIssueActivityStatusDetails(issue, res),
        inheritedExecutionWorkspaceFromIssueId: parent.id,
        ...(Array.isArray(req.body.blockedByIssueIds) ? { blockedByIssueIds: req.body.blockedByIssueIds } : {}),
        ...(parentBlockerAdded ? { parentBlockerAdded: true } : {}),
        ...(serializationContext
          ? {
            watchdogFollowUpsSerialized: true,
            serializedBehindIssueId: currentSerializedChild?.id ?? null,
          }
          : {}),
      },
    });

    if (executionPolicy?.monitor) {
      await logActivity(db, {
        companyId: parent.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.monitor_scheduled",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          parentId: parent.id,
          nextCheckAt: executionPolicy.monitor.nextCheckAt,
          notes: executionPolicy.monitor.notes,
          scheduledBy: executionPolicy.monitor.scheduledBy,
          serviceName: executionPolicy.monitor.serviceName ?? null,
          timeoutAt: executionPolicy.monitor.timeoutAt ?? null,
          maxAttempts: executionPolicy.monitor.maxAttempts ?? null,
          recoveryPolicy: executionPolicy.monitor.recoveryPolicy ?? null,
        },
      });
    }

    if (issue.watchdog) {
      await logActivity(db, {
        companyId: parent.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.watchdog_created",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          watchdogId: issue.watchdog.id,
          watchdogAgentId: issue.watchdog.watchdogAgentId,
          source: "issue.child_create",
          parentId: parent.id,
        },
      });
    }

    if (!serializationContext || !currentSerializedChild) {
      void queueIssueAssignmentWakeup({
        heartbeat,
        issue,
        reason: "issue_assigned",
        mutation: "create",
        contextSource: "issue.child_create",
        requestedByActorType: actor.actorType,
        requestedByActorId: actor.actorId,
      });
    }
    await blockWatchdogParentOnCurrentChild({
      actor,
      watchdogParentIssueId: serializationContext?.watchdogParentIssueId,
      currentChildIssueId: currentSerializedChild?.id ?? issue.id,
    });
    await queueTaskWatchdogEvaluation(issue, actor.runId);

    res.status(201).json(await withPublicIssueWorkspaceSettings(req, issue));
  });

  router.get("/issues/:id/accepted-plan-decompositions", async (req, res) => {
    const sourceIssueId = req.params.id as string;
    const sourceIssue = await getAccessibleResource(req, res, svc.getById(sourceIssueId), "Issue not found");
    if (!sourceIssue) return;
    const decompositions = await svc.listAcceptedPlanDecompositions(sourceIssue.id);
    res.json(decompositions);
  });

  router.post("/issues/:id/accepted-plan-decompositions", validate(createAcceptedPlanDecompositionSchema), async (req, res) => {
    const sourceIssueId = req.params.id as string;
    const sourceIssue = await getAccessibleResource(req, res, svc.getById(sourceIssueId), "Issue not found");
    if (!sourceIssue) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, sourceIssue))) return;

    const requestedChildren = [];
    for (const child of req.body.children as Array<typeof req.body.children[number]>) {
      const sanitizedChild = await sanitizeIssueCreateAttribution(db, req, res, sourceIssue.companyId, child, {
        surface: "issues.accepted_plan_decomposition",
        entityId: sourceIssue.id,
      });
      if (!sanitizedChild) return;
      const normalizedAssigneeAgentId = await normalizeIssueAssigneeAgentReference(
        sourceIssue.companyId,
        sanitizedChild.assigneeAgentId as string | null | undefined,
      );
      const childBody = {
        ...sanitizedChild,
        ...(normalizedAssigneeAgentId !== undefined ? { assigneeAgentId: normalizedAssigneeAgentId } : {}),
      };
      requestedChildren.push(childBody);
      assertNoAgentIssueHostControlledMutation(req, childBody);
      if (!(await assertCheapRecoveryIssueAssigneeProfileAllowed(req, res, sourceIssue, childBody))) return;
      if (childBody.assigneeAgentId || childBody.assigneeUserId) {
        await assertCanAssignTasks(req, sourceIssue.companyId, {
          projectId: childBody.projectId ?? sourceIssue.projectId ?? null,
          parentIssueId: sourceIssue.id,
          assigneeAgentId: childBody.assigneeAgentId ?? null,
          assigneeUserId: childBody.assigneeUserId ?? null,
        });
      }
      await assertIssueEnvironmentSelection(sourceIssue.companyId, childBody.executionWorkspaceSettings?.environmentId);
    }

    const actor = getActorInfo(req);
    const normalizedChildren = [];
    for (const child of requestedChildren) {
      const executionPolicy = applyActorMonitorScheduledBy(
        normalizeIssueExecutionPolicy(child.executionPolicy),
        actor.actorType,
      );
      await assertCanManageIssueMonitor(
        access,
        req,
        sourceIssue.companyId,
        { assigneeAgentId: child.assigneeAgentId ?? null },
        Boolean(executionPolicy?.monitor),
      );
      const childIssueId = randomUUID();
      const sourceTrust = await sourceTrustForActorWrite({
        id: childIssueId,
        companyId: sourceIssue.companyId,
        projectId: child.projectId ?? sourceIssue.projectId ?? null,
        executionPolicy,
      }, actor);
      normalizedChildren.push({
        ...child,
        id: childIssueId,
        executionPolicy,
        ...(sourceTrust ? { sourceTrust } : {}),
        createdByAgentId: actor.agentId,
        createdByUserId: actor.actorType === "user" ? actor.actorId : null,
        actorRunId: actor.runId,
        actorResponsibleUserId: authenticatedActorResponsibleUserId(req),
        trustExplicitResponsibleUserId: actor.actorType === "user",
        actorAgentId: actor.agentId,
        actorUserId: actor.actorType === "user" ? actor.actorId : null,
      });
    }
    const serializationContext = await resolveWatchdogFollowUpSerializationContext(req, sourceIssue);
    const existingSerializedChild = serializationContext
      ? await findCurrentSerializedWatchdogChild(sourceIssue)
      : null;
    const serializedBlockedChildIds = new Set<string>();
    if (serializationContext) {
      for (let index = 0; index < normalizedChildren.length; index += 1) {
        const blockerIssueId: string | null = index === 0
          ? existingSerializedChild?.id ?? null
          : normalizedChildren[index - 1]?.id ?? null;
        if (!blockerIssueId) continue;
        normalizedChildren[index] = {
          ...normalizedChildren[index],
          status: "blocked",
          blockedByIssueIds: mergeIssueBlockerIds(normalizedChildren[index].blockedByIssueIds, blockerIssueId),
        };
        serializedBlockedChildIds.add(normalizedChildren[index].id);
      }
    }

    const result = await svc.decomposeAcceptedPlan(sourceIssue.id, {
      acceptedPlanRevisionId: req.body.acceptedPlanRevisionId,
      children: normalizedChildren,
      actorAgentId: actor.agentId,
      actorUserId: actor.actorType === "user" ? actor.actorId : null,
      actorRunId: actor.runId ?? null,
    });

    // This claim is now complete, so re-wake the plan acceptances it deferred. First, so a failure in a
    // later write cannot skip it. The decomposition is committed: a failure here is logged, not returned.
    try {
      const deferred = await svc.listPlanAcceptancesDeferredBy({
        companyId: sourceIssue.companyId,
        sourceIssueId: sourceIssue.id,
        createdAt: new Date(result.decomposition.createdAt),
      });
      for (const { issue, interaction } of deferred) {
        const planTarget = readPlanConfirmationTargetForIssue(interaction.payload, issue.id);
        queueResolvedInteractionContinuationWakeup({
          heartbeat,
          issue,
          interaction,
          actor,
          source: "issue.accepted_plan_decomposition",
          deferredByDecompositionId: result.decomposition.id,
          forceFreshSession: planTarget !== null,
          workspaceRefreshReason: planTarget ? "accepted_plan_confirmation" : null,
        });
      }
    } catch (err) {
      logger.warn({ err, issueId: sourceIssue.id }, "failed to wake deferred plan acceptances");
    }

    await logActivity(db, {
      companyId: sourceIssue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.accepted_plan_decomposition_updated",
      entityType: "issue",
      entityId: sourceIssue.id,
      details: {
        identifier: sourceIssue.identifier,
        acceptedPlanRevisionId: req.body.acceptedPlanRevisionId,
        decompositionId: result.decomposition.id,
        status: result.decomposition.status,
        requestedChildCount: req.body.children.length,
        childIssueIds: result.childIssueIds,
        newlyCreatedChildIssueIds: result.newlyCreatedIssues.map((issue) => issue.id),
        ...(serializationContext
          ? {
            watchdogFollowUpsSerialized: true,
            currentSerializedChildIssueId: existingSerializedChild?.id ?? result.newlyCreatedIssues[0]?.id ?? null,
            serializedBlockedChildIssueIds: [...serializedBlockedChildIds],
          }
          : {}),
      },
    });

    for (const issue of result.newlyCreatedIssues) {
      await logActivity(db, {
        companyId: sourceIssue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.child_created",
        entityType: "issue",
        entityId: issue.id,
        details: {
          parentId: sourceIssue.id,
          identifier: issue.identifier,
          title: issue.title,
          inheritedExecutionWorkspaceFromIssueId: sourceIssue.id,
          acceptedPlanRevisionId: req.body.acceptedPlanRevisionId,
          ...buildCreateIssueActivityStatusDetails(issue, res),
          ...(serializationContext
            ? {
              watchdogFollowUpsSerialized: true,
              serializedBlocked: serializedBlockedChildIds.has(issue.id),
            }
            : {}),
        },
      });

      const executionPolicy = normalizeIssueExecutionPolicy(issue.executionPolicy);
      if (executionPolicy?.monitor) {
        await logActivity(db, {
          companyId: sourceIssue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.monitor_scheduled",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            parentId: sourceIssue.id,
            acceptedPlanRevisionId: req.body.acceptedPlanRevisionId,
            nextCheckAt: executionPolicy.monitor.nextCheckAt,
            notes: executionPolicy.monitor.notes,
            scheduledBy: executionPolicy.monitor.scheduledBy,
            serviceName: executionPolicy.monitor.serviceName ?? null,
            timeoutAt: executionPolicy.monitor.timeoutAt ?? null,
            maxAttempts: executionPolicy.monitor.maxAttempts ?? null,
            recoveryPolicy: executionPolicy.monitor.recoveryPolicy ?? null,
          },
        });
      }

      if (!serializedBlockedChildIds.has(issue.id)) {
        void queueIssueAssignmentWakeup({
          heartbeat,
          issue,
          reason: "issue_assigned",
          mutation: "accepted_plan_decomposition",
          contextSource: "issue.accepted_plan_decomposition",
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
        });
      }
      await queueTaskWatchdogEvaluation(issue, actor.runId);
    }
    await blockWatchdogParentOnCurrentChild({
      actor,
      watchdogParentIssueId: serializationContext?.watchdogParentIssueId,
      currentChildIssueId: existingSerializedChild?.id ?? result.newlyCreatedIssues[0]?.id,
    });

    res.json({
      decomposition: result.decomposition,
      childIssueIds: result.childIssueIds,
      newlyCreatedChildIssueIds: result.newlyCreatedIssues.map((issue) => issue.id),
    });
  });

  router.post("/issues/:id/monitor/check-now", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    await assertCanManageIssueMonitor(access, req, issue.companyId, issue, true);

    const actor = getActorInfo(req);
    // PEN-3326: a check-now under a tree hold or `wakeOnDemand: false` re-arms
    // the monitor instead of firing; surface that outcome rather than a bare ok.
    const result = await heartbeat.triggerIssueMonitor(issue.id, {
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId ?? null,
      runId: actor.runId ?? null,
    });

    res.json({ ok: true, ...result });
  });

  /**
   * BLO-18294: the arm was refused and the issue is now `blocked`. Name who can
   * actually unblock it so the blocker set becomes routed work rather than a
   * stalled timer nobody reads. Shared by `PATCH /issues/:id` and the
   * monitor-only write path, so an arm refused through either one escalates the
   * same way.
   */
  async function recordMonitorConvergenceEscalation(input: {
    issue: { id: string; companyId: string };
    convergence: IssueMonitorConvergence;
    blockerIssueIds: readonly string[];
    actor: ReturnType<typeof getActorInfo>;
  }) {
    const { issue, convergence, blockerIssueIds, actor } = input;
    try {
      const unblockOwners = await loadIssueUnblockOwners(issue.companyId, blockerIssueIds);
      await svc.addComment(issue.id, monitorConvergenceComment({
        convergence,
        unblockOwners,
      }), {
        runId: actor.runId,
      }, {
        authorType: "system",
      });
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.monitor_convergence_stalled",
        entityType: "issue",
        entityId: issue.id,
        issueId: issue.id,
        details: {
          gateSource: convergence.source,
          convergenceCount: convergence.count,
          threshold: convergence.threshold,
          unresolvedBlockerIssueIds: blockerIssueIds,
          unblockOwners,
        },
      });
    } catch (err) {
      logger.warn({ err, issueId: issue.id }, "failed to record monitor convergence escalation side effects");
    }
  }

  /**
   * BLO-18816 — monitor-only write path.
   *
   * `PATCH /issues/:id` replaces `executionPolicy` wholesale, so arming a
   * monitor through it is a read-modify-write: re-send the complete current
   * policy or you silently delete another agent's `stages`, `reviewPreset` and
   * `authorizationPolicy`. These two routes write the monitor and nothing else,
   * so there is no policy to read, nothing to lose, and no lost-update race on
   * the hottest agent-facing write in the fleet.
   *
   * `PATCH /issues/:id` keeps its replace semantics for back-compat.
   */
  /**
   * The external-wait slot yield (#1195 / PEN-2074), extracted so both monitor write paths emit
   * exactly the same terminal code, result payload and activity row.
   *
   * PEN-5372: it used to live inline in `PATCH /issues/:id` only, and `monitor.kind:
   * "external_service"` was therefore inert on `PATCH /issues/:id/monitor` — the route the tool
   * description tells callers to PREFER. Measured in the Penstock company over the 9.7 h to
   * 2026-11-03T08:31Z: 177 of 200 monitor arms (88.5%) went through the monitor route, 23 through
   * `PATCH /issues/:id`, and the yield fired 23/23 times on the latter and 0/67 times on the
   * former for arms that carried `kind: "external_service"`.
   *
   * Post-commit by design: the issue row, including the armed `monitorNextCheckAt`, is already
   * durable when this runs, so a rejection here must never reach the error middleware — the caller
   * would read a 500 for a monitor that IS armed and re-arm into a live monitor.
   */
  async function yieldCurrentRunForExternalWait(input: {
    actor: ReturnType<typeof getActorInfo>;
    issue: { id: string; companyId: string };
    monitor: { serviceName?: string | null } | null | undefined;
    nextCheckAt: Date;
  }) {
    const { actor, issue, monitor, nextCheckAt } = input;
    const runId = actor.runId;
    if (!runId) return;
    const serviceName = monitor?.serviceName ?? null;
    const yielded = await heartbeat.cancelRun(
      runId,
      "Yielded after persisting an external-service wait",
      {
        errorCode: "external_wait_yield",
        resultJson: {
          yieldedExternalWait: true,
          issueId: issue.id,
          serviceName,
        },
        eventMessage: "run yielded after persisting an external-service wait",
        eventPayload: {
          issueId: issue.id,
          serviceName,
        },
        persistBeforeTerminate: true,
        repairTerminalRelease: true,
      },
    ).catch((err) => {
      logger.warn(
        { err, runId, issueId: issue.id },
        "failed to yield run slot after persisting an external-service wait");
      return null;
    });
    if (yielded?.status === "cancelled" && yielded.errorCode === "external_wait_yield") {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "heartbeat.external_wait_yielded",
        entityType: "heartbeat_run",
        entityId: yielded.id,
        issueId: issue.id,
        details: {
          issueId: issue.id,
          serviceName,
          monitorNextCheckAt: nextCheckAt.toISOString(),
        },
      });
    }
  }

  async function writeIssueMonitor(
    req: Request,
    res: Response,
    monitor: IssueExecutionMonitorPolicyInput | null,
  ) {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!existing) return;
    // `assertCanManageIssueMonitor` is the whole gate here, matching
    // `POST /issues/:id/monitor/check-now`. Deliberately NOT also
    // `assertLowTrustControlPlaneDenied`: `PATCH /issues/:id` applies that only
    // to reopen/resume/blocker writes, never to monitor writes, and a low-trust
    // issue's own assignee arming its monitor is how that issue stays live.
    //
    // BLO-32774: `monitorArmed` must be named, exactly as the legacy path names
    // it. The option defaults to "treat as arming" (fail-closed), so omitting it
    // runs the run-class refusal on `DELETE` too — and a cheap status-only
    // recovery run clearing the wedged monitor it was woken for would get
    // `403 "Cheap status-only recovery runs cannot arm issue monitors"`, which
    // is the strand this route exists to end.
    await assertCanManageIssueMonitor(access, req, existing.companyId, existing, true, {
      monitorArmed: monitor !== null,
    });

    const actor = getActorInfo(req);
    const previousExecutionPolicy = normalizeIssueExecutionPolicy(existing.executionPolicy ?? null);
    const previousMonitor = summarizeIssueMonitor(existing, previousExecutionPolicy);
    // BLO-18294: convergence is only scored on an arm, so a clear skips the
    // query entirely — same rule as `PATCH /issues/:id`.
    const unresolvedBlockerIssueIds = monitor
      ? await loadUnresolvedBlockerIssueIds(existing.companyId, existing.id)
      : [];
    // Merge rather than replace: `mergeIssueExecutionPolicyMonitor` keeps every
    // other field of the stored policy byte-identical (BLO-22860 built it for
    // the manager re-arm, which has the same "touch only the monitor" need).
    const nextExecutionPolicy = monitor
      ? applyActorMonitorScheduledBy(
        mergeIssueExecutionPolicyMonitor(
          previousExecutionPolicy,
          normalizeIssueExecutionPolicy({ monitor })?.monitor ?? null,
        ),
        actor.actorType === "user" ? "user" : "agent",
      )
      : previousExecutionPolicy;

    const transition = applyIssueMonitorPolicyTransition({
      issue: existing,
      policy: monitor ? nextExecutionPolicy : stripMonitorFromExecutionPolicy(previousExecutionPolicy),
      previousPolicy: previousExecutionPolicy,
      requestedAssigneePatch: {},
      unresolvedBlockerIssueIds,
      actor: {
        agentId: actor.agentId ?? null,
        userId: actor.actorType === "user" ? actor.actorId : null,
      },
      // The whole point of this route: the caller wrote the monitor, explicitly.
      // On a clear that is what reaches the `executionState`-keyed branch in
      // `applyMonitorTransition`, so a `triggered` (and even an exhausted)
      // monitor clears here where `PATCH {"executionPolicy": {}}` used to no-op.
      monitorExplicitlyUpdated: true,
    });

    const patch: Record<string, unknown> = { ...transition.patch };
    if (transition.patch.executionPolicy === undefined) {
      // On this route the one branch that writes `executionPolicy` is the
      // convergence-stalled refusal, where `applyMonitorTransition` has already
      // stripped the monitor for its own reasons — leave that alone. The other
      // two refusals cannot reach here: `monitorExplicitlyUpdated` is always
      // true above, and under it the invalid and bounds-exhausted branches
      // throw `unprocessable` (`issue-execution-policy.ts`) rather than writing
      // a patch, so the route 422s before `svc.update`. The `=== undefined`
      // check stays because it is correct either way. Every other outcome needs
      // the merged policy carried through explicitly, or the stored
      // `executionPolicy.monitor` keeps the previous `nextCheckAt` while the
      // columns move.
      patch.executionPolicy = monitor
        ? nextExecutionPolicy
        : stripMonitorFromExecutionPolicy(previousExecutionPolicy);
    }

    const issue = await svc.update(id, {
      ...patch,
      actorAgentId: actor.agentId ?? null,
      actorUserId: actor.actorType === "user" ? actor.actorId : null,
    });
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }

    const nextMonitor = summarizeIssueMonitor(issue, normalizeIssueExecutionPolicy(issue.executionPolicy ?? null));
    if (transition.monitorConvergence?.converged) {
      await recordMonitorConvergenceEscalation({
        issue,
        convergence: transition.monitorConvergence,
        blockerIssueIds: unresolvedBlockerIssueIds ?? [],
        actor,
      });
    }
    // An arm through `PATCH /issues/:id` reaches recovery revalidation via
    // `monitorChanged`; without this an arm here leaves `active` the same
    // recovery action that path retires, and the two paths disagree about a
    // wake-path signal the fleet's attendance predicates read.
    //
    // A clear is skipped on purpose. It changes neither status nor assignee, so
    // the status-keyed branches above the kind guard in
    // `classifySourceRecoveryRevalidation` have nothing new to fold, and every
    // branch below it cancels because the issue NOW has its own wake path while
    // a clear only removes one: revalidating here could only cancel an action
    // the row may still need. The legacy
    // `{"executionPolicy": {}}` clear still revalidates; doc/execution-semantics.md
    // records the asymmetry.
    if (monitor) {
      await revalidateActiveSourceRecoveryAfterCommittedWrite({
        issue,
        trigger: "issue_update",
        actor,
        // The convergence-stalled refusal moves the issue to `blocked`.
        statusChanged: existing.status !== issue.status,
        assigneeChanged:
          existing.assigneeAgentId !== issue.assigneeAgentId ||
          existing.assigneeUserId !== issue.assigneeUserId,
        monitorChanged: true,
      });
    }
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: monitor ? "issue.monitor_scheduled" : "issue.monitor_cleared",
      entityType: "issue",
      entityId: issue.id,
      details: monitor
        ? {
            identifier: issue.identifier,
            nextCheckAt: nextMonitor.nextCheckAt,
            previousNextCheckAt: previousMonitor.nextCheckAt,
            notes: nextMonitor.notes,
            scheduledBy: nextMonitor.scheduledBy,
            serviceName: nextMonitor.serviceName,
            timeoutAt: nextMonitor.timeoutAt,
            maxAttempts: nextMonitor.maxAttempts,
            recoveryPolicy: nextMonitor.recoveryPolicy,
            via: "issue_monitor_route",
          }
        : {
            identifier: issue.identifier,
            previousNextCheckAt: previousMonitor.nextCheckAt,
            previousStatus: previousMonitor.status,
            reason: nextMonitor.clearReason ?? "manual",
            notes: previousMonitor.notes,
            via: "issue_monitor_route",
          },
    });

    // PEN-5372: the external-wait slot yield, on the route the tool description tells callers to
    // PREFER. Same predicate as `PATCH /issues/:id` with one conjunct dropped: that handler also
    // requires `req.body.executionPolicy !== undefined`, which separates a deliberate policy write
    // from an unrelated field edit on an issue that merely carries a monitor. This route has no
    // such ambiguity to resolve — every request to it IS a monitor write — and it has no
    // `executionPolicy` body field at all, so replicating the conjunct would make `kind:
    // "external_service"` permanently inert here, which is exactly the defect being fixed.
    // PEN-3415's caution is preserved by `kind` staying the opt-in: a monitor armed mid-work with
    // `kind` null (the default) still yields nothing.
    const externalWaitMonitor = monitor ? nextExecutionPolicy?.monitor : null;
    const externalWaitNextCheckAt = issue.monitorNextCheckAt;
    if (
      req.actor.type === "agent" &&
      actor.runId !== null &&
      isCurrentIssueExecutionRun(req, existing) &&
      externalWaitMonitor?.kind === "external_service" &&
      externalWaitNextCheckAt !== null &&
      // A convergence-stalled refusal moves the issue to `blocked`, which fails this check — the
      // run keeps its slot and reports the stall rather than parking on a monitor it did not get.
      (issue.status === "in_progress" || issue.status === "in_review")
    ) {
      await yieldCurrentRunForExternalWait({
        actor,
        issue,
        monitor: externalWaitMonitor,
        nextCheckAt: externalWaitNextCheckAt,
      });
    }

    res.json(issue);
  }

  router.patch("/issues/:id/monitor", validate(issueExecutionMonitorPolicySchema), async (req, res) => {
    await writeIssueMonitor(req, res, req.body as IssueExecutionMonitorPolicyInput);
  });

  router.delete("/issues/:id/monitor", async (req, res) => {
    await writeIssueMonitor(req, res, null);
  });

  router.post("/issues/:id/scheduled-retry/retry-now", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;

    const actor = getActorInfo(req);
    const result = await heartbeat.retryScheduledRetryNow({
      issueId: issue.id,
      actor: {
        actorType: actor.actorType,
        actorId: actor.actorId,
      },
    });

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "issue.scheduled_retry_retry_now",
      entityType: "issue",
      entityId: issue.id,
      agentId: result.scheduledRetry?.agentId ?? issue.assigneeAgentId ?? null,
      runId: result.scheduledRetry?.runId ?? null,
      details: {
        outcome: result.outcome,
        message: result.message,
        scheduledRetry: result.scheduledRetry,
      },
    });

    res.json(result);
  });

  router.patch("/issues/:id", validate(updateIssueRouteSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!existing) return;
    assertNoAgentIssueHostControlledMutation(req, req.body);
    let activeRecoveryActionForPatch: ActiveIssueRecoveryAction | undefined;
    if (
      req.actor.type === "agent" &&
      req.actor.agentId &&
      existing.assigneeAgentId &&
      existing.assigneeAgentId !== req.actor.agentId
    ) {
      activeRecoveryActionForPatch = await recoveryActionsSvc.getActiveForIssue(existing.companyId, existing.id);
    }
    const allowScopedRecoveryOwnerSourceMutation = activeRecoveryActionForPatch
      ? isScopedRecoveryOwnerRestorePatch(
        req,
        existing,
        activeRecoveryActionForPatch,
        req.body as Record<string, unknown>,
      )
      : false;
    const productivityReviewSourceMutationAudit: {
      current: {
        reviewerAgentId: string;
        previousAssigneeAgentId: string | null;
        issueStatus: string;
      } | null;
    } = { current: null };
    let currentRunMutationOwnershipSnapshot: {
      checkoutRunId: string | null;
      executionRunId: string | null;
    } | null = req.actor.type === "agent" && isCurrentIssueExecutionRun(req, existing)
      ? {
          checkoutRunId: existing.checkoutRunId ?? null,
          executionRunId: existing.executionRunId ?? null,
        }
      : null;
    let managerChainNonInvokableRerouteAllowed = false;
    // BLO-18289: coordination-metadata allowlist. Evaluated before the boundary
    // check so a manager holding tasks:assign can curate the dependency graph
    // on a report's issue; null whenever the body is not exclusively
    // coordination metadata, which leaves the existing boundary untouched.
    const coordinationMetadataFields = coordinationMetadataPatchFields(req.body);
    let existingRelations: Awaited<ReturnType<typeof svc.getRelationSummaries>> | null = null;
    if (coordinationMetadataFields?.includes("blockedByIssueIds")) {
      existingRelations = await svc.getRelationSummaries(existing.id);
    }
    const coordinationMetadataOutcome = coordinationMetadataFields
      ? await decideCoordinationMetadataPatch(
        req,
        {
          ...existing,
          blockedByIssueIds: existingRelations?.blockedBy.map((relation) => relation.id) ?? null,
        },
        coordinationMetadataFields,
      )
      : null;
    const managerMonitorRearmDecision =
      req.actor.type === "agent" &&
      isLapsedMonitorRearmPatch(existing, req.body as Record<string, unknown>)
        ? await decideIssueAccess(req, existing, "issue:comment")
        : null;
    const managerMonitorRearmAuthorized = Boolean(
      managerMonitorRearmDecision &&
      managerMonitorRearmDecision.reason === "allow_manager_chain",
    );
    // BLO-27912: the park write is the one satisfier on `hasExplicitWaitingPath` that a
    // non-assignee can set. Resolved here, before the boundary check, for the same reason
    // the coordination-metadata allowlist is: the boundary returns early on denial, and a
    // parked-disposition PATCH from a creator or manager is exactly the request the boundary
    // would otherwise refuse. Null-shaped bodies leave the boundary untouched.
    const parkedDispositionDecision = await decideParkedDispositionPatch(req, existing);
    const parkedDispositionAuthorized = parkedDispositionDecision !== null;
    const coordinationMetadataDecision = coordinationMetadataOutcome?.kind === "allowed"
      ? coordinationMetadataOutcome.decision
      : null;
    // BLO-19912: record the refusal before the boundary check, which returns
    // early on denial. The record is the trace of the coordination attempt
    // itself and must survive whichever way the fall-through resolves.
    if (coordinationMetadataOutcome?.kind === "refused" && coordinationMetadataFields) {
      await recordRefusedCoordinationMetadataPatch(
        req,
        existing,
        coordinationMetadataFields,
        coordinationMetadataOutcome,
      );
    }
    if (!(await assertAgentIssueMutationAllowed(
      req,
      res,
      existing,
      {
        allowBlockedCorrection: true,
        allowScopedRecoveryOwnerSourceMutation,
        allowProductivityReviewOwner: true,
        onProductivityReviewOwnerMutationAllowed: (audit) => {
          productivityReviewSourceMutationAudit.current = audit;
        },
        onCheckoutOwnershipValidated: (ownership) => {
          currentRunMutationOwnershipSnapshot = ownership;
        },
        allowCoordinationMetadata: coordinationMetadataDecision !== null,
        allowExecutionStageParticipantDecision: true,
        allowManagerChainNonInvokableReroute: true,
        onManagerChainNonInvokableRerouteAllowed: () => {
          managerChainNonInvokableRerouteAllowed = true;
        },
        allowManagerMonitorRearm: managerMonitorRearmAuthorized,
        allowParkedDisposition: parkedDispositionAuthorized,
        // BLO-18797: the delegate-recovery path. The helper additionally
        // requires a blocked -> todo patch containing only status and
        // blockedByIssueIds.
        allowCreatorOrManagerChainOwnership: true,
      },
    ))) return;
    // BLO-18797: the delegate-recovery bypass authorized this patch *because*
    // the snapshot said `blocked` — an issue nobody is actively running. That
    // read happened before any of the work below, so a concurrent assignee
    // checkout can land in between and leave us clearing blockers and writing
    // `todo` over a live run, which is exactly the active-run protection the
    // narrow patch shape exists to preserve. Re-assert the status at write time
    // (see `expectedCurrentStatus` in issues service `update`) and 409 instead.
    // Deliberately keyed off the patch shape rather than the decision reason:
    // the checkout-management override and recovery-action-owner paths reach
    // this same mutation on someone else's issue and want the same guard.
    const delegateRecoveryPatchInFlight =
      req.actor.type === "agent" &&
      !!existing.assigneeAgentId &&
      existing.assigneeAgentId !== req.actor.agentId &&
      isCreatorOrManagerChainRecoveryPatch(existing, req.body as Record<string, unknown>);
    const authorizationPinnedAssignee =
      delegateRecoveryPatchInFlight || managerChainNonInvokableRerouteAllowed;
    if (!(await assertCheapRecoveryIssueAssigneeProfileAllowed(req, res, existing, req.body))) return;

    const actor = getActorInfo(req);
    const isClosed = isClosedIssueStatus(existing.status);
    const isBlocked = existing.status === "blocked";
    let normalizedAssigneeAgentId = await normalizeIssueAssigneeAgentReference(
      existing.companyId,
      req.body.assigneeAgentId as string | null | undefined,
    );
    const titleOrDescriptionChanged = req.body.title !== undefined || req.body.description !== undefined;
    if (Array.isArray(req.body.blockedByIssueIds) && !existingRelations) {
      existingRelations = await svc.getRelationSummaries(existing.id);
    }
    const {
      comment: commentBody,
      reviewRequest,
      reopen: reopenRequested,
      resume: resumeRequested,
      interrupt: interruptRequested,
      hiddenAt: hiddenAtRaw,
      // PEN-5876: destructured out so it never reaches the column set — it is a
      // precondition, not a field to write.
      baseRevisionId: baseFieldRevisionId,
      ...updateFields
    } = req.body;
    const shouldCancelActiveRunForCancelledStatus =
      existing.status !== "cancelled" && updateFields.status === "cancelled";
    // BLO-23206: the predicate above ends at most ONE run — the running one, via
    // resolveActiveIssueRun, which returns null for anything not `running`.
    // Queued and scheduled_retry rows for the same issue survived the close and
    // were claimed against it on the next 30s scheduler tick. Drain those too,
    // on either terminal status: `done` closes work just as dead as `cancelled`,
    // and the drain only targets never-started runs so it cannot kill the run
    // that is marking the issue done.
    //
    // Captured here rather than re-read at the drain site below, because
    // `updateFields.status` is mutated further down (the move-to-todo branch).
    // That branch only fires when the status was undefined, so it cannot
    // currently collide with a terminal write — but relying on that is a
    // temporal coupling a later edit would silently break.
    const terminalStatusForDrain =
      (updateFields.status === "cancelled" || updateFields.status === "done") &&
      existing.status !== updateFields.status
        ? (updateFields.status as "cancelled" | "done")
        : null;
    if (resumeRequested === true && !commentBody) {
      res.status(400).json({ error: "Follow-up intent requires a comment" });
      await recordDeniedIssueWrite(req, existing, "issue:mutate", {
        reason: "deny_patch_policy",
        responseStatus: responseStatusForDeniedWrite(res, 400),
      });
      return;
    }
    if (
      (reopenRequested === true ||
        resumeRequested === true ||
        Array.isArray(req.body.blockedByIssueIds)) &&
      await assertLowTrustControlPlaneDenied(req, res, existing.companyId, existing)
    ) {
      await recordDeniedIssueWrite(req, existing, "issue:mutate", {
        reason: "deny_low_trust_control_plane",
        responseStatus: responseStatusForDeniedWrite(res, 403),
      });
      return;
    }
    if (resumeRequested === true && !(await assertExplicitResumeIntentAllowed(req, res, existing))) return;
    if (resumeRequested !== true && reopenRequested === true && req.actor.type === "agent") {
      if (!(await assertExplicitResumeIntentAllowed(req, res, existing))) return;
    }
    await assertIssueEnvironmentSelection(existing.companyId, updateFields.executionWorkspaceSettings?.environmentId);
    const requestedAssigneeAgentId =
      normalizedAssigneeAgentId === undefined ? existing.assigneeAgentId : normalizedAssigneeAgentId;
    const explicitMoveToTodoRequested = reopenRequested || resumeRequested === true;
    const recoveryRelevantSourceMutationRequested =
      req.body.status !== undefined ||
      normalizedAssigneeAgentId !== undefined ||
      req.body.assigneeUserId !== undefined ||
      Array.isArray(req.body.blockedByIssueIds) ||
      req.body.executionPolicy !== undefined ||
      explicitMoveToTodoRequested;
    const activeRecoveryActionBeforeUpdate = recoveryRelevantSourceMutationRequested
      ? activeRecoveryActionForPatch !== undefined
        ? activeRecoveryActionForPatch
        : await recoveryActionsSvc.getActiveForIssue(existing.companyId, existing.id)
      : null;
    // BLO-19951: the coordination-metadata allowlist (BLO-18289) is decided
    // above but was never consulted here, so an allowlist-confined patch still
    // 403'd whenever the issue carried a recovery action owned outside the
    // actor's chain. Stranded-recovery issues are exactly the population the
    // gate exists to curate (BLO-19119), so that subset was unreachable.
    //
    // Reusing the already-computed decision rather than recomputing keeps the
    // two paths from drifting. The carve-out is narrow by construction: a
    // non-null decision means the body contained *only* allowlisted fields, and
    // `status` / `assigneeAgentId` / `executionPolicy` / `reopen` / `resume` are
    // all outside the allowlist, so the only trigger that can reach this line
    // with a decision in hand is `blockedByIssueIds` — the BLO-18163 use case.
    // Any non-allowlisted field nulls the decision and restores the guard.
    //
    // Follow-up finding (BLO-19951, after merge): this term is currently
    // REDUNDANT, and deliberately kept as defence in depth rather than reverted.
    // `issue:coordination_metadata` allows solely via isManagerOf(actor,
    // assignee), and `tasks:manage_active_checkouts` allows on that same
    // relation — which `assertRecoveryActionAuthority` consults, and returns
    // true on, before it can 403. So a non-null decision implies the guard
    // would already have passed, and no 403 this term suppresses can actually
    // occur. It matters only if those two authorities are ever decoupled, at
    // which point it silently becomes a live bypass of the recovery-owner
    // check — so the coupling is pinned by a real-service test
    // ("couples coordination-metadata authority to active-checkout
    // management", authorization-service.test.ts). If that test fails, revisit
    // this line before relaxing it further.
    if (
      recoveryRelevantSourceMutationRequested &&
      !coordinationMetadataDecision &&
      !(await assertRecoveryActionAuthority(
        req,
        res,
        existing,
        activeRecoveryActionBeforeUpdate,
        { source: "issue_update" },
      ))
    ) {
      await recordDeniedIssueWrite(req, existing, "issue:mutate", {
        reason: "deny_patch_policy",
        responseStatus: responseStatusForDeniedWrite(res, 403),
      });
      return;
    }
    const scheduledRetryForHumanComment =
      shouldHumanCommentResumeInProgressScheduledRetry({
        hasComment: !!commentBody,
        issueStatus: existing.status,
        assigneeAgentId: requestedAssigneeAgentId,
        actorType: actor.actorType,
      })
        ? await svc.getCurrentScheduledRetry(existing.id)
        : null;
    const shouldResumeInProgressScheduledRetry =
      !!scheduledRetryForHumanComment &&
      scheduledRetryForHumanComment.agentId === requestedAssigneeAgentId;
    const assigneeSelfCommentOnTerminal = isAssigneeSelfCommentOnTerminalIssue({
      hasCommentBody: !!commentBody,
      resumeRequested: resumeRequested === true,
      issueStatus: existing.status,
      assigneeAgentId: existing.assigneeAgentId,
      actorType: actor.actorType,
      actorId: actor.actorId,
    });
    const effectiveMoveToTodoRequested =
      !assigneeSelfCommentOnTerminal &&
      (explicitMoveToTodoRequested ||
        (!!commentBody &&
          shouldImplicitlyMoveCommentedIssueToTodo({
            issueStatus: existing.status,
            assigneeAgentId: requestedAssigneeAgentId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            actorRunId: actor.runId,
            checkoutRunId: existing.checkoutRunId,
            executionRunId: existing.executionRunId,
          })) ||
        shouldResumeInProgressScheduledRetry);
    const updateReferenceSummaryBefore = titleOrDescriptionChanged
      ? await issueReferencesSvc.listIssueReferenceSummary(existing.id)
      : null;
    const scopedRecoveryOwnerRestoreNeedsDependencyReadiness =
      allowScopedRecoveryOwnerSourceMutation &&
      isBlocked &&
      (updateFields.status === "todo" ||
        reopenRequested === true ||
        resumeRequested === true ||
        Array.isArray(req.body.blockedByIssueIds));
    const blockedIssueReadiness =
      isBlocked && (effectiveMoveToTodoRequested || scopedRecoveryOwnerRestoreNeedsDependencyReadiness)
        ? await svc.getDependencyReadiness(existing.id)
        : null;
    const hasUnresolvedFirstClassBlockers =
      (blockedIssueReadiness?.unresolvedBlockerCount ?? 0) > 0;
    if (scopedRecoveryOwnerRestoreNeedsDependencyReadiness && hasUnresolvedFirstClassBlockers) {
      res.status(409).json({ error: "Issue recovery restore blocked by unresolved blockers" });
      await recordDeniedIssueWrite(req, existing, "issue:mutate", {
        reason: "deny_patch_policy",
        responseStatus: responseStatusForDeniedWrite(res, 409),
      });
      return;
    }
    if (resumeRequested === true && isBlocked && hasUnresolvedFirstClassBlockers) {
      res.status(409).json({ error: "Issue follow-up blocked by unresolved blockers" });
      await recordDeniedIssueWrite(req, existing, "issue:mutate", {
        reason: "deny_patch_policy",
        responseStatus: responseStatusForDeniedWrite(res, 409),
      });
      return;
    }
    // BLO-22909: every arm above refuses this patch *because* `blockedIssueReadiness`
    // — read on this connection, well before the write — reported no live blockers.
    // Each one can also carry `blockedByIssueIds`, so a blocker committed between
    // that read and `syncBlockedByIssueIds` is silently deleted. Re-assert the same
    // predicate inside the update transaction, where the company graph lock and the
    // row `FOR UPDATE` make it atomic with the clear.
    //
    // Deliberately a superset of `delegateRecoveryPatchInFlight`, and kept separate
    // from it: that flag additionally pins status and assignee, which are
    // authorization-snapshot fields specific to the `allow_manager_chain` grant and
    // must not be imposed on the scoped-recovery or resume arms.
    //
    // Semantics-preserving by construction — each disjunct already 409s on unresolved
    // blockers here, so the write-time re-check can only refuse a request the route
    // would itself have refused had it read the later snapshot. It admits no new
    // status transition, which BLO-22909 puts out of scope. The readiness re-check
    // runs before the sync, so a patch that *adds* blockers is unaffected.
    const unresolvedBlockerWriteGuardInFlight =
      delegateRecoveryPatchInFlight ||
      scopedRecoveryOwnerRestoreNeedsDependencyReadiness ||
      (resumeRequested === true && isBlocked);
    let interruptedRunId: string | null = null;
    const closedExecutionWorkspace = await getClosedIssueExecutionWorkspace(existing);
    const isAgentWorkUpdate =
      req.actor.type === "agent" && (Object.keys(updateFields).length > 0 || reviewRequest !== undefined);

    // BLO-42036: a collected workspace used to brick its source issue permanently, because
    // the remedy the 409 names ("move it to an open workspace") was itself gated here. Let
    // a patch whose ONLY effect is that move through. See isExecutionWorkspaceDetachPatch.
    const isExecutionWorkspaceDetach =
      !!closedExecutionWorkspace &&
      isExecutionWorkspaceDetachPatch({
        // The whole body, not `updateFields`: the keys destructured out above (hiddenAt is
        // written unconditionally below) must count against the exemption too.
        body: req.body,
        closedExecutionWorkspaceId: closedExecutionWorkspace.id,
      });

    if (closedExecutionWorkspace && (commentBody || isAgentWorkUpdate) && !isExecutionWorkspaceDetach) {
      respondClosedIssueExecutionWorkspace(res, closedExecutionWorkspace);
      await recordDeniedIssueWrite(req, existing, "issue:mutate", {
        reason: "deny_closed_execution_workspace",
        responseStatus: responseStatusForDeniedWrite(res, 409),
      });
      return;
    }

    if (interruptRequested) {
      if (!commentBody) {
        res.status(400).json({ error: "Interrupt is only supported when posting a comment" });
        return;
      }
      if (req.actor.type !== "board") {
        res.status(403).json({ error: "Only board users can interrupt active runs from issue comments" });
        return;
      }

      const runToInterrupt = await resolveActiveIssueRun(existing);
      if (runToInterrupt) {
        const cancelled = await heartbeat.cancelRun(
          runToInterrupt.id,
          "Interrupted by board comment",
          operatorInterruptCancelOptions({ issueId: existing.id, actor }),
        );
        if (cancelled) {
          interruptedRunId = cancelled.id;
          await logActivity(db, {
            companyId: cancelled.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "heartbeat.cancelled",
            entityType: "heartbeat_run",
            entityId: cancelled.id,
            issueId: existing.id,
            details: {
              agentId: cancelled.agentId,
              source: "issue_comment_interrupt",
              issueId: existing.id,
              cancellationKind: "operator_interrupted",
              operatorInterrupted: true,
            },
          });
        }
      }
    }

    const runToCancelForCancelledStatus = shouldCancelActiveRunForCancelledStatus
      ? await resolveActiveIssueRun(existing)
      : null;

    if (hiddenAtRaw !== undefined) {
      updateFields.hiddenAt = hiddenAtRaw ? new Date(hiddenAtRaw) : null;
    }
    if (
      commentBody &&
      effectiveMoveToTodoRequested &&
      (isClosed || (isBlocked && !hasUnresolvedFirstClassBlockers) || shouldResumeInProgressScheduledRetry) &&
      updateFields.status === undefined
    ) {
      updateFields.status = "todo";
    }
    let cancelledScheduledRetryRunId: string | null = null;
    if (
      commentBody &&
      shouldResumeInProgressScheduledRetry &&
      updateFields.status === "todo"
    ) {
      cancelledScheduledRetryRunId = await cancelScheduledRetrySupersededByComment({
        scheduledRetryRunId: scheduledRetryForHumanComment?.runId,
        issue: existing,
        actor,
      });
    }
    if (req.body.executionPolicy !== undefined) {
      const requestedExecutionPolicy = applyActorMonitorScheduledBy(
        normalizeIssueExecutionPolicy(req.body.executionPolicy),
        actor.actorType,
        managerMonitorRearmAuthorized,
      );
      // A manager-chain re-arm is authorized to restore a *timer*, not to
      // rewrite the policy. `isLapsedMonitorRearmPatch` already rejects a
      // request carrying anything but a monitor; merging rather than replacing
      // closes the other half — the write itself must not silently drop stages,
      // reviewPreset, authorizationPolicy, mode or the productivity-review
      // opt-out that the assignee set.
      updateFields.executionPolicy = managerMonitorRearmAuthorized
        ? mergeIssueExecutionPolicyMonitor(
          normalizeIssueExecutionPolicy(existing.executionPolicy ?? null),
          requestedExecutionPolicy?.monitor ?? null,
        )
        : requestedExecutionPolicy;
    }
    const previousExecutionPolicy = normalizeIssueExecutionPolicy(existing.executionPolicy ?? null);
    const nextExecutionPolicy =
      updateFields.executionPolicy !== undefined
        ? (updateFields.executionPolicy as NormalizedExecutionPolicy | null)
        : previousExecutionPolicy;
    if (normalizedAssigneeAgentId !== undefined) {
      updateFields.assigneeAgentId = normalizedAssigneeAgentId;
    }
    const automaticRecoveryHandBack =
      existing.status === "blocked" &&
      updateFields.status === "todo" &&
      req.body.assigneeAgentId === undefined &&
      req.body.assigneeUserId === undefined &&
      activeRecoveryActionBeforeUpdate?.ownerAgentId != null &&
      activeRecoveryActionBeforeUpdate?.ownerAgentId === existing.assigneeAgentId &&
      Boolean(activeRecoveryActionBeforeUpdate.returnOwnerAgentId);
    if (automaticRecoveryHandBack) {
      normalizedAssigneeAgentId = await normalizeIssueAssigneeAgentReference(
        existing.companyId,
        activeRecoveryActionBeforeUpdate!.returnOwnerAgentId,
      );
      updateFields.assigneeAgentId = normalizedAssigneeAgentId;
      updateFields.assigneeUserId = null;
    }
    const liveMonitorStatus = summarizeIssueMonitor(existing, previousExecutionPolicy).status;
    const monitorChanged =
      monitorPoliciesEqual(previousExecutionPolicy, nextExecutionPolicy) === false ||
      // BLO-18816 / BLO-27586 AC1: a monitor that has already fired was stripped
      // out of `executionPolicy` by the trigger, so `monitorPoliciesEqual` diffs
      // null against null and reports "unchanged" — which is why
      // `PATCH {"executionPolicy": {}}` against a `triggered` monitor returned
      // 200 with the monitor byte-identical.
      //
      // Scoped to the body that collapses the *whole* policy — `{}` or `null`,
      // the documented monitor-clear — rather than to any policy write that
      // happens to carry no monitor. Both wider readings were live defects:
      //   - no `executionPolicy` in the body at all (`PATCH {"priority":...}`)
      //     still reaches `revalidateActiveSourceRecoveryAfterCommittedWrite`
      //     below, which folds `monitorChanged` into `durableSourceChange` and
      //     cancels an *active recovery action* — one of the five wake paths —
      //     on every unrelated edit to a fired-monitor issue;
      //   - a read-modify-write that edits `stages` and re-sends the policy
      //     complete would read as "the caller wrote the monitor", clearing a
      //     `triggered` monitor and with it the `tickExpiredIssueMonitors`
      //     sweep that still owes it a `recoveryPolicy`.
      // `DELETE /issues/:id/monitor` is the unambiguous clear for everything
      // this narrowing excludes, so no caller loses a path.
      (req.body.executionPolicy !== undefined &&
        nextExecutionPolicy == null &&
        liveMonitorStatus != null &&
        liveMonitorStatus !== "cleared");
    await assertCanManageIssueMonitor(
      access,
      req,
      existing.companyId,
      existing,
      req.body.executionPolicy !== undefined && monitorChanged,
      {
        // BLO-19723. Set from the audit record rather than re-running the grant
        // predicate: `productivityReviewSourceMutationAudit.current` is written
        // by `assertAgentIssueMutationAllowed` above (line ~8852) and is
        // non-null only when this PATCH was authorized by
        // `allow_productivity_review_grant`. If some other allow-path matched,
        // the reason differs, the audit stays null, and this guard keeps its
        // pre-existing behaviour — fail-closed.
        productivityReviewOwnerAuthorized: productivityReviewSourceMutationAudit.current !== null,
        managerMonitorRearmAuthorized,
        // BLO-32774: `monitorChanged` above is a policy *diff*, so it is true
        // for clears as well as arms. This is the only call site that conflates
        // them — the creation routes already pass `Boolean(executionPolicy?.monitor)`
        // and `check-now` forces a fire. Naming the arm explicitly keeps the
        // run-class refusal off clears, which remove a wake path rather than
        // buying an unguarded run.
        monitorArmed: Boolean(nextExecutionPolicy?.monitor),
      },
    );

    const requestedExecutionStageStatus = typeof updateFields.status === "string" ? updateFields.status : undefined;
    const overrideAuthorized = await hasExecutionStageOverrideAuthorization(
      req,
      existing,
      actor,
      requestedExecutionStageStatus,
    );

    // BLO-18294: the convergence guard fingerprints the gates this issue is
    // actually waiting on, so it needs the live blocker edges. Only fetch them
    // when an arm is on the table — every other PATCH skips the query.
    const unresolvedBlockerIssueIds = nextExecutionPolicy?.monitor
      ? await loadUnresolvedBlockerIssueIds(existing.companyId, existing.id)
      : [];

    const transition = applyIssueExecutionPolicyTransition({
      issue: existing,
      policy: nextExecutionPolicy,
      previousPolicy: previousExecutionPolicy,
      requestedStatus: requestedExecutionStageStatus,
      unresolvedBlockerIssueIds,
      requestedAssigneePatch: {
        assigneeAgentId: normalizedAssigneeAgentId,
        assigneeUserId:
          req.body.assigneeUserId === undefined ? undefined : (req.body.assigneeUserId as string | null),
      },
      effectiveMonitorAssigneeAgentId:
        req.actor.type === "agent" && isCurrentIssueExecutionRun(req, existing)
          ? req.actor.agentId ?? null
          : null,
      actor: {
        agentId: actor.agentId ?? null,
        userId: actor.actorType === "user" ? actor.actorId : null,
      },
      commentBody,
      reviewRequest: reviewRequest === undefined ? undefined : reviewRequest,
      monitorExplicitlyUpdated: req.body.executionPolicy !== undefined && monitorChanged,
      overrideAuthorized,
    });
    const decisionId = transition.decision ? randomUUID() : null;
    if (decisionId) {
      const nextExecutionState = transition.patch.executionState;
      if (!nextExecutionState || typeof nextExecutionState !== "object") {
        throw new Error("Execution policy decision patch is missing executionState");
      }
      transition.patch.executionState = {
        ...nextExecutionState,
        lastDecisionId: decisionId,
      };
    }
    Object.assign(updateFields, transition.patch);
    if (reviewRequest !== undefined && transition.patch.executionState === undefined) {
      const existingExecutionState = parseIssueExecutionState(existing.executionState);
      if (!existingExecutionState || existingExecutionState.status !== "pending") {
        if (reviewRequest !== null) {
          res.status(422).json({ error: "reviewRequest requires an active review or approval stage" });
          return;
        }
      } else {
        updateFields.executionState = {
          ...existingExecutionState,
          reviewRequest,
        };
      }
    }

    await assertAgentInReviewReviewPath({
      existing,
      updateFields,
      actorType: req.actor.type,
    });

    const nextAssigneeAgentId =
      updateFields.assigneeAgentId === undefined ? existing.assigneeAgentId : (updateFields.assigneeAgentId as string | null);
    const nextAssigneeUserId =
      updateFields.assigneeUserId === undefined ? existing.assigneeUserId : (updateFields.assigneeUserId as string | null);
    const assigneeWillChange =
      nextAssigneeAgentId !== existing.assigneeAgentId || nextAssigneeUserId !== existing.assigneeUserId;
    const isAgentReturningIssueToCreator =
      req.actor.type === "agent" &&
      !!req.actor.agentId &&
      existing.assigneeAgentId === req.actor.agentId &&
      nextAssigneeAgentId === null &&
      typeof nextAssigneeUserId === "string" &&
      !!existing.createdByUserId &&
      nextAssigneeUserId === existing.createdByUserId;
    const isScopedRecoveryOwnerReturnAssignment =
      allowScopedRecoveryOwnerSourceMutation &&
      req.actor.type === "agent" &&
      (req.body.assigneeAgentId !== undefined || automaticRecoveryHandBack);
    const isCurrentRunMonitorAssigneeRestore =
      req.actor.type === "agent" &&
      isCurrentIssueExecutionRun(req, existing) &&
      existing.assigneeAgentId === null &&
      nextAssigneeAgentId === req.actor.agentId &&
      nextAssigneeUserId === null &&
      req.body.assigneeAgentId === undefined &&
      req.body.assigneeUserId === undefined &&
      nextExecutionPolicy?.monitor;

    if (assigneeWillChange && !transition.workflowControlledAssignment) {
      if (!isAgentReturningIssueToCreator && !isScopedRecoveryOwnerReturnAssignment && !isCurrentRunMonitorAssigneeRestore) {
        await assertCanAssignTasks(req, existing.companyId, {
          issueId: existing.id,
          projectId: await resolveAssignmentProjectId({
            companyId: existing.companyId,
            projectId: updateFields.projectId === undefined
              ? existing.projectId
              : updateFields.projectId as string | null | undefined,
            parentIssueId: (updateFields.parentId === undefined
              ? existing.parentId
              : updateFields.parentId) as string | null | undefined,
          }),
          parentIssueId: (updateFields.parentId === undefined
            ? existing.parentId
            : updateFields.parentId) as string | null | undefined,
          assigneeAgentId: nextAssigneeAgentId,
          assigneeUserId: nextAssigneeUserId,
          // PEN-5940: the row's current human holder, so this door enforces the
          // same rule as checkout without depending on the `issue:mutate` deny
          // upstream of it. The three legitimate moves off a human-held row all
          // skip this call: the agent-to-creator hand-back, the scoped-recovery
          // return, and workflow-controlled assignment, tested just above.
          currentAssigneeUserId: existing.assigneeUserId ?? null,
        });
      }
    }

    const executionSnapshotPreconditions = updateFields.executionState === undefined
      ? {}
      : {
          expectedCurrentStatus: existing.status,
          expectedCurrentExecutionState:
            existing.executionState && typeof existing.executionState === "object"
              ? existing.executionState
              : null,
          expectedCurrentExecutionPolicy:
            existing.executionPolicy && typeof existing.executionPolicy === "object"
              ? existing.executionPolicy
              : null,
        };
    const currentRunMutationPreconditions =
      req.actor.type === "agent" && currentRunMutationOwnershipSnapshot
        ? {
            expectedCurrentCheckoutRunId: currentRunMutationOwnershipSnapshot.checkoutRunId,
            expectedCurrentExecutionRunId: currentRunMutationOwnershipSnapshot.executionRunId,
          }
        : {};
    // PEN-5876: optional compare-and-set over `title` + `description`.
    //
    // Honoured WHENEVER SUPPLIED, including on a patch that writes neither
    // field. Scoping it to writes that touch the field set was the first draft
    // and is wrong for this row of all rows: it would accept a precondition,
    // ignore it, and answer 200 — a payload silently doing something other than
    // what it said, which is the defect class this issue is about. There is no
    // back-compat cost, because no caller sends this field today; anyone who
    // sends it is new code that opted in and means it.
    //
    // Keyed on the data ("has this field moved since I read it?"), never on who
    // holds the checkout: that lock is advisory at the field-write layer, and in
    // the incident this was filed from the lock HOLDER is the party whose
    // content was destroyed, so a holder-keyed test catches one ordering only.
    //
    // `null` is forwarded as `null`, not coerced away: it is the "I read this
    // row before it had any revision" assertion, and the service turns it into
    // an IS NULL arm. Collapsing it to `undefined` here would silently drop the
    // precondition on exactly the rows that need it most — every row predating
    // this feature, on its first guarded edit.
    const fieldRevisionPrecondition =
      baseFieldRevisionId !== undefined
        ? { expectedCurrentFieldRevisionId: (baseFieldRevisionId ?? null) as string | null }
        : {};

    let issue;
    try {
      if (transition.decision && decisionId) {
        const decision = transition.decision;
        issue = await db.transaction(async (tx) => {
          const updated = await svc.update(
            id,
            {
              ...updateFields,
              actorAgentId: actor.agentId ?? null,
              actorUserId: actor.actorType === "user" ? actor.actorId : null,
              ...executionSnapshotPreconditions,
              ...currentRunMutationPreconditions,
              ...fieldRevisionPrecondition,
              actorRunId: actor.runId ?? null,
              ...(authorizationPinnedAssignee
                ? {
                    ...(delegateRecoveryPatchInFlight ? { expectedCurrentStatus: "blocked" } : {}),
                    // BLO-18797: allow_manager_chain was granted because this
                    // assignee is a report of the actor. Pin it too, or a
                    // reassignment to an unrelated agent that keeps the row
                    // blocked would still satisfy an id+status predicate.
                    expectedCurrentAssigneeAgentId: existing.assigneeAgentId,
                    // BLO-22876 review: the reroute grant additionally rests on
                    // that assignee being non-invokable, which lives in `agents`
                    // and so cannot be pinned by an `issues` WHERE clause. Pin
                    // it as a locked write-time re-read instead.
                    ...(managerChainNonInvokableRerouteAllowed
                      ? { expectedCurrentAssigneeAgentNonInvokable: true }
                      : {}),
                  }
                : {}),
              // BLO-22909: and pin the blocker set. Status and assignee are
              // column equalities the UPDATE's WHERE can re-evaluate; "has no
              // live blockers" is not, and adding a blocker edge changes
              // neither of those columns, so a blocker inserted after the
              // readiness read slips past both guards and gets deleted by the
              // `blockedByIssueIds` this patch carries. Re-checked inside the
              // update transaction. Wider than the pins above — see the flag.
              ...(unresolvedBlockerWriteGuardInFlight
                ? { expectedNoUnresolvedBlockers: true }
                : {}),
            },
            tx,
          );
          if (!updated) return null;

          await tx.insert(issueExecutionDecisions).values({
            id: decisionId,
            companyId: updated.companyId,
            issueId: updated.id,
            stageId: decision.stageId,
            stageType: decision.stageType,
            actorAgentId: actor.agentId ?? null,
            actorUserId: actor.actorType === "user" ? actor.actorId : null,
            outcome: decision.outcome,
            body: decision.body,
            createdByRunId: actor.runId ?? null,
          });

          return updated;
        });
      } else {
        issue = await svc.update(id, {
          ...updateFields,
          actorAgentId: actor.agentId ?? null,
          actorUserId: actor.actorType === "user" ? actor.actorId : null,
          ...executionSnapshotPreconditions,
          ...currentRunMutationPreconditions,
          ...fieldRevisionPrecondition,
          actorRunId: actor.runId ?? null,
          ...(authorizationPinnedAssignee
            ? {
                ...(delegateRecoveryPatchInFlight ? { expectedCurrentStatus: "blocked" } : {}),
                // See the transactional branch above: the assignee is an
                // authorization-relevant snapshot field for allow_manager_chain,
                // and its invokability is one for the BLO-22876 reroute grant.
                expectedCurrentAssigneeAgentId: existing.assigneeAgentId,
                ...(managerChainNonInvokableRerouteAllowed
                  ? { expectedCurrentAssigneeAgentNonInvokable: true }
                  : {}),
              }
            : {}),
          // BLO-22909: see the transactional branch above — the blocker set
          // needs a write-time re-check because it is not a column the
          // UPDATE's WHERE clause can pin.
          ...(unresolvedBlockerWriteGuardInFlight
            ? { expectedNoUnresolvedBlockers: true }
            : {}),
        });
      }
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.status === 422) {
          logger.warn(
            {
              issueId: id,
              companyId: existing.companyId,
              assigneePatch: {
                assigneeAgentId: normalizedAssigneeAgentId === undefined ? "__omitted__" : normalizedAssigneeAgentId,
                assigneeUserId:
                  req.body.assigneeUserId === undefined ? "__omitted__" : req.body.assigneeUserId,
              },
              currentAssignee: {
                assigneeAgentId: existing.assigneeAgentId,
                assigneeUserId: existing.assigneeUserId,
              },
              error: err.message,
              details: err.details,
            },
            "issue update rejected with 422",
          );
        }
        // PEN-3255: every `commentBody` write in this handler happens *below*
        // the `svc.update` call above, so a refused write discards the comment
        // the same PATCH carried — no row, no log line, and nothing in the
        // response saying so. An operator who bundles "move this to
        // in_progress" with the note explaining why loses the note and keeps
        // only a 422 about blockers. That was the third Done-when on PEN-3255,
        // found while the unresolved-blocker guard was refusing every status
        // write on PEN-2976.
        //
        // The comment is deliberately NOT persisted. It almost always narrates
        // a transition that did not happen ("moving to in_progress because …"),
        // so writing it anyway would record a false narrative against the row;
        // and writing it *before* the guard would strand an orphan comment on
        // every other refusal too. Making the drop explicit is the honest fix —
        // the caller learns the note needs re-posting, and
        // `POST /issues/:id/comments` is a separate path this guard does not
        // touch.
        //
        // Keyed on `err instanceof HttpError` rather than on a status, because
        // the drop is a property of *where* the comment is written and not of
        // which check refused: `commentPersisted: false` is unconditionally
        // true for anything escaping this `try`. Narrowing it to 422 left the
        // identical silent drop on the racier half of the very guard this fixes
        // — `expectedNoUnresolvedBlockers` refuses with `conflict(...)` (409,
        // `services/issues.ts`), as do the `expectedCurrentStatus` /
        // `expectedCurrentAssigneeAgentId` / `expectedCurrent*RunId` /
        // `expectedCurrentExecution{State,Policy}` preconditions this route
        // sets above. Each of those snapshots the same row the route already
        // read, so they fire only when a concurrent writer moves the row inside
        // the window — a real production race, but one no single-request test
        // can stage deterministically. The `logger.warn` above stays 422-scoped
        // so this widening adds no log volume.
        //
        // Non-HttpError is rethrown untouched: wrapping an unexpected throw
        // would rewrite its status and lose its stack for no gain.
        if (commentBody) {
          // A non-object `details` is preserved under `detail` rather than
          // spread into nonsense. No producer on this path passes a scalar
          // today, but discarding an unknown-typed field to tidy a branch is
          // the same class of silent loss this change exists to remove — and
          // the reachable producer set is every `unprocessable(...)` *and*
          // `conflict(...)` in `svc.update`, so it is not a set this route can
          // pin. `null` folds in with `undefined`: both mean "no details", and
          // a literal `{ detail: null }` would be noise.
          const refusalDetails =
            typeof err.details === "object" && err.details !== null && !Array.isArray(err.details)
              ? (err.details as Record<string, unknown>)
              : err.details === undefined || err.details === null
                ? {}
                : { detail: err.details };
          const wrapped = new HttpError(err.status, err.message, {
            ...refusalDetails,
            commentPersisted: false,
            commentHint:
              "The `comment` carried by this PATCH was not saved, because the update it accompanied did not land. " +
              "Re-post it with POST /api/issues/:id/comments, which is a separate path and is not subject to this guard.",
          });
          // Re-wrapping resets the stack to this `catch`. That is harmless for
          // the 4xx refusals this branch was written for, but the widening
          // above from 422 to any `HttpError` also catches the done-gate's
          // `HttpError(503, "Done-gate commit evidence verification
          // unavailable", …)`, and `middleware/error-handler.ts` forwards
          // `stack` into `attachErrorContext` and `trackErrorHandlerCrash` for
          // `status >= 500` — so without this a 5xx from a PATCH carrying a
          // comment would report this route's catch as its origin instead of
          // the throw site.
          wrapped.stack = err.stack;
          throw wrapped;
        }
      }
      throw err;
    }
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }

    // BLO-18289: audit the allowlist path only once the write has actually
    // landed. Emitting it alongside the authorization decision would record a
    // mutation for requests that clear the coordination check and are then
    // rejected further down (low-trust control-plane denial, dependency
    // validation, a 422 from the service), i.e. an audit trail claiming writes
    // that never happened.
    if (coordinationMetadataDecision && coordinationMetadataFields) {
      await logActivity(db, {
        companyId: existing.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.coordination_metadata_updated",
        entityType: "issue",
        entityId: existing.id,
        issueId: existing.id,
        details: {
          identifier: existing.identifier ?? null,
          path: "coordination_metadata_allowlist",
          fields: coordinationMetadataFields,
          assigneeAgentId: existing.assigneeAgentId,
          // BLO-19912: renamed from `authorizationReason`, which BLO-18289
          // shipped and which has been persisting as `***REDACTED***` ever
          // since — `sanitizeRecord`'s secret-key matcher treats any key
          // containing "authorization" as credential material. Ally caught this
          // on the new refusal record; the bug is identical here, one line
          // away, so it is fixed rather than left to be rediscovered. This does
          // change a persisted key on an existing audit record, but the old key
          // only ever held a redaction placeholder, so no consumer loses data.
          boundaryReason: coordinationMetadataDecision.reason,
        },
      });
    }

    // BLO-18294: the re-arm was refused because N consecutive re-checks reported
    // the same gate set. The issue is now `blocked`; name who can actually
    // unblock it so the blocker set becomes routed work rather than a stalled
    // timer nobody reads.
    if (transition.monitorConvergence?.converged) {
      await recordMonitorConvergenceEscalation({
        issue,
        convergence: transition.monitorConvergence,
        blockerIssueIds: unresolvedBlockerIssueIds ?? [],
        actor,
      });
    }

    let cancelledStatusRunId: string | null = null;
    if (runToCancelForCancelledStatus) {
      try {
        const cancelled = await heartbeat.cancelRun(runToCancelForCancelledStatus.id);
        if (cancelled) {
          cancelledStatusRunId = cancelled.id;
          await logActivity(db, {
            companyId: cancelled.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "heartbeat.cancelled",
            entityType: "heartbeat_run",
            entityId: cancelled.id,
            issueId: existing.id,
            details: { agentId: cancelled.agentId, source: "issue_status_cancelled", issueId: existing.id },
          });
        }
      } catch (err) {
        logger.warn({ err, issueId: existing.id, runId: runToCancelForCancelledStatus.id }, "failed to cancel run for cancelled issue");
        await logActivity(db, {
          companyId: existing.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "heartbeat.cancel_failed",
          entityType: "heartbeat_run",
          entityId: runToCancelForCancelledStatus.id,
          issueId: existing.id,
          details: { source: "issue_status_cancelled", issueId: existing.id },
        });
      }
    }

    // BLO-23206: drain the never-started runs the block above cannot reach.
    //
    // Deliberately AFTER svc.update has committed the terminal status. Running
    // it inside that transaction would be worse, not better: the drain would be
    // invisible to a concurrent scheduler tick until commit, while the issue
    // that tick reads is still NON-terminal, so it would claim a row we had
    // just drained and we would have cancelled nothing.
    //
    // This ordering leaves a residual window — between the commit and the drain
    // a tick can still claim a row — and that window is ACCEPTED here, not
    // closed. It is not closed because the claim-time guard in
    // `evaluateQueuedRunStaleness` deliberately spares any row carrying a
    // wakeCommentId (see the comment there: the self-directed/handoff
    // distinction is undecidable at that layer), so for exactly the rows this
    // issue is about, the guard is not a backstop. What closes the promoted-row
    // case is `suppressSelfDirectedTerminalWake` at the promotion source; a run
    // enqueued directly by the closing comment on this PATCH is still out of
    // reach of both and is tracked separately.
    //
    // Best-effort: a failure here leaves the pre-existing behaviour rather than
    // failing the PATCH the caller asked for.
    let drainedQueuedRunCount = 0;
    if (terminalStatusForDrain) {
      try {
        drainedQueuedRunCount = await svc.cancelStaleIssueContextRuns({
          companyId: existing.companyId,
          issueId: existing.id,
          keepRunId: actor.runId ?? null,
          reason: `Cancelled because the issue reached terminal status (${terminalStatusForDrain}) before this queued run could start`,
          errorCode: "issue_terminal_status",
        });
        // A drained row may have been holding the issue's pre-claim execution
        // lock (BLO-20321), which would otherwise outlive it and read as a live
        // owner. This only clears a pointer that names a terminal or missing
        // run, and its restore-promotion step is guarded on `in_progress`, so
        // it cannot resurrect the status we just wrote.
        await svc.clearExecutionRunIfTerminal(existing.id);
        if (drainedQueuedRunCount > 0) {
          await logActivity(db, {
            companyId: existing.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "heartbeat.cancelled",
            entityType: "issue",
            entityId: existing.id,
            issueId: existing.id,
            details: {
              source: "issue_terminal_status_drain",
              issueId: existing.id,
              terminalStatus: terminalStatusForDrain,
              drainedRunCount: drainedQueuedRunCount,
            },
          });
        }
      } catch (err) {
        logger.warn(
          { err, issueId: existing.id, terminalStatus: terminalStatusForDrain },
          "failed to drain queued runs for terminal issue",
        );
      }
    }

    if (titleOrDescriptionChanged) {
      await issueReferencesSvc.syncIssue(issue.id);
      await externalObjectsSvc.syncIssueSafely(issue.id);
    }
    const updateReferenceSummaryAfter = titleOrDescriptionChanged
      ? await issueReferencesSvc.listIssueReferenceSummary(issue.id)
      : null;
    const updateReferenceDiff = updateReferenceSummaryBefore && updateReferenceSummaryAfter
      ? issueReferencesSvc.diffIssueReferenceSummary(updateReferenceSummaryBefore, updateReferenceSummaryAfter)
      : null;
    let issueResponse: typeof issue & {
      blockedBy?: unknown;
      blocks?: unknown;
      activeRecoveryAction?: unknown;
      relatedWork?: Awaited<ReturnType<typeof issueReferencesSvc.listIssueReferenceSummary>>;
      referencedIssueIdentifiers?: string[];
    } = issue;
    let updatedRelations: Awaited<ReturnType<typeof svc.getRelationSummaries>> | null = null;
    if (issue && Array.isArray(req.body.blockedByIssueIds)) {
      updatedRelations = await svc.getRelationSummaries(issue.id);
      issueResponse = {
        ...issue,
        blockedBy: updatedRelations.blockedBy,
        blocks: updatedRelations.blocks,
      };
    }
    await routinesSvc.syncRunStatusForIssue(issue.id);

    const externalWaitMonitor = nextExecutionPolicy?.monitor;
    const externalWaitNextCheckAt = issue.monitorNextCheckAt;
    const shouldYieldCurrentRunForExternalWait =
      req.actor.type === "agent" &&
      actor.runId !== null &&
      isCurrentIssueExecutionRun(req, existing) &&
      externalWaitMonitor?.kind === "external_service" &&
      externalWaitNextCheckAt !== null &&
      (issue.status === "in_progress" || issue.status === "in_review") &&
      // PEN-3415 recorded why this last conjunct is load-bearing *on this route*: it is what
      // separates "this PATCH is the deliberate park" from "this PATCH happens to touch an issue
      // that already carries an external-wait monitor", and without it an ordinary field edit
      // would cancel a run that still has work to do. It is deliberately NOT replicated on
      // `PATCH /issues/:id/monitor` (PEN-5372): every request to that route is a monitor write by
      // construction, so the route itself carries the signal this conjunct tests for here.
      (req.body.executionPolicy !== undefined || (existing.status !== "in_review" && issue.status === "in_review"));

    if (shouldYieldCurrentRunForExternalWait) {
      await yieldCurrentRunForExternalWait({
        actor,
        issue,
        monitor: externalWaitMonitor,
        nextCheckAt: externalWaitNextCheckAt,
      });
    }

    if (actor.runId) {
      await heartbeat.reportRunActivity(actor.runId).catch((err) =>
        logger.warn({ err, runId: actor.runId }, "failed to clear detached run warning after issue activity"));
    }

    // Build activity details with previous values for changed fields
    const previous: Record<string, unknown> = {};
    for (const key of Object.keys(updateFields)) {
      if (key in existing && (existing as Record<string, unknown>)[key] !== (updateFields as Record<string, unknown>)[key]) {
        previous[key] = (existing as Record<string, unknown>)[key];
      }
    }
    if (Array.isArray(req.body.blockedByIssueIds)) {
      previous.blockedByIssueIds = existingRelations?.blockedBy.map((relation) => relation.id) ?? [];
    }

    const hasFieldChanges = Object.keys(previous).length > 0;
    let workspaceChange = null;
    if (hasIssueWorkspaceAuditChange(previous)) {
      try {
        workspaceChange = await buildIssueWorkspaceChangeActivityDetails(db, issue.companyId, existing, issue);
      } catch (err) {
        logger.warn({ err, issueId: issue.id }, "failed to enrich issue workspace change activity details");
        const fallbackNames = emptyWorkspaceNameMaps();
        workspaceChange = {
          from: summarizeIssueWorkspaceForActivity(existing, fallbackNames),
          to: summarizeIssueWorkspaceForActivity(issue, fallbackNames),
        };
      }
    }
    const reopened =
      commentBody &&
      effectiveMoveToTodoRequested &&
      (isClosed || (isBlocked && !hasUnresolvedFirstClassBlockers)) &&
      previous.status !== undefined &&
      issue.status === "todo";
    const reopenFromStatus = reopened ? existing.status : null;
    const scheduledRetrySupersededByComment =
      shouldResumeInProgressScheduledRetry &&
      previous.status !== undefined &&
      existing.status === "in_progress" &&
      issue.status === "todo";
    const statusChangedFromBlockedToTodo =
      existing.status === "blocked" &&
      issue.status === "todo" &&
      (req.body.status !== undefined || reopened);
    const revalidatedRecoveryAction = await revalidateActiveSourceRecoveryAfterCommittedWrite({
      issue,
      trigger: "issue_update",
      actor,
      activeRecoveryAction: activeRecoveryActionBeforeUpdate ?? undefined,
      statusChanged: existing.status !== issue.status,
      assigneeChanged:
        existing.assigneeAgentId !== issue.assigneeAgentId ||
        existing.assigneeUserId !== issue.assigneeUserId,
      blockersChanged: Array.isArray(req.body.blockedByIssueIds),
      executionPolicyChanged: req.body.executionPolicy !== undefined,
      monitorChanged,
      resumeRequested: resumeRequested === true,
      reopened,
      blockedToTodoRecovery: statusChangedFromBlockedToTodo,
    });
    if (activeRecoveryActionBeforeUpdate && !revalidatedRecoveryAction) {
      issueResponse = {
        ...issueResponse,
        activeRecoveryAction: null,
      };
    }
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.updated",
      entityType: "issue",
      entityId: issue.id,
      details: {
        ...updateFields,
        identifier: issue.identifier,
        ...(commentBody ? { source: "comment" } : {}),
        ...(resumeRequested === true ? { resumeIntent: true, followUpRequested: true } : {}),
        ...(reopened ? { reopened: true, reopenedFrom: reopenFromStatus } : {}),
        ...(scheduledRetrySupersededByComment
          ? {
              scheduledRetrySupersededByComment: true,
              scheduledRetryRunId: scheduledRetryForHumanComment?.runId ?? null,
              ...(cancelledScheduledRetryRunId ? { cancelledScheduledRetryRunId } : {}),
            }
          : {}),
        ...(interruptedRunId ? { interruptedRunId } : {}),
        ...(cancelledStatusRunId ? { cancelledStatusRunId } : {}),
        ...(workspaceChange ? { workspaceChange } : {}),
        _previous: hasFieldChanges ? previous : undefined,
        ...summarizeIssueReferenceActivityDetails(
          updateReferenceDiff
            ? {
                addedReferencedIssues: updateReferenceDiff.addedReferencedIssues.map(summarizeIssueRelationForActivity),
                removedReferencedIssues: updateReferenceDiff.removedReferencedIssues.map(summarizeIssueRelationForActivity),
                currentReferencedIssues: updateReferenceDiff.currentReferencedIssues.map(summarizeIssueRelationForActivity),
              }
            : null,
        ),
      },
    });

    const productivityReviewAudit = productivityReviewSourceMutationAudit.current;
    if (productivityReviewAudit && hasFieldChanges) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.productivity_review_source_mutation",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          reviewerAgentId: productivityReviewAudit.reviewerAgentId,
          previousAssigneeAgentId: productivityReviewAudit.previousAssigneeAgentId,
          issueStatus: productivityReviewAudit.issueStatus,
          changedFields: Object.keys(previous),
        },
      });
    }

    // BLO-47464: the assignee agent records a disposition too, but only by CHANGING
    // status. A no-op reaffirmation (e.g. re-sending the `blocked` that recovery's
    // escalation wrote) still needs a board user (#745), so escalations stay visible.
    // Note: the assignee moving an escalated `blocked` row to another status DOES
    // clear the escalation; that status change is the disposition it asks for.
    const assigneeAgentChangedStatus =
      actor.actorType === "agent"
      && actor.agentId != null
      && actor.agentId === existing.assigneeAgentId
      && existing.status !== issue.status;
    const explicitlyRecordedSuccessfulRunDisposition =
      req.body.status !== undefined
      && issue.status !== "in_progress"
      && (actor.actorType === "user" || assigneeAgentChangedStatus);
    if (explicitlyRecordedSuccessfulRunDisposition) {
      // foldTerminal:false — this read decides whether to WRITE the durable
      // resolution row, and `issue` is already terminal by the time we get here.
      // Letting the terminal fold run would report the handoff as resolved and
      // skip the write, losing sourceRunId/correctiveRunId/resolvedByStatus.
      await listSuccessfulRunHandoffStates(db, issue.companyId, [issue.id], {
        hydrateLiveness: false,
        foldTerminal: false,
      })
        .then(async (handoffStates) => {
          const handoff = handoffStates.get(issue.id);
          if (handoff?.state !== "required" && handoff?.state !== "escalated") return;
          await logActivity(db, {
            companyId: issue.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "issue.successful_run_handoff_resolved",
            entityType: "issue",
            entityId: issue.id,
            details: {
              identifier: issue.identifier,
              sourceRunId: handoff.sourceRunId,
              correctiveRunId: handoff.correctiveRunId,
              resolvedByStatus: issue.status,
            },
          });
        })
        .catch((err) => {
          logger.warn({ err, issueId: issue.id }, "failed to log successful run handoff resolution");
        });
    }

    if (Array.isArray(req.body.blockedByIssueIds)) {
      const previousBlockedByIds = new Set((existingRelations?.blockedBy ?? []).map((relation) => relation.id));
      const nextBlockedByIds = new Set(req.body.blockedByIssueIds as string[]);
      const addedBlockedByIssueIds = [...nextBlockedByIds].filter((candidate) => !previousBlockedByIds.has(candidate));
      const removedBlockedByIssueIds = [...previousBlockedByIds].filter((candidate) => !nextBlockedByIds.has(candidate));
      const nextBlockedByRelations = updatedRelations?.blockedBy ?? [];
      const previousBlockedByRelations = existingRelations?.blockedBy ?? [];
      if (addedBlockedByIssueIds.length > 0 || removedBlockedByIssueIds.length > 0) {
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.blockers_updated",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            blockedByIssueIds: req.body.blockedByIssueIds,
            addedBlockedByIssueIds,
            removedBlockedByIssueIds,
            blockedByIssues: nextBlockedByRelations.map(summarizeIssueRelationForActivity),
            addedBlockedByIssues: nextBlockedByRelations
              .filter((relation) => addedBlockedByIssueIds.includes(relation.id))
              .map(summarizeIssueRelationForActivity),
            removedBlockedByIssues: previousBlockedByRelations
              .filter((relation) => removedBlockedByIssueIds.includes(relation.id))
              .map(summarizeIssueRelationForActivity),
          },
        });
      }
    }

    const reviewerChanges = diffExecutionParticipants(previousExecutionPolicy, nextExecutionPolicy, "review");
    if (reviewerChanges.addedParticipants.length > 0 || reviewerChanges.removedParticipants.length > 0) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.reviewers_updated",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          participants: reviewerChanges.participants,
          addedParticipants: reviewerChanges.addedParticipants,
          removedParticipants: reviewerChanges.removedParticipants,
        },
      });
    }

    const approverChanges = diffExecutionParticipants(previousExecutionPolicy, nextExecutionPolicy, "approval");
    if (approverChanges.addedParticipants.length > 0 || approverChanges.removedParticipants.length > 0) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.approvers_updated",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          participants: approverChanges.participants,
          addedParticipants: approverChanges.addedParticipants,
          removedParticipants: approverChanges.removedParticipants,
        },
      });
    }

    const nextStoredExecutionPolicy = normalizeIssueExecutionPolicy(issue.executionPolicy ?? null);
    const previousMonitor = summarizeIssueMonitor(existing, previousExecutionPolicy);
    const nextMonitor = summarizeIssueMonitor(issue, nextStoredExecutionPolicy);
    const monitorScheduledChanged = previousMonitor.nextCheckAt !== nextMonitor.nextCheckAt;
    if (nextMonitor.nextCheckAt && (monitorScheduledChanged || previousMonitor.notes !== nextMonitor.notes)) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.monitor_scheduled",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          nextCheckAt: nextMonitor.nextCheckAt,
          previousNextCheckAt: previousMonitor.nextCheckAt,
          notes: nextMonitor.notes,
          scheduledBy: nextMonitor.scheduledBy,
          serviceName: nextMonitor.serviceName,
          timeoutAt: nextMonitor.timeoutAt,
          maxAttempts: nextMonitor.maxAttempts,
          recoveryPolicy: nextMonitor.recoveryPolicy,
        },
      });
    } else if (!nextMonitor.nextCheckAt && previousMonitor.nextCheckAt) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.monitor_cleared",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          previousNextCheckAt: previousMonitor.nextCheckAt,
          reason: nextMonitor.clearReason ?? "manual",
          notes: previousMonitor.notes,
        },
      });
    }

    if (issue.status === "done" && existing.status !== "done") {
      const tc = getTelemetryClient();
      if (tc && actor.agentId) {
        const actorAgent = await agentsSvc.getById(actor.agentId);
        if (actorAgent) {
          const model = typeof actorAgent.adapterConfig?.model === "string" ? actorAgent.adapterConfig.model : undefined;
          trackAgentTaskCompleted(tc, {
            agentRole: actorAgent.role,
            agentId: actorAgent.id,
            adapterType: actorAgent.adapterType,
            model,
          });
        }
      }
    }

    if (
      issue.harnessKind === "skill_test" &&
      existing.status !== issue.status &&
      (issue.status === "done" || issue.status === "cancelled")
    ) {
      const completedRun = await companySkillsSvc.completeTestRunForIssue({
        companyId: issue.companyId,
        issueId: issue.id,
        outcome: issue.status === "done" ? "succeeded" : "cancelled",
        error: issue.status === "cancelled" ? "Harness issue was cancelled" : null,
      });
      if (completedRun) {
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "company.skill_test_run_completed",
          entityType: "company_skill_test_run",
          entityId: completedRun.id,
          issueId: issue.id,
          details: {
            issueId: issue.id,
            status: completedRun.status,
            outputDocumentKey: completedRun.outputDocumentKey,
          },
        });
      }
    }

    let comment = null;
    if (commentBody) {
      const commentReferenceSummaryBefore = updateReferenceSummaryAfter
        ?? await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      comment = await svc.addComment(id, commentBody, {
        agentId: actor.agentId ?? undefined,
        userId: actor.actorType === "user" ? actor.actorId : undefined,
        runId: actor.runId,
      }, {
        sourceTrust: await sourceTrustForActorWrite(issue, actor),
      });
      await issueReferencesSvc.syncComment(comment.id);
      await externalObjectsSvc.syncCommentSafely(comment.id);
      const commentReferenceSummaryAfter = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
      const commentReferenceDiff = issueReferencesSvc.diffIssueReferenceSummary(
        commentReferenceSummaryBefore,
        commentReferenceSummaryAfter,
      );
      issueResponse = {
        ...issueResponse,
        relatedWork: commentReferenceSummaryAfter,
        referencedIssueIdentifiers: commentReferenceSummaryAfter.outbound.map(
          (item) => item.issue.identifier ?? item.issue.id,
        ),
      };

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.comment_added",
        entityType: "issue",
        entityId: issue.id,
        details: {
          commentId: comment.id,
          bodySnippet: comment.body.slice(0, 120),
          identifier: issue.identifier,
          issueTitle: issue.title,
          ...(resumeRequested === true ? { resumeIntent: true, followUpRequested: true } : {}),
          ...(reopened ? { reopened: true, reopenedFrom: reopenFromStatus, source: "comment" } : {}),
          ...(scheduledRetrySupersededByComment
            ? {
                scheduledRetrySupersededByComment: true,
                scheduledRetryRunId: scheduledRetryForHumanComment?.runId ?? null,
                ...(cancelledScheduledRetryRunId ? { cancelledScheduledRetryRunId } : {}),
              }
            : {}),
          ...(interruptedRunId ? { interruptedRunId } : {}),
          ...(hasFieldChanges ? { updated: true } : {}),
          ...summarizeIssueReferenceActivityDetails({
            addedReferencedIssues: commentReferenceDiff.addedReferencedIssues.map(summarizeIssueRelationForActivity),
            removedReferencedIssues: commentReferenceDiff.removedReferencedIssues.map(summarizeIssueRelationForActivity),
            currentReferencedIssues: commentReferenceDiff.currentReferencedIssues.map(summarizeIssueRelationForActivity),
          }),
        },
        // Full body + author ride on the emitted issue.comment.created plugin
        // event only (not the persisted activity_log row, which keeps the
        // bodySnippet) so the Linear comment bridge can mirror Paperclip
        // comments. The bridge handler reads payload.body / payload.authorName.
        pluginEventPayloadExtra: {
          issueId: issue.id,
          body: comment.body,
          authorName: await resolveCommentAuthorName(actor),
        },
      });

      const expiredInteractions = await issueThreadInteractionService(db).expireRequestConfirmationsSupersededByComment(
        issue,
        comment,
        {
          agentId: actor.agentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
        },
      );
      await logExpiredRequestConfirmations({
        issue,
        interactions: expiredInteractions,
        actor,
        source: "issue.comment",
      });

    } else if (updateReferenceSummaryAfter) {
      issueResponse = {
        ...issueResponse,
        relatedWork: updateReferenceSummaryAfter,
        referencedIssueIdentifiers: updateReferenceSummaryAfter.outbound.map(
          (item) => item.issue.identifier ?? item.issue.id,
        ),
      };
    }

    const assigneeChanged = assigneeWillChange;
    const statusChangedFromBacklog =
      existing.status === "backlog" &&
      issue.status !== "backlog" &&
      req.body.status !== undefined;
    const statusChangedFromClosedToTodo =
      isClosedIssueStatus(existing.status) &&
      issue.status === "todo" &&
      req.body.status !== undefined;
    /**
     * PEN-5776: the sixth park READER, and the first on this route. Registered in
     * `services/issue-park-expiry.ts`'s header list — add any seventh there too.
     *
     * Governs BOTH wake arms below, and it has to. A single PATCH can carry a status
     * change, a comment and a park (`{status:"todo", comment:"…", parkedDisposition:{…}}`
     * — the ordinary reopen shape, and the one measured on PEN-4363), in which case the
     * `issue_status_changed` arm and the `reopened` branch of the comment arm BOTH
     * evaluate against the same row. `addWakeup` collects per agent, so a term on one arm
     * alone suppresses nothing on that write: the other arm still dispatches. Applied to
     * the `reopened` branch only — a plain `issue_commented` wake on a parked row is a
     * human joining the thread, not a resume, and keeps waking.
     *
     * The three status flags above share one `issue_status_changed` wake and carried NO
     * park term at any layer: not here, not in `dispatchIssueWakeups`, not in
     * `services/heartbeat.ts` (whose only `parkedUntil` reads are the expiry-RELEASE
     * select). A park can be set on any status, so a PATCH that reopened a row and
     * parked it IN THE SAME WRITE dispatched a run onto that row about a second later
     * and the park was defeated by the write that created it — measured on PEN-4363 at
     * Δ = 1.099 s against a park with 5 h 43 m left to run. This brings the arm into
     * line with the four readers that already defer to `isDeliberateParkActive`:
     * `hasLiveDeliberatePark` (PEN-4114), `hasActiveParkedDisposition`
     * (`recovery/issue-graph-liveness.ts`), the stranded dispatch sweep (PEN-4871) and
     * `hasLiveDeliberateParkWakePath` (PEN-5021). BLO-27912 is the column's origin, not
     * a reader.
     *
     * ⚠️ DEFERRAL, NOT SUPPRESSION — and the second conjunct is what makes that true.
     * The park's own release wake only fires on `ISSUE_PARK_EXPIRY_WAKE_STATUSES`, so
     * dropping this wake on any OTHER post-update status would leave the row with no
     * wake at all: the exact "second, silent strand" `recovery/service.ts:9770` warns
     * about for lapsed parks, reproduced on the status axis. `statusChangedFromBacklog`
     * is the flag that can land there — it fires on `backlog` -> ANY status, including
     * `blocked` (excluded from park expiry by design, PEN-5291) and the two closed
     * statuses. So the rule is: defer only when the deadline will pick the row back up.
     *
     * Reads the POST-update row on purpose, like the comment arm's own closed-status
     * guard (BLO-29821). That is what lets one PATCH override the deferral: clearing the
     * park in the same write (`parkedDisposition: null`) leaves `issue.parkedUntil` null
     * here and the wake fires normally.
     *
     * Deliberately NOT an author term. See the `issue_status_changed` guard below.
     */
    const wakeDeferredToParkExpiry =
      isDeliberateParkActive(issue.parkedUntil, Date.now()) &&
      isIssueParkExpiryWakeStatus(issue.status);
    const previousExecutionState = parseIssueExecutionState(existing.executionState);
    const nextExecutionState = parseIssueExecutionState(issue.executionState);
    const executionStageWakeup = buildExecutionStageWakeup({
      issueId: issue.id,
      issueStatus: issue.status,
      previousState: previousExecutionState,
      nextState: nextExecutionState,
      interruptedRunId,
      requestedByActorType: actor.actorType,
      requestedByActorId: actor.actorId,
    });

    // Merge all wakeups from this update into one enqueue per agent to avoid duplicate runs.
    void (async () => {
      type WakeupRequest = NonNullable<Parameters<typeof heartbeat.wakeup>[1]>;
      type DependencyReadinessProvider = {
        getDependencyReadiness?: typeof svc.getDependencyReadiness;
      };
      const dependencyReadinessSvc = svc as DependencyReadinessProvider;
      const wakeups = new Map<string, { agentId: string; wakeup: WakeupRequest }>();
      const addWakeup = (agentId: string, wakeup: WakeupRequest) => {
        const wakeIssueId =
          wakeup.payload && typeof wakeup.payload === "object" && typeof wakeup.payload.issueId === "string"
            ? wakeup.payload.issueId
            : issue.id;
        wakeups.set(`${agentId}:${wakeIssueId}`, { agentId, wakeup });
      };
      const addDependencyResolvedWakeup = async (input: {
        agentId: string;
        dependentIssueId: string;
        resolvedBlockerIssueId: string;
        blockerIssueIds: string[];
        source: string;
        mutation: string;
      }) => {
        const idempotencyKey = buildIssueBlockersResolvedWakeIdempotencyKey({
          dependentIssueId: input.dependentIssueId,
          resolvedBlockerIssueId: input.resolvedBlockerIssueId,
        });
        try {
          const existingWake = await findExistingIssueBlockersResolvedWake(db, {
            companyId: issue.companyId,
            idempotencyKey,
          });
          if (existingWake) return;
        } catch (err) {
          logger.warn(
            { err, issueId: input.dependentIssueId, idempotencyKey },
            "failed to check existing dependency wake before issue update wake",
          );
        }
        addWakeup(input.agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
          payload: {
            issueId: input.dependentIssueId,
            resolvedBlockerIssueId: input.resolvedBlockerIssueId,
            blockerIssueIds: input.blockerIssueIds,
            mutation: input.mutation,
          },
          idempotencyKey,
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
          contextSnapshot: {
            issueId: input.dependentIssueId,
            taskId: input.dependentIssueId,
            wakeReason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
            source: input.source,
            resolvedBlockerIssueId: input.resolvedBlockerIssueId,
            blockerIssueIds: input.blockerIssueIds,
          },
        });
      };

      if (executionStageWakeup) {
        addWakeup(executionStageWakeup.agentId, executionStageWakeup.wakeup);
      } else if (
        assigneeChanged &&
        issue.assigneeAgentId &&
        issue.status !== "backlog" &&
        !isClosedIssueStatus(issue.status)
      ) {
        addWakeup(issue.assigneeAgentId, {
          source: "assignment",
          triggerDetail: "system",
          reason: "issue_assigned",
          payload: {
            issueId: issue.id,
            ...(comment ? { commentId: comment.id } : {}),
            mutation: "update",
            ...(resumeRequested === true ? { resumeIntent: true, followUpRequested: true } : {}),
            ...(interruptedRunId ? { interruptedRunId } : {}),
          },
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
          contextSnapshot: {
            issueId: issue.id,
            ...(comment
              ? {
                  taskId: issue.id,
                  commentId: comment.id,
                  wakeCommentId: comment.id,
                }
              : {}),
            source: "issue.update",
            ...(resumeRequested === true ? { resumeIntent: true, followUpRequested: true } : {}),
            ...(interruptedRunId ? { interruptedRunId } : {}),
          },
        });
      }

      // PEN-5776 box 3 — the DECISION, recorded where the code is.
      //
      // This arm deliberately carries NO author predicate, and that is a decision rather
      // than a remaining gap. A seat is not a run: the run that writes `done` -> `todo` is
      // normally on its way out, and the new run is the mechanism by which the seat acts
      // on the transition it just wrote. Suppressing on `actor.actorId === assigneeAgentId`
      // would leave a self-reopened row with no wake until the next scheduled heartbeat.
      // The codebase already holds that position on the sibling comment arm below, which
      // bypasses its own `selfComment` guard when `reopened` is true (`reopened ||
      // !skipAssigneeCommentWake`) — a self-authored reopen is MEANT to wake its author.
      //
      // The signal that distinguishes "re-enter this row" from "leave it alone" is the
      // PARK, not the identity of the writer, and that is the term added above.
      //
      // What the arm genuinely lacked beside it is the term its sibling DOES carry: the
      // POST-update closed-status check (BLO-29821). `statusChangedFromBacklog` fires on
      // `backlog` -> ANY other status, so a single PATCH that retired a row
      // (`{status: "cancelled"}`) woke its assignee onto work that was terminal by the time
      // the wake was claimed — measured on PEN-5763, Δ = 0.319 s, and the run it dispatched
      // ended `cancelled` having had nothing to do. That is the BLO-23206 shape: a wake
      // that revives work somebody finished. Reading the post-update status is the point;
      // `existing.status` is one write behind and would miss exactly this case.
      const statusChangeWakeOntoClosedRow = isClosedIssueStatus(issue.status);

      if (
        !assigneeChanged &&
        (statusChangedFromBacklog || statusChangedFromBlockedToTodo || statusChangedFromClosedToTodo) &&
        !wakeDeferredToParkExpiry &&
        !statusChangeWakeOntoClosedRow &&
        issue.assigneeAgentId
      ) {
        addWakeup(issue.assigneeAgentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "issue_status_changed",
          payload: {
            issueId: issue.id,
            mutation: "update",
            ...(resumeRequested === true ? { resumeIntent: true, followUpRequested: true } : {}),
            ...(interruptedRunId ? { interruptedRunId } : {}),
          },
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
          contextSnapshot: {
            issueId: issue.id,
            source: "issue.status_change",
            ...(resumeRequested === true ? { resumeIntent: true, followUpRequested: true } : {}),
            ...(interruptedRunId ? { interruptedRunId } : {}),
          },
        });
      }

      if (commentBody && comment) {
        const assigneeId = issue.assigneeAgentId;
        const actorIsAgent = actor.actorType === "agent";
        const selfComment = actorIsAgent && actor.actorId === assigneeId;
        // BLO-29821: this must read the POST-update status, not `isClosed` — which is
        // `existing.status`, i.e. one write behind. A single PATCH that both closes the
        // issue and posts the closing comment (`{status:"cancelled", comment:"..."}`)
        // would otherwise slip past this guard and wake the assignee on an issue that is
        // already terminal by the time the wake is claimed. `isClosed` itself stays
        // pre-update on purpose: `reopened` above is defined in terms of it.
        //
        // Terminal issues are closed work for every agent, including explicitly mentioned
        // peers. Only an explicit reopen makes the thread actionable again.
        const skipAssigneeCommentWake = selfComment || isClosedIssueStatus(issue.status);

        // PEN-5776: `reopened` deliberately bypasses `skipAssigneeCommentWake` (a
        // self-authored reopen is meant to wake its author — see the status arm above),
        // but it must not also bypass a live park. A reopen-with-comment that sets a park
        // in the same write is the exact shape measured on PEN-4363, and without this the
        // status arm's deferral buys nothing on that write: both arms evaluate, and this
        // one would still dispatch. The plain `issue_commented` wake is left alone.
        const reopenWakeSuppressed = reopened
          ? wakeDeferredToParkExpiry
          : skipAssigneeCommentWake;

        if (assigneeId && !assigneeChanged && !reopenWakeSuppressed) {
          addWakeup(assigneeId, {
            source: "automation",
            triggerDetail: "system",
            reason: reopened ? "issue_reopened_via_comment" : "issue_commented",
            payload: {
              issueId: id,
              commentId: comment.id,
              mutation: "comment",
              ...(reopened ? { reopenedFrom: reopenFromStatus } : {}),
              ...(resumeRequested === true ? { resumeIntent: true, followUpRequested: true } : {}),
              ...(interruptedRunId ? { interruptedRunId } : {}),
            },
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: {
              issueId: id,
              taskId: id,
              commentId: comment.id,
              wakeCommentId: comment.id,
              source: reopened ? "issue.comment.reopen" : "issue.comment",
              wakeReason: reopened ? "issue_reopened_via_comment" : "issue_commented",
              ...(reopened ? { reopenedFrom: reopenFromStatus } : {}),
              ...(resumeRequested === true ? { resumeIntent: true, followUpRequested: true } : {}),
              ...(interruptedRunId ? { interruptedRunId } : {}),
            },
          });
        }

        let mentionedIds: string[] = [];
        try {
          mentionedIds = await svc.findMentionedAgents(issue.companyId, commentBody);
        } catch (err) {
          logger.warn({ err, issueId: id }, "failed to resolve @-mentions");
        }

        let authorUserIsActiveMember = false;
        if (mentionedIds.length > 0 && actor.actorType === "user") {
          try {
            authorUserIsActiveMember = Boolean(
              await getActiveCompanyMembership(db, issue.companyId, "user", actor.actorId),
            );
          } catch (err) {
            logger.warn({ err, issueId: id }, "failed to resolve comment author membership for @-mentions");
          }
        }

        for (const mentionedId of mentionedIds) {
          // PEN-6035: the two guards that stood here are the two terms of
          // `classifyIssueMentionWake`, in the same order. This route returns
          // no mention receipt, so nothing here reads the verdict apart from
          // the `continue` — it shares the function so that a term added for
          // the comment route cannot silently skip this one.
          if (classifyIssueMentionWake({
            mentionedAgentId: mentionedId,
            issueStatus: issue.status,
            reopened,
            issueAssigneeAgentId: issue.assigneeAgentId,
            authorAgentId: actor.actorType === "agent" ? actor.actorId : null,
            authorUserIsActiveMember,
          }) !== "wake") continue;
          addWakeup(mentionedId, {
            source: "automation",
            triggerDetail: "system",
            reason: "issue_comment_mentioned",
            payload: { issueId: id, commentId: comment.id },
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: {
              issueId: id,
              taskId: id,
              commentId: comment.id,
              wakeCommentId: comment.id,
              wakeReason: "issue_comment_mentioned",
              source: "comment.mention",
            },
          });
        }
      }

      const becameDone = existing.status !== "done" && issue.status === "done";
      if (becameDone) {
        const dependents = await svc.listWakeableBlockedDependents(issue.id);
        for (const dependent of dependents) {
          await addDependencyResolvedWakeup({
            agentId: dependent.assigneeAgentId,
            dependentIssueId: dependent.id,
            resolvedBlockerIssueId: issue.id,
            blockerIssueIds: dependent.blockerIssueIds,
            source: "issue.blockers_resolved",
            mutation: "blocker_done",
          });
        }
        // BLO-21523 phase 2: the wake above only reaches assigned, wakeable
        // dependents. Flip `status` for every `blocked` dependent this
        // blocker's `done` transition may have freed — including unassigned
        // ones no wake ever targets — so the fix isn't just "the agent got
        // told," it's "the row is dispatchable."
        try {
          const blockedDependentIds = await listBlockedDependentIssueIds(db, issue.companyId, issue.id);
          if (blockedDependentIds.length > 0) {
            await recomputeBlockedIssuesStatusIfReady(db, issue.companyId, blockedDependentIds, {
              triggerPath: "eager_status_recompute",
            });
          }
        } catch (err) {
          logger.warn(
            { err, issueId: issue.id },
            "failed to recompute blocked dependents' status after blocker resolved",
          );
        }
      }

      // BLO-21523 phase 2: clearing this issue's own last blocker (via
      // `blockedByIssueIds`) must recompute its `status` even when it has no
      // assignee yet to wake.
      //
      // Gated on an actual blocker-edge write, NOT on the broader wake
      // condition below. The wake's other two disjuncts are not blocker
      // transitions: `existing.status !== "blocked"` fires on a transition
      // *into* blocked, and the assignee comparison fires on reassignment.
      // Since an issue with no blocker edges is always dependency-ready,
      // reusing them here would flip a bare `PATCH {status: "blocked"}` — the
      // common "blocked on a human/external gate" escalation, which carries no
      // edges by construction — straight back to `todo`, contradicting the
      // 200 the caller just received and making `blocked` unsettable.
      const statusRecomputeCandidate =
        issue.status === "blocked" && Array.isArray(req.body.blockedByIssueIds);
      if (statusRecomputeCandidate) {
        try {
          await recomputeBlockedIssuesStatusIfReady(db, issue.companyId, [issue.id], {
            triggerPath: "eager_status_recompute",
          });
        } catch (err) {
          logger.warn({ err, issueId: issue.id }, "failed to recompute blocked status after blocker-transition");
        }
      }

      const restoredBlockedReadyDependency =
        issue.status === "blocked" &&
        (
          existing.status !== "blocked" ||
          Array.isArray(req.body.blockedByIssueIds) ||
          existing.assigneeAgentId !== issue.assigneeAgentId
        ) &&
        issue.assigneeAgentId;
      if (restoredBlockedReadyDependency && typeof dependencyReadinessSvc.getDependencyReadiness === "function") {
        const readiness = await dependencyReadinessSvc.getDependencyReadiness(issue.id);
        const resolvedBlockerIssueId = readiness.blockerIssueIds[0] ?? null;
        if (
          resolvedBlockerIssueId &&
          readiness.isDependencyReady &&
          readiness.blockerIssueIds.length > 0
        ) {
          await addDependencyResolvedWakeup({
            agentId: issue.assigneeAgentId!,
            dependentIssueId: issue.id,
            resolvedBlockerIssueId,
            blockerIssueIds: readiness.blockerIssueIds,
            source: "issue.blockers_restored",
            mutation: "blocked_dependency_restored",
          });
        }
      }

      const becameTerminal =
        !["done", "cancelled"].includes(existing.status) && ["done", "cancelled"].includes(issue.status);
      if (becameTerminal) {
        await destroyReusableSandboxLeasesForTerminalIssue(issue);
      }
      if (becameTerminal && issue.parentId) {
        const parent = await svc.getWakeableParentAfterChildCompletion(issue.parentId);
        if (parent) {
          addWakeup(parent.assigneeAgentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "issue_children_completed",
            payload: {
              issueId: parent.id,
              completedChildIssueId: issue.id,
              childIssueIds: parent.childIssueIds,
              childIssueSummaries: parent.childIssueSummaries,
              childIssueSummaryTruncated: parent.childIssueSummaryTruncated,
            },
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: {
              issueId: parent.id,
              taskId: parent.id,
              wakeReason: "issue_children_completed",
              source: "issue.children_completed",
              completedChildIssueId: issue.id,
              childIssueIds: parent.childIssueIds,
              childIssueSummaries: parent.childIssueSummaries,
              childIssueSummaryTruncated: parent.childIssueSummaryTruncated,
            },
          });
        }
      }

      dispatchIssueWakeups(issue.id, wakeups);
    })();

    await queueTaskWatchdogEvaluation(issue, actor.runId);
    res.json({ ...(await withPublicIssueWorkspaceSettings(req, issueResponse)), comment });
  });

  router.delete("/issues/:id", async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!existing) return;
    // BLO-29150: `svc.remove` is a hard delete and the attachment objects go
    // with it, so this route does not accept a bare checkout/execution run lock
    // as delete authority — see requireAssignmentForRunLockAuthority.
    if (
      !(await assertAgentIssueMutationAllowed(req, res, existing, {
        requireAssignmentForRunLockAuthority: true,
      }))
    ) {
      return;
    }
    const attachments = await svc.listAttachments(id);

    const issue = await svc.remove(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }

    for (const attachment of attachments) {
      try {
        await storage.deleteObject(attachment.companyId, attachment.objectKey);
      } catch (err) {
        logger.warn({ err, issueId: id, attachmentId: attachment.id }, "failed to delete attachment object during issue delete");
      }
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.deleted",
      entityType: "issue",
      entityId: issue.id,
    });

    await queueTaskWatchdogEvaluation(existing, actor.runId);
    res.json(await withPublicIssueWorkspaceSettings(req, issue));
  });

  router.post("/issues/:id/checkout", validate(checkoutIssueSchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;

    if (issue.projectId) {
      const project = await projectsSvc.getById(issue.projectId);
      if (project?.pausedAt) {
        res.status(409).json({
          error:
            project.pauseReason === "budget"
              ? "Project is paused because its budget hard-stop was reached"
              : "Project is paused",
        });
        return;
      }
    }

    if (req.actor.type === "agent" && req.actor.agentId !== req.body.agentId) {
      res.status(403).json({ error: "Agent can only checkout as itself" });
      return;
    }

    let activeRecoveryActionForCheckout: Awaited<ReturnType<typeof recoveryActionsSvc.getActiveForIssue>> = null;
    let recoveryCheckoutLookupError: unknown = null;
    if (issue.assigneeAgentId !== req.body.agentId) {
      try {
        activeRecoveryActionForCheckout = await recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id);
      } catch (err) {
        recoveryCheckoutLookupError = err;
        logger.error(
          { err, issueId: issue.id, companyId: issue.companyId, agentId: req.body.agentId },
          "failed to load active recovery action for issue checkout authorization",
        );
      }
    }
    const allowSourceScopedRecoveryOwnerCheckout =
      req.actor.type === "agent" &&
      req.actor.agentId === req.body.agentId &&
      activeRecoveryActionForCheckout !== null &&
      // Keep this belt-and-suspenders source check alongside the service-level atomic revalidation.
      activeRecoveryActionForCheckout.sourceIssueId === issue.id &&
      (activeRecoveryActionForCheckout.status === "active" || activeRecoveryActionForCheckout.status === "escalated") &&
      activeRecoveryActionForCheckout.ownerAgentId === req.body.agentId;

    // BLO-22666 AC3: the pending stage is pinned to this agent as its
    // `currentParticipant`, but the issue belongs to somebody else. The stage
    // decision is already authorized for this actor on `PATCH /issues/:id`; this
    // lets it take the lock first so that decision is atomic instead of racing.
    //
    // It bypasses the `tasks:assign` self-appointment door below because it is
    // NOT a self-appointment: the service-side claim writes only the lock
    // columns and leaves `assigneeAgentId` untouched, so nothing here can widen
    // into general issue ownership. The pin is re-asserted inside the claiming
    // UPDATE, so this read is a fast path, not the authorization.
    const allowExecutionStageParticipantClaim =
      req.actor.type === "agent" &&
      req.actor.agentId === req.body.agentId &&
      issue.status === "in_review" &&
      issue.assigneeAgentId !== req.body.agentId &&
      (() => {
        const state = parseIssueExecutionState(issue.executionState);
        if (state?.status !== "pending") return false;
        const participant = state.currentParticipant;
        return participant?.type === "agent" && participant.agentId === req.body.agentId;
      })();

    // PEN-5940: a row a PERSON holds is refused at this door by `svc.checkout`'s
    // own claim predicate, atomically and on every branch that writes
    // `assigneeAgentId`, so asking `tasks:assign` the same question here adds
    // no refusal the predicate does not already make — and it subtracts one.
    // The refusal this door owes a human-held row is the service's 409, because
    // that path also clears a dead run's execution lock on its way out; a 403
    // raised here fires before `svc.checkout` and preempts the hygiene. Both
    // halves are pinned by "does not let agent checkout seize an in_review
    // issue assigned to a human reviewer" and "clears but does not adopt a
    // stale execution lock on an in_review issue assigned to a human reviewer".
    //
    // Delegating is safe only because the predicate is complete, which is a
    // property that had to be established rather than assumed — the
    // recovery-owner branch was missing the term until PEN-5940, and that
    // branch skips every route-level gate by design. The guard remains live on
    // the PATCH assignment door, which has no such predicate under it.
    //
    // PEN-6049: delegate the QUESTION, not the CALL. This was briefly a fourth
    // conjunct of the `if` below, which skipped `assertCanAssignTasks` outright
    // on a human-held row — and with it the BLO-19094 origin-kind guard and the
    // restricted-policy grant check, neither of which the argument above says
    // anything about. `issue` is a pre-read: a person unassigned between it and
    // the claiming UPDATE leaves `unassignedAgentCheckoutCondition` matching,
    // so the claim lands with `tasks:assign` never having run. The question is
    // delegated at the parameter instead, where its scope is exactly itself.
    const humanHeldQuestionDelegatedToClaimPredicate = null;

    if (
      issue.assigneeAgentId !== req.body.agentId &&
      !allowSourceScopedRecoveryOwnerCheckout &&
      !allowExecutionStageParticipantClaim
    ) {
      try {
        await assertCanAssignTasks(req, issue.companyId, {
          issueId: issue.id,
          projectId: issue.projectId ?? null,
          parentIssueId: issue.parentId ?? null,
          assigneeAgentId: req.body.agentId,
          // Correctly `null`: this route's assignment target is an agent, so
          // nobody is being handed work as a user. PEN-5940 — this is NOT the
          // row's current human holder, which is the different question that
          // `currentAssigneeUserId` below asks.
          assigneeUserId: null,
          // BLO-19094: this is the self-appointment door. Supplying both lets
          // the `tasks:assign` guard refuse a claim on a review/recovery shell
          // the actor was not assigned, without reloading the row.
          originKind: issue.originKind ?? null,
          currentAssigneeAgentId: issue.assigneeAgentId ?? null,
          // PEN-6049. This `null` is this door DECLINING to answer the
          // human-held question — not asserting that nobody holds the row. It
          // may; the pre-read above can see that it may.
          //
          // That is not the fail-open literal PEN-5940 was filed about, and the
          // discriminator is not the value but whether anything else enforces
          // the rule. The PEN-5940 hazard was a literal standing in for the
          // ONLY control. Here the control is `svc.checkout`'s claim predicate,
          // which sits in the WHERE clause of the claiming UPDATE and so is
          // strictly stronger than any answer this route could compute from a
          // row it read earlier — and it is that pre-read, not the rule, that
          // the literal declines to speak for. The PATCH assignment door has no
          // predicate under it, so there the live field is still the only
          // control and is still passed; auditing this line means auditing the
          // predicate's completeness, not this call.
          //
          // Omitting the field is the worse of the two, not the safer:
          // `undefined` means "the caller did not look", which reloads the row
          // inside `assignmentOntoHumanHeldIssueRefusal`, making every
          // ordinary checkout pay a SELECT that split exists to avoid — and
          // denying 403 before `svc.checkout`, the exact preemption the comment
          // above this `if` exists to prevent.
          currentAssigneeUserId: humanHeldQuestionDelegatedToClaimPredicate,
        });
      } catch (err) {
        if (recoveryCheckoutLookupError) {
          logger.error(
            {
              err: recoveryCheckoutLookupError,
              assignmentErr: err,
              issueId: issue.id,
              companyId: issue.companyId,
              agentId: req.body.agentId,
            },
            "failed to verify recovery checkout authorization and assignment fallback was denied",
          );
          res.status(500).json({
            error: "Failed to verify recovery checkout authorization",
            reason: "recovery_lookup_failed",
          });
          return;
        }
        throw err;
      }
    }

    // BLO-22856: until this check, checkout was the only issue-mutating route
    // that never consulted the `issue:mutate` boundary. It gated solely on
    // `tasks:assign` above — and only in the cross-assignee case, so a
    // self-assigned checkout was authorized by nothing but company access.
    // `tasks:assign` and `issue:mutate` admit different actor sets, so an actor
    // could clear checkout, move the row `blocked`/`todo` -> `in_progress` and
    // take the run lock, and then be denied by every endpoint that could undo
    // it: upsert-document, PATCH, and release all run the boundary this skipped.
    // That is a one-way door — the row strands `in_progress` until an
    // out-of-band `stranded_assigned_issue` recovery action clears it, because
    // the actor cannot even release its own checkout.
    //
    // The watchdog gate is the half that leaks without any race. Its own
    // comment on `assertTaskWatchdogScopedIssueMutationAllowed` states the
    // invariant — resolve the scope "before any current-run bypass so stale or
    // forged watchdog context cannot inherit broader execution-lock authority" —
    // and checkout violated it by never resolving the scope at all. A watchdog
    // run could therefore check out an issue outside the watched subtree and
    // then be refused by release, which does run the gate (403 out-of-subtree,
    // 409 stale fingerprint). Run it unconditionally here, exactly as release
    // does, including for the recovery owner: release grants that actor no
    // watchdog exemption either, so exempting it here would reopen the gap.
    //
    // A non-null result IS the verdict, mirroring
    // `assertAgentIssueMutationAllowed`'s `if (watchdogDecision !== null)
    // return watchdogDecision`. A valid in-subtree watchdog scope deliberately
    // widens past the ordinary boundary, so stacking the boundary check on top
    // of an allow would deny mutations release permits — the opposite of the
    // symmetry this change exists to establish.
    let watchdogScopeAuthorized = false;
    if (req.actor.type === "agent") {
      const watchdogDecision = await assertTaskWatchdogScopedIssueMutationAllowed(req, res, issue, {
        deniedWriteAction: "issue:mutate",
      });
      if (watchdogDecision === false) return;
      watchdogScopeAuthorized = watchdogDecision === true;
    }

    // Deliberately placed AFTER the `tasks:assign` gate so every denial that
    // fires today keeps its current status and message; this only closes states
    // that currently succeed. The recovery owner is exempt for the same reason
    // `POST /issues/:id/release` exempts it via `allowRecoveryActionOwner`: that
    // actor is authorized BY the active recovery action rather than by the
    // ordinary boundary (which denies, since the row is assigned to someone
    // else), and `svc.checkout` re-validates the action atomically in the
    // UPDATE's WHERE clause.
    //
    // PEN-5920: `deny_human_assigned_issue` is exempt here, and only here. That
    // denial says "a person holds this row, so generic unassigned-issue access
    // stops short of the write" — which is a statement about writing to
    // somebody's issue, and checkout is not that. Checkout asks to TAKE the
    // row, and `svc.checkout` already answers no, atomically, in the claiming
    // UPDATE's own WHERE clause: `unassignedAgentCheckoutCondition` requires
    // BOTH assignee columns null, and the same-run arm requires the actor to be
    // the agent assignee. The recovery-owner arm cannot apply here at all — it
    // is built only when `allowSourceScopedRecoveryOwner` is passed, and this
    // block already excludes that actor, before and after this change. So no
    // OWNERSHIP arm can match a human-held row on a request that reaches this
    // exemption: checkout answers 409 and the row stays the person's.
    //
    // One arm does still apply, and it is not an ownership arm. The BLO-22666
    // execution-stage participant claim (`allowExecutionStageParticipantClaim`,
    // `services/issues.ts`) is NOT excluded by this block's condition, so it
    // reaches here, and it has no `assigneeUserId` term — on a human-held
    // `in_review` row whose PENDING stage names this agent, it succeeds. That
    // is correct and is exactly what the base allowed before this change: it
    // writes the lock columns only (`checkoutRunId` + the execution patch),
    // leaving `assigneeAgentId`, `assigneeUserId`, `status` and `startedAt`
    // untouched, and it re-asserts the participant pin inside its own UPDATE.
    // So the exemption grants a lock to a named stage participant, never
    // ownership to anyone.
    //
    // (That arm does need an `assigneeUserId` term of its own, on the path that
    // DOES enable it — a live `master` hole, independent of this PR, which
    // PEN-5940 / #3508 closes. Nothing here depends on it landing first.)
    //
    // PEN-6049, measured when #3508 finally landed: read that parenthetical
    // narrowly. #3508 adds `isNull(issues.assigneeUserId)` to exactly ONE arm,
    // `activeRecoveryOwnerCondition` in `services/issues.ts` — the ownership
    // arm, the one whose UPDATE sets `assigneeUserId: null`. It adds NOTHING to
    // the BLO-22666 stage-participant claim, which still has no such term. That
    // is deliberate and is not a gap left open: the participant UPDATE writes
    // the lock columns only, so there is no ownership for a term to protect.
    // Recorded because a reader arriving after #3508 would otherwise take the
    // line above as saying both arms were closed, and the one that was not is
    // the one that reads as still needing something.
    //
    // What it keeps is the hygiene. `clearStaleExecutionLock` runs INSIDE
    // `svc.checkout`, on the refusal path, and a refused checkout is the only
    // caller that reaps a dead run's execution lock off this class of row —
    // `releaseExecutionLockIfOwnerReapable`'s other caller is the recovery
    // escalation loop, which does not cover it. A 403 raised here instead of
    // the service's 409 skips that, so a human-held `in_review` row keeps a
    // dead run's lock forever. Measured by the CTO against this branch and
    // reproduced here: the two named human-reviewer cases in
    // `issue-stale-execution-lock-routes.test.ts` fail, and the second is that
    // hygiene. #3508 removed the identical defect from the `tasks:assign` door
    // the same way.
    //
    // Deliberately keyed on the reason and not on the row's shape. A human-held
    // row that is ALSO a review/escalation shell is denied earlier, by
    // `recoveryOrReviewIssueBlocksUnassignedAgentClaim`, under the ordinary
    // `deny_missing_grant` — and that 403, with its own message, is unchanged.
    // Matching on `assigneeUserId` here would have swallowed it too.
    if (req.actor.type === "agent" && !allowSourceScopedRecoveryOwnerCheckout && !watchdogScopeAuthorized) {
      const checkoutBoundaryDecision = await decideIssueAccess(req, issue, "issue:mutate");
      if (!checkoutBoundaryDecision.allowed && checkoutBoundaryDecision.reason !== "deny_human_assigned_issue") {
        await recordDeniedIssueWrite(req, issue, "issue:mutate", {
          reason: deniedBoundaryReason(checkoutBoundaryDecision.reason),
          boundaryReason: checkoutBoundaryDecision.reason,
          responseStatus: 403,
        });
        respondIssueBoundaryDenied(res, checkoutBoundaryDecision);
        return;
      }
    }

    const closedExecutionWorkspace = await getClosedIssueExecutionWorkspace(issue);
    if (closedExecutionWorkspace) {
      respondClosedIssueExecutionWorkspace(res, closedExecutionWorkspace);
      return;
    }

    const checkoutRunId = requireAgentRunId(req, res);
    if (req.actor.type === "agent" && !checkoutRunId) return;
    const updated = await svc.checkout(id, req.body.agentId, req.body.expectedStatuses, checkoutRunId, {
      allowSourceScopedRecoveryOwner: allowSourceScopedRecoveryOwnerCheckout,
      allowExecutionStageParticipantClaim,
      recoveryActionId: activeRecoveryActionForCheckout?.id ?? null,
      recoveryActionStatus: activeRecoveryActionForCheckout?.status ?? null,
    });
    const actor = getActorInfo(req);
    if (updated?.harnessKind === "skill_test") {
      await companySkillsSvc.markTestRunRunning(updated.companyId, updated.id);
    }

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.checked_out",
      entityType: "issue",
      entityId: issue.id,
      details: { agentId: req.body.agentId },
    });

    if (
      shouldWakeAssigneeOnCheckout({
        actorType: req.actor.type,
        actorAgentId: req.actor.type === "agent" ? req.actor.agentId ?? null : null,
        checkoutAgentId: req.body.agentId,
        checkoutRunId,
      })
    ) {
      void heartbeat
        .wakeup(req.body.agentId, {
          source: "assignment",
          triggerDetail: "system",
          reason: "issue_checked_out",
          payload: { issueId: issue.id, mutation: "checkout" },
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
          contextSnapshot: { issueId: issue.id, source: "issue.checkout" },
        })
        .catch((err) => logger.warn({ err, issueId: issue.id }, "failed to wake assignee on issue checkout"));
    }

    res.json(await withPublicIssueWorkspaceSettings(req, updated));
  });

  router.post("/issues/:id/release", async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!existing) return;

    const forceRequested = req.body?.force === true;

    if (forceRequested) {
      if (req.actor.type !== "board") {
        res.status(403).json({ error: "Only board users can force-release a locked issue" });
        return;
      }
      const released = await svc.forceRelease(id);
      if (!released) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: released.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "issue.force_released",
        entityType: "issue",
        entityId: released.id,
      });
      res.json(await withPublicIssueWorkspaceSettings(req, released));
      return;
    }

    if (!(await assertAgentIssueMutationAllowed(req, res, existing))) return;

    const actorRunId = requireAgentRunId(req, res);
    if (req.actor.type === "agent" && !actorRunId) return;

    const { unassign = false } = req.body ?? {};
    if (typeof unassign !== "boolean") {
      res.status(400).json({ error: "unassign must be a boolean" });
      return;
    }
    const released = await svc.release(
      id,
      req.actor.type === "agent" ? req.actor.agentId : undefined,
      actorRunId,
      { unassign },
    );
    if (!released) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: released.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.released",
      entityType: "issue",
      entityId: released.id,
      details: { unassigned: !released.assigneeAgentId },
    });

    res.json(await withPublicIssueWorkspaceSettings(req, released));
  });

  router.post("/issues/:id/admin/force-release", async (req, res) => {
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Board access required" });
      return;
    }
    if (!req.actor.userId) {
      throw forbidden("Board user context required");
    }

    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!existing) return;

    const clearAssignee = req.query.clearAssignee === "true";
    const result = await svc.adminForceRelease(id, { clearAssignee });
    if (!result) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: result.issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.admin_force_release",
      entityType: "issue",
      entityId: result.issue.id,
      details: {
        issueId: result.issue.id,
        actorUserId: req.actor.userId,
        prevCheckoutRunId: result.previous.checkoutRunId,
        prevExecutionRunId: result.previous.executionRunId,
        clearAssignee,
      },
    });

    res.json({ ...result, issue: await withPublicIssueWorkspaceSettings(req, result.issue) });
  });

  router.get("/issues/:id/comments", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const afterCommentId =
      typeof req.query.after === "string" && req.query.after.trim().length > 0
        ? req.query.after.trim()
        : typeof req.query.afterCommentId === "string" && req.query.afterCommentId.trim().length > 0
          ? req.query.afterCommentId.trim()
          : null;
    // PEN-4458: `after` reaches a `uuid` column, so a non-UUID value used to
    // surface as a bare `500 Internal server error` from Postgres `22P02` --
    // a caller mistake reported as a server fault, with nothing naming the
    // offending parameter. Refuse it here with the same `after_cursor_*` code
    // family the service uses for a well-formed-but-unknown cursor.
    if (afterCommentId !== null && !isUuidLike(afterCommentId)) {
      throw badRequest("after must be a comment UUID", {
        code: "after_cursor_malformed",
        after: afterCommentId,
      });
    }
    const order =
      typeof req.query.order === "string" && req.query.order.trim().toLowerCase() === "asc"
        ? "asc"
        : "desc";
    const limitRaw =
      typeof req.query.limit === "string" && req.query.limit.trim().length > 0
        ? Number(req.query.limit)
        : null;
    const limit =
      limitRaw && Number.isFinite(limitRaw) && limitRaw > 0
        ? Math.min(Math.floor(limitRaw), MAX_ISSUE_COMMENT_LIMIT)
        : null;
    const comments = await svc.listComments(id, {
      afterCommentId,
      order,
      limit,
    });
    res.json(comments);
  });

  router.get("/issues/:id/interactions", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const actor = getActorInfo(req);
    const interactionSvc = issueThreadInteractionService(db);
    const expiredInteractions = await interactionSvc.expireRequestConfirmationsSupersededByHistoricalComments(issue);
    await logExpiredRequestConfirmations({
      issue,
      interactions: expiredInteractions,
      actor,
      source: "issue.interactions.catchup_superseded_by_comment",
    });

    const interactions = await interactionSvc.listForIssue(id);
    res.json(interactions);
  });

  router.post(
    "/issues/:id/interactions",
    captureUnrecognizedInteractionPayloadKeys,
    validate(createIssueThreadInteractionSchema),
    async (req, res) => {
      const unrecognizedPayloadKeys = (res.locals.unrecognizedInteractionPayloadKeys ?? []) as string[];
      const id = req.params.id as string;
      const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
      if (!issue) return;
      if (req.actor.type === "agent") {
        if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
        if (await assertLowTrustControlPlaneDenied(req, res, issue.companyId, issue)) return;
      } else {
        assertBoard(req);
      }

      const actor = getActorInfo(req);
      const agentSourceRunId = req.actor.type === "agent" ? requireAgentRunId(req, res) : null;
      if (req.actor.type === "agent" && !agentSourceRunId) return;
      if (req.body.kind === "request_confirmation" && req.body.payload?.toolAction !== undefined) {
        throw unprocessable("payload.toolAction is server-owned metadata and cannot be supplied when creating an interaction");
      }

      const interaction = await issueThreadInteractionService(db).create(issue, {
        ...req.body,
        sourceRunId: req.actor.type === "agent" ? agentSourceRunId : req.body.sourceRunId ?? null,
      }, {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
      });

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.thread_interaction_created",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          continuationPolicy: interaction.continuationPolicy,
          title: interaction.title ?? null,
          summary: interaction.summary ?? null,
        },
      });

      // Counted here rather than at capture time, so the series only ever reflects
      // requests that actually produced a card. Labelled by the CREATED card's kind,
      // which a caller cannot steer independently of what the server honoured.
      if (unrecognizedPayloadKeys.length > 0) {
        recordUnrecognizedInteractionPayloadKeys(interaction.kind, unrecognizedPayloadKeys);
      }
      // Present on EVERY create, `[]` included. The absent-vs-empty distinction is
      // load-bearing: an empty array says this server checked and dropped nothing, while
      // the field missing entirely says the server predates PEN-4445 and can say nothing
      // either way. Collapsing the two would leave the caller diffing payloads to find
      // out, which is the thing this replaces.
      res.status(201).json({ ...interaction, unrecognizedPayloadKeys });
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/accept",
    validate(acceptIssueThreadInteractionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const interactionId = req.params.interactionId as string;
      const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
      if (!issue) return;
      if (await rejectAgentIssueThreadInteractionResolution(req, res, issue)) return;
      assertBoard(req);

      const actor = getActorInfo(req);
      const { interaction, createdIssues, continuationIssue } = await issueThreadInteractionService(db).acceptInteraction(issue, interactionId, req.body, {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
      });
      const toolAction = interaction.payload && typeof interaction.payload === "object"
        ? (interaction.payload as { toolAction?: { actionRequestId?: unknown } }).toolAction
        : null;
      let continuationInteraction = interaction;
      if (
        interaction.kind === "request_confirmation"
        && interaction.status === "accepted"
        && typeof toolAction?.actionRequestId === "string"
        && opts.approveToolActionRequest
      ) {
        const approvalResult = await opts.approveToolActionRequest({
          companyId: issue.companyId,
          issueId: issue.id,
          interactionId: interaction.id,
          actionRequestId: toolAction.actionRequestId,
          actor: {
            agentId: actor.agentId,
            userId: actor.actorType === "user" ? actor.actorId : null,
          },
        });
        const approval = readObject(approvalResult);
        const executionStatus = readToolActionExecutionStatus(approval.status);
        if (executionStatus) {
          const currentResult = readObject(interaction.result);
          continuationInteraction = {
            ...interaction,
            result: {
              ...currentResult,
              toolAction: {
                version: 1,
                status: executionStatus,
                errorMessage: readNonEmptyString(approval.error),
                resultSummary: readNonEmptyString(approval.resultSummary),
                updatedAt: new Date().toISOString(),
              },
            } as typeof interaction.result,
          };
        }
      }
      const continuationWakeIssue = continuationIssue ?? issue;

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: interaction.status === "expired"
          ? "issue.thread_interaction_expired"
          : "issue.thread_interaction_accepted",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          createdTaskCount:
            interaction.kind === "suggest_tasks"
              ? (interaction.result?.createdTasks?.length ?? 0)
              : 0,
          skippedTaskCount:
            interaction.kind === "suggest_tasks"
              ? (interaction.result?.skippedClientKeys?.length ?? 0)
              : 0,
        },
      });

      if (continuationIssue) {
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.updated",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            status: continuationIssue.status,
            assigneeAgentId: continuationIssue.assigneeAgentId ?? null,
            assigneeUserId: continuationIssue.assigneeUserId ?? null,
            source: "request_confirmation_accept",
            interactionId: interaction.id,
            _previous: {
              status: issue.status,
              assigneeAgentId: issue.assigneeAgentId ?? null,
              assigneeUserId: issue.assigneeUserId ?? null,
            },
          },
        });
      }

      for (const createdIssue of createdIssues) {
        void queueIssueAssignmentWakeup({
          heartbeat,
          issue: createdIssue,
          reason: "issue_assigned",
          mutation: "interaction_accept",
          contextSource: "issue.interaction.accept",
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
        });
      }

      const acceptedPlanTarget = interaction.kind === "request_confirmation"
        ? readAcceptedPlanConfirmationTarget(interaction.payload)
        : null;
      const acceptedPlanConfirmation =
        interaction.kind === "request_confirmation" &&
        interaction.status === "accepted" &&
        acceptedPlanTarget?.issueId === issue.id &&
        acceptedPlanTarget.key === "plan";
      queueResolvedInteractionContinuationWakeup({
        heartbeat,
        issue: continuationWakeIssue,
        interaction: continuationInteraction,
        actor,
        source: "issue.interaction.accept",
        forceFreshSession: acceptedPlanConfirmation,
        workspaceRefreshReason: acceptedPlanConfirmation ? "accepted_plan_confirmation" : null,
      });

      res.json(continuationInteraction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/reject",
    validate(rejectIssueThreadInteractionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const interactionId = req.params.interactionId as string;
      const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
      if (!issue) return;
      if (await rejectAgentIssueThreadInteractionResolution(req, res, issue)) return;
      assertBoard(req);

      const actor = getActorInfo(req);
      const interaction = await issueThreadInteractionService(db).rejectInteraction(issue, interactionId, req.body, {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
      });

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: interaction.status === "expired"
          ? "issue.thread_interaction_expired"
          : "issue.thread_interaction_rejected",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          rejectionReason:
            interaction.kind === "suggest_tasks"
              ? (interaction.result?.rejectionReason ?? null)
              : interaction.kind === "request_confirmation" || interaction.kind === "request_checkbox_confirmation"
                ? (interaction.result?.reason ?? null)
              : null,
        },
      });

      queueResolvedInteractionContinuationWakeup({
        heartbeat,
        issue,
        interaction,
        actor,
        source: "issue.interaction.reject",
      });

      res.json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/respond",
    validate(respondIssueThreadInteractionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const interactionId = req.params.interactionId as string;
      const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
      if (!issue) return;
      if (await rejectAgentIssueThreadInteractionResolution(req, res, issue)) return;
      assertBoard(req);

      const actor = getActorInfo(req);
      const interaction = await issueThreadInteractionService(db).answerQuestions(issue, interactionId, req.body, {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
      });

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.thread_interaction_answered",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          answeredQuestionCount:
            interaction.kind === "ask_user_questions"
              ? (interaction.result?.answers?.length ?? 0)
              : 0,
        },
      });

      queueResolvedInteractionContinuationWakeup({
        heartbeat,
        issue,
        interaction,
        actor,
        source: "issue.interaction.respond",
      });

      res.json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/verdicts",
    validate(submitIssueThreadInteractionVerdictsSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const interactionId = req.params.interactionId as string;
      const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
      if (!issue) return;
      if (await rejectAgentIssueThreadInteractionResolution(req, res, issue)) return;
      assertBoard(req);

      const actor = getActorInfo(req);
      const { interaction, newlyResolvedItemIds } = await issueThreadInteractionService(db).submitItemVerdicts(
        issue,
        interactionId,
        req.body,
        {
          agentId: actor.agentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
        },
      );

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: interaction.status === "expired"
          ? "issue.thread_interaction_expired"
          : "issue.thread_interaction_item_verdicts_submitted",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          submittedVerdictCount: Array.isArray(req.body?.verdicts) ? req.body.verdicts.length : 0,
          newlyResolvedItemCount: newlyResolvedItemIds.length,
          newlyResolvedItemIds,
          complete:
            interaction.kind === "request_item_verdicts"
              ? (interaction.result?.complete ?? false)
              : false,
        },
      });

      if (newlyResolvedItemIds.length > 0) {
        queueResolvedInteractionContinuationWakeup({
          heartbeat,
          issue,
          interaction,
          actor,
          source: "issue.interaction.verdicts",
          newlyResolvedItemIds,
          idempotencyKey: buildRequestItemVerdictsWakeIdempotencyKey({
            issueId: issue.id,
            interactionId: interaction.id,
          }),
        });
      }

      res.json(interaction);
    },
  );

  router.post(
    "/issues/:id/interactions/:interactionId/cancel",
    validate(cancelIssueThreadInteractionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const interactionId = req.params.interactionId as string;
      const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
      if (!issue) return;
      if (await rejectAgentIssueThreadInteractionResolution(req, res, issue)) return;
      assertBoard(req);

      const actor = getActorInfo(req);
      const interaction = await issueThreadInteractionService(db).withdrawInteraction(issue, interactionId, req.body, {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
      });

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.thread_interaction_cancelled",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          cancellationReason: readInteractionWithdrawalReason(interaction),
        },
      });

      queueResolvedInteractionContinuationWakeup({
        heartbeat,
        issue,
        interaction,
        actor,
        source: "issue.interaction.cancel",
      });

      res.json(interaction);
    },
  );

  // Agent-reachable withdrawal. Deliberately a separate route from /cancel so
  // the five board-only resolution routes (accept, reject, respond, verdicts,
  // cancel) keep calling rejectAgentIssueThreadInteractionResolution unchanged —
  // widening that shared guard would leak agent access into all five.
  router.post(
    "/issues/:id/interactions/:interactionId/withdraw",
    // Same body as /cancel: an optional free-text reason.
    validate(cancelIssueThreadInteractionSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const interactionId = req.params.interactionId as string;
      const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
      if (!issue) return;

      const actor = getActorInfo(req);
      let requireCreatedByAgentId: string | null = null;
      if (req.actor.type === "agent") {
        // Task-watchdog runs stay confined to their watched subtree; this is the
        // same scoping the board-only routes apply before rejecting agents.
        if (!(await assertTaskWatchdogIssueMutationAllowed(req, res, issue, { allowWatchdogIssue: false }))) return;
        // Interactions are control-plane state, so a low-trust-review agent that
        // cannot create them must not be able to withdraw them either.
        if (await assertLowTrustControlPlaneDenied(req, res, issue.companyId, issue)) return;
        // Creator ownership limits which card can be withdrawn, but does not
        // replace the issue-level trust boundary. Check that boundary without
        // applying checkout ownership: stale-card cleanup must remain possible
        // after another agent has taken over the issue.
        const boundaryDecision = await decideIssueAccess(req, issue, "issue:mutate");
        if (!boundaryDecision.allowed) {
          // BLO-22670: that boundary is keyed to the issue's *current* trust
          // posture (assignee, grants) — which the interaction's creator can
          // lose the moment the issue changes hands, defeating the stale-card
          // cleanup the comment above promises: the card becomes unwithdrawable
          // by anyone (creator fails this boundary, the new assignee fails
          // createdByAgentId below). The service's own createdByAgentId check
          // is race-safe (re-applied in its UPDATE ... WHERE) and sufficient on
          // its own, so give a genuine creator one more path through it instead
          // of leaving the card permanently stuck.
          //
          // Scoped to the two grant-loss reasons deliberately. Only they mean
          // "this agent lost the issue-level grant", which is the reassignment
          // case above. Other denials are narrower than the agent and creator
          // identity cannot stand in for them: a skill_test or task_bridge key
          // gets deny_scope from decideSkillTestAccess/decideTaskBridgeAccess
          // for an issue outside the key's boundary, and createdByAgentId is
          // agent-wide, not key- or run-scoped, so a match there says nothing
          // about whether *this credential* may touch *this* issue. Treating
          // every !allowed alike would let a narrowly scoped key withdraw on
          // an out-of-scope issue purely because its agent authored the card.
          //
          // PEN-5920: deny_human_assigned_issue is accepted alongside it. That
          // reason is a narrowing of deny_missing_grant for the row class this
          // route's whole exemption is about — the issue changed hands, here to
          // a person — so excluding it would re-break exactly the stale-card
          // cleanup BLO-22670 exists to preserve, on the one handover the
          // creator can least undo. It is safe on the credential-scope test
          // above because it is a property of the ROW, not of the key: it is
          // reachable only from decideBase's humanAssignedMutateClaimSuppressed
          // branch (services/authorization.ts), which sits downstream of the
          // key-scoped deciders — an out-of-scope key has already returned
          // deny_scope and never reaches it. Withdrawing your own card is also
          // not a write to the person's row, and requireCreatedByAgentId below
          // still pins it to the creator inside the service's UPDATE ... WHERE.
          const createdInteraction =
            actor.agentId &&
            (boundaryDecision.reason === "deny_missing_grant" ||
              boundaryDecision.reason === "deny_human_assigned_issue")
              ? await issueThreadInteractionService(db).getById(interactionId)
              : null;
          if (!createdInteraction || createdInteraction.createdByAgentId !== actor.agentId) {
            respondIssueBoundaryDenied(res, boundaryDecision);
            return;
          }
        }
        // Without a run id the watchdog scope above resolves to "none" and
        // silently stops confining the caller, so require one exactly as the
        // create route does. It also keeps the activity row run-attributed.
        if (!requireAgentRunId(req, res)) return;
        if (!actor.agentId) {
          res.status(403).json({
            error: "Agent actors must resolve to an agent id to withdraw an issue-thread interaction",
          });
          return;
        }
        // Ownership is re-checked inside the service against createdByAgentId,
        // including in the UPDATE ... WHERE, so this cannot be raced.
        requireCreatedByAgentId = actor.agentId;
      } else {
        assertBoard(req);
      }

      const interaction = await issueThreadInteractionService(db).withdrawInteraction(
        issue,
        interactionId,
        req.body,
        {
          agentId: actor.agentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
        },
        { requireCreatedByAgentId },
      );

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.thread_interaction_withdrawn",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          interactionStatus: interaction.status,
          cancellationReason: readInteractionWithdrawalReason(interaction),
        },
      });

      // Self-withdrawal must not re-enter the active assignee run. A board user
      // (or any future non-assignee actor) still has to resume the waiting agent.
      if (actor.agentId !== issue.assigneeAgentId) {
        queueResolvedInteractionContinuationWakeup({
          heartbeat,
          issue,
          interaction,
          actor,
          source: "issue.interaction.withdraw",
        });
      }

      res.json(interaction);
    },
  );

  /**
   * Record that an accepted card's authorised action will not be observed
   * (PEN-4409). This is the CLEARING PATH for
   * `PaperclipAcceptedInteractionActionUnobserved`.
   *
   * Deliberately NOT `/withdraw`. Withdrawal refuses anything that is not
   * `pending`, so an accepted card could not be withdrawn at all — which left
   * the `unobserved` bucket with no exit and, because the alert thresholds the
   * OLDEST age in that bucket, let one permanently-moot card pin the warning on
   * forever and mask every newer card behind it. Withdrawal also resolves to
   * `cancelled`, which would falsify a decision that genuinely was made. This
   * writes an annotation and changes no decision field.
   *
   * Not restricted to the board. The party that knows a PR was closed in favour
   * of another one is usually the agent that filed the ask, and requiring a
   * human for every superseded card reproduces the un-clearable backlog this
   * fixes. The controls are that `reason` is required, the actor is recorded on
   * the annotation, an activity row is written, and the sweep reports the
   * `acknowledged` bucket as its own series — so writing a card off is visible
   * rather than silent, and a rising acknowledgement rate is itself a signal.
   */
  router.post(
    "/issues/:id/interactions/:interactionId/acknowledge-outcome",
    validate(acknowledgeIssueThreadInteractionOutcomeSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const interactionId = req.params.interactionId as string;
      const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
      if (!issue) return;
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
      // Interactions are control-plane state: an agent that may not create them
      // must not be able to write off the wait on one either.
      if (await assertLowTrustControlPlaneDenied(req, res, issue.companyId, issue)) return;

      const actor = getActorInfo(req);
      const interaction = await issueThreadInteractionService(db).acknowledgeInteractionOutcome(
        issue,
        interactionId,
        req.body,
        {
          agentId: actor.agentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
        },
      );

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.thread_interaction_outcome_acknowledged",
        entityType: "issue",
        entityId: issue.id,
        details: {
          interactionId: interaction.id,
          interactionKind: interaction.kind,
          reason: req.body.reason,
        },
      });

      res.json(interaction);
    },
  );


  router.get("/issues/:id/comments/:commentId", async (req, res) => {
    const id = req.params.id as string;
    const commentId = req.params.commentId as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const comment = await svc.getComment(commentId);
    if (!comment || comment.issueId !== id) {
      res.status(404).json({ error: "Comment not found" });
      return;
    }
    res.json(comment);
  });

  router.delete("/issues/:id/comments/:commentId", async (req, res) => {
    const id = req.params.id as string;
    const commentId = req.params.commentId as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;

    const comment = await svc.getComment(commentId);
    if (!comment || comment.issueId !== id) {
      res.status(404).json({ error: "Comment not found" });
      return;
    }

    const actor = getActorInfo(req);
    const actorOwnsComment =
      actor.actorType === "agent"
        ? comment.authorAgentId === actor.agentId
        : comment.authorUserId === actor.actorId;
    const deleteMode = req.query.mode === "cancel" ? "cancel" : "delete";

    const activeRun = await resolveActiveIssueRun(issue);
    const isQueuedComment = activeRun ? isQueuedIssueCommentForActiveRun({ comment, activeRun }) : false;
    if (deleteMode === "cancel" || isQueuedComment) {
      if (!actorOwnsComment) {
        res.status(403).json({ error: "Only the comment author can cancel queued comments" });
        return;
      }

      if (!activeRun) {
        res.status(409).json({ error: "Queued comment can no longer be canceled" });
        return;
      }

      if (!isQueuedComment) {
        res.status(409).json({ error: "Only queued comments can be canceled" });
        return;
      }

      const removed = await svc.removeComment(commentId);
      if (!removed) {
        res.status(404).json({ error: "Comment not found" });
        return;
      }

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.comment_cancelled",
        entityType: "issue",
        entityId: issue.id,
        details: {
          commentId: removed.id,
          bodySnippet: removed.body.slice(0, 120),
          identifier: issue.identifier,
          issueTitle: issue.title,
          source: "queue_cancel",
          queueTargetRunId: activeRun.id,
        },
      });

      res.json(removed);
      return;
    }

    if (!actorOwnsComment) {
      res.status(403).json({ error: "Only the comment author can delete comments" });
      return;
    }

    if (comment.deletedAt) {
      res.json(comment);
      return;
    }

    let annotationCleanup = { deletedCommentIds: [] as string[], resolvedThreadIds: [] as string[] };
    const deleted = await svc.tombstoneComment(
      commentId,
      {
        actorType: actor.actorType,
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
        runId: actor.runId,
      },
      {
        afterTombstone: async (deletedComment, tx) => {
          await issueReferencesSvc.syncComment(deletedComment.id, tx);
          await externalObjectsSvc.syncCommentSafely(deletedComment.id, tx);
          annotationCleanup = await documentAnnotationsSvc.cleanupForIssueCommentDeletion(issue.id, deletedComment.id, {
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            userId: actor.actorType === "user" ? actor.actorId : null,
            runId: actor.runId,
          }, tx);
          await Promise.all(
            annotationCleanup.deletedCommentIds.flatMap((annotationCommentId) => [
              issueReferencesSvc.deleteCommentSource(annotationCommentId, tx),
              externalObjectsSvc.syncCommentSafely(annotationCommentId, tx),
            ]),
          );
          await decisionTrainingSvc.scrubDeletedComments({
            companyId: issue.companyId,
            issueId: issue.id,
            commentIds: [deletedComment.id, ...annotationCleanup.deletedCommentIds],
            deletedAt: deletedComment.deletedAt ?? new Date(),
          }, tx);
        },
      },
    );
    if (!deleted) {
      res.status(404).json({ error: "Comment not found" });
      return;
    }

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.comment_deleted",
      entityType: "issue",
      entityId: issue.id,
      details: {
        commentId: deleted.id,
        identifier: issue.identifier,
        issueTitle: issue.title,
        source: "author_delete",
        deletedByType: actor.actorType,
        deletedByAgentId: actor.actorType === "agent" ? actor.agentId : null,
        deletedByUserId: actor.actorType === "user" ? actor.actorId : null,
        deletedByRunId: actor.runId,
        deletedAt: deleted.deletedAt,
        deletedAnnotationCommentIds: annotationCleanup.deletedCommentIds,
        resolvedAnnotationThreadIds: annotationCleanup.resolvedThreadIds,
      },
    });

    res.json(deleted);
  });

  router.get("/issues/:id/feedback-votes", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Only board users can view feedback votes" });
      return;
    }

    const votes = await feedback.listIssueVotesForUser(id, req.actor.userId ?? "local-board");
    res.json(votes);
  });

  router.get("/issues/:id/feedback-traces", async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Only board users can view feedback traces" });
      return;
    }

    const targetTypeRaw = typeof req.query.targetType === "string" ? req.query.targetType : undefined;
    const voteRaw = typeof req.query.vote === "string" ? req.query.vote : undefined;
    const statusRaw = typeof req.query.status === "string" ? req.query.status : undefined;
    const targetType = targetTypeRaw ? feedbackTargetTypeSchema.parse(targetTypeRaw) : undefined;
    const vote = voteRaw ? feedbackVoteValueSchema.parse(voteRaw) : undefined;
    const status = statusRaw ? feedbackTraceStatusSchema.parse(statusRaw) : undefined;

    const traces = await feedback.listFeedbackTraces({
      companyId: issue.companyId,
      issueId: issue.id,
      targetType,
      vote,
      status,
      from: parseDateQuery(req.query.from, "from"),
      to: parseDateQuery(req.query.to, "to"),
      sharedOnly: parseBooleanQuery(req.query.sharedOnly),
      includePayload: parseBooleanQuery(req.query.includePayload),
    });
    res.json(traces);
  });

  router.get("/feedback-traces/:traceId", async (req, res) => {
    const traceId = req.params.traceId as string;
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Only board users can view feedback traces" });
      return;
    }
    const includePayload = parseBooleanQuery(req.query.includePayload) || req.query.includePayload === undefined;
    const trace = await feedback.getFeedbackTraceById(traceId, includePayload);
    if (!trace || !actorCanAccessCompany(req, trace.companyId)) {
      res.status(404).json({ error: "Feedback trace not found" });
      return;
    }
    res.json(trace);
  });

  router.get("/feedback-traces/:traceId/bundle", async (req, res) => {
    const traceId = req.params.traceId as string;
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Only board users can view feedback trace bundles" });
      return;
    }
    const bundle = await feedback.getFeedbackTraceBundle(traceId);
    if (!bundle || !actorCanAccessCompany(req, bundle.companyId)) {
      res.status(404).json({ error: "Feedback trace not found" });
      return;
    }
    res.json(bundle);
  });

  router.post("/issues/:id/comments", validate(addIssueCommentSchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    const commentAccessDecision = await assertAgentIssueCommentAllowed(req, res, issue);
    if (!commentAccessDecision) return;
    if (!assertStructuredCommentFieldsAllowed(req, res, {
      presentation: req.body.presentation,
      metadata: req.body.metadata,
    })) {
      await recordDeniedIssueWrite(req, issue, "issue:comment", {
        reason: "deny_structured_comment_fields",
        responseStatus: responseStatusForDeniedWrite(res, 403),
      });
      return;
    }

    const actor = getActorInfo(req);
    let comment: Awaited<ReturnType<typeof svc.addComment>> | null = null;
    let idempotentReplay = false;
    if (req.body.idempotencyKey) {
      const existingComment = await svc.getCommentByIdempotencyKey(id, req.body.idempotencyKey, {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
      });
      if (existingComment) {
        idempotentReplay = true;
        if (existingComment.idempotencyProcessedAt) {
          res.status(200).json({ ...existingComment, deduplicated: true });
          return;
        }
        comment = { ...existingComment, deduplicated: true };
      }
    }
    if (!idempotentReplay) {
      const closedExecutionWorkspace = await getClosedIssueExecutionWorkspace(issue);
      if (closedExecutionWorkspace) {
        respondClosedIssueExecutionWorkspace(res, closedExecutionWorkspace);
        await recordDeniedIssueWrite(req, issue, "issue:comment", {
          reason: "deny_closed_execution_workspace",
          responseStatus: responseStatusForDeniedWrite(res, 409),
        });
        return;
      }
    }

    const reopenRequested = req.body.reopen === true;
    const resumeRequested = req.body.resume === true;
    const interruptRequested = req.body.interrupt === true;
    const isClosed = isClosedIssueStatus(issue.status);
    const isBlocked = issue.status === "blocked";
    // BLO-18614: the mention grant is comment-only — it should not silently
    // confer reopen/resume power on a closed issue the actor doesn't
    // otherwise own. Falls through to assertAgentIssueMutationAllowed below,
    // which does not extend the mention widening, so a genuinely
    // out-of-scope reopen still 403s.
    // Recovery-action owners are handled by `recoveryOwnerGrantedCommentOnly`
    // below because recovery leaves its source issue `blocked`, not
    // `done`/`cancelled`.
    const isCommentOnlyGrant = isIssueMentionGrantDecision(commentAccessDecision);
    const mentionGrantedPeerAgentCommentOnly =
      isClosed &&
      req.actor.type === "agent" &&
      issue.assigneeAgentId !== null &&
      issue.assigneeAgentId !== req.actor.agentId &&
      !reopenRequested &&
      !resumeRequested &&
      isCommentOnlyGrant;
    // Comment-only on every status, not just closed ones: recovery leaves the
    // issue `blocked`, where an un-neutered `reopen` would transition it to
    // `todo` — a status change the handoff grant must not confer (BLO-18906).
    // Refuse explicitly rather than silently dropping the flag, and refuse here
    // rather than deferring to assertAgentIssueMutationAllowed: that helper's
    // isCurrentIssueExecutionRun bypass still matches the previous owner's stale
    // execution lock, which would hand back the very transition recovery removed.
    //
    // Detect the handoff caller from the recovery row as well as from the
    // decision reason. The reason is absent whenever assertAgentIssueComment-
    // Allowed took its own current-execution-run short-circuit and returned a
    // bare `true`, so a reason-only test would let exactly the stale-lock case
    // this guard exists for slip past it.
    const recoveryHandoffGrantedCommentOnly =
      req.actor.type === "agent" &&
      (isRecoveryHandoffGrantDecision(commentAccessDecision) ||
        await isRecoveryHandoffPreviousOwner(req, issue));
    const creatorOrManagerGrantedCommentOnly =
      req.actor.type === "agent" &&
      isCreatorOrManagerCommentGrantDecision(commentAccessDecision);
    if (
      (recoveryHandoffGrantedCommentOnly || creatorOrManagerGrantedCommentOnly) &&
      (reopenRequested || resumeRequested)
    ) {
      const commentOnlyReason = recoveryHandoffGrantedCommentOnly
        ? "allow_recovery_handoff_grant"
        : commentAccessDecision !== true && isCreatorOrManagerCommentGrantDecision(commentAccessDecision)
        ? commentAccessDecision.reason
        : "allow_comment_only_grant";
      res.status(403).json({
        error: recoveryHandoffGrantedCommentOnly
          ? "Recovery handoff grant is comment-only"
          : "Creator/manager comment grant is comment-only",
        details: {
          issueId: issue.id,
          assigneeAgentId: issue.assigneeAgentId,
          actorAgentId: req.actor.agentId,
          reason: commentOnlyReason,
          hint: recoveryHandoffGrantedCommentOnly
            ? "Post the handoff evidence as a plain comment; the recovery owner controls status."
            : "Post the delegated-issue guidance as a plain comment; the assignee or normal mutation owner controls status.",
        },
      });
      await recordDeniedIssueWrite(req, issue, "issue:mutate", {
        reason: "deny_recovery_handoff_comment_only",
        responseStatus: responseStatusForDeniedWrite(res, 403),
      });
      return;
    }
    // The source-scoped recovery-owner grant (BLO-18996) is comment-only on EVERY status,
    // for the same reason the handoff grant above is. The mention-grant neutering
    // and its `assertAgentIssueMutationAllowed` re-check below are both gated on
    // `isClosed`, which is `done | cancelled` — but a source-scoped recovery action normally leaves its
    // source issue `blocked`, and `isExplicitResumeCapableStatus` accepts `blocked`. Neutering
    // only on closed statuses therefore left the grant conferring `blocked` -> `todo` with no
    // `issue:mutate` check anywhere on the path, in the one status recovery actually produces:
    // `assertExplicitResumeIntentAllowed` is a state/intent check, not an authorization check.
    // Refuse on every status instead, and refuse here rather than widening the `isClosed`
    // re-check, so this does not inherit `assertAgentIssueMutationAllowed`'s
    // `isCurrentIssueExecutionRun` bypass. The owner's legitimate restore path is unchanged:
    // the PATCH allow-list in `isScopedRecoveryOwnerRestorePatch`, separately scoped and audited.
    const recoveryOwnerGrantedCommentOnly =
      req.actor.type === "agent" && isSourceScopedRecoveryOwnerDecision(commentAccessDecision);
    if (recoveryOwnerGrantedCommentOnly && (reopenRequested || resumeRequested)) {
      res.status(403).json({
        error: "Recovery owner grant is comment-only",
        details: {
          issueId: issue.id,
          assigneeAgentId: issue.assigneeAgentId,
          actorAgentId: req.actor.agentId,
          reason: "allow_source_scoped_recovery_owner",
          hint: "Post the discharge evidence as a plain comment; restore status via PATCH, which is separately authorized.",
        },
      });
      // Same recoverability contract as the handoff refusal above: the request
      // carried a comment the actor is otherwise authorized to post, and
      // refusing the reopen/resume intent drops that body on the floor. Record
      // it so the attempt survives the 403.
      await recordDeniedIssueWrite(req, issue, "issue:mutate", {
        reason: "deny_recovery_owner_comment_only",
        responseStatus: responseStatusForDeniedWrite(res, 403),
      });
      return;
    }
    const commentOnlyGrantedPeerAgent =
      mentionGrantedPeerAgentCommentOnly ||
      recoveryHandoffGrantedCommentOnly ||
      creatorOrManagerGrantedCommentOnly ||
      recoveryOwnerGrantedCommentOnly;
    const effectiveReopenRequested = commentOnlyGrantedPeerAgent ? false : reopenRequested;
    const effectiveResumeRequested = commentOnlyGrantedPeerAgent ? false : resumeRequested;
    // Reachable only for the mention-grant path. Recovery-owner requests carrying
    // `reopen`/`resume` already returned 403 at the comment-only refusal above, so
    // this re-check never routes a recovery owner through `assertAgentIssueMutationAllowed`.
    if (
      isClosed &&
      req.actor.type === "agent" &&
      issue.assigneeAgentId !== null &&
      issue.assigneeAgentId !== req.actor.agentId &&
      isCommentOnlyGrant &&
      (reopenRequested || resumeRequested)
    ) {
      if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    }
    if (effectiveResumeRequested === true && !(await assertExplicitResumeIntentAllowed(req, res, issue))) return;
    if (effectiveResumeRequested !== true && effectiveReopenRequested === true && req.actor.type === "agent") {
      if (!(await assertExplicitResumeIntentAllowed(req, res, issue))) return;
    }
    const explicitMoveToTodoRequested = effectiveReopenRequested || effectiveResumeRequested === true;
    const scheduledRetryForHumanComment =
      !idempotentReplay && shouldHumanCommentResumeInProgressScheduledRetry({
        hasComment: true,
        issueStatus: issue.status,
        assigneeAgentId: issue.assigneeAgentId,
        actorType: actor.actorType,
      })
        ? await svc.getCurrentScheduledRetry(issue.id)
        : null;
    const shouldResumeInProgressScheduledRetry =
      !!scheduledRetryForHumanComment &&
      scheduledRetryForHumanComment.agentId === issue.assigneeAgentId;
    const assigneeSelfCommentOnTerminal = isAssigneeSelfCommentOnTerminalIssue({
      hasCommentBody: true,
      resumeRequested: resumeRequested === true,
      issueStatus: issue.status,
      assigneeAgentId: issue.assigneeAgentId,
      actorType: actor.actorType,
      actorId: actor.actorId,
    });
    const effectiveMoveToTodoRequested =
      !idempotentReplay &&
      !assigneeSelfCommentOnTerminal &&
      (explicitMoveToTodoRequested ||
        shouldImplicitlyMoveCommentedIssueToTodo({
          issueStatus: issue.status,
          assigneeAgentId: issue.assigneeAgentId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          actorRunId: actor.runId,
          checkoutRunId: issue.checkoutRunId,
          executionRunId: issue.executionRunId,
        }) ||
        shouldResumeInProgressScheduledRetry);
    const hasUnresolvedFirstClassBlockers =
      !idempotentReplay && isBlocked && effectiveMoveToTodoRequested
        ? (await svc.getDependencyReadiness(issue.id)).unresolvedBlockerCount > 0
        : false;
    if (resumeRequested === true && isBlocked && hasUnresolvedFirstClassBlockers) {
      res.status(409).json({ error: "Issue follow-up blocked by unresolved blockers" });
      await recordDeniedIssueWrite(req, issue, "issue:mutate", {
        reason: "deny_resume_policy",
        responseStatus: responseStatusForDeniedWrite(res, 409),
      });
      return;
    }
    if (req.body.idempotencyKey && !idempotentReplay) {
      if (effectiveMoveToTodoRequested) {
        res.status(400).json({ error: "Idempotent comments cannot change issue state" });
        return;
      }
    }
    let reopened = false;
    let reopenFromStatus: string | null = null;
    let interruptedRunId: string | null = null;
    let currentIssue = issue;
    let issueBeforeCommentDecision = issue;
    let commentDecisionStageWakeup: ReturnType<typeof buildExecutionStageWakeup> | null = null;
    // PEN-5682: set when the unkeyed insert below committed its effect intents
    // in the same transaction, so the tail of this handler must NOT also run
    // them inline. Declared out here because the decision is made inside the
    // non-auto-approval arm and read after it.
    let unkeyedCommentRoutedToOutbox = false;
    const commentReferenceSummaryBefore = await issueReferencesSvc.listIssueReferenceSummary(issue.id);
    let commentReferenceDiff: ReturnType<typeof issueReferencesSvc.diffIssueReferenceSummary> | null = null;
    const persistUserReplyBeforeBlockedReopen =
      actor.actorType === "user" &&
      effectiveMoveToTodoRequested &&
      isBlocked &&
      !hasUnresolvedFirstClassBlockers;

    if (persistUserReplyBeforeBlockedReopen) {
      comment = await svc.addComment(id, req.body.body, {
        agentId: actor.agentId ?? undefined,
        userId: actor.actorId,
        runId: actor.runId,
      }, {
        authorType: req.body.authorType ?? "user",
        presentation: req.body.presentation ?? null,
        metadata: req.body.metadata ?? null,
        sourceTrust: await sourceTrustForActorWrite(currentIssue, actor),
      });
      await issueReferencesSvc.syncComment(comment.id);
      const commentReferenceSummaryAfter = await issueReferencesSvc.listIssueReferenceSummary(currentIssue.id);
      commentReferenceDiff = issueReferencesSvc.diffIssueReferenceSummary(
        commentReferenceSummaryBefore,
        commentReferenceSummaryAfter,
      );
    }

    let scheduledRetrySupersededByComment = false;
    let cancelledScheduledRetryRunId: string | null = null;
    let scheduledRetryCancellationFailed = false;
    if (
      effectiveMoveToTodoRequested &&
      (isClosed || (isBlocked && !hasUnresolvedFirstClassBlockers) || shouldResumeInProgressScheduledRetry)
    ) {
      scheduledRetrySupersededByComment = shouldResumeInProgressScheduledRetry && issue.status === "in_progress";
      // Persist the status change BEFORE cancelling the scheduled retry. If the
      // order were reversed, a failure of `svc.update` (or a 404 race) after a
      // successful `cancelScheduledRetrySupersededByComment` would leave the
      // issue stuck `in_progress` with no scheduled retry path — nothing would
      // resume it.
      const reopenedIssue = await svc.update(id, { status: "todo" });
      if (!reopenedIssue) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }
      // Scheduled-retry cancellation is a best-effort optimization (it avoids
      // a redundant retry firing against the now-`todo` issue). If it fails,
      // log and swallow: the retry will eventually fire, observe the issue
      // is no longer in its scheduled-retry state, and exit cleanly. Failing
      // the whole comment-post for this reason would penalize the primary
      // intent (adding a comment + reopening) for a downstream housekeeping
      // miss.
      if (scheduledRetrySupersededByComment) {
        try {
          cancelledScheduledRetryRunId = await cancelScheduledRetrySupersededByComment({
            scheduledRetryRunId: scheduledRetryForHumanComment?.runId,
            issue,
            actor,
          });
        } catch (err) {
          scheduledRetryCancellationFailed = true;
          logger.warn(
            {
              err,
              issueId: id,
              scheduledRetryRunId: scheduledRetryForHumanComment?.runId,
              actorType: actor.actorType,
            },
            "cancelScheduledRetrySupersededByComment failed after issue.todo update; retry will fire harmlessly against the now-todo issue and be a no-op",
          );
        }
      }
      reopened = isClosed || (isBlocked && !hasUnresolvedFirstClassBlockers);
      reopenFromStatus = reopened ? issue.status : null;
      currentIssue = reopenedIssue;

      await logActivity(db, {
        companyId: currentIssue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.updated",
        entityType: "issue",
        entityId: currentIssue.id,
        details: {
          status: "todo",
          ...(reopened ? { reopened: true, reopenedFrom: reopenFromStatus } : {}),
          ...(scheduledRetrySupersededByComment
            ? {
                scheduledRetrySupersededByComment: true,
                scheduledRetryRunId: scheduledRetryForHumanComment?.runId ?? null,
                ...(cancelledScheduledRetryRunId ? { cancelledScheduledRetryRunId } : {}),
                ...(scheduledRetryCancellationFailed ? { scheduledRetryCancellationFailed: true } : {}),
              }
            : {}),
          source: "comment",
          ...(resumeRequested === true ? { resumeIntent: true, followUpRequested: true } : {}),
          identifier: currentIssue.identifier,
        },
      });
    }

    if (interruptRequested) {
      if (req.actor.type !== "board") {
        res.status(403).json({ error: "Only board users can interrupt active runs from issue comments" });
        return;
      }

      const runToInterrupt = await resolveActiveIssueRun(currentIssue);
      if (runToInterrupt) {
        const cancelled = await heartbeat.cancelRun(
          runToInterrupt.id,
          "Interrupted by board comment",
          operatorInterruptCancelOptions({ issueId: currentIssue.id, actor }),
        );
        if (cancelled) {
          interruptedRunId = cancelled.id;
          await logActivity(db, {
            companyId: cancelled.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "heartbeat.cancelled",
            entityType: "heartbeat_run",
            entityId: cancelled.id,
            issueId: currentIssue.id,
            details: {
              agentId: cancelled.agentId,
              source: "issue_comment_interrupt",
              issueId: currentIssue.id,
              cancellationKind: "operator_interrupted",
              operatorInterrupted: true,
            },
          });
        }
      }
    }

    if (!comment) {
      const currentExecutionState = parseIssueExecutionState(currentIssue.executionState);
      const currentExecutionPolicy = normalizeIssueExecutionPolicy(currentIssue.executionPolicy ?? null);
      const shouldAutoApproveReviewComment =
        currentIssue.status === "in_review" &&
        currentExecutionState?.status === "pending" &&
        // Comment-only grants must never be read as review decisions. Without
        // this, an approval-shaped comment from a previous owner, creator,
        // manager-chain actor, or source-scoped recovery owner who happens to
        // still be named as the pending stage participant would transition the
        // issue to `done` and insert an execution decision — a state mutation the
        // grant does not confer, reached without ever passing an `issue:mutate`
        // check. Deliberately NOT extended to `mentionGrantedPeerAgentCommentOnly`:
        // a mentioned non-assignee reviewer approving its own stage is the
        // established path this branch exists to serve.
        !recoveryHandoffGrantedCommentOnly &&
        !creatorOrManagerGrantedCommentOnly &&
        !recoveryOwnerGrantedCommentOnly &&
        actorMatchesExecutionParticipant(actor, currentExecutionState.currentParticipant ?? null) &&
        isApprovalReviewComment(req.body.body);

      if (req.body.idempotencyKey && shouldAutoApproveReviewComment) {
        res.status(400).json({ error: "Idempotent comments cannot approve review stages" });
        return;
      }

      // BLO-22666 AC2: an approval-shaped comment is a state transition — it
      // moves the issue to `done` and inserts an execution decision. When the
      // stage is live-locked, only the run holding it may make that transition,
      // so the same agent's second run is refused here.
      //
      // Scoped to the auto-approval branch rather than to commenting: run B
      // posting an ordinary comment (a handoff note, a finding) is legitimate and
      // is how a losing run leaves its work behind. And because
      // isForeignRunOfLockedPendingReview requires `assigneeAgentId === actor`,
      // the mention-granted peer reviewer, the manager-chain actor, the recovery
      // owner and a drifted `currentParticipant` all still approve by comment
      // exactly as before — the path this branch exists to serve.
      if (shouldAutoApproveReviewComment && isForeignRunOfLockedPendingReview(req, currentIssue)) {
        // isForeignRunOfLockedPendingReview only returns true for an agent actor
        // carrying an agentId, so this narrowing always holds; it is written as a
        // guard rather than an assertion so a future change to that predicate
        // fails closed here instead of throwing on a non-null assertion.
        if (req.actor.type === "agent" && req.actor.agentId) {
          await svc.assertPendingReviewRunOwnership(
            currentIssue.id,
            req.actor.agentId,
            req.actor.runId ?? null,
          );
        }
      }

      // Persist the comment and the auto-approval state transition atomically when both apply.
      // Without a single transaction, a later status-update error would leave an orphan comment.
      if (shouldAutoApproveReviewComment) {
        const transition = applyIssueExecutionPolicyTransition({
          issue: currentIssue,
          policy: currentExecutionPolicy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: {
            agentId: actor.agentId ?? null,
            userId: actor.actorType === "user" ? actor.actorId : null,
          },
          commentBody: req.body.body,
        });
        const decisionId = transition.decision ? randomUUID() : null;
        if (decisionId) {
          const nextExecutionState = transition.patch.executionState;
          if (!nextExecutionState || typeof nextExecutionState !== "object") {
            throw new Error("Execution policy decision patch is missing executionState");
          }
          transition.patch.executionState = {
            ...nextExecutionState,
            lastDecisionId: decisionId,
          };
        }

        issueBeforeCommentDecision = currentIssue;
        const updatePatch = {
          ...transition.patch,
          status: typeof transition.patch.status === "string" ? transition.patch.status : "done",
          actorAgentId: actor.agentId ?? null,
          actorUserId: actor.actorType === "user" ? actor.actorId : null,
        };

        const sourceTrust = await sourceTrustForActorWrite(currentIssue, actor);
        const commentOptions = {
          authorType: req.body.authorType ?? (actor.actorType === "agent" ? "agent" : "user"),
          presentation: req.body.presentation ?? null,
          metadata: req.body.metadata ?? null,
          sourceTrust,
        };
        let txResult: {
          comment: Awaited<ReturnType<typeof svc.addComment>>;
          issue: NonNullable<Awaited<ReturnType<typeof svc.update>>>;
        };
        try {
          txResult = await db.transaction(async (tx) => {
            const insertedComment = await svc.addComment(
              id,
              req.body.body,
              {
                agentId: actor.agentId ?? undefined,
                userId: actor.actorType === "user" ? actor.actorId : undefined,
                runId: actor.runId,
              },
              commentOptions,
              tx,
            );
            const updated = await svc.update(id, {
              ...updatePatch,
              expectedCurrentStatus: currentIssue.status,
              expectedCurrentExecutionState:
                currentIssue.executionState && typeof currentIssue.executionState === "object"
                  ? currentIssue.executionState
                  : null,
              expectedCurrentExecutionPolicy:
                currentIssue.executionPolicy && typeof currentIssue.executionPolicy === "object"
                  ? currentIssue.executionPolicy
                  : null,
            }, tx);
            if (!updated) throw new AutoApprovalIssueMissingError();

            if (transition.decision && decisionId) {
              await tx.insert(issueExecutionDecisions).values({
                id: decisionId,
                companyId: updated.companyId,
                issueId: updated.id,
                stageId: transition.decision.stageId,
                stageType: transition.decision.stageType,
                actorAgentId: actor.agentId ?? null,
                actorUserId: actor.actorType === "user" ? actor.actorId : null,
                outcome: transition.decision.outcome,
                body: transition.decision.body,
                createdByRunId: actor.runId ?? null,
              });
            }

            return { comment: insertedComment, issue: updated };
          });
        } catch (err) {
          if (err instanceof AutoApprovalIssueMissingError) {
            res.status(404).json({ error: "Issue not found" });
            return;
          }
          throw err;
        }
        comment = txResult.comment;
        currentIssue = txResult.issue;
        // Mirror the normal status-change audit trail for the auto-approval path.
        if (issueBeforeCommentDecision.status !== currentIssue.status) {
          await logActivity(db, {
            companyId: currentIssue.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            action: "issue.updated",
            entityType: "issue",
            entityId: currentIssue.id,
            details: {
              status: currentIssue.status,
              identifier: currentIssue.identifier,
              source: "auto_approval_comment",
              _previous: { status: issueBeforeCommentDecision.status },
            },
          });
        }
        commentDecisionStageWakeup = buildExecutionStageWakeup({
          issueId: currentIssue.id,
          issueStatus: currentIssue.status,
          previousState: currentExecutionState,
          nextState: parseIssueExecutionState(currentIssue.executionState),
          interruptedRunId,
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
        });
      } else {
        const commentActor = {
          agentId: actor.agentId ?? undefined,
          userId: actor.actorType === "user" ? actor.actorId : undefined,
          runId: actor.runId,
        };
        const commentOptions = {
          authorType: req.body.authorType ?? (actor.actorType === "agent" ? "agent" : "user"),
          presentation: req.body.presentation ?? null,
          metadata: req.body.metadata ?? null,
          idempotencyKey: req.body.idempotencyKey ?? null,
          sourceTrust: await sourceTrustForActorWrite(currentIssue, actor),
        };
        // PEN-5682: route an UNKEYED comment onto the same transactional
        // outbox the keyed branch uses, so the comment and the intents for its
        // side effects commit together on every call rather than only when the
        // caller happened to pass an `idempotencyKey`. Without this the INSERT
        // autocommits and `syncComment` / `logActivity` / the wakes run bare and
        // inline, so a failure between them loses work the caller was told
        // landed — and a failure DURING them 503s a write that had already
        // committed (the half PEN-5669/#3421 fixed, for the keyed branch only).
        //
        // ELIGIBILITY: "the comment is the only durable write in this request".
        // The outbox intent set is built by `buildKeyedCommentEffectIntents`,
        // which models a plain comment and nothing else. Every term below
        // excludes a request class whose inline tail does strictly more than
        // that builder can express, so an ineligible request keeps the inline
        // path verbatim. This is deliberately a NARROWING: a term that is
        // merely redundant costs one request class staying on the old path; a
        // missing term silently drops a side effect.
        //
        //  - `!reopened` / `!scheduledRetrySupersededByComment`: both mean
        //    `svc.update(id, {status:"todo"})` already ran, and each adds its
        //    own keys to the activity details — `reopened`/`reopenedFrom`, or
        //    `scheduledRetrySupersededByComment` plus its run ids. ⚠ The
        //    assignee wake swaps to `issue_reopened_via_comment` on the
        //    `reopened` arm ONLY: that branch is keyed on `reopened` alone, so
        //    a `scheduledRetrySupersededByComment` request still raises a
        //    plain `issue_commented` wake. Both terms stay excluded anyway —
        //    the activity keys alone are past what the builder can express.
        //  - `!interruptRequested`: `interruptedRunId` rides the activity row
        //    and every wake payload; the builder carries neither.
        //  - `!isClosedIssueStatus(currentIssue.status)`: BEHAVIOUR-PRESERVING
        //    BY CONSTRUCTION, and load-bearing. ⛔ Do NOT drop this term on the
        //    grounds that PEN-5846 has since given the builder's mention loop
        //    the same closed guard the inline loops carry. That ruling is about
        //    the MENTION WAKE; this term excludes a whole request class, and
        //    equivalence between the inline tail and the intent set on a closed
        //    row has never been measured for the other effect kinds
        //    (`references_sync`, `comment_activity`, `interaction_expiry`,
        //    `recovery_revalidation`). Routing closed-row comments through the
        //    outbox is a separate decision nobody has taken. PEN-5682 done-when
        //    3 pins this term with its own test, and that test is NOT retired by
        //    PEN-5846 landing.
        //  - `currentIssue.status === issue.status`: no status moved under us,
        //    so the `becameDone` dependent wakes, the `becameTerminal` parent
        //    wake and the sandbox-lease teardown are all unreachable.
        //  - `!effectiveMoveToTodoRequested` / `!resumeRequested`: MEASURED
        //    ADDITIONS to the five conjuncts settled on PEN-5669, not a
        //    re-derivation of them. `reopened` is
        //    `isClosed || (isBlocked && !hasUnresolvedFirstClassBlockers)`, so a
        //    `resume: true` comment on an issue that is ALREADY `todo` reopens
        //    nothing, changes no status, and passes all five — while the inline
        //    path still writes `resumeIntent`/`followUpRequested` into both the
        //    activity details and the assignee wake payload, which the builder
        //    cannot express. `effectiveMoveToTodoRequested` then adds the
        //    IMPLICIT move-to-todo cases on top of that. It is NECESSARY but
        //    NOT SUFFICIENT for the `svc.update` block below: that block's
        //    guard is `effectiveMoveToTodoRequested && (isClosed || (isBlocked
        //    && !hasUnresolvedFirstClassBlockers) ||
        //    shouldResumeInProgressScheduledRetry)`, so a request can set the
        //    term while the block never runs. That leaves `reopened` FALSE —
        //    it is assigned at exactly ONE site, INSIDE that block — and every
        //    neighbouring conjunct here TRUE. A USER `reopen: true` on an
        //    `in_progress`, not-blocked row with no in-progress scheduled
        //    retry is that case, and #3770 (PEN-6645) pins this term on it in
        //    `issue-comment-unkeyed-outbox-routes.test.ts`. Excluding it
        //    anyway is the NARROWING declared above: whenever the block DOES
        //    run it sets `reopened` or `scheduledRetrySupersededByComment` —
        //    the first two conjuncts here — and nothing rests on the term
        //    matching the block. Those two are EXHAUSTIVE over the ways the
        //    guard can be true, because
        //    `shouldHumanCommentResumeInProgressScheduledRetry` returns false
        //    unless the status is `in_progress`, so the guard's third
        //    disjunct already implies the `in_progress` conjunct of
        //    `scheduledRetrySupersededByComment`.
        //
        // Not in the predicate because the arm itself excludes them: the
        // auto-approval transition (this is its `else`), and the blocked-reopen
        // user reply, which inserts the comment before `if (!comment)` and so
        // never reaches here.
        const unkeyedCommentIsOutboxEligible =
          !reopened &&
          !scheduledRetrySupersededByComment &&
          !interruptRequested &&
          !effectiveMoveToTodoRequested &&
          !resumeRequested &&
          !isClosedIssueStatus(currentIssue.status) &&
          currentIssue.status === issue.status;
        if (req.body.idempotencyKey) {
          // Resolved before the transaction opens: see
          // `resolveCommentMentionContext` for why the lock held by the INSERT's
          // trigger must not span these reads.
          const mentionContext = await resolveCommentMentionContext({
            issue: currentIssue,
            body: req.body.body,
            actor: persistedCommentActor(actor),
          });
          comment = await db.transaction(async (tx) => {
            const accepted = await svc.addComment(id, req.body.body, commentActor, commentOptions, tx);
            const effects = await buildKeyedCommentEffectIntents({
              issue: currentIssue,
              comment: accepted,
              actor,
              referenceSummaryBefore: commentReferenceSummaryBefore,
              // `mentionContext` was resolved from `req.body.body`, but the
              // intents are built against `accepted`, and those are not always
              // the same text. The builder has always asked about the PERSISTED
              // body, so reuse the hoisted answer only when it describes it:
              //
              //  - Two concurrent same-key requests can both miss the
              //    out-of-transaction pre-check and both enter this branch. The
              //    loser's `svc.addComment` hits `onConflictDoNothing` and
              //    returns the WINNER's row with `deduplicated: true`. Building
              //    from the loser's body would enqueue `wake:<agent>:<issue>`
              //    keys for agents the stored comment never mentions — and
              //    those keys do not conflict with the winner's, so the
              //    `(comment_id, effect_key)` dedup cannot catch them. The
              //    result is a wake for a mention nobody can read.
              //  - With `censorUsernameInLogs` on, the stored body is
              //    `redactCurrentUserText(body)`, so a mention token matching
              //    the OS username survives in the request body and not in the
              //    persisted one.
              //
              // Falling back costs the in-transaction lookup this hoist exists
              // to remove, but only on those paths: correctness there is worth
              // more than the lock time, and the common case is unaffected.
              mentions: accepted.body === req.body.body ? mentionContext : undefined,
            });
            await enqueueCommentEffects(tx as unknown as Db, {
              companyId: currentIssue.companyId,
              issueId: currentIssue.id,
              commentId: accepted.id,
              effects,
            });
            return accepted;
          });
        } else if (unkeyedCommentIsOutboxEligible) {
          // Same shape as the keyed branch above, and for the same reasons —
          // including the mention hoist: `resolveCommentMentionContext` runs
          // BEFORE the transaction opens because the `issue_comments` INSERT
          // takes `FOR NO KEY UPDATE` on the parent `issues` row and holds it to
          // commit, so any read made inside would be made under that lock.
          //
          // The `accepted.body === req.body.body` test is kept verbatim rather
          // than assumed away. An unkeyed insert cannot dedupe, so the
          // concurrent-same-key case cannot arise here — but `censorUsernameInLogs`
          // still makes the stored body `redactCurrentUserText(body)`, and the
          // builder has always asked about the PERSISTED body.
          //
          // A mention lookup failure must NOT cost the caller their comment.
          // `resolveCommentMentionContext` lets `findMentionedAgents` throw
          // (only the membership lookup inside it is caught), and the inline
          // tail has always degraded here rather than refusing the write: it
          // still answers 201 and still reports the names it could not bind, on
          // the stated grounds that "a false 'this may not have reached anyone'
          // costs a re-send, a false silence costs a day". Routing the write
          // through a hoist that runs BEFORE the insert turns that degradation
          // into a 500 and loses the comment outright, so the failure falls
          // back to the inline path — which resolves mentions itself, inside
          // its own catch — instead of propagating. Deliberately NOT a retry
          // and not an empty-context substitution: an empty context would let
          // the write land while silently dropping the mention wakes it owed,
          // which is the false silence this is avoiding.
          let mentionContext: CommentMentionContext | null = null;
          try {
            mentionContext = await resolveCommentMentionContext({
              issue: currentIssue,
              body: req.body.body,
              actor: persistedCommentActor(actor),
            });
          } catch (err) {
            logger.warn(
              { err, issueId: currentIssue.id },
              "unkeyed comment mention resolution failed; falling back to the inline comment path",
            );
          }
          if (mentionContext) {
            const resolvedMentions = mentionContext;
            comment = await db.transaction(async (tx) => {
              const inserted = await svc.addComment(id, req.body.body, commentActor, commentOptions, tx);
              const effects = await buildKeyedCommentEffectIntents({
                issue: currentIssue,
                comment: inserted,
                actor,
                referenceSummaryBefore: commentReferenceSummaryBefore,
                mentions: inserted.body === req.body.body ? resolvedMentions : undefined,
              });
              await enqueueCommentEffects(tx as unknown as Db, {
                companyId: currentIssue.companyId,
                issueId: currentIssue.id,
                commentId: inserted.id,
                effects,
              });
              return inserted;
            });
            unkeyedCommentRoutedToOutbox = true;
          } else {
            comment = await svc.addComment(id, req.body.body, commentActor, commentOptions);
          }
        } else {
          comment = await svc.addComment(id, req.body.body, commentActor, commentOptions);
        }
      }
    }

    if (!comment) {
      throw new Error("Issue comment was not persisted");
    }

    // PEN-5180: a body containing a plain `@Ceo` matches no mention extractor,
    // binds to nobody and raises no wake — yet the write returned a bare 200
    // with nothing the author could read saying so, and the absence of a reply
    // is indistinguishable from a busy recipient. Measured on PEN-2918: the
    // plain form drew zero CEO actions in 24h, the `agent://` form was answered
    // in ~5 minutes. Report the tokens that bound to nothing on the create
    // response — the same channel `unrecognizedPayloadKeys` uses for its class
    // of silent drop. Deliberately NOT fixed by teaching the extractor to match
    // plain names: an unambiguous href is a defensible contract, and name
    // matching buys false wakes.
    //
    // `comment` is re-read into a const so the closures below keep the
    // not-null narrowing, and the resolution is memoized.
    //
    // PEN-6645: the split that matters is ELIGIBLE-vs-INELIGIBLE, not
    // keyed-vs-unkeyed, and it stopped being the latter when PEN-5682 routed the
    // eligible unkeyed write onto the outbox. Two lookups are the DESIGN on
    // every path that resolves mentions before its insert transaction, and one
    // lookup is what a path with no such transaction needs — so meeting the
    // second lookup on an unkeyed write is not a regression.
    //
    //  - INELIGIBLE unkeyed (no transaction): this memo is shared by the inline
    //    mention-wake loop further down and by `commentResponseBody()`. ONE
    //    lookup, which is the case the paragraph above was written for.
    //  - KEYED, and ELIGIBLE UNKEYED (both open a transaction): mentions are
    //    resolved by `resolveCommentMentionContext` BEFORE the transaction, and
    //    again here. TWO queries on a first write. (A keyed replay whose effects
    //    already exist makes one.)
    //
    // ⚠ On the ELIGIBLE unkeyed path there is no wake below to share with: the
    // handler returns early at `if (unkeyedCommentRoutedToOutbox)`, which sits
    // ABOVE the inline mention-wake loop, because the wake was enqueued into the
    // outbox inside the transaction. This memo has exactly one consumer there,
    // `commentResponseBody()`. Do not re-derive the sharing claim from the
    // keyed/unkeyed shape; read which branch set `unkeyedCommentRoutedToOutbox`.
    //
    // The two sites are
    // deliberately NOT merged: the pre-insert resolution asks about
    // `req.body.body`, while this one asks about `persistedComment.body`. Those
    // usually coincide on a first write, but not always — `censorUsernameInLogs`
    // stores `redactCurrentUserText(body)`, and a same-key replay (or a loser of
    // the concurrent-insert race) carries the ORIGINAL request's body, which a
    // replay sending different text must still be told about. Sharing one memo
    // would silently answer the response question with the request's body; the
    // insert transaction guards the same divergence by reusing its hoisted
    // context only when `accepted.body` matches what it resolved from.
    const persistedComment = comment;
    let resolvedMentionAgentIds: string[] | null = null;
    const resolveMentionedAgentIds = async (): Promise<string[]> => {
      if (resolvedMentionAgentIds) return resolvedMentionAgentIds;
      try {
        resolvedMentionAgentIds = await svc.findMentionedAgents(
          currentIssue.companyId,
          persistedComment.body,
        );
      } catch (err) {
        logger.warn({ err, issueId: id }, "failed to resolve @-mentions");
        resolvedMentionAgentIds = [];
      }
      return resolvedMentionAgentIds;
    };
    // PEN-5812: the author-membership half of `commentAuthorCanGrantIssueMention`,
    // memoized and shared with the wake loop below so the receipt and the gate
    // answer from the SAME fact. Two independent reads could disagree under a
    // concurrent membership change, and a receipt that disagrees with the gate
    // is worse than no receipt — it is the affirmative-but-wrong signal this
    // row exists to remove. Short-circuits exactly as the wake loop used to:
    // only a user author with at least one mention is looked up.
    let resolvedAuthorUserIsActiveMember: boolean | null = null;
    const resolveAuthorUserIsActiveMember = async (hasMentions: boolean): Promise<boolean> => {
      if (resolvedAuthorUserIsActiveMember !== null) return resolvedAuthorUserIsActiveMember;
      if (!hasMentions || actor.actorType !== "user") return false;
      try {
        resolvedAuthorUserIsActiveMember = Boolean(
          await getActiveCompanyMembership(db, currentIssue.companyId, "user", actor.actorId),
        );
      } catch (err) {
        logger.warn({ err, issueId: id }, "failed to resolve comment author membership for @-mentions");
        // Fail toward reporting, not toward silence: an unresolved membership
        // is treated as "cannot grant", which puts the mention in
        // `mentionsWithoutGrant` and costs one re-send. The wake loop reaches
        // the same verdict from the same value, so the two cannot diverge.
        resolvedAuthorUserIsActiveMember = false;
      }
      return resolvedAuthorUserIsActiveMember;
    };
    // Always present on the response, never conditional: an absent key cannot
    // be told apart from a server that predates this report, which is the
    // ambiguity the `unrecognizedPayloadKeys` note calls out. An empty array
    // means "every `@` token in this body reached somebody".
    //
    // PEN-5364: `unboundMentions` is deduped on the token text, so a body that
    // writes `[@Cfo](agent://…)` once AND bare `@Cfo` in prose reports
    // `["Cfo"]` — identical to a body that only wrote the bare form. The first
    // raised the wake, the second dropped it, and the author could not tell
    // which. `boundMentions` reports the names that DID bind, so the pair is
    // readable: a name in both means the link bound and the prose tokens are
    // noise; a name in `unboundMentions` alone means the wake was dropped.
    // Additive on purpose — `unboundMentions` keeps its semantics, and
    // `boundMentions` is likewise unconditional so an absent key cannot be
    // confused with an older server.
    //
    // PEN-5812: `mentionsWithoutGrant` is the third list, and it reports the
    // mechanism the first two structurally cannot. `boundMentions` is computed
    // from `findMentionedAgents` alone — it never consults
    // `commentAuthorCanGrantIssueMention` — so there is NO pair of inputs, one
    // grantable mention and one not, that makes it differ. A mention written on
    // a row the author is not assigned resolves, is reported as bound, raises no
    // wake and confers no grant, and until this field nothing anywhere said so.
    // The grantor was not merely told nothing: since PEN-5364 they were shown an
    // affirmative success signal naming the inert mention. (PEN-2394 established
    // the grantee half; the grantee at least eventually hits a 403 and learns.)
    //
    // Strictly a reporting change. The guard below is untouched: assignee
    // carries write, a mention does not authorize, and mention grants must not
    // chain agent-to-agent. Widening that is not what this is.
    //
    // A name can appear in BOTH `boundMentions` and `mentionsWithoutGrant`, and
    // that pair is the defect made legible rather than a contradiction.
    //
    // It models this predicate and NOTHING ELSE, so the copy on both description
    // surfaces is deliberately narrower than "nothing happened". The wake loop
    // below carries an earlier term this does not — `isClosedIssueStatus(...) &&
    // !reopened` — so on a closed, non-reopened row every mention wake is skipped
    // before entitlement is consulted and a grantable mention comes back ABSENT
    // from this list. A name here is inert; an EMPTY list is not proof of a wake.
    // The field's name stays right either way: `agentHasMentionGrantOnIssue`
    // (authorization.ts) re-derives the grant AT DECISION TIME from the persisted
    // `issueComments` rows, and the wake loop writes nothing that query reads — so
    // the grant does attach on a closed row, and would still attach whatever term
    // the wake loop grows next. PEN-5846 tracks the three sites disagreeing on the
    // closed term; this is a reporting surface and does not try to settle it.
    //
    // PEN-6035: `mentionsGrantedWithoutWake` is the fourth list, and it is the
    // DISJOINT MIRROR of the third — the paragraph above describes the gap it
    // closes and stops one step short of closing it. `mentionsWithoutGrant`
    // reports (bound) ∧ (no grant); this reports (bound) ∧ (grant) ∧ (no wake).
    // A bound mention is in exactly one of the two sets, or in neither because
    // it woke somebody, so `mentionsWithoutGrant: []` can no longer be read as
    // delivery.
    //
    // It is a fourth field rather than a wider `mentionsWithoutGrant` because
    // that field is NAMED after the grant: reporting a case where the grant did
    // attach would make its name lie, and a new meaning for a shipped name is
    // the defect PEN-5886 exists to stop. It is not a wake dimension on
    // `boundMentions` either — that changes a shipped contract for every reader
    // of a field whose documented meaning is "resolved", and resolution is not
    // what moved.
    //
    // Why this is worth one unconditional key on every comment response: the
    // closed-row grant is the HIGH-VOLUME, LEAST-DELIBERATE mention there is.
    // Measured over two seats' rows (PEN-6035), 127 grant-creating mentions
    // produced 19 standing grants and NOT ONE was written as an access
    // decision — all of them were a thanks, a routing ping, a closing handoff.
    // Nobody is going to go looking for this; it has to arrive on the receipt.
    //
    // PEN-6035 (review follow-up): `wakeDecidedHere` is whether the wake this
    // receipt describes was decided BY THIS REQUEST. The three older lists are
    // safe either way — binding and entitlement are re-derived per request, and
    // `agentHasMentionGrantOnIssue` re-derives the grant at decision time too,
    // so a live answer IS the current answer and that is all they claim. The
    // wake is not like that. It is a historical EVENT, raised once; on a keyed
    // replay that finds intents already in the ledger it was raised by an
    // earlier request, against a snapshot this one cannot see. The row's status
    // may have moved either way since, so classifying at response time there is
    // wrong in BOTH directions: a mention that woke somebody on a then-open row
    // reads `granted_without_wake` once the row closes, and a mention that woke
    // nobody on a then-closed row drops out of both lists once the row reopens
    // — which under the note on `addIssueCommentSchema` reads as positive
    // evidence that a wake was raised. A receipt that is affirmatively wrong is
    // worse than the silence this field replaced, so a replay answers `null`:
    // NOT EVALUATED, the verdict belongs to the receipt of the request that
    // created the comment. `null` rather than an omitted key because an absent
    // key already means "this server predates the field", and those are
    // different facts.
    //
    // Deliberately NOT reconstructed from the effect ledger. The rows are there
    // (`issue_comment_effects`, `effectKind: "wake"`), but
    // `pruneSettledCommentEffects` deletes them 24h after the comment settles
    // (`SETTLED_COMMENT_EFFECT_RETENTION_MS`), so a ledger read answers
    // correctly for a day and then answers `granted_without_wake` for every
    // replay — a verdict whose correctness expires on a timer, with nothing at
    // the call site to say which side of it you are on. It would also be a
    // SECOND derivation of "was a wake raised", from rows rather than from
    // `classifyIssueMentionWake`, which is the drift class this field exists to
    // avoid.
    const commentResponseBody = async (options?: { wakeDecidedHere?: boolean }) => {
      const wakeDecidedHere = options?.wakeDecidedHere ?? true;
      let unboundMentions: string[] = [];
      let boundMentions: string[] = [];
      let mentionsWithoutGrant: string[] = [];
      let mentionsGrantedWithoutWake: string[] | null = wakeDecidedHere ? [] : null;
      try {
        const boundAgentIds = await resolveMentionedAgentIds();
        const authorUserIsActiveMember = await resolveAuthorUserIsActiveMember(boundAgentIds.length > 0);
        // PEN-6035: the whole wake decision, not half of it. This used to apply
        // `commentAuthorCanGrantIssueMention` alone, which is the wake's SECOND
        // term; the first is the closed-status one, and a mention suppressed by
        // it landed in no list at all. Classifying once and partitioning the
        // result is what makes the receipt and the wake one statement — see
        // `classifyIssueMentionWake`.
        //
        // Evaluated against `currentIssue` at response time, so a reopen or an
        // in-request reassignment reports the row the wake was actually judged
        // against — true exactly when this request is the one that judged it,
        // which is what `wakeDecidedHere` asserts. Where it is false the WAKE
        // half of the verdict is discarded below and the GRANT half still
        // stands, because entitlement really is re-derived per request.
        const withoutGrantAgentIds: string[] = [];
        const grantedWithoutWakeAgentIds: string[] = [];
        for (const mentionedAgentId of boundAgentIds) {
          switch (classifyIssueMentionWake({
            mentionedAgentId,
            issueStatus: currentIssue.status,
            reopened,
            issueAssigneeAgentId: currentIssue.assigneeAgentId,
            authorAgentId: actor.actorType === "agent" ? actor.actorId : null,
            authorUserIsActiveMember,
          })) {
            case "without_grant":
              withoutGrantAgentIds.push(mentionedAgentId);
              break;
            case "granted_without_wake":
              grantedWithoutWakeAgentIds.push(mentionedAgentId);
              break;
            default:
              break;
          }
        }
        const mentionReport = extractMentionBindingReport(persistedComment.body, {
          boundAgentIds,
          withoutGrantAgentIds,
          grantedWithoutWakeAgentIds,
        });
        unboundMentions = mentionReport.unbound;
        boundMentions = mentionReport.bound;
        mentionsWithoutGrant = mentionReport.withoutGrant;
        mentionsGrantedWithoutWake = wakeDecidedHere ? mentionReport.grantedWithoutWake : null;
      } catch (err) {
        // Fail toward "nothing bound": a false re-send costs one round trip, a
        // false all-clear costs the wake. `mentionsWithoutGrant` defaults empty
        // for the same reason its siblings do — an empty list here is weaker
        // than a populated one, and the body is still readable from
        // `unboundMentions`. `mentionsGrantedWithoutWake` defaults empty on the
        // same reasoning, with one difference worth naming: an empty value
        // there is the ALREADY-AMBIGUOUS reading this field was added to
        // disambiguate, so the failure degrades the receipt to its pre-PEN-6035
        // state rather than to a new wrong claim. On a replay the default is
        // `null` instead, and that is the stronger of the two: it says the
        // question was not answered rather than answering it emptily.
        logger.warn({ err, issueId: id }, "failed to scan comment for unbound @-mentions");
      }
      return {
        ...persistedComment,
        unboundMentions,
        boundMentions,
        mentionsWithoutGrant,
        mentionsGrantedWithoutWake,
      };
    };

    if ("deduplicated" in comment && comment.deduplicated) {
      idempotentReplay = true;
      if (comment.idempotencyProcessedAt) {
        // Settled replay: every effect this comment owed has already run, so
        // this request raises nothing and decided no wake.
        res.status(200).json(await commentResponseBody({ wakeDecidedHere: false }));
        return;
      }
    }

    if (req.body.idempotencyKey) {
      // PEN-6035: a first write builds its intents from `currentIssue` inside
      // the insert transaction above, and an unstamped replay whose intents
      // never landed builds them from `currentIssue` right here — both decided
      // the wake in this request, so the receipt may classify live. A replay
      // that finds intents already in the ledger did NOT: it re-drains someone
      // else's decision, and the row may have opened or closed since.
      let wakeDecidedHere = true;
      if (idempotentReplay) {
        if (await hasCommentEffects(db, comment.id)) {
          wakeDecidedHere = false;
        } else {
          const effects = await buildKeyedCommentEffectIntents({
            issue: currentIssue,
            comment,
            actor,
            referenceSummaryBefore: commentReferenceSummaryBefore,
          });
          await enqueueCommentEffects(db, {
            companyId: currentIssue.companyId,
            issueId: currentIssue.id,
            commentId: comment.id,
            effects,
          });
        }
      }
      await drainCommentEffectsAfterCommit({ commentId: comment.id, issueId: currentIssue.id });
      res.status(idempotentReplay ? 200 : 201).json(await commentResponseBody({ wakeDecidedHere }));
      return;
    }

    // PEN-5682: the unkeyed insert committed its intents with the comment, so
    // the inline tail below is now that comment's DUPLICATE and must not run.
    // Drained inline for latency, and the drain cannot fail the response — the
    // work is already durable and `startIssueCommentEffectReconciler` owns the
    // retry. See `drainCommentEffectsAfterCommit`.
    if (unkeyedCommentRoutedToOutbox) {
      await drainCommentEffectsAfterCommit({ commentId: comment.id, issueId: currentIssue.id });
      res.status(idempotentReplay ? 200 : 201).json(await commentResponseBody());
      return;
    }

    if (commentReferenceDiff === null) {
      await issueReferencesSvc.syncComment(comment.id);
      const commentReferenceSummaryAfter = await issueReferencesSvc.listIssueReferenceSummary(currentIssue.id);
      commentReferenceDiff = issueReferencesSvc.diffIssueReferenceSummary(
        commentReferenceSummaryBefore,
        commentReferenceSummaryAfter,
      );
    }

    if (actor.runId) {
      await heartbeat.reportRunActivity(actor.runId).catch((err) =>
        logger.warn({ err, runId: actor.runId }, "failed to clear detached run warning after issue comment"));
    }

    const commentAddedActivityAlreadyLogged = idempotentReplay
      ? await hasIssueCommentAddedActivity({ issueId: currentIssue.id, commentId: comment.id })
      : false;
    if (!commentAddedActivityAlreadyLogged) {
      await logActivity(db, {
        companyId: currentIssue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "issue.comment_added",
        entityType: "issue",
        entityId: currentIssue.id,
        details: {
          commentId: comment.id,
          bodySnippet: comment.body.slice(0, 120),
          identifier: currentIssue.identifier,
          issueTitle: currentIssue.title,
          ...(resumeRequested === true ? { resumeIntent: true, followUpRequested: true } : {}),
          ...(reopened ? { reopened: true, reopenedFrom: reopenFromStatus, source: "comment" } : {}),
          ...(scheduledRetrySupersededByComment
            ? {
                scheduledRetrySupersededByComment: true,
                scheduledRetryRunId: scheduledRetryForHumanComment?.runId ?? null,
                ...(cancelledScheduledRetryRunId ? { cancelledScheduledRetryRunId } : {}),
              }
            : {}),
          ...(interruptedRunId ? { interruptedRunId } : {}),
          ...summarizeIssueReferenceActivityDetails({
            addedReferencedIssues: (commentReferenceDiff?.addedReferencedIssues ?? []).map(summarizeIssueRelationForActivity),
            removedReferencedIssues: (commentReferenceDiff?.removedReferencedIssues ?? []).map(summarizeIssueRelationForActivity),
            currentReferencedIssues: (commentReferenceDiff?.currentReferencedIssues ?? []).map(summarizeIssueRelationForActivity),
          }),
        },
        // Full body + author ride on the emitted issue.comment.created plugin
        // event only (not the persisted activity_log row, which keeps the
        // bodySnippet) so the Linear comment bridge can mirror Paperclip
        // comments. The bridge handler reads payload.body / payload.authorName.
        pluginEventPayloadExtra: {
          issueId: currentIssue.id,
          body: comment.body,
          authorName: await resolveCommentAuthorName(actor),
        },
      });
    }

    const expiredInteractions = await issueThreadInteractionService(db).expireRequestConfirmationsSupersededByComment(
      currentIssue,
      comment,
      {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
      },
    );
    await logExpiredRequestConfirmations({
      issue: currentIssue,
      interactions: expiredInteractions,
      actor,
      source: "issue.comment",
    });

    await revalidateActiveSourceRecoveryAfterCommittedWrite({
      issue: currentIssue,
      trigger: "comment",
      actor,
      statusChanged: reopened || scheduledRetrySupersededByComment,
      resumeRequested: resumeRequested === true,
      reopened,
      blockedToTodoRecovery: reopened && reopenFromStatus === "blocked" && currentIssue.status === "todo",
    });

    // Merge all wakeups from this comment into one enqueue per agent to avoid duplicate runs.
    await (async () => {
      type WakeupRequest = NonNullable<Parameters<typeof heartbeat.wakeup>[1]>;
      const wakeups = new Map<string, { agentId: string; wakeup: WakeupRequest }>();
      const addWakeup = (agentId: string, wakeup: WakeupRequest) => {
        const wakeIssueId =
          wakeup.payload && typeof wakeup.payload === "object" && typeof wakeup.payload.issueId === "string"
            ? wakeup.payload.issueId
            : currentIssue.id;
        const key = `${agentId}:${wakeIssueId}`;
        if (wakeups.has(key)) return;
        wakeups.set(key, { agentId, wakeup });
      };
      const addDependencyResolvedWakeup = async (input: {
        agentId: string;
        dependentIssueId: string;
        resolvedBlockerIssueId: string;
        blockerIssueIds: string[];
      }) => {
        const idempotencyKey = buildIssueBlockersResolvedWakeIdempotencyKey({
          dependentIssueId: input.dependentIssueId,
          resolvedBlockerIssueId: input.resolvedBlockerIssueId,
        });
        try {
          const existingWake = await findExistingIssueBlockersResolvedWake(db, {
            companyId: currentIssue.companyId,
            idempotencyKey,
          });
          if (existingWake) return;
        } catch (err) {
          logger.warn(
            { err, issueId: input.dependentIssueId, idempotencyKey },
            "failed to check existing dependency wake before issue comment wake",
          );
        }
        addWakeup(input.agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
          payload: {
            issueId: input.dependentIssueId,
            resolvedBlockerIssueId: input.resolvedBlockerIssueId,
            blockerIssueIds: input.blockerIssueIds,
            mutation: "comment",
          },
          idempotencyKey,
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
          contextSnapshot: {
            issueId: input.dependentIssueId,
            taskId: input.dependentIssueId,
            wakeReason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
            source: "issue.blockers_resolved",
            resolvedBlockerIssueId: input.resolvedBlockerIssueId,
            blockerIssueIds: input.blockerIssueIds,
          },
        });
      };

      if (commentDecisionStageWakeup) {
        addWakeup(commentDecisionStageWakeup.agentId, commentDecisionStageWakeup.wakeup);
      }

      const assigneeId = currentIssue.assigneeAgentId;
      const actorIsAgent = actor.actorType === "agent";
      const selfComment = actorIsAgent && actor.actorId === assigneeId;
      // Re-derive closed-ness from the post-mutation issue so the auto-approval
      // transition (in_review -> done) suppresses a stale `issue_commented` wake
      // to the returnAssignee for an already-completed issue.
      const skipWake = selfComment || isClosedIssueStatus(currentIssue.status);
      if (assigneeId && (reopened || !skipWake)) {
        if (reopened) {
          addWakeup(assigneeId, {
            source: "automation",
            triggerDetail: "system",
            reason: "issue_reopened_via_comment",
            payload: {
              issueId: currentIssue.id,
              commentId: comment.id,
              reopenedFrom: reopenFromStatus,
              mutation: "comment",
              ...(resumeRequested === true ? { resumeIntent: true, followUpRequested: true } : {}),
              ...(interruptedRunId ? { interruptedRunId } : {}),
            },
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            idempotencyKey: `issue_comment:${comment.id}:reopen:${assigneeId}`,
            contextSnapshot: {
              issueId: currentIssue.id,
              taskId: currentIssue.id,
              commentId: comment.id,
              wakeCommentId: comment.id,
              source: "issue.comment.reopen",
              wakeReason: "issue_reopened_via_comment",
              reopenedFrom: reopenFromStatus,
              ...(resumeRequested === true ? { resumeIntent: true, followUpRequested: true } : {}),
              ...(interruptedRunId ? { interruptedRunId } : {}),
            },
          });
        } else {
          addWakeup(assigneeId, {
            source: "automation",
            triggerDetail: "system",
            reason: "issue_commented",
            payload: {
              issueId: currentIssue.id,
              commentId: comment.id,
              mutation: "comment",
              ...(resumeRequested === true ? { resumeIntent: true, followUpRequested: true } : {}),
              ...(interruptedRunId ? { interruptedRunId } : {}),
            },
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            idempotencyKey: `issue_comment:${comment.id}:assignee:${assigneeId}`,
            contextSnapshot: {
              issueId: currentIssue.id,
              taskId: currentIssue.id,
              commentId: comment.id,
              wakeCommentId: comment.id,
              source: "issue.comment",
              wakeReason: "issue_commented",
              ...(resumeRequested === true ? { resumeIntent: true, followUpRequested: true } : {}),
              ...(interruptedRunId ? { interruptedRunId } : {}),
            },
          });
        }
      }

      const mentionedIds = await resolveMentionedAgentIds();

      // PEN-5812: shared with `commentResponseBody()` above, so the wake this
      // loop raises and the `mentionsWithoutGrant` the author reads back are
      // derived from one membership read rather than two.
      const authorUserIsActiveMember = await resolveAuthorUserIsActiveMember(mentionedIds.length > 0);

      for (const mentionedId of mentionedIds) {
        // PEN-6035: one classification, shared with `commentResponseBody()`
        // above — the receipt and the wake are now two readings of the same
        // verdict rather than two expressions of one rule.
        if (classifyIssueMentionWake({
          mentionedAgentId: mentionedId,
          issueStatus: currentIssue.status,
          reopened,
          issueAssigneeAgentId: currentIssue.assigneeAgentId,
          authorAgentId: actorIsAgent ? actor.actorId : null,
          authorUserIsActiveMember,
        }) !== "wake") continue;
        addWakeup(mentionedId, {
          source: "automation",
          triggerDetail: "system",
          reason: "issue_comment_mentioned",
          payload: { issueId: id, commentId: comment.id },
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
          idempotencyKey: `issue_comment:${comment.id}:mention:${mentionedId}`,
          contextSnapshot: {
            issueId: id,
            taskId: id,
            commentId: comment.id,
            wakeCommentId: comment.id,
            wakeReason: "issue_comment_mentioned",
            source: "comment.mention",
          },
        });
      }

      const becameDone = issueBeforeCommentDecision.status !== "done" && currentIssue.status === "done";
      if (becameDone) {
        const dependents = await svc.listWakeableBlockedDependents(currentIssue.id);
        for (const dependent of dependents) {
          await addDependencyResolvedWakeup({
            agentId: dependent.assigneeAgentId,
            dependentIssueId: dependent.id,
            resolvedBlockerIssueId: currentIssue.id,
            blockerIssueIds: dependent.blockerIssueIds,
          });
        }
        // BLO-21523 phase 2: see the matching comment on the PATCH /issues/:id
        // becameDone block — flip status for every blocked dependent this
        // transition may have freed, not just the ones with a wake target.
        // This whole block is `await`-ed before the comment response is sent
        // (unlike the PATCH route's fire-and-forget wake dispatch), so a
        // recompute failure must not fail the comment-post request itself.
        try {
          const blockedDependentIds = await listBlockedDependentIssueIds(
            db,
            currentIssue.companyId,
            currentIssue.id,
          );
          if (blockedDependentIds.length > 0) {
            await recomputeBlockedIssuesStatusIfReady(db, currentIssue.companyId, blockedDependentIds, {
              triggerPath: "eager_status_recompute",
            });
          }
        } catch (err) {
          logger.warn(
            { err, issueId: currentIssue.id },
            "failed to recompute blocked dependents' status after blocker resolved",
          );
        }
      }

      const becameTerminal =
        !["done", "cancelled"].includes(issueBeforeCommentDecision.status) &&
        ["done", "cancelled"].includes(currentIssue.status);
      if (becameTerminal) {
        await destroyReusableSandboxLeasesForTerminalIssue(currentIssue);
      }
      if (becameTerminal && currentIssue.parentId) {
        const parent = await svc.getWakeableParentAfterChildCompletion(currentIssue.parentId);
        if (parent) {
          addWakeup(parent.assigneeAgentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "issue_children_completed",
            payload: {
              issueId: parent.id,
              completedChildIssueId: currentIssue.id,
              childIssueIds: parent.childIssueIds,
              childIssueSummaries: parent.childIssueSummaries,
              childIssueSummaryTruncated: parent.childIssueSummaryTruncated,
            },
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            idempotencyKey: `issue_comment:${comment.id}:children_completed:${parent.id}`,
            contextSnapshot: {
              issueId: parent.id,
              taskId: parent.id,
              wakeReason: "issue_children_completed",
              source: "issue.children_completed",
              completedChildIssueId: currentIssue.id,
              childIssueIds: parent.childIssueIds,
              childIssueSummaries: parent.childIssueSummaries,
              childIssueSummaryTruncated: parent.childIssueSummaryTruncated,
            },
          });
        }
      }

      await dispatchIssueWakeups(currentIssue.id, wakeups, "failed to wake agent on issue comment");
    })();

    await queueTaskWatchdogEvaluation(currentIssue, actor.runId);
    res.status(idempotentReplay ? 200 : 201).json(await commentResponseBody());
  });

  router.post("/issues/:id/feedback-votes", validate(upsertIssueFeedbackVoteSchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(id), "Issue not found");
    if (!issue) return;
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Only board users can vote on AI feedback" });
      return;
    }

    const actor = getActorInfo(req);
    const result = await feedback.saveIssueVote({
      issueId: id,
      targetType: req.body.targetType,
      targetId: req.body.targetId,
      vote: req.body.vote,
      reason: req.body.reason,
      authorUserId: req.actor.userId ?? "local-board",
      allowSharing: req.body.allowSharing === true,
    });

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.feedback_vote_saved",
      entityType: "issue",
      entityId: issue.id,
      details: {
        identifier: issue.identifier,
        targetType: result.vote.targetType,
        targetId: result.vote.targetId,
        vote: result.vote.vote,
        hasReason: Boolean(result.vote.reason),
        sharingEnabled: result.sharingEnabled,
      },
    });

    if (result.consentEnabledNow) {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "company.feedback_data_sharing_updated",
        entityType: "company",
        entityId: issue.companyId,
        details: {
          feedbackDataSharingEnabled: true,
          source: "issue_feedback_vote",
        },
      });
    }

    if (result.persistedSharingPreference) {
      const settings = await instanceSettings.get();
      const companyIds = await instanceSettings.listCompanyIds();
      await Promise.all(
        companyIds.map((companyId) =>
          logActivity(db, {
            companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            agentApiKeyId: actor.agentApiKeyId,
            action: "instance.settings.general_updated",
            entityType: "instance_settings",
            entityId: settings.id,
            details: {
              general: settings.general,
              changedKeys: ["feedbackDataSharingPreference"],
              source: "issue_feedback_vote",
            },
          }),
        ),
      );
    }

    if (result.sharingEnabled && result.traceId && feedbackExportService) {
      try {
        await feedbackExportService.flushPendingFeedbackTraces({
          companyId: issue.companyId,
          traceId: result.traceId,
          limit: 1,
        });
      } catch (err) {
        logger.warn({ err, issueId: issue.id, traceId: result.traceId }, "failed to flush shared feedback trace immediately");
      }
    }

    res.status(201).json(result.vote);
  });

  router.get("/issues/:id/attachments", async (req, res) => {
    const issueId = req.params.id as string;
    const issue = await getAccessibleResource(req, res, svc.getById(issueId), "Issue not found");
    if (!issue) return;
    if (!(await assertIssueReadAllowed(req, res, issue))) return;
    const attachments = await svc.listAttachments(issueId);
    res.json(attachments.map(withContentPath));
  });

  router.post("/companies/:companyId/issues/:issueId/attachments", async (req, res) => {
    const companyId = req.params.companyId as string;
    const issueId = req.params.issueId as string;
    assertCompanyAccess(req, companyId);
    const issue = await svc.getById(issueId);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    if (issue.companyId !== companyId) {
      res.status(422).json({ error: "Issue does not belong to company" });
      return;
    }
    if (!(await assertAgentIssueMutationAllowed(req, res, issue))) return;
    if (!(await assertDeliverableMutationAllowedByRunContext(req, res, issue))) return;

    const company = await companiesSvc.getById(companyId);
    const attachmentMaxBytes = normalizeIssueAttachmentMaxBytes(company?.attachmentMaxBytes);

    try {
      await runSingleFileUpload(req, res, attachmentMaxBytes);
    } catch (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
          res.status(422).json({ error: `Attachment exceeds ${attachmentMaxBytes} bytes` });
          return;
        }
        res.status(400).json({ error: err.message });
        return;
      }
      throw err;
    }

    const file = (req as Request & { file?: { mimetype: string; buffer: Buffer; originalname: string } }).file;
    if (!file) {
      res.status(400).json({ error: "Missing file field 'file'" });
      return;
    }
    const contentType = normalizeContentType(file.mimetype);
    if (file.buffer.length <= 0) {
      res.status(422).json({ error: "Attachment is empty" });
      return;
    }

    const parsedMeta = createIssueAttachmentMetadataSchema.safeParse(req.body ?? {});
    if (!parsedMeta.success) {
      res.status(400).json({ error: "Invalid attachment metadata", details: parsedMeta.error.issues });
      return;
    }

    const actor = getActorInfo(req);
    const stored = await storage.putFile({
      companyId,
      namespace: `issues/${issueId}`,
      originalFilename: file.originalname || null,
      contentType,
      body: file.buffer,
    });

    const attachment = await svc.createAttachment({
      issueId,
      issueCommentId: parsedMeta.data.issueCommentId ?? null,
      provider: stored.provider,
      objectKey: stored.objectKey,
      contentType: stored.contentType,
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      originalFilename: stored.originalFilename,
      createdByAgentId: actor.agentId,
      createdByUserId: actor.actorType === "user" ? actor.actorId : null,
    });

    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.attachment_added",
      entityType: "issue",
      entityId: issueId,
      details: {
        attachmentId: attachment.id,
        originalFilename: attachment.originalFilename,
        contentType: attachment.contentType,
        byteSize: attachment.byteSize,
      },
    });

    res.status(201).json(withContentPath(attachment));
  });

  router.get("/attachments/:attachmentId/content", async (req, res, next) => {
    const attachmentId = req.params.attachmentId as string;
    const attachment = await getAccessibleResource(req, res, svc.getAttachmentById(attachmentId), "Attachment not found");
    if (!attachment) return;
    const issue = await svc.getById(attachment.issueId);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    if (!(await assertIssueReadAllowed(req, res, issue))) return;

    const contentLength = attachment.byteSize;
    const range = parseAttachmentRangeHeader(
      typeof req.headers.range === "string" ? req.headers.range : undefined,
      contentLength,
    );
    res.setHeader("Accept-Ranges", "bytes");
    if (range.kind === "invalid") {
      res.setHeader("Content-Range", `bytes */${contentLength}`);
      res.status(416).end();
      return;
    }

    const object = await storage.getObject(
      attachment.companyId,
      attachment.objectKey,
      range.kind === "range" ? { range: { start: range.start, end: range.end } } : undefined,
    );
    const responseContentType = resolveAttachmentResponseContentType({
      storedContentType: attachment.contentType,
      objectContentType: object.contentType,
      originalFilename: attachment.originalFilename,
    });
    res.setHeader("Content-Type", responseContentType);
    res.setHeader("Cache-Control", "private, max-age=60");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (responseContentType === SVG_CONTENT_TYPE) {
      res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
    }
    const filename = attachment.originalFilename ?? "attachment";
    const disposition = parseBooleanQuery(req.query.download)
      ? "attachment"
      : isInlineAttachmentContentType(responseContentType) ? "inline" : "attachment";
    res.setHeader("Content-Disposition", `${disposition}; filename=\"${filename.replaceAll("\"", "")}\"`);

    object.stream.on("error", (err) => {
      next(err);
    });
    if (range.kind === "range") {
      const rangeLength = range.end - range.start + 1;
      res.status(206);
      res.setHeader("Content-Length", String(rangeLength));
      res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${contentLength}`);
      object.stream.pipe(res);
      return;
    }

    res.setHeader("Content-Length", String(contentLength || object.contentLength || 0));
    object.stream.pipe(res);
  });

  router.delete("/attachments/:attachmentId", async (req, res) => {
    const attachmentId = req.params.attachmentId as string;
    const attachment = await getAccessibleResource(req, res, svc.getAttachmentById(attachmentId), "Attachment not found");
    if (!attachment) return;
    const issue = await svc.getById(attachment.issueId);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    // BLO-29150: this route deletes the storage object before the row, so it is
    // the same irreversible class as DELETE /issues/:id. The
    // `assertDeliverableMutationAllowedByRunContext` call below is NOT an
    // ownership gate — it only filters cheap status-only / planning-only
    // recovery runs by their context snapshot, and returns true for an ordinary
    // run — so it does not close this hole on its own.
    if (
      !(await assertAgentIssueMutationAllowed(req, res, issue, {
        requireAssignmentForRunLockAuthority: true,
      }))
    ) {
      return;
    }
    if (!(await assertDeliverableMutationAllowedByRunContext(req, res, issue))) return;

    try {
      await storage.deleteObject(attachment.companyId, attachment.objectKey);
    } catch (err) {
      logger.warn({ err, attachmentId }, "storage delete failed while removing attachment");
    }

    const removed = await svc.removeAttachment(attachmentId);
    if (!removed) {
      res.status(404).json({ error: "Attachment not found" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: removed.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "issue.attachment_removed",
      entityType: "issue",
      entityId: removed.issueId,
      details: {
        attachmentId: removed.id,
      },
    });

    res.json({ ok: true });
  });

  return router;
}
