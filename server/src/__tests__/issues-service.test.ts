import { randomUUID } from "node:crypto";
import { asc, eq, inArray } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  approvals,
  companies,
  createDb,
  documentRevisions,
  documents,
  environments,
  executionWorkspaces,
  goals,
  heartbeatRuns,
  instanceSettings,
  issueComments,
  issueRecoveryActions,
  issueThreadInteractions,
  issueInboxArchives,
  issueApprovals,
  issueDocuments,
  issuePlanDecompositions,
  issueRelations,
  issues,
  projectWorkspaces,
  projects,
  workspaceOperations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  getBlockerResolvedWakeMetric,
  resetBlockerResolvedWakeMetrics,
} from "../services/blocker-resolved-wake-metrics.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  clampIssueListLimit,
  deriveIssueCommentRunLogAttribution,
  extractExecutiveHoldMarker,
  findActiveExecutiveHold,
  ISSUE_LIST_MAX_LIMIT,
  issueSearchArmsJoinOn,
  issueSearchArmsSubquery,
  issueSearchRankExpr,
  issueService,
  parseExecutiveHoldMarkerTimestamp,
  recomputeBlockedIssuesStatusIfReady,
} from "../services/issues.ts";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import {
  releaseIssueRunOwnership,
  restoreCheckoutPromotedStatus,
} from "../services/issue-checkout-status.ts";
import {
  ISSUE_EXECUTION_LOCK_HOLDING_RUN_STATUSES,
  TERMINAL_HEARTBEAT_RUN_STATUS_VALUES,
} from "../services/issue-execution-lock.ts";
import {
  buildInitialIssueMonitorFields,
  normalizeIssueExecutionPolicy,
} from "../services/issue-execution-policy.ts";
import {
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
} from "../services/execution-workspace-policy.ts";
import { buildAgentMentionHref, buildProjectMentionHref, MAX_ISSUE_REQUEST_DEPTH, type IssueWorkMode } from "@paperclipai/shared";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

describe("issues-list search predicate shape (PEN-3596)", () => {
  // The cost-shape suite in packages/db measures Postgres' behaviour against a
  // hand-written copy of this predicate, so by construction it stays green if
  // `list()` reverts to `or(...)`. This renders the fragment `list()` actually
  // pushes, so that revert fails here instead of shipping silently.
  const COMPANY_ID = "6f1d2a3b-4c5d-6e7f-8a9b-0c1d2e3f4a5b";
  const CONTAINS_PATTERN = "%statement%";
  const STARTS_WITH_PATTERN = "statement%";

  const rendered = () => new PgDialect().sqlToQuery(
    issueSearchArmsSubquery(COMPANY_ID, STARTS_WITH_PATTERN, CONTAINS_PATTERN),
  );

  it("unions one standalone id set per search branch rather than ORing them", () => {
    const { sql: text } = rendered();
    const normalized = text.replace(/\s+/g, " ").toLowerCase();

    // Four branches => exactly three UNION ALLs. `ALL` is load-bearing: the
    // GROUP BY below does the de-duplication a plain UNION used to do, and it
    // has to see every arm a row matched to pick the right MIN(rank).
    expect(normalized.match(/\bunion all\b/g) ?? []).toHaveLength(3);
    expect(normalized).not.toContain(" or ");
  });

  it("keeps the comment branch out of a semi-join, which is what blocked the BitmapOr", () => {
    const { sql: text } = rendered();
    // An EXISTS here is the exact regression: a semi-join cannot take part in a
    // BitmapOr, so its presence forces a per-row filter over every issue in the
    // company and makes the gin_trgm indexes unreachable.
    expect(text.toLowerCase()).not.toContain("exists");
    expect(text).toContain('"issue_comments"');
  });

  it("searches all four columns, each scoped to the company", () => {
    const { sql: text, params } = rendered();
    for (const column of ['"title"', '"identifier"', '"description"', '"body"']) {
      expect(text).toContain(column);
    }
    // One company_id + one contains-pattern per branch, nothing inlined into
    // the text. The starts-with pattern appears twice: it ranks the title and
    // identifier arms, and nothing else.
    expect(params.filter((param) => param === COMPANY_ID)).toHaveLength(4);
    expect(params.filter((param) => param === CONTAINS_PATTERN)).toHaveLength(4);
    expect(params.filter((param) => param === STARTS_WITH_PATTERN)).toHaveLength(2);
    expect(text).not.toContain(COMPANY_ID);
    expect(text).not.toContain(CONTAINS_PATTERN);
    expect(text).not.toContain(STARTS_WITH_PATTERN);
  });

  it("preserves the escape clause and the soft-delete filter on the comment branch", () => {
    const { sql: text } = rendered();
    // One ESCAPE per ILIKE: four contains-branches plus the two starts-with
    // rank tests. Losing one turns a user-supplied `%` into a wildcard, since
    // `containsPattern` is built by `escapeLikePattern`.
    expect(text.split("ESCAPE '\\'").length - 1).toBe(6);
    expect(text.replace(/\s+/g, " ").toLowerCase()).toContain('"deleted_at" is null');
  });

  it("carries the relevance rank out of the arms instead of leaving it to the sort key", () => {
    const { sql: text } = rendered();
    const normalized = text.replace(/\s+/g, " ").toLowerCase();

    // MIN over the group reproduces "first matching WHEN" of the CASE this
    // replaced, because the branches are ordered by increasing rank. Without
    // the aggregate the join would fan a row out once per matching arm.
    expect(normalized).toContain("min(arm.search_rank)");
    expect(normalized).toContain("group by arm.issue_id");
    // The six original ranks, still in their original order.
    for (const rank of ["then 0 else 1", "then 2 else 3", ", 4", ", 5"]) {
      expect(normalized).toContain(rank);
    }
  });

  it("ranks from a joined column, never from a per-row re-derivation", () => {
    // ⛔ THE REGRESSION THIS GUARDS. The sort key used to be a CASE that
    // re-ran four ILIKEs per candidate row, one of them a correlated EXISTS
    // over issue_comments. Production measured that probe at 2.054ms x 1,184
    // loops -- ~61% of execution and 56.6% of all buffer traffic -- because
    // the cost was candidate-bound and LIMIT could not reach it. The sort key
    // must stay a plain column reference.
    const { sql: text, params } = new PgDialect().sqlToQuery(issueSearchRankExpr());
    expect(text.replace(/\s+/g, " ").toLowerCase()).toBe('"issue_search_arms"."search_rank"');
    expect(params).toHaveLength(0);

    const joinOn = new PgDialect().sqlToQuery(issueSearchArmsJoinOn());
    expect(joinOn.sql.replace(/\s+/g, " ").toLowerCase())
      .toBe('"issue_search_arms"."issue_id" = "issues"."id"');
    expect(joinOn.params).toHaveLength(0);
  });
});

describe("issue list limit helpers", () => {
  it("clamps untrusted issue-list limits to the server maximum", () => {
    expect(clampIssueListLimit(0)).toBe(1);
    expect(clampIssueListLimit(25.9)).toBe(25);
    expect(clampIssueListLimit(ISSUE_LIST_MAX_LIMIT + 10)).toBe(ISSUE_LIST_MAX_LIMIT);
  });
});

describe("executive hold marker parsing", () => {
  it("parses strict ISO-8601 with Z", () => {
    const date = parseExecutiveHoldMarkerTimestamp("2026-05-07T03:00:00Z");
    expect(date?.toISOString()).toBe("2026-05-07T03:00:00.000Z");
  });

  it("parses loose `YYYY-MM-DD HH:MM UTC` form", () => {
    const date = parseExecutiveHoldMarkerTimestamp("2026-05-07 03:00 UTC");
    expect(date?.toISOString()).toBe("2026-05-07T03:00:00.000Z");
  });

  it("returns null for unparseable strings", () => {
    expect(parseExecutiveHoldMarkerTimestamp("tomorrow")).toBeNull();
    expect(parseExecutiveHoldMarkerTimestamp("")).toBeNull();
  });

  it("extracts strict ISO timestamp from a comment body", () => {
    const date = extractExecutiveHoldMarker(
      "Pausing this — do not retry before 2026-05-07T03:00:00Z, see thread.",
    );
    expect(date?.toISOString()).toBe("2026-05-07T03:00:00.000Z");
  });

  it("extracts loose timestamp from a comment body", () => {
    const date = extractExecutiveHoldMarker(
      "Hold this until tomorrow. Do not retry before 2026-05-07 03:00 UTC.",
    );
    expect(date?.toISOString()).toBe("2026-05-07T03:00:00.000Z");
  });

  it("returns null when body has no marker", () => {
    expect(extractExecutiveHoldMarker("Just a regular comment.")).toBeNull();
    expect(extractExecutiveHoldMarker(null)).toBeNull();
  });

  it("treats newest matching executive comment as authoritative", () => {
    const now = new Date("2026-05-06T00:00:00Z");
    const hold = findActiveExecutiveHold(
      [
        {
          id: "old",
          body: "do not retry before 2026-05-04T00:00:00Z",
          createdAt: new Date("2026-05-03T00:00:00Z"),
          authorRole: "ceo",
        },
        {
          id: "new",
          body: "do not retry before 2026-05-07 03:00 UTC",
          createdAt: new Date("2026-05-05T23:00:00Z"),
          authorRole: "cto",
        },
      ],
      now,
    );
    expect(hold).toMatchObject({ commentId: "new" });
    expect(hold?.until.toISOString()).toBe("2026-05-07T03:00:00.000Z");
  });

  it("ignores hold markers from non-executive authors", () => {
    const now = new Date("2026-05-06T00:00:00Z");
    const hold = findActiveExecutiveHold(
      [
        {
          id: "engineer-comment",
          body: "do not retry before 2026-05-07T03:00:00Z",
          createdAt: new Date("2026-05-05T23:00:00Z"),
          authorRole: "engineer",
        },
      ],
      now,
    );
    expect(hold).toBeNull();
  });

  it("releases the hold when the newest match has an expired timestamp", () => {
    const now = new Date("2026-05-08T00:00:00Z");
    const hold = findActiveExecutiveHold(
      [
        {
          id: "expired",
          body: "do not retry before 2026-05-07T03:00:00Z",
          createdAt: new Date("2026-05-05T23:00:00Z"),
          authorRole: "ceo",
        },
      ],
      now,
    );
    expect(hold).toBeNull();
  });
});

describe("deriveIssueCommentRunLogAttribution", () => {
  it("recovers agent attribution from run logs that printed the posted comment id", () => {
    const commentId = randomUUID();
    const runId = randomUUID();
    const agentId = randomUUID();

    const derived = deriveIssueCommentRunLogAttribution(
      [
        {
          id: commentId,
          authorAgentId: null,
          authorUserId: "user-1",
          createdByRunId: null,
          createdAt: new Date("2026-05-11T18:55:40.090Z"),
        },
      ],
      [
        {
          runId,
          agentId,
          createdAt: new Date("2026-05-11T18:51:56.246Z"),
          startedAt: new Date("2026-05-11T18:51:56.257Z"),
          finishedAt: new Date("2026-05-11T18:55:45.600Z"),
          logContent: `comment id: ${commentId}\n`,
        },
      ],
    );

    expect(derived.get(commentId)).toEqual({
      derivedAuthorAgentId: agentId,
      derivedCreatedByRunId: runId,
      derivedAuthorSource: "run_log_comment_post",
    });
  });

  it("resolves directly from the comment's own run id without reading logs", () => {
    const commentId = randomUUID();
    const runId = randomUUID();
    const agentId = randomUUID();

    const derived = deriveIssueCommentRunLogAttribution(
      [
        {
          id: commentId,
          authorAgentId: null,
          authorUserId: "local-board",
          createdByRunId: runId,
          createdAt: new Date("2026-05-11T18:55:40.090Z"),
        },
      ],
      [
        {
          runId,
          agentId,
          createdAt: new Date("2026-05-11T18:51:56.246Z"),
          startedAt: new Date("2026-05-11T18:51:56.257Z"),
          finishedAt: new Date("2026-05-11T18:55:45.600Z"),
          logContent: "",
        },
      ],
    );

    expect(derived.get(commentId)).toEqual({
      derivedAuthorAgentId: agentId,
      derivedCreatedByRunId: runId,
      derivedAuthorSource: "run_id",
    });
  });

  it("does NOT attribute on run-window overlap alone — timing is not a lossless signal (option A)", () => {
    // A human board comment can land inside an agent's run window; since both are
    // stored as `local-board`, a timing-only guess would mis-attribute it. So a
    // single overlapping run with no run-id and no log marker stays unresolved.
    const commentId = randomUUID();
    const runId = randomUUID();
    const agentId = randomUUID();

    const derived = deriveIssueCommentRunLogAttribution(
      [
        {
          id: commentId,
          authorAgentId: null,
          authorUserId: "local-board",
          createdByRunId: null,
          createdAt: new Date("2026-05-11T18:55:40.090Z"),
        },
      ],
      [
        {
          runId,
          agentId,
          createdAt: new Date("2026-05-11T18:51:56.246Z"),
          startedAt: new Date("2026-05-11T18:51:56.257Z"),
          finishedAt: new Date("2026-05-11T18:55:45.600Z"),
          logContent: "posted results without echoing the comment id",
        },
      ],
    );

    expect(derived.has(commentId)).toBe(false);
  });

  it("does not guess when multiple agent runs overlap and no log proves the author", () => {
    const commentId = randomUUID();
    const derived = deriveIssueCommentRunLogAttribution(
      [
        {
          id: commentId,
          authorAgentId: null,
          authorUserId: "local-board",
          createdByRunId: null,
          createdAt: new Date("2026-05-11T18:55:40.090Z"),
        },
      ],
      [
        {
          runId: randomUUID(),
          agentId: randomUUID(),
          createdAt: new Date("2026-05-11T18:51:56.246Z"),
          startedAt: new Date("2026-05-11T18:51:56.257Z"),
          finishedAt: new Date("2026-05-11T18:55:45.600Z"),
          logContent: "no comment id here",
        },
        {
          runId: randomUUID(),
          agentId: randomUUID(),
          createdAt: new Date("2026-05-11T18:54:00.000Z"),
          startedAt: new Date("2026-05-11T18:54:00.000Z"),
          finishedAt: new Date("2026-05-11T18:56:00.000Z"),
          logContent: "also nothing",
        },
      ],
    );

    expect(derived.has(commentId)).toBe(false);
  });

  it("does NOT attribute on same-agent run-window overlap alone (option A)", () => {
    // Even when every overlapping run is the same agent, timing alone cannot
    // prove the comment was the agent's vs a human board comment during the run.
    const commentId = randomUUID();
    const agentId = randomUUID();

    const derived = deriveIssueCommentRunLogAttribution(
      [
        {
          id: commentId,
          authorAgentId: null,
          authorUserId: "local-board",
          createdByRunId: null,
          createdAt: new Date("2026-06-29T17:41:59.916Z"),
        },
      ],
      [
        {
          runId: randomUUID(),
          agentId,
          createdAt: new Date("2026-06-29T17:41:26.116Z"),
          startedAt: new Date("2026-06-29T17:41:26.116Z"),
          finishedAt: new Date("2026-06-29T17:46:33.794Z"),
          logContent: "no comment id here",
        },
        {
          runId: randomUUID(),
          agentId,
          createdAt: new Date("2026-06-29T17:40:09.531Z"),
          startedAt: new Date("2026-06-29T17:40:09.531Z"),
          finishedAt: new Date("2026-06-29T17:46:33.794Z"),
          logContent: "also nothing",
        },
      ],
    );

    expect(derived.has(commentId)).toBe(false);
  });

  it("never reattributes a comment that already has a stored agent author", () => {
    const commentId = randomUUID();
    const derived = deriveIssueCommentRunLogAttribution(
      [
        {
          id: commentId,
          authorAgentId: randomUUID(),
          authorUserId: null,
          createdByRunId: null,
          createdAt: new Date("2026-05-11T18:55:40.090Z"),
        },
      ],
      [
        {
          runId: randomUUID(),
          agentId: randomUUID(),
          createdAt: new Date("2026-05-11T18:51:56.246Z"),
          startedAt: new Date("2026-05-11T18:51:56.257Z"),
          finishedAt: new Date("2026-05-11T18:55:45.600Z"),
          logContent: "",
        },
      ],
    );

    expect(derived.has(commentId)).toBe(false);
  });
});

describeEmbeddedPostgres("issueService.addComment idempotency", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-comment-idempotency-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  }, 120_000);

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("suppresses a same-window unchanged fingerprint even when the renderer changes", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: "BLO",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Agent health and stalled-issue alerts",
      status: "done",
      priority: "medium",
    });

    const idempotencyKey = "agent-health:2026-07-30T12:00:00.000Z:7bedaee78643280797da9151a9d5a08572aaa17d7e345c884069924f040fdc0c";
    const first = await svc.addComment(issueId, "13:38 renderer payload\n", {}, { idempotencyKey });
    const second = await svc.addComment(issueId, "13:39 renderer payload in a new format", {}, { idempotencyKey });

    expect(second).toMatchObject({ id: first.id, body: first.body, deduplicated: true });
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
  });

  it("scopes comment idempotency keys to the authenticated author", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: "BLO",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Agent health and stalled-issue alerts",
      status: "done",
      priority: "medium",
    });

    const key = "agent-health:2026-07-30T12:00:00.000Z:shared-fingerprint";
    const first = await svc.addComment(issueId, "Alice alert", { userId: "alice" }, { idempotencyKey: key });
    const second = await svc.addComment(issueId, "Bob alert", { userId: "bob" }, { idempotencyKey: key });
    const replay = await svc.addComment(issueId, "Alice alert replay", { userId: "alice" }, { idempotencyKey: key });

    expect(second.id).not.toBe(first.id);
    expect(replay).toMatchObject({ id: first.id, body: first.body, deduplicated: true });
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(2);
  });

  it("keeps different fingerprints in the same window distinct", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: "BLO",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Agent health and stalled-issue alerts",
      status: "done",
      priority: "medium",
    });

    await svc.addComment(issueId, "First alert set", {}, {
      idempotencyKey: "agent-health:2026-07-30T12:00:00.000Z:fingerprint-a",
    });
    await svc.addComment(issueId, "Meaningfully changed alert set", {}, {
      idempotencyKey: "agent-health:2026-07-30T12:00:00.000Z:fingerprint-b",
    });

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(2);
  });

  it("serializes concurrent emits for the same window and fingerprint", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: "BLO",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Agent health and stalled-issue alerts",
      status: "done",
      priority: "medium",
    });

    const key = "agent-health:2026-07-30T12:00:00.000Z:7bedaee78643280797da9151a9d5a08572aaa17d7e345c884069924f040fdc0c";
    const [first, second] = await Promise.all([
      issueService(db).addComment(issueId, "13:38 payload", {}, { idempotencyKey: key }),
      issueService(db).addComment(issueId, "13:39 payload", {}, { idempotencyKey: key }),
    ]);

    expect(first.id).toBe(second.id);
    expect(["deduplicated" in first, "deduplicated" in second]).toContain(true);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
  });
});

async function ensureIssueRelationsTable(db: ReturnType<typeof createDb>) {
  await db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS "issue_relations" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "company_id" uuid NOT NULL,
      "issue_id" uuid NOT NULL,
      "related_issue_id" uuid NOT NULL,
      "type" text NOT NULL,
      "created_by_agent_id" uuid,
      "created_by_user_id" text,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    );
  `));
}

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("issueService.list participantAgentId", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issues-service-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
    await ensureIssueRelationsTable(db);
  });

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issueRecoveryActions);
    await db.delete(issueRelations);
    await db.delete(issueDocuments);
    await db.delete(issueInboxArchives);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(documents);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(goals);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedAssignableAgentCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  it("returns a typed conflict for a duplicate active alert escalation cover", async () => {
    const companyId = await seedAssignableAgentCompany();
    const originFingerprint = "cover:PodPendingCritical:123";
    await svc.create(companyId, {
      title: "First escalation cover",
      status: "todo",
      priority: "critical",
      originKind: "plugin:paperclip-plugin-alertmanager:escalation",
      originId: randomUUID(),
      originFingerprint,
    });

    await expect(svc.create(companyId, {
      title: "Duplicate escalation cover",
      status: "todo",
      priority: "critical",
      originKind: "plugin:paperclip-plugin-alertmanager:escalation",
      originId: randomUUID(),
      originFingerprint,
    })).rejects.toMatchObject({
      status: 409,
      message: "Alert escalation cover conflict",
      details: { companyId, originFingerprint },
    });
  });

  it("returns the active aggregate winner for sequential alertmanager creates", async () => {
    const companyId = await seedAssignableAgentCompany();
    const originFingerprint =
      'alert-aggregate:v1:["HindsightConsolidationStalled",null]';
    const first = await svc.create(companyId, {
      title: "First alert series",
      status: "todo",
      priority: "high",
      originKind: "plugin:paperclip-plugin-alertmanager",
      originId: "series-1",
      originFingerprint,
    });

    const second = await svc.create(companyId, {
      title: "Concurrent alert series",
      status: "todo",
      priority: "high",
      originKind: "plugin:paperclip-plugin-alertmanager",
      originId: "series-2",
      originFingerprint,
    });

    expect(second.id).toBe(first.id);
    expect(second.identifier).toBe(first.identifier);
  });

  function agentRow(companyId: string, input: {
    id: string;
    name: string;
    status?: string;
    reportsTo?: string | null;
  }) {
    return {
      id: input.id,
      companyId,
      name: input.name,
      role: "engineer",
      status: input.status ?? "active",
      reportsTo: input.reportsTo ?? null,
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    };
  }

  // BLO-20649: `checkout` promotes to `in_progress`; releasing the lock has to
  // undo that promotion, or `in_progress` becomes a high-water mark of every
  // issue any wake ever touched.
  describe("checkout status restore", () => {
    async function seedCheckoutFixture(status: "todo" | "backlog" | "blocked") {
      const companyId = await seedAssignableAgentCompany();
      const agentId = randomUUID();
      await db.insert(agents).values(agentRow(companyId, { id: agentId, name: "RestoreCoder" }));
      const issue = await svc.create(companyId, {
        title: `Restore round trip from ${status}`,
        description: null,
        status,
        priority: "medium",
        assigneeAgentId: agentId,
      });
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        status: "running",
        invocationSource: "manual",
      });
      return { companyId, agentId, issue, runId };
    }

    async function finishRun(runId: string, status = "succeeded") {
      await db.update(heartbeatRuns).set({ status }).where(eq(heartbeatRuns.id, runId));
    }

    function readIssue(id: string) {
      return db
        .select({ status: issues.status, restore: issues.checkoutRestoreStatus })
        .from(issues)
        .where(eq(issues.id, id))
        .then((rows) => rows[0]!);
    }

    // BLO-28900: `tickDueIssueMonitors` only selects `in_progress`/`in_review`,
    // agent-assigned rows. A demotion that leaves `monitor_next_check_at`
    // populated produces a monitor that reads `scheduled` forever and can never
    // fire — silent, and indistinguishable from an idle assignee.
    function readMonitor(id: string) {
      return db
        .select({
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRestoreStatus: issues.checkoutRestoreStatus,
          monitorNextCheckAt: issues.monitorNextCheckAt,
          executionPolicy: issues.executionPolicy,
          executionState: issues.executionState,
        })
        .from(issues)
        .where(eq(issues.id, id))
        .then((rows) => rows[0]!);
    }

    const MONITOR_CHECK_AT = "2026-09-01T12:00:00.000Z";

    /**
     * Arming goes through the route layer (`routes/issues.ts` computes the
     * policy transition), so a service-level test writes the armed shape
     * directly — built with the production builders rather than hand-rolled
     * JSON, so the fixture cannot drift from what a real arm persists.
     */
    async function armMonitor(issueId: string, agentId: string) {
      const policy = normalizeIssueExecutionPolicy({
        monitor: { nextCheckAt: MONITOR_CHECK_AT, notes: "watch deploy", scheduledBy: "assignee" },
      });
      const fields = buildInitialIssueMonitorFields({
        policy,
        status: "in_progress",
        assigneeAgentId: agentId,
        assigneeUserId: null,
      });
      await db
        .update(issues)
        .set({ ...fields, executionPolicy: policy as unknown as Record<string, unknown> })
        .where(eq(issues.id, issueId));

      const armed = await readMonitor(issueId);
      // Guard the guard: if the arm silently no-ops the assertions below pass
      // vacuously and the test proves nothing.
      expect(armed.monitorNextCheckAt).not.toBeNull();
      expect((armed.executionState as { monitor?: { status?: string } } | null)?.monitor?.status)
        .toBe("scheduled");
    }

    // BLO-29554: BLO-28900 cleared the monitor a restore stranded, which stopped
    // the row lying about being scheduled but still threw the scheduled work
    // away. The restore now declines instead, so the wake survives.
    it("keeps the checkout promotion while a dispatchable monitor is armed", async () => {
      const { agentId, issue, runId } = await seedCheckoutFixture("todo");

      await svc.checkout(issue.id, agentId, ["todo"], runId);
      await armMonitor(issue.id, agentId);

      await finishRun(runId);
      await svc.clearCheckoutRunIfTerminal(issue.id);

      const held = await readMonitor(issue.id);
      // `in_progress` plus an agent assignee is exactly what
      // `tickDueIssueMonitors` selects on, so this row can still be dispatched.
      expect(held.status).toBe("in_progress");
      expect(held.assigneeAgentId).toBe(agentId);
      expect(held.monitorNextCheckAt).toEqual(new Date(MONITOR_CHECK_AT));
      expect(held.executionState).toMatchObject({ monitor: { status: "scheduled" } });
      // Deferred, not cancelled: the marker is what lets the demotion still
      // happen at the end of the run this monitor wakes.
      expect(held.checkoutRestoreStatus).toBe("todo");
    });

    // BLO-29554 review follow-up: `holdsDispatchableMonitor` deliberately omits
    // the `companies.status = 'active'` condition that `tickDueIssueMonitors`
    // also joins on. Both non-active statuses are reversible, so folding it in
    // would let a pause restore the row and clear the monitor as
    // `invalid_status` — destroying an armed wake that reactivation would
    // otherwise have fired. This pins the divergence as intended, not an
    // oversight to be tidied away.
    it("holds the promotion for a paused company so reactivation can still fire", async () => {
      const { companyId, agentId, issue, runId } = await seedCheckoutFixture("todo");

      await svc.checkout(issue.id, agentId, ["todo"], runId);
      await armMonitor(issue.id, agentId);
      await db
        .update(companies)
        .set({ status: "paused" })
        .where(eq(companies.id, companyId));

      await finishRun(runId);
      expect(
        await restoreCheckoutPromotedStatus(db, { issueId: issue.id, companyId }),
      ).toBe(false);

      const held = await readMonitor(issue.id);
      expect(held.status).toBe("in_progress");
      expect(held.monitorNextCheckAt).toEqual(new Date(MONITOR_CHECK_AT));
      // The wake survives the pause intact — this is the assertion that fails if
      // company status is ever added to the guard.
      expect(held.executionState).toMatchObject({ monitor: { status: "scheduled" } });
      expect(held.checkoutRestoreStatus).toBe("todo");
    });

    it("restores the deferred demotion once the monitor is no longer armed", async () => {
      const { companyId, agentId, issue, runId } = await seedCheckoutFixture("todo");

      await svc.checkout(issue.id, agentId, ["todo"], runId);
      await armMonitor(issue.id, agentId);
      await finishRun(runId);
      await svc.clearCheckoutRunIfTerminal(issue.id);
      expect(await readMonitor(issue.id)).toMatchObject({ status: "in_progress" });

      // Stand in for the woken run finishing without re-arming. Without this the
      // test above only proves the demotion was skipped, not that it was merely
      // postponed — a skip that never resolves is the BLO-20649 high-water mark.
      await db
        .update(issues)
        .set({ monitorNextCheckAt: null })
        .where(eq(issues.id, issue.id));

      expect(
        await restoreCheckoutPromotedStatus(db, { issueId: issue.id, companyId }),
      ).toBe(true);
      expect(await readMonitor(issue.id)).toMatchObject({
        status: "todo",
        checkoutRestoreStatus: null,
      });
    });

    it("clears a monitor the restore strands when the agent assignee is gone", async () => {
      const { companyId, agentId, issue, runId } = await seedCheckoutFixture("todo");

      await svc.checkout(issue.id, agentId, ["todo"], runId);
      await armMonitor(issue.id, agentId);
      // An unassigned monitor is undeliverable at every status, so there is no
      // promotion worth holding and the reconciler still has to run here.
      await db
        .update(issues)
        .set({ assigneeAgentId: null })
        .where(eq(issues.id, issue.id));
      await finishRun(runId);

      expect(
        await restoreCheckoutPromotedStatus(db, { issueId: issue.id, companyId }),
      ).toBe(true);

      const restored = await readMonitor(issue.id);
      expect(restored.status).toBe("todo");
      expect(restored.monitorNextCheckAt).toBeNull();
      expect(restored.executionState).toMatchObject({
        monitor: { status: "cleared", clearReason: "invalid_assignee" },
      });
      expect((restored.executionPolicy as { monitor?: unknown } | null)?.monitor).toBeUndefined();
    });

    it("clears a monitor when a hand-back strips both eligibility conditions", async () => {
      const { agentId, issue, runId } = await seedCheckoutFixture("todo");

      await svc.checkout(issue.id, agentId, ["todo"], runId);
      await armMonitor(issue.id, agentId);

      await svc.release(issue.id, agentId, runId, { unassign: true });

      const released = await readMonitor(issue.id);
      expect(released.status).toBe("todo");
      expect(released.assigneeAgentId).toBeNull();
      expect(released.monitorNextCheckAt).toBeNull();
      // Release drops the agent assignee too, so the assignee condition is the
      // one reported — release is the worst instance of this class, not a
      // milder one.
      expect(released.executionState).toMatchObject({
        monitor: { status: "cleared", clearReason: "invalid_assignee" },
      });
    });

    it("leaves a monitor armed when the run advances the issue to in_review", async () => {
      const { agentId, issue, runId } = await seedCheckoutFixture("todo");

      await svc.checkout(issue.id, agentId, ["todo"], runId);
      await armMonitor(issue.id, agentId);
      await svc.update(issue.id, { status: "in_review" });

      await finishRun(runId);
      await svc.clearCheckoutRunIfTerminal(issue.id);

      // The safety property runs the other way too: reconciliation must not
      // disarm a monitor that is still deliverable, or the fix trades a silent
      // stall for a silent cancellation.
      const kept = await readMonitor(issue.id);
      expect(kept.status).toBe("in_review");
      expect(kept.monitorNextCheckAt?.toISOString()).toBe(MONITOR_CHECK_AT);
      expect(kept.executionState).toMatchObject({ monitor: { status: "scheduled" } });
    });

    it("returns a todo issue to todo when the run releases without advancing it", async () => {
      const { agentId, issue, runId } = await seedCheckoutFixture("todo");

      await svc.checkout(issue.id, agentId, ["todo"], runId);
      expect(await readIssue(issue.id)).toMatchObject({ status: "in_progress", restore: "todo" });

      await finishRun(runId);
      await svc.clearCheckoutRunIfTerminal(issue.id);

      expect(await readIssue(issue.id)).toMatchObject({ status: "todo", restore: null });
    });

    it("returns a backlog issue to backlog, not todo", async () => {
      const { agentId, issue, runId } = await seedCheckoutFixture("backlog");

      await svc.checkout(issue.id, agentId, ["backlog"], runId);
      expect(await readIssue(issue.id)).toMatchObject({ status: "in_progress", restore: "backlog" });

      await finishRun(runId);
      await svc.clearCheckoutRunIfTerminal(issue.id);

      expect(await readIssue(issue.id)).toMatchObject({ status: "backlog", restore: null });
    });

    // BLO-29597: a checkout off `blocked` used to be a ratchet-preserving round
    // trip. The stranded-blocked reconciler selects `status = 'blocked'`,
    // checkout promotes the row straight out of that predicate, and a verbatim
    // restore put it back in the exact shape it was found in — activity-shaped,
    // and repairing nothing.
    //
    // Two halves are pinned here, because each is useless without the other.
    // The claim guard refuses a row with a live blocker edge, so every `blocked`
    // row checkout can take is by construction a stranded one; and the restore
    // recomputes readiness from the live edges rather than replaying the marker,
    // so a no-progress round trip cannot hand the row back stranded while an
    // edge filed mid-run is still honoured.
    async function seedBlockerEdge(
      companyId: string,
      blockedIssueId: string,
      blockerStatus: string,
    ) {
      const blockerId = randomUUID();
      await db.insert(issues).values({
        id: blockerId,
        companyId,
        title: "Blocker",
        status: blockerStatus,
        priority: "medium",
      });
      await db.insert(issueRelations).values({
        companyId,
        issueId: blockerId,
        relatedIssueId: blockedIssueId,
        type: "blocks",
      });
      return blockerId;
    }

    it("lands a stranded blocked issue in todo when the run releases without advancing it", async () => {
      const { agentId, issue, runId } = await seedCheckoutFixture("blocked");

      await svc.checkout(issue.id, agentId, ["blocked"], runId);
      // The promotion is what hides the row from the reconciler's predicate.
      expect(await readIssue(issue.id)).toMatchObject({ status: "in_progress", restore: "blocked" });

      await finishRun(runId);
      await svc.clearCheckoutRunIfTerminal(issue.id);

      // No blocker edge, so `blocked` here has no wake path of any kind: the
      // heartbeat skips it and there is nothing for the resolved sweep to fire
      // on. `todo` keeps it in inbox-lite and re-dispatchable.
      expect(await readIssue(issue.id)).toMatchObject({ status: "todo", restore: null });
    });

    it("refuses to claim a genuinely blocked issue even when expectedStatuses allows blocked", async () => {
      const { companyId, agentId, issue, runId } = await seedCheckoutFixture("blocked");
      await seedBlockerEdge(companyId, issue.id, "todo");

      // BLO-29597 AC2, pinned: `blocked` in `expectedStatuses` is NOT a licence
      // to claim a blocked row. The blocker guard runs under the relation lock,
      // status-independently, and refuses before any promotion — so the two
      // populations are separated at claim time rather than being, as
      // BLO-29597 assumed, indistinguishable. Work that cannot proceed never
      // starts, and the row keeps the blockers_resolved wake that will move it.
      await expect(svc.checkout(issue.id, agentId, ["blocked"], runId)).rejects.toThrow(
        "Issue is blocked by unresolved blockers",
      );
      expect(await readIssue(issue.id)).toMatchObject({ status: "blocked", restore: null });
    });

    it("returns to blocked when a blocker edge is filed during the run", async () => {
      const { companyId, agentId, issue, runId } = await seedCheckoutFixture("blocked");

      await svc.checkout(issue.id, agentId, ["blocked"], runId);
      // The negative control for the test above, and the only way a claimed row
      // becomes genuinely blocked: the agent discovers a real dependency and
      // records it mid-run. Without this, a restore that simply always wrote
      // `todo` would pass and silently launder that edge.
      await seedBlockerEdge(companyId, issue.id, "todo");

      await finishRun(runId);
      await svc.clearCheckoutRunIfTerminal(issue.id);

      // Readiness is recomputed from the live edges at restore time rather than
      // replayed from the marker, so the new edge is honoured.
      expect(await readIssue(issue.id)).toMatchObject({ status: "blocked", restore: null });
    });

    it("lands a stranded blocked issue in todo when the agent releases it explicitly", async () => {
      const { agentId, issue, runId } = await seedCheckoutFixture("blocked");

      await svc.checkout(issue.id, agentId, ["blocked"], runId);
      await svc.release(issue.id, agentId, runId);

      // Release writes the terminal status itself, so the marker it recorded at
      // checkout describes a promotion that is already undone. Leaving it set
      // would strand `checkout_restore_status = 'blocked'` on a `todo` row and
      // break any census keyed on that column.
      expect(await readIssue(issue.id)).toMatchObject({ status: "todo", restore: null });
    });

    it("keeps a status the run actually wrote", async () => {
      const { agentId, issue, runId } = await seedCheckoutFixture("todo");

      await svc.checkout(issue.id, agentId, ["todo"], runId);
      await svc.update(issue.id, { status: "in_review" });
      expect(await readIssue(issue.id)).toMatchObject({ status: "in_review", restore: null });

      await finishRun(runId);
      await svc.clearCheckoutRunIfTerminal(issue.id);

      expect(await readIssue(issue.id)).toMatchObject({ status: "in_review", restore: null });
    });

    it("keeps an explicit in_progress write instead of resetting it", async () => {
      const { agentId, issue, runId } = await seedCheckoutFixture("todo");

      await svc.checkout(issue.id, agentId, ["todo"], runId);
      // Re-asserting in_progress is a deliberate claim by the run, so it clears
      // the marker and must survive the release.
      await svc.update(issue.id, { status: "in_progress" });
      expect(await readIssue(issue.id)).toMatchObject({ restore: null });

      await finishRun(runId);
      await svc.clearCheckoutRunIfTerminal(issue.id);

      expect(await readIssue(issue.id)).toMatchObject({ status: "in_progress", restore: null });
    });

    it("does not reset while the checkout run is still live", async () => {
      const { agentId, issue, runId } = await seedCheckoutFixture("todo");

      await svc.checkout(issue.id, agentId, ["todo"], runId);
      // Run is still `running`; both clear paths must decline.
      await svc.clearExecutionRunIfTerminal(issue.id);
      await svc.clearCheckoutRunIfTerminal(issue.id);

      expect(await readIssue(issue.id)).toMatchObject({ status: "in_progress", restore: "todo" });
    });

    it("does not reset on execution-lock release while a live checkout still holds the row", async () => {
      const { companyId, agentId, issue, runId } = await seedCheckoutFixture("todo");
      await svc.checkout(issue.id, agentId, ["todo"], runId);

      // Execution lock moves to a second, terminal run while the original
      // checkout run keeps executing — a retry hand-off, not a release.
      const retryRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: retryRunId,
        companyId,
        agentId,
        status: "failed",
        invocationSource: "manual",
      });
      await db
        .update(issues)
        .set({ executionRunId: retryRunId })
        .where(eq(issues.id, issue.id));

      await svc.clearExecutionRunIfTerminal(issue.id);

      expect(await readIssue(issue.id)).toMatchObject({ status: "in_progress", restore: "todo" });
    });

    it("releases an old checkout without erasing a newer execution owner", async () => {
      const { companyId, agentId, issue, runId } = await seedCheckoutFixture("todo");
      await svc.checkout(issue.id, agentId, ["todo"], runId);

      const retryRunId = randomUUID();
      const retryLockedAt = new Date("2026-08-11T12:00:00.000Z");
      await db.insert(heartbeatRuns).values({
        id: retryRunId,
        companyId,
        agentId,
        status: "running",
        invocationSource: "manual",
      });
      await db
        .update(issues)
        .set({
          executionRunId: retryRunId,
          executionAgentNameKey: "restorecoder",
          executionLockedAt: retryLockedAt,
        })
        .where(eq(issues.id, issue.id));
      await finishRun(runId);

      expect(
        await releaseIssueRunOwnership(db, {
          issueId: issue.id,
          companyId,
          runId,
        }),
      ).toBe(true);

      const released = await db
        .select({
          status: issues.status,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
          executionAgentNameKey: issues.executionAgentNameKey,
          executionLockedAt: issues.executionLockedAt,
          checkoutRestoreStatus: issues.checkoutRestoreStatus,
        })
        .from(issues)
        .where(eq(issues.id, issue.id))
        .then((rows) => rows[0] ?? null);
      expect(released).toMatchObject({
        status: "in_progress",
        checkoutRunId: null,
        executionRunId: retryRunId,
        executionAgentNameKey: "restorecoder",
        executionLockedAt: retryLockedAt,
        checkoutRestoreStatus: "todo",
      });
      await expect(
        restoreCheckoutPromotedStatus(db, { issueId: issue.id, companyId }),
      ).resolves.toBe(false);
    });

    it("restores a pre-existing strand to todo when dispatch re-adopts and releases it", async () => {
      // Rows stranded before this fix carry no marker. The normal dispatcher
      // does not include `in_progress` in its expected status list, so this
      // must take checkout's markerless in-progress adoption fallback rather
      // than the primary update. Re-adoption records `todo` and lets the
      // historical backlog drain without hand-demotion.
      const { agentId, issue, runId } = await seedCheckoutFixture("todo");
      await db
        .update(issues)
        .set({ status: "in_progress", assigneeAgentId: agentId, checkoutRestoreStatus: null })
        .where(eq(issues.id, issue.id));

      await svc.checkout(issue.id, agentId, ["todo", "backlog", "blocked"], runId);
      expect(await readIssue(issue.id)).toMatchObject({ status: "in_progress", restore: "todo" });

      await finishRun(runId);
      await svc.clearCheckoutRunIfTerminal(issue.id);

      expect(await readIssue(issue.id)).toMatchObject({ status: "todo", restore: null });
    });

    // The fallback checkout paths (stale-execution-lock adoption, and the
    // clear-then-retry below it) also promote to `in_progress`. A promotion that
    // does not record what it displaced is unrestorable, so these paths used to
    // strand a row permanently even with the release side wired up.
    for (const startStatus of ["todo", "backlog"] as const) {
      it(`records a restore marker when adopting a stale execution lock from ${startStatus}`, async () => {
        const { companyId, agentId, issue, runId } = await seedCheckoutFixture(startStatus);

        // A previous run holds the execution lock and is already terminal, so
        // checkout adopts the row rather than taking the primary path.
        const deadRunId = randomUUID();
        await db.insert(heartbeatRuns).values({
          id: deadRunId,
          companyId,
          agentId,
          status: "failed",
          invocationSource: "manual",
        });
        await db
          .update(issues)
          .set({ executionRunId: deadRunId, executionLockedAt: new Date() })
          .where(eq(issues.id, issue.id));

        await svc.checkout(issue.id, agentId, [startStatus], runId);
        expect(await readIssue(issue.id)).toMatchObject({
          status: "in_progress",
          restore: startStatus,
        });

        await finishRun(runId);
        await svc.clearCheckoutRunIfTerminal(issue.id);

        expect(await readIssue(issue.id)).toMatchObject({ status: startStatus, restore: null });
      });
    }

    it("does not restore an issue belonging to another company", async () => {
      // `restoreCheckoutPromotedStatus` takes issue ids from run context, which
      // is not guaranteed to name an issue in the caller's company. The company
      // predicate makes a cross-company reset structurally impossible.
      const { agentId, issue, runId } = await seedCheckoutFixture("todo");
      await svc.checkout(issue.id, agentId, ["todo"], runId);
      await finishRun(runId);

      const foreignCompanyId = await seedAssignableAgentCompany();
      expect(
        await restoreCheckoutPromotedStatus(db, {
          issueId: issue.id,
          companyId: foreignCompanyId,
        }),
      ).toBe(false);
      expect(await readIssue(issue.id)).toMatchObject({ status: "in_progress", restore: "todo" });

      // Same call, correct company: the row is otherwise fully qualified, so
      // this proves the company predicate is what declined above.
      expect(
        await restoreCheckoutPromotedStatus(db, {
          issueId: issue.id,
          companyId: issue.companyId,
        }),
      ).toBe(true);
      expect(await readIssue(issue.id)).toMatchObject({ status: "todo", restore: null });
    });
  });

  it("rejects direct terminated assignees with structured conflict details", async () => {
    const companyId = await seedAssignableAgentCompany();
    const terminatedAgentId = randomUUID();
    await db.insert(agents).values(agentRow(companyId, {
      id: terminatedAgentId,
      name: "TerminatedCoder",
      status: "terminated",
    }));

    await expect(svc.create(companyId, {
      title: "Do not assign this",
      description: null,
      status: "todo",
      priority: "medium",
      assigneeAgentId: terminatedAgentId,
    })).rejects.toMatchObject({
      status: 409,
      details: {
        code: "agent_not_assignable",
        reason: "assignee_terminated",
        assigneeAgentId: terminatedAgentId,
      },
    });
  });

  it("rejects invalid ancestor-chain assignees and preserves the existing assignment", async () => {
    const companyId = await seedAssignableAgentCompany();
    const activeAgentId = randomUUID();
    const terminatedManagerId = randomUUID();
    const blockedAgentId = randomUUID();
    await db.insert(agents).values([
      agentRow(companyId, { id: activeAgentId, name: "ActiveCoder" }),
      agentRow(companyId, {
        id: terminatedManagerId,
        name: "TerminatedManager",
        status: "terminated",
      }),
      agentRow(companyId, {
        id: blockedAgentId,
        name: "BlockedCoder",
        reportsTo: terminatedManagerId,
      }),
    ]);
    const issue = await svc.create(companyId, {
      title: "Keep current assignment",
      description: null,
      status: "todo",
      priority: "medium",
      assigneeAgentId: activeAgentId,
    });

    await expect(svc.update(issue.id, {
      assigneeAgentId: blockedAgentId,
    })).rejects.toMatchObject({
      status: 409,
      details: {
        code: "agent_not_assignable",
        reason: "ancestor_terminated",
        assigneeAgentId: blockedAgentId,
        invalidAncestorAgentId: terminatedManagerId,
      },
    });

    const persisted = await db
      .select({ assigneeAgentId: issues.assigneeAgentId })
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0] ?? null);
    expect(persisted?.assigneeAgentId).toBe(activeAgentId);
  });

  it("rejects checkout by a terminated agent before assigning the issue", async () => {
    const companyId = await seedAssignableAgentCompany();
    const terminatedAgentId = randomUUID();
    await db.insert(agents).values(agentRow(companyId, {
      id: terminatedAgentId,
      name: "TerminatedCheckoutCoder",
      status: "terminated",
    }));
    const issue = await svc.create(companyId, {
      title: "Checkout must stay unassigned",
      description: null,
      status: "todo",
      priority: "medium",
      assigneeAgentId: null,
    });

    await expect(svc.checkout(issue.id, terminatedAgentId, ["todo"], randomUUID()))
      .rejects.toMatchObject({
        status: 409,
        details: {
          code: "agent_not_assignable",
          reason: "assignee_terminated",
          assigneeAgentId: terminatedAgentId,
        },
      });

    const persisted = await db
      .select({ assigneeAgentId: issues.assigneeAgentId, status: issues.status })
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0] ?? null);
    expect(persisted).toMatchObject({
      assigneeAgentId: null,
      status: "todo",
    });
  });

  it("checks out a todo issue and stamps startedAt through the checkout CASE expression", async () => {
    const companyId = await seedAssignableAgentCompany();
    const agentId = randomUUID();
    const checkoutRunId = randomUUID();
    await db.insert(agents).values(agentRow(companyId, {
      id: agentId,
      name: "CheckoutCaseCoder",
    }));
    await db.insert(heartbeatRuns).values({
      id: checkoutRunId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "manual",
    });
    const issue = await svc.create(companyId, {
      title: "Checkout raw SQL startedAt regression",
      description: null,
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
    });

    const checkedOut = await svc.checkout(issue.id, agentId, ["todo"], checkoutRunId);

    expect(checkedOut).toMatchObject({
      status: "in_progress",
      assigneeAgentId: agentId,
      checkoutRunId,
      executionRunId: checkoutRunId,
    });
    expect(checkedOut.startedAt).toBeInstanceOf(Date);
  });

  it("lets an active source-scoped recovery owner checkout the source issue", async () => {
    const companyId = await seedAssignableAgentCompany();
    const assigneeAgentId = randomUUID();
    const recoveryOwnerAgentId = randomUUID();
    await db.insert(agents).values([
      agentRow(companyId, { id: assigneeAgentId, name: "BlockedCoder" }),
      agentRow(companyId, { id: recoveryOwnerAgentId, name: "RecoveryOwner" }),
    ]);
    const issue = await svc.create(companyId, {
      title: "Recover source issue",
      description: null,
      status: "blocked",
      priority: "high",
      assigneeAgentId,
    });
    await issueRecoveryActionService(db).upsertSourceScoped({
      companyId,
      sourceIssueId: issue.id,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: recoveryOwnerAgentId,
      cause: "stranded_assigned_issue",
      fingerprint: `recovery:${issue.id}`,
      evidence: { latestRunId: "run-1" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" },
    });

    const checkoutRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: checkoutRunId,
      companyId,
      agentId: recoveryOwnerAgentId,
      status: "running",
      invocationSource: "manual",
    });
    const checkedOut = await svc.checkout(
      issue.id,
      recoveryOwnerAgentId,
      ["blocked"],
      checkoutRunId,
      { allowSourceScopedRecoveryOwner: true },
    );

    expect(checkedOut).toMatchObject({
      id: issue.id,
      assigneeAgentId: recoveryOwnerAgentId,
      checkoutRunId,
      executionRunId: checkoutRunId,
      status: "in_progress",
    });
  });

  it("lets an escalated source-scoped recovery owner checkout the source issue", async () => {
    const companyId = await seedAssignableAgentCompany();
    const assigneeAgentId = randomUUID();
    const recoveryOwnerAgentId = randomUUID();
    await db.insert(agents).values([
      agentRow(companyId, { id: assigneeAgentId, name: "EscalatedBlockedCoder" }),
      agentRow(companyId, { id: recoveryOwnerAgentId, name: "EscalatedRecoveryOwner" }),
    ]);
    const issue = await svc.create(companyId, {
      title: "Recover escalated source issue",
      description: null,
      status: "blocked",
      priority: "high",
      assigneeAgentId,
    });
    const recoveryAction = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId,
      sourceIssueId: issue.id,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: recoveryOwnerAgentId,
      cause: "stranded_assigned_issue",
      fingerprint: `recovery:${issue.id}`,
      evidence: { latestRunId: "run-1" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" },
    });
    await db
      .update(issueRecoveryActions)
      .set({ status: "escalated" })
      .where(eq(issueRecoveryActions.id, recoveryAction.id));

    const checkoutRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: checkoutRunId,
      companyId,
      agentId: recoveryOwnerAgentId,
      status: "running",
      invocationSource: "manual",
    });
    const checkedOut = await svc.checkout(
      issue.id,
      recoveryOwnerAgentId,
      ["blocked"],
      checkoutRunId,
      { allowSourceScopedRecoveryOwner: true },
    );

    expect(checkedOut).toMatchObject({
      id: issue.id,
      assigneeAgentId: recoveryOwnerAgentId,
      checkoutRunId,
      executionRunId: checkoutRunId,
      status: "in_progress",
    });
  });

  it("rejects source-scoped recovery checkout when the recovery action is no longer active", async () => {
    const companyId = await seedAssignableAgentCompany();
    const assigneeAgentId = randomUUID();
    const recoveryOwnerAgentId = randomUUID();
    await db.insert(agents).values([
      agentRow(companyId, { id: assigneeAgentId, name: "ResolvedBlockedCoder" }),
      agentRow(companyId, { id: recoveryOwnerAgentId, name: "ResolvedRecoveryOwner" }),
    ]);
    const issue = await svc.create(companyId, {
      title: "Reject resolved recovery action",
      description: null,
      status: "blocked",
      priority: "high",
      assigneeAgentId,
    });
    const recoveryAction = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId,
      sourceIssueId: issue.id,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: recoveryOwnerAgentId,
      cause: "stranded_assigned_issue",
      fingerprint: `recovery:${issue.id}`,
      evidence: { latestRunId: "run-1" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" },
    });
    await db
      .update(issueRecoveryActions)
      .set({ status: "resolved" })
      .where(eq(issueRecoveryActions.id, recoveryAction.id));

    const checkoutRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: checkoutRunId,
      companyId,
      agentId: recoveryOwnerAgentId,
      status: "running",
      invocationSource: "manual",
    });

    await expect(
      svc.checkout(issue.id, recoveryOwnerAgentId, ["blocked"], checkoutRunId, {
        allowSourceScopedRecoveryOwner: true,
      }),
    ).rejects.toMatchObject({
      status: 409,
      message: "Issue checkout failed — authorization or status mismatch",
    });
  });

  it("does not let unrelated non-assignees use the recovery-owner checkout path", async () => {
    const companyId = await seedAssignableAgentCompany();
    const assigneeAgentId = randomUUID();
    const otherAgentId = randomUUID();
    await db.insert(agents).values([
      agentRow(companyId, { id: assigneeAgentId, name: "BlockedCoder" }),
      agentRow(companyId, { id: otherAgentId, name: "OtherCoder" }),
    ]);
    const issue = await svc.create(companyId, {
      title: "Keep ownership scoped",
      description: null,
      status: "blocked",
      priority: "high",
      assigneeAgentId,
    });

    const checkoutRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: checkoutRunId,
      companyId,
      agentId: otherAgentId,
      status: "running",
      invocationSource: "manual",
    });

    await expect(
      svc.checkout(issue.id, otherAgentId, ["blocked"], checkoutRunId, { allowSourceScopedRecoveryOwner: true }),
    ).rejects.toMatchObject({
      status: 409,
      message: "Issue checkout failed — authorization or status mismatch",
    });
  });

  it("rejects non-assignee checkout by default without source-scoped recovery authority", async () => {
    const companyId = await seedAssignableAgentCompany();
    const assigneeAgentId = randomUUID();
    const otherAgentId = randomUUID();
    await db.insert(agents).values([
      agentRow(companyId, { id: assigneeAgentId, name: "DefaultBlockedCoder" }),
      agentRow(companyId, { id: otherAgentId, name: "DefaultOtherCoder" }),
    ]);
    const issue = await svc.create(companyId, {
      title: "Keep default checkout ownership strict",
      description: null,
      status: "blocked",
      priority: "high",
      assigneeAgentId,
    });

    const checkoutRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: checkoutRunId,
      companyId,
      agentId: otherAgentId,
      status: "running",
      invocationSource: "manual",
    });

    await expect(svc.checkout(issue.id, otherAgentId, ["blocked"], checkoutRunId)).rejects.toMatchObject({
      status: 409,
      message: "Issue checkout conflict",
    });
  });

  it("rejects moving an existing terminated assignment into progress without clearing it", async () => {
    const companyId = await seedAssignableAgentCompany();
    const assigneeAgentId = randomUUID();
    await db.insert(agents).values(agentRow(companyId, {
      id: assigneeAgentId,
      name: "SoonTerminatedCoder",
    }));
    const issue = await svc.create(companyId, {
      title: "Do not restart after termination",
      description: null,
      status: "todo",
      priority: "medium",
      assigneeAgentId,
    });
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, assigneeAgentId));

    await expect(svc.update(issue.id, {
      status: "in_progress",
    })).rejects.toMatchObject({
      status: 409,
      details: {
        code: "agent_not_assignable",
        reason: "assignee_terminated",
        assigneeAgentId,
      },
    });

    const persisted = await db
      .select({ assigneeAgentId: issues.assigneeAgentId, status: issues.status })
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0] ?? null);
    expect(persisted).toMatchObject({
      assigneeAgentId,
      status: "todo",
    });
  });

  it("resolves only structured same-company agent mentions", async () => {
    const companyId = await seedAssignableAgentCompany();
    const otherCompanyId = await seedAssignableAgentCompany();
    const localAgentId = randomUUID();
    const foreignAgentId = randomUUID();

    await db.insert(agents).values([
      agentRow(companyId, { id: localAgentId, name: "LocalAgent" }),
      agentRow(otherCompanyId, { id: foreignAgentId, name: "ForeignAgent" }),
    ]);

    const mentions = await svc.findMentionedAgents(
      companyId,
      [
        `hello [@LocalAgent](${buildAgentMentionHref(localAgentId)})`,
        `and [@ForeignAgent](${buildAgentMentionHref(foreignAgentId)})`,
      ].join(" "),
    );

    expect(mentions).toEqual([localAgentId]);
  });

  it("does not wake agents from raw @name text without a structured mention", async () => {
    const companyId = await seedAssignableAgentCompany();
    const localAgentId = randomUUID();

    await db.insert(agents).values([
      agentRow(companyId, { id: localAgentId, name: "LocalAgent" }),
    ]);

    await expect(svc.findMentionedAgents(companyId, "@LocalAgent please inspect this"))
      .resolves.toEqual([]);
  });

  it("returns issues an agent participated in across the supported signals", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "CodexCoder",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId,
        name: "OtherAgent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);

    const assignedIssueId = randomUUID();
    const createdIssueId = randomUUID();
    const commentedIssueId = randomUUID();
    const activityIssueId = randomUUID();
    const excludedIssueId = randomUUID();

    await db.insert(issues).values([
      {
        id: assignedIssueId,
        companyId,
        title: "Assigned issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        createdByAgentId: otherAgentId,
      },
      {
        id: createdIssueId,
        companyId,
        title: "Created issue",
        status: "todo",
        priority: "medium",
        createdByAgentId: agentId,
      },
      {
        id: commentedIssueId,
        companyId,
        title: "Commented issue",
        status: "todo",
        priority: "medium",
        createdByAgentId: otherAgentId,
      },
      {
        id: activityIssueId,
        companyId,
        title: "Activity issue",
        status: "todo",
        priority: "medium",
        createdByAgentId: otherAgentId,
      },
      {
        id: excludedIssueId,
        companyId,
        title: "Excluded issue",
        status: "todo",
        priority: "medium",
        createdByAgentId: otherAgentId,
        assigneeAgentId: otherAgentId,
      },
    ]);

    await db.insert(issueComments).values({
      companyId,
      issueId: commentedIssueId,
      authorAgentId: agentId,
      body: "Investigating this issue.",
    });

    await db.insert(activityLog).values({
      companyId,
      actorType: "agent",
      actorId: agentId,
      action: "issue.updated",
      entityType: "issue",
      entityId: activityIssueId,
      agentId,
      details: { changed: true },
    });

    const result = await svc.list(companyId, { participantAgentId: agentId });
    const resultIds = new Set(result.map((issue) => issue.id));

    expect(resultIds).toEqual(new Set([
      assignedIssueId,
      createdIssueId,
      commentedIssueId,
      activityIssueId,
    ]));
    expect(resultIds.has(excludedIssueId)).toBe(false);
  });

  it("combines participation filtering with search", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const matchedIssueId = randomUUID();
    const otherIssueId = randomUUID();

    await db.insert(issues).values([
      {
        id: matchedIssueId,
        companyId,
        title: "Invoice reconciliation",
        status: "todo",
        priority: "medium",
        createdByAgentId: agentId,
      },
      {
        id: otherIssueId,
        companyId,
        title: "Weekly planning",
        status: "todo",
        priority: "medium",
        createdByAgentId: agentId,
      },
    ]);

    const result = await svc.list(companyId, {
      participantAgentId: agentId,
      q: "invoice",
    });

    expect(result.map((issue) => issue.id)).toEqual([matchedIssueId]);
  });

  it("treats assigneeAgentId='null' as an explicit unassigned filter", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const assignedIssueId = randomUUID();
    const unassignedIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "Assignee",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(issues).values([
      {
        id: assignedIssueId,
        companyId,
        title: "Assigned issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId,
      },
      {
        id: unassignedIssueId,
        companyId,
        title: "Unassigned issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId: null,
      },
    ]);

    const result = await svc.list(companyId, { assigneeAgentId: "null" });
    expect(result.map((issue) => issue.id)).toEqual([unassignedIssueId]);
  });

  it("keeps UUID assignee filtering behavior unchanged", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const otherAgentId = randomUUID();
    const assignedIssueId = randomUUID();
    const otherIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values([
      {
        id: assigneeAgentId,
        companyId,
        name: "Assignee",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId,
        name: "Other",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);

    await db.insert(issues).values([
      {
        id: assignedIssueId,
        companyId,
        title: "Assigned issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId,
      },
      {
        id: otherIssueId,
        companyId,
        title: "Other issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId: otherAgentId,
      },
    ]);

    const result = await svc.list(companyId, { assigneeAgentId });
    expect(result.map((issue) => issue.id)).toEqual([assignedIssueId]);
  });

  it("rejects malformed assigneeAgentId filter values", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values({
      id: randomUUID(),
      companyId,
      title: "Any issue",
      status: "todo",
      priority: "medium",
    });

    await expect(
      svc.list(companyId, { assigneeAgentId: "not-a-uuid" }),
    ).rejects.toThrow(/assigneeAgentId/i);
  });

  it("counts only unassigned issues for assigneeAgentId='null'", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const assignedIssueId = randomUUID();
    const unassignedIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "Assignee",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(issues).values([
      {
        id: assignedIssueId,
        companyId,
        title: "Assigned issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId,
      },
      {
        id: unassignedIssueId,
        companyId,
        title: "Unassigned issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId: null,
      },
    ]);

    await expect(svc.count(companyId, { assigneeAgentId: "null" })).resolves.toBe(1);
  });

  it("counts UUID-assigned issues with assigneeAgentId", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const assignedIssueId = randomUUID();
    const otherIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "Assignee",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(issues).values([
      {
        id: assignedIssueId,
        companyId,
        title: "Assigned issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId,
      },
      {
        id: otherIssueId,
        companyId,
        title: "Other issue",
        status: "todo",
        priority: "medium",
      },
    ]);

    await expect(svc.count(companyId, { assigneeAgentId })).resolves.toBe(1);
  });

  it("rejects malformed assigneeAgentId filter values in count", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await expect(
      svc.count(companyId, { assigneeAgentId: "not-a-uuid" }),
    ).rejects.toThrow(/assigneeAgentId/i);
  });

  it("applies result limits to issue search", async () => {
    const companyId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const exactIdentifierId = randomUUID();
    const titleMatchId = randomUUID();
    const descriptionMatchId = randomUUID();

    await db.insert(issues).values([
      {
        id: exactIdentifierId,
        companyId,
        issueNumber: 42,
        identifier: "PAP-42",
        title: "Completely unrelated",
        status: "todo",
        priority: "medium",
      },
      {
        id: titleMatchId,
        companyId,
        title: "Search ranking issue",
        status: "todo",
        priority: "medium",
      },
      {
        id: descriptionMatchId,
        companyId,
        title: "Another item",
        description: "Contains the search keyword",
        status: "todo",
        priority: "medium",
      },
    ]);

    const result = await svc.list(companyId, {
      q: "search",
      limit: 2,
    });

    expect(result.map((issue) => issue.id)).toEqual([titleMatchId, descriptionMatchId]);
  });

  it("filters issues by whether they have a plan document", async () => {
    const companyId = randomUUID();
    const withPlanId = randomUUID();
    const withoutPlanId = randomUUID();
    const otherDocumentId = randomUUID();
    const planDocumentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values([
      {
        id: withPlanId,
        companyId,
        title: "Issue with plan",
        status: "todo",
        priority: "medium",
      },
      {
        id: withoutPlanId,
        companyId,
        title: "Issue without plan",
        status: "todo",
        priority: "medium",
      },
    ]);

    await db.insert(documents).values([
      {
        id: planDocumentId,
        companyId,
        title: null,
        format: "markdown",
        latestBody: "# Plan",
      },
      {
        id: otherDocumentId,
        companyId,
        title: "Notes",
        format: "markdown",
        latestBody: "# Notes",
      },
    ]);

    await db.insert(issueDocuments).values([
      {
        companyId,
        issueId: withPlanId,
        documentId: planDocumentId,
        key: "plan",
      },
      {
        companyId,
        issueId: withoutPlanId,
        documentId: otherDocumentId,
        key: "notes",
      },
    ]);

    const withPlan = await svc.list(companyId, { hasPlanDocument: true });
    const withoutPlan = await svc.list(companyId, { hasPlanDocument: false });

    expect(withPlan.map((issue) => issue.id)).toEqual([withPlanId]);
    expect(withoutPlan.map((issue) => issue.id)).toEqual([withoutPlanId]);
  });

  it("can page issues by most recently updated before priority", async () => {
    const companyId = randomUUID();
    const oldCriticalIssueId = randomUUID();
    const recentMediumIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values([
      {
        id: oldCriticalIssueId,
        companyId,
        title: "Old critical issue",
        status: "todo",
        priority: "critical",
        updatedAt: new Date("2026-05-01T10:00:00.000Z"),
      },
      {
        id: recentMediumIssueId,
        companyId,
        title: "Recent medium issue",
        status: "todo",
        priority: "medium",
        updatedAt: new Date("2026-05-17T21:12:29.993Z"),
      },
    ]);

    const result = await svc.list(companyId, {
      limit: 1,
      sortField: "updated",
      sortDir: "desc",
    });

    expect(result.map((issue) => issue.id)).toEqual([recentMediumIssueId]);
  });

  it("ranks comment matches ahead of description-only matches", async () => {
    const companyId = randomUUID();
    const commentMatchId = randomUUID();
    const descriptionMatchId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values([
      {
        id: commentMatchId,
        companyId,
        title: "Comment match",
        status: "todo",
        priority: "medium",
      },
      {
        id: descriptionMatchId,
        companyId,
        title: "Description match",
        description: "Contains pull/3303 in the description",
        status: "todo",
        priority: "medium",
      },
    ]);

    await db.insert(issueComments).values({
      companyId,
      issueId: commentMatchId,
      body: "Reference: https://github.com/paperclipai/paperclip/pull/3303",
    });

    const result = await svc.list(companyId, {
      q: "pull/3303",
      limit: 2,
      includeRoutineExecutions: true,
    });

    expect(result.map((issue) => issue.id)).toEqual([commentMatchId, descriptionMatchId]);
  });

  it("filters issue lists to the full descendant tree for a root issue", async () => {
    const companyId = randomUUID();
    const rootId = randomUUID();
    const childId = randomUUID();
    const grandchildId = randomUUID();
    const siblingId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values([
      {
        id: rootId,
        companyId,
        title: "Root",
        status: "todo",
        priority: "medium",
      },
      {
        id: childId,
        companyId,
        parentId: rootId,
        title: "Child",
        status: "todo",
        priority: "medium",
      },
      {
        id: grandchildId,
        companyId,
        parentId: childId,
        title: "Grandchild",
        status: "todo",
        priority: "medium",
      },
      {
        id: siblingId,
        companyId,
        title: "Sibling",
        status: "todo",
        priority: "medium",
      },
    ]);

    const result = await svc.list(companyId, { descendantOf: rootId });

    expect(new Set(result.map((issue) => issue.id))).toEqual(new Set([childId, grandchildId]));
  });

  it("combines descendant filtering with search", async () => {
    const companyId = randomUUID();
    const rootId = randomUUID();
    const childId = randomUUID();
    const grandchildId = randomUUID();
    const outsideMatchId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values([
      {
        id: rootId,
        companyId,
        title: "Root",
        status: "todo",
        priority: "medium",
      },
      {
        id: childId,
        companyId,
        parentId: rootId,
        title: "Relevant parent",
        status: "todo",
        priority: "medium",
      },
      {
        id: grandchildId,
        companyId,
        parentId: childId,
        title: "Needle grandchild",
        status: "todo",
        priority: "medium",
      },
      {
        id: outsideMatchId,
        companyId,
        title: "Needle outside",
        status: "todo",
        priority: "medium",
      },
    ]);

    const result = await svc.list(companyId, { descendantOf: rootId, q: "needle" });

    expect(result.map((issue) => issue.id)).toEqual([grandchildId]);
  });

  it("accepts issue identifiers with alphanumeric prefixes through getById", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: "PC1A2",
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      issueNumber: 1064,
      identifier: "PC1A2-1064",
      title: "Feedback votes error",
      status: "todo",
      priority: "medium",
      createdByUserId: "user-1",
    });

    const issue = await svc.getById("pc1a2-1064");

    expect(issue).toEqual(
      expect.objectContaining({
        id: issueId,
        identifier: "PC1A2-1064",
      }),
    );
  });

  it("returns null instead of throwing for malformed non-uuid issue refs", async () => {
    await expect(svc.getById("not-a-uuid")).resolves.toBeNull();
  });
  it("filters issues by execution workspace id", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const targetWorkspaceId = randomUUID();
    const otherWorkspaceId = randomUUID();
    const linkedIssueId = randomUUID();
    const otherLinkedIssueId = randomUUID();
    const unlinkedIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
    });

    await db.insert(executionWorkspaces).values([
      {
        id: targetWorkspaceId,
        companyId,
        projectId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        name: "Target workspace",
        status: "active",
        providerType: "local_fs",
      },
      {
        id: otherWorkspaceId,
        companyId,
        projectId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        name: "Other workspace",
        status: "active",
        providerType: "local_fs",
      },
    ]);

    await db.insert(issues).values([
      {
        id: linkedIssueId,
        companyId,
        projectId,
        title: "Linked issue",
        status: "todo",
        priority: "medium",
        executionWorkspaceId: targetWorkspaceId,
      },
      {
        id: otherLinkedIssueId,
        companyId,
        projectId,
        title: "Other linked issue",
        status: "todo",
        priority: "medium",
        executionWorkspaceId: otherWorkspaceId,
      },
      {
        id: unlinkedIssueId,
        companyId,
        projectId,
        title: "Unlinked issue",
        status: "todo",
        priority: "medium",
      },
    ]);

    const result = await svc.list(companyId, { executionWorkspaceId: targetWorkspaceId });

    expect(result.map((issue) => issue.id)).toEqual([linkedIssueId]);
  });

  it("filters issues by generic workspace id across execution and project workspace links", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const executionLinkedIssueId = randomUUID();
    const projectLinkedIssueId = randomUUID();
    const otherIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Feature workspace",
      sourceType: "local_path",
      visibility: "default",
      isPrimary: false,
    });

    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Execution workspace",
      status: "active",
      providerType: "git_worktree",
    });

    await db.insert(issues).values([
      {
        id: executionLinkedIssueId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Execution linked issue",
        status: "done",
        priority: "medium",
        executionWorkspaceId,
      },
      {
        id: projectLinkedIssueId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Project linked issue",
        status: "todo",
        priority: "medium",
      },
      {
        id: otherIssueId,
        companyId,
        projectId,
        title: "Other issue",
        status: "todo",
        priority: "medium",
      },
    ]);

    const executionResult = await svc.list(companyId, { workspaceId: executionWorkspaceId });
    const projectResult = await svc.list(companyId, { workspaceId: projectWorkspaceId });

    expect(executionResult.map((issue) => issue.id)).toEqual([executionLinkedIssueId]);
    expect(projectResult.map((issue) => issue.id).sort()).toEqual([executionLinkedIssueId, projectLinkedIssueId].sort());
  });

  it("hides plugin operation issues from default lists and inbox-style filters while preserving explicit retrieval", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const normalIssueId = randomUUID();
    const pluginVisibleIssueId = randomUUID();
    const operationIssueId = randomUUID();
    const typedOperationIssueId = randomUUID();
    const legacyContentMachineOperationIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Plugin Runner",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Plugin operations",
      status: "in_progress",
    });
    await db.insert(issues).values([
      {
        id: normalIssueId,
        companyId,
        title: "Normal issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
      },
      {
        id: pluginVisibleIssueId,
        companyId,
        title: "Plugin-visible issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        originKind: "plugin:paperclip.missions:feature",
      },
      {
        id: operationIssueId,
        companyId,
        projectId,
        title: "Plugin operation issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        originKind: "plugin:paperclip.missions:operation",
        originId: "mission-alpha:operation-1",
      },
      {
        id: typedOperationIssueId,
        companyId,
        projectId,
        title: "Typed plugin operation issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        originKind: "plugin:paperclip.missions:operation:evaluation",
        originId: "mission-alpha:operation-2",
      },
      {
        id: legacyContentMachineOperationIssueId,
        companyId,
        projectId,
        title: "Legacy Content Machine operation issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        originKind: "plugin:paperclipai.content-machine:evaluation",
        originId: "content-machine-operation-1",
      },
    ]);

    const defaultIssueIds = (await svc.list(companyId)).map((issue) => issue.id);
    expect(defaultIssueIds).toContain(normalIssueId);
    expect(defaultIssueIds).toContain(pluginVisibleIssueId);
    expect(defaultIssueIds).not.toContain(operationIssueId);
    expect(defaultIssueIds).not.toContain(typedOperationIssueId);
    expect(defaultIssueIds).not.toContain(legacyContentMachineOperationIssueId);

    const inboxIssueIds = (await svc.list(companyId, {
      assigneeAgentId: agentId,
      status: "todo,in_progress,blocked",
      includeRoutineExecutions: true,
    })).map((issue) => issue.id);
    expect(inboxIssueIds).toContain(normalIssueId);
    expect(inboxIssueIds).not.toContain(operationIssueId);
    expect(inboxIssueIds).not.toContain(typedOperationIssueId);
    expect(inboxIssueIds).not.toContain(legacyContentMachineOperationIssueId);

    await expect(svc.list(companyId, { originKind: "plugin:paperclip.missions:operation" }))
      .resolves.toEqual([expect.objectContaining({ id: operationIssueId })]);
    await expect(svc.list(companyId, { originId: "mission-alpha:operation-1" }))
      .resolves.toEqual([expect.objectContaining({ id: operationIssueId })]);
    await expect(svc.list(companyId, { originKindPrefix: "plugin:paperclip.missions:operation" }))
      .resolves.toEqual(expect.arrayContaining([
        expect.objectContaining({ id: operationIssueId }),
        expect.objectContaining({ id: typedOperationIssueId }),
      ]));

    const projectIssueIds = (await svc.list(companyId, { projectId })).map((issue) => issue.id);
    expect(projectIssueIds).toContain(operationIssueId);
    expect(projectIssueIds).toContain(typedOperationIssueId);
    expect(projectIssueIds).toContain(legacyContentMachineOperationIssueId);

    const advancedIssueIds = (await svc.list(companyId, { includePluginOperations: true })).map((issue) => issue.id);
    expect(advancedIssueIds).toContain(operationIssueId);
    expect(advancedIssueIds).toContain(typedOperationIssueId);
    expect(advancedIssueIds).toContain(legacyContentMachineOperationIssueId);
  });

  it("excludes routine execution issues from project-filtered backlog lists unless explicitly included", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const backlogIssueId = randomUUID();
    const routineExecutionIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "CDN+ Infrastructure",
      status: "in_progress",
    });
    await db.insert(issues).values([
      {
        id: backlogIssueId,
        companyId,
        projectId,
        title: "Backlog issue",
        status: "backlog",
        priority: "medium",
      },
      {
        id: routineExecutionIssueId,
        companyId,
        projectId,
        title: "Routine execution issue",
        status: "backlog",
        priority: "medium",
        originKind: "routine_execution",
        originId: "routine-1",
      },
    ]);

    const defaultProjectIds = (await svc.list(companyId, {
      status: "backlog",
      projectId,
      includeRoutineExecutions: false,
    })).map((issue) => issue.id);
    expect(defaultProjectIds).toEqual([backlogIssueId]);
    await expect(svc.count(companyId, {
      status: "backlog",
      projectId,
      includeRoutineExecutions: false,
    })).resolves.toBe(1);

    const includedProjectIds = (await svc.list(companyId, {
      status: "backlog",
      projectId,
      includeRoutineExecutions: true,
    })).map((issue) => issue.id);
    expect(new Set(includedProjectIds)).toEqual(new Set([backlogIssueId, routineExecutionIssueId]));

    await expect(svc.list(companyId, { originKind: "routine_execution" }))
      .resolves.toEqual([expect.objectContaining({ id: routineExecutionIssueId })]);
  });

  it("excludes plugin operation issues from unread inbox counts", async () => {
    const companyId = randomUUID();
    const userId = "board-user";
    const otherUserId = "other-user";
    const normalIssueId = randomUUID();
    const operationIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values([
      {
        id: normalIssueId,
        companyId,
        title: "Normal touched issue",
        status: "todo",
        priority: "medium",
        createdByUserId: userId,
      },
      {
        id: operationIssueId,
        companyId,
        title: "Plugin operation touched issue",
        status: "todo",
        priority: "medium",
        createdByUserId: userId,
        originKind: "plugin:paperclip.missions:operation",
      },
    ]);
    await db.insert(issueComments).values([
      {
        companyId,
        issueId: normalIssueId,
        authorUserId: otherUserId,
        body: "Unread normal update.",
      },
      {
        companyId,
        issueId: operationIssueId,
        authorUserId: otherUserId,
        body: "Unread operation update.",
      },
    ]);

    await expect(svc.countUnreadTouchedByUser(companyId, userId, "todo")).resolves.toBe(1);
    await expect(svc.countUnreadTouchedByUser(companyId, userId, ["todo", "in_progress"])).resolves.toBe(1);
  });

  it("accepts array-form status filters in list and count", async () => {
    const companyId = randomUUID();
    const todoIssueId = randomUUID();
    const inProgressIssueId = randomUUID();
    const doneIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values([
      {
        id: todoIssueId,
        companyId,
        title: "Todo issue",
        status: "todo",
        priority: "medium",
      },
      {
        id: inProgressIssueId,
        companyId,
        title: "In-progress issue",
        status: "in_progress",
        priority: "medium",
      },
      {
        id: doneIssueId,
        companyId,
        title: "Done issue",
        status: "done",
        priority: "medium",
      },
    ]);

    const resultIds = (await svc.list(companyId, { status: ["todo", "in_progress"] }))
      .map((issue) => issue.id);

    expect(resultIds).toEqual(expect.arrayContaining([todoIssueId, inProgressIssueId]));
    expect(resultIds).not.toContain(doneIssueId);
    await expect(svc.count(companyId, { status: ["todo", "in_progress"] })).resolves.toBe(2);
  });

  it("hides archived inbox issues until new external activity arrives", async () => {
    const companyId = randomUUID();
    const userId = "user-1";
    const otherUserId = "user-2";

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const visibleIssueId = randomUUID();
    const archivedIssueId = randomUUID();
    const resurfacedIssueId = randomUUID();

    await db.insert(issues).values([
      {
        id: visibleIssueId,
        companyId,
        title: "Visible issue",
        status: "todo",
        priority: "medium",
        createdByUserId: userId,
        createdAt: new Date("2026-03-26T10:00:00.000Z"),
        updatedAt: new Date("2026-03-26T10:00:00.000Z"),
      },
      {
        id: archivedIssueId,
        companyId,
        title: "Archived issue",
        status: "todo",
        priority: "medium",
        createdByUserId: userId,
        createdAt: new Date("2026-03-26T11:00:00.000Z"),
        updatedAt: new Date("2026-03-26T11:00:00.000Z"),
      },
      {
        id: resurfacedIssueId,
        companyId,
        title: "Resurfaced issue",
        status: "todo",
        priority: "medium",
        createdByUserId: userId,
        createdAt: new Date("2026-03-26T12:00:00.000Z"),
        updatedAt: new Date("2026-03-26T12:00:00.000Z"),
      },
    ]);

    await svc.archiveInbox(companyId, archivedIssueId, userId, new Date("2026-03-26T12:30:00.000Z"));
    await svc.archiveInbox(companyId, resurfacedIssueId, userId, new Date("2026-03-26T13:00:00.000Z"));

    await db.insert(issueComments).values({
      companyId,
      issueId: resurfacedIssueId,
      authorUserId: otherUserId,
      body: "This should bring the issue back into Mine.",
      createdAt: new Date("2026-03-26T13:30:00.000Z"),
      updatedAt: new Date("2026-03-26T13:30:00.000Z"),
    });

    const archivedFiltered = await svc.list(companyId, {
      touchedByUserId: userId,
      inboxArchivedByUserId: userId,
    });

    expect(archivedFiltered.map((issue) => issue.id)).toEqual([
      resurfacedIssueId,
      visibleIssueId,
    ]);

    await svc.unarchiveInbox(companyId, archivedIssueId, userId);

    const afterUnarchive = await svc.list(companyId, {
      touchedByUserId: userId,
      inboxArchivedByUserId: userId,
    });

    expect(new Set(afterUnarchive.map((issue) => issue.id))).toEqual(new Set([
      visibleIssueId,
      archivedIssueId,
      resurfacedIssueId,
    ]));
  });

  it("resurfaces archived issue when status/updatedAt changes after archiving", async () => {
    const companyId = randomUUID();
    const userId = "user-1";
    const otherUserId = "user-2";

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const issueId = randomUUID();

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Issue with old comment then status change",
      status: "todo",
      priority: "medium",
      createdByUserId: userId,
      createdAt: new Date("2026-03-26T10:00:00.000Z"),
      updatedAt: new Date("2026-03-26T10:00:00.000Z"),
    });

    // Old external comment before archiving
    await db.insert(issueComments).values({
      companyId,
      issueId,
      authorUserId: otherUserId,
      body: "Old comment before archive",
      createdAt: new Date("2026-03-26T11:00:00.000Z"),
      updatedAt: new Date("2026-03-26T11:00:00.000Z"),
    });

    // Archive after seeing the comment
    await svc.archiveInbox(
      companyId,
      issueId,
      userId,
      new Date("2026-03-26T12:00:00.000Z"),
    );

    // Verify it's archived
    const afterArchive = await svc.list(companyId, {
      touchedByUserId: userId,
      inboxArchivedByUserId: userId,
    });
    expect(afterArchive.map((i) => i.id)).not.toContain(issueId);

    // Status/work update changes updatedAt (no new comment)
    await db
      .update(issues)
      .set({
        status: "in_progress",
        updatedAt: new Date("2026-03-26T13:00:00.000Z"),
      })
      .where(eq(issues.id, issueId));

    // Should resurface because updatedAt > archivedAt
    const afterUpdate = await svc.list(companyId, {
      touchedByUserId: userId,
      inboxArchivedByUserId: userId,
    });
    expect(afterUpdate.map((i) => i.id)).toContain(issueId);
  });

  it("sorts and exposes last activity from comments and non-local issue activity logs", async () => {
    const companyId = randomUUID();
    const olderIssueId = randomUUID();
    const commentIssueId = randomUUID();
    const activityIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values([
      {
        id: olderIssueId,
        companyId,
        title: "Older issue",
        status: "todo",
        priority: "medium",
        updatedAt: new Date("2026-03-26T10:00:00.000Z"),
      },
      {
        id: commentIssueId,
        companyId,
        title: "Comment activity issue",
        status: "todo",
        priority: "medium",
        updatedAt: new Date("2026-03-26T10:00:00.000Z"),
      },
      {
        id: activityIssueId,
        companyId,
        title: "Logged activity issue",
        status: "todo",
        priority: "medium",
        updatedAt: new Date("2026-03-26T10:00:00.000Z"),
      },
    ]);

    await db.insert(issueComments).values({
      companyId,
      issueId: commentIssueId,
      body: "New comment without touching issue.updatedAt",
      createdAt: new Date("2026-03-26T11:00:00.000Z"),
      updatedAt: new Date("2026-03-26T11:00:00.000Z"),
    });

    await db.insert(activityLog).values([
      {
        companyId,
        actorType: "system",
        actorId: "system",
        action: "issue.document_updated",
        entityType: "issue",
        entityId: activityIssueId,
        createdAt: new Date("2026-03-26T12:00:00.000Z"),
      },
      {
        companyId,
        actorType: "user",
        actorId: "user-1",
        action: "issue.read_marked",
        entityType: "issue",
        entityId: olderIssueId,
        createdAt: new Date("2026-03-26T13:00:00.000Z"),
      },
    ]);

    const result = await svc.list(companyId, {});

    expect(result.map((issue) => issue.id)).toEqual([
      activityIssueId,
      commentIssueId,
      olderIssueId,
    ]);
    expect(result.find((issue) => issue.id === activityIssueId)?.lastActivityAt?.toISOString()).toBe(
      "2026-03-26T12:00:00.000Z",
    );
    expect(result.find((issue) => issue.id === commentIssueId)?.lastActivityAt?.toISOString()).toBe(
      "2026-03-26T11:00:00.000Z",
    );
    expect(result.find((issue) => issue.id === olderIssueId)?.lastActivityAt?.toISOString()).toBe(
      "2026-03-26T10:00:00.000Z",
    );
  });

  it("paginates earlier comments in descending order from an anchor comment", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const firstCommentId = randomUUID();
    const anchorCommentId = randomUUID();
    const latestCommentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Paged comments issue",
      status: "todo",
      priority: "medium",
    });

    await db.insert(issueComments).values([
      {
        id: firstCommentId,
        companyId,
        issueId,
        body: "First comment",
        createdAt: new Date("2026-03-26T10:00:00.000Z"),
        updatedAt: new Date("2026-03-26T10:00:00.000Z"),
      },
      {
        id: anchorCommentId,
        companyId,
        issueId,
        body: "Anchor comment",
        createdAt: new Date("2026-03-26T11:00:00.000Z"),
        updatedAt: new Date("2026-03-26T11:00:00.000Z"),
      },
      {
        id: latestCommentId,
        companyId,
        issueId,
        body: "Latest comment",
        createdAt: new Date("2026-03-26T12:00:00.000Z"),
        updatedAt: new Date("2026-03-26T12:00:00.000Z"),
      },
    ]);

    const comments = await svc.listComments(issueId, {
      afterCommentId: anchorCommentId,
      order: "desc",
      limit: 50,
    });

    expect(comments.map((comment) => comment.id)).toEqual([firstCommentId]);
  });

  it("paginates later comments in ascending order from an anchor comment", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const firstCommentId = randomUUID();
    const anchorCommentId = randomUUID();
    const latestCommentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Paged comments issue",
      status: "todo",
      priority: "medium",
    });

    await db.insert(issueComments).values([
      {
        id: firstCommentId,
        companyId,
        issueId,
        body: "First comment",
        createdAt: new Date("2026-03-26T10:00:00.000Z"),
        updatedAt: new Date("2026-03-26T10:00:00.000Z"),
      },
      {
        id: anchorCommentId,
        companyId,
        issueId,
        body: "Anchor comment",
        createdAt: new Date("2026-03-26T11:00:00.000Z"),
        updatedAt: new Date("2026-03-26T11:00:00.000Z"),
      },
      {
        id: latestCommentId,
        companyId,
        issueId,
        body: "Latest comment",
        createdAt: new Date("2026-03-26T12:00:00.000Z"),
        updatedAt: new Date("2026-03-26T12:00:00.000Z"),
      },
    ]);

    const comments = await svc.listComments(issueId, {
      afterCommentId: anchorCommentId,
      order: "asc",
      limit: 50,
    });

    expect(comments.map((comment) => comment.id)).toEqual([latestCommentId]);
  });

  // PEN-4458 -- the two cursor tests above pass against the BROKEN
  // implementation, because `.000Z` fixtures are the one input class where the
  // defect cannot fire.
  //
  // `issue_comments.created_at` is `timestamptz`, which Postgres stores at
  // MICROSECOND precision. The anchor row used to be read back into a JS
  // `Date` -- millisecond precision -- and re-bound as the keyset boundary, so
  // the boundary landed strictly BELOW the anchor's real timestamp whenever it
  // carried a sub-millisecond remainder. With a `.000Z` fixture the truncation
  // is a no-op and both orders look right; in production essentially every row
  // has a non-zero remainder, so `asc` returned the cursor comment itself at
  // the head of every page while `desc` silently dropped same-millisecond rows.
  //
  // A JS `Date` cannot express microseconds, so these fixtures are written
  // through raw SQL deliberately. Rewriting them with `new Date(...)` -- or
  // rounding the literals to milliseconds -- makes all of this green against
  // the defect, which is exactly how it survived.
  async function seedMicrosecondCommentThread(timestamps: ReadonlyArray<string>) {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const commentIds = timestamps.map(() => randomUUID());

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Microsecond cursor issue",
      status: "todo",
      priority: "medium",
    });
    await db.insert(issueComments).values(
      commentIds.map((id, index) => ({
        id,
        companyId,
        issueId,
        body: `Comment ${index}`,
      })),
    );
    for (const [index, id] of commentIds.entries()) {
      await db.execute(
        sql`update ${issueComments} set created_at = ${timestamps[index]}::timestamptz where ${issueComments.id} = ${id}`,
      );
    }

    return { companyId, issueId, commentIds };
  }

  it("excludes a microsecond-precision anchor from its own ascending page", async () => {
    // The anchor's remainder (.000123) sits above a millisecond-truncated
    // bound, so `created_at > $bound` used to be true for the anchor itself.
    const { issueId, commentIds } = await seedMicrosecondCommentThread([
      "2026-03-26T11:00:00.000123Z",
      "2026-03-26T12:00:00.000456Z",
    ]);
    const [anchorCommentId, laterCommentId] = commentIds;

    const comments = await svc.listComments(issueId, {
      afterCommentId: anchorCommentId,
      order: "asc",
      limit: 50,
    });

    expect(comments.map((comment) => comment.id)).toEqual([laterCommentId]);
  });

  it("keeps a same-millisecond earlier sibling in the descending page", async () => {
    // Both rows land in the same millisecond. Truncating the anchor's
    // timestamp put the earlier sibling in the gap between the bound and the
    // anchor, where it satisfied neither `< bound` nor `= bound`, and it was
    // dropped from the page with nothing reporting a gap.
    const { issueId, commentIds } = await seedMicrosecondCommentThread([
      "2026-03-26T11:00:00.000200Z",
      "2026-03-26T11:00:00.000500Z",
    ]);
    const [earlierCommentId, anchorCommentId] = commentIds;

    const comments = await svc.listComments(issueId, {
      afterCommentId: anchorCommentId,
      order: "desc",
      limit: 50,
    });

    expect(comments.map((comment) => comment.id)).toEqual([earlierCommentId]);
  });

  it("refuses an after cursor that names no comment on this issue", async () => {
    // The whole point of the row: this used to answer `[]`, which is also what
    // "nothing new" would look like to any caller that did not already know
    // its cursor was live.
    const { issueId } = await seedMicrosecondCommentThread([
      "2026-03-26T11:00:00.000123Z",
    ]);

    await expect(
      svc.listComments(issueId, { afterCommentId: randomUUID(), order: "asc", limit: 50 }),
    ).rejects.toMatchObject({
      status: 400,
      details: { code: "after_cursor_not_found" },
    });
  });

  it("refuses an after cursor belonging to a different issue", async () => {
    // Scoped to the thread, not just to the table: a cursor from another issue
    // is as unusable as one that does not exist, and answering `[]` for it
    // would reintroduce the same silent all-clear on a cross-thread mix-up.
    const { issueId } = await seedMicrosecondCommentThread([
      "2026-03-26T11:00:00.000123Z",
    ]);
    const other = await seedMicrosecondCommentThread(["2026-03-26T11:00:00.000123Z"]);

    await expect(
      svc.listComments(issueId, {
        afterCommentId: other.commentIds[0],
        order: "asc",
        limit: 50,
      }),
    ).rejects.toMatchObject({
      status: 400,
      details: { code: "after_cursor_not_found" },
    });
  });

  it("accepts a deleted comment's id as a cursor", async () => {
    // PEN-4458 filed this as the untested case most likely to bite in the
    // wild: poll, anchored on a comment, and the comment gets deleted. A
    // deleted comment is redacted rather than removed, so the row survives and
    // the cursor keeps resolving -- polling does not silently go dark. If
    // deletion ever becomes a hard delete, this test is the one that should
    // fail and force the cursor contract to be restated.
    const { issueId, commentIds } = await seedMicrosecondCommentThread([
      "2026-03-26T11:00:00.000123Z",
      "2026-03-26T12:00:00.000456Z",
    ]);
    const [anchorCommentId, laterCommentId] = commentIds;

    await db
      .update(issueComments)
      .set({ deletedAt: new Date("2026-03-26T13:00:00.000Z"), deletedByType: "user" })
      .where(eq(issueComments.id, anchorCommentId));

    const comments = await svc.listComments(issueId, {
      afterCommentId: anchorCommentId,
      order: "asc",
      limit: 50,
    });

    expect(comments.map((comment) => comment.id)).toEqual([laterCommentId]);
  });

  it("lists user comments when derived run attribution scans a timestamp window", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const commentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Comments issue",
      status: "todo",
      priority: "medium",
    });

    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      contextSnapshot: { issueId },
      createdAt: new Date("2026-05-12T22:58:00.000Z"),
      startedAt: new Date("2026-05-12T22:58:00.000Z"),
      finishedAt: new Date("2026-05-12T23:14:00.000Z"),
    });

    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorUserId: "user-1",
      body: "Comment should be visible",
      createdAt: new Date("2026-05-12T23:00:00.000Z"),
      updatedAt: new Date("2026-05-12T23:00:00.000Z"),
    });

    const comments = await svc.listComments(issueId, {
      order: "desc",
      limit: 50,
    });

    expect(comments.map((comment) => comment.id)).toEqual([commentId]);
    expect(comments[0]?.body).toBe("Comment should be visible");
  });

  it("lists user comments when a candidate attribution run log is missing", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const commentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Comments issue with missing run log",
      status: "todo",
      priority: "medium",
    });

    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      contextSnapshot: { issueId },
      createdAt: new Date("2026-05-12T22:58:00.000Z"),
      startedAt: new Date("2026-05-12T22:58:00.000Z"),
      finishedAt: new Date("2026-05-12T23:14:00.000Z"),
      logStore: "local_file",
      logRef: "missing/run-log.ndjson",
      logBytes: 128,
    });

    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorUserId: "user-1",
      body: "Comment should still be visible",
      createdAt: new Date("2026-05-12T23:00:00.000Z"),
      updatedAt: new Date("2026-05-12T23:00:00.000Z"),
    });

    const comments = await svc.listComments(issueId, {
      order: "desc",
      limit: 50,
    });

    expect(comments.map((comment) => comment.id)).toEqual([commentId]);
    expect(comments[0]?.body).toBe("Comment should still be visible");
    expect(comments[0]?.metadata).toBeNull();
  });

  it("includes blockedBy summaries on list rows in one batched pass", async () => {
    const companyId = randomUUID();
    const blockerId = randomUUID();
    const blockedId = randomUUID();
    const unblockedId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values([
      {
        id: blockerId,
        companyId,
        title: "Blocker issue",
        status: "todo",
        priority: "high",
      },
      {
        id: blockedId,
        companyId,
        title: "Blocked issue",
        status: "blocked",
        priority: "medium",
      },
      {
        id: unblockedId,
        companyId,
        title: "Unblocked issue",
        status: "todo",
        priority: "medium",
      },
    ]);

    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerId,
      relatedIssueId: blockedId,
      type: "blocks",
    });

    // `blockedBy` is conditionally spread when `includeBlockedBy: true`; the
    // service's inferred return type doesn't surface the optional field, so
    // widen here for the assertions.
    type WithBlockedBy = { id: string; blockedBy?: unknown };
    const defaultResult = (await svc.list(companyId)) as WithBlockedBy[];
    expect(defaultResult.find((issue) => issue.id === blockedId)?.blockedBy).toBeUndefined();

    const result = (await svc.list(companyId, { includeBlockedBy: true })) as WithBlockedBy[];
    const byId = new Map(result.map((issue) => [issue.id, issue]));

    expect(byId.get(blockedId)?.blockedBy).toEqual([
      expect.objectContaining({
        id: blockerId,
        identifier: null,
        title: "Blocker issue",
        status: "todo",
        priority: "high",
      }),
    ]);
    expect(byId.get(blockerId)?.blockedBy).toEqual([]);
    expect(byId.get(unblockedId)?.blockedBy).toEqual([]);
  });

  it("reports the same blocker set on list rows and single-issue reads", async () => {
    // Regression guard for BLO-19046. Two shapes taken from the field reports:
    // BLO-15080 (exactly one blocker) and BLO-18836 (two blockers). The failure
    // this pins is not a wrong array but a *missing* one: an absent `blockedBy`
    // deserializes to undefined, every `?? []` consumer renders that as "no
    // blockers", and triage inverts silently.
    const companyId = randomUUID();
    const singleBlockedId = randomUUID();
    const singleBlockerId = randomUUID();
    const doubleBlockedId = randomUUID();
    const doubleBlockerAId = randomUUID();
    const doubleBlockerBId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values([
      { id: singleBlockerId, companyId, title: "H1 design dependency", status: "blocked", priority: "low" },
      { id: singleBlockedId, companyId, title: "H4 Rust PathMux port", status: "blocked", priority: "low" },
      { id: doubleBlockerAId, companyId, title: "Bearer provisioning", status: "in_progress", priority: "high" },
      { id: doubleBlockerBId, companyId, title: "Scope review", status: "todo", priority: "high" },
      { id: doubleBlockedId, companyId, title: "Track D TO bearer", status: "blocked", priority: "critical" },
    ]);

    await db.insert(issueRelations).values([
      { companyId, issueId: singleBlockerId, relatedIssueId: singleBlockedId, type: "blocks" },
      { companyId, issueId: doubleBlockerAId, relatedIssueId: doubleBlockedId, type: "blocks" },
      { companyId, issueId: doubleBlockerBId, relatedIssueId: doubleBlockedId, type: "blocks" },
    ]);

    type WithBlockedBy = { id: string; blockedBy?: Array<{ id: string }> };
    const ids = (rows?: Array<{ id: string }>) => [...(rows ?? [])].map((row) => row.id).sort();

    // The list must not silently claim emptiness when it simply did not hydrate.
    const unhydrated = (await svc.list(companyId)) as WithBlockedBy[];
    for (const row of unhydrated) {
      expect(row.blockedBy).toBeUndefined();
    }

    const hydrated = (await svc.list(companyId, { includeBlockedBy: true })) as WithBlockedBy[];
    const listById = new Map(hydrated.map((row) => [row.id, row]));

    for (const issueId of [singleBlockedId, doubleBlockedId, singleBlockerId]) {
      const fromList = ids(listById.get(issueId)?.blockedBy);
      const fromSingle = ids((await svc.getRelationSummaries(issueId)).blockedBy);
      expect(fromList).toEqual(fromSingle);
    }

    // And the sets are the expected non-empty ones, so the assertion above cannot
    // pass by both sides being empty.
    expect(ids(listById.get(singleBlockedId)?.blockedBy)).toEqual([singleBlockerId].sort());
    expect(ids(listById.get(doubleBlockedId)?.blockedBy)).toEqual([doubleBlockerAId, doubleBlockerBId].sort());
  });

  it("reports parkedUntil on blocker summaries so a parked blocker is not read as actionable", async () => {
    // PEN-5782. A deliberate park does not change `status` — a parked row keeps the
    // `todo` it had — so a consumer that follows a dependency edge and reads only
    // `status` scores a blocker that cannot move for days as pickable right now.
    // Before this field existed the key was ABSENT on every entry, parked or not, so
    // even the usual `has(key)` guard could not tell the two apart: there was no read
    // of this surface that answered the question.
    const companyId = randomUUID();
    const parkedBlockerId = randomUUID();
    const liveBlockerId = randomUUID();
    const blockedId = randomUUID();
    const parkedUntil = new Date("2099-01-01T09:00:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values([
      // The shape the defect made invisible: parked, but still `todo`.
      {
        id: parkedBlockerId,
        companyId,
        title: "Parked blocker",
        status: "todo",
        priority: "high",
        parkedUntil,
        parkedReason: "human gate",
      },
      { id: liveBlockerId, companyId, title: "Live blocker", status: "todo", priority: "high" },
      { id: blockedId, companyId, title: "Blocked issue", status: "blocked", priority: "high" },
    ]);

    await db.insert(issueRelations).values([
      { companyId, issueId: parkedBlockerId, relatedIssueId: blockedId, type: "blocks" },
      { companyId, issueId: liveBlockerId, relatedIssueId: blockedId, type: "blocks" },
    ]);

    const single = await svc.getRelationSummaries(blockedId);
    const singleById = new Map(single.blockedBy.map((row) => [row.id, row]));

    // Both blockers read `todo`; only `parkedUntil` separates them.
    expect(singleById.get(parkedBlockerId)?.status).toBe("todo");
    expect(singleById.get(liveBlockerId)?.status).toBe("todo");
    expect(singleById.get(parkedBlockerId)?.parkedUntil).toEqual(parkedUntil);

    // The unparked blocker must carry the key with an explicit `null`, not omit it —
    // an absent key is how the original defect presented, and a consumer cannot tell
    // an omission from a negative answer.
    expect(singleById.get(liveBlockerId)).toHaveProperty("parkedUntil", null);

    // And the reverse edge, which answers "who is waiting on me".
    const fromBlocker = await svc.getRelationSummaries(parkedBlockerId);
    expect(fromBlocker.blocks.map((row) => row.id)).toEqual([blockedId]);
    expect(fromBlocker.blocks[0]).toHaveProperty("parkedUntil", null);

    // The list route is the surface sweeps read; it must agree with the single read
    // rather than quietly dropping the field.
    type WithBlockedBy = { id: string; blockedBy?: Array<{ id: string; parkedUntil?: unknown }> };
    const hydrated = (await svc.list(companyId, { includeBlockedBy: true })) as WithBlockedBy[];
    const listRow = hydrated.find((row) => row.id === blockedId);
    const listById = new Map((listRow?.blockedBy ?? []).map((row) => [row.id, row]));

    expect(listById.get(parkedBlockerId)?.parkedUntil).toEqual(parkedUntil);
    expect(listById.get(liveBlockerId)).toHaveProperty("parkedUntil", null);
  });

  it("computes blockerAttention on non-terminal rows with explicit blockers", async () => {
    // BLO-19046/BLO-19261: `blockedBy` remains the source of truth for the
    // blocker set, and blockerAttention is now computed for non-terminal rows
    // with explicit unresolved blockers even when the row status is not
    // literally `blocked`.
    const companyId = randomUUID();
    const blockerId = randomUUID();
    const todoDependentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Real blocker", status: "todo", priority: "high" },
      { id: todoDependentId, companyId, title: "Dependent still in todo", status: "todo", priority: "high" },
    ]);

    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerId,
      relatedIssueId: todoDependentId,
      type: "blocks",
    });

    type Row = {
      id: string;
      blockedBy?: Array<{ id: string }>;
      blockerAttention?: {
        state: string;
        reason: string;
        unresolvedBlockerCount: number;
        attentionBlockerCount: number;
      };
    };
    const rows = (await svc.list(companyId, { includeBlockedBy: true })) as Row[];
    const dependent = rows.find((row) => row.id === todoDependentId);

    expect(dependent?.blockedBy?.map((row) => row.id)).toEqual([blockerId]);
    expect(dependent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      unresolvedBlockerCount: 1,
      attentionBlockerCount: 1,
    });
  });

  it("trims list payload fields that can grow large on issue index routes", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const longDescription = "x".repeat(5_000);

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Large issue",
      description: longDescription,
      status: "todo",
      priority: "medium",
      executionPolicy: { stages: Array.from({ length: 20 }, (_, index) => ({ index, kind: "review", notes: "y".repeat(400) })) },
      executionState: { history: Array.from({ length: 20 }, (_, index) => ({ index, body: "z".repeat(400) })) },
      executionWorkspaceSettings: { notes: "w".repeat(2_000) },
    });

    const [result] = await svc.list(companyId);

    expect(result).toBeTruthy();
    expect(result?.description).toHaveLength(1200);
    // BLO-44407: policy is absent (unbounded, not served here); state is trimmed to its
    // bounded summary keys, so an unrecognised blob yields an empty summary, not a forged null.
    expect(result).not.toHaveProperty("executionPolicy");
    expect(result?.executionState).toEqual({});
    expect(result?.executionWorkspaceSettings).toBeNull();
  });

  it("does not let description preview truncation split multibyte characters", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const description = `${"x".repeat(1199)}— still valid after truncation`;

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Multibyte boundary issue",
      description,
      status: "todo",
      priority: "medium",
    });

    const [result] = await svc.list(companyId);

    expect(result?.description).toHaveLength(1200);
    expect(result?.description?.endsWith("—")).toBe(true);
  });
});

describeEmbeddedPostgres("issueService.create workspace inheritance", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issues-create-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
    await ensureIssueRelationsTable(db);
  });

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(issueInboxArchives);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(goals);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(environments);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("inherits the parent issue workspace linkage when child workspace fields are omitted", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const parentIssueId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      isPrimary: true,
      sharedWorkspaceKey: "workspace-key",
    });

    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Issue worktree",
      status: "active",
      providerType: "git_worktree",
      providerRef: `/tmp/${executionWorkspaceId}`,
    });

    await db.insert(issues).values({
      id: parentIssueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Parent issue",
      status: "in_progress",
      priority: "medium",
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
        workspaceRuntime: { profile: "agent" },
      },
    });

    const child = await svc.create(companyId, {
      parentId: parentIssueId,
      projectId,
      title: "Child issue",
    });

    expect(child.parentId).toBe(parentIssueId);
    expect(child.projectWorkspaceId).toBe(projectWorkspaceId);
    // BLO-67460: nobody asked to share the parent's git worktree, so the child gets its own.
    expect(child.executionWorkspaceId).toBeNull();
    expect(child.executionWorkspacePreference).toBe("isolated_workspace");
    expect(child.executionWorkspaceSettings).toEqual({
      mode: "isolated_workspace",
      workspaceRuntime: { profile: "agent" },
    });
  });

  it("BLO-67460: gives a follow-up of a projectless issue on a shared-mode worktree its own isolated worktree", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const sourceIssueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(projects).values({ id: projectId, companyId, name: "Workspace project", status: "in_progress" });
    // The shape an agent-level `workspaceStrategy` persists with no project policy.
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "shared_workspace",
      strategyType: "git_worktree",
      name: "Issue worktree",
      status: "active",
      providerType: "git_worktree",
      providerRef: `/tmp/${executionWorkspaceId}`,
    });
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Source issue",
      status: "in_progress",
      priority: "medium",
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    });

    const followUp = await svc.create(companyId, { parentId: sourceIssueId, title: "Follow-up" });

    expect(followUp.projectId).toBe(projectId);
    expect(followUp.executionWorkspaceId).toBeNull();
    expect(followUp.executionWorkspacePreference).toBe("isolated_workspace");
    expect(followUp.executionWorkspaceSettings).toEqual({ mode: "isolated_workspace" });
  });

  async function seedProjectlessSourceOnWorktreeOfProjectA() {
    const companyId = randomUUID();
    const projectA = randomUUID();
    const projectB = randomUUID();
    const pwsB = randomUUID();
    const sourceIssueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(projects).values([
      { id: projectA, companyId, name: "A", status: "in_progress" },
      { id: projectB, companyId, name: "B", status: "in_progress" },
    ]);
    await db.insert(projectWorkspaces).values({
      id: pwsB, companyId, projectId: projectB, name: "B primary", isPrimary: true, sharedWorkspaceKey: "b-key",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId: projectA,
      mode: "shared_workspace",
      strategyType: "git_worktree",
      name: "Issue worktree",
      status: "active",
      providerType: "git_worktree",
      providerRef: `/tmp/${executionWorkspaceId}`,
    });
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Source issue",
      status: "in_progress",
      priority: "medium",
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
    return { companyId, projectB, pwsB, sourceIssueId };
  }

  it("BLO-67460: a caller-chosen project workspace is not overridden by the source worktree's project", async () => {
    const { companyId, projectB, pwsB, sourceIssueId } = await seedProjectlessSourceOnWorktreeOfProjectA();

    const followUp = await svc.create(companyId, {
      parentId: sourceIssueId,
      projectWorkspaceId: pwsB,
      title: "Follow-up",
    });

    expect(followUp.projectId).toBe(projectB);
    expect(followUp.projectWorkspaceId).toBe(pwsB);
    expect(followUp.executionWorkspaceId).toBeNull();
  });

  it("BLO-67460: an explicit project that differs from the source worktree's project skips its settings", async () => {
    const { companyId, projectB, sourceIssueId } = await seedProjectlessSourceOnWorktreeOfProjectA();

    const followUp = await svc.create(companyId, {
      parentId: sourceIssueId,
      projectId: projectB,
      title: "Follow-up",
    });

    expect(followUp.projectId).toBe(projectB);
    expect(followUp.executionWorkspaceId).toBeNull();
    expect(followUp.executionWorkspacePreference).not.toBe("isolated_workspace");
    expect(followUp.executionWorkspaceSettings).toBeNull();
  });

  it("BLO-18760: defaults projectId to the assignee's sole led project when no other workspace signal is present", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CTO",
      role: "cto",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Paperclip",
      status: "in_progress",
      leadAgentId: agentId,
    });

    const issue = await svc.create(companyId, {
      title: "Board-filed issue with no project",
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
    });

    expect(issue.projectId).toBe(projectId);
  });

  it("BLO-18760: leaves projectId null when the assignee leads no project", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "IC",
      role: "engineer",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const issue = await svc.create(companyId, {
      title: "Board-filed issue, no project anywhere",
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
    });

    expect(issue.projectId).toBeNull();
  });

  it("BLO-18760: leaves projectId null when the assignee leads more than one project (ambiguous)", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CTO",
      role: "cto",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values([
      { id: randomUUID(), companyId, name: "Project A", status: "in_progress", leadAgentId: agentId },
      { id: randomUUID(), companyId, name: "Project B", status: "in_progress", leadAgentId: agentId },
    ]);

    const issue = await svc.create(companyId, {
      title: "Board-filed issue, ambiguous lead project",
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
    });

    expect(issue.projectId).toBeNull();
  });

  it("BLO-18760: does not override an explicitly-provided projectId", async () => {
    const companyId = randomUUID();
    const ledProjectId = randomUUID();
    const explicitProjectId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CTO",
      role: "cto",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values([
      { id: ledProjectId, companyId, name: "Led project", status: "in_progress", leadAgentId: agentId },
      { id: explicitProjectId, companyId, name: "Explicit project", status: "in_progress" },
    ]);

    const issue = await svc.create(companyId, {
      title: "Explicitly-bound issue",
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
      projectId: explicitProjectId,
    });

    expect(issue.projectId).toBe(explicitProjectId);
  });

  it("BLO-18760: derives projectId from an explicit projectWorkspaceId before led-project inference", async () => {
    const companyId = randomUUID();
    const ledProjectId = randomUUID();
    const pinnedProjectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CTO",
      role: "cto",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values([
      { id: ledProjectId, companyId, name: "Led project", status: "in_progress", leadAgentId: agentId },
      { id: pinnedProjectId, companyId, name: "Pinned workspace project", status: "in_progress" },
    ]);
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId: pinnedProjectId,
      name: "Pinned workspace",
    });

    const issue = await svc.create(companyId, {
      title: "Issue pinned to a specific project workspace",
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
      projectWorkspaceId,
    });

    expect(issue.projectId).toBe(pinnedProjectId);
    expect(issue.projectWorkspaceId).toBe(projectWorkspaceId);
  });

  // Ally review (PR #811): the `== null` check treats an explicit `projectId: null`
  // identically to omitting the field. That is the intended contract, and it is the case
  // that actually matters -- the board/UI create path posts an explicit null, so if this
  // inferred nothing the BLO-18760 fix would never fire in production.
  it("BLO-18760: infers the led project when projectId is explicitly null (same as omitted)", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CTO",
      role: "cto",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Paperclip",
      status: "in_progress",
      leadAgentId: agentId,
    });

    const issue = await svc.create(companyId, {
      title: "Board-filed issue posting an explicit null projectId",
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
      projectId: null,
    });

    expect(issue.projectId).toBe(projectId);
  });

  // Ally review (PR #811): API clients may serialize nullable workspace fields as null.
  // Those nulls do not carry workspace intent and must not suppress the same root-create
  // project inference that `projectId: null` uses.
  it("BLO-18760: infers the led project when nullable workspace override fields are explicitly null", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const agentId = randomUUID();

    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CTO",
      role: "cto",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Paperclip",
      status: "in_progress",
      leadAgentId: agentId,
    });

    const issue = await svc.create(companyId, {
      title: "Board-filed issue posting explicit null workspace fields",
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
      projectId: null,
      executionWorkspaceId: null,
      executionWorkspacePreference: null,
      executionWorkspaceSettings: null,
    });

    expect(issue.projectId).toBe(projectId);
  });

  // Ally review (PR #811) asked for explicit-null workspace fields to stop suppressing
  // sole-led-project inference. Applying that to the SHARED override predicate also
  // changed the two workspace-*inheritance* guards, which read the same three fields for
  // the opposite purpose: recovery/service.ts creates a liveness escalation parented to
  // the recovery issue and passes all three as null precisely so the escalation does NOT
  // adopt the blocker's checkout. Under the merged predicate the nulls stopped counting,
  // inheritance fired, and the escalation came out pinned to the parent's workspace with
  // preference "reuse_existing" (caught by heartbeat-issue-liveness-escalation.test.ts).
  // The two questions are now separate predicates; this pins the inheritance half so
  // they cannot be re-merged silently.
  it("BLO-18760: explicit null workspace fields still opt out of inheriting the parent's workspace", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const parentIssueId = randomUUID();

    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "operator_branch",
      strategyType: "git_worktree",
      name: "Operator branch",
      status: "active",
      providerType: "git_worktree",
    });
    await db.insert(issues).values({
      id: parentIssueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Recovery issue holding a workspace",
      status: "todo",
      priority: "medium",
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "operator_branch" },
    });

    // Same field set the recovery escalation sends on its no-reuse branch.
    const escalation = await svc.create(companyId, {
      title: "Unblock liveness incident",
      status: "todo",
      priority: "high",
      parentId: parentIssueId,
      projectId,
      executionWorkspaceId: null,
      executionWorkspacePreference: null,
      executionWorkspaceSettings: null,
    });

    expect(escalation.parentId).toBe(parentIssueId);
    expect(escalation.executionWorkspaceId).toBeNull();
    expect(escalation.executionWorkspacePreference).toBeNull();
  });

  // BLO-55927: runs read the mode from `executionWorkspaceSettings.mode`, so a preference-only
  // PATCH must carry into it, or an inherited `shared_workspace` mode survives the unbind.
  it("BLO-55927: a preference-only PATCH to isolated_workspace updates executionWorkspaceSettings.mode", async () => {
    // update() drops workspace fields entirely while the flag is off.
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    const companyId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Inherited a shared workspace",
      status: "todo",
      priority: "medium",
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "shared_workspace", workspaceRuntime: { keep: true } },
    });

    const updated = await svc.update(issueId, {
      executionWorkspaceId: null,
      executionWorkspacePreference: "isolated_workspace",
    });

    expect(updated?.executionWorkspacePreference).toBe("isolated_workspace");
    expect(updated?.executionWorkspaceSettings).toEqual({
      mode: "isolated_workspace",
      workspaceRuntime: { keep: true },
    });

    // reuse_existing is not a mode; the stored mode is left alone.
    const reused = await svc.update(issueId, { executionWorkspacePreference: "reuse_existing" });
    expect((reused?.executionWorkspaceSettings as { mode?: string } | null)?.mode).toBe("isolated_workspace");
  });

  // Ally review (PR #811): archival is the only exclusion, so an archived led project
  // must not be inferred even though it is the agent's sole lead.
  it("BLO-18760: excludes archived led projects from inference", async () => {
    const companyId = randomUUID();
    const archivedProjectId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CTO",
      role: "cto",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: archivedProjectId,
      companyId,
      name: "Archived project",
      status: "in_progress",
      leadAgentId: agentId,
      archivedAt: new Date(),
    });

    const issue = await svc.create(companyId, {
      title: "Issue whose assignee only leads an archived project",
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
    });

    expect(issue.projectId).toBeNull();
  });

  // Ally review (PR #811): documents the deliberate other half of that policy -- project
  // status describes the work, not the repo, so a completed/paused project's checkout is
  // still a valid thing to inherit. Guards against someone "tightening" this to
  // status === "in_progress" and silently reopening the strand for finished projects.
  it("BLO-18760: still infers a completed (non-archived) led project", async () => {
    const companyId = randomUUID();
    const completedProjectId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CTO",
      role: "cto",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: completedProjectId,
      companyId,
      name: "Completed project",
      status: "completed",
      leadAgentId: agentId,
    });

    const issue = await svc.create(companyId, {
      title: "Issue whose assignee leads a completed project",
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
    });

    expect(issue.projectId).toBe(completedProjectId);
  });

  // Ally review (PR #811, Important): the inference is scoped to ROOT creates. A child of
  // an intentionally-projectless parent must stay projectless -- inferring would split
  // parent and child across project, default goal, workspace policy, and repository, so
  // the child would quietly work against a different repo than the parent it reports into.
  // Both of the next two tests are needed: `parentId` and `workspaceInheritanceIssueId`
  // are independent signals, and the guard has to hold when only one of them is present.
  it("BLO-18760: leaves a child of a projectless parent projectless even when its assignee leads exactly one project", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CTO",
      role: "cto",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Paperclip",
      status: "in_progress",
      leadAgentId: agentId,
    });

    // Unassigned, so the root-create inference does not fire and the parent stays
    // genuinely projectless -- the precondition this test needs.
    const parent = await svc.create(companyId, {
      title: "Intentionally projectless parent",
      status: "todo",
    });
    expect(parent.projectId).toBeNull();

    const child = await svc.create(companyId, {
      parentId: parent.id,
      title: "Child of a projectless parent",
      status: "todo",
      assigneeAgentId: agentId,
    });

    expect(child.projectId).toBeNull();
  });

  // The `parentId == null` half of the guard is load-bearing on its own:
  // `skipExecutionWorkspaceInheritance` nulls `workspaceInheritanceIssueId` while a parent
  // still exists, which is exactly what the `inheritStrategyOnly` sub-issue path passes.
  // Guarding only on `workspaceInheritanceIssueId` (the literal review suggestion) would
  // let this case through.
  it("BLO-18760: leaves a child projectless when workspace inheritance is skipped but a parent exists", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CTO",
      role: "cto",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Paperclip",
      status: "in_progress",
      leadAgentId: agentId,
    });

    const parent = await svc.create(companyId, {
      title: "Intentionally projectless parent (skip-inheritance)",
      status: "todo",
    });
    expect(parent.projectId).toBeNull();

    const child = await svc.create(companyId, {
      parentId: parent.id,
      title: "Child with inheritance skipped",
      status: "todo",
      assigneeAgentId: agentId,
      skipExecutionWorkspaceInheritance: true,
    });

    expect(child.projectId).toBeNull();
  });

  // The mirror case: no parent, but an explicit inheritance source. `parentId == null`
  // alone would let this through, so the `workspaceInheritanceIssueId` half is load-bearing
  // too.
  it("BLO-18760: leaves projectId null when inheriting from an explicit projectless source issue", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CTO",
      role: "cto",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Paperclip",
      status: "in_progress",
      leadAgentId: agentId,
    });

    const source = await svc.create(companyId, {
      title: "Projectless workspace source",
      status: "todo",
    });
    expect(source.projectId).toBeNull();

    const issue = await svc.create(companyId, {
      title: "Issue inheriting from a projectless source",
      status: "todo",
      assigneeAgentId: agentId,
      inheritExecutionWorkspaceFromIssueId: source.id,
    });

    expect(issue.projectId).toBeNull();
  });

  // Ally review (PR #811): unlike a workspace *id* (whose project_id is NOT NULL, so the
  // blocks above always resolve a project from it), `executionWorkspacePreference` and
  // `executionWorkspaceSettings` express workspace intent without carrying a project --
  // they can reach the inference block with projectId still null. Inferring under them
  // would pull in the led project's default goal, project workspace and repository behind
  // the caller's back, and in the isolated_workspace case would turn a deliberate
  // WORKSPACE_WORKTREE_REQUIRES_PROJECT rejection into a silent success.
  //
  // Both cases need enableIsolatedWorkspaces: when the flag is off, create() deletes these
  // three fields outright, so hasExplicitExecutionWorkspaceOverride is already false and
  // the guard is inert by construction -- which is correct, since the same flag also gates
  // assertExplicitPinnedWorktreeIssueRunnable, so there is no rejection to preserve.
  it("BLO-18760: does not infer a led project when the caller pins executionWorkspaceSettings", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const agentId = randomUUID();

    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CTO",
      role: "cto",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Paperclip",
      status: "in_progress",
      leadAgentId: agentId,
    });

    const issue = await svc.create(companyId, {
      title: "Pinned shared workspace, deliberately projectless",
      status: "todo",
      assigneeAgentId: agentId,
      executionWorkspaceSettings: { mode: "shared_workspace" },
    });

    expect(issue.projectId).toBeNull();
  });

  // The case with teeth: the assigned-agent variant of "rejects explicitly pinned isolated
  // git worktrees without a project or reusable workspace" below. Pre-guard, inference
  // supplied a projectId and this create SUCCEEDED, silently binding an explicitly
  // projectless worktree request to whichever project the assignee happened to lead.
  it("BLO-18760: still rejects a projectless isolated_workspace create for an assignee who leads one project", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const agentId = randomUUID();

    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CTO",
      role: "cto",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Paperclip",
      status: "in_progress",
      leadAgentId: agentId,
    });

    await expect(
      svc.create(companyId, {
        title: "Projectless worktree request",
        status: "todo",
        assigneeAgentId: agentId,
        executionWorkspaceSettings: {
          mode: "isolated_workspace",
          workspaceStrategy: { type: "git_worktree" },
        },
      }),
    ).rejects.toMatchObject({
      status: 422,
      message: WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
      details: {
        code: WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
        remediation: WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
      },
    });
  });

  it("BLO-18760: does not infer a led project when the caller pins executionWorkspacePreference", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const agentId = randomUUID();

    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CTO",
      role: "cto",
      status: "active",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Paperclip",
      status: "in_progress",
      leadAgentId: agentId,
    });

    const issue = await svc.create(companyId, {
      title: "Pinned workspace preference, deliberately projectless",
      status: "todo",
      assigneeAgentId: agentId,
      executionWorkspacePreference: "agent_default",
    });

    expect(issue.projectId).toBeNull();
  });

  it("inherits responsible user for agent-created child issues", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const responsibleUserId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const parent = await svc.create(companyId, {
      title: "Parent issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      createdByUserId: responsibleUserId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "running",
      responsibleUserId,
      contextSnapshot: { issueId: parent.id },
    });

    const child = await svc.create(companyId, {
      parentId: parent.id,
      title: "Agent-created child",
      createdByAgentId: agentId,
      actorRunId: runId,
    });

    expect(parent.responsibleUserId).toBe(responsibleUserId);
    expect(child.responsibleUserId).toBe(responsibleUserId);
  });

  it("only honors explicit responsibleUserId for trusted issue create callers", async () => {
    const companyId = randomUUID();
    const creatorUserId = randomUUID();
    const requestedResponsibleUserId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const untrusted = await svc.create(companyId, {
      title: "Untrusted explicit responsible user",
      createdByUserId: creatorUserId,
      responsibleUserId: requestedResponsibleUserId,
    });
    const trusted = await svc.create(companyId, {
      title: "Trusted explicit responsible user",
      createdByUserId: creatorUserId,
      responsibleUserId: requestedResponsibleUserId,
      trustExplicitResponsibleUserId: true,
    });

    expect(untrusted.responsibleUserId).toBe(creatorUserId);
    expect(trusted.responsibleUserId).toBe(requestedResponsibleUserId);
  });

  it("derives responsible user from authenticated actor context without trusting issue body", async () => {
    const companyId = randomUUID();
    const actorResponsibleUserId = randomUUID();
    const requestedResponsibleUserId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const issue = await svc.create(companyId, {
      title: "Actor-context responsible user",
      responsibleUserId: requestedResponsibleUserId,
      actorResponsibleUserId,
    });

    expect(issue.responsibleUserId).toBe(actorResponsibleUserId);
  });

  it("does not stamp the assignee default environment onto new issues", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const assigneeEnvironmentId = randomUUID();
    const assigneeAgentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(environments).values([
      {
        id: assigneeEnvironmentId,
        companyId,
        name: "QA E2B",
        driver: "sandbox",
        status: "active",
        config: { provider: "e2b" },
      },
    ]);

    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "QA E2B Codex",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      defaultEnvironmentId: assigneeEnvironmentId,
      permissions: {},
    });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
      executionWorkspacePolicy: {
        enabled: true,
        defaultMode: "shared_workspace",
        allowIssueOverride: true,
        defaultProjectWorkspaceId: projectWorkspaceId,
      },
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      isPrimary: true,
    });

    const issue = await svc.create(companyId, {
      projectId,
      assigneeAgentId,
      title: "Environment matrix: e2b / codex_local",
      status: "todo",
      priority: "medium",
    });

    expect(issue.executionWorkspaceSettings).toEqual({
      mode: "shared_workspace",
    });
  });

  it("ignores legacy project environment selection when creating new issues", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const projectEnvironmentId = randomUUID();
    const assigneeEnvironmentId = randomUUID();
    const assigneeAgentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(environments).values([
      {
        id: projectEnvironmentId,
        companyId,
        name: "QA SSH",
        driver: "ssh",
        status: "active",
        config: {},
      },
      {
        id: assigneeEnvironmentId,
        companyId,
        name: "QA E2B",
        driver: "sandbox",
        status: "active",
        config: { provider: "e2b" },
      },
    ]);

    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "QA E2B Codex",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      defaultEnvironmentId: assigneeEnvironmentId,
      permissions: {},
    });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
      executionWorkspacePolicy: {
        enabled: true,
        defaultMode: "shared_workspace",
        allowIssueOverride: true,
        defaultProjectWorkspaceId: projectWorkspaceId,
        environmentId: projectEnvironmentId,
      },
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      isPrimary: true,
    });

    const issue = await svc.create(companyId, {
      projectId,
      assigneeAgentId,
      title: "Environment matrix: e2b / codex_local",
      status: "todo",
      priority: "medium",
    });

    expect(issue.executionWorkspaceSettings).toEqual({ mode: "shared_workspace" });
  });

  it("does not rewrite execution workspace settings on reassignment", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const firstEnvironmentId = randomUUID();
    const secondEnvironmentId = randomUUID();
    const firstAgentId = randomUUID();
    const secondAgentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(environments).values([
      {
        id: firstEnvironmentId,
        companyId,
        name: "QA SSH",
        driver: "ssh",
        status: "active",
        config: {},
      },
      {
        id: secondEnvironmentId,
        companyId,
        name: "QA E2B",
        driver: "sandbox",
        status: "active",
        config: { provider: "e2b" },
      },
    ]);

    await db.insert(agents).values([
      {
        id: firstAgentId,
        companyId,
        name: "QA SSH Codex",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        defaultEnvironmentId: firstEnvironmentId,
        permissions: {},
      },
      {
        id: secondAgentId,
        companyId,
        name: "QA E2B Codex",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        defaultEnvironmentId: secondEnvironmentId,
        permissions: {},
      },
    ]);

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
      executionWorkspacePolicy: {
        enabled: true,
        defaultMode: "shared_workspace",
        allowIssueOverride: true,
        defaultProjectWorkspaceId: projectWorkspaceId,
      },
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      isPrimary: true,
    });

    const created = await svc.create(companyId, {
      projectId,
      assigneeAgentId: firstAgentId,
      title: "Environment matrix: ssh / codex_local",
      status: "todo",
      priority: "medium",
    });

    expect(created.executionWorkspaceSettings).toEqual({
      mode: "shared_workspace",
    });

    const reassigned = await svc.update(created.id, {
      assigneeAgentId: secondAgentId,
    });

    expect(reassigned).not.toBeNull();
    expect(reassigned!.executionWorkspaceSettings).toEqual({
      mode: "shared_workspace",
    });
  });

  it("strips legacy environmentId values from execution workspace settings updates", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const firstEnvironmentId = randomUUID();
    const secondEnvironmentId = randomUUID();
    const operatorEnvironmentId = randomUUID();
    const firstAgentId = randomUUID();
    const secondAgentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(environments).values([
      { id: firstEnvironmentId, companyId, name: "Env 1", driver: "ssh", status: "active", config: {} },
      { id: secondEnvironmentId, companyId, name: "Env 2", driver: "sandbox", status: "active", config: { provider: "e2b" } },
      { id: operatorEnvironmentId, companyId, name: "Operator pick", driver: "ssh", status: "active", config: {} },
    ]);

    await db.insert(agents).values([
      {
        id: firstAgentId, companyId, name: "First agent", role: "engineer", status: "active",
        adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {},
        defaultEnvironmentId: firstEnvironmentId, permissions: {},
      },
      {
        id: secondAgentId, companyId, name: "Second agent", role: "engineer", status: "active",
        adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {},
        defaultEnvironmentId: secondEnvironmentId, permissions: {},
      },
    ]);

    await db.insert(projects).values({
      id: projectId, companyId, name: "Workspace project", status: "in_progress",
      executionWorkspacePolicy: {
        enabled: true,
        defaultMode: "shared_workspace",
        allowIssueOverride: true,
        defaultProjectWorkspaceId: projectWorkspaceId,
      },
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId, companyId, projectId, name: "Primary workspace", isPrimary: true,
    });

    const created = await svc.create(companyId, {
      projectId,
      assigneeAgentId: firstAgentId,
      title: "Operator overrides env then reassigns",
      status: "todo",
      priority: "medium",
    });

    const overridden = await svc.update(created.id, {
      executionWorkspaceSettings: {
        mode: "shared_workspace",
        environmentId: operatorEnvironmentId,
      },
    });
    expect(overridden!.executionWorkspaceSettings).toEqual({
      mode: "shared_workspace",
    });

    const reassigned = await svc.update(created.id, {
      assigneeAgentId: secondAgentId,
    });
    expect(reassigned!.executionWorkspaceSettings).toEqual({
      mode: "shared_workspace",
    });
  });

  it("keeps explicit workspace fields instead of inheriting the parent linkage", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const parentIssueId = randomUUID();
    const parentProjectWorkspaceId = randomUUID();
    const parentExecutionWorkspaceId = randomUUID();
    const explicitProjectWorkspaceId = randomUUID();
    const explicitExecutionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
    });

    await db.insert(projectWorkspaces).values([
      {
        id: parentProjectWorkspaceId,
        companyId,
        projectId,
        name: "Parent workspace",
      },
      {
        id: explicitProjectWorkspaceId,
        companyId,
        projectId,
        name: "Explicit workspace",
      },
    ]);

    await db.insert(executionWorkspaces).values([
      {
        id: parentExecutionWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId: parentProjectWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Parent worktree",
        status: "active",
        providerType: "git_worktree",
      },
      {
        id: explicitExecutionWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId: explicitProjectWorkspaceId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        name: "Explicit shared workspace",
        status: "active",
        providerType: "local_fs",
      },
    ]);

    await db.insert(issues).values({
      id: parentIssueId,
      companyId,
      projectId,
      projectWorkspaceId: parentProjectWorkspaceId,
      title: "Parent issue",
      status: "in_progress",
      priority: "medium",
      executionWorkspaceId: parentExecutionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
      },
    });

    const child = await svc.create(companyId, {
      parentId: parentIssueId,
      projectId,
      title: "Child issue",
      projectWorkspaceId: explicitProjectWorkspaceId,
      executionWorkspaceId: explicitExecutionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: {
        mode: "shared_workspace",
      },
    });

    expect(child.projectWorkspaceId).toBe(explicitProjectWorkspaceId);
    expect(child.executionWorkspaceId).toBe(explicitExecutionWorkspaceId);
    expect(child.executionWorkspacePreference).toBe("reuse_existing");
    expect(child.executionWorkspaceSettings).toEqual({
      mode: "shared_workspace",
    });
  });

  it("inherits workspace linkage from an explicit source issue without creating a parent-child relationship", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const sourceIssueId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
    });

    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "operator_branch",
      strategyType: "git_worktree",
      name: "Operator branch",
      status: "active",
      providerType: "git_worktree",
    });

    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Source issue",
      status: "todo",
      priority: "medium",
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: {
        mode: "operator_branch",
      },
    });

    const followUp = await svc.create(companyId, {
      projectId,
      title: "Follow-up issue",
      inheritExecutionWorkspaceFromIssueId: sourceIssueId,
    });

    expect(followUp.parentId).toBeNull();
    expect(followUp.projectWorkspaceId).toBe(projectWorkspaceId);
    expect(followUp.executionWorkspaceId).toBe(executionWorkspaceId);
    expect(followUp.executionWorkspacePreference).toBe("reuse_existing");
    expect(followUp.executionWorkspaceSettings).toEqual({
      mode: "operator_branch",
    });
  });

  it("createChild applies parent defaults, acceptance criteria, workspace inheritance, and optional parent blocker chaining", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const goalId = randomUUID();
    const parentIssueId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Ship child helpers",
      level: "task",
      status: "active",
    });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      goalId,
      name: "Workspace project",
      status: "in_progress",
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      isPrimary: true,
    });

    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Issue worktree",
      status: "active",
      providerType: "git_worktree",
      providerRef: `/tmp/${executionWorkspaceId}`,
    });

    await db.insert(issues).values({
      id: parentIssueId,
      companyId,
      projectId,
      projectWorkspaceId,
      goalId,
      title: "Parent issue",
      status: "in_progress",
      priority: "medium",
      requestDepth: 1,
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
      },
    });

    const { issue: child, parentBlockerAdded } = await svc.createChild(parentIssueId, {
      title: "Child helper",
      status: "todo",
      description: "Implement the helper.",
      acceptanceCriteria: ["Uses the parent issue as parentId", "Reuses the parent execution workspace"],
      blockParentUntilDone: true,
    });

    expect(parentBlockerAdded).toBe(true);
    expect(child.parentId).toBe(parentIssueId);
    expect(child.projectId).toBe(projectId);
    expect(child.goalId).toBe(goalId);
    expect(child.requestDepth).toBe(2);
    expect(child.description).toContain("## Acceptance Criteria");
    expect(child.description).toContain("- Uses the parent issue as parentId");
    expect(child.projectWorkspaceId).toBe(projectWorkspaceId);
    // BLO-67460: nobody asked to share the parent's git worktree, so the child gets its own.
    expect(child.executionWorkspaceId).toBeNull();
    expect(child.executionWorkspacePreference).toBe("isolated_workspace");

    const parentRelations = await svc.getRelationSummaries(parentIssueId);
    expect(parentRelations.blockedBy).toEqual([
      expect.objectContaining({
        id: child.id,
        title: "Child helper",
      }),
    ]);
  });

  it("createChild preserves strategy-only workspace intent without realizing the parent workspace", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const parentIssueId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const environmentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      isPrimary: true,
    });

    await db.insert(issues).values({
      id: parentIssueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Accepted plan parent",
      status: "in_progress",
      priority: "medium",
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
        environmentId,
        workspaceStrategy: {
          type: "git_worktree",
          baseRef: "origin/master",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
    });

    const { issue: child } = await svc.createChild(parentIssueId, {
      title: "Accepted plan child",
      status: "todo",
      priority: "medium",
      executionWorkspaceInheritanceMode: "strategy_only",
    });

    expect(child.parentId).toBe(parentIssueId);
    expect(child.projectId).toBe(projectId);
    expect(child.projectWorkspaceId).toBe(projectWorkspaceId);
    expect(child.executionWorkspaceId).toBeNull();
    expect(child.executionWorkspacePreference).toBeNull();
    expect(child.executionWorkspaceSettings).toEqual({
      mode: "isolated_workspace",
      environmentId,
      workspaceStrategy: {
        type: "git_worktree",
        baseRef: "origin/master",
        branchTemplate: "{{issue.identifier}}-{{slug}}",
      },
    });
  });

  it("clamps helper-created child requestDepth to the safe maximum", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const goalId = randomUUID();
    const parentIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });

    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Ship child helpers",
      level: "task",
      status: "active",
    });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      goalId,
      name: "Workspace project",
      status: "in_progress",
    });

    await db.insert(issues).values({
      id: parentIssueId,
      companyId,
      projectId,
      goalId,
      title: "Parent issue",
      status: "in_progress",
      priority: "medium",
      requestDepth: MAX_ISSUE_REQUEST_DEPTH,
    });

    const { issue: child } = await svc.createChild(parentIssueId, {
      title: "Child helper",
      status: "todo",
      requestDepth: MAX_ISSUE_REQUEST_DEPTH + 100,
    });

    expect(child.requestDepth).toBe(MAX_ISSUE_REQUEST_DEPTH);
  });

  // BLO-27706: a reused execution workspace is shared, so patching issue B's
  // settings must not clear config issue A depends on. The builder used to emit
  // `null` for every absent key, which defeated mergeExecutionWorkspaceConfig's
  // leave-unchanged semantics and silently wiped runtime services.
  it("BLO-27706: a sibling issue update that omits workspaceRuntime leaves shared workspace config intact", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const issueAId = randomUUID();
    const issueBId = randomUUID();

    const workspaceRuntime = {
      services: [{ name: "portal", command: "pnpm dev", port: 5173 }],
    };

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
    });

    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Shared workspace",
      status: "active",
      providerType: "local_fs",
      metadata: {
        source: "project_primary",
        config: {
          provisionCommand: "bash ./scripts/provision.sh",
          teardownCommand: "bash ./scripts/teardown.sh",
          workspaceRuntime,
        },
      },
    });

    // Two issues share the one execution workspace.
    await db.insert(issues).values([
      {
        id: issueAId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Issue A depends on the runtime services",
        status: "in_progress",
        priority: "medium",
        executionWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
        executionWorkspaceSettings: { mode: "shared_workspace", workspaceRuntime },
      },
      {
        id: issueBId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Issue B knows nothing about runtime services",
        status: "todo",
        priority: "medium",
        executionWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
        executionWorkspaceSettings: { mode: "shared_workspace" },
      },
    ]);

    const readConfig = async () => {
      const row = await db
        .select({ metadata: executionWorkspaces.metadata })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, executionWorkspaceId))
        .then((rows) => rows[0] ?? null);
      return (row?.metadata as { config?: Record<string, unknown> } | null)?.config ?? null;
    };

    expect((await readConfig())?.workspaceRuntime).toEqual(workspaceRuntime);

    // Issue B supplies settings without workspaceRuntime. Absent must mean
    // "leave unchanged", not "clear".
    await svc.update(issueBId, {
      executionWorkspaceSettings: { mode: "shared_workspace" },
    });

    const afterSiblingUpdate = await readConfig();
    expect(afterSiblingUpdate?.workspaceRuntime).toEqual(workspaceRuntime);
    expect(afterSiblingUpdate?.provisionCommand).toBe("bash ./scripts/provision.sh");
    expect(afterSiblingUpdate?.teardownCommand).toBe("bash ./scripts/teardown.sh");

    // Control: an issue that DOES supply workspaceRuntime still writes it through,
    // so the fix suppresses only the absent-key clear, not the feature.
    const replacementRuntime = {
      services: [{ name: "portal", command: "pnpm dev --host", port: 5173 }],
    };
    await svc.update(issueAId, {
      executionWorkspaceSettings: { mode: "shared_workspace", workspaceRuntime: replacementRuntime },
    });

    expect((await readConfig())?.workspaceRuntime).toEqual(replacementRuntime);
  });
});

describeEmbeddedPostgres("issueService blockers and dependency wake readiness", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issues-blockers-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
    await ensureIssueRelationsTable(db);
  });

  afterEach(async () => {
    await db.delete(issueThreadInteractions);
    await db.delete(issueApprovals);
    await db.delete(approvals);
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(issueInboxArchives);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(workspaceOperations);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedSharedWorkspaceDependency() {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const blockerId = randomUUID();
    const dependentId = randomUUID();
    const foreignIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "QA",
      role: "qa",
      status: "active",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Shared workspace project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Shared workspace",
      sourceType: "local_path",
      visibility: "default",
      isPrimary: true,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Shared exec workspace",
      status: "active",
      providerType: "git_worktree",
    });
    await db.insert(issues).values([
      {
        id: blockerId,
        companyId,
        projectId,
        title: "Predecessor",
        status: "done",
        priority: "medium",
        executionWorkspaceId,
      },
      {
        id: dependentId,
        companyId,
        projectId,
        title: "Dependent",
        status: "blocked",
        priority: "medium",
        assigneeAgentId,
      },
      {
        id: foreignIssueId,
        companyId,
        projectId,
        title: "Foreign in-flight issue",
        status: "in_progress",
        priority: "medium",
        executionWorkspaceId,
      },
    ]);
    await svc.update(dependentId, { blockedByIssueIds: [blockerId] });

    return {
      companyId,
      assigneeAgentId,
      projectId,
      projectWorkspaceId,
      executionWorkspaceId,
      blockerId,
      dependentId,
      foreignIssueId,
    };
  }

  it("persists blocked-by relations and exposes both blockedBy and blocks summaries", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const blockerId = randomUUID();
    const blockedId = randomUUID();
    await db.insert(issues).values([
      {
        id: blockerId,
        companyId,
        title: "Blocker",
        status: "todo",
        priority: "high",
      },
      {
        id: blockedId,
        companyId,
        title: "Blocked issue",
        status: "blocked",
        priority: "medium",
      },
    ]);

    await svc.update(blockedId, {
      blockedByIssueIds: [blockerId],
    });

    const blockerRelations = await svc.getRelationSummaries(blockerId);
    const blockedRelations = await svc.getRelationSummaries(blockedId);

    expect(blockerRelations.blocks.map((relation) => relation.id)).toEqual([blockedId]);
    expect(blockedRelations.blockedBy.map((relation) => relation.id)).toEqual([blockerId]);
  });

  it("returns blocked-by summaries on newly created issues", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const blockerId = randomUUID();
    await db.insert(issues).values({
      id: blockerId,
      companyId,
      title: "Blocker",
      status: "todo",
      priority: "high",
    });

    const created = await svc.create(companyId, {
      title: "Blocked issue",
      status: "blocked",
      priority: "medium",
      blockedByIssueIds: [blockerId],
    });

    expect(created.blockedBy.map((relation) => relation.id)).toEqual([blockerId]);
    expect(created.blockedBy[0]).toEqual(expect.objectContaining({
      title: "Blocker",
      status: "todo",
      priority: "high",
    }));
    expect(created.blocks).toEqual([]);
  });

  it("returns blocked-by summaries on newly created child issues", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const parentId = randomUUID();
    const blockerId = randomUUID();
    await db.insert(issues).values([
      {
        id: parentId,
        companyId,
        title: "Parent",
        status: "todo",
        priority: "medium",
      },
      {
        id: blockerId,
        companyId,
        title: "Blocker",
        status: "todo",
        priority: "high",
      },
    ]);

    const { issue: child } = await svc.createChild(parentId, {
      title: "Blocked child issue",
      status: "blocked",
      priority: "medium",
      blockedByIssueIds: [blockerId],
    });

    expect(child.parentId).toBe(parentId);
    expect(child.blockedBy.map((relation) => relation.id)).toEqual([blockerId]);
    expect(child.blocks).toEqual([]);
  });

  it("returns blocks summaries when child creation blocks the parent", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const parentId = randomUUID();
    await db.insert(issues).values({
      id: parentId,
      companyId,
      title: "Parent",
      status: "todo",
      priority: "medium",
    });

    const { issue: child } = await svc.createChild(parentId, {
      title: "Parent-blocking child",
      status: "todo",
      priority: "medium",
      blockParentUntilDone: true,
    });

    expect(child.blocks.map((relation) => relation.id)).toEqual([parentId]);
    expect(child.blocks[0]).toEqual(expect.objectContaining({
      title: "Parent",
      status: "todo",
      priority: "medium",
    }));
    expect(child.blockedBy).toEqual([]);
  });

  it("adds terminal blockers to immediate blocked-by summaries", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const issueA = randomUUID();
    const issueB = randomUUID();
    const issueC = randomUUID();
    const issueD = randomUUID();
    await db.insert(issues).values([
      { id: issueA, companyId, identifier: "PAP-1", title: "Issue A", status: "blocked", priority: "medium" },
      { id: issueB, companyId, identifier: "PAP-2", title: "Issue B", status: "blocked", priority: "medium" },
      { id: issueC, companyId, identifier: "PAP-3", title: "Issue C", status: "blocked", priority: "medium" },
      { id: issueD, companyId, identifier: "PAP-4", title: "Issue D", status: "todo", priority: "high" },
    ]);

    await svc.update(issueC, { blockedByIssueIds: [issueD] });
    await svc.update(issueB, { blockedByIssueIds: [issueC] });
    await svc.update(issueA, { blockedByIssueIds: [issueB] });

    const relations = await svc.getRelationSummaries(issueA);

    expect(relations.blockedBy).toHaveLength(1);
    expect(relations.blockedBy[0]).toMatchObject({
      id: issueB,
      identifier: "PAP-2",
      title: "Issue B",
      terminalBlockers: [
        expect.objectContaining({
          id: issueD,
          identifier: "PAP-4",
          title: "Issue D",
          status: "todo",
          priority: "high",
        }),
      ],
    });
  });

  it("rejects blocking cycles", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const issueA = randomUUID();
    const issueB = randomUUID();
    await db.insert(issues).values([
      { id: issueA, companyId, title: "Issue A", status: "todo", priority: "medium" },
      { id: issueB, companyId, title: "Issue B", status: "todo", priority: "medium" },
    ]);

    await svc.update(issueA, { blockedByIssueIds: [issueB] });

    await expect(
      svc.update(issueB, { blockedByIssueIds: [issueA] }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("returns cycle validation instead of deadlocking concurrent reciprocal blocker updates", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const issueA = randomUUID();
    const issueB = randomUUID();
    await db.insert(issues).values([
      { id: issueA, companyId, title: "Issue A", status: "todo", priority: "medium" },
      { id: issueB, companyId, title: "Issue B", status: "todo", priority: "medium" },
    ]);

    const results = await Promise.allSettled([
      svc.update(issueA, { blockedByIssueIds: [issueB] }),
      svc.update(issueB, { blockedByIssueIds: [issueA] }),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const rejection = rejected[0] as PromiseRejectedResult;
    expect(String(rejection.reason?.message ?? rejection.reason)).not.toMatch(/deadlock/i);
    expect(rejection.reason).toMatchObject({
      status: 422,
      message: "Blocking relations cannot contain cycles",
    });
  });

  it("only returns dependents once every blocker is done", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const blockerA = randomUUID();
    const blockerB = randomUUID();
    const blockedIssueId = randomUUID();
    await db.insert(issues).values([
      { id: blockerA, companyId, title: "Blocker A", status: "done", priority: "medium" },
      { id: blockerB, companyId, title: "Blocker B", status: "todo", priority: "medium" },
      {
        id: blockedIssueId,
        companyId,
        title: "Blocked issue",
        status: "blocked",
        priority: "medium",
        assigneeAgentId,
      },
    ]);

    await svc.update(blockedIssueId, { blockedByIssueIds: [blockerA, blockerB] });

    expect(await svc.listWakeableBlockedDependents(blockerA)).toEqual([]);

    await svc.update(blockerB, { status: "done" });

    await expect(svc.listWakeableBlockedDependents(blockerA)).resolves.toEqual([
      expect.objectContaining({
        id: blockedIssueId,
        assigneeAgentId,
        blockerIssueIds: expect.arrayContaining([blockerA, blockerB]),
      }),
    ]);
  });

  describe("listWakeableBlockedDependents executive hold suppression (BLO-3496)", () => {
    async function setupBlockedDependentWithExecutive(opts: {
      ctoRole?: string;
    } = {}) {
      const companyId = randomUUID();
      const assigneeAgentId = randomUUID();
      const ctoAgentId = randomUUID();
      await db.insert(companies).values({
        id: companyId,
        defaultResponsibleUserId: "responsible-user",
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(agents).values([
        {
          id: assigneeAgentId,
          companyId,
          name: "CodexCoder",
          role: "engineer",
          status: "active",
          adapterType: "codex_local",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        },
        {
          id: ctoAgentId,
          companyId,
          name: "CTO",
          role: opts.ctoRole ?? "cto",
          status: "active",
          adapterType: "claude_k8s",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        },
      ]);

      const blockerId = randomUUID();
      const blockedIssueId = randomUUID();
      await db.insert(issues).values([
        { id: blockerId, companyId, title: "Recovery", status: "done", priority: "critical" },
        {
          id: blockedIssueId,
          companyId,
          title: "Source under hold",
          status: "blocked",
          priority: "critical",
          assigneeAgentId,
        },
      ]);
      await svc.update(blockedIssueId, { blockedByIssueIds: [blockerId] });

      return { companyId, ctoAgentId, assigneeAgentId, blockerId, blockedIssueId };
    }

    async function insertComment(opts: {
      companyId: string;
      issueId: string;
      authorAgentId: string | null;
      body: string;
      createdAt: Date;
    }) {
      await db.insert(issueComments).values({
        id: randomUUID(),
        companyId: opts.companyId,
        issueId: opts.issueId,
        authorAgentId: opts.authorAgentId,
        body: opts.body,
        createdAt: opts.createdAt,
        updatedAt: opts.createdAt,
      });
    }

    it("suppresses the wake when an executive `do not retry before <future ts>` hold is active (strict ISO)", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.ctoAgentId,
        body: `Pausing — do not retry before ${future}.`,
        createdAt: new Date(),
      });

      await expect(svc.listWakeableBlockedDependents(ctx.blockerId)).resolves.toEqual([]);

      const after = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, ctx.blockedIssueId))
        .then((rows) => rows[0]);
      expect(after?.status).toBe("blocked");
    });

    it("suppresses the wake for the loose `YYYY-MM-DD HH:MM UTC` form too", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
      const yyyy = future.getUTCFullYear();
      const mm = String(future.getUTCMonth() + 1).padStart(2, "0");
      const dd = String(future.getUTCDate()).padStart(2, "0");
      const hh = String(future.getUTCHours()).padStart(2, "0");
      const minute = String(future.getUTCMinutes()).padStart(2, "0");
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.ctoAgentId,
        body: `Hold this — do not retry before ${yyyy}-${mm}-${dd} ${hh}:${minute} UTC.`,
        createdAt: new Date(),
      });

      await expect(svc.listWakeableBlockedDependents(ctx.blockerId)).resolves.toEqual([]);
    });

    it("does NOT suppress when the executive hold timestamp is in the past", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.ctoAgentId,
        body: `Hold expired — do not retry before ${past}.`,
        createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      });

      await expect(svc.listWakeableBlockedDependents(ctx.blockerId)).resolves.toEqual([
        expect.objectContaining({
          id: ctx.blockedIssueId,
          assigneeAgentId: ctx.assigneeAgentId,
        }),
      ]);
    });

    it("does NOT suppress when the hold marker is from a non-executive author", async () => {
      const ctx = await setupBlockedDependentWithExecutive({ ctoRole: "engineer" });
      const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.ctoAgentId,
        body: `Trying to hold — do not retry before ${future}.`,
        createdAt: new Date(),
      });

      await expect(svc.listWakeableBlockedDependents(ctx.blockerId)).resolves.toEqual([
        expect.objectContaining({
          id: ctx.blockedIssueId,
          assigneeAgentId: ctx.assigneeAgentId,
        }),
      ]);
    });

    it("does NOT suppress when there is no hold marker at all", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.ctoAgentId,
        body: "Just a status update from the CTO, no hold marker here.",
        createdAt: new Date(),
      });

      await expect(svc.listWakeableBlockedDependents(ctx.blockerId)).resolves.toEqual([
        expect.objectContaining({
          id: ctx.blockedIssueId,
          assigneeAgentId: ctx.assigneeAgentId,
        }),
      ]);
    });

    it("suppresses the wake when the latest agent comment asks the user to pick an option", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.assigneeAgentId,
        body: "Please pick an option before work resumes.",
        createdAt: new Date(),
      });

      await expect(svc.listWakeableBlockedDependents(ctx.blockerId)).resolves.toEqual([]);
    });

    it("uses the newest matching executive comment when multiple holds are present", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      const oldFuture = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      const newPast = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.ctoAgentId,
        body: `Initial hold — do not retry before ${oldFuture}.`,
        createdAt: new Date(Date.now() - 60 * 60 * 1000),
      });
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.ctoAgentId,
        body: `Override — do not retry before ${newPast}.`,
        createdAt: new Date(),
      });

      await expect(svc.listWakeableBlockedDependents(ctx.blockerId)).resolves.toEqual([
        expect.objectContaining({
          id: ctx.blockedIssueId,
          assigneeAgentId: ctx.assigneeAgentId,
        }),
      ]);
    });
  });

  // BLO-30445. `listBlockedIssueAutoResumeSuppressions` gates the blocker-resolved wake as
  // well as the reconciler flip, so adding `external_wait` to it decides a second question
  // the ticket never asked: what happens to a row carrying BOTH a real blocker edge and a
  // declaration, when that blocker closes. The intended answer is that the declared park
  // OUTLIVES its structural blocker — the human gate is still live, and resuming on the
  // blocker alone would drain a park that is still genuinely waiting. That is the same
  // semantic BLO-3496 already established for executive holds one describe block up (see
  // the comment at the `resolved_blocker_sweep` call site); `external_wait` only joins it.
  //
  // The consequence is deliberate and worth stating plainly: such a row keeps `status`
  // `blocked` with zero unresolved blockers and NO wake path. `isDeadEndBlocked` also
  // declines to flag it, so the blocked inbox — which surfaces it as `external_wait` with
  // the declared owner and action — is its only surface. That is the documented contract
  // for a human-only gate (it does not move on a timer), not an oversight; the cost is that
  // a STALE declaration nobody removed parks the row just as effectively as a live one.
  // Removing the two lines when the gate clears is the declaring agent's job.
  describe("blocked auto-resume external wait suppression (BLO-30445)", () => {
    it("suppresses all three non-reconciler auto-resume callers for a declared external wait, but not for its undeclared twin", async () => {
      const companyId = randomUUID();
      const assigneeAgentId = randomUUID();
      await db.insert(companies).values({
        id: companyId,
        defaultResponsibleUserId: "responsible-user",
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(agents).values({
        id: assigneeAgentId,
        companyId,
        name: "CodexCoder",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });

      // One blocker, two dependents differing ONLY in the declaration. Both are evaluated
      // in the same `listWakeableBlockedDependents` call, so "the declared row is absent"
      // cannot be confused with "the wake did not fire at all" — the same matched-pair
      // shape as the reconciler test.
      const blockerId = randomUUID();
      const declaredId = randomUUID();
      const controlId = randomUUID();
      await db.insert(issues).values([
        { id: blockerId, companyId, title: "Blocker", status: "done", priority: "medium" },
        {
          id: declaredId,
          companyId,
          title: "Declared external wait",
          status: "blocked",
          priority: "medium",
          assigneeAgentId,
          description: [
            "Waiting on the ruleset change.",
            "external owner: kkroo",
            "external action: approve the onprem-k8s ruleset change",
          ].join("\n"),
        },
        {
          id: controlId,
          companyId,
          title: "Undeclared twin",
          status: "blocked",
          priority: "medium",
          assigneeAgentId,
          // Same gate, named in prose only — the documented non-match.
          description: "Waiting on kkroo to approve the onprem-k8s ruleset change.",
        },
      ]);
      await svc.update(declaredId, { blockedByIssueIds: [blockerId] });
      await svc.update(controlId, { blockedByIssueIds: [blockerId] });

      await expect(svc.listWakeableBlockedDependents(blockerId)).resolves.toEqual([
        expect.objectContaining({ id: controlId, assigneeAgentId }),
      ]);

      // Second caller: the periodic resolved-blocker sweep. Read-only like the wake, and a
      // pure pass-through to the same suppression map, so the fixture above covers it as-is.
      await expect(
        svc.listResolvedBlockerDependentsToSweep(companyId, {
          minBlockerResolvedAge: { milliseconds: 0 },
        }),
      ).resolves.toEqual([expect.objectContaining({ id: controlId, assigneeAgentId })]);

      // Third caller, and the only one of the three that MUTATES `status`. It is unreachable
      // from `svc` — `recomputeBlockedIssuesStatusIfReady` is called only from the route
      // layer — so it has to be invoked directly or the flip is never exercised at all. Run
      // it last: it drains the control, which would then drop out of the two reads above.
      await expect(
        recomputeBlockedIssuesStatusIfReady(db, companyId, [declaredId, controlId], {
          triggerPath: "eager_status_recompute",
        }),
      ).resolves.toEqual([controlId]);

      const statusesAfter = await db
        .select({ id: issues.id, status: issues.status })
        .from(issues)
        .where(inArray(issues.id, [declaredId, controlId]));
      expect(new Map(statusesAfter.map((row) => [row.id, row.status]))).toEqual(
        new Map([
          [declaredId, "blocked"],
          [controlId, "todo"],
        ]),
      );
    });

    it("resumes the wake once the declaration is removed", async () => {
      const companyId = randomUUID();
      const assigneeAgentId = randomUUID();
      await db.insert(companies).values({
        id: companyId,
        defaultResponsibleUserId: "responsible-user",
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(agents).values({
        id: assigneeAgentId,
        companyId,
        name: "CodexCoder",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });

      const blockerId = randomUUID();
      const declaredId = randomUUID();
      await db.insert(issues).values([
        { id: blockerId, companyId, title: "Blocker", status: "done", priority: "medium" },
        {
          id: declaredId,
          companyId,
          title: "Declared external wait",
          status: "blocked",
          priority: "medium",
          assigneeAgentId,
          description: [
            "external owner: kkroo",
            "external action: approve the onprem-k8s ruleset change",
          ].join("\n"),
        },
      ]);
      await svc.update(declaredId, { blockedByIssueIds: [blockerId] });

      await expect(svc.listWakeableBlockedDependents(blockerId)).resolves.toEqual([]);

      // Clearing the declaration is the declaring agent's exit from the park, so it must
      // put the row straight back on the wake path — otherwise the park is a one-way door.
      await db
        .update(issues)
        .set({ description: "Gate cleared; resuming." })
        .where(eq(issues.id, declaredId));

      await expect(svc.listWakeableBlockedDependents(blockerId)).resolves.toEqual([
        expect.objectContaining({ id: declaredId, assigneeAgentId }),
      ]);
    });
  });

  describe("listResolvedBlockerDependentsToSweep executive hold suppression (BLO-3496)", () => {
    async function setupBlockedDependentWithExecutive(opts: {
      ctoRole?: string;
    } = {}) {
      const companyId = randomUUID();
      const assigneeAgentId = randomUUID();
      const ctoAgentId = randomUUID();
      await db.insert(companies).values({
        id: companyId,
        defaultResponsibleUserId: "responsible-user",
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(agents).values([
        {
          id: assigneeAgentId,
          companyId,
          name: "CodexCoder",
          role: "engineer",
          status: "active",
          adapterType: "codex_local",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        },
        {
          id: ctoAgentId,
          companyId,
          name: "CTO",
          role: opts.ctoRole ?? "cto",
          status: "active",
          adapterType: "claude_k8s",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        },
      ]);

      const blockerId = randomUUID();
      const blockedIssueId = randomUUID();
      await db.insert(issues).values([
        { id: blockerId, companyId, title: "Recovery", status: "done", priority: "critical" },
        {
          id: blockedIssueId,
          companyId,
          title: "Source under hold",
          status: "blocked",
          priority: "critical",
          assigneeAgentId,
        },
      ]);
      await svc.update(blockedIssueId, { blockedByIssueIds: [blockerId] });

      return { companyId, ctoAgentId, assigneeAgentId, blockerId, blockedIssueId };
    }

    async function insertComment(opts: {
      companyId: string;
      issueId: string;
      authorAgentId: string | null;
      body: string;
      createdAt: Date;
    }) {
      await db.insert(issueComments).values({
        id: randomUUID(),
        companyId: opts.companyId,
        issueId: opts.issueId,
        authorAgentId: opts.authorAgentId,
        body: opts.body,
        createdAt: opts.createdAt,
        updatedAt: opts.createdAt,
      });
    }

    const sweepOpts = { minBlockerResolvedAge: { milliseconds: 0 } } as const;

    it("suppresses the sweep when an executive `do not retry before <future ts>` hold is active (strict ISO)", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.ctoAgentId,
        body: `Pausing — do not retry before ${future}.`,
        createdAt: new Date(),
      });

      await expect(svc.listResolvedBlockerDependentsToSweep(ctx.companyId, sweepOpts)).resolves.toEqual([]);

      const after = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, ctx.blockedIssueId))
        .then((rows) => rows[0]);
      expect(after?.status).toBe("blocked");
    });

    it("suppresses the sweep for the loose `YYYY-MM-DD HH:MM UTC` form too", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
      const yyyy = future.getUTCFullYear();
      const mm = String(future.getUTCMonth() + 1).padStart(2, "0");
      const dd = String(future.getUTCDate()).padStart(2, "0");
      const hh = String(future.getUTCHours()).padStart(2, "0");
      const minute = String(future.getUTCMinutes()).padStart(2, "0");
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.ctoAgentId,
        body: `Hold this — do not retry before ${yyyy}-${mm}-${dd} ${hh}:${minute} UTC.`,
        createdAt: new Date(),
      });

      await expect(svc.listResolvedBlockerDependentsToSweep(ctx.companyId, sweepOpts)).resolves.toEqual([]);
    });

    it("does NOT suppress the sweep when the executive hold timestamp is in the past", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.ctoAgentId,
        body: `Hold expired — do not retry before ${past}.`,
        createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      });

      await expect(svc.listResolvedBlockerDependentsToSweep(ctx.companyId, sweepOpts)).resolves.toEqual([
        expect.objectContaining({
          id: ctx.blockedIssueId,
          assigneeAgentId: ctx.assigneeAgentId,
        }),
      ]);
    });

    it("does NOT suppress the sweep when the hold marker is from a non-executive author", async () => {
      const ctx = await setupBlockedDependentWithExecutive({ ctoRole: "engineer" });
      const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.ctoAgentId,
        body: `Trying to hold — do not retry before ${future}.`,
        createdAt: new Date(),
      });

      await expect(svc.listResolvedBlockerDependentsToSweep(ctx.companyId, sweepOpts)).resolves.toEqual([
        expect.objectContaining({
          id: ctx.blockedIssueId,
          assigneeAgentId: ctx.assigneeAgentId,
        }),
      ]);
    });

    it("does NOT suppress the sweep when there is no hold marker at all", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.ctoAgentId,
        body: "Just a status update from the CTO, no hold marker here.",
        createdAt: new Date(),
      });

      await expect(svc.listResolvedBlockerDependentsToSweep(ctx.companyId, sweepOpts)).resolves.toEqual([
        expect.objectContaining({
          id: ctx.blockedIssueId,
          assigneeAgentId: ctx.assigneeAgentId,
        }),
      ]);
    });

    it("suppresses the sweep when the latest agent comment asks the user to pick an option", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.assigneeAgentId,
        body: "Please pick an option before work resumes.",
        createdAt: new Date(),
      });

      await expect(svc.listResolvedBlockerDependentsToSweep(ctx.companyId, sweepOpts)).resolves.toEqual([]);
    });

    it("does not treat BLO-18012's completed-work status report as awaiting user input", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.assigneeAgentId,
        body: "**CTO — bookkeeping confirmed, sequencing respected, one new live finding**\n\n**Attempted:** Verified BLO-18012 state per CEO's 17:34/17:37 comments before doing any further work.\n\n**Found:** State is exactly as CEO described — `in_progress`, workspace-bound (`projectId 584f37b3`, `executionWorkspaceId 575c743b`, shared_workspace/project_primary), and this very run (`8ef4da9d-da05-48f4-ad79-bc68215d6b6f`, locked 17:39:53Z) is executing cleanly in that workspace — no exit-128, confirming the BLO-18147 workspace-binding fix continues to hold for this issue specifically.\n\nNew finding while checking the shared checkout at `/paperclip/.../584f37b3.../paperclip` (same physical directory BLO-18147's live run 378f95f7 is also using): `git status` briefly showed **661 tracked files deleted from the working tree** (confirmed 3 samples missing from disk: `DESIGN.md`, `.github/workflows/release-verify.yml`, `packages/shared/src/types/tool-access.ts`), while the git index matched HEAD (nothing staged — no destructive-commit risk materialized). A concurrent `find`/`du` timed out at 2 min. ~90s later, re-checking: the files were back on disk and `git status` was clean. Transient, self-resolving, CephFS-backed PVC at 83% (850G/1.0T). Posted as evidence to [BLO-18147](https://paperclip.blockcast.net/BLO/issues/BLO-18147) since it's live corroboration for the storage-stress hypothesis there and for BLO-17793.\n\n**Next:** No further action needed on BLO-18012 itself this run — respecting the sequencing instruction (behind BLO-18141, BLO-18140, BLO-18147). Picking up BLO-18141 next per that stated order.",
        createdAt: new Date(),
      });

      await expect(svc.listResolvedBlockerDependentsToSweep(ctx.companyId, sweepOpts)).resolves.toEqual([
        expect.objectContaining({
          id: ctx.blockedIssueId,
          assigneeAgentId: ctx.assigneeAgentId,
        }),
      ]);
    });

    it("uses the newest matching executive comment when multiple holds are present", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      const oldFuture = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      const newPast = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.ctoAgentId,
        body: `Initial hold — do not retry before ${oldFuture}.`,
        createdAt: new Date(Date.now() - 60 * 60 * 1000),
      });
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.ctoAgentId,
        body: `Override — do not retry before ${newPast}.`,
        createdAt: new Date(),
      });

      await expect(svc.listResolvedBlockerDependentsToSweep(ctx.companyId, sweepOpts)).resolves.toEqual([
        expect.objectContaining({
          id: ctx.blockedIssueId,
          assigneeAgentId: ctx.assigneeAgentId,
        }),
      ]);
    });

    it("suppresses the sweep when the dependent has a pending request confirmation", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, ctx.blockedIssueId));
      await db.insert(issueThreadInteractions).values({
        id: randomUUID(),
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        kind: "request_confirmation",
        status: "pending",
        payload: { version: 1, prompt: "Confirm to proceed" },
      });

      await expect(svc.listResolvedBlockerDependentsToSweep(ctx.companyId, sweepOpts)).resolves.toEqual([]);
    });

    it("suppresses the sweep for in_review dependents even without a pending interaction", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, ctx.blockedIssueId));

      await expect(svc.listResolvedBlockerDependentsToSweep(ctx.companyId, sweepOpts)).resolves.toEqual([]);
    });

    it("suppresses the sweep when the dependent has a pending linked approval", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, ctx.blockedIssueId));
      const approvalId = randomUUID();
      await db.insert(approvals).values({
        id: approvalId,
        companyId: ctx.companyId,
        type: "issue_review",
        status: "pending",
        payload: {},
      });
      await db.insert(issueApprovals).values({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        approvalId,
      });

      await expect(svc.listResolvedBlockerDependentsToSweep(ctx.companyId, sweepOpts)).resolves.toEqual([]);
    });

    it("does NOT suppress the sweep for non-blocked candidates (todo/in_progress) regardless of hold marker", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      // Flip dependent to `todo`; an exec hold on a non-blocked candidate is meaningless to this sweep.
      await db.update(issues).set({ status: "todo" }).where(eq(issues.id, ctx.blockedIssueId));
      const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      await insertComment({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        authorAgentId: ctx.ctoAgentId,
        body: `Hold marker — do not retry before ${future}.`,
        createdAt: new Date(),
      });

      await expect(svc.listResolvedBlockerDependentsToSweep(ctx.companyId, sweepOpts)).resolves.toEqual([
        expect.objectContaining({
          id: ctx.blockedIssueId,
          assigneeAgentId: ctx.assigneeAgentId,
        }),
      ]);
    });

    it("suppresses the sweep while a blocked issue has a pending request_confirmation", async () => {
      const ctx = await setupBlockedDependentWithExecutive();
      await db.insert(issueThreadInteractions).values({
        companyId: ctx.companyId,
        issueId: ctx.blockedIssueId,
        kind: "request_confirmation",
        status: "pending",
        continuationPolicy: "none",
        createdByAgentId: ctx.assigneeAgentId,
        payload: {
          version: 1,
          prompt: "Wait for human PR review?",
          target: {
            type: "custom",
            key: "github-pr-review",
            label: "PR review",
            href: "https://github.com/Blockcast/paperclip/pull/188",
          },
        },
      });

      await expect(svc.listResolvedBlockerDependentsToSweep(ctx.companyId, sweepOpts)).resolves.toEqual([]);
    });
  });

  it("does not sweep-wake a dependent whose sole blocker is done-but-unfinalized, and counts sweep_finalize_gated (BLO-13577)", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "QA",
      role: "qa",
      status: "active",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Sweep finalize-gate project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Sweep finalize-gate workspace",
      sourceType: "local_path",
      visibility: "default",
      isPrimary: true,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Sweep finalize-gate exec workspace",
      status: "active",
      providerType: "git_worktree",
    });

    const blockerId = randomUUID();
    const dependentId = randomUUID();
    await db.insert(issues).values([
      {
        id: blockerId,
        companyId,
        projectId,
        title: "Predecessor",
        status: "done",
        priority: "medium",
        executionWorkspaceId,
        completedAt: new Date("2026-07-05T00:00:00.000Z"),
      },
      {
        id: dependentId,
        companyId,
        projectId,
        title: "Dependent",
        status: "blocked",
        priority: "medium",
        assigneeAgentId,
      },
    ]);
    await svc.update(dependentId, { blockedByIssueIds: [blockerId] });

    // The done blocker's workspace touched the finalize barrier but hasn't
    // recorded a successful workspace_finalize yet — same setup as the
    // fast-path test above, but exercised through the sweep this time.
    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      phase: "worktree_prepare",
      status: "succeeded",
      startedAt: new Date("2026-07-05T00:00:00.000Z"),
    });

    resetBlockerResolvedWakeMetrics();
    await expect(
      svc.listResolvedBlockerDependentsToSweep(companyId, { minBlockerResolvedAge: { milliseconds: 0 } }),
    ).resolves.toEqual([]);
    expect(getBlockerResolvedWakeMetric("sweep_finalize_gated")).toBe(1);

    // Once workspace_finalize succeeds, the sweep must surface the dependent.
    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      phase: "workspace_finalize",
      status: "succeeded",
      startedAt: new Date("2026-07-05T00:05:00.000Z"),
    });

    await expect(
      svc.listResolvedBlockerDependentsToSweep(companyId, { minBlockerResolvedAge: { milliseconds: 0 } }),
    ).resolves.toEqual([
      expect.objectContaining({
        id: dependentId,
        assigneeAgentId,
        blockerIssueIds: [blockerId],
      }),
    ]);
  });

  it("does NOT count/log sweep_finalize_gated when a dependent also has a wholly-unresolved blocker (Ally review on #602, BLO-13577)", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "QA",
      role: "qa",
      status: "active",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Sweep mixed-blocker project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Sweep mixed-blocker workspace",
      sourceType: "local_path",
      visibility: "default",
      isPrimary: true,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Sweep mixed-blocker exec workspace",
      status: "active",
      providerType: "git_worktree",
    });

    const finalizePendingBlockerId = randomUUID();
    const unresolvedBlockerId = randomUUID();
    const dependentId = randomUUID();
    await db.insert(issues).values([
      {
        id: finalizePendingBlockerId,
        companyId,
        projectId,
        title: "Done blocker awaiting finalize",
        status: "done",
        priority: "medium",
        executionWorkspaceId,
        completedAt: new Date("2026-07-05T00:00:00.000Z"),
      },
      {
        id: unresolvedBlockerId,
        companyId,
        projectId,
        title: "Wholly unresolved blocker",
        status: "in_progress",
        priority: "medium",
      },
      {
        id: dependentId,
        companyId,
        projectId,
        title: "Dependent with mixed blockers",
        status: "blocked",
        priority: "medium",
        assigneeAgentId,
      },
    ]);
    await svc.update(dependentId, {
      blockedByIssueIds: [finalizePendingBlockerId, unresolvedBlockerId],
    });

    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      phase: "worktree_prepare",
      status: "succeeded",
      startedAt: new Date("2026-07-05T00:00:00.000Z"),
    });

    // The dependent's other blocker isn't `done` at all, so the naive
    // "all blockers done by status" prefilter must exclude it before it ever
    // reaches the per-company readiness re-check — it must not be counted as
    // sweep_finalize_gated (the finalize barrier isn't the sole reason it's
    // stuck) nor as sweep_unresolved_gated (it never reaches that check).
    resetBlockerResolvedWakeMetrics();
    await expect(
      svc.listResolvedBlockerDependentsToSweep(companyId, { minBlockerResolvedAge: { milliseconds: 0 } }),
    ).resolves.toEqual([]);
    expect(getBlockerResolvedWakeMetric("sweep_finalize_gated")).toBe(0);
    expect(getBlockerResolvedWakeMetric("sweep_unresolved_gated")).toBe(0);
  });

  it("stops scanning once `limit` is reached and does not over-count sweep_finalize_gated past it (Ally review on #602, BLO-13577)", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const readyExecutionWorkspaceId = randomUUID();
    const gatedExecutionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "QA",
      role: "qa",
      status: "active",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Sweep limit project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Sweep limit workspace",
      sourceType: "local_path",
      visibility: "default",
      isPrimary: true,
    });
    await db.insert(executionWorkspaces).values([
      {
        id: readyExecutionWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Ready exec workspace",
        status: "active",
        providerType: "git_worktree",
      },
      {
        id: gatedExecutionWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Gated exec workspace",
        status: "active",
        providerType: "git_worktree",
      },
    ]);

    // Insertion (and, absent an ORDER BY on the candidate scan, observed scan)
    // order matters here: the ready dependent comes first so a fixed
    // implementation fills `limit` and stops before ever reaching the gated
    // dependents that follow it. The pre-fix code processed the whole company
    // regardless of `limit`, so it would have counted both gated dependents
    // (sweep_finalize_gated === 2) even though only 1 result was ever needed.
    const readyBlockerId = randomUUID();
    const readyDependentId = randomUUID();
    const gatedBlockerId = randomUUID();
    const gatedDependentId1 = randomUUID();
    const gatedDependentId2 = randomUUID();
    await db.insert(issues).values([
      {
        id: readyBlockerId,
        companyId,
        projectId,
        title: "Ready predecessor",
        status: "done",
        priority: "medium",
        executionWorkspaceId: readyExecutionWorkspaceId,
        completedAt: new Date("2026-07-05T00:00:00.000Z"),
      },
      {
        id: readyDependentId,
        companyId,
        projectId,
        title: "Ready dependent",
        status: "blocked",
        priority: "medium",
        assigneeAgentId,
      },
      {
        id: gatedBlockerId,
        companyId,
        projectId,
        title: "Gated predecessor",
        status: "done",
        priority: "medium",
        executionWorkspaceId: gatedExecutionWorkspaceId,
        completedAt: new Date("2026-07-05T00:00:00.000Z"),
      },
      {
        id: gatedDependentId1,
        companyId,
        projectId,
        title: "Gated dependent 1",
        status: "blocked",
        priority: "medium",
        assigneeAgentId,
      },
      {
        id: gatedDependentId2,
        companyId,
        projectId,
        title: "Gated dependent 2",
        status: "blocked",
        priority: "medium",
        assigneeAgentId,
      },
    ]);
    await svc.update(readyDependentId, { blockedByIssueIds: [readyBlockerId] });
    await svc.update(gatedDependentId1, { blockedByIssueIds: [gatedBlockerId] });
    await svc.update(gatedDependentId2, { blockedByIssueIds: [gatedBlockerId] });

    // Ready blocker's workspace fully finalized; gated blocker's workspace
    // only reached worktree_prepare (finalize barrier still open).
    await db.insert(workspaceOperations).values([
      {
        companyId,
        executionWorkspaceId: readyExecutionWorkspaceId,
        phase: "worktree_prepare",
        status: "succeeded",
        startedAt: new Date("2026-07-05T00:00:00.000Z"),
      },
      {
        companyId,
        executionWorkspaceId: readyExecutionWorkspaceId,
        phase: "workspace_finalize",
        status: "succeeded",
        startedAt: new Date("2026-07-05T00:01:00.000Z"),
      },
      {
        companyId,
        executionWorkspaceId: gatedExecutionWorkspaceId,
        phase: "worktree_prepare",
        status: "succeeded",
        startedAt: new Date("2026-07-05T00:00:00.000Z"),
      },
    ]);

    resetBlockerResolvedWakeMetrics();
    const results = await svc.listResolvedBlockerDependentsToSweep(companyId, {
      limit: 1,
      minBlockerResolvedAge: { milliseconds: 0 },
    });
    expect(results).toEqual([
      expect.objectContaining({ id: readyDependentId, assigneeAgentId }),
    ]);
    expect(getBlockerResolvedWakeMetric("sweep_finalize_gated")).toBe(0);
  });

  it("gates dependents on the workspace-finalize barrier when a done blocker's execution workspace has not synced back", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "QA",
      role: "qa",
      status: "active",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Shared workspace project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Shared workspace",
      sourceType: "local_path",
      visibility: "default",
      isPrimary: true,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Shared exec workspace",
      status: "active",
      providerType: "git_worktree",
    });

    const blockerId = randomUUID();
    const dependentId = randomUUID();
    await db.insert(issues).values([
      {
        id: blockerId,
        companyId,
        projectId,
        title: "Predecessor",
        status: "done",
        priority: "medium",
        executionWorkspaceId,
      },
      {
        id: dependentId,
        companyId,
        projectId,
        title: "Dependent",
        status: "blocked",
        priority: "medium",
        assigneeAgentId,
      },
    ]);
    await svc.update(dependentId, { blockedByIssueIds: [blockerId] });

    // A run touched the workspace (prepare phase) but has not yet recorded
    // workspace_finalize, so the dependent must not wake.
    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      phase: "worktree_prepare",
      status: "succeeded",
      startedAt: new Date("2026-05-23T22:00:00.000Z"),
    });

    // BLO-13250 (2026-07-05 recurrence): the readiness gate must count and log
    // this exclusion, not just silently return an empty candidate list — an
    // empty result and a genuinely-caught-up dependent were indistinguishable
    // before this counter existed.
    resetBlockerResolvedWakeMetrics();
    expect(await svc.listWakeableBlockedDependents(blockerId)).toEqual([]);
    expect(getBlockerResolvedWakeMetric("fast_path_finalize_gated")).toBe(1);
    await expect(svc.getDependencyReadiness(dependentId)).resolves.toMatchObject({
      isDependencyReady: false,
      pendingFinalizeBlockerIssueIds: [blockerId],
      unresolvedBlockerIssueIds: [blockerId],
    });

    // A failed finalize must keep the gate closed.
    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      phase: "workspace_finalize",
      status: "failed",
      startedAt: new Date("2026-05-23T22:05:00.000Z"),
    });
    expect(await svc.listWakeableBlockedDependents(blockerId)).toEqual([]);

    // Once a workspace_finalize succeeded row lands after the failed one, the
    // gate opens and the dependent is wakeable.
    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      phase: "workspace_finalize",
      status: "succeeded",
      startedAt: new Date("2026-05-23T22:10:00.000Z"),
    });

    await expect(svc.listWakeableBlockedDependents(blockerId)).resolves.toEqual([
      expect.objectContaining({
        id: dependentId,
        assigneeAgentId,
        blockerIssueIds: [blockerId],
      }),
    ]);
    await expect(svc.getDependencyReadiness(dependentId)).resolves.toMatchObject({
      isDependencyReady: true,
      pendingFinalizeBlockerIssueIds: [],
      unresolvedBlockerIssueIds: [],
    });
  });

  // PEN-3304: "the owing run is over" has exactly one definition in this
  // codebase -- `TERMINAL_HEARTBEAT_RUN_STATUSES`, the set that decides a run
  // has released the issue execution lock -- and the release above must agree
  // with it. The first cut of this fix reached for `agent-scorecards.ts`'s
  // 4-element `TERMINAL_RUN_STATUSES` instead. That list answers a different
  // question ("did the agent fail?", for a failure-rate denominator) and omits
  // `interrupted`, `error` and `adapter_failed`, so the barrier stayed
  // permanently shut on three of the seven ways a run can die -- precisely the
  // run-death paths that record no finalize row. It shipped green because this
  // suite only ever drove `running -> failed`.
  //
  // So the table is DERIVED from the constant, not transcribed from it: an
  // eighth terminal status extends this test automatically rather than
  // silently reopening the gap. `issue-execution-lock.ts` exists because this
  // same notion had already been open-coded as three literal arrays that drifted
  // apart; a fourth definition site is the defect, not the fix.
  const seedFinalizeBarrierFixture = async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const owingRunId = randomUUID();
    const blockerId = randomUUID();
    const dependentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "QA",
      role: "qa",
      status: "active",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Shared workspace project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Shared workspace",
      sourceType: "local_path",
      visibility: "default",
      isPrimary: true,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Shared exec workspace",
      status: "active",
      providerType: "local_fs",
    });
    await db.insert(issues).values([
      {
        id: blockerId,
        companyId,
        projectId,
        title: "Predecessor",
        status: "done",
        priority: "medium",
        executionWorkspaceId,
      },
      {
        id: dependentId,
        companyId,
        projectId,
        title: "Dependent",
        status: "blocked",
        priority: "medium",
        assigneeAgentId,
      },
    ]);
    await svc.update(dependentId, { blockedByIssueIds: [blockerId] });

    // The shape measured on PEN-2969: the finalize was attempted and FAILED
    // ("External runtime reservation no longer owns execution for run ..."),
    // so the barrier's own retry story -- "a subsequent finalize wake will
    // re-evaluate readiness" -- had nothing left to fire it.
    await db.insert(heartbeatRuns).values({
      id: owingRunId,
      companyId,
      agentId: assigneeAgentId,
      status: "running",
      invocationSource: "automation",
    });
    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      heartbeatRunId: owingRunId,
      issueId: blockerId,
      phase: "workspace_finalize",
      status: "failed",
      startedAt: new Date("2026-09-06T02:27:34.412Z"),
    });

    return { assigneeAgentId, blockerId, dependentId, owingRunId };
  };

  it.each(TERMINAL_HEARTBEAT_RUN_STATUS_VALUES)(
    "releases the workspace-finalize barrier once the run that owed the finalize is `%s` (PEN-3255, PEN-3304)",
    async (terminalStatus) => {
      const { assigneeAgentId, blockerId, dependentId, owingRunId } = await seedFinalizeBarrierFixture();

      // While that run is still alive the gate must stay closed -- it may yet
      // record a succeeded finalize. This is the positive control for the
      // release below: without it, a test that only asserts the release could
      // pass against a gate that had been removed outright.
      await expect(svc.getDependencyReadiness(dependentId)).resolves.toMatchObject({
        isDependencyReady: false,
        pendingFinalizeBlockerIssueIds: [blockerId],
        unresolvedBlockerIssueIds: [blockerId],
      });
      expect(await svc.listWakeableBlockedDependents(blockerId)).toEqual([]);

      // Once the owing run reaches a terminal status no finalize can ever
      // arrive. Before PEN-3255 the dependent stayed gated forever here, which
      // refused both checkout and every `status=in_progress` write on three
      // issues for nine days after their blocker closed.
      //
      // Note `error` and `adapter_failed` are absent from the `HeartbeatRunStatus`
      // union but are observed in the column, which is text -- that gap is the
      // whole reason the canonical set is a superset of it.
      await db
        .update(heartbeatRuns)
        .set({ status: terminalStatus, finishedAt: new Date("2026-09-06T02:25:58.824Z") })
        .where(eq(heartbeatRuns.id, owingRunId));

      await expect(svc.getDependencyReadiness(dependentId)).resolves.toMatchObject({
        isDependencyReady: true,
        pendingFinalizeBlockerIssueIds: [],
        unresolvedBlockerIssueIds: [],
      });
      await expect(svc.listWakeableBlockedDependents(blockerId)).resolves.toEqual([
        expect.objectContaining({ id: dependentId, assigneeAgentId, blockerIssueIds: [blockerId] }),
      ]);
    },
  );

  // The complement, so the release cannot widen into "always release": a run
  // that still holds the issue execution lock may yet deliver the finalize, and
  // `scheduled_retry` is the one that reads most like a dead run while being
  // resumable -- the retry ladder parks a run there with the issue's lock
  // columns still pointed at it.
  it.each(ISSUE_EXECUTION_LOCK_HOLDING_RUN_STATUSES)(
    "keeps the workspace-finalize barrier closed while the owing run is `%s` (PEN-3304)",
    async (holdingStatus) => {
      const { blockerId, dependentId, owingRunId } = await seedFinalizeBarrierFixture();

      await db
        .update(heartbeatRuns)
        .set({ status: holdingStatus })
        .where(eq(heartbeatRuns.id, owingRunId));

      await expect(svc.getDependencyReadiness(dependentId)).resolves.toMatchObject({
        isDependencyReady: false,
        pendingFinalizeBlockerIssueIds: [blockerId],
        unresolvedBlockerIssueIds: [blockerId],
      });
      expect(await svc.listWakeableBlockedDependents(blockerId)).toEqual([]);
    },
  );

  it("keeps the workspace-finalize barrier closed when the unfinalized operation names no run (PEN-3255)", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "QA",
      role: "qa",
      status: "active",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Shared workspace project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Shared workspace",
      sourceType: "local_path",
      visibility: "default",
      isPrimary: true,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Shared exec workspace",
      status: "active",
      providerType: "git_worktree",
    });

    const blockerId = randomUUID();
    const dependentId = randomUUID();
    await db.insert(issues).values([
      {
        id: blockerId,
        companyId,
        projectId,
        title: "Predecessor",
        status: "done",
        priority: "medium",
        executionWorkspaceId,
      },
      {
        id: dependentId,
        companyId,
        projectId,
        title: "Dependent",
        status: "blocked",
        priority: "medium",
        assigneeAgentId,
      },
    ]);
    await svc.update(dependentId, { blockedByIssueIds: [blockerId] });

    // An operation with no `heartbeat_run_id` carries no evidence either way,
    // so the release must NOT fire: absence of a run row is not proof the work
    // finished. Pinning this keeps the PEN-3255 release narrow -- it is the one
    // case where "nothing can deliver the finalize" and "we cannot tell" look
    // alike, and defaulting it open would drop the barrier for every legacy row.
    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      phase: "worktree_prepare",
      status: "succeeded",
      startedAt: new Date("2026-05-23T22:00:00.000Z"),
    });

    await expect(svc.getDependencyReadiness(dependentId)).resolves.toMatchObject({
      isDependencyReady: false,
      pendingFinalizeBlockerIssueIds: [blockerId],
      unresolvedBlockerIssueIds: [blockerId],
    });
  });

  it("does NOT count/log fast_path_finalize_gated when a dependent also has a wholly-unresolved blocker (Ally review, BLO-13250)", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "QA",
      role: "qa",
      status: "active",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Mixed-blocker project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Mixed-blocker workspace",
      sourceType: "local_path",
      visibility: "default",
      isPrimary: true,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Mixed-blocker exec workspace",
      status: "active",
      providerType: "git_worktree",
    });

    const finalizePendingBlockerId = randomUUID();
    const unresolvedBlockerId = randomUUID();
    const dependentId = randomUUID();
    await db.insert(issues).values([
      {
        id: finalizePendingBlockerId,
        companyId,
        projectId,
        title: "Done blocker awaiting finalize",
        status: "done",
        priority: "medium",
        executionWorkspaceId,
      },
      {
        id: unresolvedBlockerId,
        companyId,
        projectId,
        title: "Wholly unresolved blocker",
        status: "in_progress",
        priority: "medium",
      },
      {
        id: dependentId,
        companyId,
        projectId,
        title: "Dependent with mixed blockers",
        status: "blocked",
        priority: "medium",
        assigneeAgentId,
      },
    ]);
    await svc.update(dependentId, {
      blockedByIssueIds: [finalizePendingBlockerId, unresolvedBlockerId],
    });

    // The done blocker's workspace touched the finalize barrier but hasn't
    // recorded a successful workspace_finalize yet.
    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      phase: "worktree_prepare",
      status: "succeeded",
      startedAt: new Date("2026-07-05T00:00:00.000Z"),
    });

    resetBlockerResolvedWakeMetrics();
    expect(await svc.listWakeableBlockedDependents(finalizePendingBlockerId)).toEqual([]);
    // The dependent is also stuck on a blocker that isn't `done` at all, so
    // the finalize gate is not the sole reason — must not be counted/logged
    // as `fast_path_finalize_gated`.
    expect(getBlockerResolvedWakeMetric("fast_path_finalize_gated")).toBe(0);
    await expect(svc.getDependencyReadiness(dependentId)).resolves.toMatchObject({
      isDependencyReady: false,
      pendingFinalizeBlockerIssueIds: [finalizePendingBlockerId],
      unresolvedBlockerIssueIds: expect.arrayContaining([finalizePendingBlockerId, unresolvedBlockerId]),
    });
  });

  it("keeps dependents blocked on unattributed workspace operations for the blocker workspace", async () => {
    const {
      companyId,
      executionWorkspaceId,
      blockerId,
      dependentId,
    } = await seedSharedWorkspaceDependency();

    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      issueId: null,
      phase: "worktree_prepare",
      status: "succeeded",
      startedAt: new Date("2026-05-23T22:00:00.000Z"),
    });

    await expect(svc.listWakeableBlockedDependents(blockerId)).resolves.toEqual([]);
    await expect(svc.getDependencyReadiness(dependentId)).resolves.toMatchObject({
      isDependencyReady: false,
      pendingFinalizeBlockerIssueIds: [blockerId],
      unresolvedBlockerIssueIds: [blockerId],
    });

    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      issueId: null,
      phase: "workspace_finalize",
      status: "succeeded",
      startedAt: new Date("2026-05-23T22:05:00.000Z"),
    });

    await expect(svc.listWakeableBlockedDependents(blockerId)).resolves.toEqual([
      expect.objectContaining({
        id: dependentId,
        blockerIssueIds: [blockerId],
      }),
    ]);
    await expect(svc.getDependencyReadiness(dependentId)).resolves.toMatchObject({
      isDependencyReady: true,
      pendingFinalizeBlockerIssueIds: [],
      unresolvedBlockerIssueIds: [],
    });
  });

  it("gates dependents on the blocker's own workspace-finalize barrier until sync-back succeeds", async () => {
    const {
      companyId,
      executionWorkspaceId,
      blockerId,
      dependentId,
      assigneeAgentId,
    } = await seedSharedWorkspaceDependency();

    // The blocker touched its workspace but has not yet recorded
    // workspace_finalize — the dependent must NOT wake.
    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      issueId: blockerId,
      phase: "worktree_prepare",
      status: "succeeded",
      startedAt: new Date("2026-05-23T22:00:00.000Z"),
    });

    expect(await svc.listWakeableBlockedDependents(blockerId)).toEqual([]);
    await expect(svc.getDependencyReadiness(dependentId)).resolves.toMatchObject({
      isDependencyReady: false,
      pendingFinalizeBlockerIssueIds: [blockerId],
      unresolvedBlockerIssueIds: [blockerId],
    });

    // A failed finalize must keep the gate closed.
    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      issueId: blockerId,
      phase: "workspace_finalize",
      status: "failed",
      startedAt: new Date("2026-05-23T22:05:00.000Z"),
    });
    expect(await svc.listWakeableBlockedDependents(blockerId)).toEqual([]);

    // Once a workspace_finalize succeeded row lands AFTER the failed one,
    // the gate opens and the dependent is wakeable.
    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      issueId: blockerId,
      phase: "workspace_finalize",
      status: "succeeded",
      startedAt: new Date("2026-05-23T22:10:00.000Z"),
    });
    await db.insert(workspaceOperations).values({
      companyId,
      executionWorkspaceId,
      issueId: null,
      phase: "worktree_prepare",
      status: "succeeded",
      startedAt: new Date("2026-05-23T22:15:00.000Z"),
    });

    await expect(svc.listWakeableBlockedDependents(blockerId)).resolves.toEqual([
      expect.objectContaining({
        id: dependentId,
        assigneeAgentId,
        blockerIssueIds: [blockerId],
      }),
    ]);
    await expect(svc.getDependencyReadiness(dependentId)).resolves.toMatchObject({
      isDependencyReady: true,
      pendingFinalizeBlockerIssueIds: [],
    });
  });

  it("treats blockers with no executionWorkspaceId as not subject to the workspace-finalize barrier", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "QA",
      role: "qa",
      status: "active",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const blockerId = randomUUID();
    const dependentId = randomUUID();
    await db.insert(issues).values([
      // Done blocker with no execution workspace ever attached (e.g. closed manually).
      { id: blockerId, companyId, title: "Manual done blocker", status: "done", priority: "medium" },
      {
        id: dependentId,
        companyId,
        title: "Dependent",
        status: "blocked",
        priority: "medium",
        assigneeAgentId,
      },
    ]);
    await svc.update(dependentId, { blockedByIssueIds: [blockerId] });

    // No executionWorkspaceId → no barrier → dependent should be wakeable.
    await expect(svc.listWakeableBlockedDependents(blockerId)).resolves.toEqual([
      expect.objectContaining({
        id: dependentId,
        assigneeAgentId,
        blockerIssueIds: [blockerId],
      }),
    ]);
  });

  it("reports dependency readiness for blocked issue chains", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const blockerId = randomUUID();
    const blockedId = randomUUID();
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Blocker", status: "todo", priority: "medium" },
      { id: blockedId, companyId, title: "Blocked", status: "todo", priority: "medium" },
    ]);
    await svc.update(blockedId, { blockedByIssueIds: [blockerId] });

    await expect(svc.getDependencyReadiness(blockedId)).resolves.toMatchObject({
      issueId: blockedId,
      blockerIssueIds: [blockerId],
      unresolvedBlockerIssueIds: [blockerId],
      unresolvedBlockerCount: 1,
      allBlockersDone: false,
      isDependencyReady: false,
    });

    await svc.update(blockerId, { status: "done" });

    await expect(svc.getDependencyReadiness(blockedId)).resolves.toMatchObject({
      issueId: blockedId,
      blockerIssueIds: [blockerId],
      unresolvedBlockerIssueIds: [],
      unresolvedBlockerCount: 0,
      allBlockersDone: true,
      isDependencyReady: true,
    });
  });

  it("unblocks a source issue when a liveness escalation recovery issue is marked done", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const sourceIssueId = randomUUID();
    const recoveryIssueId = randomUUID();
    await db.insert(issues).values([
      {
        id: sourceIssueId,
        companyId,
        title: "Source issue",
        status: "blocked",
        priority: "medium",
      },
      {
        id: recoveryIssueId,
        companyId,
        title: "Liveness escalation issue",
        status: "in_progress",
        priority: "high",
        originKind: "harness_liveness_escalation",
        originId: `harness_liveness:${companyId}:${sourceIssueId}:invalid_review_participant:none`,
      },
    ]);

    await svc.update(sourceIssueId, {
      blockedByIssueIds: [recoveryIssueId],
    });
    await expect(svc.getRelationSummaries(sourceIssueId)).resolves.toMatchObject({
      blockedBy: [expect.objectContaining({ id: recoveryIssueId })],
    });

    await svc.update(recoveryIssueId, {
      status: "done",
    });

    await expect(svc.getRelationSummaries(sourceIssueId)).resolves.toMatchObject({
      blockedBy: [],
    });
  });

  it("rejects execution when unresolved blockers remain", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const blockerId = randomUUID();
    const blockedId = randomUUID();
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Blocker", status: "todo", priority: "medium" },
      {
        id: blockedId,
        companyId,
        title: "Blocked",
        status: "todo",
        priority: "medium",
        assigneeAgentId,
      },
    ]);
    await svc.update(blockedId, { blockedByIssueIds: [blockerId] });

    await expect(
      svc.update(blockedId, { status: "in_progress" }),
    ).rejects.toMatchObject({ status: 422 });

    await expect(
      svc.checkout(blockedId, assigneeAgentId, ["todo", "blocked"], null),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("waits for an in-flight blocker insertion before promoting to in_progress", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const blockerId = "00000000-0000-4000-8000-000000000001";
    const blockedId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Concurrent blocker readiness",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "ConcurrentBlockerAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Late blocker", status: "todo", priority: "medium" },
      {
        id: blockedId,
        companyId,
        title: "Stale promotion candidate",
        status: "todo",
        priority: "medium",
        assigneeAgentId,
      },
    ]);

    const blockerLockKey = `paperclip:issue-blockers:${companyId}:${blockedId}`;
    const relationWriterReady = deferred<void>();
    const releaseRelationWriter = deferred<void>();
    const relationUpdate = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${blockerLockKey}, 0))`);
      relationWriterReady.resolve();
      await releaseRelationWriter.promise;
      await svc.update(blockedId, { blockedByIssueIds: [blockerId] }, tx);
    });
    await relationWriterReady.promise;

    const waitForBlockedTransactions = async (expected: number) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const waitingRows = await db.execute(sql<{ count: number }>`
          select count(*)::int as count
          from pg_stat_activity
          where datname = current_database()
            and pid <> pg_backend_pid()
            and wait_event_type = 'Lock'
        `);
        if ((Array.from(waitingRows)[0]?.count ?? 0) >= expected) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`Timed out waiting for ${expected} blocked transactions`);
    };

    const promotion = svc.update(blockedId, { status: "in_progress" });
    // Attached now: promotion can reject while relationUpdate is still being awaited.
    const promotionRejected = expect(promotion).rejects.toMatchObject({ status: 422 });
    try {
      await waitForBlockedTransactions(1);
    } finally {
      releaseRelationWriter.resolve();
    }
    await relationUpdate;
    await promotionRejected;

    const row = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, blockedId))
      .then((rows) => rows[0] ?? null);
    expect(row?.status).toBe("todo");
  });

  it("waits for an in-flight blocker insertion before checkout", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const blockerId = randomUUID();
    const blockedId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Concurrent checkout blocker readiness",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "ConcurrentCheckoutAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Late checkout blocker", status: "todo", priority: "medium" },
      {
        id: blockedId,
        companyId,
        title: "Checkout candidate",
        status: "todo",
        priority: "medium",
        assigneeAgentId,
      },
    ]);

    const blockerLockKey = `paperclip:issue-blockers:${companyId}:${blockedId}`;
    const relationWriterReady = deferred<void>();
    const releaseRelationWriter = deferred<void>();
    const relationUpdate = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${blockerLockKey}, 0))`);
      relationWriterReady.resolve();
      await releaseRelationWriter.promise;
      await svc.update(blockedId, { blockedByIssueIds: [blockerId] }, tx);
    });
    await relationWriterReady.promise;

    const checkout = svc.checkout(blockedId, assigneeAgentId, ["todo"], null);
    // Attached now: checkout can reject while relationUpdate is still being awaited.
    const checkoutRejected = expect(checkout).rejects.toMatchObject({ status: 422 });
    try {
      const deadline = Date.now() + 10_000;
      let checkoutWaitedForRelationWriter = false;
      while (Date.now() < deadline) {
        const waitingRows = await db.execute(sql<{ waiting: boolean }>`
          select exists (
            select 1
            from pg_stat_activity
            where datname = current_database()
              and pid <> pg_backend_pid()
              and wait_event_type = 'Lock'
          ) as waiting
        `);
        if (Array.from(waitingRows)[0]?.waiting) {
          checkoutWaitedForRelationWriter = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(checkoutWaitedForRelationWriter).toBe(true);
    } finally {
      releaseRelationWriter.resolve();
    }

    await relationUpdate;
    await checkoutRejected;
    const row = await db
      .select({ status: issues.status, checkoutRunId: issues.checkoutRunId })
      .from(issues)
      .where(eq(issues.id, blockedId))
      .then((rows) => rows[0] ?? null);
    expect(row).toEqual({ status: "todo", checkoutRunId: null });
  });

  it("waits for an existing blocker status transition before checkout", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const blockerId = "00000000-0000-4000-8000-000000000001";
    const blockedId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Concurrent checkout blocker status",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "ConcurrentCheckoutStatusAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Resolved checkout blocker", status: "done", priority: "medium" },
      {
        id: blockedId,
        companyId,
        title: "Checkout status race candidate",
        status: "todo",
        priority: "medium",
        assigneeAgentId,
      },
    ]);
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerId,
      relatedIssueId: blockedId,
      type: "blocks",
    });

    const blockerUpdateReady = deferred<void>();
    const releaseBlockerUpdate = deferred<void>();
    const blockerUpdate = db.transaction(async (tx) => {
      await tx.update(issues).set({ status: "todo" }).where(eq(issues.id, blockerId));
      blockerUpdateReady.resolve();
      await releaseBlockerUpdate.promise;
    });
    await blockerUpdateReady.promise;

    const checkout = svc.checkout(blockedId, assigneeAgentId, ["todo"], null);
    // Attached now: checkout can reject while blockerUpdate is still being awaited.
    const checkoutRejected = expect(checkout).rejects.toMatchObject({ status: 422 });
    try {
      const deadline = Date.now() + 10_000;
      let checkoutWaitedForBlockerUpdate = false;
      while (Date.now() < deadline) {
        const waitingRows = await db.execute(sql<{ waiting: boolean }>`
          select exists (
            select 1
            from pg_stat_activity
            where datname = current_database()
              and pid <> pg_backend_pid()
              and wait_event_type = 'Lock'
          ) as waiting
        `);
        if (Array.from(waitingRows)[0]?.waiting) {
          checkoutWaitedForBlockerUpdate = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(checkoutWaitedForBlockerUpdate).toBe(true);
    } finally {
      releaseBlockerUpdate.resolve();
    }

    await blockerUpdate;
    await checkoutRejected;
    const row = await db
      .select({ status: issues.status, checkoutRunId: issues.checkoutRunId })
      .from(issues)
      .where(eq(issues.id, blockedId))
      .then((rows) => rows[0] ?? null);
    expect(row).toEqual({ status: "todo", checkoutRunId: null });
  });

  it("allows a deliberate blocked to todo promotion when the latest agent comment awaits user input", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const commentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Blocked issue",
      status: "blocked",
      priority: "medium",
      assigneeAgentId,
    });
    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorAgentId: assigneeAgentId,
      body: "Blocked awaiting Omar: @omar, can you pick a hostname for the preview deploy?",
      createdAt: new Date("2026-05-16T10:08:00.000Z"),
    });

    await expect(svc.update(issueId, { status: "todo" })).resolves.toMatchObject({
      id: issueId,
      status: "todo",
    });
  });

  it("allows blocked to todo promotion when the latest agent comment is not awaiting user input", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Blocked issue",
      status: "blocked",
      priority: "medium",
      assigneeAgentId,
    });
    await db.insert(issueComments).values({
      companyId,
      issueId,
      authorAgentId: assigneeAgentId,
      body: "Push permissions blocker is resolved; ready to resume.",
      createdAt: new Date("2026-05-16T10:08:00.000Z"),
    });

    const updated = await svc.update(issueId, { status: "todo" });

    expect(updated).toMatchObject({ id: issueId, status: "todo" });
  });

  it("allows blocked to todo promotion after a user replies to the agent question", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Blocked issue",
      status: "blocked",
      priority: "medium",
      assigneeAgentId,
    });
    await db.insert(issueComments).values([
      {
        companyId,
        issueId,
        authorAgentId: assigneeAgentId,
        body: "@omar, can you pick a hostname for the preview deploy?",
        createdAt: new Date("2026-05-16T10:08:00.000Z"),
      },
      {
        companyId,
        issueId,
        authorUserId: "omar",
        body: "Use ocm-preview.blockcast.network.",
        createdAt: new Date("2026-05-16T10:20:00.000Z"),
      },
    ]);

    const updated = await svc.update(issueId, { status: "todo" });

    expect(updated).toMatchObject({ id: issueId, status: "todo" });
  });

  describe("BLO-46114: a newer same-agent run does not take the lock from a live older owner", () => {
    async function seed(params: { ownerStatus: "running" | "failed"; checkoutHeld: boolean }) {
      const companyId = randomUUID();
      const agentId = randomUUID();
      const ownerRunId = randomUUID();
      const actorRunId = randomUUID();
      const issueId = randomUUID();
      await db.insert(companies).values({
        id: companyId,
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Engineer",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      await db.insert(heartbeatRuns).values([
        {
          id: ownerRunId,
          companyId,
          agentId,
          status: params.ownerStatus,
          invocationSource: "automation",
          contextSnapshot: { issueId },
          createdAt: new Date(Date.now() - 60_000),
          startedAt: new Date(Date.now() - 60_000),
          finishedAt: params.ownerStatus === "running" ? null : new Date(),
        },
        {
          id: actorRunId,
          companyId,
          agentId,
          status: "running",
          invocationSource: "automation",
          contextSnapshot: { issueId },
          createdAt: new Date(),
          startedAt: new Date(),
        },
      ]);
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Concurrent same-agent runs",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        checkoutRunId: params.checkoutHeld ? ownerRunId : null,
        executionRunId: ownerRunId,
        executionAgentNameKey: "engineer",
        executionLockedAt: new Date(),
      });
      return { agentId, ownerRunId, actorRunId, issueId };
    }

    async function owners(issueId: string) {
      return db
        .select({ checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]);
    }

    for (const checkoutHeld of [true, false]) {
      it(`keeps ownership with a running older owner (checkout ${checkoutHeld ? "held" : "null"})`, async () => {
        const s = await seed({ ownerStatus: "running", checkoutHeld });

        await expect(svc.assertCheckoutOwner(s.issueId, s.agentId, s.actorRunId)).rejects.toMatchObject({ status: 409 });
        expect(await owners(s.issueId)).toEqual({
          checkoutRunId: checkoutHeld ? s.ownerRunId : null,
          executionRunId: s.ownerRunId,
        });
      });

      it(`lets the newer run adopt from a failed older owner (checkout ${checkoutHeld ? "held" : "null"})`, async () => {
        const s = await seed({ ownerStatus: "failed", checkoutHeld });

        await expect(svc.assertCheckoutOwner(s.issueId, s.agentId, s.actorRunId)).resolves.toMatchObject({
          checkoutRunId: s.actorRunId,
          executionRunId: s.actorRunId,
        });
        expect(await owners(s.issueId)).toEqual({ checkoutRunId: s.actorRunId, executionRunId: s.actorRunId });
      });
    }
  });

  it("lets a same-agent retry adopt the previous run ownership lock", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const otherAgentId = randomUUID();
    const previousRunId = randomUUID();
    const retryRunId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      {
        id: assigneeAgentId,
        companyId,
        name: "QA Engineer",
        role: "qa",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId,
        name: "Other Agent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(heartbeatRuns).values([
      {
        id: previousRunId,
        companyId,
        agentId: assigneeAgentId,
        status: "running",
        invocationSource: "automation",
        contextSnapshot: { issueId },
      },
      {
        id: retryRunId,
        companyId,
        agentId: assigneeAgentId,
        status: "running",
        invocationSource: "automation",
        retryOfRunId: previousRunId,
        contextSnapshot: { issueId, retryOfRunId: previousRunId },
      },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Monitor issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId,
      checkoutRunId: previousRunId,
      executionRunId: previousRunId,
      executionAgentNameKey: "qa engineer",
      executionLockedAt: new Date(),
    });

    await expect(svc.assertCheckoutOwner(issueId, assigneeAgentId, retryRunId)).resolves.toMatchObject({
      checkoutRunId: retryRunId,
      executionRunId: retryRunId,
      adoptedFromRunId: previousRunId,
    });

    await expect(svc.assertCheckoutOwner(issueId, otherAgentId, randomUUID())).rejects.toMatchObject({ status: 409 });
  });

  it("wakes parents only when all direct children are terminal", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const parentId = randomUUID();
    const childA = randomUUID();
    const childB = randomUUID();
    // Set explicit issueNumbers so getWakeableParentAfterChildCompletion's
    // ORDER BY issue_number ASC, created_at ASC produces the deterministic
    // [childA, childB] ordering the assertion below expects. Without these,
    // both children get NULL issueNumber + identical created_at (single
    // INSERT statement → same now()) and Postgres returns them in an
    // arbitrary order.
    await db.insert(issues).values([
      {
        id: parentId,
        companyId,
        title: "Parent issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId,
        issueNumber: 1,
      },
      {
        id: childA,
        companyId,
        parentId,
        title: "Child A",
        status: "done",
        priority: "medium",
        issueNumber: 2,
      },
      {
        id: childB,
        companyId,
        parentId,
        title: "Child B",
        status: "blocked",
        priority: "medium",
        issueNumber: 3,
      },
    ]);

    expect(await svc.getWakeableParentAfterChildCompletion(parentId)).toBeNull();

    await svc.update(childB, { status: "cancelled" });

    expect(await svc.getWakeableParentAfterChildCompletion(parentId)).toMatchObject({
      id: parentId,
      assigneeAgentId,
      childIssueIds: [childA, childB],
      childIssueSummaries: [
        expect.objectContaining({ id: childA, title: "Child A", status: "done" }),
        expect.objectContaining({ id: childB, title: "Child B", status: "cancelled" }),
      ],
      childIssueSummaryTruncated: false,
    });
  });

  it("does not wake parent when all children are harness-generated system issues", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const parentId = randomUUID();
    const productivityReviewChildId = randomUUID();
    const staleActiveRunChildId = randomUUID();
    await db.insert(issues).values([
      {
        id: parentId,
        companyId,
        title: "Parent issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId,
        issueNumber: 1,
      },
      {
        id: productivityReviewChildId,
        companyId,
        parentId,
        title: "Productivity review",
        status: "done",
        priority: "medium",
        originKind: "issue_productivity_review",
        issueNumber: 2,
      },
      {
        id: staleActiveRunChildId,
        companyId,
        parentId,
        title: "Stale active run evaluation",
        status: "done",
        priority: "medium",
        originKind: "stale_active_run_evaluation",
        issueNumber: 3,
      },
    ]);

    // Both children are terminal (done) but system-harness-generated. They must
    // be filtered out of the wake-readiness check. The parent has no real
    // work-children, so we should not wake it. See PCL-2418.
    expect(await svc.getWakeableParentAfterChildCompletion(parentId)).toBeNull();
  });

  // BLO-22909 (Ally, follow-on to BLO-20385 / #970). The delegate-recovery
  // unpark patch shape mandates `blockedByIssueIds: []` and then applies it, so
  // the readiness check that authorizes it and the clear that follows must
  // observe the same snapshot. The route-level pre-check reads readiness on its
  // own connection, and adding a blocker edge changes neither status nor
  // assignee — so it slips past `expectedCurrentStatus` and
  // `expectedCurrentAssigneeAgentId` alike. These pin the write-time guard.
  describe("unpark unresolved-blocker precondition", () => {
    async function seedUnparkScenario() {
      const companyId = randomUUID();
      const projectId = randomUUID();
      const assigneeAgentId = randomUUID();
      const dependentId = randomUUID();
      const doneBlockerId = randomUUID();
      const liveBlockerId = randomUUID();

      await db.insert(companies).values({
        id: companyId,
        defaultResponsibleUserId: "responsible-user",
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(agents).values({
        id: assigneeAgentId,
        companyId,
        name: "Delegate",
        role: "engineer",
        status: "active",
        adapterType: "claude_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      await db.insert(projects).values({
        id: projectId,
        companyId,
        name: "Unpark project",
        status: "in_progress",
      });
      await db.insert(issues).values([
        {
          id: doneBlockerId,
          companyId,
          projectId,
          title: "Stale blocker (terminal)",
          status: "done",
          priority: "medium",
        },
        {
          id: liveBlockerId,
          companyId,
          projectId,
          title: "Live blocker",
          status: "in_progress",
          priority: "medium",
        },
        {
          id: dependentId,
          companyId,
          projectId,
          title: "Parked dependent",
          status: "blocked",
          priority: "medium",
          assigneeAgentId,
        },
      ]);

      return { companyId, projectId, assigneeAgentId, dependentId, doneBlockerId, liveBlockerId };
    }

    const unparkPatch = {
      status: "todo" as const,
      blockedByIssueIds: [] as string[],
      expectedCurrentStatus: "blocked",
      expectedNoUnresolvedBlockers: true,
    };

    async function readBlockedBy(issueId: string) {
      const summaries = await svc.getRelationSummaries(issueId);
      return summaries.blockedBy.map((relation) => relation.id).sort();
    }

    it("clears genuinely stale terminal edges — the case the recovery patch exists for", async () => {
      const { dependentId, doneBlockerId } = await seedUnparkScenario();
      await svc.update(dependentId, { blockedByIssueIds: [doneBlockerId] });

      const updated = await svc.update(dependentId, { ...unparkPatch });

      expect(updated?.status).toBe("todo");
      expect(await readBlockedBy(dependentId)).toEqual([]);
    });

    it("refuses and leaves edges intact when a blocker is unresolved (no race)", async () => {
      const { dependentId, liveBlockerId } = await seedUnparkScenario();
      await svc.update(dependentId, { blockedByIssueIds: [liveBlockerId] });

      await expect(svc.update(dependentId, { ...unparkPatch })).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining("would delete live dependency edges"),
        details: {
          reason: "delegate_recovery_unresolved_blockers",
          unresolvedBlockerCount: 1,
          unresolvedBlockerIssueIds: [liveBlockerId],
          // BLO-20385: empty here is half of the discriminating pair — see the
          // pending-finalize test below, which asserts the same field non-empty
          // for a refusal with the opposite remedy.
          pendingFinalizeBlockerIssueIds: [],
        },
      });

      // The edge must survive, and the row must stay parked.
      expect(await readBlockedBy(dependentId)).toEqual([liveBlockerId]);
      const row = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, dependentId))
        .then((rows) => rows[0] ?? null);
      expect(row?.status).toBe("blocked");
    });

    // BLO-20385: a `done` blocker can STILL count as unresolved, via the
    // workspace-finalize barrier in `listIssueDependencyReadinessMap`. That
    // refusal has the opposite remedy to the live-blocker one above — the
    // blocker is genuinely finished and what is wedged is an unfinalized
    // workspace elsewhere — so the payload has to say which case it is.
    //
    // Must be staged with a `done` blocker specifically. The sibling tests seed
    // either zero edges or a live blocker, and both pass whether or not the
    // discriminator is emitted; this is the only shape that can fail on it.
    it("names the workspace-finalize barrier when the only unresolved blocker is done-but-unfinalized", async () => {
      const { companyId, projectId, dependentId, doneBlockerId } = await seedUnparkScenario();
      const executionWorkspaceId = randomUUID();
      await db.insert(executionWorkspaces).values({
        id: executionWorkspaceId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Unfinalized blocker workspace",
      });
      await db.update(issues).set({ executionWorkspaceId }).where(eq(issues.id, doneBlockerId));
      // Latest op on the workspace is not a succeeded `workspace_finalize`, and
      // owes no readable run, so the barrier stays shut rather than releasing.
      await db.insert(workspaceOperations).values({
        companyId,
        executionWorkspaceId,
        issueId: doneBlockerId,
        phase: "worktree_prepare",
        status: "succeeded",
      });
      await svc.update(dependentId, { blockedByIssueIds: [doneBlockerId] });

      await expect(svc.update(dependentId, { ...unparkPatch })).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining("workspace-finalize barrier"),
        details: {
          reason: "delegate_recovery_unresolved_blockers",
          unresolvedBlockerCount: 1,
          unresolvedBlockerIssueIds: [doneBlockerId],
          pendingFinalizeBlockerIssueIds: [doneBlockerId],
        },
      });
      expect(await readBlockedBy(dependentId)).toEqual([doneBlockerId]);
    });

    it("refuses when a blocker is committed after the readiness read but before the write", async () => {
      const { dependentId, doneBlockerId, liveBlockerId } = await seedUnparkScenario();
      await svc.update(dependentId, { blockedByIssueIds: [doneBlockerId] });

      // The route's pre-check: readiness read on its own connection, well before
      // the write. It legitimately sees nothing unresolved and admits the patch.
      await expect(svc.getDependencyReadiness(dependentId)).resolves.toMatchObject({
        unresolvedBlockerCount: 0,
      });

      // ...and *then* someone adds a live blocker and commits. This is the
      // window #970 left open: neither optimistic guard notices, because the
      // status is still `blocked` and the assignee is unchanged.
      await svc.update(dependentId, { blockedByIssueIds: [doneBlockerId, liveBlockerId] });

      await expect(svc.update(dependentId, { ...unparkPatch })).rejects.toMatchObject({
        status: 409,
        details: { reason: "delegate_recovery_unresolved_blockers" },
      });
      expect(await readBlockedBy(dependentId)).toEqual([doneBlockerId, liveBlockerId].sort());
    });

    it("re-reads readiness inside the write transaction, not from the pre-transaction snapshot", async () => {
      const { dependentId, doneBlockerId, liveBlockerId } = await seedUnparkScenario();
      await svc.update(dependentId, { blockedByIssueIds: [doneBlockerId] });

      // The pre-check passes: at this instant nothing is unresolved.
      await expect(svc.getDependencyReadiness(dependentId)).resolves.toMatchObject({
        unresolvedBlockerCount: 0,
      });

      // A concurrent writer adds the live blocker but has NOT committed yet, so
      // it holds the company issue-parent advisory lock that every
      // blockedByIssueIds write takes.
      const blockerAdded = deferred<void>();
      const releaseBlockerAdd = deferred<void>();
      const concurrentBlockerAdd = db.transaction(async (tx) => {
        await svc.update(dependentId, { blockedByIssueIds: [doneBlockerId, liveBlockerId] }, tx);
        blockerAdded.resolve();
        await releaseBlockerAdd.promise;
      });
      await blockerAdded.promise;

      // The unpark now runs concurrently and must block on that advisory lock —
      // which is the whole point of evaluating the precondition *after* it.
      const unpark = svc.update(dependentId, { ...unparkPatch });
      const unparkExpectation = expect(unpark).rejects.toMatchObject({
        status: 409,
        details: { reason: "delegate_recovery_unresolved_blockers" },
      });

      const lockWaitDeadline = Date.now() + 10_000;
      let unparkWaitingForLock = false;
      while (Date.now() < lockWaitDeadline) {
        const waitingRows = await db.execute(sql<{ waiting: boolean }>`
          select exists (
            select 1
            from pg_stat_activity
            where datname = current_database()
              and pid <> pg_backend_pid()
              and wait_event_type = 'Lock'
              and query ~* 'pg_advisory_xact_lock'
          ) as waiting
        `);
        if (Array.from(waitingRows)[0]?.waiting) {
          unparkWaitingForLock = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      // Assert the interleaving actually happened. Without this the test could
      // pass vacuously by running the two transactions in sequence.
      expect(unparkWaitingForLock).toBe(true);

      releaseBlockerAdd.resolve();
      await concurrentBlockerAdd;
      await unparkExpectation;

      // Both edges survive: the unpark saw the newly-committed blocker.
      expect(await readBlockedBy(dependentId)).toEqual([doneBlockerId, liveBlockerId].sort());
    });

    // BLO-26403. Everything above drives one interleaving — a blocker add that
    // lands, or is in flight, before the unpark — and none of it asserts the
    // absence of a deadlock. Nothing anywhere pins *why* these two transactions
    // cannot cycle: `runUpdate` takes `lockIssueBlockerRelations` before the row
    // `FOR UPDATE`, so both flows acquire advisory -> row and there is no order
    // to invert. Hoist the row lock above that call and the invariant breaks
    // silently, with every existing case still green.

    /**
     * Drizzle wraps driver errors in a `Failed query: …` error whose own `code`
     * is `undefined`, so a deadlock check that reads the top-level `code` sees
     * nothing and passes on a real 40P01. Walk the cause chain to PostgreSQL's
     * actual SQLSTATE.
     */
    function describeError(error: unknown) {
      const codes: string[] = [];
      const messages: string[] = [];
      let current: unknown = error;
      for (let depth = 0; current && depth < 10; depth += 1) {
        const candidate = current as { code?: unknown; message?: unknown; cause?: unknown };
        if (typeof candidate.code === "string") codes.push(candidate.code);
        if (typeof candidate.message === "string") messages.push(candidate.message);
        current = candidate.cause;
      }
      return { codes, message: messages.join(" | ") || String(error) };
    }

    function expectNoDeadlock(result: PromiseSettledResult<unknown>) {
      if (result.status !== "rejected") return;
      const described = describeError(result.reason);
      // 40P01 is PostgreSQL's deadlock_detected.
      expect(described.codes).not.toContain("40P01");
      expect(described.message).not.toMatch(/deadlock/i);
    }

    it("completes without deadlocking when the unpark commits before a production blocker add", async () => {
      const { dependentId, doneBlockerId, liveBlockerId } = await seedUnparkScenario();
      await svc.update(dependentId, { blockedByIssueIds: [doneBlockerId] });

      // Park both calls behind a row lock we hold, so start order is commit
      // order rather than a timing coin-flip: whichever starts first takes the
      // company and blocker-relation advisories and then waits on the row, and
      // the other queues behind the company advisory.
      const rowHeld = deferred<void>();
      const releaseRow = deferred<void>();
      const holder = db.transaction(async (tx) => {
        await tx.execute(
          sql`select ${issues.id} from ${issues} where ${eq(issues.id, dependentId)} for update`,
        );
        rowHeld.resolve();
        await releaseRow.promise;
      });
      await rowHeld.promise;

      const unpark = svc.update(dependentId, { ...unparkPatch });
      const unparkSettled = unpark.catch(() => undefined);

      // Wait until the unpark is parked on the row rather than sleeping blind.
      // A row `FOR UPDATE` wait means it already holds both advisories, so the
      // add below must queue behind it. If the add won the company advisory
      // instead, it would commit the live edge first and the unpark's
      // precondition would correctly 409, failing this case for timing alone.
      const rowWaitDeadline = Date.now() + 10_000;
      let unparkParkedOnRow = false;
      while (Date.now() < rowWaitDeadline && !unparkParkedOnRow) {
        const waitingRows = await db.execute(sql<{ waiting: boolean }>`
          select exists (
            select 1
            from pg_stat_activity
            where datname = current_database()
              and pid <> pg_backend_pid()
              and wait_event_type = 'Lock'
              and query ~* 'for update'
          ) as waiting
        `);
        unparkParkedOnRow = Boolean(Array.from(waitingRows)[0]?.waiting);
        if (!unparkParkedOnRow) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(unparkParkedOnRow).toBe(true);

      // The production blocker add: svc.update -> runUpdate -> syncBlockedByIssueIds.
      const blockerAdd = svc.update(dependentId, { blockedByIssueIds: [liveBlockerId] });
      const blockerAddSettled = blockerAdd.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 75));

      releaseRow.resolve();
      await holder;

      const results = await Promise.allSettled([unpark, blockerAdd]);
      await unparkSettled;
      await blockerAddSettled;
      results.forEach(expectNoDeadlock);

      // The unpark wins the row: it clears only the stale terminal edge, and the
      // add then applies the live edge on top of the already-unparked row.
      expect(results.every((result) => result.status === "fulfilled")).toBe(true);
      expect(await readBlockedBy(dependentId)).toEqual([liveBlockerId]);
    });

    it("takes the blocker-relation advisory lock before touching the issue row", async () => {
      const { companyId, dependentId, doneBlockerId } = await seedUnparkScenario();
      await svc.update(dependentId, { blockedByIssueIds: [doneBlockerId] });

      const advisoryHeld = deferred<void>();
      const releaseAdvisory = deferred<void>();
      const lockKey = `paperclip:issue-blockers:${companyId}:${dependentId}`;
      const holder = db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
        advisoryHeld.resolve();
        await releaseAdvisory.promise;
      });
      await advisoryHeld.promise;

      const unpark = svc.update(dependentId, { ...unparkPatch });
      const unparkSettled = unpark.catch(() => undefined);

      // Wait for the unpark to actually park on that advisory rather than
      // sleeping blind — a probe that fired before the unpark reached any lock
      // would pass vacuously, which is exactly the failure this case exists to
      // rule out.
      const lockWaitDeadline = Date.now() + 10_000;
      let parked = false;
      while (Date.now() < lockWaitDeadline && !parked) {
        const waitingRows = await db.execute(sql<{ waiting: boolean }>`
          select exists (
            select 1
            from pg_stat_activity
            where datname = current_database()
              and pid <> pg_backend_pid()
              and wait_event_type = 'Lock'
              and query ~* 'pg_advisory_xact_lock'
          ) as waiting
        `);
        parked = Boolean(Array.from(waitingRows)[0]?.waiting);
        if (!parked) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(parked).toBe(true);

      // The ordering assertion. An unpark parked on the blocker-relation
      // advisory has not reached the row's `FOR UPDATE` yet, so this probe
      // acquires the row. Hoist the row lock above `lockIssueBlockerRelations`
      // and the row is already write-locked here, so PostgreSQL raises 55P03
      // (lock_not_available) and `acquired` comes back `row-already-locked`.
      const probe = await db
        .transaction(async (tx) => {
          await tx.execute(
            sql`select ${issues.id} from ${issues} where ${eq(issues.id, dependentId)} for update nowait`,
          );
          return { acquired: "row-free" as const };
        })
        .catch((error: unknown) => {
          const described = describeError(error);
          return {
            acquired: described.codes.includes("55P03")
              ? ("row-already-locked" as const)
              : described.codes,
            message: described.message,
          };
        });

      releaseAdvisory.resolve();
      await holder;
      await unparkSettled;

      expect(probe).toEqual({ acquired: "row-free" });
      await expect(unpark).resolves.toMatchObject({ status: "todo" });
    });
  });
});

describeEmbeddedPostgres("issueService.create workspace inheritance", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issues-create-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
    await ensureIssueRelationsTable(db);
  });

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(issueInboxArchives);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("inherits the parent issue workspace linkage when child workspace fields are omitted", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const parentIssueId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      isPrimary: true,
      sharedWorkspaceKey: "workspace-key",
    });

    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Issue worktree",
      status: "active",
      providerType: "git_worktree",
      providerRef: `/tmp/${executionWorkspaceId}`,
    });

    await db.insert(issues).values({
      id: parentIssueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Parent issue",
      status: "in_progress",
      priority: "medium",
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
        workspaceRuntime: { profile: "agent" },
      },
    });

    const child = await svc.create(companyId, {
      parentId: parentIssueId,
      projectId,
      title: "Child issue",
    });

    expect(child.parentId).toBe(parentIssueId);
    expect(child.projectWorkspaceId).toBe(projectWorkspaceId);
    // BLO-67460: nobody asked to share the parent's git worktree, so the child gets its own.
    expect(child.executionWorkspaceId).toBeNull();
    expect(child.executionWorkspacePreference).toBe("isolated_workspace");
    expect(child.executionWorkspaceSettings).toEqual({
      mode: "isolated_workspace",
      workspaceRuntime: { profile: "agent" },
    });
  });

  it("preserves the parent project when a generic child create inherits workspace linkage", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const parentIssueId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      isPrimary: true,
    });

    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Issue worktree",
      status: "active",
      providerType: "git_worktree",
    });

    await db.insert(issues).values({
      id: parentIssueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Parent issue",
      status: "in_progress",
      priority: "medium",
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
      },
    });

    const child = await svc.create(companyId, {
      parentId: parentIssueId,
      title: "Generic child issue",
    });

    expect(child.parentId).toBe(parentIssueId);
    expect(child.projectId).toBe(projectId);
    expect(child.projectWorkspaceId).toBe(projectWorkspaceId);
    // BLO-67460: nobody asked to share the parent's git worktree, so the child gets its own.
    expect(child.executionWorkspaceId).toBeNull();
  });

  it("rejects explicitly pinned isolated git worktrees without a project or reusable workspace", async () => {
    const companyId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await expect(svc.create(companyId, {
      title: "Projectless isolated worktree",
      status: "todo",
      priority: "medium",
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
        workspaceStrategy: { type: "git_worktree" },
      },
    })).rejects.toMatchObject({
      status: 422,
      message: WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
      details: {
        code: WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
        remediation: WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
      },
    });
  });

  it("does not reject ambiguous inherited git-worktree settings before dispatch", async () => {
    const companyId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    const issue = await svc.create(companyId, {
      title: "Ambiguous inherited worktree",
      status: "todo",
      priority: "medium",
      executionWorkspaceSettings: {
        mode: "inherit",
        workspaceStrategy: { type: "git_worktree" },
      },
    });

    expect(issue.executionWorkspaceSettings).toEqual({
      mode: "inherit",
      workspaceStrategy: { type: "git_worktree" },
    });
  });

  it("keeps explicit workspace fields instead of inheriting the parent linkage", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const parentIssueId = randomUUID();
    const parentProjectWorkspaceId = randomUUID();
    const parentExecutionWorkspaceId = randomUUID();
    const explicitProjectWorkspaceId = randomUUID();
    const explicitExecutionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
    });

    await db.insert(projectWorkspaces).values([
      {
        id: parentProjectWorkspaceId,
        companyId,
        projectId,
        name: "Parent workspace",
      },
      {
        id: explicitProjectWorkspaceId,
        companyId,
        projectId,
        name: "Explicit workspace",
      },
    ]);

    await db.insert(executionWorkspaces).values([
      {
        id: parentExecutionWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId: parentProjectWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Parent worktree",
        status: "active",
        providerType: "git_worktree",
      },
      {
        id: explicitExecutionWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId: explicitProjectWorkspaceId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        name: "Explicit shared workspace",
        status: "active",
        providerType: "local_fs",
      },
    ]);

    await db.insert(issues).values({
      id: parentIssueId,
      companyId,
      projectId,
      projectWorkspaceId: parentProjectWorkspaceId,
      title: "Parent issue",
      status: "in_progress",
      priority: "medium",
      executionWorkspaceId: parentExecutionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
      },
    });

    const child = await svc.create(companyId, {
      parentId: parentIssueId,
      projectId,
      title: "Child issue",
      projectWorkspaceId: explicitProjectWorkspaceId,
      executionWorkspaceId: explicitExecutionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: {
        mode: "shared_workspace",
      },
    });

    expect(child.projectWorkspaceId).toBe(explicitProjectWorkspaceId);
    expect(child.executionWorkspaceId).toBe(explicitExecutionWorkspaceId);
    expect(child.executionWorkspacePreference).toBe("reuse_existing");
    expect(child.executionWorkspaceSettings).toEqual({
      mode: "shared_workspace",
    });
  });

  it("inherits workspace linkage from an explicit source issue without creating a parent-child relationship", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const sourceIssueId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
    });

    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "operator_branch",
      strategyType: "git_worktree",
      name: "Operator branch",
      status: "active",
      providerType: "git_worktree",
    });

    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Source issue",
      status: "todo",
      priority: "medium",
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: {
        mode: "operator_branch",
      },
    });

    const followUp = await svc.create(companyId, {
      title: "Follow-up issue",
      inheritExecutionWorkspaceFromIssueId: sourceIssueId,
    });

    expect(followUp.parentId).toBeNull();
    expect(followUp.projectId).toBe(projectId);
    expect(followUp.projectWorkspaceId).toBe(projectWorkspaceId);
    expect(followUp.executionWorkspaceId).toBe(executionWorkspaceId);
    expect(followUp.executionWorkspacePreference).toBe("reuse_existing");
    expect(followUp.executionWorkspaceSettings).toEqual({
      mode: "operator_branch",
    });
  });

  it("lets an explicit projectId beat an inheritance source in another project instead of 422ing", async () => {
    const companyId = randomUUID();
    const sourceProjectId = randomUUID();
    const targetProjectId = randomUUID();
    const sourceIssueId = randomUUID();
    const sourceProjectWorkspaceId = randomUUID();
    const targetProjectWorkspaceId = randomUUID();
    const sourceExecutionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(projects).values([
      { id: sourceProjectId, companyId, name: "Source project", status: "in_progress" },
      { id: targetProjectId, companyId, name: "Target project", status: "in_progress" },
    ]);

    await db.insert(projectWorkspaces).values([
      { id: sourceProjectWorkspaceId, companyId, projectId: sourceProjectId, name: "Source workspace" },
      {
        id: targetProjectWorkspaceId,
        companyId,
        projectId: targetProjectId,
        name: "Target workspace",
        isPrimary: true,
      },
    ]);

    await db.insert(executionWorkspaces).values({
      id: sourceExecutionWorkspaceId,
      companyId,
      projectId: sourceProjectId,
      projectWorkspaceId: sourceProjectWorkspaceId,
      mode: "operator_branch",
      strategyType: "git_worktree",
      name: "Source operator branch",
      status: "active",
      providerType: "git_worktree",
    });

    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      projectId: sourceProjectId,
      projectWorkspaceId: sourceProjectWorkspaceId,
      title: "Source issue",
      status: "todo",
      priority: "medium",
      executionWorkspaceId: sourceExecutionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "operator_branch" },
    });

    // The route injects `inheritExecutionWorkspaceFromIssueId` from the caller's own
    // run, so this is what a cross-project create looks like from an agent working a
    // different project's issue. Before BLO-19924 it inherited the source's workspaces
    // and then threw 422 "… must belong to the selected project".
    const created = await svc.create(companyId, {
      title: "Cross-project follow-up",
      projectId: targetProjectId,
      inheritExecutionWorkspaceFromIssueId: sourceIssueId,
    });

    expect(created.projectId).toBe(targetProjectId);
    expect(created.projectWorkspaceId).toBe(targetProjectWorkspaceId);
    expect(created.executionWorkspaceId).toBeNull();
  });

  it("derives project identity when an update adds workspace linkage to a projectless issue", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      isPrimary: true,
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Projectless issue",
      status: "todo",
      priority: "medium",
    });

    const updated = await svc.update(issueId, {
      projectWorkspaceId,
    });

    expect(updated?.projectId).toBe(projectId);
    expect(updated?.projectWorkspaceId).toBe(projectWorkspaceId);
  });

  it("rejects a stale workspace-only update after a concurrent project reroute commits", async () => {
    const companyId = randomUUID();
    const projectAId = randomUUID();
    const projectBId = randomUUID();
    const workspaceAId = randomUUID();
    const workspaceBId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(projects).values([
      {
        id: projectAId,
        companyId,
        name: "Workspace project A",
        status: "in_progress",
      },
      {
        id: projectBId,
        companyId,
        name: "Workspace project B",
        status: "in_progress",
      },
    ]);

    await db.insert(projectWorkspaces).values([
      {
        id: workspaceAId,
        companyId,
        projectId: projectAId,
        name: "Primary workspace A",
        isPrimary: true,
      },
      {
        id: workspaceBId,
        companyId,
        projectId: projectBId,
        name: "Primary workspace B",
        isPrimary: true,
      },
    ]);

    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId: projectAId,
      projectWorkspaceId: workspaceAId,
      title: "Rerouted issue",
      status: "todo",
      priority: "medium",
    });

    const rerouteApplied = deferred<void>();
    const releaseReroute = deferred<void>();
    const reroute = db.transaction(async (tx) => {
      await svc.update(issueId, {
        projectId: projectBId,
        projectWorkspaceId: workspaceBId,
      }, tx);
      rerouteApplied.resolve();
      await releaseReroute.promise;
    });

    await rerouteApplied.promise;
    const staleWorkspaceUpdate = svc.update(issueId, {
      projectWorkspaceId: workspaceAId,
    });
    const staleWorkspaceExpectation = expect(staleWorkspaceUpdate).rejects.toMatchObject({
      status: 422,
      message: "Project workspace must belong to the selected project",
    });

    const lockWaitDeadline = Date.now() + 10_000;
    let staleUpdateWaitingForLock = false;
    while (Date.now() < lockWaitDeadline) {
      const waitingRows = await db.execute(sql<{ waiting: boolean }>`
        select exists (
          select 1
          from pg_stat_activity
          where datname = current_database()
            and pid <> pg_backend_pid()
            and wait_event_type = 'Lock'
            and query ~* 'select .* from .*issues.*for update'
        ) as waiting
      `);
      if (Array.from(waitingRows)[0]?.waiting) {
        staleUpdateWaitingForLock = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(staleUpdateWaitingForLock).toBe(true);
    releaseReroute.resolve();

    await reroute;
    await staleWorkspaceExpectation;

    const finalIssue = await db
      .select({
        projectId: issues.projectId,
        projectWorkspaceId: issues.projectWorkspaceId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(finalIssue).toEqual({
      projectId: projectBId,
      projectWorkspaceId: workspaceBId,
    });
  });

  /**
   * Runs `start` against a held company graph lock so every operation it launches
   * parks at that same boundary, then releases them together.
   *
   * Bare `Promise.allSettled` proves nothing about concurrency: a connection-pool
   * schedule that runs one call to completion before the other begins still
   * produces the expected results, so these regressions could stay green even if
   * the lock invariant regressed. Holding the lock from a control transaction and
   * polling `pg_stat_activity` for the waiters asserts the overlap actually
   * happened, mirroring the stale-workspace test's lock-wait probe above.
   */
  async function withIssueGraphOverlapBarrier<T>(
    companyId: string,
    expectedWaiters: number,
    start: () => Promise<T>,
  ): Promise<T> {
    const barrierHeld = deferred<void>();
    const releaseBarrier = deferred<void>();
    const control = db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`paperclip:issue-parent:${companyId}`}, 0))`,
      );
      barrierHeld.resolve();
      await releaseBarrier.promise;
    });
    await barrierHeld.promise;

    const pending = start();
    // Keep the rejection handled while we poll; `pending` is still returned so the
    // caller observes the real settlement.
    pending.catch(() => {});

    let observedWaiters = 0;
    try {
      const lockWaitDeadline = Date.now() + 10_000;
      while (Date.now() < lockWaitDeadline) {
        const waitingRows = await db.execute(sql<{ waiters: number }>`
          select count(*)::int as waiters
          from pg_stat_activity
          where datname = current_database()
            and pid <> pg_backend_pid()
            and wait_event_type = 'Lock'
            and wait_event = 'advisory'
            and query ~* 'pg_advisory_xact_lock'
        `);
        observedWaiters = Number(Array.from(waitingRows)[0]?.waiters ?? 0);
        if (observedWaiters >= expectedWaiters) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      releaseBarrier.resolve();
      await control;
    }
    expect(observedWaiters).toBeGreaterThanOrEqual(expectedWaiters);
    return pending;
  }

  it("returns cycle validation instead of deadlocking concurrent reciprocal reparent updates", async () => {
    const companyId = randomUUID();
    const issueAId = randomUUID();
    const issueBId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values([
      {
        id: issueAId,
        companyId,
        title: "Issue A",
        status: "todo",
        priority: "medium",
      },
      {
        id: issueBId,
        companyId,
        title: "Issue B",
        status: "todo",
        priority: "medium",
      },
    ]);

    const results = await withIssueGraphOverlapBarrier(companyId, 2, () =>
      Promise.allSettled([
        svc.update(issueAId, { parentId: issueBId }),
        svc.update(issueBId, { parentId: issueAId }),
      ]),
    );
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const rejection = rejected[0] as PromiseRejectedResult;
    expect(String(rejection.reason?.message ?? rejection.reason)).not.toMatch(/deadlock/i);
    expect(rejection.reason).toMatchObject({
      status: 422,
      message: "Parent issue would create a cycle",
    });
  });

  // BLO-34207: issue mutations read instance settings on the caller's handle so
  // they do not take a second pool connection while holding the company graph
  // lock. That read must stay a pure read: bootstrapping the singleton row from
  // inside the caller's tx takes an instance-wide row lock BEFORE
  // `lockIssueParentMutationCompany` and holds it to commit, so two callers can
  // take the two locks in opposite orders. Assert the write never happens.
  it("does not write the instance settings singleton from an update running on a caller transaction", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Settings read must not write",
      status: "todo",
      priority: "medium",
    });
    await db.delete(instanceSettings);

    await db.transaction(async (tx) => {
      await svc.update(issueId, { title: "Renamed under a caller tx" }, tx);
    });

    expect(await db.select().from(instanceSettings)).toHaveLength(0);
  });

  it("returns cycle validation instead of deadlocking intersecting multi-level reparent updates", async () => {
    const companyId = randomUUID();
    const issueAId = randomUUID();
    const issueBId = randomUUID();
    const issueXId = randomUUID();
    const issueYId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values([
      {
        id: issueXId,
        companyId,
        title: "Issue X",
        status: "todo",
        priority: "medium",
      },
      {
        id: issueYId,
        companyId,
        title: "Issue Y",
        status: "todo",
        priority: "medium",
      },
    ]);
    await db.insert(issues).values([
      {
        id: issueAId,
        companyId,
        title: "Issue A",
        status: "todo",
        priority: "medium",
        parentId: issueYId,
      },
      {
        id: issueBId,
        companyId,
        title: "Issue B",
        status: "todo",
        priority: "medium",
        parentId: issueXId,
      },
    ]);

    const results = await withIssueGraphOverlapBarrier(companyId, 2, () =>
      Promise.allSettled([
        svc.update(issueXId, { parentId: issueAId }),
        svc.update(issueYId, { parentId: issueBId }),
      ]),
    );
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const rejection = rejected[0] as PromiseRejectedResult;
    expect(String(rejection.reason?.message ?? rejection.reason)).not.toMatch(/deadlock/i);
    expect(rejection.reason).toMatchObject({
      status: 422,
      message: "Parent issue would create a cycle",
    });
  });

  it("does not deadlock a combined parent and blocker update against a parent-only update", async () => {
    const companyId = randomUUID();
    const issuePId = randomUUID();
    const issueQId = randomUUID();
    const issueXId = randomUUID();
    const issueYId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values([
      {
        id: issuePId,
        companyId,
        title: "Issue P",
        status: "todo",
        priority: "medium",
      },
      {
        id: issueQId,
        companyId,
        title: "Issue Q",
        status: "todo",
        priority: "medium",
      },
      {
        id: issueXId,
        companyId,
        title: "Issue X",
        status: "todo",
        priority: "medium",
      },
      {
        id: issueYId,
        companyId,
        title: "Issue Y",
        status: "todo",
        priority: "medium",
      },
    ]);

    const results = await withIssueGraphOverlapBarrier(companyId, 2, () =>
      Promise.allSettled([
        svc.update(issueXId, { parentId: issuePId, blockedByIssueIds: [issueYId] }),
        svc.update(issueYId, { parentId: issueQId }),
      ]),
    );

    for (const result of results) {
      if (result.status === "rejected") {
        expect(String(result.reason?.message ?? result.reason)).not.toMatch(/deadlock/i);
      }
    }
    expect(results.every((result) => result.status === "fulfilled")).toBe(true);

    const [issueX, issueY] = await Promise.all([
      svc.getById(issueXId),
      svc.getById(issueYId),
    ]);
    expect(issueX?.parentId).toBe(issuePId);
    expect(issueY?.parentId).toBe(issueQId);
    await expect(svc.getRelationSummaries(issueXId)).resolves.toMatchObject({
      blockedBy: [expect.objectContaining({ id: issueYId })],
    });
  });

  it("does not deadlock a combined parent and blocker update against a blocker-only update", async () => {
    const companyId = randomUUID();
    const issuePId = randomUUID();
    const issueXId = randomUUID();
    const issueZId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values([
      {
        id: issuePId,
        companyId,
        title: "Issue P",
        status: "todo",
        priority: "medium",
      },
      {
        id: issueXId,
        companyId,
        title: "Issue X",
        status: "todo",
        priority: "medium",
      },
      {
        id: issueZId,
        companyId,
        title: "Issue Z",
        status: "todo",
        priority: "medium",
      },
    ]);

    const results = await withIssueGraphOverlapBarrier(companyId, 2, () =>
      Promise.allSettled([
        svc.update(issueXId, { parentId: issuePId, blockedByIssueIds: [issueZId] }),
        svc.update(issuePId, { blockedByIssueIds: [issueZId] }),
      ]),
    );

    for (const result of results) {
      if (result.status === "rejected") {
        expect(String(result.reason?.message ?? result.reason)).not.toMatch(/deadlock/i);
      }
    }
    expect(results.every((result) => result.status === "fulfilled")).toBe(true);

    const issueX = await svc.getById(issueXId);
    expect(issueX?.parentId).toBe(issuePId);
    await expect(svc.getRelationSummaries(issueXId)).resolves.toMatchObject({
      blockedBy: [expect.objectContaining({ id: issueZId })],
    });
    await expect(svc.getRelationSummaries(issuePId)).resolves.toMatchObject({
      blockedBy: [expect.objectContaining({ id: issueZId })],
    });
  });

  it("does not deadlock a create-with-blockers against a combined parent and blocker update", async () => {
    const companyId = randomUUID();
    const issuePId = "00000000-0000-4000-8000-000000000001";
    const issueXId = "00000000-0000-4000-8000-000000000002";
    const issueZId = "00000000-0000-4000-8000-000000000004";

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values([
      {
        id: issuePId,
        companyId,
        title: "Issue P",
        status: "todo",
        priority: "medium",
      },
      {
        id: issueXId,
        companyId,
        title: "Issue X",
        status: "todo",
        priority: "medium",
      },
      {
        id: issueZId,
        companyId,
        title: "Issue Z",
        status: "todo",
        priority: "medium",
      },
    ]);

    const results = await withIssueGraphOverlapBarrier(companyId, 2, () =>
      Promise.allSettled([
        svc.update(issueXId, { parentId: issuePId, blockedByIssueIds: [issueZId] }),
        svc.create(companyId, {
          title: "New dependent",
          status: "todo",
          priority: "medium",
          blockedByIssueIds: [issuePId, issueZId],
        }),
      ]),
    );

    for (const result of results) {
      if (result.status === "rejected") {
        expect(String(result.reason?.message ?? result.reason)).not.toMatch(/deadlock/i);
      }
    }
    expect(results.every((result) => result.status === "fulfilled")).toBe(true);

    const issueX = await svc.getById(issueXId);
    expect(issueX?.parentId).toBe(issuePId);
    await expect(svc.getRelationSummaries(issueXId)).resolves.toMatchObject({
      blockedBy: [expect.objectContaining({ id: issueZId })],
    });
    const createResult = results[1];
    expect(createResult.status).toBe("fulfilled");
    const createdIssueId = createResult.status === "fulfilled" ? createResult.value.id : "";
    await expect(svc.getRelationSummaries(createdIssueId)).resolves.toMatchObject({
      blockedBy: [
        expect.objectContaining({ id: issuePId }),
        expect.objectContaining({ id: issueZId }),
      ],
    });
  });

  it("serializes concurrent deletion and reparent onto the deleted parent without deadlocking", async () => {
    const companyId = randomUUID();
    // remove() sweeps children before locking the parent row, while update()
    // locks the parent first. Ordering the ids P < C is what let the two paths
    // take the same rows in opposite order and abort with 40P01 (a 500) before
    // remove() joined the company graph lock.
    const parentId = "00000000-0000-4000-8000-00000000000a";
    const childId = "ffffffff-ffff-4fff-bfff-fffffffffffe";

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(issues).values([
      {
        id: parentId,
        companyId,
        title: "Parent under deletion",
        status: "todo",
        priority: "medium",
      },
      {
        id: childId,
        companyId,
        title: "Child being reparented",
        status: "todo",
        priority: "medium",
      },
    ]);

    // Both paths must park on the company graph lock. Before the fix remove()
    // never requested it, so only one waiter appears and the barrier fails here.
    const results = await withIssueGraphOverlapBarrier(companyId, 2, () =>
      Promise.allSettled([
        svc.remove(parentId),
        svc.update(childId, { parentId }),
      ]),
    );

    for (const result of results) {
      if (result.status !== "rejected") continue;
      const reason = result.reason as { status?: number; message?: string };
      expect(String(reason?.message ?? result.reason)).not.toMatch(/deadlock/i);
      expect(reason?.status ?? 0).toBeLessThan(500);
    }

    // The delete owns the parent either way, so both orderings converge: whether
    // the reparent lands first and is swept, or is rejected against an already
    // deleted parent, the parent is gone and the child is detached.
    expect(results[0].status).toBe("fulfilled");
    await expect(svc.getById(parentId)).resolves.toBeNull();
    const child = await svc.getById(childId);
    expect(child?.parentId ?? null).toBeNull();
  });

  it("rejects updates that pin a projectless issue to an isolated git worktree", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Workspace Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const issue = await svc.create(companyId, {
      title: "Assign then isolate",
      status: "todo",
      priority: "medium",
    });

    await expect(svc.update(issue.id, {
      assigneeAgentId: agentId,
      assigneeUserId: null,
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
        workspaceStrategy: { type: "git_worktree" },
      },
    })).rejects.toMatchObject({
      status: 422,
      message: WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
      details: {
        code: WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
        remediation: WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
      },
    });
  });

  it("syncs reused execution workspace config when issue workspace settings are updated", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
    });

    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Issue worktree",
      status: "active",
      providerType: "git_worktree",
      metadata: {
        config: {
          environmentId: "env-old",
          provisionCommand: "bash ./scripts/provision-old.sh",
          teardownCommand: "bash ./scripts/teardown-old.sh",
          workspaceRuntime: { profile: "old" },
        },
      },
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Recovery issue",
      status: "in_progress",
      priority: "medium",
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
        environmentId: "env-old",
        workspaceStrategy: {
          type: "git_worktree",
          provisionCommand: "bash ./scripts/provision-old.sh",
          teardownCommand: "bash ./scripts/teardown-old.sh",
        },
        workspaceRuntime: { profile: "old" },
      },
    });

    await svc.update(issueId, {
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
        environmentId: "env-new",
        workspaceStrategy: {
          type: "cloud_sandbox",
          provisionCommand: "bash ./scripts/provision-new.sh",
          teardownCommand: "bash ./scripts/teardown-new.sh",
        },
        workspaceRuntime: { profile: "new" },
      },
    });

    const workspace = await db
      .select({ metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId))
      .then((rows) => rows[0] ?? null);

    expect(workspace?.metadata).toEqual({
      config: {
        // BLO-27706: issue settings deliberately do not carry environmentId --
        // parseIssueExecutionWorkspaceSettings is called here without
        // includeEnvironmentId, so "env-new" above never reaches this patch (see
        // the "operator overrides env then reassigns" case). This previously
        // asserted `null`, i.e. every such update silently discarded the
        // workspace's own environment selection. Absent now means leave
        // unchanged, so the persisted "env-old" survives.
        environmentId: "env-old",
        provisionCommand: "bash ./scripts/provision-new.sh",
        teardownCommand: "bash ./scripts/teardown-new.sh",
        cleanupCommand: null,
        workspaceRuntime: { profile: "new" },
        desiredState: null,
        serviceStates: null,
      },
    });
  });
});

describeEmbeddedPostgres("issueService.findMentionedProjectIds", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issues-mentioned-projects-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
    await ensureIssueRelationsTable(db);
  });

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(issueInboxArchives);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("can skip comment-body scans for bounded issue detail reads", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const titleProjectId = randomUUID();
    const commentProjectId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(projects).values([
      {
        id: titleProjectId,
        companyId,
        name: "Title project",
        status: "in_progress",
      },
      {
        id: commentProjectId,
        companyId,
        name: "Comment project",
        status: "in_progress",
      },
    ]);

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: `Link [Title](${buildProjectMentionHref(titleProjectId)})`,
      description: null,
      status: "todo",
      priority: "medium",
    });

    await db.insert(issueComments).values({
      companyId,
      issueId,
      body: `Comment link [Comment](${buildProjectMentionHref(commentProjectId)})`,
    });

    expect(await svc.findMentionedProjectIds(issueId, { includeCommentBodies: false })).toEqual([titleProjectId]);
    expect(await svc.findMentionedProjectIds(issueId)).toEqual([
      titleProjectId,
      commentProjectId,
    ]);
  });
});

describeEmbeddedPostgres("issueService.clearExecutionRunIfTerminal", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issues-execution-lock-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  });

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(issueInboxArchives);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(goals);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedIssueWithRun(status: string | null) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = status ? randomUUID() : null;

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    if (runId && status) {
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        status,
        invocationSource: "manual",
      });
    }
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Execution lock",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      executionRunId: runId,
      executionAgentNameKey: runId ? "codexcoder" : null,
      executionLockedAt: runId ? new Date() : null,
    });

    return { issueId, runId };
  }

  it("clears execution locks owned by terminal runs", async () => {
    const { issueId } = await seedIssueWithRun("failed");

    await expect(svc.clearExecutionRunIfTerminal(issueId)).resolves.toBe(true);

    const row = await db
      .select({
        executionRunId: issues.executionRunId,
        executionAgentNameKey: issues.executionAgentNameKey,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      executionRunId: null,
      executionAgentNameKey: null,
      executionLockedAt: null,
    });
  });

  it("does not clear execution locks owned by live runs", async () => {
    const { issueId, runId } = await seedIssueWithRun("running");

    await expect(svc.clearExecutionRunIfTerminal(issueId)).resolves.toBe(false);

    const row = await db
      .select({
        executionRunId: issues.executionRunId,
        executionAgentNameKey: issues.executionAgentNameKey,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.executionRunId).toBe(runId);
    expect(row?.executionAgentNameKey).toBe("codexcoder");
    expect(row?.executionLockedAt).toBeInstanceOf(Date);
  });

  it("does not update issues without an execution lock", async () => {
    const { issueId } = await seedIssueWithRun(null);

    await expect(svc.clearExecutionRunIfTerminal(issueId)).resolves.toBe(false);

    const row = await db
      .select({ executionRunId: issues.executionRunId, executionLockedAt: issues.executionLockedAt })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ executionRunId: null, executionLockedAt: null });
  });

  it("rejects checkout of a stale routine duplicate when another open issue owns the execution lock", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const ownerIssueId = randomUUID();
    const duplicateIssueId = randomUUID();
    const ownerRunId = randomUUID();
    const checkoutRunId = randomUUID();
    const routineId = randomUUID();
    const dispatchFingerprint = "routine-dispatch-fingerprint";
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: ownerRunId,
      companyId,
      agentId,
      status: "queued",
      invocationSource: "assignment",
    });
    await db.insert(issues).values([
      {
        id: ownerIssueId,
        companyId,
        title: "Owner routine execution",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: agentId,
        executionRunId: ownerRunId,
        originKind: "routine_execution",
        originId: routineId,
        originFingerprint: dispatchFingerprint,
        issueNumber: 1,
        identifier: `${issuePrefix}-1`,
      },
      {
        id: duplicateIssueId,
        companyId,
        title: "Stale duplicate routine execution",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        originKind: "routine_execution",
        originId: routineId,
        originFingerprint: dispatchFingerprint,
        issueNumber: 2,
        identifier: `${issuePrefix}-2`,
      },
    ]);

    await expect(
      svc.checkout(duplicateIssueId, agentId, ["todo"], checkoutRunId),
    ).rejects.toMatchObject({
      status: 409,
      details: {
        issueId: duplicateIssueId,
        ownerIssueId,
        ownerExecutionRunId: ownerRunId,
      },
    });

    const duplicateIssue = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, duplicateIssueId))
      .then((rows) => rows[0] ?? null);
    expect(duplicateIssue?.executionRunId).toBeNull();
  });

  it("preserves the expectedStatuses guard for assignee-owned in_review checkout", async () => {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "CTO",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    // Callers that do not include in_review in expectedStatuses still do not
    // claim review work accidentally. Agent-facing checkout includes in_review
    // explicitly; the route test pins that positive path.
    const issueId = randomUUID();
    const checkoutRunId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Awaiting review",
      status: "in_review",
      priority: "high",
      assigneeAgentId,
      checkoutRunId: null,
      executionRunId: null,
    });

    await expect(
      svc.checkout(issueId, assigneeAgentId, ["todo", "backlog", "blocked"], checkoutRunId),
    ).rejects.toMatchObject({
      status: 409,
      message: "Issue checkout conflict",
      details: { issueId },
    });

    // The rejected checkout must not mutate the issue out of review.
    const after = await db
      .select({
        status: issues.status,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(after?.status).toBe("in_review");
    expect(after?.checkoutRunId).toBeNull();
    expect(after?.executionRunId).toBeNull();
  });

  it("does not clear checkout locks when a different execution run is live", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const failedRunId = randomUUID();
    const runningRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      {
        id: failedRunId,
        companyId,
        agentId,
        status: "failed",
        invocationSource: "manual",
        finishedAt: new Date("2026-06-10T10:05:00.000Z"),
      },
      {
        id: runningRunId,
        companyId,
        agentId,
        status: "running",
        invocationSource: "manual",
        startedAt: new Date("2026-06-10T10:06:00.000Z"),
      },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Mixed execution lock",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: failedRunId,
      executionRunId: runningRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date("2026-06-10T10:06:00.000Z"),
    });

    await expect(svc.clearCheckoutRunIfTerminal(issueId)).resolves.toBe(false);

    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        executionAgentNameKey: issues.executionAgentNameKey,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.checkoutRunId).toBe(failedRunId);
    expect(row?.executionRunId).toBe(runningRunId);
    expect(row?.executionAgentNameKey).toBe("codexcoder");
    expect(row?.executionLockedAt).toBeInstanceOf(Date);
  });

  it("does not let stale release clobber a successor checkout lock", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const failedRunId = randomUUID();
    const releasingRunId = randomUUID();
    const successorRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      {
        id: failedRunId,
        companyId,
        agentId,
        status: "failed",
        invocationSource: "manual",
        finishedAt: new Date("2026-06-10T10:05:00.000Z"),
      },
      {
        id: releasingRunId,
        companyId,
        agentId,
        status: "running",
        invocationSource: "manual",
        startedAt: new Date("2026-06-10T10:06:00.000Z"),
      },
      {
        id: successorRunId,
        companyId,
        agentId,
        status: "running",
        invocationSource: "manual",
        startedAt: new Date("2026-06-10T10:07:00.000Z"),
      },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Race stale release",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: failedRunId,
      executionRunId: failedRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date("2026-06-10T10:00:00.000Z"),
    });

    const [releaseResult, checkoutResult] = await Promise.allSettled([
      svc.release(issueId, agentId, releasingRunId),
      svc.checkout(issueId, agentId, ["todo", "in_progress"], successorRunId),
    ]);

    expect(checkoutResult.status).toBe("fulfilled");
    if (releaseResult.status === "rejected") {
      expect(releaseResult.reason).toMatchObject({ status: 409 });
    }

    const row = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toMatchObject({
      status: "in_progress",
      assigneeAgentId: agentId,
      checkoutRunId: successorRunId,
      executionRunId: successorRunId,
    });
  });

  it("checkout refuses to promote a 'done' issue when 'done' is not in expectedStatuses, even with a lingering executionRunId pointer", async () => {
    // Regression for PR #2482 checkout-adoption review finding: the original
    // patch's stale-executionRunId adoption SQL set `status: 'in_progress'`
    // unconditionally, bypassing the caller's expectedStatuses guard. With the
    // guard restored, attempting to take over a 'done' issue with
    // expectedStatuses=['todo'] must fail and leave the row untouched.
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const failedRunId = randomUUID();
    const successorRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      {
        id: failedRunId,
        companyId,
        agentId,
        status: "failed",
        invocationSource: "manual",
        finishedAt: new Date("2026-06-10T10:05:00.000Z"),
      },
      {
        id: successorRunId,
        companyId,
        agentId,
        status: "running",
        invocationSource: "manual",
        startedAt: new Date("2026-06-10T10:07:00.000Z"),
      },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stale lock on done issue",
      status: "done",
      priority: "medium",
      assigneeAgentId: agentId,
      executionRunId: failedRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date("2026-06-10T10:00:00.000Z"),
      completedAt: new Date("2026-06-10T10:01:00.000Z"),
    });

    await expect(svc.checkout(issueId, agentId, ["todo"], successorRunId))
      .rejects.toMatchObject({ status: 409 });

    const row = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        checkoutRunId: issues.checkoutRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toMatchObject({
      status: "done",
      assigneeAgentId: agentId,
      checkoutRunId: null,
    });
  });

  it("checkout adoption of a stale executionRunId preserves startedAt on in_progress issues", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const failedRunId = randomUUID();
    const successorRunId = randomUUID();
    const originalStartedAt = new Date("2026-06-10T09:30:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      {
        id: failedRunId,
        companyId,
        agentId,
        status: "failed",
        invocationSource: "manual",
        finishedAt: new Date("2026-06-10T10:05:00.000Z"),
      },
      {
        id: successorRunId,
        companyId,
        agentId,
        status: "running",
        invocationSource: "manual",
        startedAt: new Date("2026-06-10T10:07:00.000Z"),
      },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stale execution lock on in-progress issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      startedAt: originalStartedAt,
      executionRunId: failedRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date("2026-06-10T10:00:00.000Z"),
    });

    await expect(svc.checkout(issueId, agentId, ["in_progress"], successorRunId))
      .resolves.toMatchObject({
        status: "in_progress",
        checkoutRunId: successorRunId,
        executionRunId: successorRunId,
      });

    const row = await db
      .select({ startedAt: issues.startedAt })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(row?.startedAt?.toISOString()).toBe(originalStartedAt.toISOString());
  });

  it("does not let runless stale-lock retry steal a concurrent reassignment", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const reassignedAgentId = randomUUID();
    const issueId = randomUUID();
    const failedRunId = randomUUID();
    const triggerName = `test_reassign_on_clear_${randomUUID().replace(/-/g, "_")}`;
    const functionName = `${triggerName}_fn`;

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "CodexCoder",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: reassignedAgentId,
        companyId,
        name: "Reviewer",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(heartbeatRuns).values({
      id: failedRunId,
      companyId,
      agentId,
      status: "failed",
      invocationSource: "manual",
      finishedAt: new Date("2026-06-10T10:05:00.000Z"),
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stale execution lock reassigned during clear",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      executionRunId: failedRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date("2026-06-10T10:00:00.000Z"),
    });

    await db.execute(sql.raw(`
      CREATE FUNCTION ${functionName}() RETURNS trigger AS $$
      BEGIN
        IF OLD.id = '${issueId}'::uuid
          AND OLD.execution_run_id = '${failedRunId}'::uuid
          AND NEW.execution_run_id IS NULL
        THEN
          NEW.assignee_agent_id := '${reassignedAgentId}'::uuid;
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER ${triggerName}
      BEFORE UPDATE ON issues
      FOR EACH ROW EXECUTE FUNCTION ${functionName}();
    `));

    try {
      await expect(svc.checkout(issueId, agentId, ["in_progress"], null))
        .rejects.toMatchObject({ status: 409 });

      const row = await db
        .select({
          assigneeAgentId: issues.assigneeAgentId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      expect(row).toMatchObject({
        assigneeAgentId: reassignedAgentId,
        executionRunId: null,
      });
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON issues;`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}();`));
    }
  });

  it("checkout adoption of a stale checkoutRunId preserves the issue's assigneeUserId", async () => {
    // Regression for PR #2482 checkout-adoption review finding: any adoption
    // helper that re-locks an existing in_progress issue (e.g. when the prior
    // checkout/execution run is terminal) must not strip the row's
    // assigneeUserId. We exercise this via the adoptStaleCheckoutRun path,
    // which fires when checkoutRunId points at a terminal run while
    // executionRunId still points at a different, non-terminal run.
    const companyId = randomUUID();
    const agentId = randomUUID();
    const userId = randomUUID();
    const issueId = randomUUID();
    const failedCheckoutRunId = randomUUID();
    const queuedExecutionRunId = randomUUID();
    const successorRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      {
        id: failedCheckoutRunId,
        companyId,
        agentId,
        status: "failed",
        invocationSource: "manual",
        finishedAt: new Date("2026-06-10T10:05:00.000Z"),
      },
      {
        id: queuedExecutionRunId,
        companyId,
        agentId,
        status: "queued",
        invocationSource: "manual",
      },
      {
        id: successorRunId,
        companyId,
        agentId,
        status: "running",
        invocationSource: "manual",
        startedAt: new Date("2026-06-10T10:07:00.000Z"),
      },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stale checkout lock with user co-assignee",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      assigneeUserId: userId,
      checkoutRunId: failedCheckoutRunId,
      executionRunId: queuedExecutionRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date("2026-06-10T10:00:00.000Z"),
    });

    const result = await svc.checkout(issueId, agentId, ["todo", "in_progress"], successorRunId);
    expect(result).toBeTruthy();

    const row = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toMatchObject({
      status: "in_progress",
      assigneeAgentId: agentId,
      assigneeUserId: userId,
      checkoutRunId: successorRunId,
      executionRunId: successorRunId,
    });
  });
});

describeEmbeddedPostgres("accepted plan decomposition", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-accepted-plan-decomposition-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  }, 120_000);

  afterEach(async () => {
    await db.delete(issuePlanDecompositions);
    await db.delete(issueThreadInteractions);
    await db.delete(issueDocuments);
    await db.delete(documentRevisions);
    await db.delete(documents);
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(issueInboxArchives);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(goals);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedAcceptedPlanContext() {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const assigneeAgentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Accepted plan decomposition",
      level: "task",
      status: "active",
    });

    return { companyId, goalId, assigneeAgentId };
  }

  async function seedAcceptedPlanIssue(args?: {
    companyId?: string;
    goalId?: string;
    assigneeAgentId?: string;
    sourceIssueId?: string;
    issueTitle?: string;
    workMode?: IssueWorkMode;
  }) {
    const companyId = args?.companyId ?? randomUUID();
    const goalId = args?.goalId ?? randomUUID();
    const assigneeAgentId = args?.assigneeAgentId ?? randomUUID();
    const sourceIssueId = args?.sourceIssueId ?? randomUUID();
    const planDocumentId = randomUUID();
    const acceptedPlanRevisionId = randomUUID();
    const acceptedInteractionId = randomUUID();

    if (!args?.companyId || !args?.goalId || !args?.assigneeAgentId) {
      await db.insert(companies).values({
        id: companyId,
        defaultResponsibleUserId: "responsible-user",
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      });
      await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
      await db.insert(agents).values({
        id: assigneeAgentId,
        companyId,
        name: "CodexCoder",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      await db.insert(goals).values({
        id: goalId,
        companyId,
        title: "Accepted plan decomposition",
        level: "task",
        status: "active",
      });
    }

    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      goalId,
      title: args?.issueTitle ?? "Planning issue",
      status: "in_progress",
      priority: "medium",
      workMode: args?.workMode ?? "planning",
      assigneeAgentId: assigneeAgentId,
    });
    await db.insert(documents).values({
      id: planDocumentId,
      companyId,
      title: "Plan",
      format: "markdown",
      latestBody: "Plan body",
      latestRevisionId: acceptedPlanRevisionId,
      latestRevisionNumber: 1,
      createdByAgentId: assigneeAgentId,
      updatedByAgentId: assigneeAgentId,
    });
    await db.insert(documentRevisions).values({
      id: acceptedPlanRevisionId,
      companyId,
      documentId: planDocumentId,
      revisionNumber: 1,
      title: "Plan",
      format: "markdown",
      body: "Plan body",
      createdByAgentId: assigneeAgentId,
    });
    await db.insert(issueDocuments).values({
      companyId,
      issueId: sourceIssueId,
      documentId: planDocumentId,
      key: "plan",
    });
    await db.insert(issueThreadInteractions).values({
      id: acceptedInteractionId,
      companyId,
      issueId: sourceIssueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        prompt: "Approve this plan?",
        target: {
          type: "issue_document",
          issueId: sourceIssueId,
          documentId: planDocumentId,
          key: "plan",
          revisionId: acceptedPlanRevisionId,
          revisionNumber: 1,
        },
      },
      result: {
        version: 1,
        outcome: "accepted",
      },
      resolvedAt: new Date(),
      createdByUserId: "local-board",
      resolvedByUserId: "local-board",
    });

    return { companyId, sourceIssueId, acceptedPlanRevisionId, assigneeAgentId };
  }

  async function getAcceptedPlanClaim(sourceIssueId: string) {
    return db
      .select()
      .from(issuePlanDecompositions)
      .where(eq(issuePlanDecompositions.sourceIssueId, sourceIssueId))
      .then((rows) => rows[0] ?? null);
  }

  it("reuses the same child issue set on repeat decomposition attempts for an accepted plan revision", async () => {
    const { companyId, sourceIssueId, acceptedPlanRevisionId, assigneeAgentId } = await seedAcceptedPlanIssue();

    const children = [
      {
        title: "Implement the claim table",
        status: "todo" as const,
        workMode: "standard" as const,
        priority: "medium" as const,
        assigneeAgentId,
      },
      {
        title: "Add decomposition route tests",
        status: "todo" as const,
        workMode: "standard" as const,
        priority: "medium" as const,
      },
    ];

    const first = await svc.decomposeAcceptedPlan(sourceIssueId, {
      acceptedPlanRevisionId,
      children,
      actorAgentId: assigneeAgentId,
    });

    expect(first.decomposition).not.toHaveProperty("requestedChildren");
    expect(first.childIssueIds).toHaveLength(2);
    expect(first.newlyCreatedIssues).toHaveLength(2);
    expect(first.decomposition.status).toBe("completed");

    const second = await svc.decomposeAcceptedPlan(sourceIssueId, {
      acceptedPlanRevisionId,
      children,
      actorAgentId: assigneeAgentId,
    });

    expect(second.childIssueIds).toEqual(first.childIssueIds);
    expect(second.newlyCreatedIssues).toHaveLength(0);
    expect(second.decomposition.status).toBe("completed");

    const persistedClaims = await db
      .select()
      .from(issuePlanDecompositions)
      .where(eq(issuePlanDecompositions.sourceIssueId, sourceIssueId));
    expect(persistedClaims).toHaveLength(1);
    expect(persistedClaims[0]?.requestedChildCount).toBe(2);
    expect(persistedClaims[0]?.childIssueIds).toEqual(first.childIssueIds);

    const childrenRows = await db
      .select({ id: issues.id, title: issues.title })
      .from(issues)
      .where(eq(issues.parentId, sourceIssueId));
    expect(childrenRows).toHaveLength(2);
    expect(childrenRows.map((row) => row.id).sort()).toEqual([...first.childIssueIds].sort());

    const companyIssues = await svc.list(companyId, { parentId: sourceIssueId });
    expect(companyIssues).toHaveLength(2);
  });

  it("rejects a different child set for the same accepted plan fingerprint", async () => {
    const { sourceIssueId, acceptedPlanRevisionId, assigneeAgentId } = await seedAcceptedPlanIssue();

    await svc.decomposeAcceptedPlan(sourceIssueId, {
      acceptedPlanRevisionId,
      children: [
        {
          title: "Implement the claim table",
          status: "todo",
          workMode: "standard",
          priority: "medium",
        },
      ],
      actorAgentId: assigneeAgentId,
    });

    await expect(svc.decomposeAcceptedPlan(sourceIssueId, {
      acceptedPlanRevisionId,
      children: [
        {
          title: "Implement the claim table",
          status: "todo",
          workMode: "standard",
          priority: "medium",
        },
        {
          title: "This duplicate should be rejected",
          status: "todo",
          workMode: "standard",
          priority: "medium",
        },
      ],
      actorAgentId: assigneeAgentId,
    })).rejects.toMatchObject({
      status: 409,
    });
  });

  it("allows accepted-plan decomposition on a standard-work issue with an accepted plan document", async () => {
    const { sourceIssueId, acceptedPlanRevisionId, assigneeAgentId } = await seedAcceptedPlanIssue({
      workMode: "standard",
      issueTitle: "Implement after planning",
    });

    const result = await svc.decomposeAcceptedPlan(sourceIssueId, {
      acceptedPlanRevisionId,
      children: [
        {
          title: "Implement the approved first slice",
          status: "todo",
          workMode: "standard",
          priority: "medium",
        },
      ],
      actorAgentId: assigneeAgentId,
    });

    expect(result.childIssueIds).toHaveLength(1);
    expect(result.newlyCreatedIssues).toHaveLength(1);
    expect(result.decomposition.status).toBe("completed");
  });

  it("serializes concurrent accepted-plan retries for the same parent issue without duplicate children", async () => {
    const { sourceIssueId, acceptedPlanRevisionId, assigneeAgentId } = await seedAcceptedPlanIssue();
    const children = [
      {
        title: "Persist exact-once decomposition claim",
        status: "todo" as const,
        workMode: "standard" as const,
        priority: "medium" as const,
      },
      {
        title: "Guard concurrent retry callers",
        status: "todo" as const,
        workMode: "standard" as const,
        priority: "medium" as const,
      },
    ];

    const initial = await svc.decomposeAcceptedPlan(sourceIssueId, {
      acceptedPlanRevisionId,
      children,
      actorAgentId: assigneeAgentId,
    });
    const claim = await getAcceptedPlanClaim(sourceIssueId);
    expect(claim).not.toBeNull();

    for (const childIssueId of initial.childIssueIds) {
      await db.delete(issues).where(eq(issues.id, childIssueId));
    }
    await db
      .update(issuePlanDecompositions)
      .set({
        status: "in_flight",
        childIssueIds: [],
        completedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(issuePlanDecompositions.id, claim!.id));

    const svcA = issueService(db);
    const svcB = issueService(db);
    const [first, second] = await Promise.all([
      svcA.decomposeAcceptedPlan(sourceIssueId, {
        acceptedPlanRevisionId,
        children,
        actorAgentId: assigneeAgentId,
      }),
      svcB.decomposeAcceptedPlan(sourceIssueId, {
        acceptedPlanRevisionId,
        children,
        actorAgentId: assigneeAgentId,
      }),
    ]);

    expect(first.childIssueIds).toEqual(second.childIssueIds);
    expect(first.childIssueIds).toHaveLength(2);
    expect(first.newlyCreatedIssues.length + second.newlyCreatedIssues.length).toBe(2);

    const persistedClaim = await getAcceptedPlanClaim(sourceIssueId);
    expect(persistedClaim?.status).toBe("completed");
    expect(persistedClaim?.childIssueIds).toEqual(first.childIssueIds);

    const childrenRows = await db
      .select({ id: issues.id, title: issues.title })
      .from(issues)
      .where(eq(issues.parentId, sourceIssueId));
    expect(childrenRows).toHaveLength(2);
    expect(childrenRows.map((row) => row.id).sort()).toEqual([...first.childIssueIds].sort());
  });

  it("rejects another planning parent's accepted revision even when both issues share the assignee", async () => {
    const { companyId, goalId, assigneeAgentId } = await seedAcceptedPlanContext();
    const firstIssue = await seedAcceptedPlanIssue({
      companyId,
      goalId,
      assigneeAgentId,
      issueTitle: "Earlier accepted plan",
    });
    const secondIssue = await seedAcceptedPlanIssue({
      companyId,
      goalId,
      assigneeAgentId,
      issueTitle: "Later accepted plan",
    });

    await svc.decomposeAcceptedPlan(firstIssue.sourceIssueId, {
      acceptedPlanRevisionId: firstIssue.acceptedPlanRevisionId,
      children: [
        {
          title: "Decompose the first issue only",
          status: "todo",
          workMode: "standard",
          priority: "medium",
        },
      ],
      actorAgentId: assigneeAgentId,
    });

    await expect(svc.decomposeAcceptedPlan(secondIssue.sourceIssueId, {
      acceptedPlanRevisionId: firstIssue.acceptedPlanRevisionId,
      children: [
        {
          title: "This must not land on the second parent",
          status: "todo",
          workMode: "standard",
          priority: "medium",
        },
      ],
      actorAgentId: assigneeAgentId,
    })).rejects.toMatchObject({
      status: 422,
    });

    const secondIssueChildren = await db
      .select({ id: issues.id })
      .from(issues)
      .where(eq(issues.parentId, secondIssue.sourceIssueId));
    expect(secondIssueChildren).toHaveLength(0);
  });

  it("resumes partial child creation under the claimed fingerprint without duplicating completed children", async () => {
    const { sourceIssueId, acceptedPlanRevisionId, assigneeAgentId } = await seedAcceptedPlanIssue();
    const children = [
      {
        title: "Create the first child once",
        status: "todo" as const,
        workMode: "standard" as const,
        priority: "medium" as const,
      },
      {
        title: "Recreate only the missing tail child",
        status: "todo" as const,
        workMode: "standard" as const,
        priority: "medium" as const,
      },
    ];

    const initial = await svc.decomposeAcceptedPlan(sourceIssueId, {
      acceptedPlanRevisionId,
      children,
      actorAgentId: assigneeAgentId,
    });
    const claim = await getAcceptedPlanClaim(sourceIssueId);
    expect(claim).not.toBeNull();

    const [firstChildId, secondChildId] = initial.childIssueIds;
    expect(firstChildId).toBeTruthy();
    expect(secondChildId).toBeTruthy();

    await db.delete(issues).where(eq(issues.id, secondChildId!));
    await db
      .update(issuePlanDecompositions)
      .set({
        status: "in_flight",
        childIssueIds: [firstChildId!],
        completedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(issuePlanDecompositions.id, claim!.id));

    const retried = await svc.decomposeAcceptedPlan(sourceIssueId, {
      acceptedPlanRevisionId,
      children,
      actorAgentId: assigneeAgentId,
    });

    expect(retried.decomposition.status).toBe("completed");
    expect(retried.childIssueIds[0]).toBe(firstChildId);
    expect(retried.newlyCreatedIssues).toHaveLength(1);
    expect(retried.newlyCreatedIssues[0]?.title).toBe("Recreate only the missing tail child");

    const childrenRows = await db
      .select({ id: issues.id, title: issues.title })
      .from(issues)
      .where(eq(issues.parentId, sourceIssueId));
    expect(childrenRows).toHaveLength(2);
    expect(childrenRows.some((row) => row.id === firstChildId)).toBe(true);
    expect(childrenRows.map((row) => row.title).sort()).toEqual(children.map((child) => child.title).sort());
  });

  it("resumes a partial decomposition after reassignment when only actor metadata changes", async () => {
    const { companyId, sourceIssueId, acceptedPlanRevisionId, assigneeAgentId } = await seedAcceptedPlanIssue();
    const reassignedAgentId = randomUUID();
    await db.insert(agents).values({
      id: reassignedAgentId,
      companyId,
      name: "SecondCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const children = [
      {
        title: "Keep the original child",
        status: "todo" as const,
        workMode: "standard" as const,
        priority: "medium" as const,
        createdByAgentId: assigneeAgentId,
        actorAgentId: assigneeAgentId,
      },
      {
        title: "Create only the missing child after reassignment",
        status: "todo" as const,
        workMode: "standard" as const,
        priority: "medium" as const,
        createdByAgentId: assigneeAgentId,
        actorAgentId: assigneeAgentId,
      },
    ];

    const initial = await svc.decomposeAcceptedPlan(sourceIssueId, {
      acceptedPlanRevisionId,
      children,
      actorAgentId: assigneeAgentId,
    });
    const claim = await getAcceptedPlanClaim(sourceIssueId);
    const [firstChildId, secondChildId] = initial.childIssueIds;

    expect(claim).not.toBeNull();
    expect(firstChildId).toBeTruthy();
    expect(secondChildId).toBeTruthy();

    await db.delete(issues).where(eq(issues.id, secondChildId!));
    await db
      .update(issues)
      .set({ assigneeAgentId: reassignedAgentId, updatedAt: new Date() })
      .where(eq(issues.id, sourceIssueId));
    await db
      .update(issuePlanDecompositions)
      .set({
        status: "in_flight",
        childIssueIds: [firstChildId!],
        completedAt: null,
        ownerAgentId: assigneeAgentId,
        updatedAt: new Date(),
      })
      .where(eq(issuePlanDecompositions.id, claim!.id));

    const retried = await svc.decomposeAcceptedPlan(sourceIssueId, {
      acceptedPlanRevisionId,
      children: children.map((child) => ({
        ...child,
        createdByAgentId: reassignedAgentId,
        actorAgentId: reassignedAgentId,
      })),
      actorAgentId: reassignedAgentId,
    });

    expect(retried.decomposition.status).toBe("completed");
    expect(retried.decomposition.ownerAgentId).toBe(reassignedAgentId);
    expect(retried.childIssueIds[0]).toBe(firstChildId);
    expect(retried.newlyCreatedIssues).toHaveLength(1);
    expect(retried.newlyCreatedIssues[0]?.title).toBe("Create only the missing child after reassignment");

    const childrenRows = await db
      .select({ id: issues.id, title: issues.title, createdByAgentId: issues.createdByAgentId })
      .from(issues)
      .where(eq(issues.parentId, sourceIssueId))
      .orderBy(asc(issues.createdAt), asc(issues.id));
    expect(childrenRows).toHaveLength(2);
    expect(childrenRows.map((row) => row.id).sort()).toEqual([...retried.childIssueIds].sort());
    expect(childrenRows.find((row) => row.id !== firstChildId)?.createdByAgentId).toBe(reassignedAgentId);
  });

  it("preserves the existing live claim owner when another actor resumes the same fingerprint", async () => {
    const { companyId, sourceIssueId, acceptedPlanRevisionId, assigneeAgentId } = await seedAcceptedPlanIssue();
    const competingAgentId = randomUUID();
    const liveOwnerRunId = randomUUID();
    const competingRunId = randomUUID();
    await db.insert(agents).values({
      id: competingAgentId,
      companyId,
      name: "SecondCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      {
        id: liveOwnerRunId,
        companyId,
        agentId: assigneeAgentId,
        status: "running",
        invocationSource: "manual",
      },
      {
        id: competingRunId,
        companyId,
        agentId: competingAgentId,
        status: "running",
        invocationSource: "manual",
      },
    ]);

    const children = [
      {
        title: "Keep the first created child",
        status: "todo" as const,
        workMode: "standard" as const,
        priority: "medium" as const,
      },
      {
        title: "Create the missing second child",
        status: "todo" as const,
        workMode: "standard" as const,
        priority: "medium" as const,
      },
    ];

    const initial = await svc.decomposeAcceptedPlan(sourceIssueId, {
      acceptedPlanRevisionId,
      children,
      actorAgentId: assigneeAgentId,
      actorRunId: liveOwnerRunId,
    });
    const [firstChildId, secondChildId] = initial.childIssueIds;
    const claim = await getAcceptedPlanClaim(sourceIssueId);

    await db.delete(issues).where(eq(issues.id, secondChildId!));
    await db
      .update(issuePlanDecompositions)
      .set({
        status: "in_flight",
        childIssueIds: [firstChildId!],
        completedAt: null,
        ownerAgentId: assigneeAgentId,
        ownerRunId: liveOwnerRunId,
        updatedAt: new Date(),
      })
      .where(eq(issuePlanDecompositions.id, claim!.id));

    const retried = await svc.decomposeAcceptedPlan(sourceIssueId, {
      acceptedPlanRevisionId,
      children,
      actorAgentId: competingAgentId,
      actorRunId: competingRunId,
    });

    expect(retried.decomposition.status).toBe("completed");
    expect(retried.decomposition.ownerAgentId).toBe(assigneeAgentId);
    expect(retried.decomposition.ownerRunId).toBe(liveOwnerRunId);
  });

  it("lists persisted decompositions with child issue summaries", async () => {
    const { sourceIssueId, acceptedPlanRevisionId, assigneeAgentId } = await seedAcceptedPlanIssue();

    const initial = await svc.listAcceptedPlanDecompositions(sourceIssueId);
    expect(initial).toEqual([]);

    const result = await svc.decomposeAcceptedPlan(sourceIssueId, {
      acceptedPlanRevisionId,
      children: [
        {
          title: "Surface decomposition status in operator UI",
          status: "todo",
          workMode: "standard",
          priority: "medium",
        },
        {
          title: "Add regression coverage",
          status: "todo",
          workMode: "standard",
          priority: "medium",
        },
      ],
      actorAgentId: assigneeAgentId,
    });

    const decompositions = await svc.listAcceptedPlanDecompositions(sourceIssueId);
    expect(decompositions).toHaveLength(1);
    const [record] = decompositions;
    expect(record?.status).toBe("completed");
    expect(record?.acceptedPlanRevisionId).toBe(acceptedPlanRevisionId);
    expect(record?.acceptedPlanRevisionNumber).toBeTypeOf("number");
    expect(record?.childIssues.map((child) => child.id).sort()).toEqual(
      [...result.childIssueIds].sort(),
    );
    expect(record).not.toHaveProperty("requestedChildren");
    expect(record?.childIssues.every((child) => typeof child.title === "string")).toBe(true);
  });
});

describeEmbeddedPostgres("issueService.assertCheckoutOwner stale checkout adoption", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issues-checkout-owner-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  }, 120_000);

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(issueInboxArchives);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(goals);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedOwnershipIssue(params: {
    checkoutStatus: "running" | "failed" | "timed_out";
    actorRunStatus?: "queued" | "running" | "failed" | "timed_out" | "succeeded" | "scheduled_retry";
    assigneeMatchesActor?: boolean;
  }) {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const actorAgentId = params.assigneeMatchesActor === false ? randomUUID() : assigneeAgentId;
    const staleRunId = randomUUID();
    const actorRunId = randomUUID();
    const issueId = randomUUID();
    const actorRunStatus = params.actorRunStatus ?? "running";

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    const agentRows = [
      {
        id: assigneeAgentId,
        companyId,
        name: "Assignee",
        role: "engineer" as const,
        status: "active" as const,
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ];
    if (actorAgentId !== assigneeAgentId) {
      agentRows.push({
        id: actorAgentId,
        companyId,
        name: "Actor",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
    }
    await db.insert(agents).values(agentRows);
    await db.insert(heartbeatRuns).values([
      {
        id: staleRunId,
        companyId,
        agentId: assigneeAgentId,
        status: params.checkoutStatus,
        invocationSource: "manual",
        finishedAt: params.checkoutStatus === "running" ? null : new Date(),
      },
      {
        id: actorRunId,
        companyId,
        agentId: actorAgentId,
        status: actorRunStatus,
        invocationSource: "manual",
        // `scheduled_retry` with startedAt set is the retry ladder parking a run
        // that DID start: not reapable, yet refused by the grant gate.
        startedAt: actorRunStatus === "running" || actorRunStatus === "scheduled_retry" ? new Date() : null,
        finishedAt: actorRunStatus === "queued" || actorRunStatus === "running" || actorRunStatus === "scheduled_retry" ? null : new Date(),
      },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Checkout owner recovery",
      status: "in_progress",
      priority: "high",
      assigneeAgentId,
      checkoutRunId: staleRunId,
      executionRunId: staleRunId,
      executionLockedAt: new Date(),
      executionAgentNameKey: "assignee",
    });

    return { issueId, assigneeAgentId, actorAgentId, staleRunId, actorRunId };
  }

  it("lets the current assignee adopt a stale terminal checkout owner", async () => {
    const seeded = await seedOwnershipIssue({ checkoutStatus: "failed" });

    const ownership = await svc.assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId);

    expect(ownership.checkoutRunId).toBe(seeded.actorRunId);
    expect(ownership.executionRunId).toBe(seeded.actorRunId);
    expect(ownership.adoptedFromRunId).toBeNull();

    // This is the same legacy markerless in_progress shape as the normal
    // checkout fallback. Ownership adoption is a new checkout claim too, so it
    // must record the fallback tier for the eventual release.
    const row = await db
      .select({ checkoutRestoreStatus: issues.checkoutRestoreStatus })
      .from(issues)
      .where(eq(issues.id, seeded.issueId))
      .then((rows) => rows[0]);
    expect(row?.checkoutRestoreStatus).toBe("todo");
  });

  it("treats timed_out checkout owners as stale and recoverable", async () => {
    const seeded = await seedOwnershipIssue({ checkoutStatus: "timed_out" });

    const ownership = await svc.assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId);

    expect(ownership.checkoutRunId).toBe(seeded.actorRunId);
    expect(ownership.adoptedFromRunId).toBeNull();
  });

  it("does not allow non-assignees to adopt stale checkout ownership", async () => {
    const seeded = await seedOwnershipIssue({ checkoutStatus: "failed", assigneeMatchesActor: false });

    await expect(
      svc.assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("keeps live checkout owners protected with a 409 conflict", async () => {
    const seeded = await seedOwnershipIssue({ checkoutStatus: "running" });

    await expect(
      svc.assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("does not let terminal actor runs adopt stale checkout ownership", async () => {
    const seeded = await seedOwnershipIssue({ checkoutStatus: "failed", actorRunStatus: "succeeded" });

    await expect(
      svc.assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId),
    ).rejects.toMatchObject({ status: 409 });

    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, seeded.issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      checkoutRunId: null,
      executionRunId: null,
    });
  });

  it("does not let queued actor runs adopt stale checkout ownership", async () => {
    const seeded = await seedOwnershipIssue({ checkoutStatus: "failed", actorRunStatus: "queued" });

    await expect(
      svc.assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId),
    ).rejects.toMatchObject({ status: 409 });

    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, seeded.issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      checkoutRunId: null,
      executionRunId: null,
    });
  });

  // BLO-28441: a run the server has already marked terminal keeps executing for
  // ~10 minutes and its comments still succeed, so it publishes analysis derived
  // from a state the server considers dead. The guard's refusal is correct; what
  // was missing was any way for the caller to learn the refusal is about ITSELF.
  //
  // Note this lands in the no-holder branch on purpose: the ladder releases the
  // dead holder's lock in the same call, so both lock columns read null and the
  // pre-BLO-28441 remediation told a run that can never succeed to "retry once".
  it("names the actor's own terminal run status in the ownership 409", async () => {
    const seeded = await seedOwnershipIssue({ checkoutStatus: "failed", actorRunStatus: "succeeded" });

    await expect(
      svc.assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId),
    ).rejects.toMatchObject({
      status: 409,
      details: {
        actorRunId: seeded.actorRunId,
        actorRunStatus: "succeeded",
      },
    });

    const err = await svc
      .assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId)
      .then(() => null, (caught) => caught as { details?: Record<string, unknown> });
    // The caller must be able to act on this without further investigation, so
    // the hoisted remediation has to blame the caller's run, not the holder.
    expect(String(err?.details?.remediation)).toContain(seeded.actorRunId);
    expect(String(err?.details?.remediation)).toContain("succeeded");
  });

  it("names a started run parked in scheduled_retry as dead, not retryable", async () => {
    // `runningCheckoutExecutionPatch` refuses anything but `running`; a run the
    // retry ladder parked in `scheduled_retry` after it started is refused just
    // the same, yet it is not reapable (startedAt is set), so gating the
    // remediation on reapability sent it back to "retry once" -- a retry that
    // can never succeed. This fixture keeps the actor run distinct from the
    // holder on purpose: a parked run that is its OWN holder is granted by
    // `resolveSameRunOwnership` before any status check and never gets here
    // (BLO-35402).
    const seeded = await seedOwnershipIssue({ checkoutStatus: "failed", actorRunStatus: "scheduled_retry" });

    const err = await svc
      .assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId)
      .then(() => null, (caught) => caught as { status?: number; details?: Record<string, unknown> });
    expect(err?.status).toBe(409);
    expect(err?.details?.actorRunStatus).toBe("scheduled_retry");
    expect(String(err?.details?.remediation)).toContain(seeded.actorRunId);
    expect(String(err?.details?.remediation)).toContain("scheduled_retry");
    expect(String(err?.details?.remediation)).not.toContain("retry once");
  });

  it("reports the actor's run status without weakening the live-holder fence", async () => {
    // The adversarial twin: both runs genuinely live. The guard's DECISION must
    // be byte-identical to before — this is an observability change only, and a
    // widened guard would let a run the server declared dead seize a lock.
    const seeded = await seedOwnershipIssue({ checkoutStatus: "running", actorRunStatus: "running" });

    await expect(
      svc.assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId),
    ).rejects.toMatchObject({
      status: 409,
      details: {
        // Existing payload preserved: the BLOCKING run id must remain present.
        checkoutRunId: seeded.staleRunId,
        executionRunId: seeded.staleRunId,
        actorRunId: seeded.actorRunId,
        // A live actor is reported as live, and must NOT be told to stop working.
        actorRunStatus: "running",
        holderLiveness: "live",
      },
    });

    // The live holder still owns the row: nothing was adopted or released.
    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, seeded.issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      checkoutRunId: seeded.staleRunId,
      executionRunId: seeded.staleRunId,
    });
  });

  // BLO-28441 names both routes in its acceptance criterion. The PATCH-side
  // guard is pinned above; this pins the `POST /checkout` conflict, which is the
  // route the original wedge was discovered on. Without it, dropping the
  // `describeIssueLockConflict` spread from the checkout 409 passes the suite.
  it("names the actor's own terminal run status in the checkout 409", async () => {
    const seeded = await seedOwnershipIssue({ checkoutStatus: "running", actorRunStatus: "succeeded" });

    await expect(
      svc.checkout(seeded.issueId, seeded.actorAgentId, ["todo"], seeded.actorRunId),
    ).rejects.toMatchObject({
      status: 409,
      message: "Issue checkout conflict",
      details: {
        checkoutRunId: seeded.staleRunId,
        executionRunId: seeded.staleRunId,
        actorRunId: seeded.actorRunId,
        actorRunStatus: "succeeded",
        holderLiveness: "live",
      },
    });

    // The live holder still owns the row: the rejected checkout adopted nothing.
    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, seeded.issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      checkoutRunId: seeded.staleRunId,
      executionRunId: seeded.staleRunId,
    });
  });

  it("adopts unowned checkout after a concurrent stale-checkout clear wins the lock race", async () => {
    const seeded = await seedOwnershipIssue({ checkoutStatus: "failed" });
    await db
      .update(issues)
      .set({
        executionRunId: seeded.actorRunId,
        executionLockedAt: new Date(),
      })
      .where(eq(issues.id, seeded.issueId));

    const rowLocked = deferred<void>();
    const clearCanCommit = deferred<void>();

    const concurrentClear = db.transaction(async (tx) => {
      await tx.execute(
        sql`select ${issues.id} from ${issues} where ${issues.id} = ${seeded.issueId} for update`,
      );
      rowLocked.resolve();
      await clearCanCommit.promise;
      await tx
        .update(issues)
        .set({
          checkoutRunId: null,
          executionRunId: seeded.actorRunId,
          executionLockedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(issues.id, seeded.issueId));
    });

    await rowLocked.promise;

    const ownershipPromise = svc.assertCheckoutOwner(seeded.issueId, seeded.actorAgentId, seeded.actorRunId);
    await new Promise((resolve) => setTimeout(resolve, 10));
    clearCanCommit.resolve();
    await concurrentClear;

    const ownership = await ownershipPromise;
    expect(ownership.checkoutRunId).toBe(seeded.actorRunId);
    expect(ownership.executionRunId).toBe(seeded.actorRunId);
    expect(ownership.adoptedFromRunId).toBeNull();

    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, seeded.issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      checkoutRunId: seeded.actorRunId,
      executionRunId: seeded.actorRunId,
    });
  });

});

// BLO-18797 review follow-up #2 (Ally, PR #814). The delegate-recovery PATCH is
// authorized *because* the row reads `blocked` — i.e. nobody is actively
// running it. The route loads that snapshot well before issueService.update
// re-reads and writes by id, and under READ COMMITTED a concurrent assignee
// checkout can commit in the gap. Without a write-time precondition the
// recovery would clear the blockers and stamp `todo` over a live run, which is
// precisely the active-run protection the narrow patch shape exists to
// preserve. These exercise the guard against a real row whose status changes
// underneath, rather than a mocked service.
describeEmbeddedPostgres("issueService.update expectedCurrentStatus (BLO-18797)", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issues-expected-status-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  });

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(issueInboxArchives);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(goals);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedBlockedIssue() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "MulticastEngineer",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    // issues.execution_run_id carries an FK to heartbeat_runs, so the stand-in
    // checkout below needs a real run row to point at.
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "manual",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Delegate recovery target",
      status: "blocked",
      priority: "critical",
      assigneeAgentId: agentId,
    });

    return { companyId, agentId, issueId, runId };
  }

  it("applies the update when the row still carries the expected status", async () => {
    const { issueId } = await seedBlockedIssue();

    const updated = await svc.update(issueId, {
      status: "todo",
      blockedByIssueIds: [],
      expectedCurrentStatus: "blocked",
    });

    expect(updated?.status).toBe("todo");
  });

  it("rejects with 409 when the row left the expected status before the write", async () => {
    const { issueId, runId } = await seedBlockedIssue();

    // Stand in for the concurrent assignee checkout that lands between the
    // route's authorization snapshot and this write.
    await db
      .update(issues)
      .set({ status: "in_progress", executionRunId: runId, executionAgentNameKey: "multicastengineer" })
      .where(eq(issues.id, issueId));

    await expect(
      svc.update(issueId, {
        status: "todo",
        blockedByIssueIds: [],
        expectedCurrentStatus: "blocked",
      }),
    ).rejects.toMatchObject({ status: 409 });

    // The live run must survive untouched — a 409 that still clobbered the row
    // would defeat the whole point of the guard.
    const row = await db
      .select({ status: issues.status, executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.status).toBe("in_progress");
    expect(row?.executionRunId).toBe(runId);
  });

  it("rejects with 409 when the row is reassigned before the write, leaving blockers intact", async () => {
    const { companyId, issueId, agentId } = await seedBlockedIssue();

    const blockerId = randomUUID();
    await db.insert(issues).values({
      id: blockerId,
      companyId,
      title: "Upstream blocker",
      status: "todo",
      priority: "high",
    });
    await db.insert(issueRelations).values({
      id: randomUUID(),
      companyId,
      issueId: blockerId,
      relatedIssueId: issueId,
      type: "blocks",
    });

    // allow_manager_chain was granted because the assignee was a report of the
    // actor. Hand the row to an unrelated agent while it stays `blocked`: an
    // id+status predicate alone would still match, and the manager would clear
    // a stranger's blockers under a grant that no longer holds.
    const unrelatedAgentId = randomUUID();
    await db.insert(agents).values({
      id: unrelatedAgentId,
      companyId,
      name: "UnrelatedEngineer",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.update(issues).set({ assigneeAgentId: unrelatedAgentId }).where(eq(issues.id, issueId));

    await expect(
      svc.update(issueId, {
        status: "todo",
        blockedByIssueIds: [],
        expectedCurrentStatus: "blocked",
        expectedCurrentAssigneeAgentId: agentId,
      }),
    ).rejects.toMatchObject({ status: 409 });

    const row = await db
      .select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.status).toBe("blocked");
    expect(row?.assigneeAgentId).toBe(unrelatedAgentId);

    const remainingBlockers = await db
      .select({ issueId: issueRelations.issueId })
      .from(issueRelations)
      .where(eq(issueRelations.relatedIssueId, issueId));
    expect(remainingBlockers.map((relation) => relation.issueId)).toEqual([blockerId]);
  });

  it("leaves ordinary updates unguarded when no expected status is supplied", async () => {    const { issueId } = await seedBlockedIssue();

    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId));

    const updated = await svc.update(issueId, { title: "Renamed without a precondition" });

    expect(updated?.title).toBe("Renamed without a precondition");
    expect(updated?.status).toBe("in_progress");
  });

  // BLO-22876 review: the manager-chain reroute grant is conditioned on the
  // assignee being non-invokable, and that status lives in `agents` — a WHERE
  // clause on `issues` cannot pin it. These cover the paused-to-active race
  // between the route's eligibility read and this write.
  it("applies the reroute when the assignee is still non-invokable at write time", async () => {
    const { companyId, issueId, agentId } = await seedBlockedIssue();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));

    const successorAgentId = randomUUID();
    await db.insert(agents).values({
      id: successorAgentId,
      companyId,
      name: "SuccessorEngineer",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const updated = await svc.update(issueId, {
      assigneeAgentId: successorAgentId,
      expectedCurrentAssigneeAgentId: agentId,
      expectedCurrentAssigneeAgentNonInvokable: true,
    });

    expect(updated?.assigneeAgentId).toBe(successorAgentId);
  });

  it.each([
    ["reassign", (successorAgentId: string) => ({ assigneeAgentId: successorAgentId })],
    ["cancel", () => ({ status: "cancelled" as const })],
  ])(
    "rejects a manager-chain %s with 409 when the assignee is resumed before the write",
    async (_kind, buildPatch) => {
      const { companyId, issueId, agentId } = await seedBlockedIssue();
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));

      const successorAgentId = randomUUID();
      await db.insert(agents).values({
        id: successorAgentId,
        companyId,
        name: "SuccessorEngineer",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });

      // Stand in for the concurrent resume that lands between the route's
      // `agentsSvc.getById()` eligibility read and this write. Without the
      // locked re-read the manager would reassign or cancel an issue held by a
      // live report, which the ordinary issue:mutate boundary denies.
      await db.update(agents).set({ status: "running" }).where(eq(agents.id, agentId));

      await expect(
        svc.update(issueId, {
          ...buildPatch(successorAgentId),
          expectedCurrentAssigneeAgentId: agentId,
          expectedCurrentAssigneeAgentNonInvokable: true,
        }),
      ).rejects.toMatchObject({ status: 409 });

      const row = await db
        .select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]);
      expect(row?.status).toBe("blocked");
      expect(row?.assigneeAgentId).toBe(agentId);
    },
  );
});

describeEmbeddedPostgres("issueService cross-company parentId (BLO-28635)", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issues-xcompany-parent-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  });

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(issueInboxArchives);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(goals);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany(name: string) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      defaultResponsibleUserId: "responsible-user",
      name,
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function seedIssue(companyId: string, title: string) {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title,
      status: "todo",
      priority: "medium",
    });
    return issueId;
  }

  it("rejects a foreign parentId on create and persists nothing", async () => {
    const homeCompanyId = await seedCompany("Home");
    const foreignCompanyId = await seedCompany("Foreign");
    const foreignParentId = await seedIssue(foreignCompanyId, "Foreign parent");
    // Supplying inheritExecutionWorkspaceFromIssueId is the API-reachable shape
    // that used to slip past: it steers the workspace-inheritance read away from
    // parentId, which was the only thing incidentally rejecting a foreign parent.
    const workspaceSourceId = await seedIssue(homeCompanyId, "Workspace source");

    await expect(
      svc.create(homeCompanyId, {
        title: "Child of another company's issue",
        parentId: foreignParentId,
        inheritExecutionWorkspaceFromIssueId: workspaceSourceId,
      } as Parameters<typeof svc.create>[1]),
    ).rejects.toMatchObject({ status: 422 });

    const created = await db
      .select({ id: issues.id })
      .from(issues)
      .where(eq(issues.companyId, homeCompanyId));
    expect(created.map((row) => row.id)).toEqual([workspaceSourceId]);
  });

  it("rejects a foreign parentId on update without partially persisting the patch", async () => {
    const homeCompanyId = await seedCompany("Home");
    const foreignCompanyId = await seedCompany("Foreign");
    const foreignParentId = await seedIssue(foreignCompanyId, "Foreign parent");
    const issueId = await seedIssue(homeCompanyId, "Original title");

    await expect(
      svc.update(issueId, { title: "Patched title", parentId: foreignParentId }),
    ).rejects.toMatchObject({ status: 422 });

    const row = await db
      .select({ title: issues.title, parentId: issues.parentId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.title).toBe("Original title");
    expect(row?.parentId).toBeNull();
  });

  it("still accepts a same-company parentId on create", async () => {
    const companyId = await seedCompany("Home");
    const parentId = await seedIssue(companyId, "Local parent");

    const child = await svc.create(companyId, {
      title: "Local child",
      parentId,
    } as Parameters<typeof svc.create>[1]);

    expect(child.parentId).toBe(parentId);
  });

  it("does not leak a foreign ancestor through getAncestors", async () => {
    const homeCompanyId = await seedCompany("Home");
    const foreignCompanyId = await seedCompany("Foreign");
    const foreignParentId = await seedIssue(foreignCompanyId, "Foreign parent secrets");
    const childId = randomUUID();
    // Written straight to the table: the guard above now refuses to mint this
    // shape, but the historical rows repaired by 0255 look exactly like it.
    await db.insert(issues).values({
      id: childId,
      companyId: homeCompanyId,
      parentId: foreignParentId,
      title: "Child with a foreign parent",
      status: "todo",
      priority: "medium",
    });

    const ancestors = await svc.getAncestors(childId);

    expect(ancestors).toEqual([]);
  });

  it("does not return a foreign project or its workspaces for an ancestor that stores one", async () => {
    const homeCompanyId = await seedCompany("Home");
    const foreignCompanyId = await seedCompany("Foreign");
    const foreignProjectId = randomUUID();
    await db.insert(projects).values({ id: foreignProjectId, companyId: foreignCompanyId, name: "Foreign project", status: "planned" });
    await db.insert(projectWorkspaces).values({ id: randomUUID(), companyId: foreignCompanyId, projectId: foreignProjectId, name: "Foreign ws" });
    const parentId = randomUUID();
    // Direct insert: assertValidIssueProject refuses this shape on new writes; only a stored row can carry it.
    await db.insert(issues).values({
      id: parentId, companyId: homeCompanyId, projectId: foreignProjectId,
      title: "Home parent with foreign project", status: "todo", priority: "medium",
    });
    const childId = randomUUID();
    await db.insert(issues).values({
      id: childId, companyId: homeCompanyId, parentId, title: "Child", status: "todo", priority: "medium",
    });

    const ancestors = await svc.getAncestors(childId);

    expect(ancestors).toHaveLength(1);
    expect(ancestors[0]?.project).toBeNull();
  });
});
