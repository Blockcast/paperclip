import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { REDACTED_EVENT_VALUE } from "../redaction.js";

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  assertCheckoutOwner: vi.fn(),
  update: vi.fn(),
  addComment: vi.fn(),
  getDependencyReadiness: vi.fn(),
  getCurrentScheduledRetry: vi.fn(),
  findMentionedAgents: vi.fn(),
  listWakeableBlockedDependents: vi.fn(),
  getWakeableParentAfterChildCompletion: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  decide: vi.fn(),
  hasPermission: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(async () => undefined),
  reportRunActivity: vi.fn(async () => undefined),
  getRun: vi.fn<() => Promise<unknown>>(async () => null),
  getActiveRunForAgent: vi.fn(async () => null),
  cancelRun: vi.fn<() => Promise<unknown>>(async () => null),
}));

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  list: vi.fn(),
  resolveByReference: vi.fn(),
}));

// PEN-5682: the effect path calls `logActivity(tx, payload, { deferPublish:
// true, enlistPluginOutbox: true })` and then INVOKES what it returns —
// durable delivery is enlisted in the transaction, the live fan-out happens
// after commit. A mock resolving `undefined` makes `publish()` a TypeError, so
// the whole effect chain dies before `run_activity`. Returning a spy also lets
// a test assert the live fan-out actually ran.
const mockPublishActivity = vi.hoisted(() => vi.fn(() => undefined));
const mockLogActivity = vi.hoisted(() => vi.fn(async () => mockPublishActivity));
// PEN-5682: `tx.insert().values()` now has TWO shapes in this handler. Every
// pre-existing call awaits the builder directly; `enqueueCommentEffects` ends in
// `.onConflictDoNothing({ target })`. A plain `async () => undefined` satisfies
// only the first, so every comment routed onto the effect outbox threw
// `values(...).onConflictDoNothing is not a function` and the route answered
// 500. Return a thenable carrying both so one mock serves both call shapes, and
// so `expect(mockTxInsertValues).toHaveBeenCalledWith(...)` keeps working.
const txInsertValuesResult = vi.hoisted(() => () => {
  const result = Promise.resolve(undefined) as Promise<undefined> & {
    onConflictDoNothing: () => Promise<undefined>;
  };
  result.onConflictDoNothing = () => Promise.resolve(undefined);
  return result;
});
const mockTxInsertValues = vi.hoisted(() => vi.fn(() => txInsertValuesResult()));
const mockTxInsert = vi.hoisted(() => vi.fn(() => ({ values: mockTxInsertValues })));
const mockTxExecute = vi.hoisted(() => vi.fn(async () => undefined));
// PEN-5682: the select mock has to be TABLE-AWARE, and that is not a tidiness
// preference. `executeKeyedCommentEffect` loads the comment with
// `select().from(issueComments).where(eq(id)).limit(1)`, and
// `findWakeIdempotencyReceipt` uses the IDENTICAL `.limit(1)` shape on
// `agent_wakeup_requests`. A blanket non-empty return therefore makes every
// wake effect find a receipt and report `wakeSkipped: "already_accepted"` —
// silently deleting the behaviour under test while every test still passes its
// status assertion. Keyed on the table, each read answers for itself and an
// unregistered table still answers `[]`.
const drizzleTableName = vi.hoisted(() => (table: unknown): string => {
  const named = table as Record<symbol, unknown> | null | undefined;
  const name = named?.[Symbol.for("drizzle:Name")];
  return typeof name === "string" ? name : "";
});
// Rows a table answers with. A thunk, not a value, so a test that changes what
// `addComment` resolves does not have to re-register anything.
const selectRowsByTable = vi.hoisted(() => new Map<string, () => Promise<unknown[]>>());
const lastSelectedTable = vi.hoisted(() => ({ name: "" }));
const selectedRows = vi.hoisted(() => async (): Promise<unknown[]> => {
  const source = selectRowsByTable.get(lastSelectedTable.name);
  return source ? await source() : [];
});
const mockDbSelectOrderBy = vi.hoisted(() => vi.fn(() => selectedRows()));
const mockDbSelectLimit = vi.hoisted(() => vi.fn(() => ({
  then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
    selectedRows().then(onFulfilled, onRejected),
})));
const mockDbSelectWhere = vi.hoisted(() => vi.fn(() => ({
  orderBy: mockDbSelectOrderBy,
  limit: mockDbSelectLimit,
  then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
    selectedRows().then(onFulfilled, onRejected),
})));
const mockDbSelectFrom = vi.hoisted(() => vi.fn((table: unknown) => {
  // Safe to stash on the chain rather than thread it: `select().from().where()
  // .limit()` is built and consumed with no await in between.
  lastSelectedTable.name = drizzleTableName(table);
  return { where: mockDbSelectWhere };
}));
const mockDbSelect = vi.hoisted(() => vi.fn(() => ({ from: mockDbSelectFrom })));
// Denied-write recording enforces its aggregate bound inside `db.transaction`
// under an advisory lock and fails closed, so the transaction executor has to
// support `execute` (the lock) and `select` (the bound) — otherwise nothing is
// ever recorded and every denial-recording assertion here fails.
const mockTx = vi.hoisted(() => ({
  insert: mockTxInsert,
  execute: mockTxExecute,
  select: mockDbSelect,
}));
const mockDb = vi.hoisted(() => ({
  select: mockDbSelect,
  transaction: vi.fn(async (fn: (tx: typeof mockTx) => Promise<unknown>) => fn(mockTx)),
}));
// PEN-5682: an in-memory stand-in for the `issue_comment_effects` ledger, so
// the route's own `executeKeyedCommentEffect` actually RUNS in this harness.
// Without it the intents are enqueued and nothing drains them, and every
// behavioural assertion in this file (the wake fired, the activity row was
// written, the references were synced) fails — not because the behaviour
// regressed, but because the harness stops one layer short of it. Mirrors
// `issue-comment-effect-outbox-routes.test.ts`, which proved the shape for the
// keyed path.
type LedgerRow = {
  id: string;
  companyId: string;
  issueId: string;
  commentId: string;
  effectKind: string;
  effectKey: string;
  payload: unknown;
  status: "queued" | "processed";
  result?: unknown;
};
const commentEffectLedger = vi.hoisted(() => new Map<string, unknown[]>());
const ledgerRows = vi.hoisted(() => (commentId: string) =>
  (commentEffectLedger.get(commentId) ?? []) as Array<{
    effectKey: string;
    status: string;
    result?: unknown;
  }>,
);
const mockCommentEffects = vi.hoisted(() => ({
  enqueueCommentEffects: vi.fn(
    async (
      _handle: unknown,
      input: {
        companyId: string;
        issueId: string;
        commentId: string;
        effects: ReadonlyArray<{ effectKind: string; effectKey: string; payload: unknown }>;
      },
    ) => {
      const rows = (commentEffectLedger.get(input.commentId) ?? []) as Array<Record<string, unknown>>;
      for (const effect of input.effects) {
        // The real table conflicts on `(comment_id, effect_key)`; a replay must
        // not duplicate an intent.
        if (rows.some((row) => row.effectKey === effect.effectKey)) continue;
        rows.push({
          id: `effect-${input.commentId}-${effect.effectKey}`,
          companyId: input.companyId,
          issueId: input.issueId,
          commentId: input.commentId,
          effectKind: effect.effectKind,
          effectKey: effect.effectKey,
          payload: effect.payload,
          status: "queued",
          createdAt: new Date(),
        });
      }
      commentEffectLedger.set(input.commentId, rows);
    },
  ),
  hasCommentEffects: vi.fn(async (_db: unknown, commentId: string) => ledgerRows(commentId).length > 0),
  getEffectResult: vi.fn(async (_db: unknown, commentId: string, effectKey: string) =>
    ledgerRows(commentId).find((row) => row.effectKey === effectKey),
  ),
  // Invokes the executor the ROUTE passed in, so what is exercised here is the
  // real `executeKeyedCommentEffect` and not a re-implementation of it.
  processCommentEffects: vi.fn(
    async (_db: unknown, commentId: string, execute: (row: unknown) => Promise<unknown>) => {
      for (const row of ledgerRows(commentId) as Array<Record<string, unknown>>) {
        if (row.status === "processed") continue;
        row.result = await execute(row);
        row.status = "processed";
      }
      return true;
    },
  ),
}));
vi.mock("../services/issue-comment-effects.js", () => mockCommentEffects);

const mockFeedbackService = vi.hoisted(() => ({
  listIssueVotesForUser: vi.fn(async () => []),
  saveIssueVote: vi.fn(async () => ({ vote: null, consentEnabledNow: false, sharingEnabled: false })),
}));
const mockInstanceSettingsService = vi.hoisted(() => ({
  get: vi.fn(async () => ({
    id: "instance-settings-1",
    general: {
      censorUsernameInLogs: false,
      feedbackDataSharingPreference: "prompt",
    },
  })),
  listCompanyIds: vi.fn(async () => ["company-1"]),
}));
const mockRoutineService = vi.hoisted(() => ({
  syncRunStatusForIssue: vi.fn(async () => undefined),
}));
const mockIssueThreadInteractionService = vi.hoisted(() => ({
  expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
  expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
}));
const mockIssueRecoveryActionService = vi.hoisted(() => ({
  getActiveForIssue: vi.fn(async () => null),
}));
const mockIssueTreeControlService = vi.hoisted(() => ({
  getActivePauseHoldGate: vi.fn<() => Promise<unknown>>(async () => null),
}));
const mockExternalObjectService = vi.hoisted(() => ({
  syncCommentSafely: vi.fn(async () => undefined),
  syncIssueSafely: vi.fn(async () => undefined),
}));

const mockExecutionWorkspaceService = vi.hoisted(() => ({
  getById: vi.fn(async () => null),
}));

const mockIssueReferenceService = vi.hoisted(() => ({
  deleteDocumentSource: vi.fn(async () => undefined),
  diffIssueReferenceSummary: vi.fn(() => ({
    addedReferencedIssues: [],
    removedReferencedIssues: [],
    currentReferencedIssues: [],
  })),
  emptySummary: vi.fn(() => ({ outbound: [], inbound: [] })),
  listIssueReferenceSummary: vi.fn(async () => ({ outbound: [], inbound: [] })),
  syncComment: vi.fn(async () => undefined),
  syncDocument: vi.fn(async () => undefined),
  syncIssue: vi.fn(async () => undefined),
}));

vi.mock("@paperclipai/shared/telemetry", () => ({
  trackAgentTaskCompleted: vi.fn(),
  trackErrorHandlerCrash: vi.fn(),
}));

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: vi.fn(() => ({ track: vi.fn() })),
}));

vi.mock("../services/access.js", () => ({
  accessService: () => mockAccessService,
}));

vi.mock("../services/activity-log.js", () => ({
  logActivity: mockLogActivity,
}));

vi.mock("../services/agents.js", () => ({
  agentService: () => mockAgentService,
}));

vi.mock("../services/feedback.js", () => ({
  feedbackService: () => mockFeedbackService,
}));

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => mockHeartbeatService,
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => mockInstanceSettingsService,
}));

vi.mock("../services/issues.js", () => ({
  issueService: () => mockIssueService,
}));

vi.mock("../services/routines.js", () => ({
  routineService: () => mockRoutineService,
}));

vi.mock("../services/index.js", () => ({
  companyService: () => ({
    getById: vi.fn(async () => ({ id: "company-1", attachmentMaxBytes: 10 * 1024 * 1024 })),
  }),
  accessService: () => mockAccessService,
  agentService: () => mockAgentService,
  companySkillService: () => ({
    completeTestRunForIssue: vi.fn(async () => null),
  }),
  documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
  documentService: () => ({}),
  executionWorkspaceService: () => mockExecutionWorkspaceService,
  feedbackService: () => mockFeedbackService,
  goalService: () => ({}),
  heartbeatService: () => mockHeartbeatService,
  instanceSettingsService: () => mockInstanceSettingsService,
  issueApprovalService: () => ({}),
  issueRecoveryActionService: () => mockIssueRecoveryActionService,
  issueReferenceService: () => mockIssueReferenceService,
  issueService: () => mockIssueService,
  issueThreadInteractionService: () => mockIssueThreadInteractionService,
  issueTreeControlService: () => mockIssueTreeControlService,
  logActivity: mockLogActivity,
  projectService: () => ({}),
  routineService: () => mockRoutineService,
  workProductService: () => ({}),
}));

vi.mock("../services/external-objects.js", () => ({
  externalObjectService: () => mockExternalObjectService,
}));

vi.mock("../services/execution-workspaces.js", () => ({
  executionWorkspaceService: () => mockExecutionWorkspaceService,
}));

function createApp() {
  const app = express();
  app.use(express.json());
  return app;
}

async function installActor(app: express.Express, actor?: Record<string, unknown>) {
  const [{ issueRoutes }, { errorHandler }] = await Promise.all([
    import("../routes/issues.js"),
    import("../middleware/index.js"),
  ]);
  app.use((req, _res, next) => {
    (req as any).actor = actor ?? {
      type: "board",
      userId: "local-board",
      companyIds: ["company-1"],
      source: "local_implicit",
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", issueRoutes(mockDb as any, {} as any));
  app.use(errorHandler);
  return app;
}

async function normalizePolicy(input: {
  stages: Array<{
    id: string;
    type: "review" | "approval";
    participants: Array<{ type: "agent"; agentId: string } | { type: "user"; userId: string }>;
  }>;
}) {
  const { normalizeIssueExecutionPolicy } = await import("../services/issue-execution-policy.js");
  return normalizeIssueExecutionPolicy(input);
}

function makeIssue(status: "todo" | "done" | "blocked" | "cancelled" | "in_progress" | "backlog") {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    companyId: "company-1",
    status,
    assigneeAgentId: "22222222-2222-4222-8222-222222222222",
    assigneeUserId: null,
    createdByUserId: "local-board",
    identifier: "PAP-580",
    title: "Comment reopen default",
  };
}

function agentActor(agentId = "22222222-2222-4222-8222-222222222222") {
  return {
    type: "agent",
    agentId,
    companyId: "company-1",
    source: "agent_key",
    runId: "run-1",
  };
}

/**
 * PEN-5682: the tables written inside `db.transaction`, by name.
 *
 * `expect(mockDb.transaction).not.toHaveBeenCalled()` used to stand in for "no
 * auto-approval happened" — sound only while a plain comment opened no
 * transaction at all. An eligible plain comment now opens one, because the
 * insert and its effect intents commit together, so that assertion fires on
 * exactly the traffic it was never about and would have to be deleted rather
 * than fixed.
 *
 * The intent it encoded is "no execution decision was recorded", and that is
 * what this reads: `issue_execution_decisions` is written by the auto-approval
 * arm and by nothing else on this route. Discriminating on the TABLE survives
 * any later change to which writes share a transaction, which is the property
 * the mechanism assertion lacked.
 */
function insertedTableNames(): string[] {
  return mockTxInsert.mock.calls.map(([table]) => drizzleTableName(table));
}

async function waitForWakeup(assertion: () => void) {
  await vi.waitFor(assertion);
}

describe.sequential("issue comment reopen routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIssueService.getById.mockReset();
    mockIssueService.assertCheckoutOwner.mockReset();
    mockIssueService.update.mockReset();
    mockIssueService.addComment.mockReset();
    mockIssueService.getDependencyReadiness.mockReset();
    mockIssueService.getCurrentScheduledRetry.mockReset();
    mockIssueService.findMentionedAgents.mockReset();
    mockIssueService.listWakeableBlockedDependents.mockReset();
    mockIssueService.getWakeableParentAfterChildCompletion.mockReset();
    mockAccessService.canUser.mockReset();
    mockAccessService.decide.mockReset();
    mockAccessService.hasPermission.mockReset();
    mockHeartbeatService.wakeup.mockReset();
    mockHeartbeatService.reportRunActivity.mockReset();
    mockHeartbeatService.getRun.mockReset();
    mockHeartbeatService.getActiveRunForAgent.mockReset();
    mockHeartbeatService.cancelRun.mockReset();
    mockAgentService.getById.mockReset();
    mockAgentService.list.mockReset();
    mockAgentService.resolveByReference.mockReset();
    mockLogActivity.mockReset();
    mockFeedbackService.listIssueVotesForUser.mockReset();
    mockFeedbackService.saveIssueVote.mockReset();
    mockInstanceSettingsService.get.mockReset();
    mockInstanceSettingsService.listCompanyIds.mockReset();
    mockRoutineService.syncRunStatusForIssue.mockReset();
    mockIssueRecoveryActionService.getActiveForIssue.mockReset();
    mockIssueTreeControlService.getActivePauseHoldGate.mockReset();
    mockExternalObjectService.syncCommentSafely.mockReset();
    mockExternalObjectService.syncIssueSafely.mockReset();
    mockExecutionWorkspaceService.getById.mockReset();
    mockTxInsertValues.mockReset();
    mockTxInsert.mockReset();
    mockDbSelect.mockReset();
    mockDbSelectFrom.mockReset();
    mockDbSelectWhere.mockReset();
    mockDbSelectOrderBy.mockReset();
    mockDbSelectLimit.mockReset();
    mockDb.transaction.mockReset();
    mockTxInsertValues.mockImplementation(() => txInsertValuesResult());
    mockTxInsert.mockImplementation(() => ({ values: mockTxInsertValues }));
    mockDbSelectOrderBy.mockImplementation(() => selectedRows());
    mockDbSelectLimit.mockImplementation(() => ({
      then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
        selectedRows().then(onFulfilled, onRejected),
    }));
    mockDbSelectWhere.mockImplementation(() => ({
      orderBy: mockDbSelectOrderBy,
      limit: mockDbSelectLimit,
      then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
        selectedRows().then(onFulfilled, onRejected),
    }));
    mockDbSelectFrom.mockImplementation((table: unknown) => {
      lastSelectedTable.name = drizzleTableName(table);
      return { where: mockDbSelectWhere };
    });
    // PEN-5682: the effect executor re-reads the comment from the database
    // rather than trusting the payload, so the one table that must answer is
    // `issue_comments`. Resolved from whatever `addComment` returned for this
    // test, so a test that customises the persisted row needs no extra wiring —
    // and, critically, `agent_wakeup_requests` is NOT registered, so
    // `findWakeIdempotencyReceipt` still answers `[]` and the wake really runs.
    commentEffectLedger.clear();
    selectRowsByTable.clear();
    selectRowsByTable.set("issue_comments", async () => {
      const results = mockIssueService.addComment.mock.results;
      for (let i = results.length - 1; i >= 0; i -= 1) {
        const settled = results[i];
        if (settled.type !== "return") continue;
        const value = await settled.value;
        if (value) return [value];
      }
      return [];
    });
    mockDbSelect.mockImplementation(() => ({ from: mockDbSelectFrom }));
    mockDb.transaction.mockImplementation(async (fn: (tx: typeof mockTx) => Promise<unknown>) => fn(mockTx));
    mockIssueReferenceService.deleteDocumentSource.mockReset().mockResolvedValue(undefined);
    mockIssueReferenceService.diffIssueReferenceSummary.mockReset().mockReturnValue({
      addedReferencedIssues: [],
      removedReferencedIssues: [],
      currentReferencedIssues: [],
    });
    mockIssueReferenceService.emptySummary.mockReset().mockReturnValue({ outbound: [], inbound: [] });
    mockIssueReferenceService.listIssueReferenceSummary.mockReset().mockResolvedValue({ outbound: [], inbound: [] });
    mockIssueReferenceService.syncComment.mockReset().mockResolvedValue(undefined);
    mockIssueReferenceService.syncDocument.mockReset().mockResolvedValue(undefined);
    mockIssueReferenceService.syncIssue.mockReset().mockResolvedValue(undefined);
    mockHeartbeatService.wakeup.mockResolvedValue(undefined);
    mockHeartbeatService.reportRunActivity.mockResolvedValue(undefined);
    mockHeartbeatService.getRun.mockResolvedValue(null);
    mockHeartbeatService.getActiveRunForAgent.mockResolvedValue(null);
    mockHeartbeatService.cancelRun.mockResolvedValue(null);
    mockExternalObjectService.syncCommentSafely.mockResolvedValue(undefined);
    mockExternalObjectService.syncIssueSafely.mockResolvedValue(undefined);
    mockExecutionWorkspaceService.getById.mockResolvedValue(null);
    mockPublishActivity.mockReset();
    // Still a publish function after the reset: see `mockPublishActivity`.
    mockLogActivity.mockResolvedValue(mockPublishActivity as never);
    mockFeedbackService.listIssueVotesForUser.mockResolvedValue([]);
    mockFeedbackService.saveIssueVote.mockResolvedValue({
      vote: null,
      consentEnabledNow: false,
      sharingEnabled: false,
    });
    mockInstanceSettingsService.get.mockResolvedValue({
      id: "instance-settings-1",
      general: {
        censorUsernameInLogs: false,
        feedbackDataSharingPreference: "prompt",
      },
    });
    mockInstanceSettingsService.listCompanyIds.mockResolvedValue(["company-1"]);
    mockRoutineService.syncRunStatusForIssue.mockResolvedValue(undefined);
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(null);
    mockIssueTreeControlService.getActivePauseHoldGate.mockResolvedValue(null);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "hello",
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: null,
      authorUserId: "local-board",
    });
    mockIssueService.findMentionedAgents.mockResolvedValue([]);
    mockIssueService.getDependencyReadiness.mockResolvedValue({
      issueId: "11111111-1111-4111-8111-111111111111",
      blockerIssueIds: [],
      unresolvedBlockerIssueIds: [],
      unresolvedBlockerCount: 0,
      allBlockersDone: true,
      isDependencyReady: true,
    });
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue(null);
    mockIssueService.listWakeableBlockedDependents.mockResolvedValue([]);
    mockIssueService.getWakeableParentAfterChildCompletion.mockResolvedValue(null);
    mockIssueService.assertCheckoutOwner.mockResolvedValue({ adoptedFromRunId: null });
    mockAccessService.canUser.mockResolvedValue(false);
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => {
      const allowed = input.action !== "tasks:manage_active_checkouts";
      return {
        allowed,
        action: input.action,
        reason: allowed ? "allow_explicit_grant" : "deny_missing_grant",
        explanation: allowed ? "Allowed by test grant." : "Missing active checkout override.",
      };
    });
    mockAccessService.hasPermission.mockResolvedValue(false);
    mockAgentService.getById.mockResolvedValue(null);
    mockAgentService.list.mockResolvedValue([
      {
        id: "22222222-2222-4222-8222-222222222222",
        reportsTo: null,
        permissions: { canCreateAgents: false },
      },
      {
        id: "44444444-4444-4444-8444-444444444444",
        reportsTo: null,
        permissions: { canCreateAgents: false },
      },
    ]);
    mockAgentService.resolveByReference.mockImplementation(async (_companyId: string, reference: string) => {
      if (reference === "ambiguous-codex") {
        return { ambiguous: true, agent: null };
      }
      if (reference === "missing-codex") {
        return { ambiguous: false, agent: null };
      }
      if (reference === "codexcoder") {
        return {
          ambiguous: false,
          agent: { id: "33333333-3333-4333-8333-333333333333" },
        };
      }
      return {
        ambiguous: false,
        agent: { id: reference },
      };
    });
  });

  it("treats reopen=true as a no-op when the issue is already open", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("todo"),
      ...patch,
    }));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "hello", reopen: true, assigneeAgentId: "33333333-3333-4333-8333-333333333333" });

    expect(res.status).toBe(200);
    expect(res.body.assigneeAgentId).toBe("33333333-3333-4333-8333-333333333333");
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        details: expect.not.objectContaining({ reopened: true }),
      }),
    );
  });

  it("implicitly reopens closed issues via the PATCH comment path when reassigning to an agent", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("done"),
      ...patch,
    }));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "hello", assigneeAgentId: "33333333-3333-4333-8333-333333333333" });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
        status: "todo",
        actorAgentId: null,
        actorUserId: "local-board",
      }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        details: expect.objectContaining({
          reopened: true,
          reopenedFrom: "done",
          status: "todo",
        }),
      }),
    );
  });

  it("resolves assignee shortnames before updating an issue", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("todo"),
      ...patch,
    }));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "hello", assigneeAgentId: "codexcoder" });

    expect(res.status).toBe(200);
    expect(mockAgentService.resolveByReference).toHaveBeenCalledWith("company-1", "codexcoder");
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      }),
    );
  });

  it("rejects ambiguous assignee shortnames", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ assigneeAgentId: "ambiguous-codex" });

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("ambiguous");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("rejects missing assignee shortnames", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ assigneeAgentId: "missing-codex" });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Agent not found");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });
  it("reopens closed issues via the PATCH comment path", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("done"),
      ...patch,
    }));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "hello", reopen: true, assigneeAgentId: "33333333-3333-4333-8333-333333333333" });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
        status: "todo",
        actorAgentId: null,
        actorUserId: "local-board",
      }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        details: expect.objectContaining({
          reopened: true,
          reopenedFrom: "done",
          status: "todo",
        }),
      }),
    );
  });

  it("rides the full comment body + author on the issue.comment.created event (POST /comments) — BLO-12216", async () => {
    // The MCP comment_on_issue path. Pre-fix, the emitted event carried only a
    // bodySnippet, so paperclip-plugin-linear's handler bailed on `!body` and
    // Paperclip→Linear comment sync never fired. Guard the full body + author.
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    mockAgentService.getById.mockResolvedValue({
      id: "22222222-2222-4222-8222-222222222222",
      name: "Ally",
    });

    const res = await request(await installActor(createApp(), agentActor()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "hello" });

    expect(res.status).toBe(201);
    // PEN-5682: the plain comment now rides the effect outbox, so the activity
    // row is written by the `comment_activity` effect rather than inline. That
    // changes the ARITY — the effect writes it inside its own transaction and
    // passes `{ deferPublish: true, enlistPluginOutbox: true }` — and
    // `toHaveBeenCalledWith` is exact on arity, so the third argument has to be
    // named. The payload assertion below is unchanged and is the part that
    // matters: the same event, carrying the same body and author.
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.comment_added",
        pluginEventPayloadExtra: {
          issueId: "11111111-1111-4111-8111-111111111111",
          body: "hello",
          authorName: "Ally",
        },
      }),
      { deferPublish: true, enlistPluginOutbox: true },
    );
    // The durable row and the live fan-out must BOTH happen: the effect treats
    // the activity row as proof the event was emitted, so a deferred publish
    // that is never invoked loses `issue.comment.created` permanently.
    expect(mockPublishActivity).toHaveBeenCalled();
  });

  it("rides the full comment body + author on the issue.comment.created event (PATCH comment) — BLO-12216", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("todo"),
      ...patch,
    }));
    mockAgentService.getById.mockResolvedValue({
      id: "22222222-2222-4222-8222-222222222222",
      name: "Ally",
    });

    const res = await request(await installActor(createApp(), agentActor()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "hello" });

    expect(res.status).toBe(200);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.comment_added",
        pluginEventPayloadExtra: {
          issueId: "11111111-1111-4111-8111-111111111111",
          body: "hello",
          authorName: "Ally",
        },
      }),
    );
  });

  // BLO-18152: POST /issues/:id/comments and PATCH /issues/:id { comment }
  // write the same comment record, so an actor's authorization outcome must
  // be identical on both — a source_scoped_recovery_action-style run that
  // currently holds the issue's execution lock is not the assignee, so
  // access.decide() denies the base issue:comment / issue:mutate boundary,
  // but the current-execution-run bypass must allow both anyway.
  it("allows the current execution-run holder through POST comments and PATCH {comment} even when access.decide denies the boundary", async () => {
    const recoveryAgentId = "55555555-5555-4555-8555-555555555555";
    const recoveryActor = agentActor(recoveryAgentId); // runId: "run-1"
    const issueWithRecoveryLock = {
      ...makeIssue("todo"),
      checkoutRunId: "run-1",
      executionRunId: "run-1",
    };
    mockIssueService.getById.mockResolvedValue(issueWithRecoveryLock);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issueWithRecoveryLock,
      ...patch,
    }));
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
      allowed: false,
      action: input.action,
      reason: "deny_low_trust_boundary",
      explanation: "Simulated narrower per-request trust boundary (e.g. source_scoped_recovery_action).",
    }));

    const commentRes = await request(await installActor(createApp(), recoveryActor))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "Progress update from the current execution run." });
    expect(commentRes.status, JSON.stringify(commentRes.body)).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalledTimes(1);

    // Reset between the two requests so the PATCH assertions below cannot be
    // satisfied by the POST's calls — the whole point of this test is that each
    // endpoint independently lets the execution-run holder through.
    mockIssueService.addComment.mockClear();
    mockIssueService.update.mockClear();

    const patchRes = await request(await installActor(createApp(), recoveryActor))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "Progress update via PATCH." });
    expect(patchRes.status, JSON.stringify(patchRes.body)).toBe(200);
    expect(mockIssueService.addComment).toHaveBeenCalledTimes(1);
    expect(mockIssueService.update).toHaveBeenCalled();
  });

  it("denies both POST comments and PATCH {comment} for an actor outside the boundary who does not hold the execution lock", async () => {
    const outsideAgentId = "55555555-5555-4555-8555-555555555555";
    const outsideActor = agentActor(outsideAgentId); // runId: "run-1"
    // No checkoutRunId/executionRunId matches this actor's run: it is
    // genuinely outside the boundary, not merely narrowly scoped.
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
      allowed: false,
      action: input.action,
      reason: "deny_low_trust_boundary",
      explanation: "Peer agent is outside this low-trust boundary.",
    }));

    const commentRes = await request(await installActor(createApp(), outsideActor))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "I should not be allowed." });
    const patchRes = await request(await installActor(createApp(), outsideActor))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "I should not be allowed either." });

    expect(commentRes.status, JSON.stringify(commentRes.body)).toBe(403);
    expect(patchRes.status, JSON.stringify(patchRes.body)).toBe(403);
    expect(commentRes.body.error).toBe("Issue is outside this actor's authorization boundary (trust-boundary)");
    expect(patchRes.body.error).toBe("Issue is outside this actor's authorization boundary (trust-boundary)");
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();

    // BLO-18614 AC3: a denied write is not silently dropped — it is recorded
    // on the activity log with its target and the payload the actor tried
    // to send, so the content is recoverable rather than lost to the
    // transcript when no other writable surface (e.g. a GitHub PR) exists.
    // Written through `mockTx`, not `mockDb`: the aggregate bound and the
    // insert share one advisory-locked transaction so the cap cannot be raced.
    expect(mockLogActivity).toHaveBeenCalledWith(
      mockTx,
      expect.objectContaining({
        action: "issue_write_denied",
        entityType: "issue",
        entityId: "11111111-1111-4111-8111-111111111111",
        actorId: outsideAgentId,
        details: expect.objectContaining({
          attemptedAction: "issue:comment",
          reason: "deny_low_trust_boundary",
          payload: expect.objectContaining({ body: "I should not be allowed." }),
        }),
      }),
      // Publication must be deferred past commit: `activity.logged` escapes the
      // transaction, so an inline emit would race row visibility and survive a
      // rollback as a phantom event.
      { deferPublish: true },
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      mockTx,
      expect.objectContaining({
        action: "issue_write_denied",
        entityType: "issue",
        entityId: "11111111-1111-4111-8111-111111111111",
        details: expect.objectContaining({ attemptedAction: "issue:mutate" }),
      }),
      // Publication must be deferred past commit: `activity.logged` escapes the
      // transaction, so an inline emit would race row visibility and survive a
      // rollback as a phantom event.
      { deferPublish: true },
    );
  });

  it("labels low-trust control-plane resume and PATCH denials as untrusted boundary records", async () => {
    const lowTrustAgentId = "55555555-5555-4555-8555-555555555555";
    const lowTrustCompanyId = "66666666-6666-4666-8666-666666666666";
    const lowTrustActor = { ...agentActor(lowTrustAgentId), companyId: lowTrustCompanyId };
    mockIssueService.getById.mockResolvedValue({
      ...makeIssue("done"),
      companyId: lowTrustCompanyId,
      assigneeAgentId: lowTrustAgentId,
    });
    mockAgentService.getById.mockResolvedValue({
      id: lowTrustAgentId,
      companyId: lowTrustCompanyId,
      role: "engineer",
      permissions: {
        trustPreset: LOW_TRUST_REVIEW_PRESET,
        authorizationPolicy: {
          trustBoundary: {
            mode: LOW_TRUST_REVIEW_PRESET,
            companyId: lowTrustCompanyId,
            issueIds: ["11111111-1111-4111-8111-111111111111"],
          },
        },
      },
    });

    const commentRes = await request(await installActor(createApp(), lowTrustActor))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "resume from low trust", resume: true });
    const patchRes = await request(await installActor(createApp(), lowTrustActor))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "resume from low trust via patch", resume: true });

    expect(commentRes.status, JSON.stringify(commentRes.body)).toBe(403);
    expect(patchRes.status, JSON.stringify(patchRes.body)).toBe(403);
    expect(commentRes.body.error).toBe("Low-trust actors cannot use this control-plane surface");
    expect(patchRes.body.error).toBe("Low-trust actors cannot use this control-plane surface");
    const deniedWriteLogs = mockLogActivity.mock.calls
      .map(([, entry]) => entry as { action?: string; details?: Record<string, unknown> })
      .filter((entry) => entry.action === "issue_write_denied");
    expect(deniedWriteLogs).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({
          attemptedAction: "issue:mutate",
          reason: "deny_low_trust_control_plane",
          responseStatus: 403,
          sourceTrust: "untrusted_boundary_denied",
        }),
      }),
      expect.objectContaining({
        details: expect.objectContaining({
          attemptedAction: "issue:mutate",
          reason: "deny_low_trust_control_plane",
          responseStatus: 403,
          sourceTrust: "untrusted_boundary_denied",
        }),
      }),
    ]);
  });

  it("collapses exact repeated denied-write audit rows with the same payload", async () => {
    const outsideAgentId = "55555555-5555-4555-8555-555555555555";
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
      allowed: false,
      action: input.action,
      reason: "deny_low_trust_boundary",
      explanation: "Peer agent is outside this low-trust boundary.",
    }));
    mockDbSelectLimit
      // First request: unlocked probe misses, the in-lock re-check misses too,
      // then the aggregate count comes back under the cap.
      .mockImplementationOnce(() => ({
        then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve([]).then(onFulfilled, onRejected),
      }))
      .mockImplementationOnce(() => ({
        then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve([]).then(onFulfilled, onRejected),
      }))
      .mockImplementationOnce(() => ({
        then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve([]).then(onFulfilled, onRejected),
      }))
      // Second request: the unlocked probe hits, so it never takes the lock and
      // neither the in-lock re-check nor the aggregate count is queried.
      .mockImplementationOnce(() => ({
        then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve([{ entityId: "11111111-1111-4111-8111-111111111111" }]).then(onFulfilled, onRejected),
      }));

    const app = await installActor(createApp(), agentActor(outsideAgentId));
    const first = await request(app)
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "first denied write" });
    const second = await request(app)
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "first denied write" });

    expect(first.status, JSON.stringify(first.body)).toBe(403);
    expect(second.status, JSON.stringify(second.body)).toBe(403);
    const deniedWriteLogs = mockLogActivity.mock.calls
      .map(([, entry]) => entry as { action?: string; details?: Record<string, unknown> })
      .filter((entry) => entry.action === "issue_write_denied");
    expect(deniedWriteLogs).toHaveLength(1);
    expect(deniedWriteLogs[0]!.details).toEqual(expect.objectContaining({
      attemptedAction: "issue:mutate",
      reason: "deny_low_trust_boundary",
      payload: expect.objectContaining({ comment: "first denied write" }),
    }));
  });

  it("bounds a deeply-nested denied payload instead of passing it through unbounded (BLO-18614 review fix)", async () => {
    const outsideAgentId = "55555555-5555-4555-8555-555555555555";
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
      allowed: false,
      action: input.action,
      reason: "deny_low_trust_boundary",
      explanation: "Peer agent is outside this low-trust boundary.",
    }));

    // A NESTED huge leaf string. The property under test is that the walk
    // bounds every branch of the payload: the original truncation capped only
    // TOP-LEVEL string fields, so a string one level down passed through
    // unbounded.
    //
    // ⚠ THIS FIXTURE IS DELIBERATELY BUILT FROM TYPED FIELDS, and that is a
    // change of FORM rather than a third relocation. It has moved twice
    // already, each time because the open record it rode was closed:
    // `assigneeAdapterOverrides.adapterConfig` (PEN-6418, agent-actor key
    // ALLOWLIST, empty) and then `executionWorkspaceSettings.workspaceRuntime`
    // (PEN-6430, agent-actor FIELD refusal). Both guards run inside
    // `assertNoAgentIssueHostControlledMutation`, which fires BEFORE the
    // authorization decision, so either body now 403s without ever reaching
    // the denied-write recorder this test is about — the test would pass for
    // the wrong reason, on a 403 from the wrong guard.
    //
    // As of PEN-6430 no bare `z.record(z.string(), z.unknown())` is reachable
    // through these four ISSUE WRITE ROUTES, which is a result in its own
    // right — and it is a claim about the ROUTES, not about the fields: the
    // same `workspaceRuntime` record is carried by the two pipeline
    // stage-settings schemas, which call the command-only
    // `assertNoAgentHostWorkspaceCommandMutation` rather than the compound
    // guard. That is still true of the GUARD they call; it stopped being true
    // of the FIELD on 2026-11-14, when PEN-6595 gave those three routes their
    // own `workspaceRuntime` refusal in `routes/pipelines.ts`.
    // `runRoutineSchema` was in that list until 2026-11-13 and is NOT any more:
    // `routes/routines.ts` has called the compound guard since `#3701`, so it
    // inherited this refusal when `#3699` landed, with no edit of its own.
    // `watchdogDiscovery` is a typed `.strict()` object whose
    // `evidenceMarkdown` is free text, so it supplies the one thing this test
    // actually needs — a string leaf BELOW the top level — and it cannot be
    // invalidated by some future guard closing an open record, because it no
    // longer depends on one existing.
    const hugeLeaf = "x".repeat(50_000);
    // Deliberately NOT a credential-shaped literal. `redactSensitiveText`
    // redacts the token after `Authorization: Bearer ` on the HEADER shape
    // rather than on the token's own shape — measured here, both this token and
    // a vendor-prefixed one redact, and a control string with no header shape
    // does NOT — so the fixture gets the same coverage without adding another
    // pasteable `sk-…` string to the tree.
    const secret = "notacredentialshape0987654321";
    const res = await request(await installActor(createApp(), agentActor(outsideAgentId)))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({
        watchdogDiscovery: {
          kind: "product_bug",
          evidenceMarkdown: `Authorization: Bearer ${secret}\n${hugeLeaf}`,
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    const call = mockLogActivity.mock.calls.find(
      ([, entry]) => (entry as { action?: string }).action === "issue_write_denied"
        && (entry as { details?: { attemptedAction?: string } }).details?.attemptedAction === "issue:mutate",
    );
    expect(call, "expected an issue_write_denied log entry for issue:mutate").toBeTruthy();
    const details = (call![1] as { details: Record<string, unknown> }).details;
    expect(details.quarantined).toBe(true);
    expect(details.sourceTrust).toBe("untrusted_boundary_denied");
    // PROGRESS MARKER, and it is not optional: the three bounds below are all
    // ABSENCE assertions, so every one of them passes vacuously on a payload
    // that dropped `watchdogDiscovery` entirely. This arm is what makes them
    // evidence that the NESTED branch was walked and truncated rather than
    // evidence that it was never recorded.
    const recordedEvidence = (details.payload as {
      watchdogDiscovery?: { evidenceMarkdown?: unknown };
    } | undefined)?.watchdogDiscovery?.evidenceMarkdown;
    expect(typeof recordedEvidence, JSON.stringify(details.payload).slice(0, 400)).toBe("string");
    expect((recordedEvidence as string).length).toBeGreaterThan(0);
    expect((recordedEvidence as string).length).toBeLessThan(hugeLeaf.length);
    // Whatever shape survives, it must not contain the raw 50k-char leaf —
    // either the nested string got truncated, or the whole payload got
    // replaced by a bounded preview.
    const serializedPayload = JSON.stringify(details.payload);
    expect(serializedPayload.length).toBeLessThan(hugeLeaf.length);
    expect(serializedPayload.includes(hugeLeaf)).toBe(false);
    expect(serializedPayload).not.toContain(secret);
    expect(serializedPayload).toContain(REDACTED_EVENT_VALUE);
  });

  it("redacts denied payload strings before truncating when a secret straddles the cap", async () => {
    const outsideAgentId = "55555555-5555-4555-8555-555555555555";
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
      allowed: false,
      action: input.action,
      reason: "deny_low_trust_boundary",
      explanation: "Peer agent is outside this low-trust boundary.",
    }));

    const description = `${"a".repeat(3960)} Authorization: Bearer sk-live-straddle0987654321`;
    const res = await request(await installActor(createApp(), agentActor(outsideAgentId)))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ description });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    const call = mockLogActivity.mock.calls.find(
      ([, entry]) => (entry as { action?: string }).action === "issue_write_denied"
        && (entry as { details?: { attemptedAction?: string } }).details?.attemptedAction === "issue:mutate",
    );
    expect(call, "expected an issue_write_denied log entry for issue:mutate").toBeTruthy();
    const details = (call![1] as { details: Record<string, unknown> }).details;
    const serializedPayload = JSON.stringify(details.payload);
    expect(serializedPayload).not.toContain("sk-live-straddle");
    expect(serializedPayload).toContain(REDACTED_EVENT_VALUE);
  });

  it("bounds the final serialized denied-write details after JSON escaping (BLO-18614 review fix)", async () => {
    const outsideAgentId = "55555555-5555-4555-8555-555555555555";
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
      allowed: false,
      action: input.action,
      reason: "deny_low_trust_boundary",
      explanation: "Peer agent is outside this low-trust boundary.",
    }));

    // Escaping-heavy content on three TYPED top-level string fields — see the
    // fixture note on the nested-leaf test above for why this no longer rides
    // an open record. Each field is independently capped at
    // DENIED_ISSUE_WRITE_FIELD_MAX_CHARS (4,000) by the per-leaf truncation, so
    // the per-field bound alone cannot hold the TOTAL: every one of these three
    // chars escapes to two JSON bytes, so three capped fields serialize to
    // ~24,000 bytes against the 16,000-byte total cap. That is exactly the gap
    // this test exists to pin, and it needs several fields rather than one
    // large one precisely because the per-field cap would otherwise absorb it.
    const escapingHeavy = "\"\\\n".repeat(3_000);
    const res = await request(await installActor(createApp(), agentActor(outsideAgentId)))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ title: escapingHeavy, description: escapingHeavy, billingCode: escapingHeavy });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    const call = mockLogActivity.mock.calls.find(
      ([, entry]) => (entry as { action?: string }).action === "issue_write_denied"
        && (entry as { details?: { attemptedAction?: string } }).details?.attemptedAction === "issue:mutate",
    );
    expect(call, "expected an issue_write_denied log entry for issue:mutate").toBeTruthy();
    const details = (call![1] as { details: Record<string, unknown> }).details;
    expect(Buffer.byteLength(JSON.stringify(details), "utf8")).toBeLessThanOrEqual(16_000);
    expect(details.payload).toEqual(expect.objectContaining({
      __redacted: true,
      reason: "payload exceeded total audit size cap after redaction/truncation",
    }));
  });

  // BLO-18614: the linked-execution-lock comment-widening (allow a comment
  // on the parent/child of the actor's currently-locked issue) was split out
  // of this PR per CEO direction after review — see PR #806 discussion. This
  // PR ships denial-recording only; the widening may return as a separate,
  // narrower follow-up if the observed cases still need it.

  it("implicitly reopens closed issues via POST comments when an agent is assigned", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("done"),
      ...patch,
    }));

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "hello" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      { status: "todo" },
    );
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        reason: "issue_reopened_via_comment",
        payload: expect.objectContaining({
          reopenedFrom: "done",
        }),
      }),
    ));
  });

  it("allows non-assignee agent POST comments on closed issues without reopening", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "hello",
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: "33333333-3333-4333-8333-333333333333",
      authorUserId: null,
    });

    const res = await request(await installActor(createApp(), {
      type: "agent",
      agentId: "33333333-3333-4333-8333-333333333333",
      companyId: "company-1",
      source: "agent_key",
      runId: "77777777-7777-4777-8777-777777777777",
    }))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "hello" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      "hello",
      expect.objectContaining({ agentId: "33333333-3333-4333-8333-333333333333" }),
      expect.any(Object),
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("allows mention-granted non-assignee agent POST comments on closed issues without reopening", async () => {
    const mentionedAgentId = "33333333-3333-4333-8333-333333333333";
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "I can answer the mention without reopening.",
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: mentionedAgentId,
      authorUserId: null,
    });
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => {
      const allowed = input.action === "issue:comment";
      return {
        allowed,
        action: input.action,
        reason: allowed ? "allow_issue_mention_grant" : "deny_missing_grant",
        explanation: allowed ? "Allowed by a mention-scoped issue comment grant." : "Missing permission.",
      };
    });

    const res = await request(await installActor(createApp(), agentActor(mentionedAgentId)))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "I can answer the mention without reopening." });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    expect(mockAccessService.decide).not.toHaveBeenCalledWith(expect.objectContaining({ action: "issue:mutate" }));
  });

  it.each([
    ["resume", { resume: true }],
    ["reopen", { reopen: true }],
  ])(
    // Mention grants are append-only; explicit lifecycle intent still requires mutation authority.
    "denies mention-granted non-assignee agent POST comments on closed issues with %s intent",
    async (_name, intent) => {
      const mentionedAgentId = "33333333-3333-4333-8333-333333333333";
      mockIssueService.getById.mockResolvedValue(makeIssue("done"));
      mockIssueService.addComment.mockResolvedValue({
        id: "comment-1",
        issueId: "11111111-1111-4111-8111-111111111111",
        companyId: "company-1",
        body: "Please continue this closed issue.",
        createdAt: new Date(),
        updatedAt: new Date(),
        authorAgentId: mentionedAgentId,
        authorUserId: null,
      });
      mockAccessService.decide.mockImplementation(async (input: { action?: string }) => {
        const allowed = input.action === "issue:comment";
        return {
          allowed,
          action: input.action,
          reason: allowed ? "allow_issue_mention_grant" : "deny_missing_grant",
          explanation: allowed ? "Allowed by a mention-scoped issue comment grant." : "Missing permission.",
        };
      });

      const res = await request(await installActor(createApp(), agentActor(mentionedAgentId)))
        .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
        .send({ body: "Please continue this closed issue.", ...intent });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      // PEN-4495 attached a mutation remediation to this denial — the same
      // `deny_missing_grant` / `grant` pair, now carrying the route out. Keep
      // the match exact so a further unexpected key is still a failure, but
      // hold `remediation` open as a string and pin it below by what it has to
      // *do* rather than by its wording, so the prose stays editable while the
      // actionable half cannot vanish unasserted (PEN-2427).
      expect(res.body).toEqual({
        error: "Issue is outside this actor's authorization boundary (grant)",
        details: {
          reason: "deny_missing_grant",
          boundary: "grant",
          remediation: expect.any(String),
        },
      });
      // Chasing the mention named in the COMMENT remediation is what cost three
      // agents a run each; this denial has to close that door and name the two
      // routes that work, including who to ask.
      expect(res.body.details.remediation).toMatch(/no grant can satisfy issue:mutate/i);
      expect(res.body.details.remediation).toMatch(/being @-mentioned here does not authorize it/i);
      expect(res.body.details.remediation).toMatch(/ask the assignee to make the write for you/i);
      expect(res.body.details.remediation).toMatch(/have the issue assigned to you/i);
      // PEN-4524: pin the regression NEGATIVELY, in the same spirit as the note
      // above — the prose stays editable, but it may not go back to claiming
      // that managing the assignee / creating the issue / holding a blocks edge
      // "carry comment access only". `PATCH /issues/:id` opts into
      // `allowCreatorOrManagerChainOwnership` (BLO-18797) and
      // `allowParkedDisposition` (BLO-27912), so a creator or manager-chain
      // actor holds two shape-gated `issue:mutate` writes and that clause told
      // them park/unpark was closed when it is open. Nothing pinned this, which
      // is why it survived two reviews: a denial that explains itself *wrongly*
      // is the defect this remediation exists to fix, wearing a fix's clothing.
      expect(res.body.details.remediation).not.toMatch(/comment access only/i);
      expect(res.body.details.remediation).toContain("agent://22222222-2222-4222-8222-222222222222");
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({ action: "issue:comment" }));
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({ action: "issue:mutate" }));
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    },
  );

  // POST self-comment from the assignee agent on a done issue with explicit
  // reopen=true is the same log-class signal — the guard must suppress reopen.
  it("does not reopen via POST comment+reopen when the assignee agent is the actor on a done issue", async () => {
    const assigneeAgentId = "22222222-2222-4222-8222-222222222222";
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("done"),
      ...patch,
    }));
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "log line",
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: assigneeAgentId,
      authorUserId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: assigneeAgentId,
        companyId: "company-1",
        runId: "run-self",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "log line", reopen: true });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).not.toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({ status: "todo" }),
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: "issue_reopened_via_comment" }),
    );
  });

  // Same guard on cancelled status — explicit resume must use `resume: true`,
  // a log-class self-comment with `reopen: true` is not a reopen signal.
  it("does not reopen via POST comment+reopen when the assignee agent is the actor on a cancelled issue", async () => {
    const assigneeAgentId = "22222222-2222-4222-8222-222222222222";
    mockIssueService.getById.mockResolvedValue(makeIssue("cancelled"));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("cancelled"),
      ...patch,
    }));
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "log line",
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: assigneeAgentId,
      authorUserId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: assigneeAgentId,
        companyId: "company-1",
        runId: "run-self",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      // Cancelled issues reject explicit resume entirely, so only reopen=true
      // is observable here — the guard is what keeps it from flipping back.
      .send({ body: "log line", reopen: true });

    // Cancelled issues are rejected at assertExplicitResumeIntentAllowed for
    // agent actors with reopen=true (409). The guard runs after that, but
    // either way no reopen wakeup must fire and no status update to todo.
    expect([200, 201, 409]).toContain(res.status);
    expect(mockIssueService.update).not.toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({ status: "todo" }),
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: "issue_reopened_via_comment" }),
    );
  });

  // The guard must block explicit reopen=true + comment by the assignee agent
  // on their own done issue (assignee self-comments are log lines, not reopen
  // signals; explicit resume intent is delivered via `resume: true` instead).
  it("does not reopen via PATCH comment+reopen when the assignee agent is the actor on a done issue", async () => {
    const assigneeAgentId = "22222222-2222-4222-8222-222222222222";
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("done"),
      ...patch,
    }));

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: assigneeAgentId,
        companyId: "company-1",
        runId: "run-self",
      }),
    )
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "log line", reopen: true });

    expect(res.status).toBe(200);
    expect(mockLogActivity).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        details: expect.objectContaining({ reopened: true }),
      }),
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: "issue_reopened_via_comment" }),
    );
  });

  // The guard compares against the issue's current assignee, not the requested
  // one — so an admin agent reassigning a different agent's terminal issue to
  // themselves with comment + reopen=true still reopens as today (AC-3).
  it("still reopens a done issue via PATCH when a different agent reassigns to self with reopen=true", async () => {
    const otherAgentId = "33333333-3333-4333-8333-333333333333";
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
      allowed: true,
      action: input.action,
      reason: "allow_explicit_grant",
      explanation: "Allowed by test grant.",
    }));
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("done"),
      ...patch,
    }));

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: otherAgentId,
        companyId: "company-1",
        runId: "run-other",
      }),
    )
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "taking over", reopen: true, assigneeAgentId: otherAgentId });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        assigneeAgentId: otherAgentId,
        status: "todo",
      }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        details: expect.objectContaining({
          reopened: true,
          reopenedFrom: "done",
          status: "todo",
        }),
      }),
    );
  });

  it("moves assigned blocked issues back to todo via POST comments", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("blocked"));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("blocked"),
      ...patch,
    }));

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "please continue" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      { status: "todo" },
    );
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        reason: "issue_reopened_via_comment",
        payload: expect.objectContaining({
          commentId: "comment-1",
          reopenedFrom: "blocked",
          mutation: "comment",
        }),
        contextSnapshot: expect.objectContaining({
          issueId: "11111111-1111-4111-8111-111111111111",
          wakeCommentId: "comment-1",
          wakeReason: "issue_reopened_via_comment",
          reopenedFrom: "blocked",
        }),
      }),
    ));
  });

  it("moves in-progress issues with a scheduled retry back to todo via POST human comments", async () => {
    const issue = {
      ...makeIssue("in_progress"),
      executionRunId: "retry-run-1",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue({
      runId: "retry-run-1",
      status: "scheduled_retry",
      agentId: "22222222-2222-4222-8222-222222222222",
      agentName: "CodexCoder",
      retryOfRunId: "source-run-1",
      scheduledRetryAt: new Date("2026-05-18T14:00:00.000Z"),
      scheduledRetryAttempt: 1,
      scheduledRetryReason: "transient_failure",
      error: null,
      errorCode: null,
    });
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));
    mockHeartbeatService.cancelRun.mockResolvedValue({
      id: "retry-run-1",
      companyId: "company-1",
      agentId: "22222222-2222-4222-8222-222222222222",
      status: "cancelled",
    });

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "I added the missing detail; please continue." });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      { status: "todo" },
    );
    expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith("retry-run-1");
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        details: expect.objectContaining({
          status: "todo",
          scheduledRetrySupersededByComment: true,
          scheduledRetryRunId: "retry-run-1",
          cancelledScheduledRetryRunId: "retry-run-1",
        }),
      }),
    );
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        reason: "issue_commented",
        payload: expect.objectContaining({
          commentId: "comment-1",
          mutation: "comment",
        }),
        contextSnapshot: expect.objectContaining({
          wakeReason: "issue_commented",
          source: "issue.comment",
        }),
      }),
    ));
  });

  it("still moves scheduled-retry issues to todo and adds the comment when retry cancellation fails (best-effort cancel)", async () => {
    // Contract change vs. original: the issue.todo update is durable and now
    // happens BEFORE the scheduled-retry cancellation. Reversing the order
    // would risk orphaning the issue in `in_progress` with no retry path if
    // the update failed mid-flight. Cancellation itself is best-effort — a
    // failure logs + records a `scheduledRetryCancellationFailed` flag on
    // the activity, then continues through comment-add and wake-up. The
    // original retry will fire harmlessly against the now-`todo` issue and
    // exit clean.
    const issue = {
      ...makeIssue("in_progress"),
      executionRunId: "retry-run-1",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue({
      runId: "retry-run-1",
      status: "scheduled_retry",
      agentId: "22222222-2222-4222-8222-222222222222",
      agentName: "CodexCoder",
      retryOfRunId: "source-run-1",
      scheduledRetryAt: new Date("2026-05-18T14:00:00.000Z"),
      scheduledRetryAttempt: 1,
      scheduledRetryReason: "transient_failure",
      error: null,
      errorCode: null,
    });
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));
    mockHeartbeatService.cancelRun.mockRejectedValue(new Error("cancel failed"));

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "I added the missing detail; please continue." });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      { status: "todo" },
    );
    expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith("retry-run-1");
    expect(mockIssueService.addComment).toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        details: expect.objectContaining({
          status: "todo",
          scheduledRetrySupersededByComment: true,
          scheduledRetryRunId: "retry-run-1",
          scheduledRetryCancellationFailed: true,
        }),
      }),
    );
    // cancelledScheduledRetryRunId should be absent — the cancel did not succeed.
    expect(mockLogActivity).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        details: expect.objectContaining({ cancelledScheduledRetryRunId: expect.anything() }),
      }),
    );
  });

  it("keeps ordinary in-progress POST human comments in progress when no scheduled retry exists", async () => {
    const issue = makeIssue("in_progress");
    mockIssueService.getById.mockResolvedValue(issue);

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "Checking in without retry state." });

    expect(res.status).toBe(201);
    expect(mockIssueService.getCurrentScheduledRetry).toHaveBeenCalledWith("11111111-1111-4111-8111-111111111111");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        reason: "issue_commented",
      }),
    ));
  });

  it("persists a user reply before moving an awaiting-user blocked issue to todo via POST comments", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("blocked"));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
      if (mockIssueService.addComment.mock.calls.length === 0) {
        const err = new Error("Blocked issue is awaiting user input") as Error & { status?: number };
        err.status = 409;
        throw err;
      }
      return {
        ...makeIssue("blocked"),
        ...patch,
      };
    });

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "Omar replied: use preview.blockcast.example" });

    expect(res.status).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      "Omar replied: use preview.blockcast.example",
      { agentId: undefined, userId: "local-board", runId: null },
      expect.objectContaining({ authorType: "user" }),
    );
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      { status: "todo" },
    );
    expect(mockIssueService.addComment.mock.invocationCallOrder[0]).toBeLessThan(
      mockIssueService.update.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER,
    );
  });

  it("lets an authorized agent comment and resume a blocked issue despite an awaiting-user latch", async () => {
    const issue = {
      ...makeIssue("blocked"),
      checkoutRunId: "run-1",
      executionRunId: "run-1",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockResolvedValue({ ...issue, status: "todo" });

    const res = await request(await installActor(createApp(), agentActor()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "Intentional manual resolution recorded; resume work.", resume: true });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      { status: "todo" },
    );
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      "Intentional manual resolution recorded; resume work.",
      { agentId: issue.assigneeAgentId, userId: undefined, runId: "run-1" },
      expect.objectContaining({ authorType: "agent" }),
    );
  });

  it("passes validated comment presentation fields to trusted board comment writes", async () => {
    const app = await installActor(createApp());
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      authorType: "user",
      authorAgentId: null,
      authorUserId: "local-board",
      body: "Paperclip needs a disposition before this issue can continue.",
      presentation: { kind: "system_notice", tone: "warning", detailsDefaultOpen: false },
      metadata: {
        version: 1,
        sections: [{ rows: [{ type: "key_value", label: "Cause", value: "successful_run_missing_state" }] }],
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockIssueService.findMentionedAgents.mockResolvedValue([]);

    const metadata = {
      version: 1,
      sections: [{ rows: [{ type: "key_value", label: "Cause", value: "successful_run_missing_state" }] }],
    };
    const presentation = { kind: "system_notice", tone: "warning" };
    const res = await request(app)
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({
        body: "Paperclip needs a disposition before this issue can continue.",
        presentation,
        metadata,
      });

    expect(res.status).toBe(201);
    // PEN-5682: a fifth argument — the transaction handle — because the comment
    // and its effect intents now commit together. The first four are unchanged,
    // which is the whole point of asserting them here.
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      "Paperclip needs a disposition before this issue can continue.",
      { agentId: undefined, userId: "local-board", runId: null },
      {
        authorType: "user",
        presentation: { kind: "system_notice", tone: "warning", detailsDefaultOpen: false },
        metadata,
        idempotencyKey: null,
        sourceTrust: null,
      },
      mockTx,
    );
  });

  it("rejects structured comment presentation fields from agent-authenticated writes", async () => {
    const app = await installActor(createApp(), agentActor());
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));

    const res = await request(app)
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({
        body: "Hidden details",
        presentation: { kind: "system_notice", tone: "warning" },
        metadata: {
          version: 1,
          sections: [{ rows: [{ type: "key_value", label: "Cause", value: "covert_channel_attempt" }] }],
        },
      });

    expect(res.status).toBe(403);
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue_write_denied",
        entityType: "issue",
        entityId: "11111111-1111-4111-8111-111111111111",
        details: expect.objectContaining({
          attemptedAction: "issue:comment",
          reason: "deny_structured_comment_fields",
          responseStatus: 403,
          quarantined: true,
        }),
      }),
      // Publication must be deferred past commit: `activity.logged` escapes the
      // transaction, so an inline emit would race row visibility and survive a
      // rollback as a phantom event.
      { deferPublish: true },
    );
  });

  it("records closed workspace POST comment denials with redacted payload", async () => {
    const app = await installActor(createApp(), agentActor());
    mockIssueService.getById.mockResolvedValue({
      ...makeIssue("todo"),
      executionWorkspaceId: "workspace-1",
    });
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      name: "Archived workspace",
      mode: "isolated_workspace",
      status: "archived",
      closedAt: new Date("2026-07-30T00:00:00.000Z"),
    });

    const res = await request(app)
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "Authorization: Bearer sk-denied-secret-value" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    const call = mockLogActivity.mock.calls.find(
      ([, entry]) => (entry as { action?: string }).action === "issue_write_denied"
        && (entry as { details?: { attemptedAction?: string } }).details?.attemptedAction === "issue:comment",
    );
    expect(call, "expected an issue_write_denied log entry for issue:comment").toBeTruthy();
    const details = (call![1] as { details: Record<string, unknown> }).details;
    expect(details).toEqual(expect.objectContaining({
      attemptedAction: "issue:comment",
      reason: "deny_closed_execution_workspace",
      responseStatus: 409,
      quarantined: true,
    }));
    const serializedPayload = JSON.stringify(details.payload);
    expect(serializedPayload).not.toContain("sk-denied-secret-value");
    expect(serializedPayload).toContain(REDACTED_EVENT_VALUE);
  });

  it("rejects invalid comment metadata before writing a comment", async () => {
    const app = await installActor(createApp());
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));

    const res = await request(app)
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({
        body: "Invalid metadata",
        metadata: { version: 1, arbitrary: true },
      });

    expect(res.status).toBe(400);
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  it("does not move dependency-blocked issues to todo via POST comments", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("blocked"));
    mockIssueService.getDependencyReadiness.mockResolvedValue({
      issueId: "11111111-1111-4111-8111-111111111111",
      blockerIssueIds: ["33333333-3333-4333-8333-333333333333"],
      unresolvedBlockerIssueIds: ["33333333-3333-4333-8333-333333333333"],
      unresolvedBlockerCount: 1,
      allBlockersDone: false,
      isDependencyReady: false,
    });

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "what is happening?" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).not.toHaveBeenCalled();
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        reason: "issue_commented",
        payload: expect.objectContaining({
          commentId: "comment-1",
          mutation: "comment",
        }),
        contextSnapshot: expect.objectContaining({
          issueId: "11111111-1111-4111-8111-111111111111",
          wakeCommentId: "comment-1",
          wakeReason: "issue_commented",
        }),
      }),
    ));
  });

  it("does not implicitly reopen closed issues via POST comments when no agent is assigned", async () => {
    mockIssueService.getById.mockResolvedValue({
      ...makeIssue("done"),
      assigneeAgentId: null,
      assigneeUserId: "local-board",
    });

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "hello" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("does not implicitly reopen done issues via POST comments when the comment runId matches the issue's checkout run", async () => {
    mockIssueService.getById.mockResolvedValue({
      ...makeIssue("done"),
      checkoutRunId: "run-same-as-actor",
      executionRunId: null,
    });

    const res = await request(await installActor(createApp(), {
      type: "board",
      userId: "local-board",
      companyIds: ["company-1"],
      source: "local_implicit",
      isInstanceAdmin: false,
      runId: "run-same-as-actor",
    }))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "Done — final note from the run that owns the issue" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).not.toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({ status: "todo" }),
    );
  });

  it("does not implicitly reopen done issues via POST comments when the comment runId matches the issue's execution run", async () => {
    mockIssueService.getById.mockResolvedValue({
      ...makeIssue("done"),
      checkoutRunId: null,
      executionRunId: "run-same-as-actor",
    });

    const res = await request(await installActor(createApp(), {
      type: "board",
      userId: "local-board",
      companyIds: ["company-1"],
      source: "local_implicit",
      isInstanceAdmin: false,
      runId: "run-same-as-actor",
    }))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "Done — note from the still-active execution run" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).not.toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({ status: "todo" }),
    );
  });

  it("still implicitly reopens done issues via POST comments when the comment runId differs from the issue's owning run", async () => {
    mockIssueService.getById.mockResolvedValue({
      ...makeIssue("done"),
      checkoutRunId: "run-owning",
      executionRunId: "run-owning",
    });
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("done"),
      ...patch,
    }));

    const res = await request(await installActor(createApp(), {
      type: "board",
      userId: "local-board",
      companyIds: ["company-1"],
      source: "local_implicit",
      isInstanceAdmin: false,
      runId: "run-different",
    }))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "Real human follow-up — please reopen" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      { status: "todo" },
    );
  });

  it("does not implicitly reopen done issues via the PATCH comment path when actor runId matches the issue's checkout run", async () => {
    const issue = {
      ...makeIssue("done"),
      checkoutRunId: "run-same-as-actor",
      executionRunId: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
    }));

    const res = await request(await installActor(createApp(), {
      type: "board",
      userId: "local-board",
      companyIds: ["company-1"],
      source: "local_implicit",
      isInstanceAdmin: false,
      runId: "run-same-as-actor",
    }))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "Done — final note from the run that owns the issue" });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).not.toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({ status: "todo" }),
    );
  });

  it("moves assigned blocked issues back to todo via the PATCH comment path", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("blocked"));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("blocked"),
      ...patch,
    }));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "please continue" });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        status: "todo",
        actorAgentId: null,
        actorUserId: "local-board",
      }),
    );
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        reason: "issue_reopened_via_comment",
        payload: expect.objectContaining({
          commentId: "comment-1",
          reopenedFrom: "blocked",
          mutation: "comment",
        }),
      }),
    ));
  });

  it("moves in-progress issues with a scheduled retry back to todo via the PATCH comment path", async () => {
    const issue = {
      ...makeIssue("in_progress"),
      executionRunId: "retry-run-1",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue({
      runId: "retry-run-1",
      status: "scheduled_retry",
      agentId: "22222222-2222-4222-8222-222222222222",
      agentName: "CodexCoder",
      retryOfRunId: "source-run-1",
      scheduledRetryAt: new Date("2026-05-18T14:00:00.000Z"),
      scheduledRetryAttempt: 1,
      scheduledRetryReason: "transient_failure",
      error: null,
      errorCode: null,
    });
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));
    mockHeartbeatService.cancelRun.mockResolvedValue({
      id: "retry-run-1",
      companyId: "company-1",
      agentId: "22222222-2222-4222-8222-222222222222",
      status: "cancelled",
    });

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "Retry window is over; please continue." });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        status: "todo",
        actorAgentId: null,
        actorUserId: "local-board",
      }),
    );
    expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith("retry-run-1");
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        reason: "issue_commented",
        payload: expect.objectContaining({
          commentId: "comment-1",
          mutation: "comment",
        }),
      }),
    ));
  });

  it("does not move scheduled-retry issues to todo when PATCH comment retry cancellation fails", async () => {
    const issue = {
      ...makeIssue("in_progress"),
      executionRunId: "retry-run-1",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue({
      runId: "retry-run-1",
      status: "scheduled_retry",
      agentId: "22222222-2222-4222-8222-222222222222",
      agentName: "CodexCoder",
      retryOfRunId: "source-run-1",
      scheduledRetryAt: new Date("2026-05-18T14:00:00.000Z"),
      scheduledRetryAttempt: 1,
      scheduledRetryReason: "transient_failure",
      error: null,
      errorCode: null,
    });
    mockHeartbeatService.cancelRun.mockRejectedValue(new Error("cancel failed"));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "Retry window is over; please continue." });

    expect(res.status).toBe(500);
    expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith("retry-run-1");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "issue.updated" }),
    );
  });

  it("rejects non-assignee agent PATCH comments on closed issues", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "hello",
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: "33333333-3333-4333-8333-333333333333",
      authorUserId: null,
    });
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("done"),
      ...patch,
    }));

    const res = await request(await installActor(createApp(), {
      type: "agent",
      agentId: "33333333-3333-4333-8333-333333333333",
      companyId: "company-1",
      source: "agent_key",
      runId: "88888888-8888-4888-8888-888888888888",
    }))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "hello" });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Agent cannot mutate another agent's issue");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("does not move dependency-blocked issues to todo via the PATCH comment path", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("blocked"));
    mockIssueService.getDependencyReadiness.mockResolvedValue({
      issueId: "11111111-1111-4111-8111-111111111111",
      blockerIssueIds: ["33333333-3333-4333-8333-333333333333"],
      unresolvedBlockerIssueIds: ["33333333-3333-4333-8333-333333333333"],
      unresolvedBlockerCount: 1,
      allBlockersDone: false,
      isDependencyReady: false,
    });
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("blocked"),
      ...patch,
    }));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "what is happening?" });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        actorAgentId: null,
        actorUserId: "local-board",
      }),
    );
    expect(mockIssueService.update).not.toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({ status: "todo" }),
    );
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        reason: "issue_commented",
        payload: expect.objectContaining({
          commentId: "comment-1",
          mutation: "comment",
        }),
      }),
    ));
  });

  it("wakes the assignee when an assigned blocked issue moves back to todo", async () => {
    const issue = makeIssue("blocked");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "todo" });

    expect(res.status).toBe(200);
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        source: "automation",
        triggerDetail: "system",
        reason: "issue_status_changed",
        payload: expect.objectContaining({
          issueId: "11111111-1111-4111-8111-111111111111",
          mutation: "update",
        }),
      }),
    ));
  });

  // PEN-5776: the `issue_status_changed` arm carried no park term, so a PATCH that
  // reopened a row and parked it in the same write dispatched a run onto that row ~1 s
  // later and the park was defeated by the write that created it.
  it("defers the status-change wake to the park deadline when the row is parked", async () => {
    const parkedUntil = new Date(Date.now() + 60 * 60 * 1000);
    const issue = { ...makeIssue("blocked"), parkedUntil };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "todo" });

    expect(res.status).toBe(200);
    // Allow any deferred wakeup task to flush before asserting it never fired.
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({ reason: "issue_status_changed" }),
    );
  });

  // The suppression must not outlive the park, or the deferral becomes a drop.
  it("wakes the assignee when the park has already lapsed", async () => {
    const issue = { ...makeIssue("blocked"), parkedUntil: new Date(Date.now() - 60 * 1000) };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "todo" });

    expect(res.status).toBe(200);
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({ reason: "issue_status_changed" }),
    ));
  });

  // The deferral is only sound where the deadline will pick the row back up.
  // `blocked` is excluded from ISSUE_PARK_EXPIRY_WAKE_STATUSES (PEN-5291), so deferring
  // here would strand the row rather than defer it.
  it("wakes a parked row whose new status is outside the park-expiry sweep", async () => {
    const issue = { ...makeIssue("backlog"), parkedUntil: new Date(Date.now() + 60 * 60 * 1000) };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "blocked" });

    expect(res.status).toBe(200);
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({ reason: "issue_status_changed" }),
    ));
  });

  // PEN-5776 (Ally review on #3462): one PATCH can carry a status change, a comment AND a
  // park — the ordinary reopen shape, and the one measured on PEN-4363. Both wake arms
  // evaluate on such a write and `addWakeup` collects per agent, so the status arm's
  // deferral buys nothing unless the comment arm's `reopened` branch defers too.
  it("defers the reopen-via-comment wake when the same write parks the row", async () => {
    const parkedUntil = new Date(Date.now() + 60 * 60 * 1000);
    const issue = { ...makeIssue("done"), parkedUntil };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "picking this up after the deadline",
    });

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "todo", comment: "picking this up after the deadline" });

    expect(res.status).toBe(200);
    // Allow any deferred wakeup task to flush before asserting it never fired.
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({ reason: "issue_reopened_via_comment" }),
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({ reason: "issue_status_changed" }),
    );
  });

  // The park gate is on the `reopened` branch only. A plain comment on a parked row is a
  // human joining the thread, not a resume, and must still wake.
  it("still wakes on a plain comment to a parked open row", async () => {
    const issue = { ...makeIssue("todo"), parkedUntil: new Date(Date.now() + 60 * 60 * 1000) };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "one question while you are parked",
    });

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "one question while you are parked" });

    expect(res.status).toBe(201);
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({ reason: "issue_commented" }),
    ));
  });

  // A reopen-with-comment on a row whose park has lapsed must still wake.
  it("still wakes on a reopen-via-comment when the park has lapsed", async () => {
    const issue = { ...makeIssue("done"), parkedUntil: new Date(Date.now() - 60 * 1000) };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "deadline passed, back to it",
    });

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "todo", comment: "deadline passed, back to it" });

    expect(res.status).toBe(200);
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({ reason: "issue_reopened_via_comment" }),
    ));
  });

  // PEN-5776 box 3: what the arm genuinely lacked is the term its sibling comment arm
  // carries (BLO-29821) — the POST-update closed-status check. Measured on PEN-5763:
  // a `backlog` -> `cancelled` write woke the assignee 0.319 s later onto a row the same
  // write had retired, and the dispatched run ended `cancelled` with nothing to do.
  it("does not wake the assignee onto a row the same write closed", async () => {
    const issue = makeIssue("backlog");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "cancelled" });

    expect(res.status).toBe(200);
    // Allow any deferred wakeup task to flush before asserting it never fired.
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({ reason: "issue_status_changed" }),
    );
  });

  // The closed-status term must not swallow the reopen it sits next to: the post-update
  // status there is `todo`, not the `done` the row came from.
  it("still wakes on a reopen out of a closed status", async () => {
    const issue = makeIssue("cancelled");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "todo" });

    expect(res.status).toBe(200);
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({ reason: "issue_status_changed" }),
    ));
  });

  // PEN-5776 box 3: the absence of an AUTHOR term on this arm is deliberate, and this
  // test pins it. A seat is not a run — the run that writes the transition is normally
  // exiting, and the new run is how the seat acts on it. The comment arm takes the same
  // position by bypassing its own `selfComment` guard when `reopened` is true.
  it("wakes the assignee on a self-authored reopen (no author predicate, by design)", async () => {
    const issue = makeIssue("done");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await installActor(createApp(), agentActor()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "todo" });

    expect(res.status).toBe(200);
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({ reason: "issue_status_changed" }),
    ));
  });

  it("wakes the assignee when an assigned done issue moves back to todo", async () => {
    const issue = makeIssue("done");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "todo" });

    expect(res.status).toBe(200);
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        source: "automation",
        triggerDetail: "system",
        reason: "issue_status_changed",
        payload: expect.objectContaining({
          issueId: "11111111-1111-4111-8111-111111111111",
          mutation: "update",
        }),
        contextSnapshot: expect.objectContaining({
          issueId: "11111111-1111-4111-8111-111111111111",
          source: "issue.status_change",
        }),
      }),
    );
  });

  it("explicit same-agent resume works through the PATCH comment path", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("done"),
      ...patch,
    }));

    const res = await request(await installActor(createApp(), agentActor()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "please validate the follow-up", resume: true });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        status: "todo",
        actorAgentId: "22222222-2222-4222-8222-222222222222",
        actorUserId: null,
      }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.comment_added",
        details: expect.objectContaining({
          commentId: "comment-1",
          resumeIntent: true,
          followUpRequested: true,
        }),
      }),
    );
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        reason: "issue_reopened_via_comment",
        payload: expect.objectContaining({
          commentId: "comment-1",
          reopenedFrom: "done",
          resumeIntent: true,
          followUpRequested: true,
        }),
      }),
    );
  });

  it("keeps generic same-agent comments on closed issues inert", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));

    const res = await request(await installActor(createApp(), agentActor()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "follow-up note without intent" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("explicit same-agent resume comments reopen closed issues and mark the wake payload", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("done"),
      ...patch,
    }));

    const res = await request(await installActor(createApp(), agentActor()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "please validate the follow-up", resume: true });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      { status: "todo" },
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.comment_added",
        details: expect.objectContaining({
          commentId: "comment-1",
          resumeIntent: true,
          followUpRequested: true,
        }),
      }),
    );
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        reason: "issue_reopened_via_comment",
        payload: expect.objectContaining({
          commentId: "comment-1",
          reopenedFrom: "done",
          resumeIntent: true,
          followUpRequested: true,
        }),
        contextSnapshot: expect.objectContaining({
          wakeReason: "issue_reopened_via_comment",
          resumeIntent: true,
          followUpRequested: true,
        }),
      }),
    );
  });

  it("rejects explicit agent resume intent from a non-assignee", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));

    const res = await request(await installActor(createApp(), agentActor("44444444-4444-4444-8444-444444444444")))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "restart someone else's work", resume: true });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Agent cannot request follow-up for another agent's issue");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue_write_denied",
        entityType: "issue",
        entityId: "11111111-1111-4111-8111-111111111111",
        details: expect.objectContaining({
          attemptedAction: "issue:mutate",
          reason: "deny_resume_policy",
          responseStatus: 403,
          quarantined: true,
        }),
      }),
      // Publication must be deferred past commit: `activity.logged` escapes the
      // transaction, so an inline emit would race row visibility and survive a
      // rollback as a phantom event.
      { deferPublish: true },
    );
  });

  it("rejects explicit resume intent under an active pause hold", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueTreeControlService.getActivePauseHoldGate.mockResolvedValue({
      holdId: "hold-1",
      rootIssueId: "root-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      isRoot: false,
      mode: "pause",
      reason: "reviewing",
      releasePolicy: null,
    });

    const res = await request(await installActor(createApp(), agentActor()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "please resume", resume: true });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Issue follow-up blocked by active subtree pause hold");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  it("rejects explicit resume intent on cancelled issues", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("cancelled"));

    const res = await request(await installActor(createApp(), agentActor()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "please resume", resume: true });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/Cancelled issues can only be restored by a board user via direct status PATCH/);
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  it("interrupts an active run before a combined comment update", async () => {
    const issue = {
      ...makeIssue("todo"),
      executionRunId: "run-1",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
    }));
    mockHeartbeatService.getRun.mockResolvedValue({
      id: "run-1",
      companyId: "company-1",
      agentId: "22222222-2222-4222-8222-222222222222",
      status: "running",
    });
    mockHeartbeatService.cancelRun.mockResolvedValue({
      id: "run-1",
      companyId: "company-1",
      agentId: "22222222-2222-4222-8222-222222222222",
      status: "cancelled",
    });

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "hello", interrupt: true, assigneeAgentId: "33333333-3333-4333-8333-333333333333" });

    expect(res.status).toBe(200);
    expect(mockHeartbeatService.getRun).toHaveBeenCalledWith("run-1");
    expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
      "run-1",
      "Interrupted by board comment",
      expect.objectContaining({
        errorCode: "operator_interrupted",
        resultJson: expect.objectContaining({
          operatorInterrupted: true,
          interruptionSource: "issue_comment_interrupt",
          interruptedIssueId: "11111111-1111-4111-8111-111111111111",
        }),
        eventMessage: "run interrupted by board comment",
        eventPayload: expect.objectContaining({
          issueId: "11111111-1111-4111-8111-111111111111",
          source: "issue_comment_interrupt",
        }),
      }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "heartbeat.cancelled",
        details: expect.objectContaining({
          source: "issue_comment_interrupt",
          issueId: "11111111-1111-4111-8111-111111111111",
          cancellationKind: "operator_interrupted",
          operatorInterrupted: true,
        }),
      }),
    );
  });

  it("cancels an active run when an issue is marked cancelled", async () => {
    const issue = {
      ...makeIssue("in_progress"),
      executionRunId: "run-1",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
    }));
    mockHeartbeatService.getRun.mockResolvedValue({
      id: "run-1",
      companyId: "company-1",
      agentId: "22222222-2222-4222-8222-222222222222",
      status: "running",
    });
    mockHeartbeatService.cancelRun.mockResolvedValue({
      id: "run-1",
      companyId: "company-1",
      agentId: "22222222-2222-4222-8222-222222222222",
      status: "cancelled",
    });

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "cancelled" });

    expect(res.status).toBe(200);
    expect(mockHeartbeatService.getRun).toHaveBeenCalledWith("run-1");
    expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith("run-1");
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "heartbeat.cancelled",
        details: expect.objectContaining({
          source: "issue_status_cancelled",
          issueId: "11111111-1111-4111-8111-111111111111",
        }),
      }),
    );
  });

  it("does not cancel active runs when an issue is marked done", async () => {
    const issue = {
      ...makeIssue("in_progress"),
      executionRunId: "run-1",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
    }));
    mockHeartbeatService.getRun.mockResolvedValue({
      id: "run-1",
      companyId: "company-1",
      agentId: "22222222-2222-4222-8222-222222222222",
      status: "running",
    });

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "done" });

    expect(res.status).toBe(200);
    expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
  });

  it("writes decision ids into executionState and inserts the decision inside the transaction", async () => {
    const policy = (await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "approval",
          participants: [{ type: "user", userId: "local-board" }],
        },
      ],
    }))!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: null,
      assigneeUserId: "local-board",
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "approval",
        currentParticipant: { type: "user", userId: "local-board" },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
      ...issue,
      ...patch,
      executionState: patch.executionState,
      status: "done",
      completedAt: new Date(),
      updatedAt: new Date(),
      _tx: tx,
    }));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "done", comment: "Approved for ship" });

    expect(res.status).toBe(200);
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        executionState: expect.objectContaining({
          status: "completed",
          lastDecisionId: expect.any(String),
          lastDecisionOutcome: "approved",
        }),
      }),
      mockTx,
    );
    const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, any>;
    const decisionId = updatePatch.executionState.lastDecisionId;
    expect(mockTxInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        id: decisionId,
        issueId: "11111111-1111-4111-8111-111111111111",
        outcome: "approved",
        body: "Approved for ship",
      }),
    );
  });

  it("auto-approves a reviewer comment with the APPROVED review marker", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-1",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
      ...issue,
      ...patch,
      executionState: patch.executionState,
      status: "done",
      completedAt: new Date(),
      updatedAt: new Date(),
      _tx: tx,
    }));

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-1",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: "comment-review-1",
      issueId: issue.id,
      body: reviewBody,
    });
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        status: "done",
        actorAgentId: reviewerAgentId,
        actorUserId: null,
        executionState: expect.objectContaining({
          status: "completed",
          lastDecisionId: expect.any(String),
          lastDecisionOutcome: "approved",
        }),
      }),
      mockTx,
    );
  });

  it("auto-approves a reviewer comment with structured review metadata", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "kind: review\ndecision: approved\nsummary: ship it";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-2",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
      ...issue,
      ...patch,
      executionState: patch.executionState,
      status: "done",
      completedAt: new Date(),
      updatedAt: new Date(),
      _tx: tx,
    }));

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-2",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: "comment-review-2",
      issueId: issue.id,
      body: reviewBody,
    });
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        status: "done",
        actorAgentId: reviewerAgentId,
        actorUserId: null,
        executionState: expect.objectContaining({
          status: "completed",
          lastDecisionId: expect.any(String),
          lastDecisionOutcome: "approved",
        }),
      }),
      mockTx,
    );
  });

  it("auto-approves a reviewer comment and wakes dependents when the final blocker resolves", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const dependentAgentId = "44444444-4444-4444-8444-444444444444";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
      parentId: null,
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-3",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
      ...issue,
      ...patch,
      executionState: patch.executionState,
      status: "done",
      completedAt: new Date(),
      updatedAt: new Date(),
      _tx: tx,
    }));
    mockIssueService.listWakeableBlockedDependents.mockResolvedValue([
      {
        id: "dependent-1",
        assigneeAgentId: dependentAgentId,
        blockerIssueIds: [issue.id],
      },
    ]);

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-3",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(mockIssueService.listWakeableBlockedDependents).toHaveBeenCalledWith(issue.id);
    await waitForWakeup(() => {
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        dependentAgentId,
        expect.objectContaining({
          reason: "issue_blockers_resolved",
          payload: expect.objectContaining({
            issueId: "dependent-1",
            resolvedBlockerIssueId: issue.id,
            blockerIssueIds: [issue.id],
          }),
        }),
      );
    });
  });

  it("does not wake the returnAssignee with issue_commented when auto-approval reassigns the issue", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const returnAssigneeAgentId = "22222222-2222-4222-8222-222222222222";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: returnAssigneeAgentId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: APPROVED";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-5",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    // Simulate the policy transition reassigning the now-done issue back to the
    // returnAssignee so the post-mutation assignee differs from the reviewer.
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
      ...issue,
      ...patch,
      executionState: patch.executionState,
      assigneeAgentId: returnAssigneeAgentId,
      status: "done",
      completedAt: new Date(),
      updatedAt: new Date(),
      _tx: tx,
    }));

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-stale-isclosed",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    // Allow any deferred wakeup task to flush before asserting it never fired.
    await new Promise((resolve) => setImmediate(resolve));
    const issueCommentedWakeCalls = mockHeartbeatService.wakeup.mock.calls.filter(
      ([, wakeup]: [string, { reason?: string }]) => wakeup?.reason === "issue_commented",
    );
    expect(issueCommentedWakeCalls).toEqual([]);
  });

  it("does not auto-approve APPROVED comments from a non-review participant", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-4",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: null,
      authorUserId: "local-board",
    });

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(insertedTableNames()).not.toContain("issue_execution_decisions");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: "issue_blockers_resolved" }),
    );
  });

  it("does not auto-approve when actor kind disagrees with the participant kind", async () => {
    // The reviewer participant is a USER, but the request actor is an AGENT whose id collides
    // with that user's id. The auto-approval gate must dispatch on actor kind, not just id, so
    // this comment must follow the normal non-approval insert path.
    const sharedId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "user", userId: sharedId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: null,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "user", userId: sharedId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nShipping.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-mismatched-kind",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: sharedId,
      authorUserId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: sharedId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-kind-mismatch",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(insertedTableNames()).not.toContain("issue_execution_decisions");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("does not auto-approve structured metadata separated by a blank line", async () => {
    // Even though both `kind: review` and `decision: approved` appear, a blank line between
    // them means they are not on truly consecutive lines, so the strict regex must reject it.
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "kind: review\n\ndecision: approved";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-blank-line-metadata",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-blank-line-metadata",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(insertedTableNames()).not.toContain("issue_execution_decisions");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("does not auto-approve reviewer comments without an approval marker", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "Looks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-5",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-5",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(insertedTableNames()).not.toContain("issue_execution_decisions");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("does not auto-approve approval comments outside the in_review status", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_progress",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-6",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-6",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(insertedTableNames()).not.toContain("issue_execution_decisions");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  describe.each([
    { name: "uppercase negation", body: "## Review: NOT APPROVED" },
    { name: "uppercase negation with trailing period", body: "## Review: NOT APPROVED." },
    { name: "mixed-case negation", body: "## Review: Not approved." },
    { name: "do-not phrasing", body: "## Review: Do not approve" },
    { name: "present-progressive negation", body: "## Review: Not approving" },
    { name: "structured rejection", body: "kind: review\ndecision: rejected\nsummary: ship it" },
    { name: "structured changes_requested", body: "kind: review\ndecision: changes_requested\nsummary: ship it" },
    {
      name: "disjoint structured metadata across prose",
      body: "kind: review\n\nThe previous sprint decision: approved by stakeholders, but this round still needs work.",
    },
    {
      name: "disjoint structured metadata with summary line between",
      body: "kind: review\nsummary: needs more work\ndecision: approved",
    },
  ])("does not auto-approve negated approval phrasings ($name)", ({ body }) => {
    it("rejects the auto-approval transition and keeps the comment as a regular comment", async () => {
      const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
      const policy = await normalizePolicy({
        stages: [
          {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            type: "review",
            participants: [{ type: "agent", agentId: reviewerAgentId }],
          },
        ],
      })!;
      const issue = {
        ...makeIssue("todo"),
        status: "in_review",
        assigneeAgentId: reviewerAgentId,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: policy.stages[0].id,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: reviewerAgentId },
          returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.addComment.mockResolvedValue({
        id: "comment-review-negated",
        issueId: issue.id,
        companyId: issue.companyId,
        body,
        createdAt: new Date(),
        updatedAt: new Date(),
        authorAgentId: reviewerAgentId,
        authorUserId: null,
      });

      const res = await request(
        await installActor(createApp(), {
          type: "agent",
          agentId: reviewerAgentId,
          companyId: "company-1",
          source: "agent_key",
          runId: "run-review-negated",
        }),
      )
        .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
        .send({ body });

      expect(res.status).toBe(201);
      expect(insertedTableNames()).not.toContain("issue_execution_decisions");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    });
  });

  describe.each([
    { name: "uppercase approval", body: "## Review: APPROVED" },
    { name: "trailing punctuation", body: "## Review: APPROVED!" },
    { name: "ticketed approval", body: "## Review: PAP-580 - APPROVED" },
    { name: "lowercase approval", body: "## Review: LGTM, approved" },
    { name: "approval with body context", body: "## Review: APPROVED\n\nReady to ship." },
  ])("auto-approves positive approval phrasings ($name)", ({ body }) => {
    it("triggers the auto-approval transition", async () => {
      const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
      const policy = await normalizePolicy({
        stages: [
          {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            type: "review",
            participants: [{ type: "agent", agentId: reviewerAgentId }],
          },
        ],
      })!;
      const issue = {
        ...makeIssue("todo"),
        status: "in_review",
        assigneeAgentId: reviewerAgentId,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: policy.stages[0].id,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: reviewerAgentId },
          returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.addComment.mockResolvedValue({
        id: "comment-review-positive",
        issueId: issue.id,
        companyId: issue.companyId,
        body,
        createdAt: new Date(),
        updatedAt: new Date(),
        authorAgentId: reviewerAgentId,
        authorUserId: null,
      });
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
        ...issue,
        ...patch,
        executionState: patch.executionState,
        status: "done",
        completedAt: new Date(),
        updatedAt: new Date(),
        _tx: tx,
      }));

      const res = await request(
        await installActor(createApp(), {
          type: "agent",
          agentId: reviewerAgentId,
          companyId: "company-1",
          source: "agent_key",
          runId: "run-review-positive",
        }),
      )
        .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
        .send({ body });

      expect(res.status).toBe(201);
      expect(mockDb.transaction).toHaveBeenCalledTimes(1);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        "11111111-1111-4111-8111-111111111111",
        expect.objectContaining({
          status: "done",
          expectedCurrentStatus: "in_review",
          expectedCurrentExecutionPolicy: policy,
        }),
        mockTx,
      );
      expect(mockLogActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.updated",
          details: expect.objectContaining({
            status: "done",
            source: "auto_approval_comment",
            _previous: { status: "in_review" },
          }),
        }),
      );
    });
  });

  it("rolls back the comment when the auto-approval status transition fails", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-atomic",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    const { unprocessable } = await import("../errors.js");
    mockIssueService.update.mockRejectedValue(unprocessable("Issue can only have one assignee"));

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-atomic",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    // The route must propagate the 422 (no successful 201) and must insert the
    // comment inside the same transaction as the status update so the comment
    // rolls back when the status update fails.
    expect(res.status).toBe(422);
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      reviewBody,
      expect.objectContaining({ agentId: reviewerAgentId }),
      expect.any(Object),
      mockTx,
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("rolls back the auto-approval comment when the issue is concurrently deleted", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-missing",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    // Simulate the concurrent-delete race: svc.update resolves to null instead of throwing.
    mockIssueService.update.mockResolvedValue(null);

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-missing",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    // The route must surface a 404 AND keep the transaction rollback path intact:
    // the addComment INSERT must run inside the same transaction that the throw aborts,
    // so the comment cannot survive when the status update finds no issue.
    expect(res.status).toBe(404);
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      reviewBody,
      expect.objectContaining({ agentId: reviewerAgentId }),
      expect.any(Object),
      mockTx,
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("coerces executor handoff patches into workflow-controlled review wakes", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-1",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
      ...issue,
      ...patch,
      executionState: patch.executionState,
      status: "done",
      completedAt: new Date(),
      updatedAt: new Date(),
      _tx: tx,
    }));

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-1",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: "comment-review-1",
      issueId: issue.id,
      body: reviewBody,
    });
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        status: "done",
        actorAgentId: reviewerAgentId,
        actorUserId: null,
        executionState: expect.objectContaining({
          status: "completed",
          lastDecisionId: expect.any(String),
          lastDecisionOutcome: "approved",
        }),
      }),
      mockTx,
    );
  });

  it("auto-approves a reviewer comment with structured review metadata", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "kind: review\ndecision: approved\nsummary: ship it";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-2",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
      ...issue,
      ...patch,
      executionState: patch.executionState,
      status: "done",
      completedAt: new Date(),
      updatedAt: new Date(),
      _tx: tx,
    }));

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-2",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: "comment-review-2",
      issueId: issue.id,
      body: reviewBody,
    });
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        status: "done",
        actorAgentId: reviewerAgentId,
        actorUserId: null,
        executionState: expect.objectContaining({
          status: "completed",
          lastDecisionId: expect.any(String),
          lastDecisionOutcome: "approved",
        }),
      }),
      mockTx,
    );
  });

  it("auto-approves a reviewer comment and wakes dependents when the final blocker resolves", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const dependentAgentId = "44444444-4444-4444-8444-444444444444";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
      parentId: null,
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-3",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
      ...issue,
      ...patch,
      executionState: patch.executionState,
      status: "done",
      completedAt: new Date(),
      updatedAt: new Date(),
      _tx: tx,
    }));
    mockIssueService.listWakeableBlockedDependents.mockResolvedValue([
      {
        id: "dependent-1",
        assigneeAgentId: dependentAgentId,
        blockerIssueIds: [issue.id],
      },
    ]);

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-3",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(mockIssueService.listWakeableBlockedDependents).toHaveBeenCalledWith(issue.id);
    await waitForWakeup(() => {
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        dependentAgentId,
        expect.objectContaining({
          reason: "issue_blockers_resolved",
          payload: expect.objectContaining({
            issueId: "dependent-1",
            resolvedBlockerIssueId: issue.id,
            blockerIssueIds: [issue.id],
          }),
        }),
      );
    });
  });

  it("does not wake the returnAssignee with issue_commented when auto-approval reassigns the issue", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const returnAssigneeAgentId = "22222222-2222-4222-8222-222222222222";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: returnAssigneeAgentId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: APPROVED";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-5",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    // Simulate the policy transition reassigning the now-done issue back to the
    // returnAssignee so the post-mutation assignee differs from the reviewer.
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
      ...issue,
      ...patch,
      executionState: patch.executionState,
      assigneeAgentId: returnAssigneeAgentId,
      status: "done",
      completedAt: new Date(),
      updatedAt: new Date(),
      _tx: tx,
    }));

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-stale-isclosed",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    // Allow any deferred wakeup task to flush before asserting it never fired.
    await new Promise((resolve) => setImmediate(resolve));
    const issueCommentedWakeCalls = mockHeartbeatService.wakeup.mock.calls.filter(
      ([, wakeup]: [string, { reason?: string }]) => wakeup?.reason === "issue_commented",
    );
    expect(issueCommentedWakeCalls).toEqual([]);
  });

  it("does not auto-approve APPROVED comments from a non-review participant", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-4",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: null,
      authorUserId: "local-board",
    });

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(insertedTableNames()).not.toContain("issue_execution_decisions");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: "issue_blockers_resolved" }),
    );
  });

  it("does not auto-approve when actor kind disagrees with the participant kind", async () => {
    // The reviewer participant is a USER, but the request actor is an AGENT whose id collides
    // with that user's id. The auto-approval gate must dispatch on actor kind, not just id, so
    // this comment must follow the normal non-approval insert path.
    const sharedId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "user", userId: sharedId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: null,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "user", userId: sharedId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nShipping.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-mismatched-kind",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: sharedId,
      authorUserId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: sharedId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-kind-mismatch",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(insertedTableNames()).not.toContain("issue_execution_decisions");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("does not auto-approve structured metadata separated by a blank line", async () => {
    // Even though both `kind: review` and `decision: approved` appear, a blank line between
    // them means they are not on truly consecutive lines, so the strict regex must reject it.
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "kind: review\n\ndecision: approved";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-blank-line-metadata",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-blank-line-metadata",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(insertedTableNames()).not.toContain("issue_execution_decisions");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("does not auto-approve reviewer comments without an approval marker", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "Looks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-5",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-5",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(insertedTableNames()).not.toContain("issue_execution_decisions");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("does not auto-approve approval comments outside the in_review status", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_progress",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-6",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-6",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(insertedTableNames()).not.toContain("issue_execution_decisions");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  describe.each([
    { name: "uppercase negation", body: "## Review: NOT APPROVED" },
    { name: "uppercase negation with trailing period", body: "## Review: NOT APPROVED." },
    { name: "mixed-case negation", body: "## Review: Not approved." },
    { name: "do-not phrasing", body: "## Review: Do not approve" },
    { name: "present-progressive negation", body: "## Review: Not approving" },
    { name: "structured rejection", body: "kind: review\ndecision: rejected\nsummary: ship it" },
    { name: "structured changes_requested", body: "kind: review\ndecision: changes_requested\nsummary: ship it" },
    {
      name: "disjoint structured metadata across prose",
      body: "kind: review\n\nThe previous sprint decision: approved by stakeholders, but this round still needs work.",
    },
    {
      name: "disjoint structured metadata with summary line between",
      body: "kind: review\nsummary: needs more work\ndecision: approved",
    },
  ])("does not auto-approve negated approval phrasings ($name)", ({ body }) => {
    it("rejects the auto-approval transition and keeps the comment as a regular comment", async () => {
      const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
      const policy = await normalizePolicy({
        stages: [
          {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            type: "review",
            participants: [{ type: "agent", agentId: reviewerAgentId }],
          },
        ],
      })!;
      const issue = {
        ...makeIssue("todo"),
        status: "in_review",
        assigneeAgentId: reviewerAgentId,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: policy.stages[0].id,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: reviewerAgentId },
          returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.addComment.mockResolvedValue({
        id: "comment-review-negated",
        issueId: issue.id,
        companyId: issue.companyId,
        body,
        createdAt: new Date(),
        updatedAt: new Date(),
        authorAgentId: reviewerAgentId,
        authorUserId: null,
      });

      const res = await request(
        await installActor(createApp(), {
          type: "agent",
          agentId: reviewerAgentId,
          companyId: "company-1",
          source: "agent_key",
          runId: "run-review-negated",
        }),
      )
        .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
        .send({ body });

      expect(res.status).toBe(201);
      expect(insertedTableNames()).not.toContain("issue_execution_decisions");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    });
  });

  describe.each([
    { name: "uppercase approval", body: "## Review: APPROVED" },
    { name: "trailing punctuation", body: "## Review: APPROVED!" },
    { name: "ticketed approval", body: "## Review: PAP-580 - APPROVED" },
    { name: "lowercase approval", body: "## Review: LGTM, approved" },
    { name: "approval with body context", body: "## Review: APPROVED\n\nReady to ship." },
  ])("auto-approves positive approval phrasings ($name)", ({ body }) => {
    it("triggers the auto-approval transition", async () => {
      const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
      const policy = await normalizePolicy({
        stages: [
          {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            type: "review",
            participants: [{ type: "agent", agentId: reviewerAgentId }],
          },
        ],
      })!;
      const issue = {
        ...makeIssue("todo"),
        status: "in_review",
        assigneeAgentId: reviewerAgentId,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: policy.stages[0].id,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: reviewerAgentId },
          returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.addComment.mockResolvedValue({
        id: "comment-review-positive",
        issueId: issue.id,
        companyId: issue.companyId,
        body,
        createdAt: new Date(),
        updatedAt: new Date(),
        authorAgentId: reviewerAgentId,
        authorUserId: null,
      });
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
        ...issue,
        ...patch,
        executionState: patch.executionState,
        status: "done",
        completedAt: new Date(),
        updatedAt: new Date(),
        _tx: tx,
      }));

      const res = await request(
        await installActor(createApp(), {
          type: "agent",
          agentId: reviewerAgentId,
          companyId: "company-1",
          source: "agent_key",
          runId: "run-review-positive",
        }),
      )
        .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
        .send({ body });

      expect(res.status).toBe(201);
      expect(mockDb.transaction).toHaveBeenCalledTimes(1);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        "11111111-1111-4111-8111-111111111111",
        expect.objectContaining({
          status: "done",
          expectedCurrentStatus: "in_review",
          expectedCurrentExecutionPolicy: policy,
        }),
        mockTx,
      );
      expect(mockLogActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.updated",
          details: expect.objectContaining({
            status: "done",
            source: "auto_approval_comment",
            _previous: { status: "in_review" },
          }),
        }),
      );
    });
  });

  it("rolls back the comment when the auto-approval status transition fails", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-atomic",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    const { unprocessable } = await import("../errors.js");
    mockIssueService.update.mockRejectedValue(unprocessable("Issue can only have one assignee"));

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-atomic",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    // The route must propagate the 422 (no successful 201) and must insert the
    // comment inside the same transaction as the status update so the comment
    // rolls back when the status update fails.
    expect(res.status).toBe(422);
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      reviewBody,
      expect.objectContaining({ agentId: reviewerAgentId }),
      expect.any(Object),
      mockTx,
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("rolls back the auto-approval comment when the issue is concurrently deleted", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-missing",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    // Simulate the concurrent-delete race: svc.update resolves to null instead of throwing.
    mockIssueService.update.mockResolvedValue(null);

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-missing",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    // The route must surface a 404 AND keep the transaction rollback path intact:
    // the addComment INSERT must run inside the same transaction that the throw aborts,
    // so the comment cannot survive when the status update finds no issue.
    expect(res.status).toBe(404);
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      reviewBody,
      expect.objectContaining({ agentId: reviewerAgentId }),
      expect.any(Object),
      mockTx,
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("coerces executor handoff patches into workflow-controlled review wakes", async () => {
    const policy = (await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: "33333333-3333-4333-8333-333333333333" }],
        },
      ],
    }))!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_progress",
      assigneeAgentId: "22222222-2222-4222-8222-222222222222",
      executionPolicy: policy,
      executionState: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: "22222222-2222-4222-8222-222222222222",
        companyId: "company-1",
        runId: "run-1",
      }),
    )
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: "local-board",
        reviewRequest: {
          instructions: "Please verify the fix against the reproduction steps and note any residual risk.",
        },
      });

    expect(res.status).toBe(200);
    expect(res.body.assigneeAgentId).toBe("33333333-3333-4333-8333-333333333333");
    expect(res.body.assigneeUserId).toBeNull();
    expect(res.body.executionState).toMatchObject({
      status: "pending",
      currentStageType: "review",
      currentParticipant: {
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
      },
      returnAssignee: {
        type: "agent",
        agentId: "22222222-2222-4222-8222-222222222222",
      },
      reviewRequest: {
        instructions: "Please verify the fix against the reproduction steps and note any residual risk.",
      },
    });
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "33333333-3333-4333-8333-333333333333",
      expect.objectContaining({
        reason: "execution_review_requested",
        payload: expect.objectContaining({
          issueId: "11111111-1111-4111-8111-111111111111",
          executionStage: expect.objectContaining({
            wakeRole: "reviewer",
            stageType: "review",
            reviewRequest: {
              instructions: "Please verify the fix against the reproduction steps and note any residual risk.",
            },
            allowedActions: ["approve", "request_changes"],
          }),
        }),
      }),
    ));
  });

  it("wakes the return assignee with execution_changes_requested", async () => {
    const policy = (await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: "33333333-3333-4333-8333-333333333333" }],
        },
      ],
    }))!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: "33333333-3333-4333-8333-333333333333" },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "run-2",
      }),
    )
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({
        status: "in_progress",
        comment: "Needs another pass",
      });

    expect(res.status).toBe(200);
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        reason: "execution_changes_requested",
        payload: expect.objectContaining({
          issueId: "11111111-1111-4111-8111-111111111111",
          executionStage: expect.objectContaining({
            wakeRole: "executor",
            stageType: "review",
            lastDecisionOutcome: "changes_requested",
            allowedActions: ["address_changes", "resubmit"],
          }),
        }),
      }),
    ));
  });
});
