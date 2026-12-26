import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  heartbeatService,
  mergeCoalescedContextSnapshot,
  shouldQueueFollowupInsteadOfAbsorbingIntoRunningRun,
} from "../services/heartbeat.js";
import { queueIssueAssignmentWakeup } from "../services/issue-assignment-wakeup.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres PR-review request coalescing tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const allowPenstockGate = {
  checkAdapter: async () => ({ allow: true as const }),
  _resetForTesting: () => {},
};

const TASK_KEY = "pr_review:blockcast/pim-multicast-gateway:1888";

// Shape produced by githubWebhookRoutes' reviewer wake (see
// buildPrReviewerTaskKey + githubContextMetadata in routes/github-webhook.ts).
const reviewerSnapshot = (overrides: Record<string, unknown> = {}) => ({
  taskKey: TASK_KEY,
  wakeReason: "github_pr_review_requested",
  wakeSource: "automation",
  githubPrNumber: 1888,
  githubRepoFullName: "Blockcast/pim-multicast-gateway",
  githubHeadSha: "73bdc7303847",
  reviewKind: "pr_review",
  prRole: "reviewer",
  ...overrides,
});

describe("explicit PR review requests are not absorbed by an in-flight review (BLO-18953)", () => {
  // The in-situ call site applies zombie filtering to the chosen target, which
  // makes a DB-only `running` row fall through for an unrelated reason. These
  // assert the decision itself, where a running run is genuinely live.
  it("does not absorb a review request into a RUNNING same-PR review run", () => {
    expect(
      shouldQueueFollowupInsteadOfAbsorbingIntoRunningRun({
        hasRunningSameScopeRun: true,
        hasQueuedSameScopeRun: false,
        contextSnapshot: reviewerSnapshot({ githubHeadSha: "newerheadB" }),
        wakeCommentId: null,
      }),
    ).toBe(true);
  });

  it("does not absorb a ready_for_review toggle into a RUNNING same-PR review run", () => {
    expect(
      shouldQueueFollowupInsteadOfAbsorbingIntoRunningRun({
        hasRunningSameScopeRun: true,
        hasQueuedSameScopeRun: false,
        contextSnapshot: reviewerSnapshot({ wakeReason: "github_pr_ready_for_review" }),
        wakeCommentId: null,
      }),
    ).toBe(true);
  });

  it("still absorbs a review request when a QUEUED same-PR run exists", () => {
    // The queued run has not started and reads head when it does, so absorbing
    // is correct — this is the rapid-event coalescing we must not regress.
    expect(
      shouldQueueFollowupInsteadOfAbsorbingIntoRunningRun({
        hasRunningSameScopeRun: true,
        hasQueuedSameScopeRun: true,
        contextSnapshot: reviewerSnapshot({ githubHeadSha: "newerheadB" }),
        wakeCommentId: null,
      }),
    ).toBe(false);
  });

  it("queues push (synchronize) wakes behind a running same-PR review run", () => {
    // A running reviewer already snapshotted the old head, so the first push
    // that lands while it runs needs a queued follow-up for the new head.
    // Rapid push bursts still coalesce into that queued follow-up.
    expect(
      shouldQueueFollowupInsteadOfAbsorbingIntoRunningRun({
        hasRunningSameScopeRun: true,
        hasQueuedSameScopeRun: false,
        contextSnapshot: reviewerSnapshot({ wakeReason: "github_pr_synchronized" }),
        wakeCommentId: null,
      }),
    ).toBe(true);
  });

  it("queues an issue-derived new-head request behind a running same-PR review run", () => {
    expect(
      shouldQueueFollowupInsteadOfAbsorbingIntoRunningRun({
        hasRunningSameScopeRun: true,
        hasQueuedSameScopeRun: false,
        contextSnapshot: reviewerSnapshot({ wakeReason: "issue_pr_review_requested" }),
        wakeCommentId: null,
      }),
    ).toBe(true);
  });

  it("does not apply to the PR author's wake, only the reviewer's", () => {
    // The author wake carries the same wakeReason but prRole: "author"; it is
    // issue-scoped and must keep its existing coalescing behavior.
    expect(
      shouldQueueFollowupInsteadOfAbsorbingIntoRunningRun({
        hasRunningSameScopeRun: true,
        hasQueuedSameScopeRun: false,
        contextSnapshot: reviewerSnapshot({ prRole: "author", reviewKind: null }),
        wakeCommentId: null,
      }),
    ).toBe(false);
  });
});

describeEmbeddedPostgres("PR review request coalescing into a queued run", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-pr-review-request-coalescing-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("coalesces into a queued same-PR review run and still writes the coalesced audit row", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const existingRunId = randomUUID();
    const existingWakeupId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Reviewer Co",
      status: "active",
      issuePrefix: "REV",
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Ally",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true },
      },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Review Blockcast/pim-multicast-gateway PR #1888",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
      originKind: "pr_review",
      originFingerprint: TASK_KEY,
    });

    await db.insert(agentWakeupRequests).values({
      id: existingWakeupId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "github_pr_review_requested",
      status: "queued",
      requestedByActorType: "system",
      requestedByActorId: "github_webhook",
    });
    await db.insert(heartbeatRuns).values({
      id: existingRunId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: existingWakeupId,
      contextTaskKey: TASK_KEY,
      contextSnapshot: reviewerSnapshot({ githubHeadSha: "olderheadA" }),
    });

    const heartbeat = heartbeatService(db, {
      penstockAvailabilityGate: allowPenstockGate,
      skipQueuedRunDispatch: true,
    });

    await queueIssueAssignmentWakeup({
      heartbeat,
      issue: {
        id: issueId,
        assigneeAgentId: agentId,
        status: "todo",
        originKind: "pr_review",
        originFingerprint: TASK_KEY,
      },
      reason: "issue_assigned",
      mutation: "create",
      contextSource: "issue.create",
      requestedByActorType: "system",
      requestedByActorId: "github_webhook",
    });

    // No run fan-out: the queued run absorbs the request.
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.id).toBe(existingRunId);

    // The audit row survives, so BLO-18859's counters can report `coalesced`
    // as its own delivery state rather than as a delivered wake.
    const wakeups = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakeups.map((wakeup) => wakeup.status).sort()).toEqual(["coalesced", "queued"]);
    expect(wakeups.find((wakeup) => wakeup.status === "coalesced")?.runId).toBe(existingRunId);
  });
});

describe("Linear comment wake during an in-flight run (BLO-65785)", () => {
  it("queues a follow-up instead of merging into the running run", () => {
    expect(
      shouldQueueFollowupInsteadOfAbsorbingIntoRunningRun({
        hasRunningSameScopeRun: true,
        hasQueuedSameScopeRun: false,
        contextSnapshot: { wakeReason: "linear_comment" },
        wakeCommentId: null,
      }),
    ).toBe(true);
  });

  it("does not take over a queued human comment wake", () => {
    const merged = mergeCoalescedContextSnapshot(
      { wakeReason: "issue_commented", source: "issue.comment", wakeCommentId: "human" },
      { wakeReason: "linear_comment", source: "linear.comment", wakeCommentId: "mirror" },
    );

    expect(merged).toMatchObject({
      wakeReason: "issue_commented",
      source: "issue.comment",
      wakeCommentIds: ["human", "mirror"],
    });
  });

  it.each(["issue_assigned", "execution_review_requested"])("does not replace a queued %s wake's reason", (wakeReason) => {
    const merged = mergeCoalescedContextSnapshot(
      { wakeReason, source: "assignment" },
      { wakeReason: "linear_comment", source: "linear.comment", wakeCommentId: "mirror" },
    );

    expect(merged).toMatchObject({ wakeReason, source: "assignment", wakeCommentIds: ["mirror"] });
  });
});

describe("comment wake merged into a queued interaction-resolution run (BLO-66323)", () => {
  const resolution = (interactionKind: string, interactionStatus: string) => ({
    wakeReason: "issue_commented",
    interactionId: "interaction-1",
    interactionKind,
    interactionStatus,
    continuationPolicy: "wake_assignee",
    checkboxSelection: { selectedOptionIds: ["file-b"] },
  });
  const comments = [
    { wakeReason: "issue_commented", source: "issue.comment", wakeCommentId: "human" },
    { wakeReason: "linear_comment", source: "linear.comment", wakeCommentId: "mirror" },
  ];

  it.each([
    ["ask_user_questions", "answered"],
    ["request_checkbox_confirmation", "accepted"],
    ["request_confirmation", "rejected"],
  ])("keeps the %s %s resolution", (kind, status) => {
    for (const comment of comments) {
      expect(mergeCoalescedContextSnapshot(resolution(kind, status), comment)).toMatchObject({
        ...resolution(kind, status),
        wakeReason: "issue_commented",
        wakeCommentIds: [comment.wakeCommentId],
      });
    }
  });

  it("drops an old plan acceptance so it does not stay in force beside a newer comment", () => {
    for (const comment of comments) {
      const merged = mergeCoalescedContextSnapshot(
        { ...resolution("request_confirmation", "accepted"), workspaceRefreshReason: "accepted_plan_confirmation" },
        comment,
      );

      expect(merged.workspaceRefreshReason).toBeUndefined();
      expect(merged.interactionId).toBeUndefined();
      expect(merged.interactionKind).toBeUndefined();
      expect(merged.interactionStatus).toBeUndefined();
      expect(merged.checkboxSelection).toBeUndefined();
    }
  });

  it.each([
    ["ask_user_questions", "answered"],
    ["request_confirmation", "accepted"],
  ])("keeps the %s %s resolution for a later wake that carries no comment (BLO-66546)", (kind, status) => {
    const queued = { ...resolution(kind, status), workspaceRefreshReason: "accepted_plan_confirmation" };

    expect(mergeCoalescedContextSnapshot(queued, { wakeReason: "issue_assigned" })).toMatchObject({
      ...queued,
      wakeReason: "issue_assigned",
    });
  });

  it("does not show the first answer's selection beside a second answer (BLO-66546)", () => {
    const first = {
      ...resolution("request_checkbox_confirmation", "accepted"),
      planReviewInteraction: { id: "interaction-1" },
      toolAction: { status: "succeeded" },
    };
    const second = { interactionId: "interaction-2", interactionKind: "ask_user_questions", interactionStatus: "answered" };

    const merged = mergeCoalescedContextSnapshot(first, second);

    expect(merged).toMatchObject(second);
    expect(merged.checkboxSelection).toBeUndefined();
    expect(merged.planReviewInteraction).toBeUndefined();
    expect(merged.toolAction).toBeUndefined();
    expect(mergeCoalescedContextSnapshot(first, { interactionId: "interaction-1" })).toMatchObject(first);
  });
});
