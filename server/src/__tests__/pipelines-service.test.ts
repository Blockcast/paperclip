import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  executionWorkspaces,
  heartbeatRuns,
  instanceSettings,
  issueComments,
  issues,
  pipelineAutomationExecutions,
  pipelineCaseBlockers,
  pipelineCaseIssueLinks,
  pipelineCaseEvents,
  pipelineCases,
  pipelineStages,
  pipelineTransitions,
  pipelines,
  projectWorkspaces,
  projects,
  routineRuns,
  routineRevisions,
  routines,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { REDACTED_SENTINEL } from "../services/secret-sentinel.js";
import {
  PIPELINE_AUTOMATION_DEFAULT_TITLE_TEMPLATE,
  descendantCaseIds,
  hasChildrenTerminalEventForRollup,
  pipelineService,
  type PipelineActor,
} from "../services/pipelines.ts";
import {
  loadDescendantActiveWorkCountsForCases,
  loadPipelineDescendantActiveWorkCounts,
} from "../services/pipelines-aggregation.ts";
import { routineService } from "../services/routines.ts";
import { instanceSettingsService } from "../services/instance-settings.ts";
import { subscribeCompanyLiveEvents } from "../services/live-events.ts";
import { logger } from "../middleware/logger.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres pipeline service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("pipelineService", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof pipelineService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  const userActor: PipelineActor = { type: "user", userId: "board-user" };
  const cancelledRunIds: string[] = [];
  const noopHeartbeat = {
    wakeup: async () => null,
    cancelRun: async (runId: string, reason?: string, options?: { errorCode?: string }) => {
      cancelledRunIds.push(runId);
      const [cancelled] = await db
        .update(heartbeatRuns)
        .set({
          status: "cancelled",
          finishedAt: new Date(),
          error: reason ?? null,
          errorCode: options?.errorCode ?? "cancelled",
        })
        .where(eq(heartbeatRuns.id, runId))
        .returning();
      await db
        .update(issues)
        .set({
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
          checkoutRunId: null,
        })
        .where(eq(issues.executionRunId, runId));
      return cancelled ?? null;
    },
  };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-pipelines-service-");
    db = createDb(tempDb.connectionString);
    svc = pipelineService(db, { heartbeat: noopHeartbeat });
  });

  afterEach(async () => {
    cancelledRunIds.length = 0;
    await db.delete(pipelineAutomationExecutions);
    await db.delete(pipelineCaseBlockers);
    await db.delete(pipelineCaseIssueLinks);
    await db.delete(pipelineCaseEvents);
    await db.delete(pipelineCases);
    await db.delete(pipelineTransitions);
    await db.delete(pipelineStages);
    await db.delete(pipelines);
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(routineRuns);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(routines);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(instanceSettings);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const [company] = await db.insert(companies).values({
      name: "Pipeline Co",
      issuePrefix: `P${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "board-user",
    }).returning();
    return company!;
  }

  async function seedPipeline(options?: { enforceTransitions?: boolean }) {
    const company = await seedCompany();
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: `content-${randomUUID().slice(0, 8)}`,
      name: "Content",
      enforceTransitions: options?.enforceTransitions ?? false,
      actor: userActor,
    });
    const stages = await svc.listStages(company.id, pipeline.id);
    return { company, pipeline, stages, byKey: new Map(stages.map((stage) => [stage.key, stage])) };
  }

  async function seedRoutine(companyId: string, title = "Routine") {
    const [agent] = await db.insert(agents).values({
      companyId,
      name: `${title} Agent`,
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    }).returning();
    return routineService(db, { heartbeat: noopHeartbeat }).create(companyId, {
      projectId: null,
      goalId: null,
      parentIssueId: null,
      title,
      description: null,
      assigneeAgentId: agent!.id,
      priority: "medium",
      status: "active",
      concurrencyPolicy: "always_enqueue",
      catchUpPolicy: "skip_missed",
    }, {});
  }

  async function eventCount(caseId: string) {
    const [{ count }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(pipelineCaseEvents)
      .where(eq(pipelineCaseEvents.caseId, caseId));
    return count ?? 0;
  }

  // Each commit that wrote a case event stays open for a second, so writers started together overlap.
  async function withSlowCommits(run: () => Promise<unknown>) {
    await db.execute(sql`create function slow_commit() returns trigger language plpgsql as $$ begin perform pg_sleep(1); return null; end $$`);
    await db.execute(sql`create constraint trigger slow_commit after insert on pipeline_case_events
      deferrable initially deferred for each row execute function slow_commit()`);
    try {
      await run();
    } finally {
      await db.execute(sql`drop function slow_commit cascade`);
    }
  }

  // Holds the first writer inside its transaction before it records a matching event, then starts the second.
  async function raceAtEvent(when: string, first: () => Promise<unknown>, second: () => Promise<unknown>) {
    await db.execute(sql`create function pause_event() returns trigger language plpgsql as $$ begin perform pg_sleep(1); return new; end $$`);
    await db.execute(sql.raw(`create trigger pause_event before insert on pipeline_case_events
      for each row when (${when}) execute function pause_event()`));
    try {
      await Promise.all([first(), new Promise((resolve) => setTimeout(resolve, 300)).then(second)]);
    } finally {
      await db.execute(sql`drop function pause_event cascade`);
    }
  }

  async function seedLinkedIssue(input: {
    companyId: string;
    caseId: string;
    role: "origin" | "conversation" | "work" | "automation";
    status?: "backlog" | "todo" | "in_progress" | "in_review" | "done" | "blocked" | "cancelled";
    title?: string;
  }) {
    const [issue] = await db.insert(issues).values({
      companyId: input.companyId,
      title: input.title ?? `${input.role} issue`,
      status: input.status ?? "todo",
      priority: "medium",
    }).returning();
    await db.insert(pipelineCaseIssueLinks).values({
      companyId: input.companyId,
      caseId: input.caseId,
      issueId: issue!.id,
      role: input.role,
    });
    return issue!;
  }

  it("seeds default stages and protects non-empty stage deletion", async () => {
    const { company, pipeline, byKey } = await seedPipeline();

    expect([...byKey.keys()]).toEqual(["intake", "in_progress", "review", "done", "cancelled"]);
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "stage-delete",
      title: "Stage delete guard",
      actor: userActor,
    });

    await expect(
      svc.deleteStage({ companyId: company.id, pipelineId: pipeline.id, stageId: byKey.get("intake")!.id }),
    ).rejects.toMatchObject({ status: 422, details: { code: "stage_has_cases" } });

    await svc.deleteStage({
      companyId: company.id,
      pipelineId: pipeline.id,
      stageId: byKey.get("intake")!.id,
      moveCasesToStageId: byKey.get("in_progress")!.id,
    });
    const [moved] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, created.case.id));
    expect(moved!.stageId).toBe(byKey.get("in_progress")!.id);
  });

  it("updates parent terminal counts when deleting a stage moves child cases to done", async () => {
    const { company, pipeline, byKey } = await seedPipeline();
    const parent = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      stageKey: "in_progress",
      caseKey: "delete-stage-parent",
      title: "Delete stage parent",
      actor: userActor,
    });
    const child = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "delete-stage-child",
      title: "Delete stage child",
      parentCaseId: parent.case.id,
      actor: userActor,
    });

    await svc.deleteStage({
      companyId: company.id,
      pipelineId: pipeline.id,
      stageId: byKey.get("intake")!.id,
      moveCasesToStageId: byKey.get("done")!.id,
    });

    const [freshParent] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, parent.case.id));
    const [freshChild] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, child.case.id));
    expect(freshParent!.childCount).toBe(1);
    expect(freshParent!.terminalChildCount).toBe(1);
    expect(freshChild!.terminalKind).toBe("done");

    await expect(
      svc.transitionCase({
        companyId: company.id,
        caseId: parent.case.id,
        toStageKey: "done",
        expectedVersion: parent.case.version,
        actor: userActor,
      }),
    ).resolves.toMatchObject({ case: { terminalKind: "done" } });
  });

  it("implements idempotent single and batch ingest", async () => {
    const { company, pipeline } = await seedPipeline();

    const first = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "release-1",
      title: "Release 1",
      actor: userActor,
    });
    const second = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "release-1",
      title: "Duplicate title is ignored",
      actor: userActor,
    });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.case.id).toBe(first.case.id);
    expect(await eventCount(first.case.id)).toBe(1);

    await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "existing-2",
      title: "Existing 2",
      actor: userActor,
    });
    const batch = await svc.ingestCases({
      companyId: company.id,
      pipelineId: pipeline.id,
      actor: userActor,
      items: [
        { caseKey: "new-1", title: "New 1" },
        { caseKey: "new-2", title: "New 2" },
        { caseKey: "release-1", title: "Existing 1" },
        { caseKey: "new-3", title: "New 3" },
        { caseKey: "existing-2", title: "Existing 2 again" },
      ],
    });

    expect(batch).toHaveLength(5);
    expect(batch.filter((item) => item.ok && item.created)).toHaveLength(3);
    const [{ count }] = await db.select({ count: sql<number>`count(*)::int` }).from(pipelineCases);
    expect(count).toBe(5);
  });

  it("persists workspaceRef during ingest", async () => {
    const { company, pipeline } = await seedPipeline();
    const workspaceRef = {
      workspacePath: "exports/pipeline-case",
      name: "Pipeline case files",
    };

    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "workspace-ref",
      title: "Workspace ref",
      workspaceRef,
      actor: userActor,
    });

    expect(created.case.workspaceRef).toEqual(workspaceRef);
    const [stored] = await db
      .select({ workspaceRef: pipelineCases.workspaceRef })
      .from(pipelineCases)
      .where(eq(pipelineCases.id, created.case.id));
    expect(stored?.workspaceRef).toEqual(workspaceRef);
  });

  it("rejects stale content PATCH without writing an event", async () => {
    const { company, pipeline } = await seedPipeline();
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "patch",
      title: "Patch me",
      actor: userActor,
    });
    await svc.patchCaseContent({
      companyId: company.id,
      caseId: created.case.id,
      title: "Patched",
      expectedVersion: 1,
      actor: userActor,
    });
    const before = await eventCount(created.case.id);

    await expect(
      svc.patchCaseContent({
        companyId: company.id,
        caseId: created.case.id,
        title: "Stale",
        expectedVersion: 1,
        actor: userActor,
      }),
    ).rejects.toMatchObject({ status: 409, details: { code: "version_conflict", version: 2 } });
    expect(await eventCount(created.case.id)).toBe(before);
  });

  it("lets exactly one parallel transition with the same expectedVersion succeed", async () => {
    const { company, pipeline } = await seedPipeline();
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "parallel",
      title: "Parallel transition",
      actor: userActor,
    });

    const attempts = await Promise.allSettled([
      svc.transitionCase({
        companyId: company.id,
        caseId: created.case.id,
        toStageKey: "in_progress",
        expectedVersion: 1,
        actor: userActor,
      }),
      svc.transitionCase({
        companyId: company.id,
        caseId: created.case.id,
        toStageKey: "review",
        expectedVersion: 1,
        actor: userActor,
      }),
    ]);

    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((attempt) => attempt.status === "rejected")).toHaveLength(1);
    const [row] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, created.case.id));
    expect(row!.version).toBe(2);
    expect(await eventCount(created.case.id)).toBe(2);
  });

  it("enforces active leases and lets the holder transition with the lease token", async () => {
    const { company, pipeline } = await seedPipeline();
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "lease",
      title: "Leased case",
      actor: userActor,
    });
    const owner: PipelineActor = { type: "user", userId: "owner" };
    const other: PipelineActor = { type: "user", userId: "other" };

    const claimed = await svc.claimCase({ companyId: company.id, caseId: created.case.id, actor: owner });
    await expect(svc.claimCase({ companyId: company.id, caseId: created.case.id, actor: other })).rejects.toMatchObject({
      status: 409,
      details: { code: "lease_held" },
    });
    await expect(
      svc.transitionCase({
        companyId: company.id,
        caseId: created.case.id,
        toStageKey: "in_progress",
        expectedVersion: 1,
        actor: other,
      }),
    ).rejects.toMatchObject({ status: 409, details: { code: "lease_held" } });

    const transitioned = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "in_progress",
      expectedVersion: 1,
      leaseToken: claimed.leaseToken,
      actor: owner,
    });
    expect(transitioned.case.version).toBe(2);
    expect(await eventCount(created.case.id)).toBe(3);
  });

  it("expires leases on read before a new claim", async () => {
    const { company, pipeline } = await seedPipeline();
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "expired-lease",
      title: "Expired lease",
      actor: userActor,
    });
    await db.update(pipelineCases).set({
      leaseOwnerType: "user",
      leaseUserId: "old-owner",
      leaseToken: randomUUID(),
      leaseExpiresAt: new Date(Date.now() - 5_000),
    }).where(eq(pipelineCases.id, created.case.id));

    const claimed = await svc.claimCase({ companyId: company.id, caseId: created.case.id, actor: { type: "user", userId: "new-owner" } });

    expect(claimed.leaseUserId).toBe("new-owner");
    const events = await svc.listCaseEvents(company.id, created.case.id);
    expect(events.map((event) => event.type)).toEqual(["ingested", "lease_expired", "claimed"]);
  });

  it("enforces transition edges only when enforceTransitions is enabled", async () => {
    const { company, pipeline } = await seedPipeline({ enforceTransitions: true });
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "edges",
      title: "Transition edges",
      actor: userActor,
    });

    await expect(
      svc.transitionCase({
        companyId: company.id,
        caseId: created.case.id,
        toStageKey: "done",
        expectedVersion: 1,
        actor: userActor,
      }),
    ).rejects.toMatchObject({ status: 409, details: { code: "transition_not_allowed" } });

    await db.update(pipelines).set({ enforceTransitions: false }).where(eq(pipelines.id, pipeline.id));
    const moved = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "done",
      expectedVersion: 1,
      actor: userActor,
    });
    expect(moved.case.terminalKind).toBe("done");
  });

  it("blocks transitions while blockers are not done", async () => {
    const { company, pipeline } = await seedPipeline();
    const blocked = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "blocked",
      title: "Blocked case",
      actor: userActor,
    });
    const blocker = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "blocker",
      title: "Blocking case",
      actor: userActor,
    });
    await svc.replaceBlockers({
      companyId: company.id,
      caseId: blocked.case.id,
      blockedByCaseIds: [blocker.case.id],
      actor: userActor,
    });

    await expect(
      svc.transitionCase({
        companyId: company.id,
        caseId: blocked.case.id,
        toStageKey: "in_progress",
        expectedVersion: 1,
        actor: userActor,
      }),
    ).rejects.toMatchObject({ status: 409, details: { code: "blocked" } });

    const reviewMove = await svc.transitionCase({
      companyId: company.id,
      caseId: blocked.case.id,
      toStageKey: "review",
      expectedVersion: 1,
      actor: userActor,
    });
    expect(reviewMove.case.version).toBe(2);

    await expect(
      svc.transitionCase({
        companyId: company.id,
        caseId: blocked.case.id,
        toStageKey: "done",
        expectedVersion: 2,
        actor: userActor,
      }),
    ).rejects.toMatchObject({ status: 409, details: { code: "blocked" } });

    await svc.transitionCase({
      companyId: company.id,
      caseId: blocker.case.id,
      toStageKey: "done",
      expectedVersion: 1,
      actor: userActor,
    });
    const moved = await svc.transitionCase({
      companyId: company.id,
      caseId: blocked.case.id,
      toStageKey: "in_progress",
      expectedVersion: 2,
      actor: userActor,
    });
    expect(moved.case.version).toBe(3);
    const events = await svc.listCaseEvents(company.id, blocked.case.id);
    expect(events.map((event) => event.type)).toContain("blockers_resolved");
  });

  it("emits blockers_resolved once for each fresh blocker set", async () => {
    const { company, pipeline } = await seedPipeline();
    const blocked = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "blocked-again",
      title: "Blocked again",
      actor: userActor,
    });
    const firstBlocker = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "first-blocker",
      title: "First blocker",
      actor: userActor,
    });
    const secondBlocker = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "second-blocker",
      title: "Second blocker",
      actor: userActor,
    });
    const workIssue = await seedLinkedIssue({
      companyId: company.id,
      caseId: blocked.case.id,
      role: "work",
      title: "Blocked work",
    });

    await svc.replaceBlockers({
      companyId: company.id,
      caseId: blocked.case.id,
      blockedByCaseIds: [firstBlocker.case.id],
      actor: userActor,
    });
    await svc.transitionCase({
      companyId: company.id,
      caseId: firstBlocker.case.id,
      toStageKey: "done",
      expectedVersion: 1,
      actor: userActor,
    });

    await svc.replaceBlockers({
      companyId: company.id,
      caseId: blocked.case.id,
      blockedByCaseIds: [secondBlocker.case.id],
      actor: userActor,
    });
    await svc.transitionCase({
      companyId: company.id,
      caseId: secondBlocker.case.id,
      toStageKey: "done",
      expectedVersion: 1,
      actor: userActor,
    });

    const events = await svc.listCaseEvents(company.id, blocked.case.id);
    expect(events.filter((event) => event.type === "blockers_resolved")).toHaveLength(2);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, workIssue.id));
    expect(comments).toHaveLength(2);
    expect(comments.map((comment) => comment.body).join("\n")).toContain(firstBlocker.case.id);
    expect(comments.map((comment) => comment.body).join("\n")).toContain(secondBlocker.case.id);
  });

  it("keeps cancelled blockers unsatisfied until replaced", async () => {
    const { company, pipeline } = await seedPipeline();
    const blocked = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "blocked-cancelled",
      title: "Blocked case",
      actor: userActor,
    });
    const blocker = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "blocker-cancelled",
      title: "Cancelled blocker",
      actor: userActor,
    });
    await svc.replaceBlockers({
      companyId: company.id,
      caseId: blocked.case.id,
      blockedByCaseIds: [blocker.case.id],
      actor: userActor,
    });
    await svc.transitionCase({
      companyId: company.id,
      caseId: blocker.case.id,
      toStageKey: "cancelled",
      expectedVersion: 1,
      actor: userActor,
    });

    await expect(
      svc.transitionCase({
        companyId: company.id,
        caseId: blocked.case.id,
        toStageKey: "in_progress",
        expectedVersion: 1,
        actor: userActor,
      }),
    ).rejects.toMatchObject({ status: 409, details: { code: "blocked" } });

    await svc.replaceBlockers({ companyId: company.id, caseId: blocked.case.id, blockedByCaseIds: [], actor: userActor });
    const moved = await svc.transitionCase({
      companyId: company.id,
      caseId: blocked.case.id,
      toStageKey: "in_progress",
      expectedVersion: 1,
      actor: userActor,
    });
    expect(moved.case.version).toBe(2);
  });

  it("posts upstream drift notices to active dependent work issues only", async () => {
    const { company, pipeline } = await seedPipeline();
    const upstream = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "draft",
      title: "Draft",
      actor: userActor,
    });
    const workDependent = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "asset-work",
      title: "Asset work",
      blockedByCaseIds: [upstream.case.id],
      actor: userActor,
    });
    const conversationDependent = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "asset-conversation",
      title: "Asset conversation",
      blockedByCaseIds: [upstream.case.id],
      actor: userActor,
    });
    const workIssue = await seedLinkedIssue({
      companyId: company.id,
      caseId: workDependent.case.id,
      role: "work",
      title: "Asset work issue",
    });
    const conversationIssue = await seedLinkedIssue({
      companyId: company.id,
      caseId: conversationDependent.case.id,
      role: "conversation",
      title: "Conversation issue",
    });

    const updated = await svc.patchCaseContent({
      companyId: company.id,
      caseId: upstream.case.id,
      title: "Draft v2",
      expectedVersion: 1,
      actor: userActor,
    });

    expect(updated.version).toBe(2);
    const workComments = await db.select().from(issueComments).where(eq(issueComments.issueId, workIssue.id));
    expect(workComments).toHaveLength(1);
    expect(workComments[0]!.authorType).toBe("system");
    expect(workComments[0]!.body).toBe(
      `Upstream case [draft](/PAP/pipelines/${pipeline.id}/cases/${upstream.case.id}) changed (v1→v2).`,
    );
    const conversationComments = await db.select().from(issueComments).where(eq(issueComments.issueId, conversationIssue.id));
    expect(conversationComments).toHaveLength(0);
  });

  it("skips upstream drift notices for terminal dependents and dependents without work issues", async () => {
    const { company, pipeline } = await seedPipeline();
    const upstream = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "source",
      title: "Source",
      actor: userActor,
    });
    const terminalDependent = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      stageKey: "done",
      caseKey: "terminal-dependent",
      title: "Terminal dependent",
      actor: userActor,
    });
    await svc.replaceBlockers({
      companyId: company.id,
      caseId: terminalDependent.case.id,
      blockedByCaseIds: [upstream.case.id],
      actor: userActor,
    });
    const noWorkDependent = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "no-work-dependent",
      title: "No work dependent",
      blockedByCaseIds: [upstream.case.id],
      actor: userActor,
    });
    const terminalIssue = await seedLinkedIssue({
      companyId: company.id,
      caseId: terminalDependent.case.id,
      role: "work",
      title: "Terminal work issue",
    });
    const conversationIssue = await seedLinkedIssue({
      companyId: company.id,
      caseId: noWorkDependent.case.id,
      role: "conversation",
      title: "Non-work issue",
    });

    await svc.patchCaseContent({
      companyId: company.id,
      caseId: upstream.case.id,
      summary: "Updated source",
      expectedVersion: 1,
      actor: userActor,
    });

    const terminalComments = await db.select().from(issueComments).where(eq(issueComments.issueId, terminalIssue.id));
    expect(terminalComments).toHaveLength(0);
    const conversationComments = await db.select().from(issueComments).where(eq(issueComments.issueId, conversationIssue.id));
    expect(conversationComments).toHaveLength(0);
  });

  it("does not bump versions or notify dependents on no-op content patches", async () => {
    const { company, pipeline } = await seedPipeline();
    const upstream = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "noop-source",
      title: "No-op source",
      fields: { channel: "blog" },
      actor: userActor,
    });
    const dependent = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "noop-dependent",
      title: "No-op dependent",
      blockedByCaseIds: [upstream.case.id],
      actor: userActor,
    });
    const workIssue = await seedLinkedIssue({
      companyId: company.id,
      caseId: dependent.case.id,
      role: "work",
      title: "No-op work issue",
    });
    const beforeEvents = await eventCount(upstream.case.id);

    const patched = await svc.patchCaseContent({
      companyId: company.id,
      caseId: upstream.case.id,
      title: "No-op source",
      fields: { channel: "blog" },
      expectedVersion: 1,
      actor: userActor,
    });

    expect(patched.version).toBe(1);
    expect(await eventCount(upstream.case.id)).toBe(beforeEvents);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, workIssue.id));
    expect(comments).toHaveLength(0);
  });

  it("resolves in-batch forward blocker case keys", async () => {
    const { company, pipeline } = await seedPipeline();

    const results = await svc.ingestCases({
      companyId: company.id,
      pipelineId: pipeline.id,
      items: [
        { caseKey: "tweet", title: "Tweet", blockedByCaseKeys: ["image", "post"] },
        { caseKey: "image", title: "Image" },
        { caseKey: "post", title: "Post" },
      ],
      actor: userActor,
    });

    expect(results.map((result) => result.ok)).toEqual([true, true, true]);
    const successful = results.filter((result): result is Extract<(typeof results)[number], { ok: true }> => result.ok);
    const byKey = new Map(successful
      .map((result) => [result.case.caseKey, result.case.id]));
    const blockers = await db
      .select()
      .from(pipelineCaseBlockers)
      .where(eq(pipelineCaseBlockers.caseId, byKey.get("tweet")!));
    expect(blockers.map((row) => row.blockedByCaseId).sort()).toEqual([
      byKey.get("image")!,
      byKey.get("post")!,
    ].sort());
    const events = await svc.listCaseEvents(company.id, byKey.get("tweet")!);
    const blockersEvent = events.find((event) => event.type === "blockers_set");
    expect(blockersEvent?.payload).toMatchObject({
      blockedByCaseIds: expect.arrayContaining([byKey.get("image")!, byKey.get("post")!]),
      blockedByCaseKeys: ["image", "post"],
    });
  });

  it("resolves blocker case keys against existing cases", async () => {
    const { company, pipeline } = await seedPipeline();
    const asset = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "asset",
      title: "Asset",
      actor: userActor,
    });

    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "tweet",
      title: "Tweet",
      blockedByCaseKeys: ["asset"],
      actor: userActor,
    });

    const blockers = await db
      .select()
      .from(pipelineCaseBlockers)
      .where(eq(pipelineCaseBlockers.caseId, created.case.id));
    expect(blockers.map((row) => row.blockedByCaseId)).toEqual([asset.case.id]);
  });

  it("fails only unresolved blocker-key rows in batch ingest", async () => {
    const { company, pipeline } = await seedPipeline();

    const results = await svc.ingestCases({
      companyId: company.id,
      pipelineId: pipeline.id,
      items: [
        { caseKey: "ok", title: "OK" },
        { caseKey: "missing", title: "Missing", blockedByCaseKeys: ["does-not-exist"] },
        { caseKey: "after", title: "After" },
      ],
      actor: userActor,
    });

    expect(results[0]).toMatchObject({ ok: true });
    expect(results[1]).toMatchObject({
      ok: false,
      caseKey: "missing",
      error: {
        status: 404,
        details: { code: "blocker_case_key_not_found", missingCaseKeys: ["does-not-exist"] },
      },
    });
    expect(results[2]).toMatchObject({ ok: true });
    const rows = await db.select().from(pipelineCases).where(eq(pipelineCases.pipelineId, pipeline.id));
    expect(rows.map((row) => row.caseKey).sort()).toEqual(["after", "ok"]);
  });

  it("rejects blocker cycles declared by batch case keys", async () => {
    const { company, pipeline } = await seedPipeline();

    const results = await svc.ingestCases({
      companyId: company.id,
      pipelineId: pipeline.id,
      items: [
        { caseKey: "a", title: "A", blockedByCaseKeys: ["b"] },
        { caseKey: "b", title: "B", blockedByCaseKeys: ["a"] },
      ],
      actor: userActor,
    });

    expect(results).toEqual([
      expect.objectContaining({
        ok: false,
        caseKey: "a",
        error: expect.objectContaining({ status: 409, details: { code: "blocker_cycle", blockedByCaseKeys: ["b"] } }),
      }),
      expect.objectContaining({
        ok: false,
        caseKey: "b",
        error: expect.objectContaining({ status: 409, details: { code: "blocker_cycle", blockedByCaseKeys: ["a"] } }),
      }),
    ]);
    const rows = await db.select().from(pipelineCases).where(eq(pipelineCases.pipelineId, pipeline.id));
    expect(rows).toHaveLength(0);
  });

  it("keeps parent counts consistent when another reparent commits between a reparent's read and its update", async () => {
    const { company, pipeline } = await seedPipeline();
    const ingest = (caseKey: string, parentCaseId?: string) =>
      svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, parentCaseId, actor: userActor });
    const p = await ingest("p");
    const q = await ingest("q");
    const r = await ingest("r");
    const x = await ingest("x", p.case.id);

    // A holds x's row lock; B (reparent to q) starts meanwhile; A then moves x p -> r and commits.
    let reparentB!: Promise<unknown>;
    await db.transaction(async (tx) => {
      await tx.execute(sql`select id from pipeline_cases where id = ${x.case.id} for update`);
      reparentB = svc.patchCaseContent({ companyId: company.id, caseId: x.case.id, parentCaseId: q.case.id, actor: userActor });
      reparentB.catch(() => undefined);
      // Wait until B is blocked on the lock, so the race is really exercised.
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock'`);
        expect(Array.from(waiting)).toHaveLength(1);
      }, { timeout: 10_000 });
      await tx.update(pipelineCases).set({ parentCaseId: r.case.id }).where(eq(pipelineCases.id, x.case.id));
      await tx.update(pipelineCases).set({ childCount: sql`${pipelineCases.childCount} - 1` }).where(eq(pipelineCases.id, p.case.id));
      await tx.update(pipelineCases).set({ childCount: sql`${pipelineCases.childCount} + 1` }).where(eq(pipelineCases.id, r.case.id));
    });
    await reparentB;

    const counts = await Promise.all([p, q, r].map(async (c) =>
      (await db.select().from(pipelineCases).where(eq(pipelineCases.id, c.case.id)))[0]!.childCount));
    expect(counts).toEqual([0, 1, 0]);
  });

  it("rejects a reparent that would close a cycle with a concurrent reparent", async () => {
    const { company, pipeline } = await seedPipeline();
    const ingest = (caseKey: string) =>
      svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, actor: userActor });
    const x = await ingest("cx");
    const y = await ingest("cy");

    // A holds y and moves y under x; B (x under y) must wait for it, then see the new parent.
    let reparentB!: Promise<unknown>;
    await db.transaction(async (tx) => {
      await tx.execute(sql`select id from pipeline_cases where id = ${y.case.id} for update`);
      reparentB = svc.patchCaseContent({ companyId: company.id, caseId: x.case.id, parentCaseId: y.case.id, actor: userActor });
      reparentB.catch(() => undefined);
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock'`);
        expect(Array.from(waiting)).toHaveLength(1);
      }, { timeout: 10_000 });
      await tx.update(pipelineCases).set({ parentCaseId: x.case.id }).where(eq(pipelineCases.id, y.case.id));
    });
    await expect(reparentB).rejects.toMatchObject({ details: { code: "parent_cycle" } });
    const [fresh] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, x.case.id));
    expect(fresh!.parentCaseId).toBeNull();
  });

  it("records the suggestion pending when a review decision lands, not one read before a concurrent suggestion", async () => {
    const company = await seedCompany();
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "review-suggestion",
      name: "Review suggestion",
      actor: userActor,
      stages: [
        { key: "review", name: "Review", kind: "review", config: { approveToStageKey: "done", rejectToStageKey: "cancelled", requestChangesToStageKey: "cancelled" } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "rs", title: "RS", actor: userActor });
    const [ready] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, created.case.id));

    // A holds the case and sets a suggestion without a version bump; B's review decision must wait and report it.
    let reviewB!: Promise<unknown>;
    const suggestion = { id: randomUUID(), toStageKey: "done", rationale: "r", createdAt: new Date().toISOString() };
    await db.transaction(async (tx) => {
      await tx.execute(sql`select id from pipeline_cases where id = ${created.case.id} for update`);
      reviewB = svc.reviewCase({ companyId: company.id, caseId: created.case.id, decision: "approve", expectedVersion: ready!.version, actor: userActor });
      reviewB.catch(() => undefined);
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock'`);
        expect(Array.from(waiting)).toHaveLength(1);
      }, { timeout: 10_000 });
      await tx.update(pipelineCases).set({ pendingSuggestion: suggestion }).where(eq(pipelineCases.id, created.case.id));
    });
    await reviewB;

    const [decided] = await db.select().from(pipelineCaseEvents)
      .where(and(eq(pipelineCaseEvents.caseId, created.case.id), eq(pipelineCaseEvents.type, "review_decided")));
    expect((decided!.payload as { suggestionId: string | null }).suggestionId).toBe(suggestion.id);
  });

  it("waits on the new parent's lock before taking the case when a review decision reparents", async () => {
    const company = await seedCompany();
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "review-reparent",
      name: "Review reparent",
      actor: userActor,
      stages: [
        { key: "review", name: "Review", kind: "review", config: { approveToStageKey: "done", rejectToStageKey: "cancelled", requestChangesToStageKey: "cancelled" } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const grandparent = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "rp-grandparent", title: "G", actor: userActor });
    // Nested parent: it sits at a deeper level than the child, so the review always locks it first, whatever the random ids.
    const parent = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "rp-parent", title: "P", parentCaseId: grandparent.case.id, actor: userActor });
    const child = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "rp-child", title: "C", actor: userActor });
    const [ready] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, child.case.id));

    let review!: Promise<unknown>;
    await db.transaction(async (tx) => {
      await tx.execute(sql`select id from pipeline_cases where id = ${parent.case.id} for update`);
      review = svc.reviewCase({
        companyId: company.id,
        caseId: child.case.id,
        decision: "approve",
        edits: { parentCaseId: parent.case.id },
        expectedVersion: ready!.version,
        actor: userActor,
      });
      review.catch(() => undefined);
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock'`);
        expect(Array.from(waiting)).toHaveLength(1);
      }, { timeout: 10_000 });
      // The review is blocked on the parent; the case row must still be free for another writer.
      await db.transaction(async (other) => {
        await other.execute(sql`select id from pipeline_cases where id = ${child.case.id} for update nowait`);
      });
    });
    await review;
    const [fresh] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, child.case.id));
    expect(fresh!.parentCaseId).toBe(parent.case.id);
  });

  it("rejects parent and blocker cycles and enforces parent depth", async () => {
    const { company, pipeline } = await seedPipeline();
    const a = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "a", title: "A", actor: userActor });
    const b = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "b",
      title: "B",
      parentCaseId: a.case.id,
      actor: userActor,
    });

    await expect(
      svc.patchCaseContent({
        companyId: company.id,
        caseId: a.case.id,
        parentCaseId: b.case.id,
        expectedVersion: 1,
        actor: userActor,
      }),
    ).rejects.toMatchObject({ status: 409, details: { code: "parent_cycle" } });

    await svc.replaceBlockers({ companyId: company.id, caseId: a.case.id, blockedByCaseIds: [b.case.id], actor: userActor });
    await expect(
      svc.replaceBlockers({ companyId: company.id, caseId: b.case.id, blockedByCaseIds: [a.case.id], actor: userActor }),
    ).rejects.toMatchObject({ status: 409, details: { code: "blocker_cycle" } });

    let parentCaseId: string | null = null;
    for (let index = 0; index < 32; index += 1) {
      const created = await svc.ingestCase({
        companyId: company.id,
        pipelineId: pipeline.id,
        caseKey: `chain-${index}`,
        title: `Chain ${index}`,
        parentCaseId,
        actor: userActor,
      });
      parentCaseId = created.case.id;
    }
    await expect(
      svc.ingestCase({
        companyId: company.id,
        pipelineId: pipeline.id,
        caseKey: "too-deep",
        title: "Too deep",
        parentCaseId,
        actor: userActor,
      }),
    ).rejects.toMatchObject({ status: 422, details: { code: "parent_depth_exceeded" } });
  });

  it("rolls up a three-level tree, updates counters, and emits children_terminal once", async () => {
    const { company, pipeline } = await seedPipeline();
    const root = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "root", title: "Root", actor: userActor });
    const [linkedIssue] = await db.insert(issues).values({
      companyId: company.id,
      title: "Root conversation",
      status: "todo",
      priority: "medium",
    }).returning();
    await db.insert(pipelineCaseIssueLinks).values({
      companyId: company.id,
      caseId: root.case.id,
      issueId: linkedIssue!.id,
      role: "conversation",
    });
    const childA = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "child-a",
      title: "Child A",
      parentCaseId: root.case.id,
      actor: userActor,
    });
    const childB = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "child-b",
      title: "Child B",
      parentCaseId: root.case.id,
      actor: userActor,
    });
    const childC = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "child-c",
      title: "Child C",
      parentCaseId: root.case.id,
      actor: userActor,
    });
    const grandA = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "grand-a",
      title: "Grand A",
      parentCaseId: childA.case.id,
      actor: userActor,
    });
    const grandB = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "grand-b",
      title: "Grand B",
      parentCaseId: childA.case.id,
      actor: userActor,
    });

    await svc.transitionCase({ companyId: company.id, caseId: childB.case.id, toStageKey: "done", expectedVersion: 1, actor: userActor });
    await svc.transitionCase({ companyId: company.id, caseId: childC.case.id, toStageKey: "done", expectedVersion: 1, actor: userActor });
    await svc.transitionCase({ companyId: company.id, caseId: grandA.case.id, toStageKey: "done", expectedVersion: 1, actor: userActor });
    await svc.transitionCase({ companyId: company.id, caseId: grandB.case.id, toStageKey: "cancelled", expectedVersion: 1, actor: userActor });
    await svc.transitionCase({ companyId: company.id, caseId: childA.case.id, toStageKey: "done", expectedVersion: 1, actor: userActor });

    expect(await svc.getCaseRollup(company.id, root.case.id)).toEqual({
      total: 5,
      done: 4,
      cancelled: 1,
      open: 0,
      complete: true,
    });
    const [freshRoot] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, root.case.id));
    const [freshChildA] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, childA.case.id));
    expect(freshRoot!.childCount).toBe(3);
    expect(freshRoot!.terminalChildCount).toBe(3);
    expect(freshChildA!.childCount).toBe(2);
    expect(freshChildA!.terminalChildCount).toBe(2);
    const rootEvents = await svc.listCaseEvents(company.id, root.case.id);
    expect(rootEvents.filter((event) => event.type === "children_terminal")).toHaveLength(1);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, linkedIssue!.id));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.authorType).toBe("system");
    expect(comments[0]!.body).toContain("All child cases");
  });

  it("emits children_terminal when grandchildren under different children finish together", async () => {
    const { company, pipeline } = await seedPipeline();
    const ingest = async (caseKey: string, parentCaseId?: string) =>
      (await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, parentCaseId, actor: userActor })).case;
    const finish = (row: { id: string; version: number }) =>
      svc.transitionCase({ companyId: company.id, caseId: row.id, toStageKey: "done", expectedVersion: row.version, actor: userActor });
    const root = await ingest("root");
    const grandchildren = [];
    for (const key of ["a", "b"]) {
      const child = await ingest(`child-${key}`, root.id);
      grandchildren.push(await ingest(`grandchild-${key}`, child.id));
      await finish((await db.select().from(pipelineCases).where(eq(pipelineCases.id, child.id)))[0]!);
    }

    await withSlowCommits(() => Promise.all(grandchildren.map(finish)));

    const events = await svc.listCaseEvents(company.id, root.id);
    expect(events.filter((event) => event.type === "children_terminal")).toHaveLength(1);
  });

  it("keeps child counts right when two moves of one case run at the same time", async () => {
    const { company, pipeline } = await seedPipeline();
    const ingest = async (caseKey: string, parentCaseId?: string) =>
      (await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, parentCaseId, actor: userActor })).case;
    const p1 = await ingest("move-p1");
    const p2 = await ingest("move-p2");
    const p3 = await ingest("move-p3");
    const moved = await ingest("move-child", p1.id);
    const moveTo = (parentCaseId: string) =>
      svc.patchCaseContent({ companyId: company.id, caseId: moved.id, parentCaseId, actor: userActor });

    await withSlowCommits(() => Promise.all([moveTo(p2.id), moveTo(p3.id)]));

    const rows = await db.select().from(pipelineCases).where(eq(pipelineCases.companyId, company.id));
    const byId = new Map(rows.map((row) => [row.id, row]));
    const finalParent = byId.get(moved.id)!.parentCaseId;
    expect([p2.id, p3.id]).toContain(finalParent);
    for (const parent of [p1, p2, p3]) {
      expect(byId.get(parent.id)!.childCount).toBe(parent.id === finalParent ? 1 : 0);
    }
  });

  it("refuses two moves that would put each of two cases under the other", async () => {
    const { company, pipeline } = await seedPipeline();
    const ingest = async (caseKey: string) =>
      (await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, actor: userActor })).case;
    const a = await ingest("cycle-a");
    const b = await ingest("cycle-b");
    const moveUnder = (caseId: string, parentCaseId: string) =>
      svc.patchCaseContent({ companyId: company.id, caseId, parentCaseId, actor: userActor });

    // Each mover holds its own row and pauses mid-move, so both ancestor walks pass before either commits.
    await db.execute(sql`create function pause_move() returns trigger language plpgsql as $$ begin perform pg_sleep(0.5); return new; end $$`);
    await db.execute(sql`create trigger pause_move before update on pipeline_cases
      for each row when (old.parent_case_id is distinct from new.parent_case_id) execute function pause_move()`);
    let results: PromiseSettledResult<unknown>[];
    try {
      results = await Promise.allSettled([moveUnder(a.id, b.id), moveUnder(b.id, a.id)]);
    } finally {
      await db.execute(sql`drop function pause_move cascade`);
    }

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    // The loser must be refused as a cycle, not by luck as a database deadlock.
    const loser = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(loser.reason?.message).toMatch(/parent cycle/);
    const rows = await db.select().from(pipelineCases).where(eq(pipelineCases.companyId, company.id));
    const parentOf = new Map(rows.map((row) => [row.id, row.parentCaseId]));
    expect(parentOf.get(a.id) === b.id && parentOf.get(b.id) === a.id).toBe(false);
  });

  it("does not deadlock when two children swap parents at the same time", async () => {
    const { company, pipeline } = await seedPipeline();
    const ingest = async (caseKey: string, parentCaseId?: string) =>
      (await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, parentCaseId, actor: userActor })).case;
    const p = await ingest("swap-p");
    const q = await ingest("swap-q");
    const c1 = await ingest("swap-c1", p.id);
    const c2 = await ingest("swap-c2", q.id);
    const moveTo = (caseId: string, parentCaseId: string) =>
      svc.patchCaseContent({ companyId: company.id, caseId, parentCaseId, actor: userActor });

    // Holds each parent row after its count changes, so both movers have one parent locked before asking for the other.
    await db.execute(sql`create function pause_count() returns trigger language plpgsql as $$ begin perform pg_sleep(0.5); return new; end $$`);
    await db.execute(sql`create trigger pause_count before update on pipeline_cases
      for each row when (old.child_count is distinct from new.child_count) execute function pause_count()`);
    let results: PromiseSettledResult<unknown>[];
    try {
      results = await Promise.allSettled([moveTo(c1.id, q.id), moveTo(c2.id, p.id)]);
    } finally {
      await db.execute(sql`drop function pause_count cascade`);
    }

    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    const rows = await db.select().from(pipelineCases).where(eq(pipelineCases.companyId, company.id));
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(p.id)!.childCount).toBe(1);
    expect(byId.get(q.id)!.childCount).toBe(1);
  });

  it("does not deadlock when one sibling is re-parented under another that detaches", async () => {
    const { company, pipeline } = await seedPipeline();
    const ingest = async (caseKey: string, parentCaseId?: string) =>
      (await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, parentCaseId, actor: userActor })).case;
    const p = await ingest("det-p");
    const x = await ingest("det-x", p.id);
    const d = await ingest("det-d", p.id);

    await db.execute(sql`create function pause_count() returns trigger language plpgsql as $$ begin perform pg_sleep(0.5); return new; end $$`);
    await db.execute(sql`create trigger pause_count before update on pipeline_cases
      for each row when (old.child_count is distinct from new.child_count) execute function pause_count()`);
    let results: PromiseSettledResult<unknown>[];
    try {
      results = await Promise.allSettled([
        svc.patchCaseContent({ companyId: company.id, caseId: x.id, parentCaseId: d.id, actor: userActor }),
        new Promise((resolve) => setTimeout(resolve, 200)).then(() =>
          svc.patchCaseContent({ companyId: company.id, caseId: d.id, parentCaseId: null, actor: userActor })),
      ]);
    } finally {
      await db.execute(sql`drop function pause_count cascade`);
    }

    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    const rows = await db.select().from(pipelineCases).where(eq(pipelineCases.companyId, company.id));
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(p.id)!.childCount).toBe(0);
    expect(byId.get(d.id)!.childCount).toBe(1);
  });

  it("decides a review from the stage the case is in once a concurrent move commits", async () => {
    const company = await seedCompany();
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "review-race",
      name: "Review race",
      actor: userActor,
      stages: [
        { key: "review", name: "Review", kind: "review", config: { approveToStageKey: "draft", rejectToStageKey: "cancelled", requestChangesToStageKey: "cancelled" } },
        { key: "draft", name: "Draft", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "rr", title: "RR", actor: userActor });
    const version = created.case.version;

    // The first writer holds the case while it moves out of review; the reviewer starts in that window.
    let reviewError: unknown = null;
    await raceAtEvent(
      `new.case_id = '${created.case.id}' and new.type = 'transitioned'`,
      () => svc.transitionCase({ companyId: company.id, caseId: created.case.id, toStageKey: "draft", expectedVersion: version, actor: userActor }),
      () => svc.reviewCase({ companyId: company.id, caseId: created.case.id, decision: "approve", expectedVersion: version, actor: userActor })
        .catch((error) => { reviewError = error; }),
    );

    expect((reviewError as Error | null)?.message).toMatch(/not in a review stage/);
  });

  it("closes no cycle through a chain that changes while two moves wait for their locks", async () => {
    const { company, pipeline } = await seedPipeline();
    const ingest = async (caseKey: string) =>
      (await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, actor: userActor })).case;
    const [a, b, c, d] = [await ingest("chain-a"), await ingest("chain-b"), await ingest("chain-c"), await ingest("chain-d")];
    const moveUnder = (caseId: string, parentCaseId: string) =>
      svc.patchCaseContent({ companyId: company.id, caseId, parentCaseId, actor: userActor });

    await db.execute(sql`create function pause_move() returns trigger language plpgsql as $$ begin perform pg_sleep(0.5); return new; end $$`);
    let moves!: Promise<PromiseSettledResult<unknown>[]>;
    try {
      // Both moves read a flat tree and wait; a -> b and c -> d land meanwhile, so b -> c and d -> a would close a circle
      // although neither move has locked a row of the other.
      await db.transaction(async (tx) => {
        await tx.execute(sql`select id from pipeline_cases where id in (${a.id}, ${c.id}) for no key update`);
        moves = Promise.allSettled([moveUnder(b.id, c.id), moveUnder(d.id, a.id)]);
        await vi.waitFor(async () => {
          const waiting = await db.execute(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock'`);
          expect(Array.from(waiting)).toHaveLength(2);
        }, { timeout: 10_000 });
        await tx.update(pipelineCases).set({ parentCaseId: b.id }).where(eq(pipelineCases.id, a.id));
        await tx.update(pipelineCases).set({ parentCaseId: d.id }).where(eq(pipelineCases.id, c.id));
        await tx.execute(sql`create trigger pause_move before update on pipeline_cases
          for each row when (old.parent_case_id is distinct from new.parent_case_id) execute function pause_move()`);
      });
      const results = await moves;
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const loser = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
      expect(loser.reason?.message).toMatch(/parent cycle/);
    } finally {
      await db.execute(sql`drop function pause_move cascade`);
    }
  });

  it("applies the gate of the stage an item enters while its last grandchild finishes", async () => {
    const company = await seedCompany();
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "moved-while-finishing",
      name: "Moved while finishing",
      actor: userActor,
      stages: [
        { key: "plan", name: "Plan", kind: "working" },
        { key: "build", name: "Build", kind: "working", config: { autoAdvanceOnChildrenTerminal: "done" } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const ingest = async (caseKey: string, parentCaseId?: string) =>
      (await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, parentCaseId, actor: userActor })).case;
    const move = (row: { id: string; version: number }, toStageKey: string) =>
      svc.transitionCase({ companyId: company.id, caseId: row.id, toStageKey, expectedVersion: row.version, actor: userActor });
    const root = await ingest("root");
    const child = await ingest("child", root.id);
    const grandchild = await ingest("grandchild", child.id);
    await move((await db.select().from(pipelineCases).where(eq(pipelineCases.id, child.id)))[0]!, "done");

    // The item's move starts first, so the completion has to wait for it and then read the new stage.
    await withSlowCommits(() => Promise.all([
      move(root, "build"),
      new Promise((resolve) => setTimeout(resolve, 300)).then(() => move(grandchild, "done")),
    ]));

    const [moved] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, root.id));
    expect(moved!.terminalKind).toBe("done");
  });

  async function seedTree(config: Record<string, unknown> = {}) {
    const company = await seedCompany();
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "tree",
      name: "Tree",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open", config },
        { key: "doomed", name: "Doomed", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const stages = await svc.listStages(company.id, pipeline.id);
    const ingest = async (caseKey: string, parentCaseId?: string, stageKey?: string) =>
      (await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, parentCaseId, stageKey, actor: userActor })).case;
    const finish = async (caseId: string) => {
      const [row] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, caseId));
      await svc.transitionCase({ companyId: company.id, caseId, toStageKey: "done", expectedVersion: row!.version, actor: userActor });
    };
    return { company, pipeline, doomed: stages.find((stage) => stage.key === "doomed")!, ingest, finish };
  }

  it("auto-advances an item while a new child is ingested under it", async () => {
    const { ingest, finish } = await seedTree({ autoAdvanceOnChildrenTerminal: "done" });
    const root = await ingest("root");
    const child = await ingest("child", root.id);
    const grandchild = await ingest("grandchild", child.id);
    await finish(child.id);

    await raceAtEvent(
      `new.type = 'children_terminal' and new.case_id = '${root.id}'`,
      () => finish(grandchild.id),
      () => ingest("late", root.id),
    );

    const [advanced] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, root.id));
    expect(advanced).toMatchObject({ terminalKind: "done", childCount: 2 });
  });

  it("deletes a stage while an item finishes beside the ones being moved", async () => {
    const { company, pipeline, doomed, ingest, finish } = await seedTree();
    const root = await ingest("root");
    const branches = [];
    for (const key of ["a", "b"]) {
      const branch = await ingest(`branch-${key}`, root.id);
      const mid = await ingest(`mid-${key}`, branch.id);
      await ingest(`moved-${key}`, mid.id, "doomed");
      branches.push({ branch, mid });
    }
    const beside = await ingest("beside", branches[1]!.branch.id);

    await raceAtEvent(
      `new.type = 'children_terminal' and new.case_id = '${branches[1]!.mid.id}'`,
      async () => {
        const stages = await svc.listStages(company.id, pipeline.id);
        const done = stages.find((stage) => stage.key === "done")!;
        await svc.deleteStage({ companyId: company.id, pipelineId: pipeline.id, stageId: doomed.id, moveCasesToStageId: done.id });
      },
      () => finish(beside.id),
    );

    for (const { mid } of branches) {
      const events = await svc.listCaseEvents(company.id, mid.id);
      expect(events.filter((event) => event.type === "children_terminal")).toHaveLength(1);
    }
  });

  it("retries an item while one of its grandchildren finishes", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Retry beside a finish");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "retry-finish",
      name: "Retry finish",
      actor: userActor,
      stages: [
        { key: "build", name: "Build", kind: "working", config: { onEnter: { type: "run_routine", id: "build", routineId: routine.id } } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const ingest = async (caseKey: string, parentCaseId?: string) =>
      (await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, parentCaseId, actor: userActor })).case;
    const root = await ingest("root");
    const [attempt] = await db.select().from(pipelineAutomationExecutions).where(eq(pipelineAutomationExecutions.caseId, root.id));
    const child = await ingest("child", root.id);
    await db.update(pipelineCases).set({ automationAttemptId: attempt!.id }).where(eq(pipelineCases.id, child.id));
    const grandchild = await ingest("grandchild", child.id);
    const [current] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, root.id));

    await raceAtEvent(
      `new.type = 'transitioned' and new.case_id = '${grandchild.id}'`,
      () => svc.transitionCase({ companyId: company.id, caseId: grandchild.id, toStageKey: "done", expectedVersion: grandchild.version, actor: userActor }),
      () => svc.retryStageAutomation({
        companyId: company.id,
        caseId: root.id,
        scope: "current_stage",
        expectedVersion: current!.version,
        cleanup: { retireDirectChildren: true, retireDescendants: true, cancelLinkedAutomationIssues: false },
        actor: userActor,
      }),
    );

    const rows = await db.select().from(pipelineCases).where(eq(pipelineCases.retiredReason, "automation_retry"));
    expect(rows.map((row) => row.id).sort()).toEqual([child.id, grandchild.id].sort());
  });

  it("auto-advances a parent when all descendants are terminal", async () => {
    const company = await seedCompany();
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "auto-children",
      name: "Auto children",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open", config: { autoAdvanceOnChildrenTerminal: "done" } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const root = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "auto-root", title: "Root", actor: userActor });
    const child = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "auto-child",
      title: "Child",
      parentCaseId: root.case.id,
      actor: userActor,
    });

    await svc.transitionCase({ companyId: company.id, caseId: child.case.id, toStageKey: "done", expectedVersion: 1, actor: userActor });

    const [freshRoot] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, root.case.id));
    expect(freshRoot!.terminalKind).toBe("done");
    expect(freshRoot!.version).toBe(2);
    const rootEvents = await svc.listCaseEvents(company.id, root.case.id);
    expect(rootEvents.map((event) => event.type)).toEqual(["ingested", "children_terminal", "transitioned"]);
  });

  it("auto-advances a leased parent when child completion triggers a system transition", async () => {
    const company = await seedCompany();
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "auto-children-lease",
      name: "Auto children lease",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open", config: { autoAdvanceOnChildrenTerminal: "done" } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const root = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "leased-root", title: "Root", actor: userActor });
    const child = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "leased-child",
      title: "Child",
      parentCaseId: root.case.id,
      actor: userActor,
    });
    await svc.claimCase({
      companyId: company.id,
      caseId: root.case.id,
      actor: { type: "user", userId: "reviewer" },
    });

    await svc.transitionCase({ companyId: company.id, caseId: child.case.id, toStageKey: "done", expectedVersion: 1, actor: userActor });

    const [freshRoot] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, root.case.id));
    expect(freshRoot!.terminalKind).toBe("done");
    expect(freshRoot!.leaseToken).toBeNull();
    const rootEvents = await svc.listCaseEvents(company.id, root.case.id);
    expect(rootEvents.map((event) => event.type)).toEqual(["ingested", "claimed", "children_terminal", "transitioned"]);
  });

  it("keeps child completion committed when parent children-terminal auto-advance is gated", async () => {
    const company = await seedCompany();
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "auto-children-blocked",
      name: "Auto children blocked",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open", config: { autoAdvanceOnChildrenTerminal: "done" } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const root = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "blocked-root", title: "Root", actor: userActor });
    const child = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "blocked-child",
      title: "Child",
      parentCaseId: root.case.id,
      actor: userActor,
    });
    const blocker = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "open-blocker",
      title: "Open blocker",
      actor: userActor,
    });
    await svc.replaceBlockers({
      companyId: company.id,
      caseId: root.case.id,
      blockedByCaseIds: [blocker.case.id],
      actor: userActor,
    });

    await expect(
      svc.transitionCase({ companyId: company.id, caseId: child.case.id, toStageKey: "done", expectedVersion: 1, actor: userActor }),
    ).resolves.toMatchObject({ case: { terminalKind: "done" } });

    const [freshRoot] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, root.case.id));
    const [freshChild] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, child.case.id));
    expect(freshRoot!.terminalKind).toBeNull();
    expect(freshRoot!.terminalChildCount).toBe(1);
    expect(freshChild!.terminalKind).toBe("done");
    const rootEvents = await svc.listCaseEvents(company.id, root.case.id);
    expect(rootEvents.map((event) => event.type)).toEqual(["ingested", "blockers_set", "children_terminal"]);
  });

  it("records suggestion supersede, accept, and dismiss lifecycles", async () => {
    const { company, pipeline } = await seedPipeline();
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "suggest-accept",
      title: "Suggestion accept",
      actor: userActor,
    });
    const first = await svc.suggestTransition({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "review",
      rationale: "Needs review",
      actor: userActor,
    });
    const second = await svc.suggestTransition({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "in_progress",
      rationale: "Actually draft first",
      actor: userActor,
    });
    expect(second.suggestion.id).not.toBe(first.suggestion.id);

    const accepted = await svc.resolveSuggestion({
      companyId: company.id,
      caseId: created.case.id,
      suggestionId: second.suggestion.id,
      decision: "accept",
      expectedVersion: 1,
      actor: userActor,
    });
    expect(accepted.case.version).toBe(2);
    const acceptEvents = await svc.listCaseEvents(company.id, created.case.id);
    expect(acceptEvents.map((event) => event.type)).toEqual([
      "ingested",
      "transition_suggested",
      "transition_suggested",
      "transitioned",
      "suggestion_resolved",
    ]);

    const dismissCase = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "suggest-dismiss",
      title: "Suggestion dismiss",
      actor: userActor,
    });
    const suggestion = await svc.suggestTransition({
      companyId: company.id,
      caseId: dismissCase.case.id,
      toStageKey: "review",
      rationale: "Maybe review",
      actor: userActor,
    });
    await svc.resolveSuggestion({
      companyId: company.id,
      caseId: dismissCase.case.id,
      suggestionId: suggestion.suggestion.id,
      decision: "dismiss",
      reason: "Not ready",
      actor: userActor,
    });
    const [dismissed] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, dismissCase.case.id));
    expect(dismissed!.pendingSuggestion).toBeNull();
    expect(dismissed!.version).toBe(1);
  });

  it("writes an event for each case mutation and rejects agent mutations without run provenance", async () => {
    const { company, pipeline } = await seedPipeline();
    const agentActor = { type: "agent", agentId: randomUUID() } as PipelineActor;
    await expect(
      svc.ingestCase({
        companyId: company.id,
        pipelineId: pipeline.id,
        caseKey: "bad-agent",
        title: "Bad provenance",
        actor: agentActor,
      }),
    ).rejects.toMatchObject({ status: 422, details: { code: "run_id_required" } });

    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "events",
      title: "Events",
      actor: userActor,
    });
    expect(await eventCount(created.case.id)).toBe(1);
    await svc.patchCaseContent({ companyId: company.id, caseId: created.case.id, title: "Updated", actor: userActor });
    expect(await eventCount(created.case.id)).toBe(2);
    const claimed = await svc.claimCase({ companyId: company.id, caseId: created.case.id, actor: { type: "user", userId: "claimer" } });
    expect(await eventCount(created.case.id)).toBe(3);
    await svc.releaseCase({ companyId: company.id, caseId: created.case.id, leaseToken: claimed.leaseToken, actor: { type: "user", userId: "claimer" } });
    expect(await eventCount(created.case.id)).toBe(4);
    await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "in_progress",
      expectedVersion: 2,
      actor: userActor,
    });
    expect(await eventCount(created.case.id)).toBe(5);
  });

  it("fires a stage-entry automation routine once and keeps crash-retry idempotent", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Draft on enter");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "automation",
      name: "Automation",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "automation",
      title: "Automation case",
      actor: userActor,
    });

    const moved = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "drafting",
      expectedVersion: 1,
      actor: userActor,
    });
    expect(moved.automationLedger?.routineId).toBe(routine.id);
    expect(moved.automationExecution.status).toBe("succeeded");
    const ledgers = await db.select().from(pipelineAutomationExecutions);
    expect(ledgers).toHaveLength(1);
    expect(ledgers[0]!.triggeringEventId).toBe(moved.event.id);
    expect(ledgers[0]!.executionIssueId).toBeTruthy();
    const runsAfterTransition = await db.select().from(routineRuns);
    expect(runsAfterTransition).toHaveLength(1);
    const linksAfterTransition = await db.select().from(pipelineCaseIssueLinks);
    expect(linksAfterTransition).toHaveLength(1);
    expect(linksAfterTransition[0]!.role).toBe("automation");

    const [issue] = await db.select().from(issues).where(eq(issues.id, ledgers[0]!.executionIssueId!));
    expect(issue!.description).toContain("Pipeline Case Context");
    expect(issue!.description).toContain("untrustedContent");

    const triggerEvent = await db.insert(pipelineCaseEvents).values({
      companyId: company.id,
      caseId: created.case.id,
      type: "transitioned",
      actorType: "system",
      toStageId: moved.case.stageId,
      stageGeneration: moved.case.stageGeneration,
      payload: { simulatedCrash: true },
    }).returning();
    const automationId = ledgers[0]!.automationId;
    await db.insert(pipelineAutomationExecutions).values({
      companyId: company.id,
      caseId: created.case.id,
      automationId,
      triggeringEventId: triggerEvent[0]!.id,
      routineId: routine.id,
      status: "failed",
      stageId: moved.case.stageId,
      stageGeneration: moved.case.stageGeneration,
      error: "pending_dispatch",
    });

    const firstRetry = await svc.retryAutomation({
      companyId: company.id,
      caseId: created.case.id,
      automationId,
      actor: userActor,
    });
    const secondRetry = await svc.retryAutomation({
      companyId: company.id,
      caseId: created.case.id,
      automationId,
      actor: userActor,
    });
    expect(firstRetry.status).toBe("succeeded");
    expect(secondRetry.status).toBe("succeeded");
    const runsAfterRetries = await db.select().from(routineRuns);
    expect(runsAfterRetries).toHaveLength(2);
    const crashExecutions = await db
      .select()
      .from(pipelineAutomationExecutions)
      .where(eq(pipelineAutomationExecutions.triggeringEventId, triggerEvent[0]!.id));
    expect(crashExecutions).toHaveLength(1);
    expect(crashExecutions[0]!.executionIssueId).toBeTruthy();
    const crashLinks = await db
      .select()
      .from(pipelineCaseIssueLinks)
      .where(eq(pipelineCaseIssueLinks.issueId, crashExecutions[0]!.executionIssueId!));
    expect(crashLinks).toHaveLength(1);
  });

  it("does not re-dispatch a failed attempt that a newer successful one superseded", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Superseded failure");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "superseded-failure",
      name: "Superseded failure",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "superseded-failure",
      title: "Superseded failure",
      actor: userActor,
    });
    const entered = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "drafting",
      expectedVersion: created.case.version,
      actor: userActor,
    });
    const [event] = await db.insert(pipelineCaseEvents).values({
      companyId: company.id,
      caseId: created.case.id,
      type: "transitioned",
      actorType: "system",
      toStageId: entered.case.stageId,
      stageGeneration: entered.case.stageGeneration,
      payload: { test: true },
    }).returning();
    await db.insert(pipelineAutomationExecutions).values({
      companyId: company.id,
      caseId: created.case.id,
      automationId: entered.automationLedger!.automationId,
      triggeringEventId: event!.id,
      routineId: routine.id,
      status: "failed",
      stageId: entered.case.stageId,
      stageGeneration: entered.case.stageGeneration,
      error: "boom",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });

    const retried = await svc.retryAutomation({
      companyId: company.id,
      caseId: created.case.id,
      automationId: entered.automationLedger!.automationId,
      actor: userActor,
    });

    expect(retried).toMatchObject({ status: "succeeded", execution: { id: entered.automationLedger!.id } });
    expect(await db.select().from(routineRuns)).toHaveLength(1);
  });

  it("recovers a safely matchable pre-hardening pending stage-entry automation", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Legacy pending dispatch");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "legacy-pending-dispatch",
      name: "Legacy pending dispatch",
      actor: userActor,
      stages: [
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      stageKey: "drafting",
      caseKey: "legacy-pending-dispatch",
      title: "Legacy pending dispatch",
      actor: userActor,
    });
    const priorAttemptId = created.automationLedger!.id;
    await db.delete(pipelineCaseIssueLinks)
      .where(eq(pipelineCaseIssueLinks.automationAttemptId, priorAttemptId));
    await db.delete(pipelineAutomationExecutions)
      .where(eq(pipelineAutomationExecutions.id, priorAttemptId));
    await db.update(pipelineCaseEvents)
      .set({ stageGeneration: null })
      .where(eq(pipelineCaseEvents.id, created.event.id));
    const [legacyExecution] = await db.insert(pipelineAutomationExecutions).values({
      companyId: company.id,
      caseId: created.case.id,
      automationId: created.automationLedger!.automationId,
      triggeringEventId: created.event.id,
      routineId: routine.id,
      status: "failed",
      stageId: null,
      stageGeneration: null,
      error: "pending_dispatch",
    }).returning();

    // A legacy entry may only claim the migration baseline generation. This
    // prevents an old A-stage event from being revived after A-to-B-to-A.
    await db.update(pipelineCases)
      .set({ stageGeneration: created.case.stageGeneration + 1 })
      .where(eq(pipelineCases.id, created.case.id));
    await expect(svc.retryAutomation({
      companyId: company.id,
      caseId: created.case.id,
      automationId: legacyExecution!.automationId,
      actor: userActor,
    })).rejects.toMatchObject({ status: 404 });
    await db.update(pipelineCases)
      .set({ stageGeneration: created.case.stageGeneration })
      .where(eq(pipelineCases.id, created.case.id));

    const recovered = await svc.retryAutomation({
      companyId: company.id,
      caseId: created.case.id,
      automationId: legacyExecution!.automationId,
      actor: userActor,
    });
    expect(recovered).toMatchObject({ status: "succeeded", execution: { id: legacyExecution!.id } });
    const [persisted] = await db
      .select()
      .from(pipelineAutomationExecutions)
      .where(eq(pipelineAutomationExecutions.id, legacyExecution!.id));
    expect(persisted).toMatchObject({
      stageId: created.case.stageId,
      stageGeneration: created.case.stageGeneration,
      status: "succeeded",
      error: null,
    });
  });

  it("serializes concurrent automation ownership by case and attempt", async () => {
    const { company, pipeline } = await seedPipeline();
    const routine = await seedRoutine(company.id, "Attachment reservation");
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "attempt-reservation",
      title: "Attempt reservation",
      actor: userActor,
    });
    const [attempt] = await db.insert(pipelineAutomationExecutions).values({
      companyId: company.id,
      caseId: created.case.id,
      automationId: "attempt-reservation",
      triggeringEventId: created.event.id,
      routineId: routine.id,
      status: "failed",
      stageId: created.case.stageId,
      stageGeneration: created.case.stageGeneration,
      error: "pending_dispatch",
    }).returning();
    const [firstIssue, secondIssue] = await db.insert(issues).values([
      { companyId: company.id, title: "First returned issue", status: "todo", priority: "medium" },
      { companyId: company.id, title: "Second returned issue", status: "todo", priority: "medium" },
    ]).returning();
    const reserve = (issueId: string) => db
      .insert(pipelineCaseIssueLinks)
      .values({
        companyId: company.id,
        caseId: created.case.id,
        issueId,
        role: "automation",
        automationAttemptId: attempt!.id,
        attachmentState: "reserved",
      })
      .onConflictDoNothing()
      .returning({ issueId: pipelineCaseIssueLinks.issueId });

    const [firstReservation, secondReservation] = await Promise.all([
      reserve(firstIssue!.id),
      reserve(secondIssue!.id),
    ]);
    expect(firstReservation.length + secondReservation.length).toBe(1);
    const links = await db
      .select({ issueId: pipelineCaseIssueLinks.issueId })
      .from(pipelineCaseIssueLinks)
      .where(and(
        eq(pipelineCaseIssueLinks.caseId, created.case.id),
        eq(pipelineCaseIssueLinks.automationAttemptId, attempt!.id),
      ));
    expect(links).toHaveLength(1);
    expect([firstIssue!.id, secondIssue!.id]).toContain(links[0]!.issueId);
  });

  it("carries saved stage automation workspace context into the execution issue", async () => {
    const { company, pipeline, byKey } = await seedPipeline();
    const routineSeed = await seedRoutine(company.id, "Workspace automation seed");
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(projects).values({
      id: projectId,
      companyId: company.id,
      name: "Automation project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId: company.id,
      projectId,
      name: "Automation workspace",
      isPrimary: true,
      sharedWorkspaceKey: "pipeline-automation-primary",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId: company.id,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Automation worktree",
      status: "active",
      providerType: "git_worktree",
    });

    const updatedStage = await svc.updateStage({
      companyId: company.id,
      pipelineId: pipeline.id,
      stageId: byKey.get("in_progress")!.id,
      patch: {
        config: {
          automation: {
            assigneeAgentId: routineSeed.assigneeAgentId,
            instructionsBody: "Use the selected workspace.",
            projectId,
            projectWorkspaceId,
            executionWorkspaceId,
            executionWorkspacePreference: "reuse_existing",
            executionWorkspaceSettings: { mode: "isolated_workspace" },
          },
        },
      },
      actor: userActor,
    });
    expect((updatedStage.config as { onEnter?: unknown }).onEnter).toMatchObject({
      type: "run_routine",
      projectId,
      projectWorkspaceId,
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "isolated_workspace" },
    });

    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "workspace-context",
      title: "Workspace context case",
      actor: userActor,
    });
    const moved = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "in_progress",
      expectedVersion: 1,
      actor: userActor,
    });

    expect(moved.automationExecution.status).toBe("succeeded");
    const executionIssueId = moved.automationExecution.status === "succeeded"
      ? moved.automationExecution.execution.executionIssueId
      : null;
    const [issue] = await db
      .select({
        projectId: issues.projectId,
        projectWorkspaceId: issues.projectWorkspaceId,
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
        executionWorkspaceSettings: issues.executionWorkspaceSettings,
      })
      .from(issues)
      .where(eq(issues.id, executionIssueId!));

    expect(issue).toEqual({
      projectId,
      projectWorkspaceId,
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "isolated_workspace" },
    });
  });

  it("defaults, preserves, and interpolates pipeline automation issue title templates", async () => {
    const { company, pipeline, byKey } = await seedPipeline();
    const routineSeed = await seedRoutine(company.id, "Automation seed");
    const stageId = byKey.get("in_progress")!.id;

    const firstSave = await svc.updateStage({
      companyId: company.id,
      pipelineId: pipeline.id,
      stageId,
      patch: {
        config: {
          automation: {
            assigneeAgentId: routineSeed.assigneeAgentId,
            instructionsBody: "Draft from {{body}} for {{case_title}}.",
          },
        },
      },
      actor: userActor,
    });
    const firstRoutineId = (firstSave.config as { onEnter?: { routineId?: string } }).onEnter?.routineId;
    expect(firstRoutineId).toBeTruthy();
    const [defaultRoutine] = await db.select().from(routines).where(eq(routines.id, firstRoutineId!));
    expect(defaultRoutine!.title).toBe(PIPELINE_AUTOMATION_DEFAULT_TITLE_TEMPLATE);
    expect((defaultRoutine!.variables ?? []).map((variable) => variable.name)).toEqual([
      "pipeline_name",
      "stage_name",
      "case_title",
      "body",
    ]);

    await db
      .update(routines)
      .set({ title: "Custom {{case_key}}: {{case_title}}" })
      .where(eq(routines.id, firstRoutineId!));
    await svc.updateStage({
      companyId: company.id,
      pipelineId: pipeline.id,
      stageId,
      patch: {
        config: {
          automation: {
            assigneeAgentId: routineSeed.assigneeAgentId,
            instructionsBody: "Updated instructions for {{case_title}}.",
          },
        },
      },
      actor: userActor,
    });
    const [customRoutine] = await db.select().from(routines).where(eq(routines.id, firstRoutineId!));
    expect(customRoutine!.title).toBe("Custom {{case_key}}: {{case_title}}");
    expect((customRoutine!.variables ?? []).map((variable) => variable.name)).toContain("case_key");

    await db
      .update(routines)
      .set({ title: "In progress automation" })
      .where(eq(routines.id, firstRoutineId!));
    await svc.updateStage({
      companyId: company.id,
      pipelineId: pipeline.id,
      stageId,
      patch: {
        config: {
          automation: {
            assigneeAgentId: routineSeed.assigneeAgentId,
            instructionsBody: "Runtime interpolation for {{case_title}}.",
          },
        },
      },
      actor: userActor,
    });
    const [upgradedRoutine] = await db.select().from(routines).where(eq(routines.id, firstRoutineId!));
    expect(upgradedRoutine!.title).toBe(PIPELINE_AUTOMATION_DEFAULT_TITLE_TEMPLATE);

    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "pulpit-opinion",
      title: "Pulpit opinion piece",
      body: "Agentic work should be composed, not rebuilt",
      actor: userActor,
    });
    const moved = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "in_progress",
      expectedVersion: 1,
      actor: userActor,
    });
    expect(moved.automationExecution.status).toBe("succeeded");
    const executionIssueId = moved.automationExecution.status === "succeeded"
      ? moved.automationExecution.execution.executionIssueId
      : null;
    const [issue] = await db
      .select({ title: issues.title })
      .from(issues)
      .where(eq(issues.id, executionIssueId!));
    expect(issue!.title).toBe("Content / In progress: Pulpit opinion piece");
  });

  it("keeps the routine's triggers in pipeline automation revisions (BLO-66073)", async () => {
    const { company, pipeline, byKey } = await seedPipeline();
    const { assigneeAgentId } = await seedRoutine(company.id, "Automation seed");
    const save = (instructionsBody: string) =>
      svc.updateStage({
        companyId: company.id,
        pipelineId: pipeline.id,
        stageId: byKey.get("in_progress")!.id,
        patch: { config: { automation: { assigneeAgentId, instructionsBody } } },
        actor: userActor,
      });
    const routineId = ((await save("First.")).config as { onEnter: { routineId: string } }).onEnter.routineId;
    // The default title's placeholders are required variables, which a schedule cannot fill.
    await db.update(routines).set({ variables: [] }).where(eq(routines.id, routineId));
    await routineService(db, { heartbeat: noopHeartbeat })
      .createTrigger(routineId, { kind: "schedule", cronExpression: "0 * * * *", timezone: "UTC", enabled: true }, {});

    await save("Second.");

    const [latest] = await db
      .select({ snapshot: routineRevisions.snapshot })
      .from(routineRevisions)
      .innerJoin(routines, eq(routines.latestRevisionId, routineRevisions.id))
      .where(eq(routines.id, routineId));
    expect(latest!.snapshot.triggers).toMatchObject([{ kind: "schedule", enabled: true }]);
  });

  it("rejects cross-company stage automation routines at save and execution", async () => {
    const company = await seedCompany();
    const otherCompany = await seedCompany();
    const routine = await seedRoutine(company.id, "Own routine");
    const otherRoutine = await seedRoutine(otherCompany.id, "Other routine");

    await expect(svc.createPipeline({
      companyId: company.id,
      key: "bad-automation",
      name: "Bad automation",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: otherRoutine.id } } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    })).rejects.toMatchObject({ status: 422, details: { code: "validation" } });

    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "execution-automation",
      name: "Execution automation",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "cross-company-execution",
      title: "Cross-company execution",
      actor: userActor,
    });
    const moved = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "drafting",
      expectedVersion: 1,
      actor: userActor,
    });
    expect(moved.automationExecution.status).toBe("succeeded");

    const [triggerEvent] = await db.insert(pipelineCaseEvents).values({
      companyId: company.id,
      caseId: created.case.id,
      type: "transitioned",
      actorType: "system",
      toStageId: moved.case.stageId,
      stageGeneration: moved.case.stageGeneration,
      payload: { crossCompanyRoutine: true },
    }).returning();
    const [badExecution] = await db.insert(pipelineAutomationExecutions).values({
      companyId: company.id,
      caseId: created.case.id,
      automationId: moved.automationLedger!.automationId,
      triggeringEventId: triggerEvent!.id,
      routineId: otherRoutine.id,
      status: "failed",
      stageId: moved.case.stageId,
      stageGeneration: moved.case.stageGeneration,
      error: "pending_dispatch",
    }).returning();

    const retried = await svc.retryAutomation({
      companyId: company.id,
      caseId: created.case.id,
      automationId: moved.automationLedger!.automationId,
      actor: userActor,
    });
    expect(retried.status).toBe("failed");
    const [execution] = await db
      .select()
      .from(pipelineAutomationExecutions)
      .where(eq(pipelineAutomationExecutions.id, badExecution!.id));
    expect(execution!.error).toContain("same company");
    const events = await svc.listCaseEvents(company.id, created.case.id);
    expect(events.filter((event) => event.type === "automation_failed")).toHaveLength(1);
  });

  it("auto-advances after retry creates a fresh terminal child rollup", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Retry child cleanup");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "retry-child-cleanup",
      name: "Retry child cleanup",
      actor: userActor,
      stages: [
        {
          key: "build",
          name: "Build",
          kind: "working",
          config: {
            autoAdvanceOnChildrenTerminal: "review",
            onEnter: {
              type: "run_routine",
              id: "build-children",
              routineId: routine.id,
            },
          },
        },
        { key: "review", name: "Review", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const parent = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "parent",
      title: "Parent",
      actor: userActor,
    });
    const [event] = await db.insert(pipelineCaseEvents).values({
      companyId: company.id,
      caseId: parent.case.id,
      type: "transitioned",
      actorType: "system",
      toStageId: parent.case.stageId,
      stageGeneration: parent.case.stageGeneration,
      payload: { test: true },
    }).returning();
    const [attempt] = await db.insert(pipelineAutomationExecutions).values({
      companyId: company.id,
      caseId: parent.case.id,
      automationId: "build-children",
      triggeringEventId: event!.id,
      routineId: routine.id,
      status: "failed",
      stageId: parent.case.stageId,
      stageGeneration: parent.case.stageGeneration,
      error: "boom",
    }).returning();
    const child = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "child",
      title: "Child",
      parentCaseId: parent.case.id,
      actor: userActor,
    });
    await db
      .update(pipelineCases)
      .set({ automationAttemptId: attempt!.id })
      .where(eq(pipelineCases.id, child.case.id));
    await svc.transitionCase({
      companyId: company.id,
      caseId: child.case.id,
      toStageKey: "done",
      expectedVersion: child.case.version,
      actor: userActor,
    });
    const [reviewingParent] = await db
      .select({ version: pipelineCases.version, stageKey: pipelineStages.key })
      .from(pipelineCases)
      .innerJoin(pipelineStages, eq(pipelineCases.stageId, pipelineStages.id))
      .where(eq(pipelineCases.id, parent.case.id));
    expect(reviewingParent!.stageKey).toBe("review");

    const retry = await svc.retryStageAutomation({
      companyId: company.id,
      caseId: parent.case.id,
      scope: "previous_stage",
      targetStageId: event!.toStageId,
      expectedVersion: reviewingParent!.version,
      cleanup: {
        retireDirectChildren: true,
        retireDescendants: true,
        cancelLinkedAutomationIssues: true,
      },
      actor: userActor,
    });
    const retryChild = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "retry-child",
      title: "Retry child",
      parentCaseId: parent.case.id,
      actor: userActor,
    });
    await db
      .update(pipelineCases)
      .set({ automationAttemptId: retry.automationLedger.id })
      .where(eq(pipelineCases.id, retryChild.case.id));
    await svc.transitionCase({
      companyId: company.id,
      caseId: retryChild.case.id,
      toStageKey: "done",
      expectedVersion: retryChild.case.version,
      actor: userActor,
    });

    const [freshParent] = await db
      .select({ childCount: pipelineCases.childCount, terminalChildCount: pipelineCases.terminalChildCount, stageKey: pipelineStages.key })
      .from(pipelineCases)
      .innerJoin(pipelineStages, eq(pipelineCases.stageId, pipelineStages.id))
      .where(eq(pipelineCases.id, parent.case.id));
    const [freshChild] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, child.case.id));
    expect(freshParent!.childCount).toBe(2);
    expect(freshParent!.terminalChildCount).toBe(2);
    expect(freshParent!.stageKey).toBe("review");
    expect(freshChild!.terminalKind).toBe("cancelled");
    expect(freshChild!.retiredReason).toBe("automation_retry");
    const events = await svc.listCaseEvents(company.id, parent.case.id);
    expect(events.filter((pipelineEvent) => pipelineEvent.type === "children_terminal")).toHaveLength(2);
  });

  it("updates intermediate terminal counts when retry retires descendants only", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Retry descendants only");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "retry-descendants-only",
      name: "Retry descendants only",
      actor: userActor,
      stages: [
        {
          key: "build",
          name: "Build",
          kind: "working",
          config: {
            onEnter: {
              type: "run_routine",
              id: "build-descendants",
              routineId: routine.id,
            },
          },
        },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const parent = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "descendants-parent",
      title: "Descendants parent",
      actor: userActor,
    });
    const [event] = await db.insert(pipelineCaseEvents).values({
      companyId: company.id,
      caseId: parent.case.id,
      type: "transitioned",
      actorType: "system",
      toStageId: parent.case.stageId,
      stageGeneration: parent.case.stageGeneration,
      payload: { test: true },
    }).returning();
    const [attempt] = await db.insert(pipelineAutomationExecutions).values({
      companyId: company.id,
      caseId: parent.case.id,
      automationId: "build-descendants",
      triggeringEventId: event!.id,
      routineId: routine.id,
      status: "failed",
      stageId: parent.case.stageId,
      stageGeneration: parent.case.stageGeneration,
      error: "boom",
    }).returning();
    const child = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "descendants-child",
      title: "Descendants child",
      parentCaseId: parent.case.id,
      actor: userActor,
    });
    await db
      .update(pipelineCases)
      .set({ automationAttemptId: attempt!.id })
      .where(eq(pipelineCases.id, child.case.id));
    const grandchild = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "descendants-grandchild",
      title: "Descendants grandchild",
      parentCaseId: child.case.id,
      actor: userActor,
    });

    await svc.retryStageAutomation({
      companyId: company.id,
      caseId: parent.case.id,
      scope: "current_stage",
      expectedVersion: parent.case.version,
      cleanup: {
        retireDirectChildren: false,
        retireDescendants: true,
        cancelLinkedAutomationIssues: false,
      },
      actor: userActor,
    });

    const [freshParent] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, parent.case.id));
    const [freshChild] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, child.case.id));
    const [freshGrandchild] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, grandchild.case.id));
    expect(freshParent!.terminalChildCount).toBe(0);
    expect(freshChild!.terminalKind).toBeNull();
    expect(freshChild!.terminalChildCount).toBe(1);
    expect(freshGrandchild!.terminalKind).toBe("cancelled");
    expect(freshGrandchild!.retiredReason).toBe("automation_retry");
  });

  it.each([
    { before: "todo", cancelledBefore: null },
    { before: "cancelled", cancelledBefore: new Date("2026-01-01T00:00:00.000Z") },
  ])("stamps cancelledAt when a current-stage retry cancels a $before automation issue", async ({ before, cancelledBefore }) => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Retry current stage");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "retry-current-stage",
      name: "Retry current stage",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "retry-current-stage",
      title: "Retry current stage",
      actor: userActor,
    });
    const entered = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "drafting",
      expectedVersion: created.case.version,
      actor: userActor,
    });
    const issueId = entered.automationExecution.status === "succeeded"
      ? entered.automationExecution.execution.executionIssueId!
      : "";
    await db.update(issues).set({ status: before, cancelledAt: cancelledBefore }).where(eq(issues.id, issueId));

    const startedAt = Date.now();
    const retry = await svc.retryStageAutomation({
      companyId: company.id,
      caseId: created.case.id,
      scope: "current_stage",
      expectedVersion: entered.case.version,
      cleanup: {
        retireDirectChildren: false,
        retireDescendants: false,
        cancelLinkedAutomationIssues: true,
      },
      actor: userActor,
    });

    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue!.status).toBe("cancelled");
    if (cancelledBefore) expect(issue!.cancelledAt).toEqual(cancelledBefore);
    else expect(issue!.cancelledAt!.getTime()).toBeGreaterThanOrEqual(startedAt);
    const cancelledNow = cancelledBefore ? [] : [issueId];
    expect(retry.retired.issueIds).toEqual(cancelledNow);
    const [event] = await db.select().from(pipelineCaseEvents).where(and(
      eq(pipelineCaseEvents.caseId, created.case.id),
      eq(pipelineCaseEvents.type, "automation_effects_retired"),
    ));
    expect(event!.payload).toMatchObject({ cancelledIssueIds: cancelledNow });
  });

  it.each(["another item", "this item's work link"])("keeps an automation issue that %s still holds on a current-stage retry", async (holder) => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Coalesced retry");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "coalesced-retry",
      name: "Coalesced retry",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const entered = [] as Array<Awaited<ReturnType<typeof svc.transitionCase>>>;
    for (const caseKey of ["retrying-owner", "remaining-owner"]) {
      const created = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, actor: userActor });
      entered.push(await svc.transitionCase({
        companyId: company.id,
        caseId: created.case.id,
        toStageKey: "drafting",
        expectedVersion: created.case.version,
        actor: userActor,
      }));
    }
    const sharedIssueId = entered[0]!.automationExecution.status === "succeeded"
      ? entered[0]!.automationExecution.execution.executionIssueId!
      : "";
    const retriedAttemptId = entered[0]!.automationLedger!.id;
    if (holder === "another item") {
      await db.update(pipelineCaseIssueLinks)
        .set({ issueId: sharedIssueId })
        .where(eq(pipelineCaseIssueLinks.automationAttemptId, entered[1]!.automationLedger!.id));
    } else {
      await db.insert(pipelineCaseIssueLinks)
        .values({ companyId: company.id, caseId: entered[0]!.case.id, issueId: sharedIssueId, role: "work" });
    }
    const plan = await svc.getAutomationRetryPlan({ companyId: company.id, caseId: entered[0]!.case.id, scope: "current_stage" });
    expect(plan.effectCounts.linkedAutomationIssues).toBe(0);

    const retry = await svc.retryStageAutomation({
      companyId: company.id,
      caseId: entered[0]!.case.id,
      scope: "current_stage",
      expectedVersion: entered[0]!.case.version,
      cleanup: { retireDirectChildren: false, retireDescendants: false, cancelLinkedAutomationIssues: true },
      actor: userActor,
    });

    const [sharedIssue] = await db.select().from(issues).where(eq(issues.id, sharedIssueId));
    const links = await db.select().from(pipelineCaseIssueLinks).where(eq(pipelineCaseIssueLinks.issueId, sharedIssueId));
    expect(sharedIssue!.status).toBe("todo");
    expect(retry.retired.issueIds).toEqual([]);
    expect(links.find((link) => link.automationAttemptId === retriedAttemptId))
      .toMatchObject({ retiredReason: "automation_retry", retiredByAttemptId: retry.automationLedger.id });
    expect(links.find((link) => link.automationAttemptId !== retriedAttemptId)).toMatchObject({ retiredAt: null });
  });

  it("finds descendants at every depth ingest allows", async () => {
    const { company, pipeline } = await seedPipeline();
    let parentCaseId: string | null = null;
    const ids: string[] = [];
    for (let index = 0; index < 32; index += 1) {
      const created = await svc.ingestCase({
        companyId: company.id, pipelineId: pipeline.id, caseKey: `deep-${index}`, title: `Deep ${index}`, parentCaseId, actor: userActor,
      });
      parentCaseId = created.case.id;
      ids.push(created.case.id);
    }
    expect(new Set(await descendantCaseIds(db, company.id, [ids[0]!]))).toEqual(new Set(ids.slice(1)));
  });

  it("counts a children_terminal event only if it is from this transaction or the item's current stay", async () => {
    const { company, pipeline, byKey } = await seedPipeline();
    const root = (await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "r", title: "r", actor: userActor })).case;
    const stageId = byKey.get("done")!.id;
    const rollup = { total: 1, done: 1, cancelled: 0, open: 0, complete: true };
    const hour = 3_600_000;
    const insertEvent = (tx: typeof db, type: string, at: Date | null, extra: Record<string, unknown> = {}) =>
      tx.insert(pipelineCaseEvents).values({
        companyId: company.id, caseId: root.id, type, actorType: "system", payload: extra,
        createdAt: at ?? sql`clock_timestamp()`,
        ...(type === "transitioned" ? { toStageId: stageId } : {}),
      } as typeof pipelineCaseEvents.$inferInsert);
    // The item re-entered the stage two hours from now; another transaction's event, an hour from now, predates that.
    await insertEvent(db, "transitioned", new Date(Date.now() + 2 * hour));
    await insertEvent(db, "children_terminal", new Date(Date.now() + hour), { rollup });
    expect(await hasChildrenTerminalEventForRollup(db, root.id, stageId, rollup)).toBe(false);
    // This transaction's own event counts even though the stay began after it.
    await db.transaction(async (tx) => {
      await insertEvent(tx, "children_terminal", null, { rollup: { ...rollup, total: 2 } });
      expect(await hasChildrenTerminalEventForRollup(tx, root.id, stageId, { ...rollup, total: 2 })).toBe(true);
    });
  });

  it("reparenting takes the deeper parent before touching the shallower one", async () => {
    const { company, pipeline } = await seedPipeline();
    const ingest = async (caseKey: string, parentCaseId?: string) =>
      (await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, parentCaseId, actor: userActor })).case;
    const oldRoot = await ingest("old-root");
    const child = await ingest("child", oldRoot.id);
    const newRoot = await ingest("new-root");
    const mid = await ingest("mid", newRoot.id);
    const deep = await ingest("deep", mid.id);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockedP = new Promise<void>((resolve) => { locked = resolve; });
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`select id from pipeline_cases where id = ${deep.id} for no key update`);
      locked();
      await held;
    });
    await lockedP;
    const reparent = svc.patchCaseContent({ companyId: company.id, caseId: child.id, parentCaseId: deep.id, actor: userActor });
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      // The reparent waits on the deep parent; the shallow old parent must not be held meanwhile.
      await db.execute(sql`select id from pipeline_cases where id = ${oldRoot.id} for no key update nowait`);
    } finally {
      release();
      await holder;
      await reparent;
    }
  });

  it.each(["a retry", "a reparent", "a stage deletion", "an empty breakdown"])(
    "runs the automation of an item that %s auto-advances",
    async (trigger) => {
      const company = await seedCompany();
      const routine = await seedRoutine(company.id, "Gate automation");
      const pieces = await svc.createPipeline({ companyId: company.id, key: "gate-pieces", name: "Pieces", actor: userActor });
      const runRoutine = { onEnter: { type: "run_routine" as const, routineId: routine.id } };
      const pipeline = await svc.createPipeline({
        companyId: company.id,
        key: "gate-automation",
        name: "Gate automation",
        actor: userActor,
        stages: [
          { key: "intake", name: "Intake", kind: "open" },
          { key: "drafting", name: "Drafting", kind: "working", config: runRoutine },
          {
            key: "waiting",
            name: "Waiting",
            kind: "working",
            config: {
              breakdown: {
                targetPipelineId: pieces.id,
                targetStageKey: "intake",
                waitForPieces: true,
                whenFinishedMoveTo: "reviewing",
              },
            },
          },
          { key: "reviewing", name: "Reviewing", kind: "working", config: runRoutine },
          { key: "done", name: "Done", kind: "done" },
          { key: "cancelled", name: "Cancelled", kind: "cancelled" },
        ],
      });
      const ingest = (caseKey: string, stageKey: string, parentCaseId?: string) =>
        svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, stageKey, parentCaseId, actor: userActor });
      let waiting: Awaited<ReturnType<typeof ingest>>;
      if (trigger === "a retry") {
        const retried = await ingest("retried", "intake");
        const entered = await svc.transitionCase({
          companyId: company.id,
          caseId: retried.case.id,
          toStageKey: "drafting",
          expectedVersion: retried.case.version,
          actor: userActor,
        });
        waiting = await ingest("survivor", "waiting", retried.case.id);
        await db.update(pipelineCases)
          .set({ automationAttemptId: entered.automationLedger!.id })
          .where(eq(pipelineCases.id, waiting.case.id));
        await ingest("grandchild", "intake", waiting.case.id);
        await svc.retryStageAutomation({
          companyId: company.id,
          caseId: retried.case.id,
          scope: "current_stage",
          expectedVersion: entered.case.version,
          cleanup: { retireDirectChildren: false, retireDescendants: true, cancelLinkedAutomationIssues: true },
          actor: userActor,
        });
      } else if (trigger === "a reparent") {
        waiting = await ingest("parent", "waiting");
        const child = await ingest("child", "done");
        await svc.patchCaseContent({ companyId: company.id, caseId: child.case.id, parentCaseId: waiting.case.id, actor: userActor });
      } else if (trigger === "a stage deletion") {
        waiting = await ingest("parent", "waiting");
        await ingest("child", "intake", waiting.case.id);
        const stages = await svc.listStages(company.id, pipeline.id);
        const stageId = (key: string) => stages.find((stage) => stage.key === key)!.id;
        await svc.deleteStage({ companyId: company.id, pipelineId: pipeline.id, stageId: stageId("intake"), moveCasesToStageId: stageId("done") });
      } else {
        waiting = await ingest("parent", "waiting");
        await svc.breakdownCase({ companyId: company.id, caseId: waiting.case.id, items: [], actor: userActor });
      }

      const executions = await db.select().from(pipelineAutomationExecutions)
        .where(eq(pipelineAutomationExecutions.caseId, waiting.case.id));
      expect(executions.map(({ status, error }) => ({ status, error }))).toEqual([{ status: "succeeded", error: null }]);
    },
  );

  it.each(["succeeds", "fails"])("cancels every live attempt on a retry after a rerun that %s", async (outcome) => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Retry after rerun");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "retry-after-rerun",
      name: "Retry after rerun",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "rerun", title: "Rerun", actor: userActor });
    const entered = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "drafting",
      expectedVersion: created.case.version,
      actor: userActor,
    });
    const retry = () => svc.retryStageAutomation({
      companyId: company.id,
      caseId: created.case.id,
      scope: "current_stage",
      expectedVersion: entered.case.version,
      cleanup: { retireDirectChildren: false, retireDescendants: false, cancelLinkedAutomationIssues: true },
      actor: userActor,
    });
    const first = await retry();
    if (outcome === "fails") await db.update(routines).set({ status: "archived" }).where(eq(routines.id, routine.id));
    const rerun = await svc.rerunCurrentStageAutomation({ companyId: company.id, caseId: created.case.id, actor: userActor });
    expect(rerun.automationExecution.status).toBe(outcome === "fails" ? "failed" : "succeeded");
    await db.update(routines).set({ status: "active" }).where(eq(routines.id, routine.id));
    if (outcome === "succeeds") {
      const latest = await svc.retryAutomation({
        companyId: company.id,
        caseId: created.case.id,
        automationId: rerun.automationLedger.automationId,
        actor: userActor,
      });
      expect(latest.status === "succeeded" && latest.execution.id).toBe(rerun.automationLedger.id);
    }

    const second = await retry();

    const links = await db.select({ attemptId: pipelineCaseIssueLinks.automationAttemptId, status: issues.status })
      .from(pipelineCaseIssueLinks)
      .innerJoin(issues, eq(pipelineCaseIssueLinks.issueId, issues.id))
      .where(eq(pipelineCaseIssueLinks.caseId, created.case.id));
    expect(second.plan.previousAttemptId)
      .toBe((outcome === "fails" ? first : rerun).automationLedger.id);
    expect(links.filter((link) => link.attemptId !== second.automationLedger.id).map((link) => link.status))
      .toEqual(links.slice(1).map(() => "cancelled"));
    expect(links.find((link) => link.attemptId === second.automationLedger.id)!.status).toBe("todo");
  });

  it("retires a retry's child items on the next retry after a rerun that created none", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Children across rerun");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "children-across-rerun",
      name: "Children across rerun",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "parent", title: "Parent", actor: userActor });
    const entered = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "drafting",
      expectedVersion: created.case.version,
      actor: userActor,
    });
    const retry = async (retireDirectChildren: boolean) => svc.retryStageAutomation({
      companyId: company.id,
      caseId: created.case.id,
      scope: "current_stage",
      expectedVersion: (await db.select().from(pipelineCases).where(eq(pipelineCases.id, created.case.id)))[0]!.version,
      cleanup: { retireDirectChildren, retireDescendants: false, cancelLinkedAutomationIssues: true },
      actor: userActor,
    });
    const addChild = async (caseKey: string, automationAttemptId: string) => {
      const child = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, parentCaseId: created.case.id, actor: userActor });
      await db.update(pipelineCases).set({ automationAttemptId }).where(eq(pipelineCases.id, child.case.id));
      return child.case.id;
    };
    // An earlier visit to the stage: a later retry must leave its child items alone.
    const [visit] = await db.select().from(pipelineAutomationExecutions)
      .where(and(eq(pipelineAutomationExecutions.caseId, created.case.id), eq(pipelineAutomationExecutions.stageGeneration, entered.case.stageGeneration)));
    const [earlierVisit] = await db.insert(pipelineAutomationExecutions).values({
      ...visit!,
      id: undefined,
      triggeringEventId: (await db.insert(pipelineCaseEvents).values({
        companyId: company.id,
        caseId: created.case.id,
        type: "transitioned",
        actorType: "system",
        payload: {},
      }).returning())[0]!.id,
      stageGeneration: entered.case.stageGeneration - 1,
      executionIssueId: null,
    }).returning();
    const earlierChildId = await addChild("earlier", earlierVisit!.id);
    const first = await retry(false);
    const childId = await addChild("retried", first.automationLedger.id);
    await svc.rerunCurrentStageAutomation({ companyId: company.id, caseId: created.case.id, actor: userActor });

    const second = await retry(true);

    expect(second.retired.caseIds).toEqual([childId]);
    const [earlierChild] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, earlierChildId));
    expect(earlierChild!.retiredAt).toBeNull();
  });

  it("releases the running owner and deferred wakes of an issue a current-stage retry cancels", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Retry running owner");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "retry-running-owner",
      name: "Retry running owner",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "retry-running-owner",
      title: "Retry running owner",
      actor: userActor,
    });
    const entered = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "drafting",
      expectedVersion: created.case.version,
      actor: userActor,
    });
    const issueId = entered.automationExecution.status === "succeeded"
      ? entered.automationExecution.execution.executionIssueId!
      : "";
    const runningRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runningRunId,
      companyId: company.id,
      agentId: routine.assigneeAgentId!,
      status: "running",
      invocationSource: "assignment",
      contextSnapshot: { issueId },
    });
    await db.update(issues).set({
      status: "in_progress",
      executionRunId: runningRunId,
      checkoutRunId: runningRunId,
    }).where(eq(issues.id, issueId));
    await db.insert(agentWakeupRequests).values({
      companyId: company.id,
      agentId: routine.assigneeAgentId!,
      source: "comment",
      status: "deferred_issue_execution",
      payload: { issueId },
    });

    const plan = await svc.getAutomationRetryPlan({ companyId: company.id, caseId: created.case.id, scope: "current_stage" });
    expect(plan.effectCounts.linkedAutomationIssues).toBe(1);

    const retry = await svc.retryStageAutomation({
      companyId: company.id,
      caseId: created.case.id,
      scope: "current_stage",
      expectedVersion: entered.case.version,
      cleanup: { retireDirectChildren: false, retireDescendants: false, cancelLinkedAutomationIssues: true },
      actor: userActor,
    });

    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runningRunId));
    const [deferredWake] = await db.select().from(agentWakeupRequests)
      .where(sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(retry.retired.issueIds).toEqual([issueId]);
    expect(issue).toMatchObject({ status: "cancelled", executionRunId: null, checkoutRunId: null });
    expect(run).toMatchObject({ status: "cancelled", errorCode: "pipeline_stage_exited" });
    expect(deferredWake).toMatchObject({ status: "cancelled" });
    expect(cancelledRunIds).toContain(runningRunId);
    expect(comments.map((comment) => comment.body)).toEqual([expect.stringContaining("retried stage \"Drafting\"")]);
  });

  // "nested": the last open descendant sits under a child whose own auto-advance completes the retried case.
  // "chained": that child gets there through a second, stage-entry auto-advance.
  it.each([
    { shape: "direct", childGate: undefined },
    { shape: "nested", childGate: "done" },
    { shape: "chained", childGate: "verify" },
    // The retired child keeps an open grandchild, which finishes before the new attempt creates a child.
    { shape: "kept-grandchild", childGate: undefined, keptGrandchild: true },
    // "report": who reports an empty breakdown; only the retried case's own report after the retry releases it.
    { shape: "kept-grandchild-reports-none", childGate: undefined, keptGrandchild: true, report: "grandchild" },
    { shape: "kept-grandchild-old-report", childGate: undefined, keptGrandchild: true, report: "before-retry" },
    { shape: "kept-grandchild-new-report", childGate: undefined, keptGrandchild: true, report: "after-retry", advances: true },
    { shape: "kept-grandchild-late-old-run", childGate: undefined, keptGrandchild: true, report: "old-run" },
    { shape: "kept-grandchild-new-run", childGate: undefined, keptGrandchild: true, report: "new-run", advances: true },
    // "-child": an agent run of that attempt ingests a child after the retry, which then finishes.
    { shape: "kept-grandchild-late-old-child", childGate: undefined, keptGrandchild: true, report: "old-run-child" },
    { shape: "kept-grandchild-new-child", childGate: undefined, keptGrandchild: true, report: "new-run-child", advances: true },
    // The report and the last completion are written together, so neither sees the other uncommitted.
    { shape: "kept-grandchild-report-race", childGate: undefined, keptGrandchild: true, report: "after-retry", together: true, advances: true },
    // The retried stage has no breakdown of its own, so the report replays the earlier stage's one.
    { shape: "replayed-report", childGate: undefined, report: "replay", advances: true },
    { shape: "replayed-report-resent", childGate: undefined, report: "replay", interrupted: true, advances: true },
    // "sibling": a finished child the retry does not own, so it survives the retry.
    { shape: "kept-grandchild-done-sibling", childGate: undefined, keptGrandchild: true, sibling: "done" },
    { shape: "kept-grandchild-reports-sibling", childGate: undefined, keptGrandchild: true, sibling: "done", report: "sibling", advances: true },
    // A current_stage retry first, then a previous_stage one before any new child exists.
    { shape: "kept-grandchild-retried-twice", childGate: undefined, keptGrandchild: true, twice: true },
    { shape: "same-stage-moved", childGate: undefined, report: "same-stage" },
    // "late": the surviving child finishes while the retry holds the item, so only the report can advance it.
    { shape: "late-sibling-report", childGate: undefined, sibling: "late", report: "sibling", advances: true },
    { shape: "late-sibling-report-resent", childGate: undefined, sibling: "late", report: "sibling", interrupted: true, advances: true },
    { shape: "late-sibling-replay", childGate: undefined, sibling: "late", report: "replay", replayKeys: ["sibling"], advances: true },
  ])("after a retry retires $shape descendants, auto-advances only if the new attempt reported", async ({ childGate, keptGrandchild, report, replayKeys = [], interrupted, sibling, twice, together, advances = false }) => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Retry mid advance");
    const pieces = await svc.createPipeline({ companyId: company.id, key: "retry-mid-pieces", name: "Pieces", actor: userActor });
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "retry-mid-advance",
      name: "Retry mid advance",
      actor: userActor,
      stages: [
        { key: "plan", name: "Plan", kind: "working", config: { onEnter: { type: "run_routine", id: "plan", routineId: routine.id } } },
        {
          key: "build",
          name: "Build",
          kind: "working",
          config: { autoAdvanceOnChildrenTerminal: "review", onEnter: { type: "run_routine", id: "build", routineId: routine.id } },
        },
        { key: "review", name: "Review", kind: "working" },
        { key: "waiting", name: "Waiting", kind: "working", config: childGate ? { autoAdvanceOnChildrenTerminal: childGate } : {} },
        { key: "verify", name: "Verify", kind: "working", config: { autoAdvanceOnChildrenTerminal: "done" } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const ingest = (caseKey: string, parentCaseId?: string, requestKey?: string) =>
      svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, parentCaseId, requestKey, actor: userActor });
    const created = await ingest("parent");
    const parent = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "build",
      expectedVersion: created.case.version,
      actor: userActor,
    });
    // A previous_stage retry retires the children made by the target stage's attempt, not the current one.
    const [ownerAttempt] = await db.select().from(pipelineAutomationExecutions).where(and(
      eq(pipelineAutomationExecutions.caseId, created.case.id),
      eq(pipelineAutomationExecutions.stageId, twice ? parent.case.stageId : created.case.stageId),
    ));
    const attemptId = ownerAttempt!.id;
    const child = await ingest("child", created.case.id);
    await db.update(pipelineCases).set({ automationAttemptId: attemptId }).where(eq(pipelineCases.id, child.case.id));
    if (childGate) {
      await svc.transitionCase({
        companyId: company.id,
        caseId: child.case.id,
        toStageKey: "waiting",
        expectedVersion: child.case.version,
        actor: userActor,
      });
      await ingest("grandchild", child.case.id);
    }
    const kept = keptGrandchild ? await ingest("grandchild", child.case.id) : null;
    const added = sibling ? await ingest("sibling", created.case.id, "piece:sibling") : null;
    const finishSibling = () => svc.transitionCase({
      companyId: company.id,
      caseId: added!.case.id,
      toStageKey: "done",
      expectedVersion: added!.case.version,
      actor: userActor,
    });
    if (sibling === "done") await finishSibling();
    const send = async (call: () => Promise<unknown>) => {
      if (interrupted) {
        await db.execute(sql`create function fail_gate() returns trigger language plpgsql as $$ begin raise exception 'interrupted'; end $$`);
        await db.execute(sql`create trigger fail_gate before insert on pipeline_case_events
          for each row when (new.type = 'children_terminal') execute function fail_gate()`);
        const failure = await call().then(() => null, (error) => error);
        await db.execute(sql`drop function fail_gate cascade`);
        expect(failure).toBeInstanceOf(Error);
      }
      await call();
    };
    // Configured just before the report: on a retry's target stage it would also need write access to "pieces".
    const reportNone = async (caseId: string, whenFinishedMoveTo: string, actor: PipelineActor = userActor, keys: string[] = []) => {
      const [row] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, caseId));
      const [stage] = await db.select().from(pipelineStages).where(eq(pipelineStages.id, row!.stageId));
      const breakdown = { targetPipelineId: pieces.id, targetStageKey: "intake", pieceNoun: "piece", waitForPieces: true, whenFinishedMoveTo };
      await db.update(pipelineStages).set({ config: { ...stage!.config, breakdown } }).where(eq(pipelineStages.id, stage!.id));
      await svc.breakdownCase({ companyId: company.id, caseId, items: keys.map((key) => ({ key, title: key })), actor });
    };
    if (report === "before-retry" || report === "replay") await reportNone(created.case.id, "review");

    const retryFrom = (scope: "current_stage" | "previous_stage", expectedVersion: number) => svc.retryStageAutomation({
      companyId: company.id,
      caseId: created.case.id,
      scope,
      targetStageId: scope === "previous_stage" ? created.case.stageId : undefined,
      expectedVersion,
      cleanup: { retireDirectChildren: !childGate, retireDescendants: Boolean(childGate), cancelLinkedAutomationIssues: true },
      actor: userActor,
    });
    const first = await retryFrom(twice ? "current_stage" : "previous_stage", parent.case.version);
    const retry = twice ? await retryFrom("previous_stage", first.case.version) : first;

    if (sibling === "late") await finishSibling();
    if (report === "sibling") await send(() => reportNone(created.case.id, "review", userActor, ["sibling"]));
    const gateOnChildren = async () => {
      const [stage] = await db.select().from(pipelineStages).where(eq(pipelineStages.id, created.case.stageId));
      await db.update(pipelineStages)
        .set({ config: { ...stage!.config, autoAdvanceOnChildrenTerminal: "review" } })
        .where(eq(pipelineStages.id, stage!.id));
    };
    if (report === "same-stage") {
      await gateOnChildren();
      await svc.transitionCase({
        companyId: company.id,
        caseId: created.case.id,
        toStageKey: "plan",
        expectedVersion: retry.case.version,
        actor: userActor,
      });
    }

    const attemptRun = async (id: string): Promise<PipelineActor> => {
      const [attempt] = await db.select().from(pipelineAutomationExecutions).where(eq(pipelineAutomationExecutions.id, id));
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId: company.id,
        agentId: routine.assigneeAgentId!,
        status: "succeeded",
        invocationSource: "assignment",
        contextSnapshot: { issueId: attempt!.executionIssueId! },
      });
      return { type: "agent", agentId: routine.assigneeAgentId!, runId };
    };
    if (report === "after-retry" && !together) await reportNone(created.case.id, "review");
    if (report === "old-run" || report === "new-run") {
      const actor = await attemptRun(report === "old-run" ? attemptId : retry.automationLedger.id);
      await reportNone(created.case.id, "review", actor);
    }
    if (report === "old-run-child" || report === "new-run-child") {
      await gateOnChildren();
      const actor = await attemptRun(report === "old-run-child" ? attemptId : retry.automationLedger.id);
      const made = await svc.ingestCase({
        companyId: company.id,
        pipelineId: pipeline.id,
        caseKey: "made",
        title: "made",
        parentCaseId: created.case.id,
        actor,
      });
      await svc.transitionCase({
        companyId: company.id,
        caseId: made.case.id,
        toStageKey: "done",
        expectedVersion: made.case.version,
        actor: userActor,
      });
    }
    if (report === "replay") {
      await db.update(pipelineStages)
        .set({ config: { autoAdvanceOnChildrenTerminal: "review" } })
        .where(eq(pipelineStages.id, created.case.stageId));
      await send(() => svc.breakdownCase({
        companyId: company.id,
        caseId: created.case.id,
        items: replayKeys.map((key) => ({ key, title: key })),
        actor: userActor,
      }));
    }
    if (kept && report === "grandchild") {
      // The grandchild enters a breakdown stage and finishes by reporting that it has no pieces itself.
      await svc.transitionCase({
        companyId: company.id,
        caseId: kept.case.id,
        toStageKey: "waiting",
        expectedVersion: kept.case.version,
        actor: userActor,
      });
      await reportNone(kept.case.id, "done");
    } else if (kept) {
      const finishKept = () => svc.transitionCase({
        companyId: company.id,
        caseId: kept.case.id,
        toStageKey: "done",
        expectedVersion: kept.case.version,
        actor: userActor,
      });
      if (together) await withSlowCommits(() => Promise.all([reportNone(created.case.id, "review"), finishKept()]));
      else await finishKept();
    }

    const events = await svc.listCaseEvents(company.id, created.case.id);
    expect(first.retired.caseIds).toHaveLength(1);
    expect(retry.case.stageId).toBe(created.case.stageId);
    expect(events.some((event) => event.type === "children_terminal")).toBe(advances);
    expect(events.filter((event) => event.type === "transitioned" &&
      (event.payload as Record<string, unknown>).transitionClass === "auto")).toHaveLength(advances ? 1 : 0);
  });

  it("re-runs the gate when an empty report with advanceTo is sent again after the gate failed", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Resend advance");
    const pieces = await svc.createPipeline({ companyId: company.id, key: "resend-pieces", name: "Pieces", actor: userActor });
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "resend-advance",
      name: "Resend advance",
      actor: userActor,
      stages: [
        {
          key: "plan",
          name: "Plan",
          kind: "working",
          config: {
            breakdown: {
              targetPipelineId: pieces.id,
              targetStageKey: "intake",
              advanceTo: "waiting",
              waitForPieces: true,
              whenFinishedMoveTo: "review",
            },
          },
        },
        {
          key: "waiting",
          name: "Waiting",
          kind: "working",
          config: { autoAdvanceOnChildrenTerminal: "review", onEnter: { type: "run_routine", routineId: routine.id } },
        },
        {
          key: "review",
          name: "Review",
          kind: "working",
          config: { onEnter: { type: "run_routine", routineId: routine.id } },
        },
        { key: "publish", name: "Publish", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "parent",
      title: "Parent",
      actor: userActor,
    });
    const report = () => svc.breakdownCase({ companyId: company.id, caseId: created.case.id, items: [], actor: userActor });
    await db.execute(sql`create function fail_gate() returns trigger language plpgsql as $$ begin raise exception 'interrupted'; end $$`);
    await db.execute(sql`create trigger fail_gate before insert on pipeline_case_events
      for each row when (new.type = 'children_terminal') execute function fail_gate()`);
    const failure = await report().then(() => null, (error) => error);
    await db.execute(sql`drop function fail_gate cascade`);
    expect(failure).toBeInstanceOf(Error);

    const resent = await report();

    const stages = await svc.listStages(company.id, pipeline.id);
    expect(resent.parentCase.stageId).toBe(stages.find((stage) => stage.key === "review")!.id);
    // The gate skips past "waiting" in the same transaction, so only "review" runs and nothing fails.
    const stageId = (key: string) => stages.find((stage) => stage.key === key)!.id;
    const executions = await db.select().from(pipelineAutomationExecutions)
      .where(eq(pipelineAutomationExecutions.caseId, created.case.id));
    expect(executions.map(({ stageId, status }) => ({ stageId, status })))
      .toEqual([{ stageId: stageId("review"), status: "succeeded" }]);
    expect((await svc.listCaseEvents(company.id, created.case.id)).map((event) => event.type))
      .not.toContain("automation_failed");

    // History keeps write order within one transaction, even with the older move on the higher id.
    await db.update(pipelineCaseEvents).set({ id: "ffffffff-ffff-ffff-ffff-ffffffffffff" }).where(and(
      eq(pipelineCaseEvents.caseId, created.case.id),
      eq(pipelineCaseEvents.type, "transitioned"),
      eq(pipelineCaseEvents.toStageId, stageId("waiting")),
    ));
    const moves = (await svc.listCaseEvents(company.id, created.case.id)).filter((event) => event.type === "transitioned");
    expect(moves.map((event) => event.toStageId)).toEqual([stageId("waiting"), stageId("review")]);
    await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "publish",
      expectedVersion: resent.parentCase.version,
      actor: userActor,
    });
    const plan = await svc.getAutomationRetryPlan({ companyId: company.id, caseId: created.case.id, scope: "previous_stage" });
    expect(plan.targetStage?.id).toBe(stageId("review"));

    // With its pieces done, entering "waiting" skips to "review": the response names that run.
    await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "child",
      title: "Child",
      stageKey: "done",
      parentCaseId: created.case.id,
      actor: userActor,
    });
    const [published] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, created.case.id));
    const moved = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "waiting",
      expectedVersion: published!.version,
      actor: userActor,
    });
    const [named] = await db.select().from(pipelineAutomationExecutions)
      .where(eq(pipelineAutomationExecutions.id, moved.automationLedger!.id));
    expect(named?.stageId).toBe(stageId("review"));
  });

  it("a review decision with edits does not wait on a child ingest's foreign-key lock", async () => {
    const company = await seedCompany();
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "review-edits-lock",
      name: "Review edits lock",
      actor: userActor,
      stages: [
        { key: "review", name: "Review", kind: "review", config: { approveToStageKey: "done", rejectToStageKey: "cancelled", requestChangesToStageKey: "cancelled" } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "rev", title: "Rev", actor: userActor });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockedP = new Promise<void>((resolve) => { locked = resolve; });
    // A child insert takes this lock on its parent through the foreign key; "for update" would wait on it.
    const child = db.transaction(async (tx) => {
      await tx.execute(sql`select id from pipeline_cases where id = ${created.case.id} for key share`);
      locked();
      await held;
    });
    await lockedP;
    try {
      const decided = svc.reviewCase({
        companyId: company.id, caseId: created.case.id, decision: "approve", edits: { title: "Rev 2" },
        expectedVersion: created.case.version, actor: userActor,
      });
      const outcome = await Promise.race([decided.then(() => "done"), new Promise((resolve) => setTimeout(() => resolve("blocked"), 3000))]);
      expect(outcome).toBe("done");
    } finally {
      release();
      await child;
    }
  });

  it("a breakdown report with advanceTo does not wait on a child ingest's foreign-key lock", async () => {
    const company = await seedCompany();
    const pieces = await svc.createPipeline({ companyId: company.id, key: "report-lock-pieces", name: "Pieces", actor: userActor });
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "report-lock",
      name: "Report lock",
      actor: userActor,
      stages: [
        { key: "plan", name: "Plan", kind: "working", config: { breakdown: { targetPipelineId: pieces.id, targetStageKey: "intake", advanceTo: "next" } } },
        { key: "next", name: "Next", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "rl", title: "RL", actor: userActor });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockedP = new Promise<void>((resolve) => { locked = resolve; });
    const child = db.transaction(async (tx) => {
      await tx.execute(sql`select id from pipeline_cases where id = ${created.case.id} for key share`);
      locked();
      await held;
    });
    await lockedP;
    try {
      const reported = svc.breakdownCase({ companyId: company.id, caseId: created.case.id, items: [], actor: userActor });
      const outcome = await Promise.race([reported.then(() => "done"), new Promise((resolve) => setTimeout(() => resolve("blocked"), 3000))]);
      expect(outcome).toBe("done");
    } finally {
      release();
      await child;
    }
  });

  it("defaults a previous-stage retry to the last stage of a review's auto-advance chain", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Review chain");
    const onEnter = { type: "run_routine", routineId: routine.id };
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "review-chain",
      name: "Review chain",
      actor: userActor,
      stages: [
        { key: "review", name: "Review", kind: "review", config: { approveToStageKey: "draft", rejectToStageKey: "cancelled", requestChangesToStageKey: "cancelled" } },
        { key: "draft", name: "Draft", kind: "working", config: { onEnter, autoAdvanceOnChildrenTerminal: "check" } },
        { key: "check", name: "Check", kind: "working", config: { onEnter } },
        { key: "publish", name: "Publish", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "chain", title: "Chain", actor: userActor });
    await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "chain-child", title: "Child", stageKey: "done", parentCaseId: created.case.id, actor: userActor });
    const [ready] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, created.case.id));

    await svc.reviewCase({ companyId: company.id, caseId: created.case.id, decision: "approve", expectedVersion: ready!.version, actor: userActor });
    const [checked] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, created.case.id));
    await svc.transitionCase({ companyId: company.id, caseId: created.case.id, toStageKey: "publish", expectedVersion: checked!.version, actor: userActor });

    const stages = await svc.listStages(company.id, pipeline.id);
    const plan = await svc.getAutomationRetryPlan({ companyId: company.id, caseId: created.case.id, scope: "previous_stage" });
    expect(plan.targetStage?.id).toBe(stages.find((stage) => stage.key === "check")!.id);
    // An attempt sorts after the event that queued it, so an earlier report cannot count as its answer.
    const ordered = await db
      .select({ afterTrigger: sql<boolean>`${pipelineAutomationExecutions.createdAt} > ${pipelineCaseEvents.createdAt}` })
      .from(pipelineAutomationExecutions)
      .innerJoin(pipelineCaseEvents, eq(pipelineCaseEvents.id, pipelineAutomationExecutions.triggeringEventId))
      .where(eq(pipelineAutomationExecutions.caseId, created.case.id));
    expect(ordered).toEqual([{ afterTrigger: true }]);
  });

  it("records finished children once and passes a parent's children gate when a stage is deleted", async () => {
    const company = await seedCompany();
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "delete-gate",
      name: "Delete gate",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "gather", name: "Gather", kind: "working", config: { autoAdvanceOnChildrenTerminal: "check" } },
        { key: "check", name: "Check", kind: "working", config: { autoAdvanceOnChildrenTerminal: "publish", requireChildrenTerminal: true } },
        { key: "publish", name: "Publish", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const ingest = (caseKey: string, stageKey: string, parentCaseId?: string) =>
      svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, stageKey, parentCaseId, actor: userActor });
    // Two direct children, and a grandchild that reaches the root through a second parent.
    const root = await ingest("root", "gather");
    await ingest("first", "intake", root.case.id);
    await ingest("second", "intake", root.case.id);
    const middle = await ingest("middle", "done", root.case.id);
    await ingest("nested", "intake", middle.case.id);
    const stages = await svc.listStages(company.id, pipeline.id);
    const stageId = (key: string) => stages.find((stage) => stage.key === key)!.id;

    await svc.deleteStage({ companyId: company.id, pipelineId: pipeline.id, stageId: stageId("intake"), moveCasesToStageId: stageId("done") });

    const [fresh] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, root.case.id));
    expect(fresh!.stageId).toBe(stageId("publish"));
    expect((await svc.listCaseEvents(company.id, root.case.id)).filter((event) => event.type === "children_terminal")).toHaveLength(1);
  });

  it("preselects the stage applied last when its advance started the earlier transaction", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Late commit");
    const onEnter = { type: "run_routine", routineId: routine.id };
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "late-commit",
      name: "Late commit",
      actor: userActor,
      stages: [
        { key: "plan", name: "Plan", kind: "working" },
        { key: "waiting", name: "Waiting", kind: "working", config: { autoAdvanceOnChildrenTerminal: "review", onEnter } },
        { key: "review", name: "Review", kind: "working", config: { onEnter } },
        { key: "publish", name: "Publish", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const ingest = (caseKey: string, parentCaseId?: string) =>
      svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, parentCaseId, actor: userActor });
    const parent = await ingest("parent");
    const child = await ingest("child", parent.case.id);
    const move = async (caseId: string, toStageKey: string) => {
      const [row] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, caseId));
      return svc.transitionCase({ companyId: company.id, caseId, toStageKey, expectedVersion: row!.version, actor: userActor });
    };

    // Holding the child row starts the child's transaction before the parent move but applies its advance after.
    let childMove: ReturnType<typeof move> | undefined;
    await db.transaction(async (tx) => {
      await tx.execute(sql`select id from pipeline_cases where id = ${child.case.id} for update`);
      childMove = move(child.case.id, "done");
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock'`);
        expect(Array.from(waiting)).toHaveLength(1);
      }, { timeout: 10_000 });
      await move(parent.case.id, "waiting");
    });
    await childMove;
    await move(parent.case.id, "publish");

    const stages = await svc.listStages(company.id, pipeline.id);
    const plan = await svc.getAutomationRetryPlan({ companyId: company.id, caseId: parent.case.id, scope: "previous_stage" });
    expect(plan.targetStage?.id).toBe(stages.find((stage) => stage.key === "review")!.id);
  });

  it("reports the exited stage's cancelled issue on a previous-stage retry", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Retry previous stage");
    const onEnter = { type: "run_routine", routineId: routine.id };
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "retry-previous-report",
      name: "Retry previous stage",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter } },
        { key: "review", name: "Review", kind: "working", config: { onEnter } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "retry-previous-report",
      title: "Retry previous stage",
      actor: userActor,
    });
    const drafting = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "drafting",
      expectedVersion: created.case.version,
      actor: userActor,
    });
    const review = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "review",
      expectedVersion: drafting.case.version,
      actor: userActor,
    });
    const reviewIssueId = review.automationExecution.status === "succeeded"
      ? review.automationExecution.execution.executionIssueId!
      : "";

    const plan = await svc.getAutomationRetryPlan({
      companyId: company.id,
      caseId: created.case.id,
      scope: "previous_stage",
      targetStageId: drafting.case.stageId,
    });
    expect(plan.effectCounts).toMatchObject({ linkedAutomationIssues: 0, exitedStageAutomationIssues: 1 });
    const inPlace = await svc.getAutomationRetryPlan({ companyId: company.id, caseId: created.case.id, scope: "current_stage" });
    expect(inPlace.effectCounts.exitedStageAutomationIssues).toBe(0);

    const retry = await svc.retryStageAutomation({
      companyId: company.id,
      caseId: created.case.id,
      scope: "previous_stage",
      targetStageId: drafting.case.stageId,
      expectedVersion: review.case.version,
      cleanup: {
        retireDirectChildren: false,
        retireDescendants: false,
        cancelLinkedAutomationIssues: true,
      },
      actor: userActor,
    });

    // drafting's issue was already cancelled by the earlier stage exit.
    expect(retry.retired.issueIds).toEqual([reviewIssueId]);
  });

  it("retires an exited stage generation, cancels its wakes, and interrupts its running owner", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Exit generation");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "exit-generation",
      name: "Exit generation",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "review", name: "Review", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "exit-generation",
      title: "Exit generation",
      actor: userActor,
    });
    const entered = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "drafting",
      expectedVersion: created.case.version,
      actor: userActor,
    });
    const issueId = entered.automationExecution.status === "succeeded"
      ? entered.automationExecution.execution.executionIssueId!
      : "";
    const runningRunId = randomUUID();
    const queuedRunId = randomUUID();
    const queuedWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: queuedWakeId,
      companyId: company.id,
      agentId: routine.assigneeAgentId!,
      source: "assignment",
      status: "queued",
    });
    await db.insert(heartbeatRuns).values([
      {
        id: runningRunId,
        companyId: company.id,
        agentId: routine.assigneeAgentId!,
        status: "running",
        invocationSource: "assignment",
        contextSnapshot: { issueId },
      },
      {
        id: queuedRunId,
        companyId: company.id,
        agentId: routine.assigneeAgentId!,
        status: "queued",
        invocationSource: "assignment",
        wakeupRequestId: queuedWakeId,
        contextSnapshot: { issueId },
      },
    ]);
    await db.update(issues).set({
      status: "in_progress",
      executionRunId: runningRunId,
      checkoutRunId: runningRunId,
    }).where(eq(issues.id, issueId));
    await db.insert(agentWakeupRequests).values({
      companyId: company.id,
      agentId: routine.assigneeAgentId!,
      source: "comment",
      status: "deferred_issue_execution",
      payload: { issueId },
    });

    await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "review",
      expectedVersion: entered.case.version,
      actor: userActor,
    });

    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const [link] = await db.select().from(pipelineCaseIssueLinks).where(eq(pipelineCaseIssueLinks.issueId, issueId));
    const runs = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, company.id),
      sql`${heartbeatRuns.id} in (${runningRunId}::uuid, ${queuedRunId}::uuid)`,
    ));
    const [queuedWake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, queuedWakeId));
    const [deferredWake] = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.status, "cancelled"),
      sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
    ));

    expect(issue).toMatchObject({ status: "cancelled", executionRunId: null, checkoutRunId: null });
    const [fireRun] = await db.select().from(routineRuns).where(eq(routineRuns.id, issue!.originRunId!));
    expect(fireRun).toMatchObject({ status: "failed", completedAt: expect.any(Date) });
    expect(link).toMatchObject({ retiredReason: "stage_exited" });
    expect(runs.map((run) => ({ id: run.id, status: run.status, errorCode: run.errorCode }))).toEqual(expect.arrayContaining([
      { id: runningRunId, status: "cancelled", errorCode: "pipeline_stage_exited" },
      { id: queuedRunId, status: "cancelled", errorCode: "pipeline_stage_exited" },
    ]));
    expect(queuedWake).toMatchObject({ status: "skipped" });
    expect(deferredWake).toMatchObject({ status: "cancelled" });
    expect(cancelledRunIds).toContain(runningRunId);
  });

  it("keeps a coalesced automation issue alive until its final case owner exits", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Coalesced owner");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "coalesced-owner",
      name: "Coalesced owner",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "review", name: "Review", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const entered = [] as Array<Awaited<ReturnType<typeof svc.transitionCase>>>;
    for (const caseKey of ["first-owner", "second-owner"]) {
      const created = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, actor: userActor });
      entered.push(await svc.transitionCase({
        companyId: company.id,
        caseId: created.case.id,
        toStageKey: "drafting",
        expectedVersion: created.case.version,
        actor: userActor,
      }));
    }
    const sharedIssueId = entered[0]!.automationExecution.status === "succeeded"
      ? entered[0]!.automationExecution.execution.executionIssueId!
      : "";
    const supersededIssueId = entered[1]!.automationExecution.status === "succeeded"
      ? entered[1]!.automationExecution.execution.executionIssueId!
      : "";
    const secondAttemptId = entered[1]!.automationLedger!.id;
    await db.update(pipelineAutomationExecutions)
      .set({ executionIssueId: sharedIssueId })
      .where(eq(pipelineAutomationExecutions.id, secondAttemptId));
    await db.update(pipelineCaseIssueLinks)
      .set({ issueId: sharedIssueId })
      .where(eq(pipelineCaseIssueLinks.automationAttemptId, secondAttemptId));
    await db.delete(issues).where(eq(issues.id, supersededIssueId));

    await svc.transitionCase({
      companyId: company.id,
      caseId: entered[0]!.case.id,
      toStageKey: "review",
      expectedVersion: entered[0]!.case.version,
      actor: userActor,
    });
    let [sharedIssue] = await db.select().from(issues).where(eq(issues.id, sharedIssueId));
    let links = await db.select().from(pipelineCaseIssueLinks).where(eq(pipelineCaseIssueLinks.issueId, sharedIssueId));
    expect(sharedIssue!.status).toBe("todo");
    expect(links.filter((link) => link.retiredAt === null)).toHaveLength(1);

    await svc.transitionCase({
      companyId: company.id,
      caseId: entered[1]!.case.id,
      toStageKey: "review",
      expectedVersion: entered[1]!.case.version,
      actor: userActor,
    });
    [sharedIssue] = await db.select().from(issues).where(eq(issues.id, sharedIssueId));
    links = await db.select().from(pipelineCaseIssueLinks).where(eq(pipelineCaseIssueLinks.issueId, sharedIssueId));
    expect(sharedIssue!.status).toBe("cancelled");
    expect(links.every((link) => link.retiredReason === "stage_exited")).toBe(true);
  });

  it("uses the stage-entry generation instead of ordinary case-version drift", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Delayed generation");
    let releaseWake!: () => void;
    let markWakeStarted!: () => void;
    const wakeStarted = new Promise<void>((resolve) => { markWakeStarted = resolve; });
    const wakeReleased = new Promise<void>((resolve) => { releaseWake = resolve; });
    const delayedSvc = pipelineService(db, {
      heartbeat: {
        wakeup: async () => {
          markWakeStarted();
          await wakeReleased;
          return null;
        },
      },
    });
    const pipeline = await delayedSvc.createPipeline({
      companyId: company.id,
      key: "delayed-generation",
      name: "Delayed generation",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "review", name: "Review", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await delayedSvc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "delayed-generation",
      title: "Delayed generation",
      actor: userActor,
    });
    const entering = delayedSvc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "drafting",
      expectedVersion: created.case.version,
      actor: userActor,
    });
    await wakeStarted;
    const [draftingCase] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, created.case.id));
    await delayedSvc.patchCaseContent({
      companyId: company.id,
      caseId: created.case.id,
      summary: "An edit during routine dispatch is not a stage exit",
      expectedVersion: draftingCase!.version,
      actor: userActor,
    });
    releaseWake();
    const entered = await entering;
    const issueId = entered.automationExecution.status === "succeeded"
      ? entered.automationExecution.execution.executionIssueId!
      : "";
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const [link] = await db.select().from(pipelineCaseIssueLinks).where(eq(pipelineCaseIssueLinks.issueId, issueId));
    expect(issue!.status).toBe("todo");
    expect(link).toMatchObject({ retiredAt: null, retiredReason: null });
  });

  it("keeps a current-stage rerun attached to its attempt-bearing generation", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Rerun generation");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "rerun-generation",
      name: "Rerun generation",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "rerun-generation", title: "Rerun generation", actor: userActor });
    const entered = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "drafting",
      expectedVersion: created.case.version,
      actor: userActor,
    });
    const rerun = await svc.rerunCurrentStageAutomation({ companyId: company.id, caseId: created.case.id, actor: userActor });
    const [link] = await db.select().from(pipelineCaseIssueLinks)
      .where(eq(pipelineCaseIssueLinks.automationAttemptId, rerun.automationLedger.id));
    const [issue] = await db.select().from(issues).where(eq(issues.id, link!.issueId));
    const events = await svc.listCaseEvents(company.id, created.case.id);
    expect(entered.automationExecution.status).toBe("succeeded");
    expect(link).toMatchObject({ retiredAt: null, retiredReason: null });
    expect(["done", "cancelled"]).not.toContain(issue!.status);
    expect(events.some((event) => event.type === "automation_retry_dispatched" &&
      (event.payload as Record<string, unknown>).retryAttemptId === rerun.automationLedger.id)).toBe(true);
  });

  it("retires a delayed attachment when the case leaves its originating stage", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Delayed exit");
    let releaseWake!: () => void;
    let markWakeStarted!: () => void;
    const wakeStarted = new Promise<void>((resolve) => { markWakeStarted = resolve; });
    const wakeReleased = new Promise<void>((resolve) => { releaseWake = resolve; });
    const delayedSvc = pipelineService(db, {
      heartbeat: {
        wakeup: async () => {
          markWakeStarted();
          await wakeReleased;
          return null;
        },
      },
    });
    const pipeline = await delayedSvc.createPipeline({
      companyId: company.id,
      key: "delayed-exit",
      name: "Delayed exit",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "review", name: "Review", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await delayedSvc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "delayed-exit",
      title: "Delayed exit",
      actor: userActor,
    });
    const entering = delayedSvc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "drafting",
      expectedVersion: created.case.version,
      actor: userActor,
    });
    await wakeStarted;
    const [draftingCase] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, created.case.id));
    await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "review",
      expectedVersion: draftingCase!.version,
      actor: userActor,
    });
    releaseWake();
    const entered = await entering;
    const issueId = entered.automationExecution.status === "succeeded"
      ? entered.automationExecution.execution.executionIssueId!
      : "";
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const [link] = await db.select().from(pipelineCaseIssueLinks).where(eq(pipelineCaseIssueLinks.issueId, issueId));
    expect(issue!.status).toBe("cancelled");
    expect(link).toMatchObject({ retiredReason: "stage_exited" });
  });

  it("retires the link but preserves a repurposed automation issue", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Repurposed issue");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "repurposed-issue",
      name: "Repurposed issue",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "review", name: "Review", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "repurposed-issue", title: "Repurposed issue", actor: userActor });
    const entered = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "drafting",
      expectedVersion: created.case.version,
      actor: userActor,
    });
    const issueId = entered.automationExecution.status === "succeeded"
      ? entered.automationExecution.execution.executionIssueId!
      : "";
    await db.update(issues).set({ originKind: "manual", originId: null }).where(eq(issues.id, issueId));
    await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "review",
      expectedVersion: entered.case.version,
      actor: userActor,
    });
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const [link] = await db.select().from(pipelineCaseIssueLinks).where(eq(pipelineCaseIssueLinks.issueId, issueId));
    expect(issue!.status).toBe("todo");
    expect(link).toMatchObject({ retiredReason: "stage_exited" });
  });

  // BLO-19771: the live failure was a `drafting` automation issue that stayed
  // `in_progress` after its case ran on to a terminal stage, waking the assigned
  // agent 91 minutes later. Both stages are asserted: the one the case merely
  // passed through, and the one it was sitting in when it went terminal.
  it("retires stage automation issues from every stage once the case reaches a terminal stage", async () => {
    const company = await seedCompany();
    const draftingRoutine = await seedRoutine(company.id, "Terminal drafting");
    const assetsRoutine = await seedRoutine(company.id, "Terminal assets");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "terminal-retirement",
      name: "Terminal retirement",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: draftingRoutine.id } } },
        { key: "assets", name: "Assets", kind: "working", config: { onEnter: { type: "run_routine", routineId: assetsRoutine.id } } },
        { key: "published", name: "Published", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey: "blog-post", title: "Blog post", actor: userActor });
    const drafting = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "drafting",
      expectedVersion: created.case.version,
      actor: userActor,
    });
    const draftingIssueId = drafting.automationExecution.status === "succeeded"
      ? drafting.automationExecution.execution.executionIssueId!
      : "";
    const assets = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "assets",
      expectedVersion: drafting.case.version,
      actor: userActor,
    });
    const assetsIssueId = assets.automationExecution.status === "succeeded"
      ? assets.automationExecution.execution.executionIssueId!
      : "";
    expect(draftingIssueId).not.toBe("");
    expect(assetsIssueId).not.toBe("");
    expect(assetsIssueId).not.toBe(draftingIssueId);

    const terminal = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "published",
      expectedVersion: assets.case.version,
      actor: userActor,
    });
    expect(terminal.case.terminalKind).toBe("done");

    // The stage the case passed through, and the stage it went terminal from.
    for (const issueId of [draftingIssueId, assetsIssueId]) {
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      const [link] = await db.select().from(pipelineCaseIssueLinks).where(eq(pipelineCaseIssueLinks.issueId, issueId));
      expect(issue!.status).toBe("cancelled");
      expect(link!.retiredAt).not.toBeNull();
      expect(link).toMatchObject({ retiredReason: "stage_exited" });
    }
  });

  it("retires the automation link without cancelling an issue that has live non-automation ownership", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Shared ownership");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "shared-ownership",
      name: "Shared ownership",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "review", name: "Review", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "shared-ownership",
      title: "Shared ownership",
      actor: userActor,
    });
    const entered = await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "drafting",
      expectedVersion: created.case.version,
      actor: userActor,
    });
    const issueId = entered.automationExecution.status === "succeeded"
      ? entered.automationExecution.execution.executionIssueId!
      : "";
    await db.insert(pipelineCaseIssueLinks).values({
      companyId: company.id,
      caseId: created.case.id,
      issueId,
      role: "work",
    });

    await svc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "review",
      expectedVersion: entered.case.version,
      actor: userActor,
    });

    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const links = await db.select().from(pipelineCaseIssueLinks).where(eq(pipelineCaseIssueLinks.issueId, issueId));
    expect(issue).toMatchObject({ status: "todo", cancelledAt: null });
    expect(links.find((link) => link.role === "automation")).toMatchObject({ retiredReason: "stage_exited" });
    expect(links.find((link) => link.role === "work")).toMatchObject({ retiredAt: null, attachmentState: "attached" });
  });

  it("excludes reserved and retired descendant automation links from active-work rollups", async () => {
    const { company, pipeline, byKey } = await seedPipeline();
    const root = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      stageKey: "in_progress",
      caseKey: "active-work-root",
      title: "Active work root",
      actor: userActor,
    });
    const child = await svc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      stageKey: "in_progress",
      caseKey: "active-work-child",
      title: "Active work child",
      parentCaseId: root.case.id,
      actor: userActor,
    });
    expect(byKey.get("in_progress")).toBeDefined();
    const [agent] = await db.insert(agents).values({
      companyId: company.id,
      name: "Active work rollup agent",
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    }).returning();
    const [issue] = await db.insert(issues).values({
      companyId: company.id,
      title: "Reserved automation work",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agent!.id,
    }).returning();
    const [link] = await db.insert(pipelineCaseIssueLinks).values({
      companyId: company.id,
      caseId: child.case.id,
      issueId: issue!.id,
      role: "automation",
      attachmentState: "reserved",
    }).returning();

    const descendantCounts = () => loadDescendantActiveWorkCountsForCases(db, company.id, [root.case.id]);
    const pipelineCounts = () => loadPipelineDescendantActiveWorkCounts(db, company.id, [pipeline.id]);
    expect((await descendantCounts()).get(root.case.id)).toBe(0);
    expect((await pipelineCounts()).get(pipeline.id)).toBe(0);

    await db.update(pipelineCaseIssueLinks)
      .set({ attachmentState: "attached" })
      .where(eq(pipelineCaseIssueLinks.id, link!.id));
    expect((await descendantCounts()).get(root.case.id)).toBe(1);
    expect((await pipelineCounts()).get(pipeline.id)).toBe(1);

    await db.update(pipelineCaseIssueLinks)
      .set({ retiredAt: new Date(), retiredReason: "stage_exited" })
      .where(eq(pipelineCaseIssueLinks.id, link!.id));
    expect((await descendantCounts()).get(root.case.id)).toBe(0);
    expect((await pipelineCounts()).get(pipeline.id)).toBe(0);
  });

  it("uses last-owner retirement during a previous-stage retry", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Previous retry owner");
    const pipeline = await svc.createPipeline({
      companyId: company.id,
      key: "previous-retry-owner",
      name: "Previous retry owner",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "review", name: "Review", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const entered = [] as Array<Awaited<ReturnType<typeof svc.transitionCase>>>;
    for (const caseKey of ["retrying-owner", "remaining-owner"]) {
      const created = await svc.ingestCase({ companyId: company.id, pipelineId: pipeline.id, caseKey, title: caseKey, actor: userActor });
      entered.push(await svc.transitionCase({
        companyId: company.id,
        caseId: created.case.id,
        toStageKey: "drafting",
        expectedVersion: created.case.version,
        actor: userActor,
      }));
    }
    const retryingAttemptId = entered[0]!.automationLedger!.id;
    const remainingAttemptId = entered[1]!.automationLedger!.id;
    const sharedIssueId = entered[0]!.automationExecution.status === "succeeded"
      ? entered[0]!.automationExecution.execution.executionIssueId!
      : "";
    const supersededIssueId = entered[1]!.automationExecution.status === "succeeded"
      ? entered[1]!.automationExecution.execution.executionIssueId!
      : "";
    await db.update(pipelineAutomationExecutions)
      .set({ executionIssueId: sharedIssueId })
      .where(eq(pipelineAutomationExecutions.id, remainingAttemptId));
    await db.update(pipelineCaseIssueLinks)
      .set({ issueId: sharedIssueId })
      .where(eq(pipelineCaseIssueLinks.automationAttemptId, remainingAttemptId));
    await db.delete(issues).where(eq(issues.id, supersededIssueId));

    const reviewed = await svc.transitionCase({
      companyId: company.id,
      caseId: entered[0]!.case.id,
      toStageKey: "review",
      expectedVersion: entered[0]!.case.version,
      actor: userActor,
    });
    // Reconstruct the previous attempt as an active retry-cleanup candidate;
    // the second case remains the shared issue's live owner.
    await db.update(pipelineCaseIssueLinks)
      .set({ retiredAt: null, retiredReason: null })
      .where(eq(pipelineCaseIssueLinks.automationAttemptId, retryingAttemptId));
    await svc.retryStageAutomation({
      companyId: company.id,
      caseId: entered[0]!.case.id,
      scope: "previous_stage",
      targetStageId: entered[0]!.case.stageId,
      expectedVersion: reviewed.case.version,
      cleanup: {
        retireDirectChildren: true,
        retireDescendants: true,
        cancelLinkedAutomationIssues: true,
      },
      actor: userActor,
    });
    const [sharedIssue] = await db.select().from(issues).where(eq(issues.id, sharedIssueId));
    const links = await db.select().from(pipelineCaseIssueLinks).where(eq(pipelineCaseIssueLinks.issueId, sharedIssueId));
    expect(["done", "cancelled"]).not.toContain(sharedIssue!.status);
    expect(links.find((link) => link.automationAttemptId === retryingAttemptId)).toMatchObject({ retiredReason: "stage_exited" });
    expect(links.find((link) => link.automationAttemptId === remainingAttemptId)).toMatchObject({ retiredAt: null, retiredReason: null });
  });

  it("uses the persisted generation when an old A dispatch returns after A-to-B-to-A re-entry", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "A re-entry generation");
    let releaseFirstDispatch!: () => void;
    let markFirstDispatchStarted!: () => void;
    const firstDispatchStarted = new Promise<void>((resolve) => { markFirstDispatchStarted = resolve; });
    const releaseFirstDispatchPromise = new Promise<void>((resolve) => { releaseFirstDispatch = resolve; });
    const reentrySvc = pipelineService(db, {
      heartbeat: { wakeup: async () => null },
      testHooks: {
        afterStageAutomationRoutine: async (dispatch) => {
          if (dispatch.stageGeneration === 2) {
            markFirstDispatchStarted();
            await releaseFirstDispatchPromise;
          }
        },
      },
    });
    const pipeline = await reentrySvc.createPipeline({
      companyId: company.id,
      key: "a-b-a-generation",
      name: "A B A generation",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "a", name: "A", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "b", name: "B", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const created = await reentrySvc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "a-b-a-generation",
      title: "A B A generation",
      actor: userActor,
    });

    const firstEntry = reentrySvc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "a",
      expectedVersion: created.case.version,
      actor: userActor,
    });
    await firstDispatchStarted;

    const [atFirstA] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, created.case.id));
    const enteredB = await reentrySvc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "b",
      expectedVersion: atFirstA!.version,
      actor: userActor,
    });
    const reenteredA = await reentrySvc.transitionCase({
      companyId: company.id,
      caseId: created.case.id,
      toStageKey: "a",
      expectedVersion: enteredB.case.version,
      actor: userActor,
    });
    expect(reenteredA.case.stageGeneration).toBe(4);

    const attempts = await db
      .select()
      .from(pipelineAutomationExecutions)
      .where(eq(pipelineAutomationExecutions.caseId, created.case.id));
    const oldAttempt = attempts.find((attempt) => attempt.stageGeneration === 2);
    const currentAttempt = attempts.find((attempt) => attempt.stageGeneration === 4);
    if (!oldAttempt || !currentAttempt) throw new Error("Expected both A-stage generations to be recorded");

    // Deliberately make the stale attempt look newer than the current one.
    // A timestamp or random-event-id heuristic would select the wrong A entry;
    // the attachment check must use the persisted stage id + generation.
    await db
      .update(pipelineAutomationExecutions)
      .set({ createdAt: new Date("2030-01-01T00:00:00.000Z") })
      .where(eq(pipelineAutomationExecutions.id, oldAttempt.id));
    await db
      .update(pipelineAutomationExecutions)
      .set({ createdAt: new Date("2000-01-01T00:00:00.000Z") })
      .where(eq(pipelineAutomationExecutions.id, currentAttempt.id));

    releaseFirstDispatch();
    await firstEntry;

    const [currentCase] = await db.select().from(pipelineCases).where(eq(pipelineCases.id, created.case.id));
    const [oldLink] = await db
      .select()
      .from(pipelineCaseIssueLinks)
      .where(eq(pipelineCaseIssueLinks.automationAttemptId, oldAttempt.id));
    const [currentLink] = await db
      .select()
      .from(pipelineCaseIssueLinks)
      .where(eq(pipelineCaseIssueLinks.automationAttemptId, currentAttempt.id));
    const [oldIssue] = await db.select().from(issues).where(eq(issues.id, oldLink!.issueId));
    const [currentIssue] = await db.select().from(issues).where(eq(issues.id, currentLink!.issueId));

    expect(currentCase?.stageGeneration).toBe(4);
    expect(oldLink).toMatchObject({ retiredReason: "stage_exited" });
    expect(oldIssue?.status).toBe("cancelled");
    expect(currentLink).toMatchObject({ attachmentState: "attached", retiredAt: null, retiredReason: null });
    expect(["done", "cancelled"]).not.toContain(currentIssue?.status);

    const retried = await reentrySvc.retryAutomation({
      companyId: company.id,
      caseId: created.case.id,
      automationId: currentAttempt.automationId,
      actor: userActor,
    });
    expect(retried).toMatchObject({ status: "succeeded", execution: { id: currentAttempt.id } });
  });

  it("keeps a reserved coalesced owner visible while another owner exits", async () => {
    const company = await seedCompany();
    const routine = await seedRoutine(company.id, "Reserved coalesced owner");
    let firstCaseId = "";
    let sharedIssueId = "";
    let markSecondReserved!: () => void;
    let releaseSecondReservation!: () => void;
    const secondReserved = new Promise<void>((resolve) => { markSecondReserved = resolve; });
    const releaseSecondReservationPromise = new Promise<void>((resolve) => { releaseSecondReservation = resolve; });
    const raceSvc = pipelineService(db, {
      heartbeat: { wakeup: async () => null },
      testHooks: {
        afterStageAutomationReservation: async (reservation) => {
          if (reservation.caseId === firstCaseId) return;
          if (!sharedIssueId) throw new Error("First coalesced owner was not attached before the second reservation");
          // Model a routine runner that coalesces the second execution onto the
          // first issue immediately after its reservation commits. Hold before
          // attachment so the first case can perform a last-owner retirement.
          await db
            .update(pipelineAutomationExecutions)
            .set({ executionIssueId: sharedIssueId })
            .where(eq(pipelineAutomationExecutions.id, reservation.executionId));
          await db
            .update(pipelineCaseIssueLinks)
            .set({ issueId: sharedIssueId })
            .where(eq(pipelineCaseIssueLinks.automationAttemptId, reservation.executionId));
          markSecondReserved();
          await releaseSecondReservationPromise;
        },
      },
    });
    const pipeline = await raceSvc.createPipeline({
      companyId: company.id,
      key: "reserved-coalesced-owner",
      name: "Reserved coalesced owner",
      actor: userActor,
      stages: [
        { key: "intake", name: "Intake", kind: "open" },
        { key: "drafting", name: "Drafting", kind: "working", config: { onEnter: { type: "run_routine", routineId: routine.id } } },
        { key: "review", name: "Review", kind: "working" },
        { key: "done", name: "Done", kind: "done" },
        { key: "cancelled", name: "Cancelled", kind: "cancelled" },
      ],
    });
    const firstCreated = await raceSvc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "reserved-first-owner",
      title: "Reserved first owner",
      actor: userActor,
    });
    firstCaseId = firstCreated.case.id;
    const firstEntered = await raceSvc.transitionCase({
      companyId: company.id,
      caseId: firstCreated.case.id,
      toStageKey: "drafting",
      expectedVersion: firstCreated.case.version,
      actor: userActor,
    });
    if (firstEntered.automationExecution.status !== "succeeded") {
      throw new Error("Expected first automation owner to attach");
    }
    sharedIssueId = firstEntered.automationExecution.execution.executionIssueId!;

    const secondCreated = await raceSvc.ingestCase({
      companyId: company.id,
      pipelineId: pipeline.id,
      caseKey: "reserved-second-owner",
      title: "Reserved second owner",
      actor: userActor,
    });
    const secondEntry = raceSvc.transitionCase({
      companyId: company.id,
      caseId: secondCreated.case.id,
      toStageKey: "drafting",
      expectedVersion: secondCreated.case.version,
      actor: userActor,
    });
    await secondReserved;

    const [reservedLink] = await db
      .select()
      .from(pipelineCaseIssueLinks)
      .where(and(
        eq(pipelineCaseIssueLinks.caseId, secondCreated.case.id),
        eq(pipelineCaseIssueLinks.issueId, sharedIssueId),
      ));
    expect(reservedLink).toMatchObject({ attachmentState: "reserved", retiredAt: null });

    await raceSvc.transitionCase({
      companyId: company.id,
      caseId: firstCreated.case.id,
      toStageKey: "review",
      expectedVersion: firstEntered.case.version,
      actor: userActor,
    });
    const [sharedAfterFirstExit] = await db.select().from(issues).where(eq(issues.id, sharedIssueId));
    const [firstLinkAfterExit] = await db
      .select()
      .from(pipelineCaseIssueLinks)
      .where(eq(pipelineCaseIssueLinks.automationAttemptId, firstEntered.automationLedger!.id));
    expect(sharedAfterFirstExit?.status).toBe("todo");
    expect(firstLinkAfterExit).toMatchObject({ retiredReason: "stage_exited" });

    releaseSecondReservation();
    await secondEntry;

    const [secondLink] = await db
      .select()
      .from(pipelineCaseIssueLinks)
      .where(eq(pipelineCaseIssueLinks.id, reservedLink!.id));
    const [sharedAfterAttachment] = await db.select().from(issues).where(eq(issues.id, sharedIssueId));
    expect(secondLink).toMatchObject({ attachmentState: "attached", retiredAt: null, retiredReason: null });
    expect(sharedAfterAttachment?.status).toBe("todo");
  });

  // BLO-21605: `updateStageAutomationEnv` used to fire `logActivity` from
  // inside its `db.transaction` callback, so a consumer could receive
  // `activity.logged` before the routine-revision bump committed, and a
  // rolled-back transaction still emitted an event for a revision that never
  // existed.
  describe("updateStageAutomationEnv activity publication", () => {
    async function routineRevisionNumber(routineId: string) {
      return db
        .select({ latestRevisionNumber: routines.latestRevisionNumber })
        .from(routines)
        .where(eq(routines.id, routineId))
        .then((rows) => rows[0]?.latestRevisionNumber ?? null);
    }

    // Subscribes to `activity.logged` for the given action and, at the moment
    // each event fires, kicks off a `snapshot()` read on a connection outside
    // the transaction that logged it. Whether that read observes the
    // committed effect is what distinguishes "published after commit" from
    // "published from inside the transaction".
    function captureActivityEvents<T>(companyId: string, action: string, snapshot: () => Promise<T>) {
      const seen: { valueAtPublish: Promise<T> }[] = [];
      const unsubscribe = subscribeCompanyLiveEvents(companyId, (event) => {
        if (event.type !== "activity.logged") return;
        const payload = event.payload as Record<string, unknown>;
        if (payload.action !== action) return;
        seen.push({ valueAtPublish: snapshot() });
      });
      return { seen, stop: unsubscribe };
    }

    async function seedAutomatedStage() {
      const { company, pipeline, byKey } = await seedPipeline();
      const routineSeed = await seedRoutine(company.id, "Env publish seed");
      const stageId = byKey.get("in_progress")!.id;
      const savedStage = await svc.updateStage({
        companyId: company.id,
        pipelineId: pipeline.id,
        stageId,
        patch: {
          config: {
            automation: {
              assigneeAgentId: routineSeed.assigneeAgentId,
              instructionsBody: "Env publication probe.",
            },
          },
        },
        actor: userActor,
      });
      const routineId = (savedStage.config as { onEnter?: { routineId?: string } }).onEnter!.routineId!;
      return { company, pipeline, stageId, routineId };
    }

    it("emits no activity.logged event when the env update transaction fails to commit", async () => {
      const { company, pipeline, stageId, routineId } = await seedAutomatedStage();
      const revisionBefore = await routineRevisionNumber(routineId);

      // Runs the real transaction — routine revision bump, pipeline_stages
      // update, and the activity_log insert all succeed — then aborts it,
      // standing in for a commit-time failure.
      const rollbackDb = new Proxy(db, {
        get(target, property, receiver) {
          if (property === "transaction") {
            return (callback: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) =>
              (target.transaction as unknown as (
                cb: (tx: unknown) => Promise<unknown>,
                ...args: unknown[]
              ) => Promise<unknown>)(async (tx) => {
                await callback(tx);
                throw new Error("simulated commit failure after insert");
              }, ...rest);
          }
          return Reflect.get(target, property, receiver);
        },
      }) as typeof db;
      const rollbackSvc = pipelineService(rollbackDb, { heartbeat: noopHeartbeat });

      const events = captureActivityEvents(
        company.id,
        "pipeline.stage_automation_env_updated",
        () => routineRevisionNumber(routineId),
      );
      try {
        await expect(rollbackSvc.updateStageAutomationEnv({
          companyId: company.id,
          pipelineId: pipeline.id,
          stageId,
          env: null,
          actor: userActor,
        })).rejects.toBeDefined();
      } finally {
        events.stop();
      }

      expect(
        events.seen,
        "a rolled-back env update must not publish a phantom activity event",
      ).toHaveLength(0);
      await expect(routineRevisionNumber(routineId)).resolves.toBe(revisionBefore);
    });

    it("publishes pipeline.stage_automation_env_updated only once the revision bump is visible", async () => {
      const { company, pipeline, stageId, routineId } = await seedAutomatedStage();

      const events = captureActivityEvents(
        company.id,
        "pipeline.stage_automation_env_updated",
        () => routineRevisionNumber(routineId),
      );
      let result: Awaited<ReturnType<typeof svc.updateStageAutomationEnv>>;
      try {
        result = await svc.updateStageAutomationEnv({
          companyId: company.id,
          pipelineId: pipeline.id,
          stageId,
          env: null,
          actor: userActor,
        });
      } finally {
        events.stop();
      }

      expect(events.seen).toHaveLength(1);
      const revisionAfter = await routineRevisionNumber(routineId);
      expect(result).toBeDefined();
      // Read taken from inside the event listener, on a connection outside
      // the updating transaction: the bumped revision is only visible there
      // after commit, so a pre-commit publication would observe the stale
      // (pre-update) revision number instead.
      await expect(
        events.seen[0]!.valueAtPublish,
        "the bumped revision must already be visible to other connections when the event fires",
      ).resolves.toBe(revisionAfter);
    });

    it("observes and logs a throwing live-event subscriber after the env update commits", async () => {
      const { company, pipeline, stageId } = await seedAutomatedStage();
      const warning = "failed to publish pipeline.stage_automation_env_updated activity event";
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => logger);
      const unsubscribe = subscribeCompanyLiveEvents(company.id, (event) => {
        if (
          event.type === "activity.logged" &&
          (event.payload as Record<string, unknown>).action === "pipeline.stage_automation_env_updated"
        ) {
          throw new Error("pipeline live subscriber exploded");
        }
      });
      let warningCalls: unknown[][] = [];

      try {
        await svc.updateStageAutomationEnv({
          companyId: company.id,
          pipelineId: pipeline.id,
          stageId,
          env: null,
          actor: userActor,
        });
        warningCalls = warnSpy.mock.calls.map((call) => [...call]);
      } finally {
        unsubscribe();
        warnSpy.mockRestore();
      }

      expect(
        warningCalls,
        "the post-commit publisher must be awaited so subscriber failures reach the existing logger",
      ).toEqual(expect.arrayContaining([
        [
          expect.objectContaining({
            err: expect.objectContaining({ message: "pipeline live subscriber exploded" }),
            companyId: company.id,
            stageId,
          }),
          warning,
        ],
      ]));
    });

    it("masks stage env on the way out and restores a masked binding on the way back in (PEN-3707)", async () => {
      // The pipeline stage secrets panel is the second round-tripping editor over the SAME
      // `routines.env` column, and it reaches it through a different write path than
      // `routineService.update` — so it needs its own merge and its own proof. `StageSecretsPanel`
      // re-emits the whole map on save, exactly as the project and routine editors do.
      const { company, pipeline, stageId, routineId } = await seedAutomatedStage();
      const storedPlain = "stored-stage-env-value-that-must-survive-the-round-trip";

      const first = await svc.updateStageAutomationEnv({
        companyId: company.id,
        pipelineId: pipeline.id,
        stageId,
        env: {
          UNTOUCHED: { type: "plain", value: storedPlain },
          EDITED: { type: "plain", value: "original-value" },
        },
        actor: userActor,
      });

      // Read side: the payload this route answers with carries the placeholder, not the value.
      expect(first.env?.UNTOUCHED).toEqual({ type: "plain", value: REDACTED_SENTINEL });
      expect(JSON.stringify(first)).not.toContain(storedPlain);

      // ...while storage holds the real value. Masking a response must not reach the column.
      const [stored] = await db.select().from(routines).where(eq(routines.id, routineId));
      expect((stored?.env as Record<string, unknown>).UNTOUCHED).toEqual({
        type: "plain",
        value: storedPlain,
      });

      // Write side: the panel hands back exactly what it was rendered with.
      await svc.updateStageAutomationEnv({
        companyId: company.id,
        pipelineId: pipeline.id,
        stageId,
        env: {
          UNTOUCHED: { type: "plain", value: REDACTED_SENTINEL },
          EDITED: { type: "plain", value: "edited-value" },
        },
        actor: userActor,
      });

      const [after] = await db.select().from(routines).where(eq(routines.id, routineId));
      const afterEnv = after?.env as Record<string, unknown>;
      expect(afterEnv.UNTOUCHED).toEqual({ type: "plain", value: storedPlain });
      expect(afterEnv.EDITED).toEqual({ type: "plain", value: "edited-value" });
    });
  });
});
