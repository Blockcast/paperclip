import { Readable } from "node:stream";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { extractAgentMentionIds } from "@paperclipai/shared";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { ACTIVE_RECOVERY_ACTION_STATUSES } from "../services/issue-recovery-actions.js";

const issueId = "11111111-1111-4111-8111-111111111111";
const companyId = "22222222-2222-4222-8222-222222222222";
const ownerAgentId = "33333333-3333-4333-8333-333333333333";
const peerAgentId = "44444444-4444-4444-8444-444444444444";
const staleAgentId = "66666666-1111-4666-8666-666666666666";
const ownerRunId = "55555555-5555-4555-8555-555555555555";
const recoveryActionId = "77777777-7777-4777-8777-777777777777";
// A second issue the guarded agent is also assignee of — the run's own recovery
// scope, distinct from the row being patched (BLO-34683 review, Critical).
const peerIssueId = "88888888-8888-4888-8888-888888888888";
// The freshly minted RECOVERY issue a stranded-recovery wake stamps as its
// `contextSnapshot.issueId`, distinct from the `sourceIssueId` the action is
// actually keyed on. It never holds an action, which is the whole point: it is
// the id an `issueId`-only probe would ask about and get nothing back for.
const recoveryIssueId = "99999999-9999-4999-8999-999999999999";

const mockIssueService = vi.hoisted(() => ({
  addComment: vi.fn(),
  assertCheckoutOwner: vi.fn(),
  assertPendingReviewRunOwnership: vi.fn(),
  checkout: vi.fn(),
  create: vi.fn(),
  createChild: vi.fn(),
  decomposeAcceptedPlan: vi.fn(),
  listPlanAcceptancesDeferredBy: vi.fn(async () => [] as unknown[]),
  getAttachmentById: vi.fn(),
  getByIdentifier: vi.fn(),
  getById: vi.fn(),
  getDependencyReadiness: vi.fn(),
  getComment: vi.fn(),
  getRelationSummaries: vi.fn(),
  getWakeableParentAfterChildCompletion: vi.fn(),
  list: vi.fn(),
  listAttachments: vi.fn(),
  listComments: vi.fn(),
  listWakeableBlockedDependents: vi.fn(),
  release: vi.fn(),
  remove: vi.fn(),
  removeAttachment: vi.fn(),
  update: vi.fn(),
  findMentionedAgents: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  decide: vi.fn(),
  hasPermission: vi.fn(),
}));

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  list: vi.fn(),
  resolveByReference: vi.fn(),
}));

const mockCompanyService = vi.hoisted(() => ({
  getById: vi.fn(),
}));

const mockDocumentService = vi.hoisted(() => ({
  upsertIssueDocument: vi.fn(),
}));

const mockDocumentAnnotationService = vi.hoisted(() => ({
  createThread: vi.fn(),
  addComment: vi.fn(),
  updateThread: vi.fn(),
  remapOpenThreadsForDocument: vi.fn(async () => []),
}));

const mockWorkProductService = vi.hoisted(() => ({
  createForIssue: vi.fn(),
  getById: vi.fn(),
  remove: vi.fn(),
  update: vi.fn(),
}));

const mockStorageService = vi.hoisted(() => ({
  provider: "local_disk",
  putFile: vi.fn(),
  getObject: vi.fn(),
  headObject: vi.fn(),
  deleteObject: vi.fn(),
}));
const mockIssueThreadInteractionService = vi.hoisted(() => ({
  expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
  expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
  expireRequestConfirmationsSupersededByHistoricalComments: vi.fn(async () => []),
  listForIssue: vi.fn(async () => []),
}));
const mockIssueApprovalService = vi.hoisted(() => ({
  link: vi.fn(),
  unlink: vi.fn(),
  listApprovalsForIssue: vi.fn(async () => []),
  // PEN-5511: the link route reads the card's requester to decide the
  // `requested_by_self` relation. `null` is the no-subject case, i.e. exactly
  // the pre-PEN-5511 verdict, so existing cases are unaffected.
  getApprovalLinkSubject: vi.fn(async () => null),
}));
const mockIssueRecoveryActionService = vi.hoisted(() => ({
  getActiveForIssue: vi.fn(async () => null),
  listActiveForIssues: vi.fn(async () => new Map()),
  resolveActiveForIssue: vi.fn(async () => null),
}));
const mockTaskWatchdogService = vi.hoisted(() => ({
  getActiveForIssue: vi.fn(async () => null),
  revalidateMutationScope: vi.fn(async () => ({
    allowed: true,
    classification: { state: "stopped", stopFingerprint: "task_watchdog_stop:test" },
  })),
  reconcileForIssueAndAncestors: vi.fn(async () => ({
    checked: 0,
    triggered: 0,
    skipped: 0,
    watchdogIssueIds: [],
  })),
  upsertForIssue: vi.fn(),
  disableForIssue: vi.fn(async () => null),
}));
const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(async () => undefined),
  reportRunActivity: vi.fn(async () => undefined),
  getRun: vi.fn(async () => null),
  getActiveRunForAgent: vi.fn(async () => null),
  cancelRun: vi.fn(async () => null),
}));
const mockExternalObjectService = vi.hoisted(() => ({
  getIssueSummaries: vi.fn(async () => new Map()),
  getIssueSummary: vi.fn(async () => ({
    authRequiredCount: 0,
    byLiveness: {},
    byStatusCategory: {},
    highestSeverity: "muted",
    objects: [],
    staleCount: 0,
    total: 0,
    unreachableCount: 0,
  })),
  getProjectSummary: vi.fn(async () => ({
    authRequiredCount: 0,
    byLiveness: {},
    byStatusCategory: {},
    highestSeverity: "muted",
    objects: [],
    staleCount: 0,
    total: 0,
    unreachableCount: 0,
  })),
  listForIssue: vi.fn(async () => []),
  refreshIssueObjects: vi.fn(async () => []),
  syncCommentSafely: vi.fn(async () => undefined),
  syncDocumentSafely: vi.fn(async () => undefined),
  syncIssueSafely: vi.fn(async () => undefined),
}));
const mockLogActivity = vi.hoisted(() => vi.fn(async () => undefined));

function registerRouteMocks() {
  vi.doMock("@paperclipai/shared/telemetry", () => ({
    trackAgentTaskCompleted: vi.fn(),
    trackErrorHandlerCrash: vi.fn(),
  }));

  vi.doMock("../telemetry.js", () => ({
    getTelemetryClient: vi.fn(() => ({ track: vi.fn() })),
  }));

  vi.doMock("../services/access.js", () => ({
    accessService: () => mockAccessService,
  }));

  vi.doMock("../services/agents.js", () => ({
    agentService: () => mockAgentService,
  }));

  vi.doMock("../services/documents.js", () => ({
    documentAnnotationService: () => mockDocumentAnnotationService,
    documentService: () => mockDocumentService,
  }));

  vi.doMock("../services/issues.js", () => ({
    issueService: () => mockIssueService,
  }));

  vi.doMock("../services/work-products.js", () => ({
    workProductService: () => mockWorkProductService,
  }));

  vi.doMock("../services/external-objects.js", () => ({
    externalObjectService: () => mockExternalObjectService,
  }));

  vi.doMock("../services/activity-log.js", () => ({
    logActivity: mockLogActivity,
  }));

  vi.doMock("../services/index.js", () => ({
    ISSUE_LIST_DEFAULT_LIMIT: 100,
    ISSUE_LIST_MAX_LIMIT: 500,
    accessService: () => mockAccessService,
    companySearchService: () => ({}),
    agentService: () => mockAgentService,
    clampIssueListLimit: (value: number) => Math.min(Math.max(value, 1), 500),
    companySkillService: () => ({
      completeTestRunForIssue: vi.fn(async () => null),
    }),
    companyService: () => mockCompanyService,
    documentAnnotationService: () => mockDocumentAnnotationService,
    documentService: () => mockDocumentService,
    executionWorkspaceService: () => ({}),
    feedbackService: () => ({
      listIssueVotesForUser: vi.fn(async () => []),
      saveIssueVote: vi.fn(async () => ({ vote: null, consentEnabledNow: false, sharingEnabled: false })),
    }),
    goalService: () => ({}),
    heartbeatService: () => mockHeartbeatService,
    instanceSettingsService: () => ({
      get: vi.fn(async () => ({
        id: "instance-settings-1",
        general: {
          censorUsernameInLogs: false,
          feedbackDataSharingPreference: "prompt",
        },
      })),
      listCompanyIds: vi.fn(async () => [companyId]),
    }),
    issueApprovalService: () => mockIssueApprovalService,
    issueRecoveryActionService: () => mockIssueRecoveryActionService,
    issueReferenceService: () => ({
      deleteDocumentSource: async () => undefined,
      diffIssueReferenceSummary: () => ({
        addedReferencedIssues: [],
        removedReferencedIssues: [],
        currentReferencedIssues: [],
      }),
      emptySummary: () => ({ outbound: [], inbound: [] }),
      listIssueReferenceSummary: async () => ({ outbound: [], inbound: [] }),
      syncComment: async () => undefined,
      syncDocument: async () => undefined,
      syncIssue: async () => undefined,
    }),
    issueService: () => mockIssueService,
    issueThreadInteractionService: () => mockIssueThreadInteractionService,
    taskWatchdogService: () => mockTaskWatchdogService,
    logActivity: mockLogActivity,
    projectService: () => ({}),
    routineService: () => ({
      syncRunStatusForIssue: vi.fn(async () => undefined),
    }),
    workProductService: () => mockWorkProductService,
  }));
}

function makeIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: issueId,
    companyId,
    status: "in_progress",
    priority: "high",
    projectId: null,
    goalId: null,
    parentId: null,
    assigneeAgentId: ownerAgentId,
    assigneeUserId: null,
    createdByUserId: "board-user",
    identifier: "PAP-1649",
    title: "Owned active issue",
    executionPolicy: null,
    executionState: null,
    hiddenAt: null,
    originKind: "manual",
    originId: null,
    ...overrides,
  };
}

function makeAgent(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    companyId,
    role: "engineer",
    status: "active",
    reportsTo: null,
    permissions: { canCreateAgents: false },
    ...overrides,
  };
}

function makeRecoveryAction(overrides: Record<string, unknown> = {}) {
  return {
    id: recoveryActionId,
    companyId,
    sourceIssueId: issueId,
    recoveryIssueId: null,
    kind: "stranded_assigned_issue",
    status: "active",
    ownerType: "agent",
    ownerAgentId: peerAgentId,
    ownerUserId: null,
    previousOwnerAgentId: ownerAgentId,
    returnOwnerAgentId: ownerAgentId,
    cause: "stranded_assigned_issue",
    fingerprint: "source-scoped:test",
    evidence: {},
    nextAction: "Restore a live execution path.",
    wakePolicy: null,
    monitorPolicy: null,
    attemptCount: 1,
    maxAttempts: null,
    timeoutAt: null,
    lastAttemptAt: new Date("2026-05-13T18:00:00.000Z"),
    outcome: null,
    resolutionNote: null,
    resolvedAt: null,
    createdAt: new Date("2026-05-13T17:55:00.000Z"),
    updatedAt: new Date("2026-05-13T17:55:00.000Z"),
    ...overrides,
  };
}

// Denied-write recovery issues two bounded activity-log lookups from the route:
// an exact duplicate probe selecting `{ entityId }`, then an aggregate probe
// selecting `{ deniedWriteId }` to cap varied payloads per actor/issue/window.
//
// The stub used to resolve `[]` unconditionally, which meant the dedupe
// early-return never executed in CI at all. Because the lookup deliberately
// fails open (a throw is caught and recording proceeds), a regression that broke
// the exact or aggregate bounds — a renamed `details` key, a wrong column —
// would have stayed green while silently recording without bound. `recentRows`
// drives the exact duplicate branch; `aggregateRows` drives the varied-payload
// cap branch; `onLookup` captures predicates so tests can assert the
// discriminators they key on.
type DeniedWriteLookupKind = "exact" | "aggregate";
type DeniedWriteLookupStub = {
  recentRows?: unknown[];
  aggregateRows?: unknown[];
  rowsFor?: (where: unknown, kind: DeniedWriteLookupKind) => unknown[];
  onLookup?: (where: unknown, kind: DeniedWriteLookupKind) => void;
};

function deniedWriteLookupLimitStub(
  selection: Record<string, unknown>,
  where: unknown,
  stub: DeniedWriteLookupStub,
) {
  const selectionKeys = Object.keys(selection);
  const lookupKind: DeniedWriteLookupKind | null = selectionKeys.includes("entityId")
    ? "exact"
    : selectionKeys.includes("deniedWriteId")
    ? "aggregate"
    : null;
  return vi.fn((count: number) => ({
    // Must honour `reject`: a thenable that only ever calls `resolve` leaves an
    // awaiting caller hung forever when the stub throws, so a failure test would
    // "pass" on a dangling promise instead of on the abort it means to assert.
    then: async (resolve: (rows: unknown[]) => unknown, reject?: (err: unknown) => unknown) => {
      try {
        if (!lookupKind) return resolve([]);
        stub.onLookup?.(where, lookupKind);
        const fallbackRows = lookupKind === "exact" ? stub.recentRows ?? [] : stub.aggregateRows ?? [];
        const rows = stub.rowsFor ? stub.rowsFor(where, lookupKind) : fallbackRows;
        return resolve(rows.slice(0, count));
      } catch (err) {
        if (reject) return reject(err);
        throw err;
      }
    },
  }));
}

// Drizzle keeps bound values as raw primitives inside `queryChunks` until the
// dialect compiles the statement, so a predicate's parameters can be read back
// without a database. Used to assert the dedupe key actually carries the fields
// the recorded row exposes — if the two sides ever drift (one renamed, the other
// not) dedupe silently stops matching, and only comparing them catches it.
function collectSqlParams(node: unknown, out: unknown[] = []): unknown[] {
  if (typeof node === "string") {
    out.push(node);
    for (const match of node.matchAll(/'([^']+)'/g)) out.push(match[1]);
    return out;
  }
  if (typeof node === "number" || node instanceof Date) {
    out.push(node);
    return out;
  }
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectSqlParams(child, out);
    return out;
  }
  const chunks = (node as { queryChunks?: unknown }).queryChunks;
  if (Array.isArray(chunks)) {
    for (const child of chunks) collectSqlParams(child, out);
    return out;
  }
  const value = (node as { value?: unknown }).value;
  if (Array.isArray(value)) {
    for (const child of value) collectSqlParams(child, out);
    return out;
  }
  if (typeof value === "string" || typeof value === "number" || value instanceof Date) {
    collectSqlParams(value, out);
  }
  return out;
}

function createRunContextDb(
  contextSnapshot: Record<string, unknown> = {},
  runAgentOrRows: string | Record<string, unknown>[] = ownerAgentId,
  runId: string = ownerRunId,
  deniedWriteLookup: DeniedWriteLookupStub = {},
) {
  const runRows = Array.isArray(runAgentOrRows)
    ? runAgentOrRows
    : [{
        id: runId,
        companyId,
        agentId: runAgentOrRows,
        agentCompanyId: companyId,
        contextSnapshot,
      }];
  const firstRun = runRows[0] ?? {};
  const runAgentId = typeof firstRun.agentId === "string" ? firstRun.agentId : ownerAgentId;
  const runAgentCompanyId = typeof firstRun.agentCompanyId === "string" ? firstRun.agentCompanyId : companyId;
  const rowsForSelection = (selection: Record<string, unknown>) => {
    const keys = Object.keys(selection);
    if (keys.includes("entityId")) return [];
    if (keys.includes("contextSnapshot")) return runRows;
    if (keys.includes("agentCompanyId")) return runRows;
    return [{ id: runAgentId, companyId: runAgentCompanyId, permissions: {}, role: "engineer", reportsTo: null }];
  };
  const buildQuery = (selection: Record<string, unknown>) => {
    const makeWhereResult = (where: unknown) => ({
      orderBy: vi.fn(async () => []),
      limit: deniedWriteLookupLimitStub(selection, where, deniedWriteLookup),
      then: async (resolve: (rows: unknown[]) => unknown) => resolve(rowsForSelection(selection)),
    });
    const query = {
      innerJoin: vi.fn(() => query),
      where: vi.fn((where: unknown) => makeWhereResult(where)),
    };
    return query;
  };
  const select = vi.fn((selection: Record<string, unknown> = {}) => ({
    from: vi.fn(() => buildQuery(selection)),
  }));
  // The aggregate bound is enforced inside `db.transaction` under an advisory
  // lock, so the stub transaction has to be a usable executor — an empty object
  // would make every recording path throw and silently record nothing, turning
  // the cap tests green for the wrong reason.
  const tx = {
    execute: vi.fn(async () => undefined),
    select,
    // PEN-5682: `tx.insert().values()` now has TWO shapes on this route. Every
    // pre-existing caller awaits the builder directly; the comment route's
    // `enqueueCommentEffects` ends in `.onConflictDoNothing({ target })`,
    // because the effect ledger conflicts on `(comment_id, effect_key)` so a
    // replay cannot duplicate an intent. A plain `async () => undefined`
    // satisfies only the first shape, so an eligible unkeyed comment threw
    // `values(...).onConflictDoNothing is not a function` INSIDE the
    // transaction and every ordinary-comment test in this file answered 500 —
    // a harness gap wearing the costume of an authorization regression.
    // Returning a thenable that carries both keeps one mock serving both
    // call shapes, and keeps `await`ing it working unchanged.
    insert: vi.fn(() => ({
      values: vi.fn(() => {
        const result = Promise.resolve(undefined) as Promise<undefined> & {
          onConflictDoNothing: () => Promise<undefined>;
        };
        result.onConflictDoNothing = () => Promise.resolve(undefined);
        return result;
      }),
    })),
  };
  // BLO-23197: the status-only guard stamps
  // `heartbeat_runs.status_only_document_write_refused_at` before returning its
  // 403, so the successful-run-handoff detector can escalate the corrective wake
  // off a lane that provably cannot land the refused write. Every `.set()`
  // payload is captured so a test can assert the stamp was written — and, just
  // as importantly, that repeated refusals keep re-stamping, since the whole
  // point of using a run column over the denied-write activity log is that a run
  // column has no aggregate cap to silently drop the signal under burst.
  const runUpdates: Array<Record<string, unknown>> = [];
  const update = vi.fn(() => ({
    set: vi.fn((values: Record<string, unknown>) => {
      runUpdates.push(values);
      return { where: vi.fn(async () => undefined) };
    }),
  }));
  return {
    transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(tx),
    execute: tx.execute,
    select,
    update,
    runUpdates,
  };
}

async function createApp(actor: Record<string, unknown>, db?: unknown) {
  const routeDb = db ?? createRunContextDb(
    {},
    typeof actor.agentId === "string" ? actor.agentId : ownerAgentId,
    typeof actor.runId === "string" ? actor.runId : ownerRunId,
  );
  const [{ errorHandler }, { issueRoutes }] = await Promise.all([
    vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
    vi.importActual<typeof import("../routes/issues.js")>("../routes/issues.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", issueRoutes(routeDb as any, mockStorageService as any));
  app.use(errorHandler);
  return app;
}

function peerActor(overrides: Record<string, unknown> = {}) {
  return {
    type: "agent",
    agentId: peerAgentId,
    companyId,
    source: "agent_key",
    runId: "66666666-6666-4666-8666-666666666666",
    ...overrides,
  };
}

function ownerActor() {
  return {
    type: "agent",
    agentId: ownerAgentId,
    companyId,
    source: "agent_key",
    runId: ownerRunId,
  };
}

function ownerActorFromSweepRun() {
  return {
    ...ownerActor(),
    runId: "88888888-8888-4888-8888-888888888888",
  };
}

function boardActor() {
  return {
    type: "board",
    userId: "board-user",
    companyIds: [companyId],
    source: "local_implicit",
    isInstanceAdmin: false,
  };
}

function allowStandardAgentRootIssueCreation() {
  mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
    allowed:
      input.action === "tasks:assign" ||
      input.action === "issue:read" ||
      input.action === "issue:mutate" ||
      input.action === "company_scope:read",
    action: input.action,
    reason: "allow_test_default",
    explanation: "Allowed by test default.",
  }));
}

function createAuthorizationDecisionDb(
  input: { actor?: { agentId?: string | null } },
  agentRows: Record<string, unknown>[],
  issueRows: Record<string, unknown>[] = [],
) {
  const rowsForSelection = (selection: Record<string, unknown>) => {
    const keys = Object.keys(selection);
    if (keys.includes("contextSnapshot")) return [];
    // The authorization service's own issue read (`loadIssue`). Empty by default:
    // since BLO-29127 a company-scoped miss fails closed, so a test whose decision
    // reads the row must hand the double the row the route itself sees.
    if (keys.includes("originKind") && keys.includes("assigneeAgentId")) return issueRows;
    if (keys.includes("reportsTo") && keys.length <= 2) return agentRows;
    if (keys.includes("role") && keys.includes("permissions")) {
      return agentRows.filter((agent) => agent.id === input.actor?.agentId);
    }
    return [];
  };
  return {
    select: vi.fn((selection: Record<string, unknown> = {}) => ({
      from: vi.fn(() => ({
        where: vi.fn(() => {
          const settle = (
            onFulfilled: (rows: unknown[]) => unknown,
            onRejected?: (reason: unknown) => unknown,
          ) => Promise.resolve(rowsForSelection(selection)).then(onFulfilled, onRejected);
          // BLO-19094: the productivity-review source grant terminates its
          // query with `.limit(1)` rather than awaiting the where() thenable
          // directly, so the double has to offer both endings. Without this the
          // whole issue:mutate branch throws "limit is not a function" and every
          // route test using this double reports 500 instead of its real status.
          return {
            then: settle,
            limit: vi.fn(() => ({ then: settle })),
          };
        }),
      })),
    })),
  };
}

function useProductionIssueAuthorization(
  agentRows: Record<string, unknown>[],
  issueRows: Record<string, unknown>[] = [],
) {
  mockAccessService.decide.mockImplementation(async (input: { actor?: { agentId?: string | null }; action: string }) => {
    const { authorizationService } =
      await vi.importActual<typeof import("../services/authorization.js")>("../services/authorization.js");
    return authorizationService(createAuthorizationDecisionDb(input, agentRows, issueRows) as never).decide(input as never);
  });
}

async function makePendingReviewIssueForAgent(agentId: string, overrides: Record<string, unknown> = {}) {
  const { normalizeIssueExecutionPolicy } = await vi.importActual<typeof import("../services/issue-execution-policy.js")>(
    "../services/issue-execution-policy.js",
  );
  const policy = normalizeIssueExecutionPolicy({
    stages: [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        type: "review",
        participants: [{ type: "agent", agentId }],
      },
    ],
  })!;
  return makeIssue({
    status: "in_review",
    executionPolicy: policy,
    executionState: {
      status: "pending",
      currentStageId: policy.stages[0].id,
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId },
      returnAssignee: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    },
    ...overrides,
  });
}

describe("agent issue mutation checkout ownership", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("@paperclipai/shared/telemetry");
    vi.doUnmock("../telemetry.js");
    vi.doUnmock("../services/access.js");
    vi.doUnmock("../services/activity-log.js");
    vi.doUnmock("../services/agents.js");
    vi.doUnmock("../services/documents.js");
    vi.doUnmock("../services/external-objects.js");
    vi.doUnmock("../services/index.js");
    vi.doUnmock("../services/issues.js");
    vi.doUnmock("../services/work-products.js");
    vi.doUnmock("../routes/issues.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    registerRouteMocks();
    vi.clearAllMocks();
    // `clearAllMocks` clears calls but keeps implementations, so a test that
    // installs one on `logActivity` (see `cheapRecoveryDedupeHarness`) would
    // otherwise leak it into every test that follows.
    mockLogActivity.mockImplementation((async () => undefined) as never);
    mockAccessService.canUser.mockReset();
    mockAccessService.decide.mockReset();
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "tasks:assign" || input.action === "issue:read" || input.action === "issue:mutate",
      action: input.action,
      reason:
        input.action === "tasks:assign"
          ? "allow_explicit_grant"
          : input.action === "issue:read" || input.action === "issue:mutate"
          ? "allow_company_agent"
          : "deny_missing_grant",
      explanation:
        input.action === "tasks:assign"
          ? "Allowed by test assignment default."
          : input.action === "issue:read" || input.action === "issue:mutate"
          ? "Allowed by test issue boundary."
          : "Missing permission.",
    }));
    mockAccessService.hasPermission.mockReset();
    mockAgentService.getById.mockReset();
    mockAgentService.list.mockReset();
    mockAgentService.resolveByReference.mockReset();
    mockCompanyService.getById.mockReset();
    mockIssueService.addComment.mockReset();
    mockIssueService.assertCheckoutOwner.mockReset();
    mockIssueService.assertPendingReviewRunOwnership.mockReset();
    mockIssueService.checkout.mockReset();
    mockIssueService.checkout.mockResolvedValue(makeIssue({
      status: "in_progress",
      assigneeAgentId: peerAgentId,
      checkoutRunId: "66666666-6666-4666-8666-666666666666",
      executionRunId: "66666666-6666-4666-8666-666666666666",
    }));
    mockIssueService.create.mockReset();
    mockIssueService.createChild.mockReset();
    mockIssueService.decomposeAcceptedPlan.mockReset();
    mockIssueService.getAttachmentById.mockReset();
    mockIssueService.getByIdentifier.mockReset();
    mockIssueService.getById.mockReset();
    mockIssueService.getDependencyReadiness.mockReset();
    mockIssueService.getComment.mockReset();
    mockIssueService.getRelationSummaries.mockReset();
    mockIssueService.list.mockReset();
    mockIssueService.getWakeableParentAfterChildCompletion.mockReset();
    mockIssueService.list.mockReset();
    mockIssueService.listAttachments.mockReset();
    mockIssueService.listComments.mockReset();
    mockIssueService.listWakeableBlockedDependents.mockReset();
    mockIssueService.release.mockReset();
    mockIssueService.release.mockResolvedValue(makeIssue({
      status: "todo",
      assigneeAgentId: null,
      checkoutRunId: null,
      executionRunId: null,
    }));
    mockIssueThreadInteractionService.expireRequestConfirmationsSupersededByComment.mockReset();
    mockIssueThreadInteractionService.expireRequestConfirmationsSupersededByComment.mockResolvedValue([]);
    mockIssueThreadInteractionService.expireStaleRequestConfirmationsForIssueDocument.mockReset();
    mockIssueThreadInteractionService.expireStaleRequestConfirmationsForIssueDocument.mockResolvedValue([]);
    mockIssueThreadInteractionService.expireRequestConfirmationsSupersededByHistoricalComments.mockReset();
    mockIssueThreadInteractionService.expireRequestConfirmationsSupersededByHistoricalComments.mockResolvedValue([]);
    mockIssueThreadInteractionService.listForIssue.mockReset();
    mockIssueThreadInteractionService.listForIssue.mockResolvedValue([]);
    mockIssueRecoveryActionService.getActiveForIssue.mockReset();
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(null);
    mockIssueRecoveryActionService.listActiveForIssues.mockReset();
    mockIssueRecoveryActionService.listActiveForIssues.mockResolvedValue(new Map());
    mockIssueRecoveryActionService.resolveActiveForIssue.mockReset();
    mockIssueRecoveryActionService.resolveActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      companyId,
      sourceIssueId: issueId,
      recoveryIssueId: null,
      kind: "issue_graph_liveness",
      status: "resolved",
      ownerType: "agent",
      ownerAgentId,
      ownerUserId: null,
      previousOwnerAgentId: null,
      returnOwnerAgentId: null,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:test",
      evidence: {},
      nextAction: "Restore a live execution path.",
      wakePolicy: null,
      monitorPolicy: null,
      attemptCount: 1,
      maxAttempts: null,
      timeoutAt: null,
      lastAttemptAt: new Date("2026-05-13T18:00:00.000Z"),
      outcome: "restored",
      resolutionNote: "Resolved by recovery owner",
      resolvedAt: new Date("2026-05-13T18:05:00.000Z"),
      createdAt: new Date("2026-05-13T17:55:00.000Z"),
      updatedAt: new Date("2026-05-13T18:05:00.000Z"),
    } as never);
    mockHeartbeatService.wakeup.mockReset();
    mockHeartbeatService.wakeup.mockResolvedValue(undefined);
    mockHeartbeatService.reportRunActivity.mockReset();
    mockHeartbeatService.reportRunActivity.mockResolvedValue(undefined);
    mockHeartbeatService.getRun.mockReset();
    mockHeartbeatService.getRun.mockResolvedValue(null);
    mockHeartbeatService.getActiveRunForAgent.mockReset();
    mockHeartbeatService.getActiveRunForAgent.mockResolvedValue(null);
    mockHeartbeatService.cancelRun.mockReset();
    mockHeartbeatService.cancelRun.mockResolvedValue(null);
    mockIssueApprovalService.link.mockReset();
    mockIssueApprovalService.unlink.mockReset();
    mockIssueApprovalService.listApprovalsForIssue.mockReset();
    mockIssueApprovalService.listApprovalsForIssue.mockResolvedValue([]);
    mockIssueThreadInteractionService.listForIssue.mockReset();
    mockIssueThreadInteractionService.listForIssue.mockResolvedValue([]);
    mockIssueService.remove.mockReset();
    mockIssueService.removeAttachment.mockReset();
    mockIssueService.update.mockReset();
    mockIssueService.findMentionedAgents.mockReset();
    mockLogActivity.mockClear();
    mockDocumentService.upsertIssueDocument.mockReset();
    mockWorkProductService.createForIssue.mockReset();
    mockExternalObjectService.getIssueSummaries.mockClear();
    mockExternalObjectService.getIssueSummary.mockClear();
    mockExternalObjectService.getProjectSummary.mockClear();
    mockExternalObjectService.listForIssue.mockClear();
    mockExternalObjectService.refreshIssueObjects.mockClear();
    mockExternalObjectService.syncCommentSafely.mockClear();
    mockExternalObjectService.syncDocumentSafely.mockClear();
    mockExternalObjectService.syncIssueSafely.mockClear();
    mockWorkProductService.getById.mockReset();
    mockWorkProductService.remove.mockReset();
    mockWorkProductService.update.mockReset();
    mockStorageService.putFile.mockReset();
    mockStorageService.getObject.mockReset();
    mockStorageService.headObject.mockReset();
    mockStorageService.deleteObject.mockReset();
    mockAccessService.canUser.mockResolvedValue(true);
    mockAccessService.hasPermission.mockResolvedValue(false);
    mockAgentService.getById.mockImplementation(async (id: string) => {
      if (id === ownerAgentId) return makeAgent(ownerAgentId);
      if (id === peerAgentId) return makeAgent(peerAgentId);
      return null;
    });
    mockAgentService.list.mockResolvedValue([
      makeAgent(ownerAgentId),
      makeAgent(peerAgentId),
    ]);
    mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: null });
    mockCompanyService.getById.mockResolvedValue({ id: companyId, issuePrefix: "PAP" });
    mockIssueService.getById.mockResolvedValue(makeIssue());
    mockIssueService.getByIdentifier.mockResolvedValue(null);
    mockIssueService.getDependencyReadiness.mockResolvedValue({
      issueId,
      blockerIssueIds: [],
      unresolvedBlockerCount: 0,
      unresolvedBlockerIssueIds: [],
      pendingFinalizeBlockerIssueIds: [],
      allBlockersDone: true,
      isDependencyReady: true,
    });
    mockIssueService.getComment.mockResolvedValue({
      id: "comment-1",
      issueId,
      companyId,
      body: "Mentioned reply context.",
    });
    mockIssueService.list.mockResolvedValue([makeIssue()]);
    mockIssueService.assertCheckoutOwner.mockResolvedValue({ adoptedFromRunId: null });
    mockIssueService.assertPendingReviewRunOwnership.mockResolvedValue({ owned: true, fenced: false });
    mockIssueService.create.mockImplementation(async (_companyId: string, input: Record<string, unknown>) => ({
      ...makeIssue({
        id: "88888888-8888-4888-8888-888888888888",
        status: "todo",
        assigneeAgentId: null,
      }),
      ...input,
      companyId,
    }));
    mockIssueService.createChild.mockImplementation(async (_parentId: string, input: Record<string, unknown>) => ({
      issue: {
        ...makeIssue({
          id: "99999999-9999-4999-8999-999999999999",
          status: "todo",
          parentId: issueId,
          assigneeAgentId: null,
        }),
        ...input,
        companyId,
      },
      parentBlockerAdded: false,
    }));
    mockIssueService.decomposeAcceptedPlan.mockImplementation(async (_sourceIssueId: string, input: Record<string, unknown>) => {
      const children = input.children as Record<string, unknown>[];
      return {
        decomposition: {
          id: "decomposition-1",
          status: "completed",
          childIssueIds: children.map((child) => child.id),
        },
        childIssueIds: children.map((child) => child.id),
        newlyCreatedIssues: children.map((child) => ({
          ...makeIssue({
            id: child.id,
            parentId: issueId,
            status: child.status,
            assigneeAgentId: child.assigneeAgentId ?? null,
          }),
          ...child,
          companyId,
        })),
      };
    });
    mockIssueService.getRelationSummaries.mockResolvedValue({ blockedBy: [], blocks: [] });
    mockIssueService.listWakeableBlockedDependents.mockResolvedValue([]);
    mockIssueService.getWakeableParentAfterChildCompletion.mockResolvedValue(null);
    mockIssueService.findMentionedAgents.mockResolvedValue([]);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue(),
      ...patch,
    }));
    mockIssueService.addComment.mockResolvedValue({
      id: "77777777-7777-4777-8777-777777777777",
      issueId,
      companyId,
      body: "comment",
    });
    mockIssueService.listAttachments.mockResolvedValue([]);
    mockIssueService.listComments.mockResolvedValue([
      {
        id: "comment-1",
        issueId,
        companyId,
        body: "Mentioned reply context.",
      },
    ]);
    mockIssueService.remove.mockResolvedValue(makeIssue({ status: "cancelled" }));
    mockIssueService.getAttachmentById.mockResolvedValue({
      id: "attachment-1",
      issueId,
      companyId,
      objectKey: "issues/attachment-1/report.txt",
      contentType: "text/plain",
      byteSize: 6,
      originalFilename: "report.txt",
    });
    mockIssueService.removeAttachment.mockResolvedValue({
      id: "attachment-1",
      issueId,
      companyId,
      objectKey: "issues/attachment-1/report.txt",
    });
    mockDocumentService.upsertIssueDocument.mockResolvedValue({
      created: false,
      document: {
        id: "document-1",
        key: "plan",
        title: "Plan",
        format: "markdown",
        latestRevisionNumber: 2,
      },
    });
    mockWorkProductService.createForIssue.mockResolvedValue({
      id: "product-2",
      issueId,
      companyId,
      type: "artifact",
      provider: "test",
      title: "Artifact",
    });
    mockWorkProductService.getById.mockResolvedValue({
      id: "product-1",
      issueId,
      companyId,
      type: "artifact",
    });
    mockWorkProductService.update.mockResolvedValue({
      id: "product-1",
      issueId,
      companyId,
      type: "artifact",
      title: "Updated",
    });
    mockWorkProductService.remove.mockResolvedValue({
      id: "product-1",
      issueId,
      companyId,
      type: "artifact",
    });
    mockStorageService.putFile.mockResolvedValue({
      provider: "local_disk",
      objectKey: "issues/upload.txt",
      contentType: "text/plain",
      byteSize: 6,
      sha256: "sha256",
      originalFilename: "upload.txt",
    });
    mockStorageService.getObject.mockResolvedValue({
      stream: Readable.from(Buffer.from("report")),
      contentLength: 6,
    });
    mockStorageService.deleteObject.mockResolvedValue(undefined);
  });

  it("denies company-wide issue list routes for task bridge keys", async () => {
    const app = await createApp(peerActor({
      keyId: "99999999-9999-4999-8999-999999999999",
      keyScope: {
        kind: "task_bridge",
        parentIssueId: issueId,
      },
    }));

    const res = await request(app).get(`/api/companies/${companyId}/issues`);

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("Task bridge keys cannot use company-wide issue list APIs");
    expect(mockIssueService.list).not.toHaveBeenCalled();
  });

  it("uses the company-scope fast path on the issue list route", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => {
      if (input.action === "company_scope:read") {
        return {
          allowed: true,
          action: input.action,
          reason: "allow_explicit_grant",
          explanation: "Allowed by test company scope.",
        };
      }
      if (input.action === "issue:read") {
        throw new Error("issue:read should not be evaluated for company-scope readers");
      }
      return {
        allowed: true,
        action: input.action,
        reason: "allow_test_default",
        explanation: "Allowed by test default.",
      };
    });

    const app = await createApp(boardActor());
    const res = await request(app).get(`/api/companies/${companyId}/issues`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual([expect.objectContaining({ id: issueId })]);
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
      action: "company_scope:read",
      resource: { type: "company", companyId },
    }));
    expect(mockAccessService.decide).not.toHaveBeenCalledWith(expect.objectContaining({
      action: "issue:read",
    }));
  });

  it.each([
    ["patch", (app: express.Express) => request(app).patch(`/api/issues/${issueId}`).send({ title: "Blocked" })],
    ["delete", (app: express.Express) => request(app).delete(`/api/issues/${issueId}`)],
    [
      "document upsert",
      (app: express.Express) =>
        request(app).put(`/api/issues/${issueId}/documents/plan`).send({ format: "markdown", body: "# blocked" }),
    ],
    ["work product update", (app: express.Express) => request(app).patch("/api/work-products/product-1").send({ title: "Blocked" })],
    [
      "low-trust promotion",
      (app: express.Express) =>
        request(app).post(`/api/issues/${issueId}/low-trust/promotions`).send({
          sourceArtifactKind: "comment",
          sourceArtifactId: recoveryActionId,
          title: "Promoted artifact",
          summary: "Sanitized output",
        }),
    ],
    [
      "attachment upload",
      (app: express.Express) =>
        request(app)
          .post(`/api/companies/${companyId}/issues/${issueId}/attachments`)
          .attach("file", Buffer.from("report"), { filename: "report.txt", contentType: "text/plain" }),
    ],
    ["attachment delete", (app: express.Express) => request(app).delete("/api/attachments/attachment-1")],
  ])("rejects peer agent %s on another agent's active checkout", async (_name, sendRequest) => {
    const res = await sendRequest(await createApp(peerActor()));

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error).toBe("Issue is checked out by another agent");
    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockDocumentService.upsertIssueDocument).not.toHaveBeenCalled();
    expect(mockWorkProductService.createForIssue).not.toHaveBeenCalled();
    expect(mockWorkProductService.update).not.toHaveBeenCalled();
    expect(mockStorageService.putFile).not.toHaveBeenCalled();
    expect(mockStorageService.deleteObject).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId,
        actorType: "agent",
        actorId: peerAgentId,
        action: "issue_write_denied",
        entityType: "issue",
        entityId: issueId,
        issueId,
        details: expect.objectContaining({
          attemptedAction: "issue:mutate",
          reason: "deny_active_checkout",
          boundaryReason: "allow_company_agent",
          responseStatus: 409,
          quarantined: true,
        }),
      }),
      // Publication must be deferred past commit: `activity.logged` escapes the
      // transaction, so an inline emit would race row visibility and survive a
      // rollback as a phantom event.
      { deferPublish: true },
    );
  });

  it("allows a source-scoped recovery owner to clear a stale blocked source issue", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(makeRecoveryAction() as never);

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "todo",
        blockedByIssueIds: [],
        comment: "Restoring the original owner after stale recovery block cleared.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        status: "todo",
        blockedByIssueIds: [],
        actorAgentId: peerAgentId,
      }),
    );
  });

  // BLO-22909: the scoped-recovery-owner restore reaches the same
  // `blockedByIssueIds: []` clear as the delegate-recovery unpark, but through a
  // body that carries a third key (`comment`), so `isCreatorOrManagerChainRecoveryPatch`
  // — which requires exactly two — returns false and the delegate-only pins do not
  // apply. Its readiness pre-check is still route-level and pre-write, so without a
  // write-time re-assertion a blocker committed in between is silently deleted.
  it("pins the write-time blocker guard on a source-scoped recovery owner restore", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(makeRecoveryAction() as never);

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "todo",
        blockedByIssueIds: [],
        comment: "Restoring the original owner after stale recovery block cleared.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [, patch] = mockIssueService.update.mock.calls.at(-1) as [string, Record<string, unknown>];
    expect(patch.expectedNoUnresolvedBlockers).toBe(true);
    // Delegate-only: this is not the 2-key manager-chain shape, so the
    // authorization-snapshot pins must not be imposed here.
    expect(patch.expectedCurrentStatus).toBeUndefined();
    expect(patch.expectedCurrentAssigneeAgentId).toBeUndefined();
  });

  it("rejects source-scoped recovery owner blocker clearing when blockers remain unresolved", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(makeRecoveryAction() as never);
    mockIssueService.getDependencyReadiness.mockResolvedValue({
      unresolvedBlockerCount: 1,
      unresolvedBlockerIssueIds: ["99999999-9999-4999-8999-999999999999"],
    });

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "todo",
        blockedByIssueIds: [],
        comment: "Attempting to clear an active blocker.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error).toBe("Issue recovery restore blocked by unresolved blockers");
    expect(mockIssueService.getDependencyReadiness).toHaveBeenCalledWith(issueId);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("allows a source-scoped recovery owner to return assignment without tasks:assign", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:read" || input.action === "issue:mutate",
      action: input.action,
      reason: input.action === "tasks:assign" ? "deny_policy_restricted" : "allow_test_default",
      explanation: input.action === "tasks:assign"
        ? "Recovery owner does not have broad assignment permission."
        : "Allowed by test default.",
    }));
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: staleAgentId }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(makeRecoveryAction({
      previousOwnerAgentId: ownerAgentId,
      returnOwnerAgentId: ownerAgentId,
    }) as never);
    mockAgentService.resolveByReference.mockResolvedValue({
      ambiguous: false,
      agent: makeAgent(ownerAgentId),
    });

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "todo",
        blockedByIssueIds: [],
        assigneeAgentId: ownerAgentId,
        assigneeUserId: null,
        comment: "Returning the recovered issue to its previous owner.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        status: "todo",
        blockedByIssueIds: [],
        assigneeAgentId: ownerAgentId,
        assigneeUserId: null,
        actorAgentId: peerAgentId,
      }),
    );
    expect(mockAccessService.decide).not.toHaveBeenCalledWith(expect.objectContaining({
      action: "tasks:assign",
    }));
  });

  it("does not let a source-scoped recovery owner edit normal issue content", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "todo", assigneeAgentId: ownerAgentId }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(makeRecoveryAction() as never);

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Unauthorized content edit" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Agent cannot mutate another agent's issue");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("allows mentioned peer agents to post comments without ownership of an active checkout", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:comment",
      action: input.action,
      reason: input.action === "issue:comment" ? "allow_issue_mention_grant" : "deny_missing_grant",
      explanation:
        input.action === "issue:comment"
          ? "Allowed by a mention-scoped issue comment grant."
          : "Missing permission.",
    }));

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "I can respond here." });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      issueId,
      "I can respond here.",
      expect.any(Object),
      expect.any(Object),
      // PEN-5682: a fifth argument — the transaction handle — because an
      // eligible unkeyed comment and its effect intents now commit together.
      // `toHaveBeenCalledWith` is exact on arity, so it has to be named; the
      // first four are unchanged, which is the part this assertion is for.
      expect.objectContaining({ insert: expect.any(Function) }),
    );
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  // BLO-18906: recovery escalation reassigns the issue away from the previous
  // owner, which costs it allow_self mid-run. The handoff grant restores exactly
  // one capability — posting a comment — and nothing that changes issue state.
  const recoveryHandoffDecide = async (input: { action: string }) => ({
    allowed: input.action === "issue:comment",
    action: input.action,
    reason: input.action === "issue:comment" ? "allow_recovery_handoff_grant" : "deny_missing_grant",
    explanation:
      input.action === "issue:comment"
        ? "Allowed by a recovery-handoff issue comment grant for the reassigned previous owner."
        : "Missing permission.",
  });

  it("lets a recovery-transferred previous owner post its handoff comment", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: peerAgentId }));
    mockAccessService.decide.mockImplementation(recoveryHandoffDecide);

    const res = await request(await createApp(ownerActor()))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "Handoff: root cause is X, next step is Y." });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      issueId,
      "Handoff: root cause is X, next step is Y.",
      expect.any(Object),
      expect.any(Object),
      // PEN-5682: a fifth argument — the transaction handle — because an
      // eligible unkeyed comment and its effect intents now commit together.
      // `toHaveBeenCalledWith` is exact on arity, so it has to be named; the
      // first four are unchanged, which is the part this assertion is for.
      expect.objectContaining({ insert: expect.any(Function) }),
    );
    // The comment must not drag the blocked issue back to todo.
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("refuses reopen/resume from a recovery handoff grant instead of transitioning a blocked issue", async () => {
    for (const transition of [{ reopen: true }, { resume: true }]) {
      mockLogActivity.mockClear();
      mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: peerAgentId }));
      mockAccessService.decide.mockImplementation(recoveryHandoffDecide);

      const res = await request(await createApp(ownerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Handoff plus a status grab.", ...transition });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Recovery handoff grant is comment-only");
      expect(res.body.details).toMatchObject({ reason: "allow_recovery_handoff_grant" });
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockLogActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue_write_denied",
          entityType: "issue",
          entityId: issueId,
          details: expect.objectContaining({
            attemptedAction: "issue:mutate",
            reason: "deny_recovery_handoff_comment_only",
            responseStatus: 403,
          }),
        }),
        // Publication must be deferred past commit: `activity.logged` escapes the
        // transaction, so an inline emit would race row visibility and survive a
        // rollback as a phantom event.
        { deferPublish: true },
      );
    }
  });

  it("keeps mutation and deletion denied for a recovery handoff grant holder", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: peerAgentId }));
    mockAccessService.decide.mockImplementation(recoveryHandoffDecide);

    const patchRes = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "todo" });
    expect(patchRes.status, JSON.stringify(patchRes.body)).toBe(403);
    expect(patchRes.body.details).toMatchObject({ reason: "deny_missing_grant", boundary: "grant" });
    expect(mockIssueService.update).not.toHaveBeenCalled();

    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: peerAgentId }));
    mockAccessService.decide.mockImplementation(recoveryHandoffDecide);

    const deleteRes = await request(await createApp(ownerActor()))
      .delete(`/api/issues/${issueId}`);
    expect(deleteRes.status, JSON.stringify(deleteRes.body)).toBe(403);
    expect(mockIssueService.remove).not.toHaveBeenCalled();
  });

  // PEN-5920: the route-level half of the human-held narrowing. `decideBase`
  // returns its own "comment on the issue instead" explanation for a row a
  // person holds, but the agent reads the ROUTE response, and
  // `issueMutationGrantRemediation` lands in the same `details` object — so a
  // remediation that still offered "have the issue assigned to you" would undo
  // the narrowing one key away from where it was made. That is the PEN-5334
  // shape exactly: the doc describes the decision function while the agent
  // reads the route. Pin it here, on `PATCH /issues/:id`, because that is the
  // main write route and the one the claim in
  // docs/security/issue-authorization-model.md is about.
  it("offers the comment route, not reassignment, when the patched issue is held by a person", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      assigneeAgentId: null,
      assigneeUserId: "board-user-1",
    }));
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:comment" || input.action === "issue:read",
      action: input.action,
      reason: input.action === "issue:mutate" ? "deny_human_assigned_issue" : "allow_company_agent",
      explanation:
        input.action === "issue:mutate"
          ? "This issue is assigned to a person, so generic unassigned-issue access carries "
            + "issue:comment but not issue:mutate. Comment on the issue instead — the assignee "
            + "reads the thread and makes the write."
          : "Allowed because the issue has no agent assignee.",
    }));

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "done" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    const remediation = res.body.details.remediation as string;
    expect(remediation).toEqual(expect.any(String));
    // The one piece of advice that must not be given on a row a person holds —
    // taking assignment off them is how the denial gets worked around rather
    // than answered. Both phrasings of the offer, since the generic string has
    // used each.
    expect(remediation).not.toMatch(/have the issue assigned to you/i);
    expect(remediation).not.toMatch(/take assignment/i);
    // Dropping the wrong route is only half of it: a remediation that names no
    // route at all leaves the agent with no next move, which is the PEN-4495
    // defect this string was written to fix. Pin the replacement.
    expect(remediation).toMatch(/assigned to a person, not to an agent/i);
    expect(remediation).toMatch(/comment on the issue/i);
    // And say so, rather than leaving reassignment merely unmentioned — the
    // agent arrives here already holding `tasks:assign` on plenty of rows.
    expect(remediation).toMatch(/do not reassign the row to yourself/i);
    // No agent assignee means there is no agent:// id to chase for the write.
    // Narrow to a resolvable id — the bare scheme still appears, correctly, in
    // the "do not post an agent:// mention" clause.
    expect(remediation).not.toMatch(/agent:\/\/[0-9a-f]/i);
    // Unchanged half: the mention door stays explicitly closed (PEN-4495).
    expect(remediation).toMatch(/no grant can satisfy issue:mutate/i);
    expect(remediation).toMatch(/being @-mentioned here does not authorize it/i);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  // The agent-assigned control for the case above: same denial, same route, and
  // the reassignment route is still correct there, so it must still be offered.
  // Without this row the assertion set above is satisfied by deleting the
  // branch outright.
  it("keeps the reassignment route in the remediation when the patched issue is held by an agent", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:read",
      action: input.action,
      reason: input.action === "issue:read" ? "allow_company_agent" : "deny_missing_grant",
      explanation: "Missing permission.",
    }));

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "done" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    const remediation = res.body.details.remediation as string;
    expect(remediation).toMatch(/have the issue assigned to you/i);
    expect(remediation).toContain(`agent://${ownerAgentId}`);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  // The UNOWNED control, and the one that carries the weight: both assignee
  // fields null. PEN-5900 Finding 2 was a test that named `assigneeUserId` and
  // was byte-identically green without it, because nothing in the fixture set
  // ever varied that field. Keying this branch on `!assigneeAgentId` alone
  // would pass both rows above — the human-held row and the agent-held row
  // differ in `assigneeAgentId` too — so only a row that holds
  // `assigneeAgentId: null` fixed while varying `assigneeUserId` can tell the
  // two predicates apart. A genuinely unheld row is still the
  // `allow_company_agent` branch on both actions, so there is no person to
  // route a comment to and the generic advice is correct here.
  it("keeps the generic routes in the remediation when the patched issue is held by nobody", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      assigneeAgentId: null,
      assigneeUserId: null,
    }));
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:read",
      action: input.action,
      reason: input.action === "issue:read" ? "allow_company_agent" : "deny_missing_grant",
      explanation: "Missing permission.",
    }));

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "done" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    const remediation = res.body.details.remediation as string;
    expect(remediation).toMatch(/have the issue assigned to you/i);
    expect(remediation).not.toMatch(/assigned to a person/i);
    // Nobody holds it, so there is no assignee clause at all.
    expect(remediation).not.toMatch(/agent:\/\/[0-9a-f]/i);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  // The fourth corner, and the one that pins the OTHER conjunct: both fields
  // set. `decideBase` only reaches its human-held deny inside
  // `if (!resource?.assigneeAgentId)`, so a row carrying an agent assignee
  // takes the generic path there however `assigneeUserId` reads — and the
  // remediation has to agree with it. Keyed on `assigneeUserId` alone this row
  // would be told "assigned to a person, not to an agent" in the same string
  // that prints the agent's own `agent://` id, and would lose the "ask the
  // assignee" route that is the one thing it can actually do.
  it("keeps the reassignment route when the patched issue names both an agent and a person", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      assigneeAgentId: ownerAgentId,
      assigneeUserId: "board-user-1",
    }));
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:read",
      action: input.action,
      reason: input.action === "issue:read" ? "allow_company_agent" : "deny_missing_grant",
      explanation: "Missing permission.",
    }));

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "done" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    const remediation = res.body.details.remediation as string;
    expect(remediation).toContain(`agent://${ownerAgentId}`);
    expect(remediation).toMatch(/ask the assignee to make the write for you/i);
    expect(remediation).not.toMatch(/assigned to a person, not to an agent/i);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  // BLO-19094: a productivity review is assigned to a reviewer, but every
  // remedy it can order (block / cancel / reassign / snooze) is a mutation of
  // the SOURCE issue. Unlike the recovery handoff above, this grant therefore
  // has to cover issue:mutate as well as issue:comment — a comment-only grant
  // leaves the review able to detect and never able to fix.
  const productivityReviewDecide = async (input: { action: string }) => ({
    allowed: input.action === "issue:comment"
      || input.action === "issue:mutate"
      || input.action === "issue:read"
      || input.action === "tasks:assign",
    action: input.action,
    reason: input.action === "issue:comment" || input.action === "issue:mutate"
      ? "allow_productivity_review_grant"
      : "allow_test_default",
    explanation: "Allowed by an open productivity review the actor owns for this issue.",
  });
  const productivitySourceMutationAuditCalls = () =>
    mockLogActivity.mock.calls.filter(([, entry]) =>
      (entry as { action?: string }).action === "issue.productivity_review_source_mutation"
    );

  it("lets a productivity-review owner reassign a source issue pinned open by a paused assignee", async () => {
    // The exact condition the review exists to catch: in_progress, held by an
    // agent that will never run again to release it. Without the route-layer
    // override this returns 409 "checked out by another agent" even once the
    // authorization boundary allows the actor through.
    //
    // The paused assignee is mocked rather than merely asserted about because
    // the point is that the route reaches the mutation WITHOUT the assignee
    // ever running or being consulted for liveness. The DB-level paused/error
    // coverage of the grant predicate itself lives in
    // authorization-service.test.ts.
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_progress",
      assigneeAgentId: peerAgentId,
    }));
    mockAccessService.decide.mockImplementation(productivityReviewDecide);
    mockAgentService.getById.mockResolvedValue(makeAgent(peerAgentId, { status: "paused" }));
    mockAgentService.resolveByReference.mockResolvedValue({
      ambiguous: false,
      agent: makeAgent(ownerAgentId),
    });

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "todo", assigneeAgentId: ownerAgentId });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({ status: "todo", assigneeAgentId: ownerAgentId }),
    );
    expect(productivitySourceMutationAuditCalls()).toHaveLength(1);
    expect(productivitySourceMutationAuditCalls()[0]?.[1]).toMatchObject({
      action: "issue.productivity_review_source_mutation",
      entityId: issueId,
      details: {
        reviewerAgentId: ownerAgentId,
        previousAssigneeAgentId: peerAgentId,
        issueStatus: "in_progress",
        changedFields: expect.arrayContaining(["status", "assigneeAgentId"]),
      },
    });
    const auditCallIndex = mockLogActivity.mock.calls.findIndex(([, entry]) =>
      (entry as { action?: string }).action === "issue.productivity_review_source_mutation"
    );
    expect(mockLogActivity.mock.invocationCallOrder[auditCallIndex]).toBeGreaterThan(
      mockIssueService.update.mock.invocationCallOrder[0]!,
    );
  });

  it("does not audit a productivity-review source mutation when the PATCH changes no issue fields", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_progress",
      assigneeAgentId: peerAgentId,
      title: "Owned active issue",
    }));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue({
        status: "in_progress",
        assigneeAgentId: peerAgentId,
        title: "Owned active issue",
      }),
      ...patch,
    }));
    mockAccessService.decide.mockImplementation(productivityReviewDecide);

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Owned active issue" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalled();
    expect(productivitySourceMutationAuditCalls()).toHaveLength(0);
  });

  it("does not audit a productivity-review source mutation when the PATCH fails after authorization", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_progress",
      assigneeAgentId: peerAgentId,
    }));
    mockIssueService.update.mockRejectedValueOnce(new Error("update failed"));
    mockAccessService.decide.mockImplementation(productivityReviewDecide);

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "todo" });

    expect(res.status).toBe(500);
    expect(productivitySourceMutationAuditCalls()).toHaveLength(0);
  });

  it("keeps destructive routes closed to a productivity-review owner", async () => {
    // Only PATCH /issues/:id opts into the reviewer override. DELETE shares the
    // same mutation helper and must stay denied — an early return above the
    // helper's per-route options is the bypass that sank PR #814.
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_progress",
      assigneeAgentId: peerAgentId,
    }));
    mockAccessService.decide.mockImplementation(productivityReviewDecide);

    const deleteRes = await request(await createApp(ownerActor()))
      .delete(`/api/issues/${issueId}`);

    expect(deleteRes.status, JSON.stringify(deleteRes.body)).toBe(409);
    expect(mockIssueService.remove).not.toHaveBeenCalled();
  });

  // `assertCanManageIssueMonitor` is a *second*, independent gate below
  // `assertAgentIssueMutationAllowed`: the boundary above allows the PATCH via
  // `allow_productivity_review_grant`, but this guard tests the assignee
  // relation directly and never consulted the grant, so a reviewer that
  // cleared the boundary still bounced off it here. Re-arming a wedged
  // monitor is the one rubric remedy this specifically blocked (BLO-20426).
  const productivityReviewDecideWithRuntimeManage = async (input: { action: string }) =>
    input.action === "runtime:manage"
      // Independent of the review grant — a reviewer already holds this as an
      // ordinary company permission, same as in production.
      ? { allowed: true, action: input.action, reason: "allow_explicit_grant", explanation: "Allowed by test runtime grant." }
      : productivityReviewDecide(input);

  it("lets a productivity-review owner re-arm the source issue's monitor via PATCH", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_progress",
      assigneeAgentId: peerAgentId,
      executionPolicy: null,
    }));
    mockAccessService.decide.mockImplementation(productivityReviewDecideWithRuntimeManage);

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({
        executionPolicy: {
          monitor: {
            nextCheckAt: "2026-08-10T00:00:00.000Z",
            notes: "re-armed by reviewer",
            scheduledBy: "assignee",
          },
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        executionPolicy: expect.objectContaining({
          monitor: expect.objectContaining({ notes: "re-armed by reviewer" }),
        }),
      }),
    );
  });

  // BLO-24149: the exact stranded shape a productivity review exists to
  // catch — in_progress, monitor triggered, nextCheckAt null, and genuinely
  // no active run (checkoutRunId/executionRunId both null, not merely a run
  // still `queued`). Distinct from BLO-22860's dispatch-lapse sweep, which
  // only re-arms a monitor whose run is still queued-but-undispatched; this
  // asserts the review owner can restore the timer directly even when there
  // is no run at all to wait on, matching the ticket's literal verifying
  // signal.
  it("lets a productivity-review owner restore a scheduled execution path on a fully stranded issue (BLO-24149)", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_progress",
      assigneeAgentId: peerAgentId,
      executionPolicy: null,
      checkoutRunId: null,
      executionRunId: null,
      executionState: {
        status: "idle",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: null,
        currentParticipant: null,
        returnAssignee: null,
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        monitor: {
          status: "triggered",
          nextCheckAt: null,
          lastTriggeredAt: "2026-08-07T17:46:55.000Z",
          attemptCount: 1,
          notes: "wake consumed, never re-armed",
          scheduledBy: "assignee",
          clearedAt: null,
          clearReason: null,
        },
      },
      monitorNextCheckAt: null,
    }));
    mockAccessService.decide.mockImplementation(productivityReviewDecideWithRuntimeManage);

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({
        executionPolicy: {
          monitor: {
            nextCheckAt: "2026-08-12T18:00:00.000Z",
            notes: "restored by productivity review continue verdict",
            scheduledBy: "assignee",
          },
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        executionPolicy: expect.objectContaining({
          monitor: expect.objectContaining({
            nextCheckAt: "2026-08-12T18:00:00.000Z",
            notes: "restored by productivity review continue verdict",
          }),
        }),
      }),
    );
    expect(productivitySourceMutationAuditCalls()).toHaveLength(1);
  });

  it("lets a manager-chain agent re-arm a report's triggered monitor without broader mutation access", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_progress",
      assigneeAgentId: peerAgentId,
      executionPolicy: null,
      executionState: {
        status: "idle",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: null,
        currentParticipant: null,
        returnAssignee: null,
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        monitor: {
          status: "triggered",
          nextCheckAt: null,
          lastTriggeredAt: "2026-08-07T12:00:00.000Z",
          attemptCount: 1,
          notes: "wake run did not dispatch",
          scheduledBy: "assignee",
          clearedAt: null,
          clearReason: null,
        },
      },
      monitorNextCheckAt: null,
    }));
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => {
      if (input.action === "issue:comment") {
        return {
          allowed: true,
          action: input.action,
          reason: "allow_manager_chain",
          explanation: "Actor manages the assignee.",
        };
      }
      if (input.action === "runtime:manage" || input.action === "issue:read") {
        return {
          allowed: true,
          action: input.action,
          reason: "allow_explicit_grant",
          explanation: "Allowed by test grant.",
        };
      }
      return {
        allowed: false,
        action: input.action,
        reason: "deny_missing_grant",
        explanation: "No general issue mutation grant.",
      };
    });

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({
        executionPolicy: {
          monitor: {
            nextCheckAt: "2026-08-07T14:00:00.000Z",
            notes: "manager restored lapsed monitor",
            scheduledBy: "assignee",
          },
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        executionPolicy: expect.objectContaining({
          monitor: expect.objectContaining({
            notes: "manager restored lapsed monitor",
            scheduledBy: "manager",
          }),
        }),
      }),
    );
  });

  // BLO-27912. `hasExplicitWaitingPath` accepted six satisfiers for "somebody owns the
  // next action here" and every one was assignee-reachable only, so a deliberately-parked
  // row — one whose assignee is by construction NOT working on it — had no attainable way
  // to say so. Measured on the live instance (BLO-24266): an actor holding BOTH the
  // `createdByAgentId` and manager-chain grants got 403 `deny_missing_grant` on every
  // mechanism that would have silenced the false incident. These tests pin the 403 -> 2xx
  // transition for the one narrow shape, and the 403 everywhere around it.
  describe("deliberate-park disposition PATCH (BLO-27912)", () => {
    // Relative to now: the validator rejects a lapsed `until`, so a literal date turns every
    // "accepts a park" case into a 400 the day it passes (it did, on 2026-09-30).
    const futureUntil = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const parkedBody = {
      parkedDisposition: {
        reason: "Gated on upstream fMP4 contract scheduling; no timer owns the event.",
        until: futureUntil,
      },
    };
    // Grants `issue:comment` (the action the creator / manager-chain allow-paths are
    // defined over) and denies the general mutation boundary, which is exactly the
    // position the CTO was measured in on BLO-24266.
    const commentOnlyDecide = (reason: string) => async (input: { action: string }) => {
      if (input.action === "issue:comment") {
        return { allowed: true, action: input.action, reason, explanation: "Comment grant." };
      }
      if (input.action === "issue:read") {
        return {
          allowed: true,
          action: input.action,
          reason: "allow_explicit_grant",
          explanation: "Allowed by test grant.",
        };
      }
      return {
        allowed: false,
        action: input.action,
        reason: "deny_missing_grant",
        explanation: "No general issue mutation grant.",
      };
    };

    beforeEach(() => {
      // A backlog row assigned to somebody else: the shape that produced the loop.
      mockIssueService.getById.mockResolvedValue(makeIssue({
        status: "backlog",
        assigneeAgentId: peerAgentId,
        executionPolicy: null,
        executionState: null,
        monitorNextCheckAt: null,
      }));
    });

    for (const reason of ["allow_manager_chain", "allow_issue_creator"]) {
      it(`lets a non-assignee holding only ${reason} record a park, and forwards it as the nested input`, async () => {
        mockAccessService.decide.mockImplementation(commentOnlyDecide(reason));

        const res = await request(await createApp(ownerActor()))
          .patch(`/api/issues/${issueId}`)
          .send(parkedBody);

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        // Forwarded as the nested disposition and nothing else. The four `parked_*`
        // columns are derived server-side from this, so `parkedByAgentId` / `parkedAt`
        // cannot be forged by the caller.
        expect(mockIssueService.update).toHaveBeenCalledWith(
          issueId,
          expect.objectContaining({ parkedDisposition: parkedBody.parkedDisposition }),
        );
        // The AC that a park changes none of the row's own fields, asserted rather than
        // assumed: nothing else may ride along on this grant.
        const forwarded = mockIssueService.update.mock.calls.at(-1)?.[1] ?? {};
        for (const field of ["status", "priority", "assigneeAgentId", "blockedByIssueIds"]) {
          expect(forwarded).not.toHaveProperty(field);
        }
      });
    }

    it("lets the same actor un-park, so suppression cannot be made one-way", async () => {
      mockAccessService.decide.mockImplementation(commentOnlyDecide("allow_manager_chain"));

      const res = await request(await createApp(ownerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ parkedDisposition: null });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ parkedDisposition: null }),
      );
    });

    it("refuses a park bundled with any other field, so the grant cannot be widened", async () => {
      // The shape gate. `parkedDisposition` alongside `status` would reach a status
      // transition through a path that deliberately skips the mutation boundary.
      mockAccessService.decide.mockImplementation(commentOnlyDecide("allow_manager_chain"));

      const res = await request(await createApp(ownerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ ...parkedBody, status: "todo" });

      expect(res.status).toBe(403);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("refuses a park from an actor holding neither grant", async () => {
      // Fails closed: the widening is keyed on the two named allow-paths, not on the
      // request merely being park-shaped.
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => {
        if (input.action === "issue:read") {
          return {
            allowed: true,
            action: input.action,
            reason: "allow_explicit_grant",
            explanation: "Allowed by test grant.",
          };
        }
        return {
          allowed: false,
          action: input.action,
          reason: "deny_missing_grant",
          explanation: "No grant at all.",
        };
      });

      const res = await request(await createApp(ownerActor()))
        .patch(`/api/issues/${issueId}`)
        .send(parkedBody);

      expect(res.status).toBe(403);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("rejects the flat parked_* keys instead of silently discarding them", async () => {
      // Same trap the misplaced monitor keys guard against: a caller who guesses the flat
      // shape would otherwise be stripped by zod, get a 200, and believe the row is parked.
      mockAccessService.decide.mockImplementation(commentOnlyDecide("allow_manager_chain"));

      const res = await request(await createApp(ownerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ parkedUntil: "2026-09-30T00:00:00.000Z" });

      expect(res.status).toBe(400);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("rejects a deadline that is in the past or beyond the horizon", async () => {
      // The anti-silence bound, enforced at the edge. A lapsed deadline suppresses
      // nothing, and an unbounded one is permanent silence.
      mockAccessService.decide.mockImplementation(commentOnlyDecide("allow_manager_chain"));
      const app = await createApp(ownerActor());

      for (const until of ["2020-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z"]) {
        const res = await request(app)
          .patch(`/api/issues/${issueId}`)
          .send({ parkedDisposition: { reason: "still waiting upstream", until } });
        expect(res.status, `until=${until} body=${JSON.stringify(res.body)}`).toBe(400);
      }
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("requires a stated reason", async () => {
      // A park whose reason is unstated is indistinguishable from the stall it suppresses.
      mockAccessService.decide.mockImplementation(commentOnlyDecide("allow_manager_chain"));

      const res = await request(await createApp(ownerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ parkedDisposition: { until: futureUntil } });

      expect(res.status).toBe(400);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });
  });

  // BLO-21947. The BLO-18294 convergence guard stops re-arming after N
  // re-checks against an unchanged gate set and deliberately bars the assignee
  // from granting itself a fresh budget — "a non-assignee actor must make that
  // re-arm decision". `issue-execution-policy.ts` implements exactly that
  // (`resetConvergenceAfterStalledClear` + `sameAssigneeResetAfterPriorStall`),
  // but the route gate only admitted `status: "triggered"`, so no non-assignee
  // could reach it and the escape hatch had no executor.
  const convergenceStalledMonitorState = (overrides: Record<string, unknown> = {}) => ({
    status: "idle",
    currentStageId: null,
    currentStageIndex: null,
    currentStageType: null,
    currentParticipant: null,
    returnAssignee: null,
    reviewRequest: null,
    completedStageIds: [],
    lastDecisionId: null,
    lastDecisionOutcome: null,
    monitor: {
      status: "cleared",
      nextCheckAt: null,
      lastTriggeredAt: "2026-08-07T12:00:00.000Z",
      attemptCount: 3,
      notes: "pr:#1229:review unchanged",
      scheduledBy: "assignee",
      clearedAt: "2026-08-07T12:30:00.000Z",
      clearReason: "convergence_stalled",
      ...(overrides as Record<string, unknown>),
    },
  });

  const managerChainDecide = async (input: { action: string }) => {
    if (input.action === "issue:comment") {
      return {
        allowed: true,
        action: input.action,
        reason: "allow_manager_chain",
        explanation: "Actor manages the assignee.",
      };
    }
    if (input.action === "runtime:manage" || input.action === "issue:read") {
      return {
        allowed: true,
        action: input.action,
        reason: "allow_explicit_grant",
        explanation: "Allowed by test grant.",
      };
    }
    return {
      allowed: false,
      action: input.action,
      reason: "deny_missing_grant",
      explanation: "No general issue mutation grant.",
    };
  };

  it("lets a manager-chain agent re-arm a monitor the convergence guard cleared (BLO-21947)", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_progress",
      assigneeAgentId: peerAgentId,
      executionPolicy: null,
      executionState: convergenceStalledMonitorState(),
      monitorNextCheckAt: null,
    }));
    mockAccessService.decide.mockImplementation(managerChainDecide);

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({
        executionPolicy: {
          monitor: {
            nextCheckAt: "2026-08-07T14:00:00.000Z",
            notes: "manager granted a fresh convergence budget",
            scheduledBy: "assignee",
          },
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        executionPolicy: expect.objectContaining({
          monitor: expect.objectContaining({
            notes: "manager granted a fresh convergence budget",
          }),
        }),
      }),
    );
  });

  // Scope guard: the branch admits ONE additional clear reason, not every
  // cleared monitor. A monitor cleared because the issue went terminal or lost
  // a valid assignee is not a stalled-recovery case and must stay refused,
  // otherwise this becomes a general cross-assignee policy write.
  it.each(["done", "invalid_status", "invalid_assignee", "bounds_exhausted"])(
    "still refuses a manager-chain re-arm of a monitor cleared for %s",
    async (clearReason) => {
      mockIssueService.getById.mockResolvedValue(makeIssue({
        status: "in_progress",
        assigneeAgentId: peerAgentId,
        executionPolicy: null,
        executionState: convergenceStalledMonitorState({ clearReason }),
        monitorNextCheckAt: null,
      }));
      mockAccessService.decide.mockImplementation(managerChainDecide);

      const res = await request(await createApp(ownerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({
          executionPolicy: {
            monitor: {
              nextCheckAt: "2026-08-07T14:00:00.000Z",
              notes: "should not be admitted",
              scheduledBy: "assignee",
            },
          },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    },
  );

  // No general widening: the same convergence-stalled shape from an actor with
  // neither manager-chain nor assignment over the issue still fails closed.
  it("keeps a convergence-stalled re-arm closed to an actor without manager-chain (BLO-21947)", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_progress",
      assigneeAgentId: peerAgentId,
      executionPolicy: null,
      executionState: convergenceStalledMonitorState(),
      monitorNextCheckAt: null,
    }));
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => {
      if (input.action === "runtime:manage" || input.action === "issue:read") {
        return {
          allowed: true,
          action: input.action,
          reason: "allow_explicit_grant",
          explanation: "Allowed by test grant.",
        };
      }
      return {
        allowed: false,
        action: input.action,
        reason: "deny_missing_grant",
        explanation: "Unrelated actor.",
      };
    });

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({
        executionPolicy: {
          monitor: {
            nextCheckAt: "2026-08-07T14:00:00.000Z",
            notes: "unrelated actor",
            scheduledBy: "assignee",
          },
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  // BLO-22860 (Ally review on #1187). The manager-chain re-arm deliberately
  // skips the ordinary mutation boundary, so its gate has to be keyed on the
  // *policy* being a monitor re-arm, not merely on the request body having a
  // single `executionPolicy` key. `executionPolicy` is a whole-policy replace:
  // if a policy carrying a monitor alongside `stages` or `authorizationPolicy`
  // were accepted, a manager could rewrite a report's workflow and
  // authorization configuration with no general mutation grant.
  const lapsedMonitorState = {
    status: "idle",
    currentStageId: null,
    currentStageIndex: null,
    currentStageType: null,
    currentParticipant: null,
    returnAssignee: null,
    reviewRequest: null,
    completedStageIds: [],
    lastDecisionId: null,
    lastDecisionOutcome: null,
    monitor: {
      status: "triggered",
      nextCheckAt: null,
      lastTriggeredAt: "2026-08-07T12:00:00.000Z",
      attemptCount: 1,
      notes: "wake run did not dispatch",
      scheduledBy: "assignee",
      clearedAt: null,
      clearReason: null,
    },
  };

  function mockManagerChainOverReport() {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => {
      if (input.action === "issue:comment") {
        return {
          allowed: true,
          action: input.action,
          reason: "allow_manager_chain",
          explanation: "Actor manages the assignee.",
        };
      }
      if (input.action === "runtime:manage" || input.action === "issue:read") {
        return {
          allowed: true,
          action: input.action,
          reason: "allow_explicit_grant",
          explanation: "Allowed by test grant.",
        };
      }
      return {
        allowed: false,
        action: input.action,
        reason: "deny_missing_grant",
        explanation: "No general issue mutation grant.",
      };
    });
  }

  it.each([
    [
      "stages",
      {
        monitor: {
          nextCheckAt: "2026-08-07T14:00:00.000Z",
          notes: "re-arm",
          scheduledBy: "assignee",
        },
        stages: [
          { type: "review", participants: [{ type: "agent", agentId: staleAgentId }] },
        ],
      },
    ],
    [
      "authorizationPolicy",
      {
        monitor: {
          nextCheckAt: "2026-08-07T14:00:00.000Z",
          notes: "re-arm",
          scheduledBy: "assignee",
        },
        authorizationPolicy: { trustPreset: "low_trust_review" },
      },
    ],
    [
      "productivityReviewDisabled",
      {
        monitor: {
          nextCheckAt: "2026-08-07T14:00:00.000Z",
          notes: "re-arm",
          scheduledBy: "assignee",
        },
        productivityReviewDisabled: true,
      },
    ],
  ])(
    "refuses a manager-chain monitor re-arm whose policy also carries %s",
    async (_label, executionPolicy) => {
      mockIssueService.getById.mockResolvedValue(makeIssue({
        status: "in_progress",
        assigneeAgentId: peerAgentId,
        executionPolicy: null,
        executionState: lapsedMonitorState,
        monitorNextCheckAt: null,
      }));
      mockManagerChainOverReport();

      const res = await request(await createApp(ownerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ executionPolicy });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    },
  );

  it("preserves a report's stages, authorizationPolicy and productivity-review opt-out when a manager re-arms the monitor", async () => {
    // The gate above keeps `stages` out of the *request*; this keeps the write
    // itself non-destructive. `executionPolicy` replaces wholesale, so without
    // a merge a legitimate monitor-only re-arm would still drop the assignee's
    // stages, authorization policy and opt-out as a side effect of restoring a
    // timer. BLO-39945: the opt-out is the one of the three a manager can set
    // on itself, so a silent drop here would re-arm productivity reviews on a
    // row that deliberately turned them off.
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_progress",
      assigneeAgentId: peerAgentId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [
          { type: "review", participants: [{ type: "agent", agentId: staleAgentId }] },
        ],
        authorizationPolicy: { trustPreset: "low_trust_review" },
        productivityReviewDisabled: true,
      },
      executionState: lapsedMonitorState,
      monitorNextCheckAt: null,
    }));
    mockManagerChainOverReport();

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({
        executionPolicy: {
          monitor: {
            nextCheckAt: "2026-08-07T14:00:00.000Z",
            notes: "manager restored lapsed monitor",
            scheduledBy: "assignee",
          },
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const written = mockIssueService.update.mock.calls.at(-1)?.[1] as {
      executionPolicy: {
        monitor: { notes: string };
        stages: { participants: { agentId: string }[] }[];
        authorizationPolicy?: { trustPreset: string };
        productivityReviewDisabled?: boolean;
      };
    };
    expect(written.executionPolicy.monitor.notes).toBe("manager restored lapsed monitor");
    expect(written.executionPolicy.stages).toHaveLength(1);
    expect(written.executionPolicy.stages[0].participants[0].agentId).toBe(staleAgentId);
    expect(written.executionPolicy.authorizationPolicy?.trustPreset).toBe("low_trust_review");
    expect(written.executionPolicy.productivityReviewDisabled).toBe(true);
  });

  it("keeps the monitor gate closed to a productivity-review owner outside PATCH /issues/:id", async () => {
    // The forced-wake route shares the same helper but never passes the
    // reviewer-authorized option, so it must stay closed even though PATCH
    // now honours the grant.
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_progress",
      assigneeAgentId: peerAgentId,
      executionPolicy: null,
    }));
    mockAccessService.decide.mockImplementation(productivityReviewDecideWithRuntimeManage);

    const res = await request(await createApp(ownerActor()))
      .post(`/api/issues/${issueId}/monitor/check-now`);

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Only the assignee agent or a board user can manage issue monitors");
  });

  // BLO-24191: the production shape the two tests above miss. Productivity
  // reviews are routed UP the reporting chain, so the reviewer is nearly
  // always a manager of the assignee — and a manager holds
  // `tasks:manage_active_checkouts` over its reports (`allow_manager_chain`),
  // while a legacy agent-creator such as the CTO holds it over everyone. That
  // override is the check immediately preceding the reviewer override in the
  // same branch, so it returned first, the reviewer relation went unrecorded,
  // and the monitor gate refused the write while advertising the relation in
  // `allowedRelations`. The decide mock above denies the override, which is why
  // the fix was invisible to it.
  const productivityReviewDecideWithCheckoutOverride = async (input: { action: string }) =>
    input.action === "tasks:manage_active_checkouts"
      ? {
        allowed: true,
        action: input.action,
        reason: "allow_manager_chain",
        explanation: "Allowed because the actor manages the issue assignee in the reporting chain.",
      }
      : productivityReviewDecideWithRuntimeManage(input);

  it("lets a productivity-review owner who also manages the assignee arm the monitor", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_progress",
      assigneeAgentId: peerAgentId,
      executionPolicy: null,
    }));
    mockAccessService.decide.mockImplementation(productivityReviewDecideWithCheckoutOverride);

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({
        executionPolicy: {
          monitor: {
            nextCheckAt: "2026-08-17T00:00:00.000Z",
            notes: "snooze window ordered by productivity review",
          },
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        executionPolicy: expect.objectContaining({
          monitor: expect.objectContaining({
            notes: "snooze window ordered by productivity review",
            // BLO-24191 AC #2: a reviewer-armed monitor stays
            // `assignee`-scheduled, NOT `board`. `board` exempts a monitor from
            // the BLO-18294 convergence guard entirely, and stamping it from an
            // agent actor would hand an agent the unbounded-polling escape
            // hatch that guard exists to close. It is also not needed for the
            // case that motivated the question: the post-stall re-arm rule is
            // enforced against the ACTOR's identity
            // (`sameAssigneeResetAfterPriorStall` in issue-execution-policy.ts),
            // not against `scheduledBy`, so a reviewer — structurally not the
            // stalled assignee — already resets the counters. Pinned by
            // issue-monitor-convergence-guard.test.ts, "lets a non-assignee
            // reset stale consecutive bookkeeping after a stalled issue leaves
            // blocked".
            scheduledBy: "assignee",
          }),
        }),
      }),
    );
  });

  it("records the reviewer source-mutation audit even when the checkout override authorizes the PATCH", async () => {
    // The audit entry and the monitor gate read the same signal, so the gate
    // fix is only durable if the signal itself is recorded off the boundary
    // reason rather than off which early return happened to fire.
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_progress",
      assigneeAgentId: peerAgentId,
    }));
    mockAccessService.decide.mockImplementation(productivityReviewDecideWithCheckoutOverride);

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "todo" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(productivitySourceMutationAuditCalls()).toHaveLength(1);
    expect(productivitySourceMutationAuditCalls()[0]?.[1]).toMatchObject({
      details: { reviewerAgentId: ownerAgentId, previousAssigneeAgentId: peerAgentId },
    });
  });

  it("does not record the reviewer audit when the actor holds no productivity-review grant", async () => {
    // Fail-closed check on the widened recording site: the checkout override
    // alone must not manufacture a reviewer relation.
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_progress",
      assigneeAgentId: peerAgentId,
      executionPolicy: null,
    }));
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: true,
      action: input.action,
      reason: input.action === "issue:mutate" ? "allow_manager_chain" : "allow_test_default",
      explanation: "Allowed without any productivity-review grant.",
    }));

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({
        executionPolicy: {
          monitor: { nextCheckAt: "2026-08-17T00:00:00.000Z", notes: "no review grant" },
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Only the assignee agent or a board user can manage issue monitors");
    expect(productivitySourceMutationAuditCalls()).toHaveLength(0);
  });

  // BLO-24421: consolidated regression coverage for all four acceptance
  // criteria, so CI carries one case that fails if the BLO-24191 fix (above)
  // regresses. The DB-level half of AC #3 — a `done`/`cancelled` review no
  // longer satisfying `agentHasProductivityReviewGrantOnIssue` — is covered
  // in authorization-service.test.ts ("does not let a productivity review
  // grant access once it reaches a terminal status"); this suite mocks the
  // access service directly, so it re-asserts the route-scoping half instead.
  describe("BLO-24421: monitor guard admits the review grant regardless of match order", () => {
    it("AC1: lets an open review's owner re-arm the monitor via PATCH /issues/:id", async () => {
      mockIssueService.getById.mockResolvedValue(makeIssue({
        status: "in_progress",
        assigneeAgentId: peerAgentId,
        executionPolicy: null,
      }));
      mockAccessService.decide.mockImplementation(productivityReviewDecideWithRuntimeManage);

      const res = await request(await createApp(ownerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({
          executionPolicy: {
            monitor: { nextCheckAt: "2026-08-17T00:00:00.000Z", notes: "BLO-24421 AC1" },
          },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({
          executionPolicy: expect.objectContaining({
            monitor: expect.objectContaining({
              nextCheckAt: "2026-08-17T00:00:00.000Z",
              notes: "BLO-24421 AC1",
            }),
          }),
        }),
      );
    });

    it("AC2: still 403s an actor with no qualifying relation to the issue", async () => {
      mockIssueService.getById.mockResolvedValue(makeIssue({
        status: "in_progress",
        assigneeAgentId: peerAgentId,
        executionPolicy: null,
      }));
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: false,
        action: input.action,
        reason: "deny_missing_grant",
        explanation: "No agent permission mapping exists for this action.",
      }));

      const res = await request(await createApp(ownerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({
          executionPolicy: {
            monitor: { nextCheckAt: "2026-08-17T00:00:00.000Z", notes: "BLO-24421 AC2" },
          },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(productivitySourceMutationAuditCalls()).toHaveLength(0);
    });

    it("AC3: keeps the forced-wake route closed to a review owner even though PATCH now honours the grant", async () => {
      mockIssueService.getById.mockResolvedValue(makeIssue({
        status: "in_progress",
        assigneeAgentId: peerAgentId,
        executionPolicy: null,
      }));
      mockAccessService.decide.mockImplementation(productivityReviewDecideWithRuntimeManage);

      const res = await request(await createApp(ownerActor()))
        .post(`/api/issues/${issueId}/monitor/check-now`);

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Only the assignee agent or a board user can manage issue monitors");
    });

    it("AC4: admits the review-grant holder even when a broader allow-path (manager chain) also matches", async () => {
      mockIssueService.getById.mockResolvedValue(makeIssue({
        status: "in_progress",
        assigneeAgentId: peerAgentId,
        executionPolicy: null,
      }));
      mockAccessService.decide.mockImplementation(productivityReviewDecideWithCheckoutOverride);

      const res = await request(await createApp(ownerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({
          executionPolicy: {
            monitor: { nextCheckAt: "2026-08-17T00:00:00.000Z", notes: "BLO-24421 AC4" },
          },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({
          executionPolicy: expect.objectContaining({
            monitor: expect.objectContaining({ notes: "BLO-24421 AC4" }),
          }),
        }),
      );
      expect(productivitySourceMutationAuditCalls()).toHaveLength(1);
    });
  });

  // The comment route's current-execution-run short-circuit returns a bare
  // `true`, discarding the decision reason. A previous owner whose stale
  // execution lock still matches therefore reaches the route WITHOUT an
  // allow_recovery_handoff_grant decision to key off, so the comment-only
  // contract has to be resolved from the recovery row instead.
  it("keeps the handoff comment-only when a stale execution lock bypasses the boundary decision", async () => {
    const staleLockIssue = () => makeIssue({
      status: "blocked",
      assigneeAgentId: peerAgentId,
      // Recovery moved the assignee to peerAgentId, but this run id is the
      // previous owner's — the shape the current-run bypass matches on.
      executionRunId: ownerRunId,
      checkoutRunId: ownerRunId,
    });
    // Deny every boundary action: the ONLY way through is the current-run bypass.
    const denyEverything = async (input: { action: string }) => ({
      allowed: false,
      action: input.action,
      reason: "deny_missing_grant",
      explanation: "Missing permission.",
    });

    mockIssueService.getById.mockResolvedValue(staleLockIssue());
    mockAccessService.decide.mockImplementation(denyEverything);
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(makeRecoveryAction() as never);

    const commentRes = await request(await createApp(ownerActor()))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "Handoff evidence from the run that just lost the issue." });
    expect(commentRes.status, JSON.stringify(commentRes.body)).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalledTimes(1);
    expect(mockIssueService.update).not.toHaveBeenCalled();

    for (const transition of [{ reopen: true }, { resume: true }]) {
      mockIssueService.addComment.mockClear();
      mockIssueService.update.mockClear();
      mockIssueService.getById.mockResolvedValue(staleLockIssue());
      mockAccessService.decide.mockImplementation(denyEverything);
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(makeRecoveryAction() as never);

      const res = await request(await createApp(ownerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Handoff plus a status grab.", ...transition });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Recovery handoff grant is comment-only");
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
      expect(mockIssueService.update).not.toHaveBeenCalled();
    }
  });

  // A comment-only grant must not become a review decision by another route:
  // the in_review auto-approval branch transitions the issue to `done` and
  // records an execution decision without ever consulting issue:mutate.
  it("does not let a recovery handoff comment auto-approve an in_review issue", async () => {
    const { normalizeIssueExecutionPolicy } = await import("../services/issue-execution-policy.js");
    // The stage still names the previous owner as its reviewer, so the actor
    // matches currentParticipant even though recovery moved the assignee away.
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: ownerAgentId }],
        },
      ],
    })!;
    const inReviewIssue = makeIssue({
      status: "in_review",
      assigneeAgentId: peerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: ownerAgentId },
        returnAssignee: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });
    const reviewBody = "## Review: APPROVED";
    mockIssueService.getById.mockResolvedValue(inReviewIssue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-recovery-handoff-approval",
      issueId,
      companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: ownerAgentId,
      authorUserId: null,
    });
    mockAccessService.decide.mockImplementation(recoveryHandoffDecide);
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(makeRecoveryAction() as never);

    const res = await request(await createApp(ownerActor()))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: reviewBody });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalledTimes(1);
    // The comment lands; the state transition does not.
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  // A transient lookup failure must not become a way to keep the transition:
  // the comment still lands, the state change does not.
  it("fails closed on a recovery-action lookup error, keeping the comment but refusing reopen", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: peerAgentId }));
    mockAccessService.decide.mockImplementation(recoveryHandoffDecide);
    mockIssueRecoveryActionService.getActiveForIssue.mockRejectedValue(new Error("database timeout"));

    const commentRes = await request(await createApp(ownerActor()))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "Handoff evidence." });
    expect(commentRes.status, JSON.stringify(commentRes.body)).toBe(201);
    expect(mockIssueService.update).not.toHaveBeenCalled();

    mockIssueService.addComment.mockClear();
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: peerAgentId }));
    mockAccessService.decide.mockImplementation(recoveryHandoffDecide);
    mockIssueRecoveryActionService.getActiveForIssue.mockRejectedValue(new Error("database timeout"));

    const reopenRes = await request(await createApp(ownerActor()))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "Handoff plus a status grab.", reopen: true });
    expect(reopenRes.status, JSON.stringify(reopenRes.body)).toBe(403);
    expect(reopenRes.body.error).toBe("Recovery handoff grant is comment-only");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("rejects non-mentioned peer agents from posting comments", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:read",
      action: input.action,
      reason: input.action === "issue:read" ? "allow_explicit_grant" : "deny_missing_grant",
      explanation: input.action === "issue:read" ? "Allowed by test read grant." : "Missing permission.",
    }));

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "I was not mentioned." });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Issue is outside this actor's authorization boundary (grant)");
    expect(res.body.details).toMatchObject({ reason: "deny_missing_grant", boundary: "grant" });
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  // BLO-18996: the reported deadlock. A `stranded_assigned_issue` action named an owner
  // who is not the source issue's assignee and whose run is checked out elsewhere, so
  // `issue:comment` denied and the owner could not discharge the action it was woken
  // for. The action stayed `active` and the sweep re-fired it indefinitely.
  describe("source-scoped recovery owner comment grant (BLO-18996)", () => {
    // The ordinary peer-agent fall-through: every allow-path missed, so `issue:comment`
    // ends at `deny_missing_grant`. That is the one denial the recovery-owner grant may
    // override; `denyCommentWithReason` below covers the ones it may not.
    function denyCommentGrantEverywhere() {
      denyCommentWithReason("deny_missing_grant");
    }

    // The owner's run id deliberately does not match the issue's checkout/execution run:
    // that is the "checked out against a different issue" half of the reported shape, and
    // it is what makes `isCurrentIssueExecutionRun` fall through to the boundary check.
    const recoveryOwnerActor = () => peerActor({ runId: "9a9a9a9a-9a9a-4a9a-8a9a-9a9a9a9a9a9a" });

    it("lets the owner of an active recovery action comment on its source issue", async () => {
      denyCommentGrantEverywhere();
      mockIssueService.getById.mockResolvedValue(makeIssue({
        checkoutRunId: ownerRunId,
        executionRunId: ownerRunId,
      }) as never);
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(
        makeRecoveryAction({ ownerAgentId: peerAgentId }) as never,
      );

      const res = await request(await createApp(recoveryOwnerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "I cannot restore this; escalating." });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(mockIssueService.addComment).toHaveBeenCalledWith(
        issueId,
        "I cannot restore this; escalating.",
        expect.any(Object),
        expect.any(Object),
        // PEN-5682: a fifth argument — the transaction handle — because an
        // eligible unkeyed comment and its effect intents now commit together.
        // `toHaveBeenCalledWith` is exact on arity, so it has to be named; the
        // first four are unchanged, which is the part this assertion is for.
        expect.objectContaining({ insert: expect.any(Function) }),
      );
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("still rejects an agent who is not the named recovery owner", async () => {
      denyCommentGrantEverywhere();
      mockIssueService.getById.mockResolvedValue(makeIssue({
        checkoutRunId: ownerRunId,
        executionRunId: ownerRunId,
      }) as never);
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(
        makeRecoveryAction({ ownerAgentId: staleAgentId }) as never,
      );

      const res = await request(await createApp(recoveryOwnerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Not my recovery action." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Issue is outside this actor's authorization boundary (grant)");
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
    });

    it("does not admit a recovery action whose owner is unset", async () => {
      denyCommentGrantEverywhere();
      mockIssueService.getById.mockResolvedValue(makeIssue({
        checkoutRunId: ownerRunId,
        executionRunId: ownerRunId,
      }) as never);
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(
        makeRecoveryAction({ ownerAgentId: null, ownerType: "board" }) as never,
      );

      const res = await request(await createApp(recoveryOwnerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Board-owned action; not mine." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
    });

    // Ally's review of PR #837 (suggestion 2): the lookup ran unguarded inside the
    // denial branch, so a transient failure surfaced as an unlabelled 500 instead of
    // the ordinary 403 the caller would have received anyway. It must fail CLOSED —
    // an unreadable action grants nothing — and stay diagnosable in logs via the
    // `recovery_lookup_failed` discriminator the sibling checkout path already uses.
    it("fails closed with a plain 403 when the recovery-action lookup errors", async () => {
      denyCommentGrantEverywhere();
      mockIssueService.getById.mockResolvedValue(makeIssue({
        checkoutRunId: ownerRunId,
        executionRunId: ownerRunId,
      }) as never);
      mockIssueRecoveryActionService.getActiveForIssue.mockRejectedValue(new Error("database timeout"));

      const res = await request(await createApp(recoveryOwnerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Owner comment during a lookup outage." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Issue is outside this actor's authorization boundary (grant)");
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    // Ally's review of PR #837: the admission originally sat in a bare
    // `if (!boundaryDecision.allowed)`, so it overrode EVERY denial reason — a low-trust
    // actor scoped to an explicit trust boundary could step outside it just by being the
    // named owner of an active recovery action. The grant is now gated on the single
    // ordinary peer-agent fall-through reason (`deny_missing_grant`), so a hard denial
    // stays terminal. Each of these actors IS the named owner; only the reason differs.
    function denyCommentWithReason(reason: string) {
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: input.action === "issue:read",
        action: input.action,
        reason: input.action === "issue:read" ? "allow_explicit_grant" : reason,
        explanation: input.action === "issue:read" ? "Allowed by test read grant." : "Denied by test.",
      }));
    }

    it.each([
      ["deny_low_trust_boundary", "trust-boundary"],
      ["deny_policy_restricted", "trust-boundary"],
      ["deny_scope", "scope"],
      ["deny_missing_membership", "membership"],
      ["deny_company_boundary", "company-mismatch"],
    ])("does not let the recovery owner grant override a %s denial", async (reason, label) => {
      denyCommentWithReason(reason);
      mockIssueService.getById.mockResolvedValue(makeIssue({
        checkoutRunId: ownerRunId,
        executionRunId: ownerRunId,
      }) as never);
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(
        makeRecoveryAction({ ownerAgentId: peerAgentId }) as never,
      );

      const res = await request(await createApp(recoveryOwnerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Owner of the action, but denied for a harder reason." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe(`Issue is outside this actor's authorization boundary (${label})`);
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
    });

    // The complement of the case above: the grant must still do its job for the ordinary
    // missing-grant denial, which is the deadlock this whole change exists to break.
    it("still admits the recovery owner on the ordinary missing-grant denial", async () => {
      denyCommentWithReason("deny_missing_grant");
      mockIssueService.getById.mockResolvedValue(makeIssue({
        checkoutRunId: ownerRunId,
        executionRunId: ownerRunId,
      }) as never);
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(
        makeRecoveryAction({ ownerAgentId: peerAgentId }) as never,
      );

      const res = await request(await createApp(recoveryOwnerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Discharging the recovery action." });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(mockIssueService.addComment).toHaveBeenCalled();
    });

    // The grant is comment-only on EVERY status, not just closed ones. `blocked` is the
    // case that matters: it is what a source-scoped recovery action normally leaves its
    // source issue in, `isExplicitResumeCapableStatus` accepts it, and the only guard that
    // used to stand between the grant and a `blocked` -> `todo` transition was
    // `assertExplicitResumeIntentAllowed` — a state/intent check, not an authorization one.
    // `getDependencyReadiness` is pinned to zero unresolved blockers on purpose, so the
    // refusal has to come from authorization rather than from the dependency 409
    // incidentally covering for it. Asserting the consequence (no move to `todo`) rather
    // than only the status code.
    it.each([["blocked"], ["done"], ["cancelled"], ["todo"], ["in_progress"]])(
      "does not let the recovery owner reopen a %s source issue via the comment grant",
      async (status) => {
        denyCommentGrantEverywhere();
        mockIssueService.getById.mockResolvedValue(makeIssue({
          status,
          checkoutRunId: ownerRunId,
          executionRunId: ownerRunId,
        }) as never);
        mockIssueService.getDependencyReadiness.mockResolvedValue({
          unresolvedBlockerCount: 0,
          unresolvedBlockerIssueIds: [],
        } as never);
        mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(
          makeRecoveryAction({ ownerAgentId: peerAgentId }) as never,
        );

        const res = await request(await createApp(recoveryOwnerActor()))
          .post(`/api/issues/${issueId}/comments`)
          .send({ body: "Reopening this.", reopen: true });

        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(res.body.error).toBe("Recovery owner grant is comment-only");
        expect(res.body.details?.reason).toBe("allow_source_scoped_recovery_owner");
        expect(mockIssueService.addComment).not.toHaveBeenCalled();
        // The consequence the guard exists to prevent: the issue must not be carried to `todo`.
        expect(mockIssueService.update).not.toHaveBeenCalled();
      },
    );

    // THE test that proves the hole rather than the error string. The peer refusal inside
    // `assertExplicitResumeIntentAllowed` ("Agent cannot request follow-up for another
    // agent's issue", routes/issues.ts:4613) is what stopped the plain-peer cases above, so
    // those only ever proved a message change. It is short-circuited by
    // `hasActiveCheckoutManagementOverride` -> `tasks:manage_active_checkouts`, which is
    // exactly the action `allow_manager_chain` is wired to — and the reported BLO-18996
    // instance named the assignee's *manager* (the CEO) as recovery owner. Manager comments
    // now receive that production grant before the recovery-owner fallback is considered, so
    // this case must exercise the creator/manager comment-only guard. The plain-peer case above
    // remains the end-to-end regression for `allow_source_scoped_recovery_owner`.
    it("does not let a manager recovery owner reopen a blocked source issue to todo", async () => {
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => {
        const allowed =
          input.action === "issue:read" ||
          input.action === "issue:comment" ||
          input.action === "tasks:manage_active_checkouts";
        return {
          allowed,
          action: input.action,
          reason: input.action === "issue:comment" || input.action === "tasks:manage_active_checkouts"
            ? "allow_manager_chain"
            : allowed
              ? "allow_explicit_grant"
              : "deny_missing_grant",
          explanation: allowed ? "Allowed by test manager override." : "Denied by test.",
        };
      });
      mockIssueService.getById.mockResolvedValue(makeIssue({
        status: "blocked",
        checkoutRunId: ownerRunId,
        executionRunId: ownerRunId,
      }) as never);
      mockIssueService.getDependencyReadiness.mockResolvedValue({
        unresolvedBlockerCount: 0,
        unresolvedBlockerIssueIds: [],
      } as never);
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(
        makeRecoveryAction({ ownerAgentId: peerAgentId }) as never,
      );

      const res = await request(await createApp(recoveryOwnerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Reopening this.", reopen: true });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Creator/manager comment grant is comment-only");
      expect(res.body.details?.reason).toBe("allow_manager_chain");
      // The consequence: the source issue must never be carried to `todo` by the grant.
      expect(mockIssueService.update).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: "todo" }),
      );
    });

    // `resume` is the other half of the same door; neutering only `reopen` would leave it open.
    it("does not let the recovery owner resume a blocked source issue via the comment grant", async () => {
      denyCommentGrantEverywhere();
      mockIssueService.getById.mockResolvedValue(makeIssue({
        status: "blocked",
        checkoutRunId: ownerRunId,
        executionRunId: ownerRunId,
      }) as never);
      mockIssueService.getDependencyReadiness.mockResolvedValue({
        unresolvedBlockerCount: 0,
        unresolvedBlockerIssueIds: [],
      } as never);
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(
        makeRecoveryAction({ ownerAgentId: peerAgentId }) as never,
      );

      const res = await request(await createApp(recoveryOwnerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Resuming this.", resume: true });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Recovery owner grant is comment-only");
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    // Ally review: the sibling recovery-handoff refusal directly above records,
    // this one did not — so a recovery owner sending `reopen`/`resume` lost its
    // attempted comment entirely, which is the exact loss AC3 exists to stop.
    // The body is the recoverable evidence here: the refusal is about the
    // status intent, not about the prose the owner was trying to leave.
    it("records the recovery-owner comment-only refusal so the attempted body survives", async () => {
      denyCommentGrantEverywhere();
      mockIssueService.getById.mockResolvedValue(makeIssue({
        status: "blocked",
        checkoutRunId: ownerRunId,
        executionRunId: ownerRunId,
      }) as never);
      mockIssueService.getDependencyReadiness.mockResolvedValue({
        unresolvedBlockerCount: 0,
        unresolvedBlockerIssueIds: [],
      } as never);
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(
        makeRecoveryAction({ ownerAgentId: peerAgentId }) as never,
      );

      const res = await request(await createApp(recoveryOwnerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Discharge evidence that must not be lost.", resume: true, apiKey: "sk-should-be-redacted" });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Recovery owner grant is comment-only");

      const call = mockLogActivity.mock.calls.find(
        ([, entry]) => (entry as { action?: string }).action === "issue_write_denied",
      );
      expect(call, "expected an issue_write_denied record for the recovery-owner refusal").toBeTruthy();
      const details = (call![1] as { details: Record<string, unknown> }).details;
      expect(details).toMatchObject({
        attemptedAction: "issue:mutate",
        reason: "deny_recovery_owner_comment_only",
        responseStatus: 403,
        quarantined: true,
      });
      // Bounded + redacted, same contract as every other recorded denial.
      const serialized = JSON.stringify(details);
      expect(serialized).toContain("Discharge evidence that must not be lost.");
      expect(serialized).not.toContain("sk-should-be-redacted");
      expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(16000);
    });

    // The refusal must not swallow the grant's actual purpose: a plain comment on a
    // `blocked` source issue — the exact discharge path BLO-18996 exists to restore —
    // still has to land.
    it("still lets the recovery owner comment on a blocked source issue without reopen", async () => {
      denyCommentGrantEverywhere();
      mockIssueService.getById.mockResolvedValue(makeIssue({
        status: "blocked",
        checkoutRunId: ownerRunId,
        executionRunId: ownerRunId,
      }) as never);
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(
        makeRecoveryAction({ ownerAgentId: peerAgentId }) as never,
      );

      const res = await request(await createApp(recoveryOwnerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "I cannot restore this; escalating." });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(mockIssueService.addComment).toHaveBeenCalled();
    });

    // Company isolation fires earlier than the grant (the issue is not even resolvable
    // for a foreign-company actor), so the grant can never be the thing that admits one.
    it("does not admit a cross-company actor through the recovery owner grant", async () => {
      denyCommentGrantEverywhere();
      mockIssueService.getById.mockResolvedValue(makeIssue({
        checkoutRunId: ownerRunId,
        executionRunId: ownerRunId,
      }) as never);
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(
        makeRecoveryAction({ ownerAgentId: peerAgentId }) as never,
      );

      const res = await request(await createApp(peerActor({
        companyId: "88888888-8888-4888-8888-888888888888",
        runId: "9a9a9a9a-9a9a-4a9a-8a9a-9a9a9a9a9a9a",
      })))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Different company." });

      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
    });
  });

  // BLO-19087: an @-mention fires an `issue_comment_mentioned` wake with no gate
  // on who authored it, but the grant only lands when the mention's author is
  // the issue's own assignee. The mentioned agent was therefore invited onto a
  // thread it could not post to, and the 403 named the boundary ("grant")
  // without naming the one act that clears it. These pin the deny as
  // *actionable* rather than widening it.
  describe("mention-wake reply guidance (BLO-19087)", () => {
    const denyCommentGrant = async (input: { action: string }) => ({
      allowed: input.action === "issue:read",
      action: input.action,
      reason: input.action === "issue:read" ? "allow_explicit_grant" : "deny_missing_grant",
      explanation: input.action === "issue:read" ? "Allowed by test read grant." : "Missing permission.",
    });

    it("tells a mentioned non-assignee agent who can grant the reply and how", async () => {
      mockAccessService.decide.mockImplementation(denyCommentGrant);

      const res = await request(await createApp(peerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Replying to the FYI that woke me." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      const remediation = res.body.details?.remediation;
      expect(remediation, JSON.stringify(res.body)).toBeTruthy();
      // Names the assignee as the only agent who can grant...
      expect(remediation).toContain(`agent://${ownerAgentId}`);
      // ...and the exact token they must write to do it.
      expect(remediation).toContain(`agent://${peerAgentId}`);
      // PEN-2394: naming the token is not enough — the parser only accepts the
      // markdown link form, so the message has to show it. Prescribing "a comment
      // containing agent://<id>" sent an assignee to post a bare string that
      // grants nothing, and the retry returned this same text.
      expect(remediation).toContain("[@name](agent://<agent-id>)");
      expect(remediation).toMatch(/bare agent:\/\/[^\s]+ in the comment body is not a mention/i);
      // ...but the form is shown with a placeholder id, never the actor's real
      // one, so the body cannot grant anything if it is pasted into a comment.
      // The assignee who hit this 403 is precisely the actor who *can* grant, and
      // quoting an error to ask about it is not consent to hand out write. This
      // is the invariant, not the wording: whatever the text says, no substring
      // of it may parse as a live mention.
      expect(extractAgentMentionIds(remediation)).toEqual([]);
      // Corrects the specific false inference that caused the loop.
      expect(remediation).toMatch(/does not grant you comment access/i);
      // Names somewhere to respond instead, so the wake is not a dead end.
      expect(remediation).toMatch(/respond on an issue you are assigned to/i);
      // BLO-22742: and names the one route that survives fan-out. Both remedies
      // above are per-issue, so a sweep blocked on 216 issues was told only to
      // do 216 things it could not do. The reportsTo escalation is standing
      // authorization (`allow_manager_chain`), not a grant to be collected.
      expect(remediation).toMatch(/reportsTo chain/i);
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
    });

    // PEN-5780: the near-miss remediation. The generic text above is wrong for
    // an actor who already HOLDS a dependency edge — "respond on an issue you
    // are assigned to and reference this one" is what they just did, and the
    // reportsTo escalation aims at a chain that is not the obstacle. One
    // missing creator stamp is. Pins that the swap happens and that the old
    // misdirection is gone.
    it("swaps in the dependency-edge remediation on a near miss, dropping the generic escalation", async () => {
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => (
        input.action === "issue:read"
          ? { allowed: true, action: input.action, reason: "allow_explicit_grant", explanation: "read ok" }
          : {
            allowed: false,
            action: input.action,
            reason: "deny_missing_grant",
            explanation: "No issue:comment relation holds between the actor and this issue.",
            evaluatedRelations: ["dependency_edge"],
            nearMissRelations: ["dependency_edge"],
          }
      ));
      mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));

      const res = await request(await createApp(peerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "I am blocked by you; here is what I need." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      const remediation = res.body.details?.remediation;
      expect(remediation, JSON.stringify(res.body)).toBeTruthy();
      // Says the edge is already there — the opposite of "no relation at all".
      expect(remediation).toMatch(/already joins this issue/i);
      // Names an act the reader can actually perform — a mention from this
      // issue's assignee. Asserted by role, not by sentence, so the wording can
      // be improved without breaking this test.
      expect(remediation).toMatch(/mention/i);
      expect(remediation).toContain(`agent://${ownerAgentId}`);
      // The false promise must stay gone: re-declaring the edge is a no-op on
      // one shape, and on the other it inverts the edge — recording a
      // dependency that does not hold. Neither is the remedy. (The inverse
      // also trips the cycle guard while the actor's edge stands, but that is
      // incidental and lapses with the edge, so it is not the reason given.)
      expect(remediation).not.toMatch(/declare the same dependency from their side/i);
      // Says why the guard exists, so the next reader does not "fix" it by
      // deleting the creator conjunct — which is the self-grant hole.
      expect(remediation).toMatch(/confers no reach/i);
      // The two remedies that do not apply here must be gone, or the agent is
      // still being pointed at the wrong doors.
      expect(remediation).not.toMatch(/respond on an issue you are assigned to/i);
      expect(remediation).not.toMatch(/reportsTo chain/i);
      // Same invariant the mention remediation holds: nothing in the text may
      // parse as a live mention, or quoting the error would grant access.
      expect(extractAgentMentionIds(remediation)).toEqual([]);
      // Still a denial — the diagnosis changed, the outcome did not.
      expect(res.body.details).toMatchObject({ reason: "deny_missing_grant" });
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
    });

    // The manager-chain case, from the route's side. `decide` is stubbed to deny
    // here, so this pins the *route* contract — a denial still arrives with
    // guidance rather than silently — and deliberately says nothing about how
    // the real ladder rules on a manager.
    //
    // BLO-22742: it used to claim `allow_manager_chain` was gated to
    // `tasks:manage_active_checkouts`/`tasks:override_execution_stage` and so
    // conferred no `issue:comment`. That is not what the service does:
    // services/authorization.ts allows `issue:comment` outright for an actor
    // that manages the assignee in the `reportsTo` chain. The stale note is
    // worth calling out because believing it is exactly what makes an agent
    // conclude there is no route to a peer's issue when there is one.
    it("denies a managing agent the same way, but with actionable guidance", async () => {
      mockAccessService.decide.mockImplementation(denyCommentGrant);
      mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));

      const managerActor = peerActor({ agentId: staleAgentId });
      const res = await request(await createApp(managerActor))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "I manage the assignee." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.details).toMatchObject({ reason: "deny_missing_grant", boundary: "grant" });
      expect(res.body.details.remediation).toContain(`agent://${staleAgentId}`);
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
    });

    // Guidance must not be attached to denials it cannot explain. A
    // trust-boundary rejection is not fixed by getting mentioned, and saying so
    // would send the agent chasing a grant that would not help.
    it("omits mention guidance when a different boundary fired", async () => {
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: false,
        action: input.action,
        reason: "deny_low_trust_boundary",
        explanation: "Issue is outside this low-trust boundary.",
      }));

      const res = await request(await createApp(peerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Wrong boundary." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.details).not.toHaveProperty("remediation");
    });

    // The mention grant genuinely works when the assignee is the author; this
    // change must not narrow it.
    it("still allows the comment when the mention grant does apply", async () => {
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: input.action === "issue:read" || input.action === "issue:comment",
        action: input.action,
        reason: input.action === "issue:comment" ? "allow_issue_mention_grant" : "allow_explicit_grant",
        explanation: "Allowed by a mention-scoped issue comment grant.",
      }));

      const res = await request(await createApp(peerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Mentioned by the assignee, so this lands." });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(mockIssueService.addComment).toHaveBeenCalledTimes(1);
    });
  });

  it("rejects peer agents from listing comments when issue read is outside their boundary", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: false,
      action: input.action,
      reason: "deny_low_trust_boundary",
      explanation: "Issue is outside this low-trust boundary.",
    }));

    const res = await request(await createApp(peerActor()))
      .get(`/api/issues/${issueId}/comments`);

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Issue is outside this actor's authorization boundary (trust-boundary)");
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({ action: "issue:read" }));
  });

  it("rejects peer agents from listing interactions when issue read is outside their boundary", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: false,
      action: input.action,
      reason: "deny_low_trust_boundary",
      explanation: "Issue is outside this low-trust boundary.",
    }));

    const res = await request(await createApp(peerActor()))
      .get(`/api/issues/${issueId}/interactions`);

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Issue is outside this actor's authorization boundary (trust-boundary)");
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({ action: "issue:read" }));
    expect(mockIssueThreadInteractionService.listForIssue).not.toHaveBeenCalled();
  });

  it("allows mentioned peer agents to list comments through an issue read grant", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:read",
      action: input.action,
      reason: input.action === "issue:read" ? "allow_issue_mention_grant" : "deny_missing_grant",
      explanation:
        input.action === "issue:read"
          ? "Allowed by a mention-scoped issue comment grant."
          : "Missing permission.",
    }));

    const res = await request(await createApp(peerActor()))
      .get(`/api/issues/${issueId}/comments`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual([
      expect.objectContaining({
        id: "comment-1",
        body: "Mentioned reply context.",
      }),
    ]);
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({ action: "issue:read" }));
    expect(mockIssueService.listComments).toHaveBeenCalledWith(issueId, {
      afterCommentId: null,
      order: "desc",
      limit: null,
    });
  });

  it("refuses a malformed after cursor with 400 rather than a bare 500", async () => {
    // PEN-4458: `after` is compared against a `uuid` column, so a non-UUID
    // value used to reach Postgres and surface as `500 Internal server error`
    // from `22P02` -- a caller mistake reported as a server fault, with
    // nothing in the body naming the offending parameter. The guard runs
    // ahead of the service, so no query is issued at all.
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:read",
      action: input.action,
      reason: input.action === "issue:read" ? "allow_issue_mention_grant" : "deny_missing_grant",
      explanation:
        input.action === "issue:read"
          ? "Allowed by a mention-scoped issue comment grant."
          : "Missing permission.",
    }));

    const res = await request(await createApp(peerActor()))
      .get(`/api/issues/${issueId}/comments?after=not-a-uuid`);

    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body.code).toBe("after_cursor_malformed");
    expect(mockIssueService.listComments).not.toHaveBeenCalled();
  });

  it("refuses a malformed legacy afterCommentId cursor as well", async () => {
    // The legacy spelling funnels into the same variable, so it must not be a
    // way back to the 500.
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:read",
      action: input.action,
      reason: input.action === "issue:read" ? "allow_issue_mention_grant" : "deny_missing_grant",
      explanation:
        input.action === "issue:read"
          ? "Allowed by a mention-scoped issue comment grant."
          : "Missing permission.",
    }));

    const res = await request(await createApp(peerActor()))
      .get(`/api/issues/${issueId}/comments?afterCommentId=12345`);

    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body.code).toBe("after_cursor_malformed");
    expect(mockIssueService.listComments).not.toHaveBeenCalled();
  });

  it("rejects peer agents from reading a specific comment when issue read is outside their boundary", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: false,
      action: input.action,
      reason: "deny_low_trust_boundary",
      explanation: "Issue is outside this low-trust boundary.",
    }));

    const res = await request(await createApp(peerActor()))
      .get(`/api/issues/${issueId}/comments/comment-1`);

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Issue is outside this actor's authorization boundary (trust-boundary)");
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({ action: "issue:read" }));
    expect(mockIssueService.getComment).not.toHaveBeenCalled();
  });

  it("keeps true issue mutations denied for mentioned peer agents", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "todo", assigneeAgentId: ownerAgentId }));
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:comment" || input.action === "issue:mutate",
      action: input.action,
      reason:
        input.action === "issue:comment"
          ? "allow_issue_mention_grant"
          : input.action === "issue:mutate"
            ? "allow_explicit_grant"
            : "deny_missing_grant",
      explanation:
        input.action === "issue:comment"
          ? "Allowed by a mention-scoped issue comment grant."
          : input.action === "issue:mutate"
            ? "Allowed by test boundary default."
            : "Missing permission.",
    }));

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "done" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Agent cannot mutate another agent's issue");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("falls back to task assignment authorization when recovery checkout authorization lookup fails", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }));
    mockIssueRecoveryActionService.getActiveForIssue.mockRejectedValue(new Error("database timeout"));

    const actor = peerActor();
    const res = await request(await createApp(actor))
      .post(`/api/issues/${issueId}/checkout`)
      .send({ agentId: peerAgentId, expectedStatuses: ["blocked"] });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({ action: "tasks:assign" }));
    expect(mockIssueService.checkout).toHaveBeenCalledWith(
      issueId,
      peerAgentId,
      ["blocked"],
      actor.runId,
      { allowSourceScopedRecoveryOwner: false, allowExecutionStageParticipantClaim: false, recoveryActionId: null, recoveryActionStatus: null },
    );
  });

  // PEN-5940. These are deliberately at the ROUTE, not against decideBase. The
  // defect being pinned is a guard that is real and a route that does not feed
  // it: a `currentAssigneeUserId` predicate in the `tasks:assign` block passes
  // its own unit test and does nothing in production unless a route supplies
  // the field. A decideBase test cannot tell those two worlds apart.
  //
  // The PATCH assignment door is where that guard is load-bearing, so that is
  // where the live field is pinned. The checkout door deliberately answers the
  // human-held question with `null` and leaves it to the claim predicate, while
  // still asking every OTHER question in that call — see the two tests below.
  it("hands the tasks:assign decision the row's current human holder on the PATCH assignment door", async () => {
    // Deliberately NOT `createdByUserId` ("board-user"): a row whose holder is
    // also its creator takes the agent-to-creator hand-back exemption, which
    // skips this door for a legitimate reason and would make the assertion
    // below pass for the wrong one.
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "todo", assigneeAgentId: null, assigneeUserId: "holder-user" }),
    );
    mockAgentService.resolveByReference.mockResolvedValue({
      ambiguous: false,
      agent: makeAgent(peerAgentId),
    });

    await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ assigneeAgentId: peerAgentId });

    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
      action: "tasks:assign",
      resource: expect.objectContaining({ currentAssigneeUserId: "holder-user" }),
    }));
  });

  // The checkout door delegates this question to `svc.checkout`'s claim
  // predicate, which refuses a human-held row atomically on every branch that
  // writes `assigneeAgentId`. Denying here instead was not merely redundant: a
  // 403 raised at `assertCanAssignTasks` fires BEFORE `svc.checkout` and so
  // preempts the stale-execution-lock clear that a refused checkout performs on
  // its way out — pinned in issue-stale-execution-lock-routes, against a real
  // database, where the refusal and the hygiene are both observable. This test
  // is the regression guard for that preemption: if the route starts refusing
  // early again, it fails here before it fails there.
  it("delegates a human-held row at checkout to the claim predicate rather than denying early", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "todo", assigneeAgentId: null, assigneeUserId: "board-user" }),
    );
    mockAccessService.decide.mockImplementation(async (input: {
      action: string;
      resource?: { currentAssigneeUserId?: string | null };
    }) => {
      const humanHeld = input.action === "tasks:assign" && Boolean(input.resource?.currentAssigneeUserId);
      return {
        allowed: !humanHeld,
        action: input.action,
        // PEN-6266: keep this stub in step with the real deny's reason
        // (services/authorization.ts, the assignmentOntoHumanHeldIssueRefusal
        // branch). It is never asserted here -- this suite reads `allowed`, not
        // `reason` -- so a drift passes silently and then reads to the next
        // reviewer as evidence that production emits `deny_missing_grant` on
        // this path.
        reason: humanHeld ? "deny_human_assigned_issue" : "allow_test_default",
        explanation: humanHeld
          ? "This issue is assigned to a person, so agents cannot reassign it — including to themselves."
          : "Allowed by test default.",
      };
    });

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/checkout`)
      .send({ agentId: peerAgentId, expectedStatuses: ["todo"] });

    expect(res.status, JSON.stringify(res.body)).not.toBe(403);
    expect(mockIssueService.checkout).toHaveBeenCalled();
    // PEN-6049: the delegation is expressed at the PARAMETER, not by skipping
    // the call. `currentAssigneeUserId: null` is this door declining to answer
    // the human-held question — the mock above denies on a truthy value, so a
    // route that went back to passing the live field fails here. Asserting the
    // call is ABSENT instead would pass for the wrong reason: it also passes
    // when the whole guard is gone.
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
      action: "tasks:assign",
      resource: expect.objectContaining({ currentAssigneeUserId: null }),
    }));
  });

  // PEN-6049, the companion to the test above and the reason the delegation had
  // to move from the `if` to the parameter. Skipping `assertCanAssignTasks`
  // wholesale on a human-held row delegated far more than the human-held
  // question: the BLO-19094 origin-kind guard and the restricted-policy grant
  // check went with it, and neither is anything `svc.checkout`'s claim
  // predicate re-checks.
  //
  // What made that reachable rather than merely untidy: `issue` here is a
  // PRE-READ. A person unassigned between it and the claiming UPDATE leaves
  // `unassignedAgentCheckoutCondition` (`assigneeAgentId IS NULL AND
  // assigneeUserId IS NULL`) matching, so the claim lands — on a review shell
  // the actor was never assigned, with `tasks:assign` never having run. The
  // race is not agent-openable, but the guard it drops is the one that stops an
  // unrelated agent owning a productivity review and collecting `issue:mutate`
  // on the issue it reviews.
  //
  // The pin is at the route because that is where the defect was: the guard
  // itself was never broken, it was simply not called.
  it("still runs the BLO-19094 origin-kind guard on a row a person holds", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({
        status: "todo",
        assigneeAgentId: null,
        assigneeUserId: "holder-user",
        originKind: "issue_productivity_review",
      }),
    );
    mockAccessService.decide.mockImplementation(async (input: {
      action: string;
      resource?: { originKind?: string | null };
    }) => {
      const claimingAReviewShell =
        input.action === "tasks:assign" && input.resource?.originKind === "issue_productivity_review";
      return {
        allowed: !claimingAReviewShell,
        action: input.action,
        reason: claimingAReviewShell ? "deny_missing_grant" : "allow_test_default",
        explanation: claimingAReviewShell
          ? "Agents cannot claim a recovery or review shell they were not assigned; ownership of it confers access to the issue it reviews."
          : "Allowed by test default.",
      };
    });

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/checkout`)
      .send({ agentId: peerAgentId, expectedStatuses: ["todo"] });

    // The row's origin kind reached the decision at all — the assertion that
    // fails if the call is skipped again.
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
      action: "tasks:assign",
      resource: expect.objectContaining({ originKind: "issue_productivity_review" }),
    }));
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(mockIssueService.checkout).not.toHaveBeenCalled();
  });

  it("does not tell an agent to take a row a person holds when it denies the write", async () => {
    // The 403 from the mutation boundary gated the clause naming the holder on
    // `assigneeAgentId` — null on exactly these rows — so a human-held row read
    // as unowned and the message then closed with "have the issue assigned to
    // you". The denial was a signed map around itself.
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "todo", assigneeAgentId: null, assigneeUserId: "board-user" }),
    );
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:read",
      action: input.action,
      reason: input.action === "issue:read" ? "allow_company_agent" : "deny_missing_grant",
      explanation: input.action === "issue:read" ? "Allowed by test read default." : "Missing permission.",
    }));

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ priority: "low" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.details.remediation).toEqual(expect.any(String));
    // Pinned by what the text has to DO, not by its wording, so the prose stays
    // editable while the two actionable halves cannot regress.
    expect(res.body.details.remediation).toMatch(/assigned to a person, not to an agent/i);
    expect(res.body.details.remediation).toContain("board-user");
    expect(res.body.details.remediation).not.toMatch(/have the issue assigned to you/i);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("returns a contextual 500 when recovery checkout lookup fails and assignment fallback is denied", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }));
    mockIssueRecoveryActionService.getActiveForIssue.mockRejectedValue(new Error("database timeout"));
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action !== "tasks:assign",
      action: input.action,
      reason: input.action === "tasks:assign" ? "deny_missing_grant" : "allow_test_default",
      explanation: input.action === "tasks:assign" ? "Missing assignment grant." : "Allowed by test default.",
    }));

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/checkout`)
      .send({ agentId: peerAgentId, expectedStatuses: ["blocked"] });

    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.error).toBe("Failed to verify recovery checkout authorization");
    expect(res.body.reason).toBe("recovery_lookup_failed");
    expect(mockIssueService.checkout).not.toHaveBeenCalled();
  });

  // PEN-5920. The checkout door does NOT answer the human-hold question; it
  // delegates it to `svc.checkout`'s claim predicate, which refuses atomically
  // AND clears a dead run's execution lock on the way out. Answering it here
  // instead would turn that 409 into a 403 raised upstream of
  // `clearStaleExecutionLock`, stranding the lock on the row — the two named
  // human-reviewer cases in `issue-stale-execution-lock-routes.test.ts` are the
  // end-to-end proof; this pair pins the route contract that makes them pass.
  it("delegates checkout on a person's row to the claim predicate instead of denying at the boundary", async () => {
    const { HttpError } = await vi.importActual<typeof import("../errors.js")>("../errors.js");
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_review",
      assigneeAgentId: null,
      assigneeUserId: "board-user-1",
    }));
    // Exactly what `decideBase` returns for this row since PEN-5920.
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action !== "issue:mutate",
      action: input.action,
      reason: input.action === "issue:mutate" ? "deny_human_assigned_issue" : "allow_company_agent",
      explanation:
        input.action === "issue:mutate"
          ? "This issue is assigned to a person, so generic unassigned-issue access carries "
            + "issue:comment but not issue:mutate."
          : "Allowed by test issue boundary.",
    }));
    // What the real service does with it: `unassignedAgentCheckoutCondition`
    // requires BOTH assignee columns null, so no arm of the claiming UPDATE
    // matches and the service 409s — after running the stale-lock sweep.
    mockIssueService.checkout.mockRejectedValue(new HttpError(409, "Issue checkout conflict"));

    const actor = peerActor();
    const res = await request(await createApp(actor))
      .post(`/api/issues/${issueId}/checkout`)
      .send({ agentId: peerAgentId, expectedStatuses: ["in_review"] });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error).toBe("Issue checkout conflict");
    // The load-bearing assertion: the service was reached at all.
    expect(mockIssueService.checkout).toHaveBeenCalledWith(
      issueId,
      peerAgentId,
      ["in_review"],
      actor.runId,
      { allowSourceScopedRecoveryOwner: false, allowExecutionStageParticipantClaim: false, recoveryActionId: null, recoveryActionStatus: null },
    );
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({ action: "issue:mutate" }));
  });

  // The control that keeps the exemption honest, and the reason it is keyed on
  // the REASON rather than on the row's shape. A human-held row that is also a
  // review/escalation shell is denied earlier, by the origin allowlist, under
  // the ordinary `deny_missing_grant` — and that 403, with its own message,
  // must survive. Matching on `assigneeUserId` at the door would have swallowed
  // it; without this row, that blanket version passes the case above.
  it("still denies checkout at the boundary when a person's row is refused for any other reason", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "todo",
      assigneeAgentId: null,
      assigneeUserId: "board-user-1",
      originKind: "productivity_review_escalation",
    }));
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action !== "issue:mutate",
      action: input.action,
      reason: input.action === "issue:mutate" ? "deny_missing_grant" : "allow_company_agent",
      explanation:
        input.action === "issue:mutate"
          ? "Agents cannot claim a recovery or review shell they were not assigned; "
            + "ownership of it confers access to the issue it reviews."
          : "Allowed by test issue boundary.",
    }));

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/checkout`)
      .send({ agentId: peerAgentId, expectedStatuses: ["todo"] });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.details.reason).toBe("deny_missing_grant");
    expect(mockIssueService.checkout).not.toHaveBeenCalled();
  });

  it.each(["active", "escalated"])(
    "allows source-scoped recovery owner checkout when recovery action is %s",
    async (status) => {
      mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }));
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(makeRecoveryAction({ status }));

      const actor = peerActor();
      const res = await request(await createApp(actor))
        .post(`/api/issues/${issueId}/checkout`)
        .send({ agentId: peerAgentId, expectedStatuses: ["blocked"] });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.assigneeAgentId).toBe(peerAgentId);
      expect(mockAccessService.decide).not.toHaveBeenCalledWith(expect.objectContaining({ action: "tasks:assign" }));
      expect(mockIssueService.checkout).toHaveBeenCalledWith(
        issueId,
        peerAgentId,
        ["blocked"],
        actor.runId,
        { allowSourceScopedRecoveryOwner: true, allowExecutionStageParticipantClaim: false, recoveryActionId, recoveryActionStatus: status },
      );
    },
  );

  it("rejects source-scoped recovery checkout for non-active recovery action status", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(makeRecoveryAction({ status: "resolved" }));
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action !== "tasks:assign",
      action: input.action,
      reason: input.action === "tasks:assign" ? "deny_missing_grant" : "allow_test_default",
      explanation: input.action === "tasks:assign" ? "Missing assignment grant." : "Allowed by test default.",
    }));

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/checkout`)
      .send({ agentId: peerAgentId, expectedStatuses: ["blocked"] });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Missing assignment grant.");
    expect(mockIssueService.checkout).not.toHaveBeenCalled();
  });

  // BLO-22856: checkout was the one issue-mutating route that never consulted
  // the `issue:mutate` boundary — it gated on `tasks:assign`, and only in the
  // cross-assignee case. The two admit different actor sets, so an actor could
  // clear checkout, move the row to `in_progress` and take the run lock, then
  // be denied by every endpoint that could undo it (upsert-document, PATCH,
  // release all run the boundary checkout skipped). The row stranded
  // `in_progress` until an out-of-band recovery action cleared it.
  it("fails a checkout closed when the issue:mutate boundary denies, leaving status and run locks untouched", async () => {
    const issueRow = makeIssue({
      status: "blocked",
      assigneeAgentId: ownerAgentId,
      checkoutRunId: null,
      executionRunId: null,
      executionLockedAt: null,
    });
    mockIssueService.getById.mockResolvedValue(issueRow);
    // This mock IS the divergence under test: the gate checkout used to rely
    // on (`tasks:assign`) admits the actor, while the boundary every undo
    // endpoint enforces (`issue:mutate`) denies it.
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action !== "issue:mutate",
      action: input.action,
      reason: input.action === "issue:mutate" ? "deny_missing_grant" : "allow_explicit_grant",
      explanation:
        input.action === "issue:mutate" ? "Missing permission: issue:mutate." : "Allowed by test default.",
    }));

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/checkout`)
      .send({ agentId: peerAgentId, expectedStatuses: ["blocked"] });

    // Same denial shape `PATCH /issues/:id` returns for this actor/issue pair.
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Issue is outside this actor's authorization boundary (grant)");
    expect(res.body.details).toMatchObject({ reason: "deny_missing_grant" });
    // Fail closed: the service was never reached, so status, checkoutRunId,
    // executionRunId and executionLockedAt all keep their pre-request values.
    expect(mockIssueService.checkout).not.toHaveBeenCalled();
    expect(issueRow).toMatchObject({
      status: "blocked",
      checkoutRunId: null,
      executionRunId: null,
      executionLockedAt: null,
    });
  });

  it("still checks out an issue assigned to the actor when the boundary allows", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: peerAgentId }));

    const actor = peerActor();
    const res = await request(await createApp(actor))
      .post(`/api/issues/${issueId}/checkout`)
      .send({ agentId: peerAgentId, expectedStatuses: ["blocked"] });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.checkout).toHaveBeenCalledWith(
      issueId,
      peerAgentId,
      ["blocked"],
      actor.runId,
      {
        allowSourceScopedRecoveryOwner: false,
        allowExecutionStageParticipantClaim: false,
        recoveryActionId: null,
        recoveryActionStatus: null,
      },
    );
  });

  // The invariant the fix exists to protect: a checkout that returns 2xx is
  // always undoable by the actor that made it.
  it("lets the same actor release a checkout it was allowed to take", async () => {
    const actor = peerActor();
    const afterCheckout = makeIssue({
      status: "in_progress",
      assigneeAgentId: peerAgentId,
      checkoutRunId: actor.runId,
      executionRunId: actor.runId,
    });
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "blocked", assigneeAgentId: peerAgentId, checkoutRunId: null, executionRunId: null }),
    );
    mockIssueService.checkout.mockResolvedValue(afterCheckout);
    mockIssueService.assertCheckoutOwner.mockResolvedValue({ adoptedFromRunId: null });

    const app = await createApp(actor);
    const checkoutRes = await request(app)
      .post(`/api/issues/${issueId}/checkout`)
      .send({ agentId: peerAgentId, expectedStatuses: ["blocked"] });
    expect(checkoutRes.status, JSON.stringify(checkoutRes.body)).toBe(200);

    // Reads after the checkout observe the row it produced.
    mockIssueService.getById.mockResolvedValue(afterCheckout);
    const releaseRes = await request(app).post(`/api/issues/${issueId}/release`).send({});

    expect(releaseRes.status, JSON.stringify(releaseRes.body)).toBe(200);
    expect(mockIssueService.release).toHaveBeenCalledWith(issueId, peerAgentId, actor.runId, { unassign: false });
  });

  it("denies cross-company agents before comment authorization is evaluated", async () => {
    const res = await request(await createApp(peerActor({ companyId: "99999999-9999-4999-8999-999999999999" })))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "Wrong company." });

    // Cross-tenant requests return 404 (not 403) so the response is
    // indistinguishable from a nonexistent issue — no existence oracle.
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body.error).toBe("Issue not found");
    expect(mockAccessService.decide).not.toHaveBeenCalledWith(expect.objectContaining({ action: "issue:comment" }));
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  it("rejects the checked-out owner without a run id on attachment upload (401)", async () => {
    // Regression: an agent-authenticated client (e.g. the CLI's attachment:upload)
    // that fails to send X-Paperclip-Run-Id must be rejected — mutating your own
    // in-progress checkout requires proving run ownership.
    const app = await createApp({
      type: "agent",
      agentId: ownerAgentId,
      companyId,
      source: "agent_key",
      // intentionally no runId
    });

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues/${issueId}/attachments`)
      .attach("file", Buffer.from("report"), { filename: "report.html", contentType: "text/html" });

    expect(res.status, JSON.stringify(res.body)).toBe(401);
    expect(res.body.error).toBe("Agent run id required");
    expect(mockStorageService.putFile).not.toHaveBeenCalled();
  });

  it("allows the checked-out owner with the matching run id to patch and update documents", async () => {
    const app = await createApp(ownerActor());

    await request(app).patch(`/api/issues/${issueId}`).send({ title: "Updated" }).expect(200);
    await request(app)
      .put(`/api/issues/${issueId}/documents/plan`)
      .send({ format: "markdown", body: "# updated" })
      .expect(200);

    expect(mockIssueService.assertCheckoutOwner).toHaveBeenCalledWith(issueId, ownerAgentId, ownerRunId);
    expect(mockIssueService.update).toHaveBeenCalled();
    expect(mockDocumentService.upsertIssueDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        issueId,
        key: "plan",
        createdByAgentId: ownerAgentId,
        createdByRunId: ownerRunId,
        lockedDocumentStrategy: "create_new_document",
      }),
    );
  });

  it("allows the assignee to append evidence comments from a different sweep run", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:comment" || input.action === "issue:read",
      action: input.action,
      reason: "allow_test_default",
      explanation: "Allowed by same-assignee comment regression test.",
    }));
    const app = await createApp(ownerActorFromSweepRun());
    const { HttpError } = await vi.importActual<typeof import("../errors.js")>("../errors.js");
    const runLockError = new HttpError(409, "Issue run ownership conflict");
    mockIssueService.assertCheckoutOwner.mockRejectedValue(runLockError);

    const res = await request(app)
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "recurrence evidence" });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      issueId,
      "recurrence evidence",
      expect.objectContaining({ agentId: ownerAgentId, runId: "88888888-8888-4888-8888-888888888888" }),
      expect.any(Object),
      // PEN-5682: a fifth argument — the transaction handle — because an
      // eligible unkeyed comment and its effect intents now commit together.
      // `toHaveBeenCalledWith` is exact on arity, so it has to be named; the
      // first four are unchanged, which is the part this assertion is for.
      expect.objectContaining({ insert: expect.any(Function) }),
    );
  });

  it("requires an agent run id before bypassing checkout ownership for same-assignee comments", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:comment" || input.action === "issue:read",
      action: input.action,
      reason: "allow_test_default",
      explanation: "Allowed by same-assignee comment regression test.",
    }));
    const app = await createApp({ ...ownerActor(), runId: undefined });

    const res = await request(app)
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "unaudited evidence" });

    expect(res.status, JSON.stringify(res.body)).toBe(401);
    expect(res.body.error).toBe("Agent run id required");
    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  it("records the missing-run-id comment denial so the assignee's own content stays recoverable", async () => {
    // This denial fires only when the issue is in_progress AND assigned to the
    // actor, so it is an authenticated agent commenting on its own active issue.
    // It used to share a branch with `agent_auth_required` — which genuinely
    // cannot be recorded, having no agentId to attribute — and so responded 401
    // and dropped the body. A dropped 401 loses the comment exactly the way a
    // dropped 403 does, and this is the payload most worth keeping.
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:comment" || input.action === "issue:read",
      action: input.action,
      reason: "allow_test_default",
      explanation: "Allowed by missing-run-id recording regression test.",
    }));
    const app = await createApp({ ...ownerActor(), runId: undefined });

    const res = await request(app)
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "diagnosis worth preserving" });

    expect(res.status, JSON.stringify(res.body)).toBe(401);
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    const denied = mockLogActivity.mock.calls
      .map(([, entry]) => entry as {
        action?: string;
        runId?: string | null;
        details?: { attemptedAction?: string; reason?: string; responseStatus?: number; payload?: unknown };
      })
      .filter((entry) => entry.action === "issue_write_denied");
    expect(denied, "the 401 comment denial must leave a recovery record").toHaveLength(1);
    expect(denied[0].details).toMatchObject({
      attemptedAction: "issue:comment",
      reason: "deny_missing_run_id",
      responseStatus: 401,
    });
    expect(denied[0].runId, "no run id is exactly why this denied").toBeNull();
    expect(JSON.stringify(denied[0].details?.payload)).toContain("diagnosis worth preserving");
  });

  it("still enforces checkout run ownership for same-assignee state mutations", async () => {
    const app = await createApp(ownerActorFromSweepRun());
    const { HttpError } = await vi.importActual<typeof import("../errors.js")>("../errors.js");
    const runLockError = new HttpError(409, "Issue run ownership conflict");
    mockIssueService.assertCheckoutOwner.mockRejectedValue(runLockError);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Unsafe sweep update" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error).toBe("Issue run ownership conflict");
    expect(mockIssueService.assertCheckoutOwner).toHaveBeenCalledWith(
      issueId,
      ownerAgentId,
      "88888888-8888-4888-8888-888888888888",
    );
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("stores the authenticated agent run id when creating work products", async () => {
    const app = await createApp(ownerActor());

    await request(app).post(`/api/issues/${issueId}/work-products`).send({
      type: "artifact",
      provider: "test",
      title: "Artifact",
    }).expect(201);

    expect(mockWorkProductService.createForIssue).toHaveBeenCalledWith(
      issueId,
      companyId,
      expect.objectContaining({ createdByRunId: ownerRunId }),
    );
  });

  it("rejects agent-created work products with a forged run id", async () => {
    const app = await createApp(ownerActor());

    const res = await request(app).post(`/api/issues/${issueId}/work-products`).send({
      type: "artifact",
      provider: "test",
      title: "Artifact",
      createdByRunId: "66666666-6666-4666-8666-666666666666",
    });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("createdByRunId must match the authenticated agent run");
    expect(mockWorkProductService.createForIssue).not.toHaveBeenCalled();
  });

  it("rejects work product updates with a forged agent run id", async () => {
    const app = await createApp(ownerActor());

    const res = await request(app).patch("/api/work-products/product-1").send({
      createdByRunId: "66666666-6666-4666-8666-666666666666",
    });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("createdByRunId must match the authenticated agent run");
    expect(mockWorkProductService.update).not.toHaveBeenCalled();
  });

  it("rejects board-created work products with a foreign-company run id", async () => {
    const app = await createApp(
      boardActor(),
      createRunContextDb({}, [{
        id: "66666666-6666-4666-8666-666666666666",
        companyId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        agentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        agentCompanyId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        contextSnapshot: {},
      }]),
    );

    const res = await request(app).post(`/api/issues/${issueId}/work-products`).send({
      type: "artifact",
      provider: "test",
      title: "Artifact",
      createdByRunId: "66666666-6666-4666-8666-666666666666",
    });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("createdByRunId is not valid for this company");
    expect(mockWorkProductService.createForIssue).not.toHaveBeenCalled();
  });

  it.each([
    [
      "work product create",
      (app: express.Express) =>
        request(app).post(`/api/issues/${issueId}/work-products`).send({
          type: "artifact",
          provider: "test",
          title: "Artifact",
        }),
      "Cheap status-only recovery runs cannot update issue documents",
    ],
    [
      "work product update",
      (app: express.Express) => request(app).patch("/api/work-products/product-1").send({ title: "Blocked" }),
      "Cheap status-only recovery runs cannot update issue documents",
    ],
    [
      "work product delete",
      (app: express.Express) => request(app).delete("/api/work-products/product-1"),
      "Cheap status-only recovery runs cannot update issue documents",
    ],
    [
      "low-trust promotion",
      (app: express.Express) =>
        request(app).post(`/api/issues/${issueId}/low-trust/promotions`).send({
          sourceArtifactKind: "comment",
          sourceArtifactId: recoveryActionId,
          title: "Promoted artifact",
          summary: "Sanitized output",
        }),
      "Cheap status-only recovery runs cannot update issue documents",
    ],
    [
      "attachment upload",
      (app: express.Express) =>
        request(app)
          .post(`/api/companies/${companyId}/issues/${issueId}/attachments`)
          .attach("file", Buffer.from("report"), { filename: "report.txt", contentType: "text/plain" }),
      "Cheap status-only recovery runs cannot update issue documents",
    ],
    [
      "attachment delete",
      (app: express.Express) => request(app).delete("/api/attachments/attachment-1"),
      "Cheap status-only recovery runs cannot update issue documents",
    ],
    [
      "issue approval link",
      (app: express.Express) =>
        request(app).post(`/api/issues/${issueId}/approvals`).send({
          approvalId: "88888888-8888-4888-8888-888888888888",
        }),
      "Cheap status-only recovery runs cannot link or unlink approvals",
    ],
    [
      "issue approval unlink",
      (app: express.Express) =>
        request(app).delete(`/api/issues/${issueId}/approvals/88888888-8888-4888-8888-888888888888`),
      "Cheap status-only recovery runs cannot link or unlink approvals",
    ],
  ])("blocks cheap status-only recovery runs from %s", async (_name, sendRequest, expectedError) => {
    const app = await createApp(
      ownerActor(),
      createRunContextDb({
        modelProfile: "cheap",
        recoveryIntent: "status_only",
        allowDeliverableWork: false,
        allowDocumentUpdates: false,
        resumeRequiresNormalModel: true,
      }),
    );

    const res = await sendRequest(app);

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain(expectedError);
    // BLO-24699: the approval *attach* route no longer runs
    // `assertAgentIssueMutationAllowed`, so it no longer probes checkout ownership —
    // it decides through the side-effect-free
    // `evaluateAgentIssueApprovalLinkAuthorization` shared with approval create, and
    // holding the run-level checkout lock is bookkeeping about who is *executing* an
    // issue rather than who may annotate it. Asserted positively rather than skipped,
    // so a reintroduced lock probe fails here. Every other case in this table —
    // including approval *unlink*, which deliberately kept the old pair — still
    // probes ownership, and the cheap/status-only refusal itself is unchanged for
    // all of them.
    if (_name === "issue approval link") {
      expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    } else {
      expect(mockIssueService.assertCheckoutOwner).toHaveBeenCalledWith(issueId, ownerAgentId, ownerRunId);
    }
    expect(mockWorkProductService.createForIssue).not.toHaveBeenCalled();
    expect(mockWorkProductService.update).not.toHaveBeenCalled();
    expect(mockWorkProductService.remove).not.toHaveBeenCalled();
    expect(mockStorageService.putFile).not.toHaveBeenCalled();
    expect(mockStorageService.deleteObject).not.toHaveBeenCalled();
    expect(mockIssueService.removeAttachment).not.toHaveBeenCalled();
    expect(mockIssueApprovalService.link).not.toHaveBeenCalled();
    expect(mockIssueApprovalService.unlink).not.toHaveBeenCalled();
  });

  // ─── BLO-32774: a guarded run may not buy itself an unguarded one ──────────
  //
  // The residual left open by BLO-32634 / #1718. A monitor fire declares
  // `normal_model`, so `mergeCoalescedContextSnapshot` correctly drops the
  // recovery guard for it — otherwise the fire could not perform the write it
  // was armed for. The hole was *who may schedule that fire*: on a
  // `stranded_assigned_issue` recovery the guarded agent IS the assignee, so it
  // sailed through the assignee early-return and could arm a monitor on its own
  // issue, collecting an unguarded normal-model run while its recovery action
  // stayed `active` and un-dispositioned.
  const statusOnlyRecoveryContext = {
    modelProfile: "cheap",
    recoveryIntent: "status_only",
    allowDeliverableWork: false,
    allowDocumentUpdates: false,
    resumeRequiresNormalModel: true,
    // BLO-34683: every status-only dispatch site stamps `issueId` (audited across
    // `recovery/service.ts`, `heartbeat.ts`, `run-liveness-continuations.ts`,
    // `productivity-review.ts`; the three `retryContextSnapshot` sites inherit it
    // by spreading the prior snapshot). It is here because the gate now reads the
    // RUN's own scope, and an absent one fails closed — so without this line every
    // refusal below would pass on the missing-scope branch rather than on the
    // containment it means to assert, which is the "cannot fail" defect twice over.
    issueId,
  };

  // The route reads only whether the returned Map is non-empty; it never inspects
  // `.status`. So a mock that returns a canned Map makes `escalated` behaviourally
  // identical to `active`, and deleting "escalated" from ACTIVE_RECOVERY_ACTION_STATUSES
  // leaves the suite green — the property the escalated case exists to pin lives in
  // that constant's `inArray`, which a canned mock bypasses entirely. Mirroring the
  // real query here, driven off the real constant, is what gives it a failing mutation.
  const containedBy = (...actions: Record<string, unknown>[]) => {
    mockIssueRecoveryActionService.listActiveForIssues.mockImplementation((async (
      _companyId: string,
      ids: string[],
    ) => new Map(
      actions
        .filter((action) => (ACTIVE_RECOVERY_ACTION_STATUSES as readonly string[])
          .includes(action.status as string))
        .filter((action) => ids.includes(action.sourceIssueId as string))
        .map((action) => [action.sourceIssueId as string, action]),
    )) as never);
  };

  // The gate sits *below* the `runtime:manage` decision, and the suite default
  // denies that action. Without this the route would 403 before ever reaching
  // the run-class check, and every assertion below would pass for the wrong
  // reason — fatal for the pairing, whose entire job is to show the refusal is
  // keyed on run class and on nothing else.
  // `company_scope:read` is here for the *creation* case only: a parentless
  // agent-authored create is refused by the low-trust boundary check at
  // `issues.ts:10324` long before the monitor gate runs. Without it that test
  // passes on a 403 raised for an entirely different reason.
  const decideWithRuntimeManage = async (input: { action: string }) => ({
    allowed: input.action === "runtime:manage"
      || input.action === "issue:read"
      || input.action === "issue:mutate"
      || input.action === "company_scope:read"
      || input.action === "tasks:assign",
    action: input.action,
    reason: input.action === "runtime:manage" ? "allow_explicit_grant" : "allow_company_agent",
    explanation: "Allowed by test runtime grant.",
  });

  const armMonitorPatch = (app: express.Express, notes: string) =>
    request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        executionPolicy: {
          monitor: { nextCheckAt: "2026-09-20T00:00:00.000Z", notes, scheduledBy: "assignee" },
        },
      });

  it("refuses a status-only recovery run arming a monitor on its own issue", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", executionPolicy: null }));
    mockAccessService.decide.mockImplementation(decideWithRuntimeManage);
    // BLO-34683: the containment this guard exists to hold. Without an active
    // action there is nothing to escape from, and the suite default is empty —
    // so this line is load-bearing, not scene-setting. Reverting the
    // recovery-action arm of the predicate is what this case must catch.
    containedBy(makeRecoveryAction({ status: "active" }));
    const app = await createApp(ownerActor(), createRunContextDb(statusOnlyRecoveryContext));

    const res = await armMonitorPatch(app, "self-armed by a guarded run");

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    // Discriminating on the message, not the status: the assignee-relation
    // refusal and the `runtime:manage` refusal are also 403 on this route, so
    // the status alone cannot tell us the run-class gate is what fired.
    expect(res.body.error).toContain("Cheap status-only recovery runs cannot arm issue monitors");
    expect(res.body.details).toMatchObject({
      runId: ownerRunId,
      recoveryIntent: "status_only",
      resumeRequiresNormalModel: true,
      // The refused caller must not be told to wait for a normal-model run that
      // this issue's own wake class can never dispatch (BLO-25878).
      normalModelResumeIsAutomatic: false,
    });
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue_write_denied",
        entityId: issueId,
        details: expect.objectContaining({ reason: "deny_status_only_recovery_monitor_arm" }),
      }),
      expect.anything(),
    );
  });

  // BLO-34683. The paired half of the containment case directly above: same
  // actor, same request body, same status-only run class — the ONLY difference
  // is that no recovery action is active. It must be allowed, because the
  // monitor-CLEAR path stamps its own repair wake status-only, so refusing here
  // means the one run dispatched to restore a cleared monitor is the one run
  // barred from restoring it. Observed live on BLO-19124, which has never held
  // a recovery action.
  //
  // The two cases must DISAGREE for the suite to pass, so reverting the guard
  // change alone turns this red while the case above stays green.
  it("lets a status-only recovery run arm a monitor when no recovery action is active", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", executionPolicy: null }));
    mockAccessService.decide.mockImplementation(decideWithRuntimeManage);
    mockIssueRecoveryActionService.listActiveForIssues.mockResolvedValue(new Map() as never);
    const app = await createApp(ownerActor(), createRunContextDb({
      ...statusOnlyRecoveryContext,
      // The real shape of the wake this bug was found on (`heartbeat.ts`,
      // `issue_monitor_recovery`), so the case exercises the stamped context
      // rather than a hand-made one.
      issueId,
      source: "issue.monitor.recovery",
      wakeReason: "issue_monitor_recovery",
      clearReason: "max_attempts_exhausted",
    }));

    const res = await armMonitorPatch(app, "re-armed by the monitor-recovery wake");

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueRecoveryActionService.listActiveForIssues).toHaveBeenCalledWith(companyId, [issueId]);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        executionPolicy: expect.objectContaining({
          monitor: expect.objectContaining({ notes: "re-armed by the monitor-recovery wake" }),
        }),
      }),
    );
    // AC3: nothing may hand this run an exit that names an object the issue
    // does not have. The strongest form of that is raising no 403 at all.
    expect(mockLogActivity).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        details: expect.objectContaining({ reason: "deny_status_only_recovery_monitor_arm" }),
      }),
      expect.anything(),
    );
  });

  // BLO-34683. `escalated` is inside ACTIVE_RECOVERY_ACTION_STATUSES, so it
  // still holds containment — an escalated action is exactly the one a contained
  // agent has the most reason to want out of.
  //
  // The mutation that must break this is deleting "escalated" from that constant:
  // `containedBy` filters on the real list, mirroring the `inArray` in
  // `issue-recovery-actions.ts`, so shrinking it makes this arm return an empty
  // Map and the route permit. Asserting the 403 alone would not catch that,
  // because the route never reads `.status`.
  it("still refuses a status-only recovery run while the recovery action is escalated", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", executionPolicy: null }));
    mockAccessService.decide.mockImplementation(decideWithRuntimeManage);
    containedBy(makeRecoveryAction({ status: "escalated" }));
    const app = await createApp(ownerActor(), createRunContextDb(statusOnlyRecoveryContext));

    const res = await armMonitorPatch(app, "self-armed while escalated");

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain("Cheap status-only recovery runs cannot arm issue monitors");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  // BLO-34683 review (Critical). Containment is a property of the RUN, not of
  // the row being patched, and this gate runs BEFORE an assignee early-return
  // that carries no run scoping — so probing the target alone would relocate the
  // escape one issue sideways rather than close it. Here the run is contained on
  // its own source issue and patches a DIFFERENT assigned issue holding no
  // action: the third case where the two scopes disagree, which is what the
  // target-only predicate got wrong and what neither case above can see.
  it("refuses a contained status-only run arming a monitor on another issue it is assigned", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", executionPolicy: null }));
    mockAccessService.decide.mockImplementation(decideWithRuntimeManage);
    // Active on the RUN's source issue only. The patched issue is clean, so a
    // target-scoped probe sees nothing and admits the arm.
    containedBy(makeRecoveryAction({ status: "active", sourceIssueId: peerIssueId }));
    const app = await createApp(ownerActor(), createRunContextDb({
      ...statusOnlyRecoveryContext,
      issueId: peerIssueId,
    }));

    const res = await armMonitorPatch(app, "armed sideways from a contained run");

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain("Cheap status-only recovery runs cannot arm issue monitors");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    // Both scopes must reach the query, or the refusal above is the right answer
    // reached for the wrong reason.
    expect(mockIssueRecoveryActionService.listActiveForIssues)
      .toHaveBeenCalledWith(companyId, [issueId, peerIssueId]);
  });

  // BLO-34683 review (Critical), the fail-closed half. An unresolvable run scope
  // is not evidence of no containment, so it refuses exactly as a null issue id
  // does on the create path. Relative to the unconditional refusal this gate
  // replaces that is no loss: permission only ever widens for a run provably
  // uncontained on BOTH sides.
  it("refuses a status-only run whose own context carries no issue scope", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", executionPolicy: null }));
    mockAccessService.decide.mockImplementation(decideWithRuntimeManage);
    containedBy();
    const app = await createApp(ownerActor(), createRunContextDb({
      ...statusOnlyRecoveryContext,
      issueId: undefined,
    }));

    const res = await armMonitorPatch(app, "armed from an unscoped run");

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(mockIssueService.update).not.toHaveBeenCalled();
    // No query at all: with the scope unresolvable there is nothing to ask.
    expect(mockIssueRecoveryActionService.listActiveForIssues).not.toHaveBeenCalled();
  });

  // BLO-34683 review (Critical), the shape the system ACTUALLY dispatches. The
  // case above sets `contextSnapshot.issueId` to the action-bearing issue, and
  // no status-only site that carries an action produces that: the wake stamps
  // `issueId: recovery.id` and `sourceIssueId: input.issue.id` side by side
  // (`recovery/service.ts`, `stranded_assigned_issue` + both stale-run
  // evaluation sites), while `upsertSourceScoped` keys the action on the SOURCE
  // issue and `listActiveForIssues` filters on that column. So `recovery.id` is
  // an id nothing is ever active on.
  //
  // This is the mutation the `sourceIssueId` read must fail: drop it and the
  // scopes become [patched, recoveryIssueId], the query returns empty, and the
  // route permits the sideways arm for the exact class the gate is written
  // about. The case above cannot see that — its run scope IS the action-bearing
  // issue, so it stays green either way.
  it("refuses a contained run whose context issue id is the recovery issue, not the action-bearing one", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", executionPolicy: null }));
    mockAccessService.decide.mockImplementation(decideWithRuntimeManage);
    containedBy(makeRecoveryAction({ status: "active", sourceIssueId: peerIssueId }));
    const app = await createApp(ownerActor(), createRunContextDb({
      ...statusOnlyRecoveryContext,
      // The two fields DISAGREE, which is the live shape and the reason an
      // `issueId`-only probe was the wrong question.
      issueId: recoveryIssueId,
      sourceIssueId: peerIssueId,
      wakeReason: "issue_assigned",
      source: "recovery.stranded_assigned_issue",
    }));

    const res = await armMonitorPatch(app, "armed from a stranded-recovery run");

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain("Cheap status-only recovery runs cannot arm issue monitors");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    // All three ids must reach the query. Asserting the 403 alone would pass on
    // a probe that happened to refuse for another reason.
    expect(mockIssueRecoveryActionService.listActiveForIssues)
      .toHaveBeenCalledWith(companyId, [issueId, recoveryIssueId, peerIssueId]);
    // AC3 / Important: the refused run is told WHICH row is containing it. The
    // patched issue holds no action, so a payload carrying only `issueId` names
    // the one row where the stated exit cannot be taken.
    expect(res.body.details.containingIssueIds).toEqual([peerIssueId]);
    expect(res.body.details.resumeGuidance).toContain(peerIssueId);
  });

  // BLO-34683 review (Suggestion 2). The mirror of the cross-issue case: here
  // the PATCHED row holds the action and the run's own scope is clean. Without
  // it, dropping `issue.id` from the `scopes` array breaks nothing — every other
  // case in this block is carried by a run-scope id, so the target arm would
  // have no mutation that turns it red.
  it("refuses a status-only run arming a monitor on a target issue that holds the action", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", executionPolicy: null }));
    mockAccessService.decide.mockImplementation(decideWithRuntimeManage);
    // Active on the patched issue only.
    containedBy(makeRecoveryAction({ status: "active", sourceIssueId: issueId }));
    const app = await createApp(ownerActor(), createRunContextDb({
      ...statusOnlyRecoveryContext,
      issueId: peerIssueId,
    }));

    const res = await armMonitorPatch(app, "armed on the contained target");

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain("Cheap status-only recovery runs cannot arm issue monitors");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(res.body.details.containingIssueIds).toEqual([issueId]);
  });

  // BLO-34683 review (Important). The fail-closed branch must not be served the
  // contained branch's text: there is no action to dispose of, so "record a
  // disposition to clear it" would name an object that does not exist — the
  // defect this PR fixes, re-emitted at the gate that fixes it. Pinned on the
  // empty id list rather than on prose, so rewording the string cannot silently
  // merge the two branches back together.
  it("does not offer a disposition exit when the refusal was an unresolvable scope", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", executionPolicy: null }));
    mockAccessService.decide.mockImplementation(decideWithRuntimeManage);
    containedBy();
    const app = await createApp(ownerActor(), createRunContextDb({
      ...statusOnlyRecoveryContext,
      issueId: undefined,
    }));

    const res = await armMonitorPatch(app, "armed from an unscoped run");

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.details.containingIssueIds).toEqual([]);
    expect(res.body.details.resumeGuidance).toContain("Containment could not be resolved");
    expect(res.body.details.normalModelResumeIsAutomatic).toBe(false);
  });

  // The paired half, and the half that makes this a fix rather than a blanket
  // refusal that would re-strand BLO-32634. Same issue, same actor, same
  // request body — only the run class differs, so a regression that over-blocks
  // shows up here rather than silently removing a wake path people depend on.
  it("still lets a normal-model run arm a monitor on the same issue", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", executionPolicy: null }));
    mockAccessService.decide.mockImplementation(decideWithRuntimeManage);
    const app = await createApp(ownerActor(), createRunContextDb({}));

    const res = await armMonitorPatch(app, "armed by a normal-model run");

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        executionPolicy: expect.objectContaining({
          monitor: expect.objectContaining({ notes: "armed by a normal-model run" }),
        }),
      }),
    );
  });

  // `monitorChanged` on PATCH is a policy *diff*, so it is true for clears as
  // well as arms. Refusing a clear would over-block: it removes a wake path
  // rather than buying an unguarded run, and tidying a stale monitor is exactly
  // the disposition work a status-only run exists to do.
  it("still lets a status-only recovery run clear a monitor", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_progress",
      executionPolicy: { monitor: { nextCheckAt: "2026-09-20T00:00:00.000Z", scheduledBy: "assignee" } },
    }));
    mockAccessService.decide.mockImplementation(decideWithRuntimeManage);
    const app = await createApp(ownerActor(), createRunContextDb(statusOnlyRecoveryContext));

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: {} });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  // BLO-18816 review, Important 1. The same rule has to hold on the dedicated
  // clear route, and it does not come for free: `assertCanManageIssueMonitor`'s
  // `monitorArmed` option defaults to "treat as arming" (fail-closed), so a
  // route that passes no options at all runs the arming refusal on its clears.
  // The actor class that meets a wedged monitor most often is precisely the
  // cheap status-only recovery run, and the MCP tool tells it this call is the
  // only reliable exit — so refusing it here reinstates the strand the route
  // exists to end.
  it("still lets a status-only recovery run clear a monitor through the dedicated route", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_progress",
      executionPolicy: { monitor: { nextCheckAt: "2026-09-20T00:00:00.000Z", scheduledBy: "assignee" } },
    }));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue({ status: "in_progress" }),
      ...patch,
    }));
    mockAccessService.decide.mockImplementation(decideWithRuntimeManage);
    containedBy(makeRecoveryAction({ status: "active" }));
    const app = await createApp(ownerActor(), createRunContextDb(statusOnlyRecoveryContext));

    const res = await request(app).delete(`/api/issues/${issueId}/monitor`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  // The mutation that case above cannot catch on its own: `monitorArmed: false`
  // unconditionally would make it pass while opening the arm. The new route's
  // arming half must still refuse a contained run exactly as the legacy PATCH
  // does.
  it("still refuses a status-only recovery run arming a monitor through the dedicated route", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", executionPolicy: null }));
    mockAccessService.decide.mockImplementation(decideWithRuntimeManage);
    containedBy(makeRecoveryAction({ status: "active" }));
    const app = await createApp(ownerActor(), createRunContextDb(statusOnlyRecoveryContext));

    const res = await request(app)
      .patch(`/api/issues/${issueId}/monitor`)
      .send({ nextCheckAt: "2026-09-20T00:00:00.000Z", notes: "self-armed", scheduledBy: "assignee" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain("Cheap status-only recovery runs cannot arm issue monitors");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });
  // pass a *synthetic* issue built from the request body, so the assignee
  // comparison runs against a name the caller supplies rather than persisted
  // state. A status-only run can therefore reach the gate on a brand-new issue
  // simply by naming itself assignee. No audit row is possible here — the issue
  // id is minted after the gate runs — but the refusal is not optional.
  it("refuses a status-only recovery run arming a monitor on an issue it creates", async () => {
    mockAccessService.decide.mockImplementation(decideWithRuntimeManage);
    // The create route resolves the assignee reference (`issues.ts:10340`)
    // before it reaches the monitor gate; without this the request 404s on
    // "Agent not found" and never exercises the refusal.
    mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: makeAgent(ownerAgentId) });
    const app = await createApp(ownerActor(), createRunContextDb(statusOnlyRecoveryContext));

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        title: "self-armed at creation",
        assigneeAgentId: ownerAgentId,
        executionPolicy: {
          monitor: { nextCheckAt: "2026-09-20T00:00:00.000Z", scheduledBy: "assignee" },
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain("Cheap status-only recovery runs cannot arm issue monitors");
    expect(res.body.details).toMatchObject({ issueId: null });
    expect(mockIssueService.create).not.toHaveBeenCalled();
  });

  // BLO-23197: the refusal has to leave a durable mark, or the
  // successful-run-handoff detector has nothing to escalate on and queues
  // another status-only wake into the identical 403.
  it("stamps the run when a status-only recovery run is refused an issue-document write", async () => {
    const routeDb = createRunContextDb({
      modelProfile: "cheap",
      recoveryIntent: "status_only",
      allowDeliverableWork: false,
      allowDocumentUpdates: false,
      resumeRequiresNormalModel: true,
    });
    const app = await createApp(ownerActor(), routeDb);

    const res = await request(app)
      .put(`/api/issues/${issueId}/documents/plan`)
      .send({ format: "markdown", body: "# refused" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain("Cheap status-only recovery runs cannot update issue documents");
    expect(res.body.details).toMatchObject({ resumeRequiresNormalModel: true });
    expect(mockDocumentService.upsertIssueDocument).not.toHaveBeenCalled();

    const stamps = routeDb.runUpdates.filter((values) => "statusOnlyDocumentWriteRefusedAt" in values);
    expect(stamps).toHaveLength(1);
    expect(stamps[0]!.statusOnlyDocumentWriteRefusedAt).toBeInstanceOf(Date);
  });

  // The reason this signal lives on the run row rather than in the denied-write
  // activity log the sibling guards use: that log is capped at
  // DENIED_ISSUE_WRITE_AGGREGATE_MAX_RECORDS = 5 per (company, actor, issue) and
  // also repeat-deduped, and both bounds drop the record SILENTLY. An escalation
  // keyed on it would go quiet exactly when an issue is churning through repeated
  // denials — the load that produces the deadlock — while still passing the
  // single-refusal test above. This asserts the replacement has no such bound.
  it("keeps stamping the run across repeated document refusals, past the denied-write aggregate cap", async () => {
    const routeDb = createRunContextDb({
      modelProfile: "cheap",
      recoveryIntent: "status_only",
      allowDeliverableWork: false,
      allowDocumentUpdates: false,
      resumeRequiresNormalModel: true,
    });
    const app = await createApp(ownerActor(), routeDb);

    const attempts = 8;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      await request(app)
        .put(`/api/issues/${issueId}/documents/plan`)
        .send({ format: "markdown", body: `# refused ${attempt}` })
        .expect(403);
    }

    const stamps = routeDb.runUpdates.filter((values) => "statusOnlyDocumentWriteRefusedAt" in values);
    expect(stamps).toHaveLength(attempts);
  });

  // Scoped to documents on purpose. `planning_only` — the lane the detector
  // escalates to — permits document updates but still bars deliverables and
  // annotations, so stamping a refused deliverable write would escalate onto a
  // lane that still cannot perform it. Those need a full normal-model run.
  it.each([
    [
      "work product create",
      (app: express.Express) =>
        request(app).post(`/api/issues/${issueId}/work-products`).send({
          type: "artifact",
          provider: "test",
          title: "Artifact",
        }),
    ],
    [
      "annotation thread creation",
      (app: express.Express) => request(app)
        .post(`/api/issues/${issueId}/documents/plan/annotations`)
        .send({
          baseRevisionId: "88888888-8888-4888-8888-888888888888",
          baseRevisionNumber: 1,
          selector: {
            quote: { exact: "selected", prefix: "", suffix: "" },
            position: { normalizedStart: 0, normalizedEnd: 8, markdownStart: 0, markdownEnd: 8 },
          },
          body: "Review this",
        }),
    ],
  ])("does not stamp a document refusal when the refused write was %s", async (_name, sendRequest) => {
    const routeDb = createRunContextDb({
      modelProfile: "cheap",
      recoveryIntent: "status_only",
      allowDeliverableWork: false,
      allowDocumentUpdates: false,
      resumeRequiresNormalModel: true,
    });
    const app = await createApp(ownerActor(), routeDb);

    await sendRequest(app).expect(403);

    expect(routeDb.runUpdates.filter((values) => "statusOnlyDocumentWriteRefusedAt" in values)).toEqual([]);
  });

  // The 403 is this guard's contract and must survive a failing stamp: losing
  // the refusal to a 500 would be a strictly worse outcome than losing the
  // escalation signal.
  it("still refuses the write when stamping the run fails", async () => {
    const routeDb = createRunContextDb({
      modelProfile: "cheap",
      recoveryIntent: "status_only",
      allowDeliverableWork: false,
      allowDocumentUpdates: false,
      resumeRequiresNormalModel: true,
    });
    routeDb.update = vi.fn(() => {
      throw new Error("heartbeat_runs update failed");
    }) as unknown as typeof routeDb.update;
    const app = await createApp(ownerActor(), routeDb);

    const res = await request(app)
      .put(`/api/issues/${issueId}/documents/plan`)
      .send({ format: "markdown", body: "# refused" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain("Cheap status-only recovery runs cannot update issue documents");
    expect(mockDocumentService.upsertIssueDocument).not.toHaveBeenCalled();
  });

  it("allows planning-only recovery to update its issue document but blocks implementation artifacts", async () => {
    const app = await createApp(
      ownerActor(),
      createRunContextDb({
        recoveryIntent: "planning_only",
        allowDeliverableWork: false,
        allowDocumentUpdates: true,
        resumeRequiresNormalModel: false,
      }),
    );

    await request(app)
      .put(`/api/issues/${issueId}/documents/plan`)
      .send({ format: "markdown", body: "# bounded plan update" })
      .expect(200);
    const artifactRes = await request(app).post(`/api/issues/${issueId}/work-products`).send({
      type: "artifact",
      provider: "test",
      title: "Implementation artifact",
    });

    expect(artifactRes.status, JSON.stringify(artifactRes.body)).toBe(403);
    expect(artifactRes.body.error).toContain("Planning-only recovery runs can update issue documents");
    expect(mockDocumentService.upsertIssueDocument).toHaveBeenCalled();
    expect(mockWorkProductService.createForIssue).not.toHaveBeenCalled();
  });

  it.each([
    [
      "annotation thread creation",
      (app: express.Express) => request(app)
        .post(`/api/issues/${issueId}/documents/plan/annotations`)
        .send({
          baseRevisionId: "88888888-8888-4888-8888-888888888888",
          baseRevisionNumber: 1,
          selector: {
            quote: { exact: "selected", prefix: "", suffix: "" },
            position: { normalizedStart: 0, normalizedEnd: 8, markdownStart: 0, markdownEnd: 8 },
          },
          body: "Review this",
        }),
    ],
    [
      "annotation comment creation",
      (app: express.Express) => request(app)
        .post(`/api/issues/${issueId}/documents/plan/annotations/88888888-8888-4888-8888-888888888888/comments`)
        .send({ body: "Review reply" }),
    ],
    [
      "annotation thread update",
      (app: express.Express) => request(app)
        .patch(`/api/issues/${issueId}/documents/plan/annotations/88888888-8888-4888-8888-888888888888`)
        .send({ status: "resolved" }),
    ],
  ])("blocks planning-only recovery from %s", async (_name, sendRequest) => {
    const app = await createApp(
      ownerActor(),
      createRunContextDb({
        recoveryIntent: "planning_only",
        allowDeliverableWork: false,
        allowDocumentUpdates: true,
        resumeRequiresNormalModel: false,
      }),
    );

    const res = await sendRequest(app);

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain("cannot create or modify annotations");
    expect(mockDocumentAnnotationService.createThread).not.toHaveBeenCalled();
    expect(mockDocumentAnnotationService.addComment).not.toHaveBeenCalled();
    expect(mockDocumentAnnotationService.updateThread).not.toHaveBeenCalled();
  });

  it("blocks planning-only recovery from linking approvals", async () => {
    const app = await createApp(
      ownerActor(),
      createRunContextDb({
        recoveryIntent: "planning_only",
        allowDeliverableWork: false,
        allowDocumentUpdates: true,
        resumeRequiresNormalModel: false,
      }),
    );

    const res = await request(app).post(`/api/issues/${issueId}/approvals`).send({
      approvalId: "88888888-8888-4888-8888-888888888888",
    });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain("Planning-only recovery runs cannot link or unlink approvals");
    expect(mockIssueApprovalService.link).not.toHaveBeenCalled();
  });

  // Ally review, PR #1271: a creator/manager-chain refusal carries the grant's
  // *allow* reason, which `deniedBoundaryReason` maps to its `deny_missing_grant`
  // fallback. Without `boundaryReason` the row claimed the actor held no grant when
  // it held a comment-only one, and nothing on the row recovered the truth.
  it("records the verbatim grant reason when refusing a manager-chain approval link", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action !== "tasks:manage_active_checkouts",
      action: input.action,
      reason:
        input.action === "issue:mutate"
          ? "allow_manager_chain"
          : input.action === "tasks:manage_active_checkouts"
          ? "deny_missing_grant"
          : "allow_explicit_grant",
      explanation: "Manager-chain test boundary.",
    }));
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "todo" }));

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/approvals`)
      .send({ approvalId: "88888888-8888-4888-8888-888888888888" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.details.reason).toBe("allow_manager_chain");
    expect(mockIssueApprovalService.link).not.toHaveBeenCalled();
    const call = mockLogActivity.mock.calls.find(
      ([, entry]) => (entry as { action?: string }).action === "issue_write_denied",
    );
    expect(call, "expected an issue_write_denied record for the manager-chain refusal").toBeTruthy();
    expect((call![1] as { details: Record<string, unknown> }).details).toMatchObject({
      attemptedAction: "issue:mutate",
      reason: "deny_missing_grant",
      boundaryReason: "allow_manager_chain",
      responseStatus: 403,
    });
  });

  it.each([
    [
      "issue create",
      (app: express.Express) =>
        request(app).post(`/api/companies/${companyId}/issues`).send({
          title: "Downstream source work",
          assigneeAdapterOverrides: { modelProfile: "cheap" },
        }),
      "Low-trust agents must create child issues inside their assigned boundary",
    ],
    [
      "child issue create",
      (app: express.Express) =>
        request(app).post(`/api/issues/${issueId}/children`).send({
          title: "Downstream child source work",
          assigneeAdapterOverrides: { modelProfile: "cheap" },
        }),
      "cannot assign downstream issue work to the cheap model profile",
    ],
    [
      "issue update",
      (app: express.Express) =>
        request(app).patch(`/api/issues/${issueId}`).send({
          assigneeAdapterOverrides: { modelProfile: "cheap" },
        }),
      "cannot assign downstream issue work to the cheap model profile",
    ],
  ])("blocks cheap status-only recovery runs from propagating cheap profile through %s", async (_name, sendRequest, expectedError) => {
    const app = await createApp(
      ownerActor(),
      createRunContextDb({
        modelProfile: "cheap",
        recoveryIntent: "status_only",
        allowDeliverableWork: false,
        allowDocumentUpdates: false,
        resumeRequiresNormalModel: true,
      }),
    );

    const res = await sendRequest(app);

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain(expectedError);
    expect(mockIssueService.create).not.toHaveBeenCalled();
    expect(mockIssueService.createChild).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  // BLO-34683. `STATUS_ONLY_RECOVERY_RESUME_GUIDANCE` ends "take the allowed write named in this
  // response". That is a promise about the PAYLOAD, and of its four sharers this is the only one
  // whose `error` string names no exit — the document gate names the PUT path and both approval
  // gates name `request_board_approval`, so at those three the pointer resolves in prose as well
  // as in `allowedDocumentKey`/`allowedApprovalType`. Here it resolves nowhere unless `details`
  // carries the key, which made the single refusal a run CAN clear within its own lifetime the
  // one sent looking for something absent.
  //
  // Both halves are asserted because either alone is satisfiable while the pair is broken: the
  // clause can point at a key that is missing (the defect), and the key can sit in a payload
  // whose guidance never tells the reader to look for it. Mutation: drop `allowedWrite` from
  // `issues.ts` and the second expect goes red on its own.
  //
  // One route, not all three: the refusal is single-point in
  // `assertCheapRecoveryIssueAssigneeProfileAllowed`, so the payload shape is the same at each.
  it("names the immediately-takeable write in the cheap-profile refusal it promises to name", async () => {
    const app = await createApp(
      ownerActor(),
      createRunContextDb({
        modelProfile: "cheap",
        recoveryIntent: "status_only",
        allowDeliverableWork: false,
        allowDocumentUpdates: false,
        resumeRequiresNormalModel: true,
      }),
    );

    const res = await request(app).patch(`/api/issues/${issueId}`).send({
      assigneeAdapterOverrides: { modelProfile: "cheap" },
    });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.details.resumeGuidance).toContain("the allowed write named in this response");
    // The allowed form is the same write minus the one field
    // `requestsCheapIssueAssigneeModelProfile` tests — not a different endpoint, and not a wait.
    expect(res.body.details.allowedWrite).toContain("assigneeAdapterOverrides.modelProfile");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("records cheap status-only recovery profile PATCH denials with redacted payload", async () => {
    const app = await createApp(
      ownerActor(),
      createRunContextDb({
        modelProfile: "cheap",
        recoveryIntent: "status_only",
        allowDeliverableWork: false,
        allowDocumentUpdates: false,
        resumeRequiresNormalModel: true,
      }),
    );

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        assigneeAdapterOverrides: { modelProfile: "cheap" },
        comment: "Authorization: Bearer sk-cheap-secret-value",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId,
        actorType: "agent",
        actorId: ownerAgentId,
        action: "issue_write_denied",
        entityType: "issue",
        entityId: issueId,
        issueId,
        details: expect.objectContaining({
          attemptedAction: "issue:mutate",
          reason: "deny_cheap_recovery_profile",
          responseStatus: 403,
          quarantined: true,
        }),
      }),
      // Publication must be deferred past commit: `activity.logged` escapes the
      // transaction, so an inline emit would race row visibility and survive a
      // rollback as a phantom event.
      { deferPublish: true },
    );
    const call = mockLogActivity.mock.calls.find(
      ([, entry]) => (entry as { action?: string }).action === "issue_write_denied"
        && (entry as { details?: { reason?: string } }).details?.reason === "deny_cheap_recovery_profile",
    );
    expect(call, "expected an issue_write_denied log entry for cheap profile denial").toBeTruthy();
    const payload = (call![1] as { details: { payload: unknown } }).details.payload;
    const serializedPayload = JSON.stringify(payload);
    expect(serializedPayload).not.toContain("sk-cheap-secret-value");
    expect(serializedPayload).toContain(REDACTED_EVENT_VALUE);
  });

  // Emulates the activity_log rows `hasRecentDeniedIssueWriteLog` reads back,
  // applying the same discriminators its SQL predicate does: a stored row counts
  // as a duplicate only when every value the predicate binds is present. So if
  // the route stops keying on one of them, it stops suppressing here too — which
  // is what makes these regression tests for the dedupe *key* and aggregate
  // bound, not merely for the early-return.
  function cheapRecoveryDedupeHarness(seedRows: Partial<{
    id: string;
    attemptedAction: string;
    reason: string;
    responseStatus: number;
    payloadFingerprint: string;
    createdAt: Date;
  }>[] = [], options: { failAggregateLookup?: boolean } = {}) {
    const recorded: {
      id: string;
      attemptedAction: string;
      reason: string;
      responseStatus: number;
      payloadFingerprint: string;
      createdAt: Date;
    }[] = seedRows.map((row, index) => ({
      id: row.id ?? `seed-denied-write-${index}`,
      attemptedAction: row.attemptedAction ?? "issue:mutate",
      reason: row.reason ?? "deny_cheap_recovery_profile",
      responseStatus: row.responseStatus ?? 403,
      payloadFingerprint: row.payloadFingerprint ?? `seed-payload-fingerprint-${index}`,
      createdAt: row.createdAt ?? new Date(),
    }));
    const lookups: { kind: DeniedWriteLookupKind; params: unknown[] }[] = [];
    mockLogActivity.mockImplementation((async (_db: unknown, entry: unknown) => {
      const typed = entry as { action?: string; details?: Record<string, unknown> };
      if (typed.action === "issue_write_denied" && typed.details) {
        recorded.push({
          id: `recorded-denied-write-${recorded.length}`,
          attemptedAction: String(typed.details.attemptedAction),
          reason: String(typed.details.reason),
          responseStatus: Number(typed.details.responseStatus),
          payloadFingerprint: String(typed.details.payloadFingerprint),
          createdAt: new Date(),
        });
      }
      return undefined;
    }) as never);
    const recentRows = (where: unknown) => {
      const params = collectSqlParams(where);
      const windowStart = params.find((param): param is Date => param instanceof Date) ?? new Date(0);
      return recorded.filter((row) => row.createdAt >= windowStart);
    };
    const deniedWriteLookup: DeniedWriteLookupStub = {
      onLookup: (where, kind) => lookups.push({ kind, params: collectSqlParams(where) }),
      rowsFor: (where, kind) => {
        const params = collectSqlParams(where);
        if (kind === "aggregate") {
          // Models an unhealthy database on the one query that enforces the
          // bound. Recording must drop rather than insert unbounded.
          if (options.failAggregateLookup) throw new Error("simulated aggregate bound lookup failure");
          return recentRows(where).map((row) => ({ deniedWriteId: row.id }));
        }
        const duplicate = recorded.some((row) => params.includes(row.attemptedAction)
          && params.includes(row.reason)
          && params.includes(String(row.responseStatus))
          && params.includes(row.payloadFingerprint)
          && recentRows(where).includes(row));
        return duplicate ? [{ entityId: issueId }] : [];
      },
    };
    const cheapProfile = {
      modelProfile: "cheap",
      recoveryIntent: "status_only",
      allowDeliverableWork: false,
      allowDocumentUpdates: false,
      resumeRequiresNormalModel: true,
    };
    const denyPatch = async (comment: string) => {
      const app = await createApp(
        ownerActor(),
        createRunContextDb(cheapProfile, ownerAgentId, ownerRunId, deniedWriteLookup),
      );
      const res = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAdapterOverrides: { modelProfile: "cheap" }, comment });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      return res;
    };
    return { recorded, lookups, denyPatch };
  }

  it("suppresses an exact repeat denial inside the window but records one whose payload differs", async () => {
    const { recorded, denyPatch } = cheapRecoveryDedupeHarness();

    await denyPatch("first denied diagnosis");
    expect(recorded).toHaveLength(1);

    // Same actor, run, target, action, reason and status, same body: a true
    // repeat, and the only case dedupe should collapse.
    await denyPatch("first denied diagnosis");
    expect(recorded, "an identical repeat must not add a second recovery row").toHaveLength(1);

    // Differing content is different recoverable evidence. AC3 exists to keep
    // the payload, so this must record even though every other key matches.
    await denyPatch("second, materially different diagnosis");
    expect(recorded, "a denial with a different payload must still be recorded").toHaveLength(2);
    expect(recorded[0].payloadFingerprint).not.toBe(recorded[1].payloadFingerprint);
  });

  it("keys the dedupe lookup on every discriminator it records", async () => {
    const { recorded, lookups, denyPatch } = cheapRecoveryDedupeHarness();

    await denyPatch("denied diagnosis");

    expect(recorded).toHaveLength(1);
    const [row] = recorded;
    expect(row.reason).toBe("deny_cheap_recovery_profile");
    expect(row.responseStatus).toBe(403);
    expect(row.payloadFingerprint).toMatch(/^[\w-]{24}$/);

    // The recorded row and the predicate must agree on both key names and
    // values. Comparing them is the only thing that catches a rename on one
    // side: the lookup fails open, so a predicate that silently matches nothing
    // records without bound instead of erroring.
    const exactLookup = lookups.find((lookup) => lookup.kind === "exact");
    expect(exactLookup).toBeTruthy();
    const params = exactLookup!.params;
    expect(params).toContain("attemptedAction");
    expect(params).toContain("reason");
    expect(params).toContain("responseStatus");
    expect(params).toContain("payloadFingerprint");
    expect(params).toContain(row.attemptedAction);
    expect(params).toContain(row.reason);
    expect(params).toContain(String(row.responseStatus));
    expect(params).toContain(row.payloadFingerprint);
    expect(params, "dedupe must be scoped to the acting run").toContain(ownerRunId);
    expect(params).toContain(issueId);
  });

  it("caps varied denied-write recovery rows for the same actor and issue inside the window", async () => {
    const { recorded, denyPatch } = cheapRecoveryDedupeHarness();

    for (let index = 0; index < 7; index += 1) {
      await denyPatch(`distinct denied diagnosis ${index}`);
    }

    expect(recorded).toHaveLength(5);
    expect(new Set(recorded.map((row) => row.payloadFingerprint)).size).toBe(5);
  });

  // The aggregate bound is the only thing capping how much payload a denied
  // actor can cause to be written, so when it cannot be evaluated the record
  // has to drop. The previous shape caught the failure and inserted anyway,
  // which disabled the bound exactly when the database was unhealthy.
  it("records nothing when the aggregate bound lookup fails", async () => {
    const { recorded, denyPatch } = cheapRecoveryDedupeHarness([], { failAggregateLookup: true });

    await denyPatch("denied diagnosis while the bound is unavailable");

    expect(recorded, "a denial must not be recorded when its bound cannot be enforced").toHaveLength(0);
  });

  it("does not let out-of-window denied-write rows trip the aggregate cap", async () => {
    const staleCreatedAt = new Date(Date.now() - (5 * 60_000) - 1_000);
    const seedRows = Array.from({ length: 5 }, (_, index) => ({
      id: `stale-denied-write-${index}`,
      createdAt: staleCreatedAt,
    }));
    const { recorded, denyPatch } = cheapRecoveryDedupeHarness(seedRows);

    await denyPatch("fresh denied diagnosis after stale aggregate rows");

    expect(recorded).toHaveLength(6);
    expect(recorded.at(-1)?.createdAt.getTime()).toBeGreaterThan(staleCreatedAt.getTime());
  });

  it("defaults agent-created root follow-up issues to inherit the current run workspace", async () => {
    allowStandardAgentRootIssueCreation();
    const app = await createApp(
      ownerActor(),
      createRunContextDb({
        issueId,
        executionWorkspaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }),
    );

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        title: "Follow-up in same worktree",
        projectId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        title: "Follow-up in same worktree",
        inheritExecutionWorkspaceFromIssueId: issueId,
        runDerivedWorkspaceInheritance: true,
      }),
    );
  });

  it("preserves explicit workspace choices on agent-created root issues", async () => {
    allowStandardAgentRootIssueCreation();
    const app = await createApp(
      ownerActor(),
      createRunContextDb({
        issueId,
        executionWorkspaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }),
    );

    const explicitExecutionWorkspaceId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        title: "Explicit different workspace",
        executionWorkspaceId: explicitExecutionWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        title: "Explicit different workspace",
        executionWorkspaceId: explicitExecutionWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
      }),
    );
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.not.objectContaining({
        inheritExecutionWorkspaceFromIssueId: issueId,
      }),
    );
  });

  it("rejects agent-created issues that supply responsibleUserId", async () => {
    const app = await createApp(ownerActor());

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        title: "Spoof responsible user",
        responsibleUserId: "spoofed-user",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error).toContain("responsibleUserId");
    expect(mockIssueService.create).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId,
        actorType: "agent",
        actorId: ownerAgentId,
        action: "issue.attribution_spoof_rejected",
        entityType: "company",
        details: expect.objectContaining({
          surface: "issues.create",
          field: "responsibleUserId",
          requestedValue: "spoofed-user",
        }),
      }),
    );
  });

  it("strips agent-supplied createdByUserId and derives attribution from the authenticated actor", async () => {
    allowStandardAgentRootIssueCreation();
    const app = await createApp(ownerActor());

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        title: "Spoof creator",
        createdByUserId: "spoofed-user",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        title: "Spoof creator",
        createdByAgentId: ownerAgentId,
        createdByUserId: null,
        actorRunId: ownerRunId,
      }),
    );
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.not.objectContaining({
        createdByUserId: "spoofed-user",
      }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId,
        actorType: "agent",
        actorId: ownerAgentId,
        action: "issue.attribution_spoof_stripped",
        details: expect.objectContaining({
          surface: "issues.create",
          field: "createdByUserId",
          requestedValue: "spoofed-user",
        }),
      }),
    );
  });

  it("allows board-created issues to pass explicit responsibleUserId as trusted attribution", async () => {
    const app = await createApp(boardActor());

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        title: "Board-owned work",
        responsibleUserId: "responsible-board-user",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        title: "Board-owned work",
        responsibleUserId: "responsible-board-user",
        createdByUserId: "board-user",
        trustExplicitResponsibleUserId: true,
      }),
    );
  });

  it("rejects agent-created child issues that supply responsibleUserId", async () => {
    const app = await createApp(ownerActor());

    const res = await request(app)
      .post(`/api/issues/${issueId}/children`)
      .send({
        title: "Spoof child responsible user",
        responsibleUserId: "spoofed-user",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(mockIssueService.createChild).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId,
        action: "issue.attribution_spoof_rejected",
        entityType: "issue",
        entityId: issueId,
        details: expect.objectContaining({
          surface: "issues.children.create",
          field: "responsibleUserId",
        }),
      }),
    );
  });

  it("rejects accepted-plan child creation when an agent child body supplies responsibleUserId", async () => {
    const app = await createApp(ownerActor());

    const res = await request(app)
      .post(`/api/issues/${issueId}/accepted-plan-decompositions`)
      .send({
        acceptedPlanRevisionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        children: [
          {
            title: "Spoof plan child responsible user",
            responsibleUserId: "spoofed-user",
          },
        ],
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(mockIssueService.decomposeAcceptedPlan).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId,
        action: "issue.attribution_spoof_rejected",
        entityType: "issue",
        entityId: issueId,
        details: expect.objectContaining({
          surface: "issues.accepted_plan_decomposition",
          field: "responsibleUserId",
        }),
      }),
    );
  });

  it("allows board users to set explicit cheap issue assignee profile overrides", async () => {
    const app = await createApp(boardActor());

    await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({ assigneeAdapterOverrides: { modelProfile: "cheap" } })
      .expect(200);

    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        assigneeAdapterOverrides: { modelProfile: "cheap" },
      }),
    );
  });

  it("preserves committed issue updates, comments, documents, and work product writes when recovery revalidation fails", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed:
        input.action === "issue:comment" ||
        input.action === "issue:mutate" ||
        input.action === "issue:read",
      action: input.action,
      reason: "allow_test_default",
      explanation: "Allowed by recovery revalidation regression test.",
    }));
    const app = await createApp(ownerActor());

    mockIssueRecoveryActionService.getActiveForIssue.mockRejectedValueOnce(new Error("revalidation read failed"));
    await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Updated after commit" })
      .expect(200);

    mockIssueRecoveryActionService.getActiveForIssue.mockRejectedValueOnce(new Error("revalidation read failed"));
    await request(app)
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "progress update" })
      .expect(201);

    mockIssueRecoveryActionService.getActiveForIssue.mockRejectedValueOnce(new Error("revalidation read failed"));
    await request(app)
      .put(`/api/issues/${issueId}/documents/plan`)
      .send({ format: "markdown", body: "# updated" })
      .expect(200);

    mockIssueRecoveryActionService.getActiveForIssue.mockRejectedValueOnce(new Error("revalidation read failed"));
    await request(app)
      .patch("/api/work-products/product-1")
      .send({ title: "Updated product" })
      .expect(200);

    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({ title: "Updated after commit" }),
    );
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      issueId,
      "progress update",
      expect.any(Object),
      expect.any(Object),
      // PEN-5682: a fifth argument — the transaction handle — because an
      // eligible unkeyed comment and its effect intents now commit together.
      // `toHaveBeenCalledWith` is exact on arity, so it has to be named; the
      // first four are unchanged, which is the part this assertion is for.
      expect.objectContaining({ insert: expect.any(Function) }),
    );
    expect(mockDocumentService.upsertIssueDocument).toHaveBeenCalled();
    // `sourceTrust: null` is the actor-write provenance restamp (BLO-19566): an
    // actor edit never inherits the system trust a webhook-written row carries.
    expect(mockWorkProductService.update).toHaveBeenCalledWith("product-1", {
      title: "Updated product",
      sourceTrust: null,
    });
  });

  it("preserves board mutations on active checkouts", async () => {
    const app = await createApp(boardActor());

    await request(app).patch(`/api/issues/${issueId}`).send({ title: "Board update" }).expect(200);
    await request(app)
      .put(`/api/issues/${issueId}/documents/plan`)
      .send({ format: "markdown", body: "# board" })
      .expect(200);

    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(mockIssueService.update).toHaveBeenCalled();
    expect(mockDocumentService.upsertIssueDocument).toHaveBeenCalled();
  });

  it("allows agents with the active-checkout management grant to mutate active checkouts", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "tasks:manage_active_checkouts" || input.action === "issue:mutate",
      action: input.action,
      reason:
        input.action === "tasks:manage_active_checkouts"
          ? "allow_explicit_grant"
          : input.action === "issue:mutate"
          ? "allow_company_agent"
          : "deny_missing_grant",
      explanation:
        input.action === "tasks:manage_active_checkouts"
          ? "Allowed by checkout management grant."
          : input.action === "issue:mutate"
          ? "Allowed by test issue boundary."
          : "Missing permission.",
    }));

    const res = await request(await createApp(peerActor())).patch(`/api/issues/${issueId}`).send({ title: "Managed update" });

    expect(res.status).toBe(200);
    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(mockIssueService.update).toHaveBeenCalled();
  });

  it("allows the creator of a delegated child issue to post comments through production authorization (BLO-18113)", async () => {
    useProductionIssueAuthorization([
      makeAgent(peerAgentId),
      makeAgent(ownerAgentId),
    ]);
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId, createdByAgentId: peerAgentId }));

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "Correction from the delegating creator" });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      issueId,
      "Correction from the delegating creator",
      expect.any(Object),
      expect.any(Object),
      // PEN-5682: a fifth argument — the transaction handle — because an
      // eligible unkeyed comment and its effect intents now commit together.
      // `toHaveBeenCalledWith` is exact on arity, so it has to be named; the
      // first four are unchanged, which is the part this assertion is for.
      expect.objectContaining({ insert: expect.any(Function) }),
    );
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("allows a manager-chain agent to post comments through production authorization (BLO-18113)", async () => {
    useProductionIssueAuthorization([
      makeAgent(peerAgentId),
      makeAgent(ownerAgentId, { reportsTo: peerAgentId }),
    ]);
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId, createdByAgentId: ownerAgentId }));

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "Manager guidance for the delegated issue" });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      issueId,
      "Manager guidance for the delegated issue",
      expect.any(Object),
      expect.any(Object),
      // PEN-5682: a fifth argument — the transaction handle — because an
      // eligible unkeyed comment and its effect intents now commit together.
      // `toHaveBeenCalledWith` is exact on arity, so it has to be named; the
      // first four are unchanged, which is the part this assertion is for.
      expect.objectContaining({ insert: expect.any(Function) }),
    );
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  const commentOnlyAutoApprovalCases: Array<[string, Record<string, unknown>[], Record<string, unknown>]> = [
    ["creator", [makeAgent(peerAgentId), makeAgent(ownerAgentId)], { createdByAgentId: peerAgentId }],
    ["manager-chain", [makeAgent(peerAgentId), makeAgent(ownerAgentId, { reportsTo: peerAgentId })], { createdByAgentId: ownerAgentId }],
  ];

  it.each(commentOnlyAutoApprovalCases)(
    "does not let a %s comment grant auto-approve an in_review issue",
    async (_kind, agentRows, issueOverrides) => {
      const reviewBody = "## Review: APPROVED";
      useProductionIssueAuthorization(agentRows);
      mockIssueService.getById.mockResolvedValue(
        await makePendingReviewIssueForAgent(peerAgentId, {
          assigneeAgentId: ownerAgentId,
          ...issueOverrides,
        }),
      );
      mockIssueService.addComment.mockResolvedValue({
        id: "comment-comment-grant-approval",
        issueId,
        companyId,
        body: reviewBody,
        createdAt: new Date(),
        updatedAt: new Date(),
        authorAgentId: peerAgentId,
        authorUserId: null,
      });

      const res = await request(await createApp(peerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: reviewBody });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(mockIssueService.addComment).toHaveBeenCalledTimes(1);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    },
  );

  const commentOnlyTransitionCases: Array<[
    string,
    Record<string, unknown>[],
    Record<string, unknown>,
    "done" | "blocked",
    Record<string, boolean>,
    string,
  ]> = [
    [
      "creator",
      [makeAgent(peerAgentId), makeAgent(ownerAgentId)],
      { createdByAgentId: peerAgentId },
      "done",
      { reopen: true },
      "allow_issue_creator",
    ],
    [
      "creator",
      [makeAgent(peerAgentId), makeAgent(ownerAgentId)],
      { createdByAgentId: peerAgentId },
      "done",
      { resume: true },
      "allow_issue_creator",
    ],
    [
      "creator",
      [makeAgent(peerAgentId), makeAgent(ownerAgentId)],
      { createdByAgentId: peerAgentId },
      "blocked",
      { reopen: true },
      "allow_issue_creator",
    ],
    [
      "creator",
      [makeAgent(peerAgentId), makeAgent(ownerAgentId)],
      { createdByAgentId: peerAgentId },
      "blocked",
      { resume: true },
      "allow_issue_creator",
    ],
    [
      "manager-chain",
      [makeAgent(peerAgentId), makeAgent(ownerAgentId, { reportsTo: peerAgentId })],
      { createdByAgentId: ownerAgentId },
      "done",
      { reopen: true },
      "allow_manager_chain",
    ],
    [
      "manager-chain",
      [makeAgent(peerAgentId), makeAgent(ownerAgentId, { reportsTo: peerAgentId })],
      { createdByAgentId: ownerAgentId },
      "done",
      { resume: true },
      "allow_manager_chain",
    ],
    [
      "manager-chain",
      [makeAgent(peerAgentId), makeAgent(ownerAgentId, { reportsTo: peerAgentId })],
      { createdByAgentId: ownerAgentId },
      "blocked",
      { reopen: true },
      "allow_manager_chain",
    ],
    [
      "manager-chain",
      [makeAgent(peerAgentId), makeAgent(ownerAgentId, { reportsTo: peerAgentId })],
      { createdByAgentId: ownerAgentId },
      "blocked",
      { resume: true },
      "allow_manager_chain",
    ],
  ];

  it.each(commentOnlyTransitionCases)(
    "refuses %s comment grants with %s transition flags on %s issues",
    async (_kind, agentRows, issueOverrides, status, transition, expectedReason) => {
      useProductionIssueAuthorization(agentRows);
      mockIssueService.getById.mockResolvedValue(
        makeIssue({ status, assigneeAgentId: ownerAgentId, ...issueOverrides }),
      );

      const res = await request(await createApp(peerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Delegated guidance plus an attempted status transition.", ...transition });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Creator/manager comment grant is comment-only");
      expect(res.body.details).toMatchObject({ reason: expectedReason });
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
      expect(mockIssueService.update).not.toHaveBeenCalled();
    },
  );

  const commentGrantMutationDenialCases: Array<[string, Record<string, unknown>[], Record<string, unknown>]> = [
    ["creator", [makeAgent(peerAgentId), makeAgent(ownerAgentId)], { createdByAgentId: peerAgentId }],
    ["manager-chain", [makeAgent(peerAgentId), makeAgent(ownerAgentId, { reportsTo: peerAgentId })], { createdByAgentId: ownerAgentId }],
  ];

  it.each(commentGrantMutationDenialCases)("keeps generic issue mutations denied for a %s comment grant holder", async (_kind, agentRows, issueOverrides) => {
    useProductionIssueAuthorization(agentRows);
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId, ...issueOverrides }));

    const patchRes = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Not just a comment" });

    expect(patchRes.status, JSON.stringify(patchRes.body)).toBe(403);
    expect(patchRes.body.details).toMatchObject({ reason: "deny_missing_grant", boundary: "grant" });
    expect(mockIssueService.update).not.toHaveBeenCalled();

    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId, ...issueOverrides }));

    const deleteRes = await request(await createApp(peerActor()))
      .delete(`/api/issues/${issueId}`);

    expect(deleteRes.status, JSON.stringify(deleteRes.body)).toBe(403);
    expect(deleteRes.body.details).toMatchObject({ reason: "deny_missing_grant", boundary: "grant" });
    expect(mockIssueService.remove).not.toHaveBeenCalled();
  });

  it.each([
    ["reassign", { assigneeAgentId: peerAgentId }],
    ["cancel", { status: "cancelled" }],
  ])("allows a manager-chain agent to %s an issue held by a non-invokable assignee", async (_kind, body) => {
    useProductionIssueAuthorization(
      [makeAgent(peerAgentId), makeAgent(ownerAgentId, { reportsTo: peerAgentId, status: "paused" })],
      [makeIssue({ assigneeAgentId: ownerAgentId })],
    );
    mockAgentService.getById.mockResolvedValue(makeAgent(ownerAgentId, { reportsTo: peerAgentId, status: "paused" }));
    mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: makeAgent(peerAgentId) });
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send(body);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalled();
    const [, patch] = mockIssueService.update.mock.calls.at(-1) as [string, Record<string, unknown>];
    expect(patch).toMatchObject({
      ...body,
      expectedCurrentAssigneeAgentId: ownerAgentId,
      // BLO-22876 review: the grant rests on the assignee being non-invokable,
      // which lives in `agents` and so cannot be pinned by an `issues` WHERE
      // clause. The route must ask the service to re-read it under lock, or the
      // eligibility check and the write straddle a `paused -> running` resume.
      expectedCurrentAssigneeAgentNonInvokable: true,
    });
  });

  it.each([
    ["reassign", { assigneeAgentId: peerAgentId }],
    ["cancel", { status: "cancelled" }],
  ])("denies a manager-chain %s when the current assignee is invokable", async (_kind, body) => {
    useProductionIssueAuthorization([
      makeAgent(peerAgentId),
      makeAgent(ownerAgentId, { reportsTo: peerAgentId, status: "active" }),
    ]);
    mockAgentService.getById.mockResolvedValue(makeAgent(ownerAgentId, { reportsTo: peerAgentId, status: "active" }));
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send(body);

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.details).toMatchObject({ reason: "deny_missing_grant", boundary: "grant" });
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("keeps DELETE denied to a manager-chain agent when the assignee is non-invokable", async () => {
    useProductionIssueAuthorization([
      makeAgent(peerAgentId),
      makeAgent(ownerAgentId, { reportsTo: peerAgentId, status: "paused" }),
    ]);
    mockAgentService.getById.mockResolvedValue(makeAgent(ownerAgentId, { reportsTo: peerAgentId, status: "paused" }));
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));

    const res = await request(await createApp(peerActor())).delete(`/api/issues/${issueId}`);

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.details).toMatchObject({ reason: "deny_missing_grant", boundary: "grant" });
    expect(mockIssueService.remove).not.toHaveBeenCalled();
  });

  // BLO-29150: `isCurrentIssueExecutionRun` is assignee-agnostic, so before the
  // route-local opt-in a run holding a lock left stale by a reassignment could
  // hard-delete a row that had since been assigned to another agent — the row
  // and its attachment objects, irreversibly.
  //
  // Asserted as a MATRIX on purpose. The single fixed cell is the cheap
  // assertion and the useless one: the short-circuit is shared by ~25 routes, so
  // a later change there can flip a *different* cell, and a test that pins only
  // the non-assignee case would stay green while the legitimate owner lost the
  // ability to delete its own issue.
  describe("BLO-29150: DELETE /issues/:id does not take a bare run lock as delete authority", () => {
    const staleLockRunId = "99999999-9999-4999-8999-999999999911";

    function expectRowSurvived() {
      expect(mockIssueService.remove).not.toHaveBeenCalled();
      // The route deletes attachment objects from storage after `remove`, so a
      // surviving row must also mean surviving objects.
      expect(mockStorageService.deleteObject).not.toHaveBeenCalled();
    }

    it("refuses the lock holder once the row is assigned to another agent", async () => {
      useProductionIssueAuthorization([makeAgent(peerAgentId), makeAgent(ownerAgentId)]);
      mockIssueService.getById.mockResolvedValue(
        makeIssue({
          assigneeAgentId: ownerAgentId,
          checkoutRunId: staleLockRunId,
          executionRunId: staleLockRunId,
        }),
      );

      const res = await request(await createApp(peerActor({ runId: staleLockRunId })))
        .delete(`/api/issues/${issueId}`);

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.details).toMatchObject({ reason: "deny_missing_grant", boundary: "grant" });
      expectRowSurvived();
    });

    it("gives the lock holder exactly the same answer as the no-lock control", async () => {
      useProductionIssueAuthorization([makeAgent(peerAgentId), makeAgent(ownerAgentId)]);
      mockIssueService.getById.mockResolvedValue(
        makeIssue({ assigneeAgentId: ownerAgentId, checkoutRunId: null, executionRunId: null }),
      );

      const res = await request(await createApp(peerActor())).delete(`/api/issues/${issueId}`);

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.details).toMatchObject({ reason: "deny_missing_grant", boundary: "grant" });
      expectRowSurvived();
    });

    // The sharper case: an actor that DOES clear the issue:mutate boundary
    // (company-wide grant, the permissive default in this suite) still must not
    // delete a row assigned elsewhere on the strength of the lock. Without this
    // cell, "fix it by leaning on the boundary" would look sufficient.
    it("refuses a boundary-clearing lock holder that is not the assignee", async () => {
      mockIssueService.getById.mockResolvedValue(
        makeIssue({
          assigneeAgentId: ownerAgentId,
          checkoutRunId: staleLockRunId,
          executionRunId: staleLockRunId,
        }),
      );

      const res = await request(await createApp(peerActor({ runId: staleLockRunId })))
        .delete(`/api/issues/${issueId}`);

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.error).toBe("Issue is checked out by another agent");
      expectRowSurvived();
    });

    it("still lets the assignee holding the lock delete its own issue", async () => {
      mockIssueService.getById.mockResolvedValue(
        makeIssue({
          assigneeAgentId: ownerAgentId,
          checkoutRunId: ownerRunId,
          executionRunId: ownerRunId,
        }),
      );

      const res = await request(await createApp(ownerActor())).delete(`/api/issues/${issueId}`);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.remove).toHaveBeenCalledWith(issueId);
    });

    it("keeps the assignee's other run fenced off by the checkout assertion", async () => {
      const { HttpError } = await vi.importActual<typeof import("../errors.js")>("../errors.js");
      mockIssueService.assertCheckoutOwner.mockRejectedValue(new HttpError(409, "Issue run ownership conflict"));
      mockIssueService.getById.mockResolvedValue(
        makeIssue({
          assigneeAgentId: ownerAgentId,
          checkoutRunId: staleLockRunId,
          executionRunId: staleLockRunId,
        }),
      );

      const res = await request(await createApp(ownerActorFromSweepRun())).delete(`/api/issues/${issueId}`);

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.error).toBe("Issue run ownership conflict");
      expectRowSurvived();
    });

    // Pins the deliberate carve-out rather than leaving it implicit: an
    // unassigned row has no assignee to diverge from, so the lock holder is
    // still authorized and behaviour is unchanged from before the fix.
    it("leaves the unassigned-row lock holder able to delete", async () => {
      mockIssueService.getById.mockResolvedValue(
        makeIssue({
          assigneeAgentId: null,
          checkoutRunId: staleLockRunId,
          executionRunId: staleLockRunId,
        }),
      );

      const res = await request(await createApp(peerActor({ runId: staleLockRunId })))
        .delete(`/api/issues/${issueId}`);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.remove).toHaveBeenCalledWith(issueId);
    });

    // The sweep the issue asked for. Of the destructive routes sharing this
    // helper, these two are the ones whose effect is irreversible and whose
    // only gate was the lock: attachment delete calls
    // `storage.deleteObject` before the row, and `workProductsSvc.remove` is a
    // hard `db.delete`. Neither is protected by its neighbouring
    // `assertDeliverableMutationAllowedByRunContext` call, which filters cheap
    // status-only/planning-only recovery runs by context snapshot and returns
    // true for an ordinary run.
    describe("the same rule covers the other irreversible routes on this helper", () => {
      const lockedIssue = () =>
        makeIssue({
          assigneeAgentId: ownerAgentId,
          checkoutRunId: staleLockRunId,
          executionRunId: staleLockRunId,
        });

      it("refuses attachment delete from a lock holder that is not the assignee", async () => {
        mockIssueService.getById.mockResolvedValue(lockedIssue());
        mockIssueService.getAttachmentById.mockResolvedValue({
          id: "attachment-1",
          companyId,
          issueId,
          objectKey: "issues/attachment-1/report.txt",
        });

        const res = await request(await createApp(peerActor({ runId: staleLockRunId })))
          .delete("/api/attachments/attachment-1");

        expect(res.status, JSON.stringify(res.body)).toBe(409);
        // The status alone does not discriminate: `assertCheckoutOwner` also
        // returns 409 on this suite ("Issue run ownership conflict"). Pin the
        // string so a refusal arriving from the wrong guard fails here.
        expect(res.body.error).toBe("Issue is checked out by another agent");
        expect(mockStorageService.deleteObject).not.toHaveBeenCalled();
        expect(mockIssueService.removeAttachment).not.toHaveBeenCalled();
      });

      it("refuses work-product delete from a lock holder that is not the assignee", async () => {
        mockIssueService.getById.mockResolvedValue(lockedIssue());

        const res = await request(await createApp(peerActor({ runId: staleLockRunId })))
          .delete("/api/work-products/product-1");

        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body.error).toBe("Issue is checked out by another agent");
        expect(mockWorkProductService.remove).not.toHaveBeenCalled();
      });

      // The reversible routes on this helper are deliberately NOT opted in, so
      // a lock holder can still wind down its own in-flight work. Asserted so
      // that a later blanket application of the option trips a test instead of
      // silently narrowing them.
      it("leaves the reversible routes on this helper untouched", async () => {
        mockIssueService.getById.mockResolvedValue(lockedIssue());

        const res = await request(await createApp(peerActor({ runId: staleLockRunId })))
          .delete(`/api/issues/${issueId}/watchdog`);

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(mockTaskWatchdogService.disableForIssue).toHaveBeenCalled();
      });
    });
  });

  // BLO-22876 review: the reroute is route-scoped by construction — only
  // `PATCH /api/issues/:id` passes `allowManagerChainNonInvokableReroute`, and
  // the option defaults false everywhere else. Assert that boundary directly
  // for each excluded route class rather than resting on DELETE alone, so a
  // later caller that adds the opt-in to one of them trips a test.
  const excludedRouteApprovalId = "88888888-8888-4888-8888-888888888881";
  const excludedRouteAttachmentId = "88888888-8888-4888-8888-888888888882";
  const excludedRouteCases: Array<[string, (agent: request.SuperTest<request.Test>) => request.Test, () => void]> = [
    [
      "watchdog upsert",
      (agent) => agent.put(`/api/issues/${issueId}/watchdog`).send({ agentId: peerAgentId, instructions: "watch it" }),
      () => expect(mockTaskWatchdogService.upsertForIssue).not.toHaveBeenCalled(),
    ],
    [
      "watchdog delete",
      (agent) => agent.delete(`/api/issues/${issueId}/watchdog`),
      () => expect(mockTaskWatchdogService.disableForIssue).not.toHaveBeenCalled(),
    ],
    [
      "document upsert",
      (agent) => agent.put(`/api/issues/${issueId}/documents/plan`).send({ body: "# Plan", format: "markdown" }),
      () => expect(mockDocumentService.upsertIssueDocument).not.toHaveBeenCalled(),
    ],
    [
      "approval link",
      (agent) => agent.post(`/api/issues/${issueId}/approvals`).send({ approvalId: excludedRouteApprovalId }),
      () => expect(mockIssueApprovalService.link).not.toHaveBeenCalled(),
    ],
  ];

  it.each(excludedRouteCases)(
    "keeps %s denied to a manager-chain agent when the assignee is non-invokable",
    async (_kind, send, assertNotCalled) => {
      useProductionIssueAuthorization([
        makeAgent(peerAgentId),
        makeAgent(ownerAgentId, { reportsTo: peerAgentId, status: "paused" }),
      ]);
      mockAgentService.getById.mockResolvedValue(
        makeAgent(ownerAgentId, { reportsTo: peerAgentId, status: "paused" }),
      );
      mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));

      const res = await send(request(await createApp(peerActor())));

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.details).toMatchObject({ reason: "deny_missing_grant", boundary: "grant" });
      assertNotCalled();
    },
  );

  it("keeps attachment delete denied to a manager-chain agent when the assignee is non-invokable", async () => {
    useProductionIssueAuthorization([
      makeAgent(peerAgentId),
      makeAgent(ownerAgentId, { reportsTo: peerAgentId, status: "paused" }),
    ]);
    mockAgentService.getById.mockResolvedValue(makeAgent(ownerAgentId, { reportsTo: peerAgentId, status: "paused" }));
    const attachmentId = excludedRouteAttachmentId;
    mockIssueService.getAttachmentById.mockResolvedValue({
      id: attachmentId,
      companyId,
      issueId,
      objectKey: "attachments/blo-22876.txt",
    });
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));

    const res = await request(await createApp(peerActor())).delete(`/api/attachments/${attachmentId}`);

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.details).toMatchObject({ reason: "deny_missing_grant", boundary: "grant" });
    expect(mockIssueService.removeAttachment).not.toHaveBeenCalled();
  });

  it.each(commentGrantMutationDenialCases)(
    "lets an exact blocked-to-todo delegate recovery patch proceed for a %s comment grant holder",
    async (_kind, agentRows, issueOverrides) => {
      useProductionIssueAuthorization(agentRows);
      const stored = makeIssue({
        status: "blocked",
        assigneeAgentId: ownerAgentId,
        ...issueOverrides,
      });
      mockIssueService.getById.mockResolvedValue(stored);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...stored,
        ...patch,
      }));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "todo", blockedByIssueIds: [] });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
      expect(mockIssueService.update).toHaveBeenCalled();
      const [, patch] = mockIssueService.update.mock.calls.at(-1) as [string, Record<string, unknown>];
      expect(patch).toMatchObject({
        status: "todo",
        expectedCurrentStatus: "blocked",
        expectedCurrentAssigneeAgentId: ownerAgentId,
        // BLO-22909: the blocker set is pinned too. Status and assignee are
        // column equalities the UPDATE's WHERE can re-check; "no live blockers"
        // is not, so it is re-evaluated inside the update transaction. Without
        // this flag reaching the service the write-time guard never runs.
        expectedNoUnresolvedBlockers: true,
      });
      expect(patch.blockedByIssueIds).toEqual([]);
    },
  );

  it.each([
    { status: "done", blockedByIssueIds: [] },
    { status: "cancelled", blockedByIssueIds: [] },
    { status: "todo", blockedByIssueIds: ["99999999-9999-4999-8999-999999999999"] },
    { status: "todo", blockedByIssueIds: [], description: "Too broad" },
  ])("keeps non-exact delegate recovery patches denied: %o", async (body) => {
    useProductionIssueAuthorization([
      makeAgent(peerAgentId),
      makeAgent(ownerAgentId, { reportsTo: peerAgentId }),
    ]);
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId, createdByAgentId: ownerAgentId }),
    );

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send(body);

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.details).toMatchObject({ reason: "deny_missing_grant", boundary: "grant" });
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("surfaces 409 when the issue stops being blocked before the delegate recovery write lands", async () => {
    useProductionIssueAuthorization([
      makeAgent(peerAgentId),
      makeAgent(ownerAgentId, { reportsTo: peerAgentId }),
    ]);
    mockIssueService.getById.mockResolvedValue(
      makeIssue({
        status: "blocked",
        assigneeAgentId: ownerAgentId,
        createdByAgentId: ownerAgentId,
      }),
    );
    const { conflict } = await vi.importActual<typeof import("../errors.js")>("../errors.js");
    mockIssueService.update.mockRejectedValue(
      conflict("Issue status changed before the update could be applied", {
        issueId,
        expectedStatus: "blocked",
        currentStatus: "in_progress",
      }),
    );

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "todo", blockedByIssueIds: [] });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error).toContain("status changed");
  });

  it("does not pin expectedCurrentStatus on an ordinary assignee patch", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: true,
      action: input.action,
      reason: "allow_self",
      explanation: "Assignee.",
    }));
    const stored = makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId });
    mockIssueService.getById.mockResolvedValue(stored);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...stored,
      ...patch,
    }));

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "todo", blockedByIssueIds: [] });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [, patch] = mockIssueService.update.mock.calls.at(-1) as [string, Record<string, unknown>];
    expect(patch.expectedCurrentStatus).toBeUndefined();
    expect(patch.expectedCurrentAssigneeAgentId).toBeUndefined();
    // BLO-22909: the assignee patching their own issue is not the
    // delegate-recovery path, so it must not acquire the extra write-time
    // blocker guard either — the flag forces a company-scoped advisory lock.
    expect(patch.expectedNoUnresolvedBlockers).toBeUndefined();
  });

  it.each([
    ["todo", "patch", (app: express.Express) => request(app).patch(`/api/issues/${issueId}`).send({ title: "Todo update" })],
    ["blocked", "patch", (app: express.Express) => request(app).patch(`/api/issues/${issueId}`).send({ title: "Blocked update" })],
  ])("rejects peer agent %s issue %s mutations outside active checkout ownership", async (status, _kind, sendRequest) => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: status as "todo" | "blocked", assigneeAgentId: ownerAgentId }));

    const res = await sendRequest(await createApp(peerActor()));

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Agent cannot mutate another agent's issue");
    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId,
        actorType: "agent",
        actorId: peerAgentId,
        action: "issue_write_denied",
        entityType: "issue",
        entityId: issueId,
        issueId,
        details: expect.objectContaining({
          attemptedAction: "issue:mutate",
          reason: "deny_assignee_mismatch",
          boundaryReason: "allow_company_agent",
          responseStatus: 403,
          quarantined: true,
          payload: expect.objectContaining({
            title: `${status[0]!.toUpperCase()}${status.slice(1)} update`,
          }),
        }),
      }),
      // Publication must be deferred past commit: `activity.logged` escapes the
      // transaction, so an inline emit would race row visibility and survive a
      // rollback as a phantom event.
      { deferPublish: true },
    );
  });

  it("allows same-company agent mutations on unassigned in-progress issues", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: null }));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue({ assigneeAgentId: null }),
      ...patch,
    }));

    const res = await request(await createApp(peerActor())).patch(`/api/issues/${issueId}`).send({ title: "Claimable update" });

    expect(res.status).toBe(200);
    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({
      id: issueId,
      assigneeAgentId: null,
      title: "Claimable update",
    });
  });

  it("pins current-run ownership on ordinary PATCH writes", async () => {
    const stored = makeIssue({
      assigneeAgentId: peerAgentId,
      checkoutRunId: ownerRunId,
      executionRunId: ownerRunId,
    });
    mockIssueService.getById.mockResolvedValue(stored);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...stored,
      ...patch,
    }));

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Current run write" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        title: "Current run write",
        expectedCurrentCheckoutRunId: ownerRunId,
        expectedCurrentExecutionRunId: ownerRunId,
      }),
    );
  });

  it("pins post-adoption run ownership on ordinary PATCH writes", async () => {
    const staleRunId = "99999999-9999-4999-8999-999999999999";
    const stored = makeIssue({
      assigneeAgentId: ownerAgentId,
      checkoutRunId: staleRunId,
      executionRunId: staleRunId,
    });
    mockIssueService.getById.mockResolvedValue(stored);
    mockIssueService.assertCheckoutOwner.mockResolvedValueOnce({
      adoptedFromRunId: staleRunId,
      checkoutRunId: ownerRunId,
      executionRunId: ownerRunId,
    });
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...stored,
      checkoutRunId: ownerRunId,
      executionRunId: ownerRunId,
      ...patch,
    }));

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Post-adoption write" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.assertCheckoutOwner).toHaveBeenCalledWith(issueId, ownerAgentId, ownerRunId);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        title: "Post-adoption write",
        expectedCurrentCheckoutRunId: ownerRunId,
        expectedCurrentExecutionRunId: ownerRunId,
      }),
    );
    expect(mockIssueService.update).not.toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        expectedCurrentCheckoutRunId: staleRunId,
        expectedCurrentExecutionRunId: staleRunId,
      }),
    );
  });

  it("pins current-run ownership on execution-state PATCH writes", async () => {
    const stored = await makePendingReviewIssueForAgent(ownerAgentId, {
      assigneeAgentId: peerAgentId,
      checkoutRunId: ownerRunId,
      executionRunId: ownerRunId,
    });
    mockIssueService.getById.mockResolvedValue(stored);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...stored,
      ...patch,
    }));

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ reviewRequest: { instructions: "Review the ownership guard." } });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        expectedCurrentStatus: "in_review",
        expectedCurrentExecutionState: stored.executionState,
        expectedCurrentExecutionPolicy: stored.executionPolicy,
        expectedCurrentCheckoutRunId: ownerRunId,
        expectedCurrentExecutionRunId: ownerRunId,
      }),
    );
    const [, patch] = mockIssueService.update.mock.calls.at(-1) as [string, Record<string, unknown>];
    expect(patch.executionState).toMatchObject({
      reviewRequest: { instructions: "Review the ownership guard." },
    });
  });

  // BLO-22666 AC2. The fixture that matters is `assigneeAgentId: ownerAgentId`
  // with the lock held by ownerRunId: the actor is the issue's OWN assignee, so
  // it clears every ordinary boundary, but it is a second run of that agent and
  // must not decide the stage run A is sitting on (BLO-18858).
  //
  // Reverting the fence in `ensureAgentCheckoutOwnership` makes this fail: the
  // PATCH short-circuits at the participant-decision early return and
  // assertPendingReviewRunOwnership is never called.
  describe("pending in_review run ownership (BLO-22666)", () => {
    function lockedPendingReviewForOwner(overrides: Record<string, unknown> = {}) {
      return makePendingReviewIssueForAgent(ownerAgentId, {
        assigneeAgentId: ownerAgentId,
        checkoutRunId: ownerRunId,
        executionRunId: ownerRunId,
        ...overrides,
      });
    }

    function allowCommentDecide() {
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: true,
        action: input.action,
        reason: input.action === "issue:comment" ? "allow_self" : "allow_company_agent",
        explanation: "Allowed by test boundary.",
      }));
    }

    it("fences a second run of the assignee off a live-locked pending in_review PATCH", async () => {
      mockIssueService.getById.mockResolvedValue(await lockedPendingReviewForOwner());

      const res = await request(await createApp(ownerActorFromSweepRun()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "done", comment: "Stage decision." });

      expect(mockIssueService.assertPendingReviewRunOwnership).toHaveBeenCalledWith(
        issueId,
        ownerAgentId,
        "88888888-8888-4888-8888-888888888888",
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    });

    it("surfaces the service conflict as a 409 and refuses the write", async () => {
      const { conflict } = await vi.importActual<typeof import("../errors.js")>("../errors.js");
      mockIssueService.getById.mockResolvedValue(await lockedPendingReviewForOwner());
      mockIssueService.assertPendingReviewRunOwnership.mockRejectedValue(
        conflict("Issue run ownership conflict", {
          issueId,
          reason: "pending_review_stage_locked_by_another_run",
        }),
      );

      const res = await request(await createApp(ownerActorFromSweepRun()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "done", comment: "Stage decision." });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("does not fence the run that actually holds the lock", async () => {
      mockIssueService.getById.mockResolvedValue(await lockedPendingReviewForOwner());

      const res = await request(await createApp(ownerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "done", comment: "Stage decision." });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.assertPendingReviewRunOwnership).not.toHaveBeenCalled();
    });

    // A deliberate exception, named in the approval-link evaluator's header (Ally,
    // PR #1271): an inert approval card is not a stage decision, and the fence's
    // terminal-lock cleanup is a write the side-effect-free evaluator must not
    // make. Pinned so reinstating the fence, or dropping it from the header, has to
    // change this test too.
    it("does not fence the assignee's second run off linking an approval to its own pending review", async () => {
      allowCommentDecide();
      mockIssueService.getById.mockResolvedValue(await lockedPendingReviewForOwner());

      const res = await request(await createApp(ownerActorFromSweepRun()))
        .post(`/api/issues/${issueId}/approvals`)
        .send({ approvalId: "88888888-8888-4888-8888-888888888888" });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(mockIssueApprovalService.link).toHaveBeenCalled();
      expect(mockIssueService.assertPendingReviewRunOwnership).not.toHaveBeenCalled();
    });

    // The regression this fence must never cause. A peer reviewer holds no
    // checkout by construction, so widening the predicate past
    // `assigneeAgentId === actor` would deadlock every review stage.
    it("does not fence a non-assignee reviewer that holds no checkout", async () => {
      mockIssueService.getById.mockResolvedValue(
        await makePendingReviewIssueForAgent(peerAgentId, {
          assigneeAgentId: ownerAgentId,
          checkoutRunId: ownerRunId,
          executionRunId: ownerRunId,
        }),
      );

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "done", comment: "Stage decision." });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.assertPendingReviewRunOwnership).not.toHaveBeenCalled();
    });

    // An unlocked assigned in_review row is exactly what #1117 made checkoutable.
    it("does not fence an unlocked pending in_review row", async () => {
      mockIssueService.getById.mockResolvedValue(
        await lockedPendingReviewForOwner({ checkoutRunId: null, executionRunId: null }),
      );

      const res = await request(await createApp(ownerActorFromSweepRun()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "done", comment: "Stage decision." });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.assertPendingReviewRunOwnership).not.toHaveBeenCalled();
    });

    it("refuses an approval-shaped comment from a second run of the assignee", async () => {
      const { conflict } = await vi.importActual<typeof import("../errors.js")>("../errors.js");
      const reviewBody = "## Review: APPROVED";
      mockIssueService.getById.mockResolvedValue(await lockedPendingReviewForOwner());
      allowCommentDecide();
      mockIssueService.assertPendingReviewRunOwnership.mockRejectedValue(
        conflict("Issue run ownership conflict", { issueId }),
      );

      const res = await request(await createApp(ownerActorFromSweepRun()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: reviewBody });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      // Neither the comment nor the `done` transition lands.
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    // The fence is scoped to the auto-approval branch, not to commenting: a
    // losing run must still be able to leave its findings on the thread.
    it("still accepts an ordinary comment from a second run of the assignee", async () => {
      mockIssueService.getById.mockResolvedValue(await lockedPendingReviewForOwner());
      allowCommentDecide();
      mockIssueService.addComment.mockResolvedValue({
        id: "comment-handoff",
        issueId,
        companyId,
        body: "Run B handing off.",
        createdAt: new Date(),
        updatedAt: new Date(),
        authorAgentId: ownerAgentId,
        authorUserId: null,
      });

      const res = await request(await createApp(ownerActorFromSweepRun()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Run B handing off." });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(mockIssueService.assertPendingReviewRunOwnership).not.toHaveBeenCalled();
    });

    it("lets the lock-holding run resolve its own stage by approval comment", async () => {
      const reviewBody = "## Review: APPROVED";
      mockIssueService.getById.mockResolvedValue(await lockedPendingReviewForOwner());
      allowCommentDecide();
      mockIssueService.addComment.mockResolvedValue({
        id: "comment-owner-approval",
        issueId,
        companyId,
        body: reviewBody,
        createdAt: new Date(),
        updatedAt: new Date(),
        authorAgentId: ownerAgentId,
        authorUserId: null,
      });

      const res = await request(await createApp(ownerActor()))
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: reviewBody });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(mockIssueService.assertPendingReviewRunOwnership).not.toHaveBeenCalled();
      expect(mockIssueService.update).toHaveBeenCalled();
    });

    // BLO-22666 AC3: the stage is pinned to an agent that is NOT the assignee, so
    // the ordinary checkout predicate can never match it. Reverting the route
    // flag drops `allowExecutionStageParticipantClaim` and the claim never
    // reaches the service.
    it("passes the participant-claim flag for a drifted currentParticipant", async () => {
      mockIssueService.getById.mockResolvedValue(
        await makePendingReviewIssueForAgent(peerAgentId, { assigneeAgentId: ownerAgentId }),
      );

      const res = await request(await createApp(peerActor()))
        .post(`/api/issues/${issueId}/checkout`)
        .send({ agentId: peerAgentId, expectedStatuses: ["in_review"] });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.checkout).toHaveBeenCalledWith(
        issueId,
        peerAgentId,
        ["in_review"],
        expect.any(String),
        expect.objectContaining({ allowExecutionStageParticipantClaim: true }),
      );
    });

    it("does not offer the participant claim to an agent the stage is not pinned to", async () => {
      mockIssueService.getById.mockResolvedValue(
        await makePendingReviewIssueForAgent(staleAgentId, { assigneeAgentId: ownerAgentId }),
      );

      await request(await createApp(peerActor()))
        .post(`/api/issues/${issueId}/checkout`)
        .send({ agentId: peerAgentId, expectedStatuses: ["in_review"] });

      expect(mockIssueService.checkout).toHaveBeenCalledWith(
        issueId,
        peerAgentId,
        ["in_review"],
        expect.any(String),
        expect.objectContaining({ allowExecutionStageParticipantClaim: false }),
      );
    });
  });

  it("rejects peer-agent status updates that would clear a recovery action they do not own", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" }),
    );
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId,
    } as never);

    const res = await request(await createApp(peerActor())).patch(`/api/issues/${issueId}`).send({ status: "todo" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Agent cannot resolve another owner's recovery action");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("blocks peer-agent source mutations while another agent owns the active recovery action", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: null }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(makeRecoveryAction({
      ownerAgentId,
    }) as never);

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "todo" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Agent cannot resolve another owner's recovery action");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("allows the recovery owner to mutate their active recovery source issue", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: null }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(makeRecoveryAction({
      ownerAgentId,
    }) as never);

    const res = await request(await createApp(ownerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "todo" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({ status: "todo", actorAgentId: ownerAgentId }),
    );
  });

  it("lets board users mutate source issues regardless of active recovery action ownership", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: null }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(makeRecoveryAction({
      ownerAgentId,
    }) as never);

    const res = await request(await createApp(boardActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "todo" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({ status: "todo", actorAgentId: null }),
    );
  });

  it("rejects peer-agent recovery resolution on a board-owned source issue", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" }),
    );
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId,
    } as never);

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({
        actionId: recoveryActionId,
        outcome: "restored",
        sourceIssueStatus: "done",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Agent cannot resolve another owner's recovery action");
    expect(mockIssueRecoveryActionService.resolveActiveForIssue).not.toHaveBeenCalled();
  });

  it("allows the named recovery owner to resolve a board-owned source issue", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" }),
    );
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" }),
      ...patch,
    }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId,
    } as never);

    const res = await request(await createApp(ownerActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({
        actionId: recoveryActionId,
        outcome: "restored",
        sourceIssueStatus: "done",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalled();
    expect(mockIssueRecoveryActionService.resolveActiveForIssue).toHaveBeenCalled();
  });

  it("wakes the assigned agent when recovery resolution restores a source issue to todo", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }),
    );
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }),
      ...patch,
    }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId,
    } as never);

    const res = await request(await createApp(ownerActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({
        actionId: recoveryActionId,
        outcome: "restored",
        sourceIssueStatus: "todo",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      ownerAgentId,
      expect.objectContaining({
        reason: "issue_recovery_action_restored",
        payload: expect.objectContaining({
          issueId,
          recoveryActionId,
          mutation: "recovery_action_resolution",
        }),
      }),
    );
  });

  it("uses the authorization decision path for assignment changes", async () => {
    const decide = vi.fn(async (input: { action: string }) => ({
      allowed: input.action === "issue:mutate",
      action: input.action,
      reason: input.action === "issue:mutate" ? "allow_company_agent" : "deny_policy_restricted",
      explanation:
        input.action === "issue:mutate"
          ? "Allowed by test issue boundary."
          : "Target agent requires approval before task assignment.",
    }));
    decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:mutate",
      action: input.action,
      reason: input.action === "issue:mutate" ? "allow_self" : "deny_policy_restricted",
      explanation:
        input.action === "issue:mutate"
          ? "Allowed because the actor owns the assigned issue."
          : "Target agent requires approval before task assignment.",
    }));
    (mockAccessService as any).decide = decide;
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));
    mockAgentService.resolveByReference.mockResolvedValue({
      ambiguous: false,
      agent: makeAgent(peerAgentId),
    });

    const app = await createApp(ownerActor());
    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({ assigneeAgentId: peerAgentId });

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("requires approval");
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({
      action: "tasks:assign",
      resource: expect.objectContaining({
        type: "issue",
        companyId,
        issueId,
        assigneeAgentId: peerAgentId,
      }),
    }));
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("uses the company-scope fast path on the issue list route", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => {
      if (input.action === "company_scope:read") {
        return {
          allowed: true,
          action: input.action,
          reason: "allow_explicit_grant",
          explanation: "Allowed by test company scope.",
        };
      }
      if (input.action === "issue:read") {
        throw new Error("issue:read should not be evaluated for company-scope readers");
      }
      return {
        allowed: true,
        action: input.action,
        reason: "allow_test_default",
        explanation: "Allowed by test default.",
      };
    });

    const app = await createApp(boardActor());
    const res = await request(app).get(`/api/companies/${companyId}/issues`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual([expect.objectContaining({ id: issueId })]);
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
      action: "company_scope:read",
      resource: { type: "company", companyId },
    }));
    expect(mockAccessService.decide).not.toHaveBeenCalledWith(expect.objectContaining({
      action: "issue:read",
    }));
  });

  it("rejects the checked-out owner without a run id on attachment upload (401)", async () => {
    // Regression: an agent-authenticated client (e.g. the CLI's attachment:upload)
    // that fails to send X-Paperclip-Run-Id must be rejected — mutating your own
    // in-progress checkout requires proving run ownership.
    const app = await createApp({
      type: "agent",
      agentId: ownerAgentId,
      companyId,
      source: "agent_key",
      // intentionally no runId
    });

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues/${issueId}/attachments`)
      .attach("file", Buffer.from("report"), { filename: "report.html", contentType: "text/html" });

    expect(res.status, JSON.stringify(res.body)).toBe(401);
    expect(res.body.error).toBe("Agent run id required");
    expect(mockStorageService.putFile).not.toHaveBeenCalled();
  });

  it("stores the authenticated agent run id when creating work products", async () => {
    const app = await createApp(ownerActor());

    await request(app).post(`/api/issues/${issueId}/work-products`).send({
      type: "artifact",
      provider: "test",
      title: "Artifact",
    }).expect(201);

    expect(mockWorkProductService.createForIssue).toHaveBeenCalledWith(
      issueId,
      companyId,
      expect.objectContaining({ createdByRunId: ownerRunId }),
    );
  });

  it("rejects agent-created work products with a forged run id", async () => {
    const app = await createApp(ownerActor());

    const res = await request(app).post(`/api/issues/${issueId}/work-products`).send({
      type: "artifact",
      provider: "test",
      title: "Artifact",
      createdByRunId: "66666666-6666-4666-8666-666666666666",
    });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("createdByRunId must match the authenticated agent run");
    expect(mockWorkProductService.createForIssue).not.toHaveBeenCalled();
  });

  it("rejects work product updates with a forged agent run id", async () => {
    const app = await createApp(ownerActor());

    const res = await request(app).patch("/api/work-products/product-1").send({
      createdByRunId: "66666666-6666-4666-8666-666666666666",
    });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("createdByRunId must match the authenticated agent run");
    expect(mockWorkProductService.update).not.toHaveBeenCalled();
  });

  it("clears webhook provenance when an actor updates a work product (BLO-19566)", async () => {
    // Productivity review treats a PR row carrying system webhook source-trust
    // as progress-eligible evidence, keyed on `updatedAt`. Conditionally
    // spreading the actor's resolved trust left that system stamp in place on
    // an actor edit while the update refreshed `updatedAt`, so an assignee
    // could PATCH a stale webhook row into fresh, trusted evidence about their
    // own issue. An actor write now always restamps provenance.
    const app = await createApp(ownerActor());

    const res = await request(app).patch("/api/work-products/product-1").send({
      status: "merged",
      url: "https://github.com/Blockcast/paperclip/pull/999",
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockWorkProductService.update).toHaveBeenCalledWith(
      "product-1",
      expect.objectContaining({ sourceTrust: null }),
    );
  });

  it("rejects board-created work products with a foreign-company run id", async () => {
    const app = await createApp(
      boardActor(),
      createRunContextDb({}, [{
        id: "66666666-6666-4666-8666-666666666666",
        companyId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        agentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        agentCompanyId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        contextSnapshot: {},
      }]),
    );

    const res = await request(app).post(`/api/issues/${issueId}/work-products`).send({
      type: "artifact",
      provider: "test",
      title: "Artifact",
      createdByRunId: "66666666-6666-4666-8666-666666666666",
    });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("createdByRunId is not valid for this company");
    expect(mockWorkProductService.createForIssue).not.toHaveBeenCalled();
  });

  it("defaults agent-created root follow-up issues to inherit the current run workspace", async () => {
    // Root creates by agents pass the low-trust boundary guard only with
    // company-scope read; grant it here so the workspace-inheritance path
    // (the test subject) is what's exercised.
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed:
        input.action === "tasks:assign" ||
        input.action === "issue:read" ||
        input.action === "issue:mutate" ||
        input.action === "company_scope:read",
      action: input.action,
      reason: "allow_test_default",
      explanation: "Allowed by test default.",
    }));
    const app = await createApp(
      ownerActor(),
      createRunContextDb({
        issueId,
        executionWorkspaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }),
    );

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        title: "Follow-up in same worktree",
        projectId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        title: "Follow-up in same worktree",
        inheritExecutionWorkspaceFromIssueId: issueId,
        runDerivedWorkspaceInheritance: true,
      }),
    );
  });

  it("preserves explicit workspace choices on agent-created root issues", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed:
        input.action === "tasks:assign" ||
        input.action === "issue:read" ||
        input.action === "issue:mutate" ||
        input.action === "company_scope:read",
      action: input.action,
      reason: "allow_test_default",
      explanation: "Allowed by test default.",
    }));
    const app = await createApp(
      ownerActor(),
      createRunContextDb({
        issueId,
        executionWorkspaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }),
    );

    const explicitExecutionWorkspaceId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        title: "Explicit different workspace",
        executionWorkspaceId: explicitExecutionWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        title: "Explicit different workspace",
        executionWorkspaceId: explicitExecutionWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
      }),
    );
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.not.objectContaining({
        inheritExecutionWorkspaceFromIssueId: issueId,
      }),
    );
  });

  describe("task watchdog scope grants", () => {
    const watchdogRunId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab";
    const watchdogReportIssueId = "cccccccc-cccc-4ccc-8ccc-cccccccccccd";

    // The watchdog agent (peerAgentId) is NOT the assignee of the watched issue
    // (ownerAgentId), so the base authorization boundary (issue:mutate) denies.
    // The watchdog scope must grant the mutation regardless.
    function watchdogActor(runId: string = watchdogRunId) {
      return {
        type: "agent",
        agentId: peerAgentId,
        companyId,
        source: "agent_key",
        runId,
      };
    }

    function createWatchdogDb(options: {
      watchedIssueId?: string;
      watchdogIssueId?: string | null;
      ancestryParentId?: string | null;
      watchdogRows?: Record<string, unknown>[];
      deniedWriteLookup?: DeniedWriteLookupStub;
    } = {}) {
      const watchedIssueId = options.watchedIssueId ?? issueId;
      const runRows = [{
        id: watchdogRunId,
        companyId,
        agentId: peerAgentId,
        contextSnapshot: { taskWatchdog: { watchedIssueId, stopFingerprint: "task_watchdog_stop:test" } },
      }];
      const watchdogRows = options.watchdogRows ?? [{
        id: "dddddddd-dddd-4ddd-8ddd-ddddddddddde",
        companyId,
        issueId: watchedIssueId,
        watchdogAgentId: peerAgentId,
        watchdogIssueId: options.watchdogIssueId ?? watchdogReportIssueId,
        status: "active",
      }];
      const ancestryRows = [{
        id: "ancestry",
        companyId,
        parentId: options.ancestryParentId ?? null,
      }];
      const rowsForSelection = (selection: Record<string, unknown>) => {
        const keys = Object.keys(selection);
        if (keys.includes("entityId")) return [];
        if (keys.includes("contextSnapshot")) return runRows;
        if (keys.includes("watchdogAgentId")) return watchdogRows;
        if (keys.includes("parentId")) return ancestryRows;
        if (keys.includes("status")) return [];
        if (keys.includes("agentCompanyId")) return runRows;
        return [{ id: peerAgentId, companyId, permissions: {}, role: "engineer", reportsTo: null }];
      };
      const buildQuery = (selection: Record<string, unknown>) => {
        const makeWhereResult = (where: unknown) => ({
          orderBy: vi.fn(async () => []),
          // Same `hasRecentDeniedIssueWriteLog` lookup as the top-level factory.
          // It must not fall through to `rowsForSelection`, which would collide
          // with the ancestry-row branch above via the shared "parentId" key.
          limit: deniedWriteLookupLimitStub(selection, where, options.deniedWriteLookup ?? {}),
          then: async (resolve: (rows: unknown[]) => unknown) => resolve(rowsForSelection(selection)),
        });
        const query = {
          innerJoin: vi.fn(() => query),
          where: vi.fn((where: unknown) => makeWhereResult(where)),
        };
        return query;
      };
      const select = vi.fn((selection: Record<string, unknown> = {}) => ({
        from: vi.fn(() => buildQuery(selection)),
      }));
      // Denial recording enforces its aggregate bound inside `db.transaction`
      // and fails closed, so a stub transaction that hands back an unusable
      // executor records nothing at all — see the top-level factory.
      const tx = {
        execute: vi.fn(async () => undefined),
        select,
        // PEN-5682: the same two-shape `values()` the top-level factory
        // explains — `enqueueCommentEffects` ends in `.onConflictDoNothing`.
        insert: vi.fn(() => ({
          values: vi.fn(() => {
            const result = Promise.resolve(undefined) as Promise<undefined> & {
              onConflictDoNothing: () => Promise<undefined>;
            };
            result.onConflictDoNothing = () => Promise.resolve(undefined);
            return result;
          }),
        })),
      };
      return {
        transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(tx),
        execute: tx.execute,
        select,
      };
    }

    // The base boundary always denies a cross-agent issue:mutate; only the
    // watchdog scope can widen access. Denying it here proves the grant works.
    function denyBaseBoundary() {
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: input.action === "company_scope:read" || input.action === "issue:read" || input.action === "tasks:assign",
        action: input.action,
        reason:
          input.action === "company_scope:read" || input.action === "issue:read" || input.action === "tasks:assign"
            ? "allow_explicit_grant"
            : "deny_missing_grant",
        explanation: "Watchdog test boundary default.",
      }));
    }

    it("allows both POST comments and PATCH {comment} for a valid watchdog-scoped current run", async () => {
      denyBaseBoundary();
      const watchedIssue = makeIssue({
        assigneeAgentId: ownerAgentId,
        executionRunId: watchdogRunId,
      });
      mockIssueService.getById.mockResolvedValue(watchedIssue);
      mockIssueService.update.mockResolvedValue(watchedIssue);

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const postRes = await request(app).post(`/api/issues/${issueId}/comments`).send({ body: "Watchdog finding" });
      expect(postRes.status, JSON.stringify(postRes.body)).toBe(201);
      expect(mockIssueService.addComment).toHaveBeenCalledTimes(1);

      mockIssueService.addComment.mockClear();
      mockIssueService.update.mockClear();

      const patchRes = await request(app).patch(`/api/issues/${issueId}`).send({ comment: "Watchdog finding" });
      expect(patchRes.status, JSON.stringify(patchRes.body)).toBe(200);
      expect(mockIssueService.addComment).toHaveBeenCalledTimes(1);
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["in_progress"],
      ["blocked"],
      ["todo"],
    ])("lets a watchdog run transition a watched issue to %s", async (status) => {
      denyBaseBoundary();
      mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", assigneeAgentId: ownerAgentId }));
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue({ assigneeAgentId: ownerAgentId }),
        ...patch,
      }));

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app).patch(`/api/issues/${issueId}`).send({ status });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(issueId, expect.objectContaining({ status }));
    });

    it("lets a watchdog run transition a watched issue to in_review with a live review path", async () => {
      denyBaseBoundary();
      mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", assigneeAgentId: ownerAgentId }));
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue({ assigneeAgentId: ownerAgentId }),
        ...patch,
      }));
      // A pending interaction is a valid review path, so the agent in_review guard
      // is satisfied — this isolates the test to the watchdog boundary grant.
      mockIssueThreadInteractionService.listForIssue.mockResolvedValue([
        { kind: "request_confirmation", status: "pending" },
      ] as never);

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app).patch(`/api/issues/${issueId}`).send({ status: "in_review" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(issueId, expect.objectContaining({ status: "in_review" }));
    });

    it("rejects stale watchdog source mutations when revalidation finds a live path", async () => {
      denyBaseBoundary();
      mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", assigneeAgentId: ownerAgentId }));
      mockTaskWatchdogService.revalidateMutationScope.mockResolvedValueOnce({
        allowed: false,
        reason:
          "Task-watchdog review is stale because the watched subtree now has a live, waiting, already-reviewed, or not-applicable path; refresh the source state before mutating it.",
        classification: { state: "live", liveIssueIds: [issueId] },
      });

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app).patch(`/api/issues/${issueId}`).send({ status: "blocked" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.error).toContain("Task-watchdog review is stale");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("suppresses watchdog follow-up creation when current source revalidation is live", async () => {
      denyBaseBoundary();
      mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));
      mockTaskWatchdogService.revalidateMutationScope.mockResolvedValueOnce({
        allowed: false,
        reason:
          "Task-watchdog review is stale because the watched subtree now has a live, waiting, already-reviewed, or not-applicable path; refresh the source state before mutating it.",
        classification: { state: "live", liveIssueIds: [issueId] },
      });

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app)
        .post(`/api/issues/${issueId}/children`)
        .send({ title: "Stale follow-up", status: "todo" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.error).toContain("Task-watchdog review is stale");
      expect(mockIssueService.createChild).not.toHaveBeenCalled();
    });

    it("serializes watchdog accepted-plan follow-ups behind one active child lane", async () => {
      denyBaseBoundary();
      mockIssueService.list.mockResolvedValue([]);
      mockAgentService.resolveByReference.mockImplementation(async (_companyId: string, reference: string) => ({
        ambiguous: false,
        agent: reference === ownerAgentId ? makeAgent(ownerAgentId) : null,
      }));
      mockIssueService.getById.mockImplementation(async (id: string) => {
        if (id === watchdogReportIssueId) {
          return makeIssue({
            id: watchdogReportIssueId,
            originKind: "task_watchdog",
            status: "in_progress",
            assigneeAgentId: peerAgentId,
          });
        }
        return makeIssue({ assigneeAgentId: ownerAgentId });
      });

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app)
        .post(`/api/issues/${issueId}/accepted-plan-decompositions`)
        .send({
          acceptedPlanRevisionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          children: [
            { title: "Fix watchdog authorization", assigneeAgentId: ownerAgentId },
            { title: "Fix watchdog startup race", assigneeAgentId: ownerAgentId },
          ],
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const decompositionInput = mockIssueService.decomposeAcceptedPlan.mock.calls[0]?.[1];
      const children = decompositionInput.children as Array<Record<string, unknown>>;
      expect(children).toHaveLength(2);
      expect(children[0]).toEqual(expect.objectContaining({
        title: "Fix watchdog authorization",
        status: "todo",
        assigneeAgentId: ownerAgentId,
      }));
      expect(children[1]).toEqual(expect.objectContaining({
        title: "Fix watchdog startup race",
        status: "blocked",
        assigneeAgentId: ownerAgentId,
        blockedByIssueIds: [children[0]?.id],
      }));
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledTimes(1);
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        ownerAgentId,
        expect.objectContaining({
          payload: expect.objectContaining({ issueId: children[0]?.id }),
        }),
      );
      expect(mockIssueService.update).toHaveBeenCalledWith(
        watchdogReportIssueId,
        expect.objectContaining({
          status: "blocked",
          blockedByIssueIds: [children[0]?.id],
          actorAgentId: peerAgentId,
        }),
      );
    });

    it("looks up deferred plan acceptances right after accepted-plan decomposition, and tolerates failure", async () => {
      const decompose = async () =>
        request(await createApp(ownerActor()))
          .post(`/api/issues/${issueId}/accepted-plan-decompositions`)
          .send({
            acceptedPlanRevisionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            children: [{ title: "Implement backend" }],
          });

      mockIssueService.listPlanAcceptancesDeferredBy.mockRejectedValueOnce(new Error("boom"));
      expect((await decompose()).status).toBe(200);

      mockIssueService.listPlanAcceptancesDeferredBy.mockClear();
      mockLogActivity.mockRejectedValueOnce(new Error("boom") as never);
      expect((await decompose()).status).toBe(500);
      expect(mockIssueService.listPlanAcceptancesDeferredBy).toHaveBeenCalledTimes(1);
    });

    it("preserves normal accepted-plan decomposition parallel wakeups outside watchdog context", async () => {
      mockAgentService.resolveByReference.mockImplementation(async (_companyId: string, reference: string) => ({
        ambiguous: false,
        agent: reference === ownerAgentId ? makeAgent(ownerAgentId) : null,
      }));
      const app = await createApp(ownerActor());
      const res = await request(app)
        .post(`/api/issues/${issueId}/accepted-plan-decompositions`)
        .send({
          acceptedPlanRevisionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          children: [
            { title: "Implement backend", assigneeAgentId: ownerAgentId },
            { title: "Implement frontend", assigneeAgentId: ownerAgentId },
          ],
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const decompositionInput = mockIssueService.decomposeAcceptedPlan.mock.calls[0]?.[1];
      const children = decompositionInput.children as Array<Record<string, unknown>>;
      expect(children).toHaveLength(2);
      expect(children[0]).toEqual(expect.objectContaining({ status: "todo" }));
      expect(children[1]).toEqual(expect.objectContaining({ status: "todo" }));
      expect(children[1]?.blockedByIssueIds).toBeUndefined();
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledTimes(2);
      expect(mockHeartbeatService.wakeup).toHaveBeenNthCalledWith(
        1,
        ownerAgentId,
        expect.objectContaining({
          payload: expect.objectContaining({ issueId: children[0]?.id }),
        }),
      );
      expect(mockHeartbeatService.wakeup).toHaveBeenNthCalledWith(
        2,
        ownerAgentId,
        expect.objectContaining({
          payload: expect.objectContaining({ issueId: children[1]?.id }),
        }),
      );
      expect(mockIssueService.update).not.toHaveBeenCalledWith(
        watchdogReportIssueId,
        expect.anything(),
      );
    });

    it("lets a watchdog run reassign a watched issue to an active same-company agent", async () => {
      denyBaseBoundary();
      mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue({ assigneeAgentId: ownerAgentId }),
        ...patch,
      }));
      mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: makeAgent(peerAgentId) });

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app).patch(`/api/issues/${issueId}`).send({ assigneeAgentId: peerAgentId });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ assigneeAgentId: peerAgentId }),
      );
    });

    it("still denies a watchdog run mutating an issue outside the watched subtree", async () => {
      denyBaseBoundary();
      mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));

      // The watched issue is a different issue, and the target's ancestry chain
      // (parentId === null) never reaches it, so it is outside the subtree.
      const outsideWatched = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeef";
      const app = await createApp(
        watchdogActor(),
        createWatchdogDb({ watchedIssueId: outsideWatched, ancestryParentId: null }),
      );
      const res = await request(app).patch(`/api/issues/${issueId}`).send({ status: "blocked" });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Task-watchdog runs can only mutate the watched issue subtree.");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    // BLO-22856: checkout ran no watchdog gate at all, so a watchdog run could
    // take the lock on an issue outside the watched subtree and then be refused
    // by release, which does run the gate. No race and no third actor required —
    // here the run IS the assignee, so `tasks:assign` is never even consulted
    // and checkout was previously authorized by nothing but company access.
    it("denies a watchdog run checking out an issue outside the watched subtree", async () => {
      denyBaseBoundary();
      const issueRow = makeIssue({
        status: "blocked",
        assigneeAgentId: peerAgentId,
        checkoutRunId: null,
        executionRunId: null,
        executionLockedAt: null,
      });
      mockIssueService.getById.mockResolvedValue(issueRow);

      const outsideWatched = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeef";
      const app = await createApp(
        watchdogActor(),
        createWatchdogDb({ watchedIssueId: outsideWatched, ancestryParentId: null }),
      );
      const res = await request(app)
        .post(`/api/issues/${issueId}/checkout`)
        .send({ agentId: peerAgentId, expectedStatuses: ["blocked"] });

      // Same 403 release returns for this run/issue pair.
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Task-watchdog runs can only mutate the watched issue subtree.");
      expect(mockIssueService.checkout).not.toHaveBeenCalled();
      expect(issueRow).toMatchObject({
        status: "blocked",
        checkoutRunId: null,
        executionRunId: null,
        executionLockedAt: null,
      });
    });

    // The other half of the gate: an in-subtree watchdog scope widens past the
    // ordinary boundary (denied here by `denyBaseBoundary`) exactly as it does
    // on release, so checkout must still succeed.
    it("still allows a watchdog run to check out an issue inside the watched subtree", async () => {
      denyBaseBoundary();
      mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: peerAgentId }));

      const actor = watchdogActor();
      const app = await createApp(actor, createWatchdogDb());
      const res = await request(app)
        .post(`/api/issues/${issueId}/checkout`)
        .send({ agentId: peerAgentId, expectedStatuses: ["blocked"] });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.checkout).toHaveBeenCalledWith(
        issueId,
        peerAgentId,
        ["blocked"],
        actor.runId,
        {
          allowSourceScopedRecoveryOwner: false,
          allowExecutionStageParticipantClaim: false,
          recoveryActionId: null,
          recoveryActionStatus: null,
        },
      );
    });

    // BLO-24699 review: the shared approval-link evaluator initially carried no
    // watchdog gate at all, so a watchdog run could attach approvals anywhere its
    // agent would ordinarily pass issue:mutate. These two pin the gate AND its
    // ordering: the issue below is owned by the watchdog's own run, so
    // `isCurrentIssueExecutionRun` returns true and would allow the link outright
    // if the subtree check were ordered after it rather than before.
    it("denies a watchdog run linking an approval to an issue outside the watched subtree", async () => {
      denyBaseBoundary();
      mockIssueService.getById.mockResolvedValue(makeIssue({
        status: "in_progress",
        assigneeAgentId: peerAgentId,
        checkoutRunId: watchdogRunId,
        executionRunId: watchdogRunId,
      }));

      const outsideWatched = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeef";
      const app = await createApp(
        watchdogActor(),
        createWatchdogDb({ watchedIssueId: outsideWatched, ancestryParentId: null }),
      );
      const res = await request(app)
        .post(`/api/issues/${issueId}/approvals`)
        .send({ approvalId: "88888888-8888-4888-8888-888888888888" });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Task-watchdog runs can only mutate the watched issue subtree.");
      expect(mockIssueApprovalService.link).not.toHaveBeenCalled();
    });

    it("still allows a watchdog run to link an approval inside the watched subtree", async () => {
      denyBaseBoundary();
      mockIssueService.getById.mockResolvedValue(makeIssue({
        status: "in_progress",
        assigneeAgentId: peerAgentId,
        checkoutRunId: watchdogRunId,
        executionRunId: watchdogRunId,
      }));

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app)
        .post(`/api/issues/${issueId}/approvals`)
        .send({ approvalId: "88888888-8888-4888-8888-888888888888" });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(mockIssueApprovalService.link).toHaveBeenCalled();
    });

    // BLO-24699 review (Ally, PR #1271): the case the two above do not cover. An
    // in-subtree, fresh watchdog run used to short-circuit this route to "allow"
    // before the evaluator ever ran, so a watchdog could link approvals to a
    // peer's checked-out issue that the create door refuses for the same pair.
    // The boundary is allowed here (and the checkout-management override is
    // not) so the refusal provably comes from the evaluator's assignee branch,
    // the same 409 the create door answers.
    it("refuses a watchdog run linking an approval to an in-subtree issue whose checkout it does not own", async () => {
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: input.action !== "tasks:manage_active_checkouts",
        action: input.action,
        reason: input.action !== "tasks:manage_active_checkouts" ? "allow_explicit_grant" : "deny_missing_grant",
        explanation: "Watchdog test boundary default.",
      }));
      mockIssueService.getById.mockResolvedValue(makeIssue({
        status: "in_progress",
        assigneeAgentId: ownerAgentId,
        checkoutRunId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbc",
        executionRunId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbc",
      }));

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app)
        .post(`/api/issues/${issueId}/approvals`)
        .send({ approvalId: "88888888-8888-4888-8888-888888888888" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details.reason).toBe("deny_active_checkout");
      expect(mockIssueApprovalService.link).not.toHaveBeenCalled();
    });

    it("still enforces normal assignment guards for watchdog reassignment", async () => {
      // Base boundary denied AND tasks:assign denied: the watchdog grant lets the
      // mutation past the ownership boundary, but the assignment guard must still bite.
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: input.action === "company_scope:read",
        action: input.action,
        reason: input.action === "company_scope:read" ? "allow_explicit_grant" : "deny_policy_restricted",
        explanation:
          input.action === "tasks:assign"
            ? "Target agent requires approval before task assignment."
            : "Watchdog test boundary default.",
      }));
      mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));
      mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: makeAgent(peerAgentId) });

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app).patch(`/api/issues/${issueId}`).send({ assigneeAgentId: peerAgentId });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toContain("requires approval");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("denies both POST comments and PATCH {comment} for an invalid watchdog-scoped current run", async () => {
      // Run context claims a watched issue, but no active persisted watchdog backs it.
      const app = await createApp(
        watchdogActor(),
        createWatchdogDb({ watchdogRows: [] }),
      );
      mockIssueService.getById.mockResolvedValue(makeIssue({
        assigneeAgentId: peerAgentId,
        executionRunId: watchdogRunId,
      }));

      const postRes = await request(app).post(`/api/issues/${issueId}/comments`).send({ body: "Invalid watchdog" });
      const patchRes = await request(app).patch(`/api/issues/${issueId}`).send({ comment: "Invalid watchdog" });

      expect(postRes.status, JSON.stringify(postRes.body)).toBe(403);
      expect(patchRes.status, JSON.stringify(patchRes.body)).toBe(403);
      expect(postRes.body.error).toBe("Task-watchdog run context is not backed by an active persisted watchdog.");
      expect(patchRes.body.error).toBe("Task-watchdog run context is not backed by an active persisted watchdog.");
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
      expect(mockIssueService.update).not.toHaveBeenCalled();
      const deniedWriteLogs = mockLogActivity.mock.calls
        .map(([, entry]) => entry as { action?: string; details?: { attemptedAction?: string; reason?: string } })
        .filter((entry) => entry.action === "issue_write_denied");
      expect(deniedWriteLogs).toEqual([
        expect.objectContaining({
          details: expect.objectContaining({
            attemptedAction: "issue:comment",
            reason: "deny_task_watchdog_scope",
          }),
        }),
        expect.objectContaining({
          details: expect.objectContaining({
            attemptedAction: "issue:mutate",
            reason: "deny_task_watchdog_scope",
          }),
        }),
      ]);
    });
  });

  // BLO-18289 (decision on BLO-18163). A tasks:assign holder who manages the
  // assignee may PATCH coordination metadata — blocker edges, priority,
  // project, parent, milestone — on an issue assigned to someone else, so the
  // agent who curates the dependency graph is not structurally locked out of
  // it. Work content and `status` stay behind the original boundary.
  describe("coordination-metadata allowlist", () => {
    // The real grant+manager-chain logic lives in decideBase and is covered in
    // authorization-service.test.ts; here we drive the route wiring, so
    // issue:coordination_metadata is mocked as the authorization outcome.
    function coordinationHolderDecide(allowed: boolean) {
      return async (input: { action: string }) => ({
        allowed: input.action === "issue:read"
          || (input.action === "issue:coordination_metadata" && allowed),
        action: input.action,
        reason: input.action === "issue:coordination_metadata" && allowed
          ? "allow_explicit_grant"
          : input.action === "issue:read"
          ? "allow_company_agent"
          : "deny_missing_grant",
        explanation: "Coordination-metadata allowlist test decision.",
      });
    }

    // Assigned to ownerAgentId, parked (not checked out), so the only thing
    // that can let peerAgentId through is the coordination-metadata path.
    function otherAgentsParkedIssue(overrides: Record<string, unknown> = {}) {
      return makeIssue({ status: "todo", assigneeAgentId: ownerAgentId, ...overrides });
    }

    it("lets a tasks:assign holder clear a blocker edge on another agent's issue", async () => {
      mockIssueService.getById.mockResolvedValue(otherAgentsParkedIssue());
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ blockedByIssueIds: [] });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ blockedByIssueIds: [] }),
      );
    });

    it("emits an audit record naming the actor and the coordination path", async () => {
      mockIssueService.getById.mockResolvedValue(otherAgentsParkedIssue());
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

      await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ blockedByIssueIds: [], priority: "low" })
        .expect(200);

      expect(mockLogActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.coordination_metadata_updated",
          entityId: issueId,
          agentId: peerAgentId,
          details: expect.objectContaining({
            path: "coordination_metadata_allowlist",
            fields: expect.arrayContaining(["blockedByIssueIds", "priority"]),
            assigneeAgentId: ownerAgentId,
          }),
        }),
      );
    });

    it("still denies an agent that does not hold tasks:assign", async () => {
      mockIssueService.getById.mockResolvedValue(otherAgentsParkedIssue());
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(false));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ blockedByIssueIds: [] });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("does not let a holder rewrite another agent's description", async () => {
      mockIssueService.getById.mockResolvedValue(otherAgentsParkedIssue());
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ description: "Rewritten by a coordinator." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("does not let a holder retitle another agent's issue", async () => {
      mockIssueService.getById.mockResolvedValue(otherAgentsParkedIssue());
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ title: "Retitled by a coordinator." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    // `status` is excluded so no allowlisted field can terminate another
    // agent's run — that exclusion is what makes bypassing the in_progress
    // guard safe for the rest of the list.
    it("does not let a holder change status on another agent's issue", async () => {
      mockIssueService.getById.mockResolvedValue(otherAgentsParkedIssue());
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "cancelled" });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    // No partial application: the allowlisted half must not land either.
    it("rejects a mixed allowlisted + non-allowlisted PATCH as a whole", async () => {
      mockIssueService.getById.mockResolvedValue(otherAgentsParkedIssue());
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ blockedByIssueIds: [], description: "Smuggled in alongside a blocker edit." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.coordination_metadata_updated" }),
      );
    });

    it("allows a workspace rebind while the issue is parked", async () => {
      mockIssueService.getById.mockResolvedValue(otherAgentsParkedIssue());
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ projectWorkspaceId: "99999999-9999-4999-8999-999999999999" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
    });

    // Rebinding where a live run executes would repoint work in flight, so the
    // coordination path declines and the request falls through to ordinary
    // authorization — which denies a non-assignee at the boundary. The
    // invariant under test is that the rebind does not land and takes no
    // audit record, not the particular refusal code.
    it("refuses a workspace rebind while another agent holds the issue in_progress", async () => {
      mockIssueService.getById.mockResolvedValue(
        makeIssue({ status: "in_progress", assigneeAgentId: ownerAgentId, executionRunId: ownerRunId }),
      );
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ projectWorkspaceId: "99999999-9999-4999-8999-999999999999" });

      expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.coordination_metadata_updated" }),
      );
    });

    it("refuses a workspace rebind while another agent holds the issue in_review", async () => {
      mockIssueService.getById.mockResolvedValue(
        makeIssue({ status: "in_review", assigneeAgentId: ownerAgentId, executionRunId: ownerRunId }),
      );
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ projectWorkspaceId: "99999999-9999-4999-8999-999999999999" });

      expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.coordination_metadata_updated" }),
      );
    });

    it("refuses a project rebind while another agent holds an execution lock", async () => {
      mockIssueService.getById.mockResolvedValue(
        makeIssue({
          status: "in_progress",
          assigneeAgentId: ownerAgentId,
          executionRunId: ownerRunId,
          projectId: "88888888-8888-4888-8888-888888888888",
        }),
      );
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ projectId: "99999999-9999-4999-8999-999999999999" });

      expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.coordination_metadata_updated" }),
      );
    });

    it("refuses a parent rebind while another agent holds an execution lock", async () => {
      mockIssueService.getById.mockResolvedValue(
        makeIssue({ status: "in_progress", assigneeAgentId: ownerAgentId, executionRunId: ownerRunId }),
      );
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ parentId: "99999999-9999-4999-8999-999999999999" });

      expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.coordination_metadata_updated" }),
      );
    });

    // Cutting a stale blocker edge is the BLO-18163 use case and cannot
    // disturb a live run. Adding a new blocker is execution-sensitive because
    // queued continuations cancel when unresolved blockers are present.
    it("still allows blocker removal while the issue has an execution lock", async () => {
      const blockerId = "99999999-9999-4999-8999-999999999999";
      mockIssueService.getById.mockResolvedValue(
        makeIssue({
          status: "in_progress",
          assigneeAgentId: ownerAgentId,
          executionRunId: ownerRunId,
        }),
      );
      mockIssueService.getRelationSummaries.mockResolvedValue({
        blockedBy: [{ id: blockerId }],
        blocks: [],
      });
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ blockedByIssueIds: [] });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
    });

    it("allows partial blocker removal while the issue has an execution lock", async () => {
      const keptBlockerId = "88888888-8888-4888-8888-888888888888";
      const removedBlockerId = "99999999-9999-4999-8999-999999999999";
      mockIssueService.getById.mockResolvedValue(
        makeIssue({
          status: "in_progress",
          assigneeAgentId: ownerAgentId,
          executionRunId: ownerRunId,
        }),
      );
      mockIssueService.getRelationSummaries.mockResolvedValue({
        blockedBy: [{ id: keptBlockerId }, { id: removedBlockerId }],
        blocks: [],
      });
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ blockedByIssueIds: [keptBlockerId] });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalled();
    });

    it("refuses blocker addition while another agent holds an execution lock", async () => {
      mockIssueService.getById.mockResolvedValue(
        makeIssue({
          status: "in_progress",
          assigneeAgentId: ownerAgentId,
          executionRunId: ownerRunId,
        }),
      );
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ blockedByIssueIds: ["99999999-9999-4999-8999-999999999999"] });

      expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.coordination_metadata_updated" }),
      );
    });

    // The audit record must describe a write that happened. Emitting it next
    // to the authorization decision would log a mutation for every request
    // that clears the coordination check and is then rejected downstream.
    it("does not emit an audit record when the write itself fails", async () => {
      mockIssueService.getById.mockResolvedValue(otherAgentsParkedIssue());
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));
      mockIssueService.update.mockRejectedValue(new Error("write rejected downstream"));

      await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ blockedByIssueIds: [] });

      expect(mockLogActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.coordination_metadata_updated" }),
      );
    });

    // PR #814's lesson: the shared mutation helper backs ~two dozen routes, so
    // the allowlist must not have widened anything but PATCH.
    it("does not extend coordination authority to issue deletion", async () => {
      mockIssueService.getById.mockResolvedValue(otherAgentsParkedIssue());
      mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

      const res = await request(await createApp(peerActor())).delete(`/api/issues/${issueId}`);

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(mockIssueService.remove).not.toHaveBeenCalled();
    });

    // BLO-19912. A refused coordination attempt used to fall through to the
    // ordinary boundary and leave no trace of the coordination path at all, so
    // a rebind attempted against a live run — the thing an operator reviewing
    // this authority most wants to see — was invisible.
    describe("refusal records", () => {
      function refusalRecords() {
        return mockLogActivity.mock.calls
          .map(([, entry]) => entry as { action?: string; details?: Record<string, unknown> })
          .filter((entry) => entry.action === "issue.coordination_metadata_refused");
      }

      it("records an execution-lock refusal with the actor, issue, fields, and holding run", async () => {
        mockIssueService.getById.mockResolvedValue(
          makeIssue({ status: "in_progress", assigneeAgentId: ownerAgentId, executionRunId: ownerRunId }),
        );
        mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

        await request(await createApp(peerActor()))
          .patch(`/api/issues/${issueId}`)
          .send({ projectWorkspaceId: "99999999-9999-4999-8999-999999999999" });

        expect(mockLogActivity).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            action: "issue.coordination_metadata_refused",
            entityId: issueId,
            agentId: peerAgentId,
            details: expect.objectContaining({
              path: "coordination_metadata_allowlist",
              outcome: "refused",
              refusalReason: "execution_lock",
              fields: ["projectWorkspaceId"],
              blockedFields: ["projectWorkspaceId"],
              executionRunId: ownerRunId,
              assigneeAgentId: ownerAgentId,
            }),
          }),
          // Written inside the advisory-lock transaction, so publication has to
          // be handed back and fired after commit rather than inline.
          { deferPublish: true },
        );
      });

      // The two refusals have different remedies — wait for the run to finish
      // versus grant the actor tasks:assign — so an operator must be able to
      // tell them apart from the record alone.
      it("distinguishes an authorization denial from an execution-lock refusal", async () => {
        mockIssueService.getById.mockResolvedValue(otherAgentsParkedIssue());
        mockAccessService.decide.mockImplementation(coordinationHolderDecide(false));

        await request(await createApp(peerActor()))
          .patch(`/api/issues/${issueId}`)
          .send({ blockedByIssueIds: [] });

        // `boundaryReason`, not `authorizationReason`: this assertion sees the
        // argument handed to a mocked `logActivity`, so it passed happily while
        // the real sanitizer replaced the value with `***REDACTED***` on the way
        // to the row. The persisted value is pinned in
        // `issue-coordination-metadata-refusal-persistence.test.ts`, which is
        // the only level at which that bug is visible.
        expect(refusalRecords()).toEqual([
          expect.objectContaining({
            details: expect.objectContaining({
              refusalReason: "authorization_denied",
              boundaryReason: "deny_missing_grant",
              fields: ["blockedByIssueIds"],
            }),
          }),
        ]);
        expect(refusalRecords()[0]?.details).not.toHaveProperty("executionRunId");
      });

      // The gate was never reached: the assignee already holds ordinary
      // mutation authority, so there is no coordination attempt to record and
      // logging one would drown the real signal.
      it("does not record a refusal when the actor is the assignee", async () => {
        mockIssueService.getById.mockResolvedValue(
          makeIssue({ status: "todo", assigneeAgentId: ownerAgentId, executionRunId: null }),
        );
        mockAccessService.decide.mockImplementation(coordinationHolderDecide(false));

        await request(await createApp(ownerActor()))
          .patch(`/api/issues/${issueId}`)
          .send({ priority: "low" });

        expect(refusalRecords()).toEqual([]);
      });

      it("records no refusal when the coordination path is allowed", async () => {
        mockIssueService.getById.mockResolvedValue(otherAgentsParkedIssue());
        mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));

        await request(await createApp(peerActor()))
          .patch(`/api/issues/${issueId}`)
          .send({ blockedByIssueIds: [] })
          .expect(200);

        expect(refusalRecords()).toEqual([]);
        expect(mockLogActivity).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ action: "issue.coordination_metadata_updated" }),
        );
      });

      // Observability must never become a failure mode of the thing it
      // observes: the refusal itself is an authorization decision that has
      // already been made, so a logging fault leaves the outcome unchanged.
      //
      // Ally review of be5cd310d: asserting "some 4xx" would pass even if the
      // denial contract drifted, so pin it against the status and body the same
      // refusal produces with logging healthy.
      it("still refuses the write when recording the refusal fails", async () => {
        const lockedIssue = () =>
          makeIssue({ status: "in_progress", assigneeAgentId: ownerAgentId, executionRunId: ownerRunId });
        const rebind = { projectWorkspaceId: "99999999-9999-4999-8999-999999999999" };

        mockIssueService.getById.mockResolvedValue(lockedIssue());
        mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));
        const healthy = await request(await createApp(peerActor()))
          .patch(`/api/issues/${issueId}`)
          .send(rebind);

        mockIssueService.getById.mockResolvedValue(lockedIssue());
        mockAccessService.decide.mockImplementation(coordinationHolderDecide(true));
        mockLogActivity.mockRejectedValueOnce(new Error("activity log unavailable"));
        const withLoggingFault = await request(await createApp(peerActor()))
          .patch(`/api/issues/${issueId}`)
          .send(rebind);

        expect(healthy.status, JSON.stringify(healthy.body)).toBe(403);
        expect(withLoggingFault.status, JSON.stringify(withLoggingFault.body)).toBe(healthy.status);
        expect(withLoggingFault.body).toEqual(healthy.body);
        expect(mockIssueService.update).not.toHaveBeenCalled();
      });
    });

    // BLO-19951 (Ally's finding on PR #795, transferred to #870). The
    // recovery-action guard used to run unconditionally, so an
    // allowlist-confined patch still 403'd whenever the issue carried a
    // recovery action owned outside the actor's chain — precisely the
    // stranded-recovery population the gate exists to curate (BLO-19119).
    //
    // These tests construct a REAL active, foreign-owned recovery action
    // instead of stubbing the decision away. The tests above leave
    // getActiveForIssue at its `null` default, which is why none of them fail
    // when the carve-out is missing. `tasks:manage_active_checkouts` stays
    // denied throughout, so every escape hatch inside
    // assertRecoveryActionAuthority genuinely fails: the actor is neither the
    // assignee nor the recovery owner, and manages neither.
    describe("active recovery action owned by a third agent", () => {
      // Allows the coordination path AND ordinary issue:mutate, so the only
      // thing that can differ between the cases below is the patch shape —
      // not the actor's authorization surface.
      const coordinationHolderWithMutateDecide = async (input: { action: string }) => ({
        allowed: input.action === "issue:read"
          || input.action === "issue:mutate"
          || input.action === "issue:coordination_metadata",
        action: input.action,
        reason: input.action === "issue:coordination_metadata"
          ? "allow_explicit_grant"
          : input.action === "issue:read" || input.action === "issue:mutate"
          ? "allow_company_agent"
          : "deny_missing_grant",
        explanation: "BLO-19951 recovery carve-out test decision.",
      });

      // Owned by neither the actor (peer) nor the assignee (owner).
      function foreignOwnedRecoveryAction() {
        return makeRecoveryAction({ ownerAgentId: staleAgentId, returnOwnerAgentId: staleAgentId }) as never;
      }

      beforeEach(() => {
        mockIssueService.getById.mockResolvedValue(otherAgentsParkedIssue());
        mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(foreignOwnedRecoveryAction());
        mockAccessService.decide.mockImplementation(coordinationHolderWithMutateDecide);
      });

      it("lets an allowlisted coordination-metadata PATCH through and persists it", async () => {
        const res = await request(await createApp(peerActor()))
          .patch(`/api/issues/${issueId}`)
          .send({ blockedByIssueIds: [] });

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(mockIssueService.update).toHaveBeenCalledWith(
          issueId,
          expect.objectContaining({ blockedByIssueIds: [] }),
        );
      });

      // Control, not a regression test: `priority` is absent from
      // recoveryRelevantSourceMutationRequested, so it never reached the guard
      // even before the carve-out. Present to pin that the carve-out did not
      // disturb the allowlisted fields that were already passing.
      it("keeps a non-blocker allowlisted field working", async () => {
        const res = await request(await createApp(peerActor()))
          .patch(`/api/issues/${issueId}`)
          .send({ priority: "low" });

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(mockIssueService.update).toHaveBeenCalledWith(
          issueId,
          expect.objectContaining({ priority: "low" }),
        );
      });

      // A non-allowlisted field nulls the coordination decision, and for this
      // actor shape the assignee-ownership check at issues.ts:4533 then denies
      // *before* the recovery guard is reached. So the refusal is real but its
      // message is the ownership one, not the recovery one — asserted verbatim
      // here so a future reordering of those two gates is visible rather than
      // silently absorbed by a status-only assertion.
      it("still refuses a status PATCH from the same actor", async () => {
        const res = await request(await createApp(peerActor()))
          .patch(`/api/issues/${issueId}`)
          .send({ status: "todo" });

        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(res.body.error).toBe("Agent cannot mutate another agent's issue");
        expect(mockIssueService.update).not.toHaveBeenCalled();
      });

      it("still refuses an assigneeAgentId PATCH from the same actor", async () => {
        mockAgentService.resolveByReference.mockResolvedValue({
          agent: makeAgent(peerAgentId),
          ambiguous: false,
        });

        const res = await request(await createApp(peerActor()))
          .patch(`/api/issues/${issueId}`)
          .send({ assigneeAgentId: peerAgentId });

        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(res.body.error).toBe("Agent cannot mutate another agent's issue");
        expect(mockIssueService.update).not.toHaveBeenCalled();
      });

      // Smuggling a blocker edit alongside a status change must not borrow the
      // carve-out: the mixed body is not allowlist-confined.
      it("still refuses a mixed allowlisted + status PATCH", async () => {
        const res = await request(await createApp(peerActor()))
          .patch(`/api/issues/${issueId}`)
          .send({ blockedByIssueIds: [], status: "todo" });

        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(mockIssueService.update).not.toHaveBeenCalled();
      });

      // The carve-out must not become a second way past the coordination gate
      // itself — an agent without the grant is still refused.
      it("still refuses an actor that does not hold the coordination grant", async () => {
        mockAccessService.decide.mockImplementation(coordinationHolderDecide(false));

        const res = await request(await createApp(peerActor()))
          .patch(`/api/issues/${issueId}`)
          .send({ blockedByIssueIds: [] });

        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(mockIssueService.update).not.toHaveBeenCalled();
      });

      // Work content stays behind the original boundary even with the grant.
      it("still refuses a description rewrite", async () => {
        const res = await request(await createApp(peerActor()))
          .patch(`/api/issues/${issueId}`)
          .send({ description: "Rewritten while a recovery action was open." });

        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(mockIssueService.update).not.toHaveBeenCalled();
      });

      // The cases above never reach assertRecoveryActionAuthority, because the
      // assignee-ownership check denies a plain peer first. To pin that the
      // guard ITSELF still fires — the actual subject of this ticket — the
      // actor here also owns an open productivity review of the issue, which
      // clears that ownership check via allow_productivity_review_grant
      // (issues.ts:4560) without granting recovery authority. Deliberately not
      // the checkout-management override: that one satisfies both gates, so it
      // could never show the contrast.
      //
      // BLO-19951 follow-up — read these two cases for what they are. The stub
      // below returns issue:coordination_metadata=allow while leaving
      // tasks:manage_active_checkouts denied, and the real authorization
      // service CANNOT emit that pair: coordination metadata allows solely via
      // isManagerOf(actor, assignee), and that same relation allows
      // manage_active_checkouts, which assertRecoveryActionAuthority accepts
      // before it can 403. So no live actor reaches the guard holding a
      // coordination decision, and the carve-out is presently unreachable —
      // these cases document the wiring and the intended behaviour if the two
      // authorities are ever decoupled, not a state production can exhibit.
      // The coupling that makes them hypothetical is pinned against the real
      // service in authorization-service.test.ts ("couples coordination-metadata
      // authority to active-checkout management"); if that test fails, these
      // stop being hypothetical and the carve-out needs re-review.
      describe("actor that reaches the recovery guard", () => {
        const reviewOwnerWithCoordinationDecide = async (input: { action: string }) => ({
          allowed: input.action === "issue:read"
            || input.action === "issue:comment"
            || input.action === "issue:mutate"
            || input.action === "issue:coordination_metadata",
          action: input.action,
          reason: input.action === "issue:comment" || input.action === "issue:mutate"
            ? "allow_productivity_review_grant"
            : input.action === "issue:coordination_metadata"
            ? "allow_explicit_grant"
            : "allow_test_default",
          explanation: "Productivity-review owner that also holds the coordination grant.",
        });

        beforeEach(() => {
          mockAccessService.decide.mockImplementation(reviewOwnerWithCoordinationDecide);
        });

        it("refuses a status PATCH at the recovery guard", async () => {
          const res = await request(await createApp(peerActor()))
            .patch(`/api/issues/${issueId}`)
            .send({ status: "todo" });

          expect(res.status, JSON.stringify(res.body)).toBe(403);
          expect(res.body.error).toBe("Agent cannot resolve another owner's recovery action");
          expect(mockIssueService.update).not.toHaveBeenCalled();
        });

        // Same actor, same issue, same open recovery action — only the patch
        // shape differs. This pair is the carve-out's contract as written, but
        // see the note above: the actor shape it needs is one the real service
        // cannot produce today.
        it("lets the same actor through for an allowlisted blocker edit", async () => {
          const res = await request(await createApp(peerActor()))
            .patch(`/api/issues/${issueId}`)
            .send({ blockedByIssueIds: [] });

          expect(res.status, JSON.stringify(res.body)).toBe(200);
          expect(mockIssueService.update).toHaveBeenCalledWith(
            issueId,
            expect.objectContaining({ blockedByIssueIds: [] }),
          );
        });
      });
    });
  });
});
