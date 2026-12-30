import { createHmac, randomUUID } from "node:crypto";
import { and, eq, getTableColumns, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companySecretBindings,
  companySecrets,
  companySecretVersions,
  createDb,
  documentRevisions,
  documents,
  executionWorkspaces,
  folders,
  heartbeatRuns,
  instanceSettings,
  issueComments,
  issueInboxArchives,
  issueReadStates,
  issueRecoveryActions,
  issueRelations,
  issues,
  projectWorkspaces,
  projects,
  routineDocuments,
  routineRevisions,
  routineRuns,
  routines,
  routineTriggers,
  secretAccessEvents,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import * as activityLogModule from "../services/activity-log.js";
import { logger } from "../middleware/logger.js";
import { issueService } from "../services/issues.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import * as providerRegistry from "../secrets/provider-registry.js";
import type { SecretProviderModule } from "../secrets/types.js";
import { routineService } from "../services/routines.js";
import { postRoutineDispatchFailureHeartbeat } from "../services/recovery/routine-scheduler-heartbeat.js";
import {
  getRoutineDispatchMetric,
  resetRoutineDispatchMetrics,
} from "../services/routine-dispatch-metrics.js";
import { secretService } from "../services/secrets.js";
import { REDACTED_SENTINEL } from "../services/secret-sentinel.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const originalSecretsProviderEnv = process.env.PAPERCLIP_SECRETS_PROVIDER;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres routines service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("routine service live-execution coalescing", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-routines-service-");
    db = createDb(tempDb.connectionString);
  });

  afterEach(async () => {
    if (originalSecretsProviderEnv === undefined) {
      delete process.env.PAPERCLIP_SECRETS_PROVIDER;
    } else {
      process.env.PAPERCLIP_SECRETS_PROVIDER = originalSecretsProviderEnv;
    }
    await db.delete(activityLog);
    // Before `issues`: `issue_comments.issue_id` has no ON DELETE CASCADE, so
    // once the supersede path writes its explanatory comment the `issues`
    // delete below raises an FK violation, this hook aborts partway, and every
    // later table -- including `instance_settings` -- is left populated. That
    // surfaces as ~30 unrelated tests failing on a duplicate singleton key,
    // which points nowhere near the actual cause.
    await db.delete(issueComments);
    await db.delete(issueInboxArchives);
    await db.delete(issueReadStates);
    await db.delete(secretAccessEvents);
    await db.delete(companySecretBindings);
    await db.delete(routineRuns);
    await db.delete(routineTriggers);
    await db.delete(routines);
    await db.delete(folders);
    await db.delete(routineDocuments);
    await db.delete(documents);
    await db.delete(documentRevisions);
    await db.delete(companySecretVersions);
    await db.delete(companySecrets);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(instanceSettings);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedFixture(opts?: {
    runtimeEnv?: Record<string, string | undefined>;
    wakeup?: (
      agentId: string,
      wakeupOpts: {
        source?: string;
        triggerDetail?: string;
        reason?: string | null;
        payload?: Record<string, unknown> | null;
        requestedByActorType?: "user" | "agent" | "system";
        requestedByActorId?: string | null;
        contextSnapshot?: Record<string, unknown>;
      },
    ) => Promise<unknown>;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const defaultResponsibleUserId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const wakeups: Array<{
      agentId: string;
      opts: {
        source?: string;
        triggerDetail?: string;
        reason?: string | null;
        payload?: Record<string, unknown> | null;
        requestedByActorType?: "user" | "agent" | "system";
        requestedByActorId?: string | null;
        contextSnapshot?: Record<string, unknown>;
      };
    }> = [];

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      defaultResponsibleUserId,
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

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Routines",
      status: "in_progress",
    });

    const svc = routineService(db, {
      runtimeEnv: opts?.runtimeEnv,
      heartbeat: {
        wakeup: async (wakeupAgentId, wakeupOpts) => {
          wakeups.push({ agentId: wakeupAgentId, opts: wakeupOpts });
          if (opts?.wakeup) return opts.wakeup(wakeupAgentId, wakeupOpts);
          const issueId =
            (typeof wakeupOpts.payload?.issueId === "string" && wakeupOpts.payload.issueId) ||
            (typeof wakeupOpts.contextSnapshot?.issueId === "string" && wakeupOpts.contextSnapshot.issueId) ||
            null;
          if (!issueId) return null;
          const issue = await db
            .select({ responsibleUserId: issues.responsibleUserId })
            .from(issues)
            .where(eq(issues.id, issueId))
            .then((rows) => rows[0] ?? null);
          const queuedRunId = randomUUID();
          await db.insert(heartbeatRuns).values({
            id: queuedRunId,
            companyId,
            agentId: wakeupAgentId,
            invocationSource: wakeupOpts.source ?? "assignment",
            triggerDetail: wakeupOpts.triggerDetail ?? null,
            status: "queued",
            responsibleUserId: issue?.responsibleUserId ?? defaultResponsibleUserId,
            contextSnapshot: { ...(wakeupOpts.contextSnapshot ?? {}), issueId },
          });
          await db
            .update(issues)
            .set({
              executionRunId: queuedRunId,
              executionLockedAt: new Date(),
            })
            .where(eq(issues.id, issueId));
          return { id: queuedRunId };
        },
      },
    });
    const issueSvc = issueService(db);
    const routine = await svc.create(
      companyId,
      {
        projectId,
        goalId: null,
        parentIssueId: null,
        title: "ascii frog",
        description: "Run the frog routine",
        assigneeAgentId: agentId,
        priority: "medium",
        status: "active",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        variables: [],
      },
      {},
    );

    return { companyId, agentId, issueSvc, projectId, routine, svc, wakeups };
  }

  async function armWorktreeExecution(cutoff: Date, instanceId = "worktree-routines-test") {
    await db.insert(instanceSettings).values({
      singletonKey: "default",
      general: {},
      experimental: {
        enableWorktreeRunExecution: true,
        worktreeRunExecutionActivatedAt: cutoff.toISOString(),
        worktreeRunExecutionActivationInstanceId: instanceId,
      },
    });
  }

  async function insertDispatchedRun(input: {
    companyId: string;
    routineId: string;
    triggeredAt: Date;
    source?: "schedule" | "manual" | "api" | "webhook";
  }) {
    return db
      .insert(routineRuns)
      .values({
        companyId: input.companyId,
        routineId: input.routineId,
        source: input.source ?? "schedule",
        status: "completed",
        triggeredAt: input.triggeredAt,
        createdAt: input.triggeredAt,
        completedAt: input.triggeredAt,
      })
      .returning()
      .then((rows) => rows[0]!);
  }

  it("filters listed routines by project", async () => {
    const { companyId, agentId, projectId, routine, svc } = await seedFixture();
    const otherProjectId = randomUUID();
    await db.insert(projects).values({
      id: otherProjectId,
      companyId,
      name: "Other routines",
      status: "in_progress",
    });
    const otherRoutine = await svc.create(
      companyId,
      {
        projectId: otherProjectId,
        goalId: null,
        parentIssueId: null,
        title: "other project routine",
        description: null,
        assigneeAgentId: agentId,
        priority: "medium",
        status: "active",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        variables: [],
      },
      {},
    );

    const projectRoutines = await svc.list(companyId, { projectId });
    const allRoutines = await svc.list(companyId);

    expect(projectRoutines.map((entry) => entry.id)).toEqual([routine.id]);
    expect(allRoutines.map((entry) => entry.id)).toEqual(expect.arrayContaining([routine.id, otherRoutine.id]));
  });

  it("does not reveal folders owned by another company", async () => {
    const { companyId, agentId, projectId, svc } = await seedFixture();
    const otherCompanyId = randomUUID();
    await db.insert(companies).values({
      id: otherCompanyId,
      name: "Other company",
      issuePrefix: `T${otherCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: randomUUID(),
      requireBoardApprovalForNewAgents: false,
    });
    const [otherFolder] = await db.insert(folders).values({
      companyId: otherCompanyId,
      kind: "routine",
      name: "Private folder",
      slug: "private-folder",
      position: 0,
    }).returning();

    await expect(svc.create(companyId, {
      projectId,
      folderId: otherFolder!.id,
      goalId: null,
      parentIssueId: null,
      title: "cross-company folder probe",
      description: null,
      assigneeAgentId: agentId,
      priority: "medium",
      status: "active",
      concurrencyPolicy: "coalesce_if_active",
      catchUpPolicy: "skip_missed",
    }, {})).rejects.toMatchObject({ status: 404, message: "Folder not found" });
  });

  it("defaults activity gates to always at company scope", async () => {
    const { routine } = await seedFixture();

    expect(routine.activityGatePolicy).toBe("always");
    expect(routine.activityGateScope).toBe("company");
  });

  it("fires an activity gate for a routine that has never dispatched", async () => {
    const { routine, svc } = await seedFixture();

    await expect(svc.evaluateActivityGate(routine, new Date())).resolves.toEqual({
      fire: true,
      windowStart: null,
      matchedActivity: null,
      evaluation: { at: expect.any(String), settling: [] },
    });
  });

  it("excludes activity from heartbeat runs executing the routine's own issue", async () => {
    const { agentId, companyId, projectId, routine, svc } = await seedFixture();
    const windowStart = new Date(Date.now() - 60_000);
    const now = new Date();
    await insertDispatchedRun({ companyId, routineId: routine.id, triggeredAt: windowStart });
    const issueId = randomUUID();
    const runId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Routine execution",
      originKind: "routine_execution",
      originId: routine.id,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "completed",
      contextSnapshot: { issueId },
    });
    await db.insert(activityLog).values({
      companyId,
      actorType: "agent",
      actorId: agentId,
      agentId,
      runId,
      action: "issue.comment_added",
      entityType: "issue",
      entityId: issueId,
      createdAt: new Date(windowStart.getTime() + 1_000),
    });

    await expect(svc.evaluateActivityGate(routine, now)).resolves.toMatchObject({
      fire: false,
      windowStart,
      matchedActivity: null,
    });
  });

  it.each([
    ["always", "routine_execution", true],
    ["require_external_activity", "routine_execution", false],
    ["require_external_activity", "plugin:test:operation", false],
  ])("counts another routine's execution work only when it is not gated: %s %s (BLO-66246)", async (policy, originKind, fire) => {
    const { agentId, companyId, projectId, routine, svc } = await seedFixture();
    const other = await svc.create(
      companyId,
      { projectId, title: "other routine", assigneeAgentId: agentId },
      {},
    );
    await db.update(routines).set({ activityGatePolicy: policy }).where(eq(routines.id, other.id));
    const windowStart = new Date(Date.now() - 60_000);
    await insertDispatchedRun({ companyId, routineId: routine.id, triggeredAt: windowStart });
    const issueId = randomUUID();
    const runId = randomUUID();
    // Plugin-operation issues do not carry the routine id; only the fire links them.
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Other routine execution",
      originKind,
      originId: originKind === "routine_execution" ? other.id : "template",
    });
    const fired = await insertDispatchedRun({ companyId, routineId: other.id, triggeredAt: windowStart });
    await db.update(routineRuns).set({ linkedIssueId: issueId }).where(eq(routineRuns.id, fired.id));
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "completed",
      contextSnapshot: { issueId },
    });
    await db.insert(activityLog).values({
      companyId,
      actorType: "agent",
      actorId: agentId,
      agentId,
      runId,
      action: "issue.comment_added",
      entityType: "issue",
      entityId: issueId,
      createdAt: new Date(windowStart.getTime() + 1_000),
    });

    await expect(
      svc.evaluateActivityGate({ ...routine, activityGatePolicy: "require_external_activity" }, new Date()),
    ).resolves.toMatchObject({ fire });
  });

  it("counts activity of a run whose context issue is an identifier, not a uuid (BLO-66246)", async () => {
    const { agentId, companyId, routine, svc } = await seedFixture();
    const windowStart = new Date(Date.now() - 60_000);
    await insertDispatchedRun({ companyId, routineId: routine.id, triggeredAt: windowStart });
    // An empty issues table would never evaluate the cast.
    await db.insert(issues).values({ id: randomUUID(), companyId, title: "unrelated" });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "completed",
      contextSnapshot: { issueId: "BLO-123" },
    });
    await db.insert(activityLog).values({
      companyId,
      actorType: "agent",
      actorId: agentId,
      agentId,
      runId,
      action: "issue.comment_added",
      entityType: "issue",
      entityId: randomUUID(),
      createdAt: new Date(windowStart.getTime() + 1_000),
    });

    await expect(
      svc.evaluateActivityGate({ ...routine, activityGatePolicy: "require_external_activity" }, new Date()),
    ).resolves.toMatchObject({ fire: true });
  });

  it("fires for another agent running a child of the routine issue", async () => {
    const { agentId, companyId, projectId, routine, svc } = await seedFixture();
    const windowStart = new Date(Date.now() - 60_000);
    const now = new Date();
    await insertDispatchedRun({ companyId, routineId: routine.id, triggeredAt: windowStart });
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId,
      name: "Worker",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const routineIssueId = randomUUID();
    const childIssueId = randomUUID();
    await db.insert(issues).values([
      {
        id: routineIssueId,
        companyId,
        projectId,
        title: "Routine execution",
        originKind: "routine_execution",
        originId: routine.id,
      },
      {
        id: childIssueId,
        companyId,
        projectId,
        parentId: routineIssueId,
        title: "Delegated child",
      },
    ]);
    const childRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: childRunId,
      companyId,
      agentId: otherAgentId,
      status: "running",
      contextSnapshot: { issueId: childIssueId },
    });
    const [activity] = await db.insert(activityLog).values({
      companyId,
      actorType: "agent",
      actorId: otherAgentId,
      agentId: otherAgentId,
      runId: childRunId,
      action: "issue.checkout",
      entityType: "issue",
      entityId: childIssueId,
      createdAt: new Date(windowStart.getTime() + 1_000),
    }).returning();

    await expect(svc.evaluateActivityGate(routine, now)).resolves.toMatchObject({
      fire: true,
      windowStart,
      matchedActivity: { id: activity!.id },
    });
    expect(agentId).not.toBe(otherAgentId);
  });

  it("fires for a human comment and ignores pure-read activity", async () => {
    const { companyId, projectId, routine, svc } = await seedFixture();
    const windowStart = new Date(Date.now() - 60_000);
    const now = new Date();
    await insertDispatchedRun({ companyId, routineId: routine.id, triggeredAt: windowStart });
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, projectId, title: "Board task" });
    await db.insert(activityLog).values([
      {
        companyId,
        actorType: "user",
        actorId: "user-1",
        action: "issue.read_marked",
        entityType: "issue",
        entityId: issueId,
        createdAt: new Date(windowStart.getTime() + 1_000),
      },
      {
        companyId,
        actorType: "user",
        actorId: "user-1",
        action: "issue.comment_added",
        entityType: "issue",
        entityId: issueId,
        createdAt: new Date(windowStart.getTime() + 2_000),
      },
    ]);

    await expect(svc.evaluateActivityGate(routine, now)).resolves.toMatchObject({
      fire: true,
      matchedActivity: { action: "issue.comment_added" },
    });

    await db.delete(activityLog);
    await db.insert(activityLog).values([
      {
        companyId,
        actorType: "user",
        actorId: "user-1",
        action: "issue.read_marked",
        entityType: "issue",
        entityId: issueId,
        createdAt: new Date(windowStart.getTime() + 1_000),
      },
      {
        companyId,
        actorType: "user",
        actorId: "user-1",
        action: "issue.inbox_archived",
        entityType: "issue",
        entityId: issueId,
        createdAt: new Date(windowStart.getTime() + 2_000),
      },
    ]);

    await expect(svc.evaluateActivityGate(routine, now)).resolves.toMatchObject({ fire: false });
  });

  it("limits project-scoped gates to activity in the routine project", async () => {
    const { companyId, projectId, routine, svc } = await seedFixture();
    const otherProjectId = randomUUID();
    await db.insert(projects).values({ id: otherProjectId, companyId, name: "Other", status: "in_progress" });
    const windowStart = new Date(Date.now() - 60_000);
    const now = new Date();
    await insertDispatchedRun({ companyId, routineId: routine.id, triggeredAt: windowStart });
    const [otherIssue, ownIssue] = [randomUUID(), randomUUID()];
    await db.insert(issues).values([
      { id: otherIssue, companyId, projectId: otherProjectId, title: "Other project" },
      { id: ownIssue, companyId, projectId, title: "Routine project" },
    ]);
    const projectRoutine = { ...routine, activityGateScope: "project" };
    await db.insert(activityLog).values({
      companyId,
      actorType: "user",
      actorId: "user-1",
      action: "issue.comment_added",
      entityType: "issue",
      entityId: otherIssue,
      createdAt: new Date(windowStart.getTime() + 1_000),
    });

    await expect(svc.evaluateActivityGate(projectRoutine, now)).resolves.toMatchObject({ fire: false });

    await db.insert(activityLog).values({
      companyId,
      actorType: "user",
      actorId: "user-1",
      action: "issue.comment_added",
      entityType: "issue",
      entityId: ownIssue,
      createdAt: new Date(windowStart.getTime() + 2_000),
    });
    await expect(svc.evaluateActivityGate(projectRoutine, now)).resolves.toMatchObject({ fire: true });
  });

  it.each([
    { name: "a run on a project issue", via: "run", inProject: true },
    { name: "a run on an outside issue", via: "run", inProject: false },
    { name: "a run naming an issue identifier", via: "identifier", inProject: false },
    { name: "a run of a project routine", via: "routine_run", inProject: true },
    { name: "a run of an outside routine", via: "routine_run", inProject: false },
  ])("applies project scope to activity from $name", async ({ via, inProject }) => {
    const { companyId, agentId, projectId, routine, svc } = await seedFixture();
    const otherProjectId = randomUUID();
    await db.insert(projects).values({ id: otherProjectId, companyId, name: "Other", status: "in_progress" });
    const scope = inProject ? projectId : otherProjectId;
    const windowStart = new Date(Date.now() - 60_000);
    await insertDispatchedRun({ companyId, routineId: routine.id, triggeredAt: windowStart });
    const activity = {
      companyId,
      actorType: "user",
      actorId: "user-1",
      action: "issue.comment_added",
      entityType: "company",
      entityId: companyId,
      runId: null as string | null,
      createdAt: new Date(windowStart.getTime() + 1_000),
    };
    if (via === "routine_run") {
      const source = await svc.create(companyId, { projectId: scope, title: "source", assigneeAgentId: agentId }, {});
      const sourceRun = await insertDispatchedRun({ companyId, routineId: source.id, triggeredAt: windowStart });
      Object.assign(activity, { entityType: "routine_run", entityId: sourceRun.id });
    } else {
      const issueId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId, projectId: scope, title: "Run work" });
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        status: "succeeded",
        contextSnapshot: { issueId: via === "identifier" ? "PAP-1" : issueId },
      });
      activity.runId = runId;
    }
    await db.insert(activityLog).values(activity);

    await expect(
      svc.evaluateActivityGate({ ...routine, activityGateScope: "project" }, new Date()),
    ).resolves.toMatchObject({ fire: inProject });
  });

  it("creates a fresh execution issue when the previous routine issue is open but idle", async () => {
    const { companyId, issueSvc, routine, svc } = await seedFixture();
    const previousRunId = randomUUID();
    const previousIssue = await issueSvc.create(companyId, {
      projectId: routine.projectId,
      title: routine.title,
      description: routine.description,
      status: "todo",
      priority: routine.priority,
      assigneeAgentId: routine.assigneeAgentId,
      originKind: "routine_execution",
      originId: routine.id,
      originRunId: previousRunId,
    });

    await db.insert(routineRuns).values({
      id: previousRunId,
      companyId,
      routineId: routine.id,
      triggerId: null,
      source: "manual",
      status: "issue_created",
      triggeredAt: new Date("2026-03-20T12:00:00.000Z"),
      linkedIssueId: previousIssue.id,
      completedAt: new Date("2026-03-20T12:00:00.000Z"),
    });

    const detailBefore = await svc.getDetail(routine.id);
    expect(detailBefore?.activeIssue).toBeNull();

    const run = await svc.runRoutine(routine.id, { source: "manual" });
    expect(run.status).toBe("issue_created");
    expect(run.linkedIssueId).not.toBe(previousIssue.id);

    const routineIssues = await db
      .select({
        id: issues.id,
        originRunId: issues.originRunId,
      })
      .from(issues)
      .where(eq(issues.originId, routine.id));

    expect(routineIssues).toHaveLength(2);
    expect(routineIssues.map((issue) => issue.id)).toContain(previousIssue.id);
    expect(routineIssues.map((issue) => issue.id)).toContain(run.linkedIssueId);
  });

  it("creates draft routines without a project or default assignee", async () => {
    const { companyId, svc } = await seedFixture();

    const routine = await svc.create(
      companyId,
      {
        projectId: null,
        goalId: null,
        parentIssueId: null,
        title: "draft routine",
        description: "No defaults yet",
        assigneeAgentId: null,
        priority: "medium",
        status: "active",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        variables: [],
      },
      {},
    );

    expect(routine.projectId).toBeNull();
    expect(routine.assigneeAgentId).toBeNull();
    expect(routine.status).toBe("paused");
  });

  it("creates revision 1 on routine create and appends revisions for real updates only", async () => {
    const { routine, svc } = await seedFixture();

    const initialRevisions = await svc.listRevisions(routine.id);
    expect(initialRevisions).toHaveLength(1);
    expect(initialRevisions[0]).toMatchObject({
      id: routine.latestRevisionId,
      revisionNumber: 1,
      title: "ascii frog",
      changeSummary: "Created routine",
    });
    expect(initialRevisions[0]?.snapshot.routine.description).toBe("Run the frog routine");

    const updated = await svc.update(
      routine.id,
      {
        description: "Run the frog routine with logs",
        baseRevisionId: routine.latestRevisionId,
      },
      {},
    );
    expect(updated?.latestRevisionNumber).toBe(2);
    expect(updated?.latestRevisionId).not.toBe(routine.latestRevisionId);

    const noOp = await svc.update(
      routine.id,
      {
        description: "Run the frog routine with logs",
        baseRevisionId: updated?.latestRevisionId,
      },
      {},
    );
    expect(noOp?.latestRevisionId).toBe(updated?.latestRevisionId);
    expect(noOp?.latestRevisionNumber).toBe(2);

    const revisions = await svc.listRevisions(routine.id);
    expect(revisions.map((revision) => revision.revisionNumber)).toEqual([2, 1]);
    expect(revisions[0]?.snapshot.routine.description).toBe("Run the frog routine with logs");
    expect(revisions[1]?.snapshot.routine.description).toBe("Run the frog routine");
  });

  it("stores routine env in revisions, syncs routine secret bindings, and stamps runs with the dispatch revision", async () => {
    const { agentId, companyId, projectId, svc } = await seedFixture();
    const secrets = secretService(db);
    const secret = await secrets.create(companyId, {
      name: `routine-api-${randomUUID()}`,
      provider: "local_encrypted",
      value: "secret-value",
    });

    const routine = await svc.create(
      companyId,
      {
        projectId,
        goalId: null,
        parentIssueId: null,
        title: "secret routine",
        description: null,
        assigneeAgentId: agentId,
        priority: "medium",
        status: "active",
        concurrencyPolicy: "always_enqueue",
        catchUpPolicy: "skip_missed",
        variables: [],
        env: {
          ROUTINE_API_KEY: { type: "secret_ref", secretId: secret.id, version: "latest" },
          ROUTINE_PLAIN: { type: "plain", value: "plain-value" },
        },
      },
      {},
    );

    const bindings = await db
      .select()
      .from(companySecretBindings)
      .where(eq(companySecretBindings.targetId, routine.id));
    expect(bindings).toMatchObject([
      {
        companyId,
        secretId: secret.id,
        targetType: "routine",
        configPath: "env.ROUTINE_API_KEY",
      },
    ]);

    const [initialRevision] = await svc.listRevisions(routine.id);
    expect(initialRevision?.snapshot.routine.env).toEqual(routine.env);

    await db.delete(companySecretBindings).where(eq(companySecretBindings.targetId, routine.id));
    const repaired = await svc.update(routine.id, { env: routine.env }, {});
    expect(repaired).not.toBeNull();
    const repairedBindings = await db
      .select()
      .from(companySecretBindings)
      .where(eq(companySecretBindings.targetId, routine.id));
    expect(repairedBindings).toMatchObject([
      {
        companyId,
        secretId: secret.id,
        targetType: "routine",
        configPath: "env.ROUTINE_API_KEY",
      },
    ]);

    const currentRoutine = repaired ?? routine;
    const runBefore = await svc.runRoutine(routine.id, { source: "manual" });
    expect(runBefore.routineRevisionId).toBe(currentRoutine.latestRevisionId);

    const updated = await svc.update(
      routine.id,
      {
        env: {
          ROUTINE_API_KEY: { type: "secret_ref", secretId: secret.id, version: "latest" },
          ROUTINE_PLAIN: { type: "plain", value: "changed" },
        },
      },
      {},
    );
    expect(updated?.latestRevisionNumber).toBe(currentRoutine.latestRevisionNumber + 1);

    const runAfter = await svc.runRoutine(routine.id, { source: "manual" });
    expect(runAfter.routineRevisionId).toBe(updated?.latestRevisionId);
    expect(runAfter.dispatchFingerprint).not.toBe(runBefore.dispatchFingerprint);
  });

  it("restores a masked env binding to its stored value on save, and still refuses a placeholder with nothing behind it (PEN-3707)", async () => {
    // The half of the PEN-3707 fix that is NOT about disclosure. The read side now masks plain
    // values, and the routine env editor re-emits EVERY row on save, so an untouched row comes back
    // carrying the placeholder it was rendered with. Without the merge in `update`,
    // `normalizeEnvConfig` refuses that placeholder and 422s the WHOLE save — so masking the read
    // alone would not be a partial fix, it would make routine env uneditable while any plain
    // binding existed, and a client that retried past the 422 would overwrite a live credential
    // with the literal string `***REDACTED***`.
    const { agentId, companyId, projectId, svc } = await seedFixture();
    const secrets = secretService(db);
    const secret = await secrets.create(companyId, {
      name: `routine-roundtrip-${randomUUID()}`,
      provider: "local_encrypted",
      value: "secret-value",
    });
    const storedPlain = "stored-plain-value-that-must-survive-the-round-trip";

    const routine = await svc.create(
      companyId,
      {
        projectId,
        goalId: null,
        parentIssueId: null,
        title: "round trip routine",
        description: null,
        assigneeAgentId: agentId,
        priority: "medium",
        status: "active",
        concurrencyPolicy: "always_enqueue",
        catchUpPolicy: "skip_missed",
        variables: [],
        env: {
          UNTOUCHED: { type: "plain", value: storedPlain },
          EDITED: { type: "plain", value: "original-value" },
          REF: { type: "secret_ref", secretId: secret.id, version: "latest" },
        },
      },
      {},
    );

    const saved = await svc.update(
      routine.id,
      {
        env: {
          // Rendered masked, handed back untouched.
          UNTOUCHED: { type: "plain", value: REDACTED_SENTINEL },
          EDITED: { type: "plain", value: "edited-value" },
          REF: { type: "secret_ref", secretId: secret.id, version: "latest" },
        },
      },
      {},
    );

    const savedEnv = saved?.env as Record<string, unknown>;
    expect(savedEnv.UNTOUCHED).toEqual({ type: "plain", value: storedPlain });
    // The edited row still takes the new value — the merge must not pin everything to storage.
    expect(savedEnv.EDITED).toEqual({ type: "plain", value: "edited-value" });

    // Asserted against the ROW, not only the return value: the return value could be right while
    // the persisted column holds the placeholder.
    const [persisted] = await db.select().from(routines).where(eq(routines.id, routine.id));
    const persistedEnv = persisted?.env as Record<string, unknown>;
    expect(persistedEnv.UNTOUCHED).toEqual({ type: "plain", value: storedPlain });
    expect(persistedEnv.EDITED).toEqual({ type: "plain", value: "edited-value" });

    // The merge is deliberately narrow: a placeholder for a key with nothing stored behind it has
    // nothing to restore, so it must still reach the refusal rather than installing itself as a
    // real value. This is what keeps the merge from becoming a way to write the sentinel.
    await expect(
      svc.update(routine.id, { env: { NEW_KEY: { type: "plain", value: REDACTED_SENTINEL } } }, {}),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("projects the routine-detail assignee to its declared summary fields instead of the whole agent row (PEN-3707)", async () => {
    // `getDetail` built `assignee` from a bare full-row `db.select()` while the declared type
    // (`RoutineAgentSummary`) names four fields and no config — and TypeScript strips nothing at
    // runtime, so the agent's live `adapterConfig` crossed to every same-company agent that could
    // read the routine. Asserted on the VALUE rather than on a redactor call, because the fix is a
    // column projection: the point is that the material is never fetched, not that it is masked
    // after the fact.
    const { agentId, companyId, projectId, svc } = await seedFixture();
    const agentSecret = "sentinel-assignee-adapter-config-must-not-egress";
    await db
      .update(agents)
      .set({
        adapterConfig: {
          apiKey: agentSecret,
          env: { AGENT_TOKEN: { type: "plain", value: agentSecret } },
          mcpServers: { upstream: { headers: { authorization: `Bearer ${agentSecret}` } } },
        },
        runtimeConfig: { modelProfiles: { cheap: { adapterConfig: { env: { X: agentSecret } } } } },
        metadata: { operatorNote: agentSecret },
      })
      .where(eq(agents.id, agentId));

    const routine = await svc.create(
      companyId,
      {
        projectId,
        goalId: null,
        parentIssueId: null,
        title: "assignee projection routine",
        description: null,
        assigneeAgentId: agentId,
        priority: "medium",
        status: "active",
        concurrencyPolicy: "always_enqueue",
        catchUpPolicy: "skip_missed",
        variables: [],
        env: null,
      },
      {},
    );

    const detail = await svc.getDetail(routine.id);

    // The whole response, not just the assignee: the material must not reach the wire by any route.
    expect(JSON.stringify(detail)).not.toContain(agentSecret);
    // Identity survives — the field still does the job it is read for.
    expect(detail?.assignee).toEqual({
      id: agentId,
      name: "CodexCoder",
      role: "engineer",
      title: null,
    });
    // Named individually so a future column that is NOT in the projection cannot ride back in on a
    // spread without this failing.
    const assignee = detail?.assignee as Record<string, unknown>;
    expect(Object.keys(assignee).sort()).toEqual(["id", "name", "role", "title"]);
  });

  it("rejects stale routine baseRevisionId updates", async () => {
    const { routine, svc } = await seedFixture();
    const updated = await svc.update(routine.id, { description: "new description" }, {});
    await expect(
      svc.update(routine.id, {
        title: "stale update",
        baseRevisionId: routine.latestRevisionId,
      }, {}),
    ).rejects.toMatchObject({
      status: 409,
      details: {
        currentRevisionId: updated?.latestRevisionId,
      },
    });
  });

  it("restores an older routine revision append-only and preserves run history", async () => {
    const { routine, svc } = await seedFixture();
    const revision1Id = routine.latestRevisionId!;
    const run = await svc.runRoutine(routine.id, { source: "manual" });
    const revision2Routine = await svc.update(routine.id, { description: "revision 2" }, {});

    const restored = await svc.restoreRevision(routine.id, revision1Id, {});

    expect(restored.restoredFromRevisionId).toBe(revision1Id);
    expect(restored.restoredFromRevisionNumber).toBe(1);
    expect(restored.routine.latestRevisionNumber).toBe(3);
    expect(restored.routine.latestRevisionId).not.toBe(revision2Routine?.latestRevisionId);
    expect(restored.routine.description).toBe("Run the frog routine");
    expect(restored.revision.restoredFromRevisionId).toBe(revision1Id);
    expect(restored.revision.snapshot.routine.description).toBe("Run the frog routine");

    const revisions = await svc.listRevisions(routine.id);
    expect(revisions.map((revision) => revision.revisionNumber)).toEqual([3, 2, 1]);
    await expect(db.select().from(routineRuns).where(eq(routineRuns.id, run.id))).resolves.toHaveLength(1);
  });

  it("rejects restoring the current latest routine revision", async () => {
    const { routine, svc } = await seedFixture();

    await expect(
      svc.restoreRevision(routine.id, routine.latestRevisionId!, {}),
    ).rejects.toMatchObject({
      status: 409,
      details: {
        currentRevisionId: routine.latestRevisionId,
      },
    });
  });

  it("keeps the triggers a routine had when restoring a legacy pipeline revision (BLO-66586)", async () => {
    const { routine, svc } = await seedFixture();
    const schedule = { kind: "schedule" as const, cronExpression: "0 * * * *", timezone: "UTC", enabled: true };
    const kept = await svc.createTrigger(routine.id, schedule, {});
    // Old pipeline saves stored `triggers: []` whatever the routine had.
    const legacySave = async (description: string) => {
      const saved = await svc.update(routine.id, { description }, {});
      await db
        .update(routineRevisions)
        .set({
          changeSummary: "Updated pipeline automation",
          snapshot: sql`jsonb_set(${routineRevisions.snapshot}, '{triggers}', '[]')`,
        })
        .where(eq(routineRevisions.id, saved!.latestRevisionId!));
      return saved!.latestRevisionId!;
    };
    await legacySave("first pipeline save");
    const legacyRevisionId = await legacySave("second pipeline save");
    await svc.createTrigger(routine.id, schedule, {});

    // The history view must show what restore applies.
    const listed = (await svc.listRevisions(routine.id)).find((revision) => revision.id === legacyRevisionId);
    expect(listed?.snapshot.triggers.map((trigger) => trigger.id)).toEqual([kept.trigger.id]);

    const restored = await svc.restoreRevision(routine.id, legacyRevisionId, {});

    expect(restored.revision.snapshot.triggers.map((trigger) => trigger.id)).toEqual([kept.trigger.id]);
    await expect(
      db.select({ id: routineTriggers.id }).from(routineTriggers).where(eq(routineTriggers.routineId, routine.id)),
    ).resolves.toEqual([{ id: kept.trigger.id }]);
  });

  it("recreates deleted webhook trigger secrets when restoring a historical revision", async () => {
    const { routine, svc } = await seedFixture();
    const created = await svc.createTrigger(routine.id, {
      kind: "webhook",
      enabled: true,
      signingMode: "bearer",
      replayWindowSec: 300,
    }, {});
    await svc.deleteTrigger(created.trigger.id, {});
    await expect(db.select().from(companySecrets).where(eq(companySecrets.id, created.trigger.secretId!))).resolves.toHaveLength(0);
    await expect(db.select().from(companySecretBindings).where(eq(companySecretBindings.secretId, created.trigger.secretId!))).resolves.toHaveLength(0);

    const restored = await svc.restoreRevision(routine.id, created.revision.id, {});

    expect(restored.secretMaterials).toHaveLength(1);
    expect(restored.secretMaterials[0]).toMatchObject({
      triggerId: created.trigger.id,
    });
    expect(restored.secretMaterials[0]?.webhookSecret).toBeTruthy();
    expect(restored.secretMaterials[0]?.webhookUrl).toContain("/api/routine-triggers/public/");

    const restoredTrigger = await svc.getTrigger(created.trigger.id);
    expect(restoredTrigger?.secretId).toBeTruthy();
    expect(restoredTrigger?.publicId).toBeTruthy();
    expect(restoredTrigger?.publicId).not.toBe(created.trigger.publicId);
  });

  it("persists custom schedule cron expressions exactly", async () => {
    const { companyId, routine, svc } = await seedFixture();
    const cronExpression = "0 8-18/2 * * 1-5";

    const created = await svc.createTrigger(routine.id, {
      kind: "schedule",
      label: "Business hours",
      cronExpression,
      timezone: "UTC",
    }, {});

    expect(created.trigger.cronExpression).toBe(cronExpression);

    const storedTrigger = await svc.getTrigger(created.trigger.id);
    expect(storedTrigger?.cronExpression).toBe(cronExpression);

    const [listed] = await svc.list(companyId);
    expect(listed?.triggers[0]?.cronExpression).toBe(cronExpression);
  });

  // PEN-5179: a routine-health read of `GET /routines/:id` reported `triggers[]` absent and every
  // schedule field `null` — indistinguishable from a disabled trigger — on a routine that had fired
  // on time 93 minutes earlier. The serializers were not at fault: `getDetail` selects the FULL
  // `routineTriggers` row, a strict superset of the nine fields `list` hand-projects. The reading
  // was an artifact of a truncated read of a ~59 KB body in which `triggers` begins ~79% of the way
  // in, behind the routine's own `description`.
  //
  // So the asymmetry that CAN bite is the other direction: `list` enumerates its trigger fields by
  // hand, so a column added to the schema reaches `getDetail` for free and silently never reaches
  // `list`. That is the drift a routine-health predicate would read as `null`.
  //
  // Pinning that direction needs the SCHEMA as the oracle, not either response. A loop over the
  // keys `list` already emits cannot see a column `list` never projects — it is vacuous in exactly
  // the direction named above. So the key-set assertion below is driven by
  // `getTableColumns(routineTriggers)` minus an explicit omit-list: add a column to the table and
  // this test fails until someone either projects it in `list` or consciously records it as
  // omitted. The per-key value loop stays, but it pins value agreement, not coverage.
  it("exposes the same non-null schedule fields on the list and detail surfaces", async () => {
    const { companyId, routine, svc } = await seedFixture();
    const created = await svc.createTrigger(routine.id, {
      kind: "schedule",
      label: "Daily capacity re-check",
      cronExpression: "0 6 * * *",
      timezone: "UTC",
    }, {});

    // The dispatcher, not `createTrigger`, stamps these. Set them so the test distinguishes
    // "field carried a real value" from "field happened to be null on both surfaces".
    const nextRunAt = new Date("2026-11-02T06:00:00.000Z");
    const lastFiredAt = new Date("2026-11-01T06:00:00.000Z");
    await db
      .update(routineTriggers)
      .set({ nextRunAt, lastFiredAt, lastResult: "Created execution issue" })
      .where(eq(routineTriggers.id, created.trigger.id));

    // `lastRun` (list) and `recentRuns` (detail) answer the same question under different keys, so
    // the only thing worth asserting between them is the superset relation. That assertion needs
    // runs to EXIST: `Array.isArray(detail.recentRuns)` passes on `[]`, which shows the key is
    // present and nothing else (Ally, suggestion 1 on #3199). Two runs with distinct `createdAt`
    // also pin WHICH run each surface picks, which is the part that can actually drift: `list`
    // takes the newest per routine via `selectDistinctOn` ordered `createdAt desc, id desc`
    // (`services/routines.ts:1272`), while `getDetail` takes the head of a plain `createdAt desc`
    // page (`:3103`). Those are two different orderings of the same table, and if they stop
    // agreeing then `lastRun` is no longer the run the detail surface shows first.
    const olderRunId = randomUUID();
    const newerRunId = randomUUID();
    await db.insert(routineRuns).values([
      {
        id: olderRunId,
        companyId,
        routineId: routine.id,
        triggerId: created.trigger.id,
        source: "schedule",
        status: "issue_created",
        triggeredAt: new Date("2026-10-31T06:00:00.000Z"),
        createdAt: new Date("2026-10-31T06:00:00.000Z"),
      },
      {
        id: newerRunId,
        companyId,
        routineId: routine.id,
        triggerId: created.trigger.id,
        source: "schedule",
        status: "issue_created",
        triggeredAt: lastFiredAt,
        createdAt: lastFiredAt,
      },
    ]);

    const [listed] = await svc.list(companyId);
    const detail = await svc.getDetail(routine.id);

    const listedTrigger = listed?.triggers[0];
    const detailTrigger = detail?.triggers.find((entry) => entry.id === created.trigger.id);
    expect(listedTrigger).toBeDefined();
    expect(detailTrigger).toBeDefined();

    // The field set a routine-health predicate reads. Absent and `false`/`null` are not the same
    // thing, and on this set the detail surface must never be the one that cannot tell them apart.
    const scheduleFields = [
      "enabled",
      "cronExpression",
      "timezone",
      "nextRunAt",
      "lastFiredAt",
      "lastResult",
    ] as const;
    for (const field of scheduleFields) {
      expect(detailTrigger, `detail trigger must carry ${field}`).toHaveProperty(field);
      expect(detailTrigger?.[field], `detail ${field} must not be null`).not.toBeNull();
      expect(detailTrigger?.[field], `detail ${field} must equal the list projection`).toEqual(
        listedTrigger?.[field],
      );
    }
    expect(detailTrigger?.enabled).toBe(true);
    expect(detailTrigger?.cronExpression).toBe("0 6 * * *");
    expect(detailTrigger?.nextRunAt).toEqual(nextRunAt);
    expect(detailTrigger?.lastFiredAt).toEqual(lastFiredAt);

    // Columns `list` deliberately does NOT project. Each needs a reason, because the whole point
    // of this set is that adding to it is a conscious act rather than an oversight.
    const LIST_OMITTED_TRIGGER_COLUMNS = new Set<string>([
      "companyId", // the caller supplied it; the list is already scoped to it
      "routineId", // implied by the enclosing routine row
      "publicId", // webhook addressing material, not schedule health
      "secretId", // credential reference; must not widen to a list response
      "signingMode", // webhook verification detail, not schedule health
      "replayWindowSec", // webhook verification detail, not schedule health
      "lastRotatedAt", // secret lifecycle, not schedule health
      "createdByAgentId",
      "createdByUserId",
      "updatedByAgentId",
      "updatedByUserId",
      "createdAt",
      "updatedAt",
    ]);

    // The real guard. The oracle is the table, so a column added to `routineTriggers` that nobody
    // adds to the `list` projection (or to the omit-list above) fails HERE — which is the drift
    // the header comment names and the one a key loop over the response cannot reach.
    const triggerSchemaColumns = Object.keys(getTableColumns(routineTriggers));
    const stale = [...LIST_OMITTED_TRIGGER_COLUMNS].filter((c) => !triggerSchemaColumns.includes(c));
    expect(stale, "LIST_OMITTED_TRIGGER_COLUMNS names columns that no longer exist").toEqual([]);
    const expectedListKeys = triggerSchemaColumns
      .filter((column) => !LIST_OMITTED_TRIGGER_COLUMNS.has(column))
      .sort();
    expect(
      Object.keys(listedTrigger ?? {}).sort(),
      "list trigger projection drifted from the routineTriggers schema: project the new column in `list` or record it in LIST_OMITTED_TRIGGER_COLUMNS",
    ).toEqual(expectedListKeys);

    // `getDetail` spreads the whole row, so it must carry every column — including the omitted
    // ones. This is what makes the omit-list safe: nothing above can hide a column from BOTH
    // surfaces at once.
    for (const column of triggerSchemaColumns) {
      expect(detailTrigger, `detail trigger must carry schema column ${column}`).toHaveProperty(column);
    }

    // Value agreement on the keys both surfaces emit (coverage is pinned above, not here).
    for (const key of Object.keys(listedTrigger ?? {}) as Array<keyof typeof listedTrigger>) {
      expect(detailTrigger?.[key as keyof typeof detailTrigger]).toEqual(listedTrigger?.[key]);
    }

    // Both surfaces carry `activeIssue`, but their VALUES are deliberately not pinned to each
    // other: `list` computes it with `listLiveIssueByRoutineIds` (an inner join requiring a live
    // `heartbeatRuns` row) while `getDetail` uses `findLiveExecutionIssue`, which applies a
    // fire-age horizon and fingerprint conditions. The two can disagree in EITHER direction: a
    // wedged execution row with no live run is reported by the detail surface and missed by the
    // list one, while the horizon in `liveHeartbeatRunConditionForRoutineDispatch` (`:1696`) can
    // drop an old live run that `list` still reports. So asserting equality here would pin an
    // invariant that is false by design. Assert presence only.
    expect(listed).toHaveProperty("activeIssue");
    expect(detail).toHaveProperty("activeIssue");
    // `lastRun` is list-only by design; the detail surface answers it with `recentRuns`, a
    // superset. Assert the superset relationship rather than the key, or the two read as drifted
    // the moment one is renamed. Both runs seeded above must be here, newest first, and the head
    // of that page must be the very run `list` calls `lastRun`.
    expect(listed?.lastRun?.id, "list lastRun must be the newest run").toBe(newerRunId);
    expect(
      detail?.recentRuns.map((run) => run.id),
      "detail recentRuns must carry every run for the routine, newest first",
    ).toEqual([newerRunId, olderRunId]);
    expect(
      detail?.recentRuns[0]?.id,
      "detail recentRuns[0] must be the same run the list surface reports as lastRun",
    ).toBe(listed?.lastRun?.id);
  });

  it("blocks agents from restoring routine revisions assigned to another agent", async () => {
    const { companyId, routine, svc } = await seedFixture();
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId,
      name: "OtherCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const revision1Id = routine.latestRevisionId!;

    await svc.update(routine.id, { assigneeAgentId: otherAgentId }, {});

    await expect(
      svc.restoreRevision(routine.id, revision1Id, { agentId: otherAgentId }),
    ).rejects.toMatchObject({
      status: 403,
      message: "Agents can only restore routine revisions assigned to themselves",
    });
    await expect(svc.get(routine.id)).resolves.toMatchObject({
      assigneeAgentId: otherAgentId,
      latestRevisionNumber: 2,
    });
  });

  it("blocks restoring routine revisions assigned to agents that are no longer assignable", async () => {
    const { agentId, routine, svc } = await seedFixture();
    const revision1Id = routine.latestRevisionId!;
    await svc.update(routine.id, { description: "revision 2" }, {});
    await db
      .update(agents)
      .set({ status: "terminated" })
      .where(eq(agents.id, agentId));

    await expect(
      svc.restoreRevision(routine.id, revision1Id, { userId: "board-user" }),
    ).rejects.toMatchObject({
      status: 409,
      message: "Cannot assign routines to terminated agents",
      details: {
        code: "agent_not_assignable",
        reason: "assignee_terminated",
        assigneeAgentId: agentId,
      },
    });
    await expect(svc.get(routine.id)).resolves.toMatchObject({
      description: "revision 2",
      latestRevisionNumber: 2,
    });
  });

  it("blocks routine reassignment to agents under terminated managers", async () => {
    const { agentId, companyId, routine, svc } = await seedFixture();
    const terminatedManagerId = randomUUID();
    const blockedAgentId = randomUUID();
    await db.insert(agents).values([
      {
        id: terminatedManagerId,
        companyId,
        name: "TerminatedManager",
        role: "manager",
        status: "terminated",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: blockedAgentId,
        companyId,
        name: "BlockedRoutineCoder",
        role: "engineer",
        status: "active",
        reportsTo: terminatedManagerId,
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);

    await expect(svc.update(routine.id, {
      assigneeAgentId: blockedAgentId,
    }, { userId: "board-user" })).rejects.toMatchObject({
      status: 409,
      details: {
        code: "agent_not_assignable",
        reason: "ancestor_terminated",
        assigneeAgentId: blockedAgentId,
        invalidAncestorAgentId: terminatedManagerId,
      },
    });

    await expect(svc.get(routine.id)).resolves.toMatchObject({
      assigneeAgentId: agentId,
    });
  });

  it("blocks manual routine runs when the persisted assignee is no longer assignable", async () => {
    const { agentId, routine, svc } = await seedFixture();
    await db
      .update(agents)
      .set({ status: "terminated" })
      .where(eq(agents.id, agentId));

    await expect(svc.runRoutine(routine.id, {
      source: "manual",
      payload: null,
      variables: null,
    }, { userId: "board-user" })).rejects.toMatchObject({
      status: 409,
      details: {
        code: "agent_not_assignable",
        reason: "assignee_terminated",
        assigneeAgentId: agentId,
      },
    });
  });

  it("appends safe trigger metadata revisions without leaking webhook secrets", async () => {
    const { routine, svc } = await seedFixture();
    const created = await svc.createTrigger(routine.id, {
      kind: "webhook",
      enabled: true,
      signingMode: "bearer",
      replayWindowSec: 300,
    }, {});
    expect(created.revision.revisionNumber).toBe(2);
    expect(created.secretMaterial?.webhookSecret).toBeTruthy();

    const updated = await svc.updateTrigger(created.trigger.id, { label: "deploy hook" }, {});
    expect(updated?.revision.revisionNumber).toBe(3);

    const rotated = await svc.rotateTriggerSecret(created.trigger.id, {});
    expect(rotated.revision.revisionNumber).toBe(4);
    expect(rotated.secretMaterial.webhookSecret).toBeTruthy();

    const deleted = await svc.deleteTrigger(created.trigger.id, {});
    expect(deleted.revision?.revisionNumber).toBe(5);
    await expect(db.select().from(companySecrets).where(eq(companySecrets.id, created.trigger.secretId!))).resolves.toHaveLength(0);
    await expect(db.select().from(companySecretBindings).where(eq(companySecretBindings.secretId, created.trigger.secretId!))).resolves.toHaveLength(0);

    const revisions = await svc.listRevisions(routine.id);
    const serialized = JSON.stringify(revisions.map((revision) => revision.snapshot));
    expect(serialized).toContain(created.trigger.publicId!);
    expect(serialized).not.toContain(created.secretMaterial!.webhookSecret);
    expect(serialized).not.toContain(rotated.secretMaterial.webhookSecret);
    expect(serialized).not.toContain(created.trigger.secretId!);
    expect(revisions[0]?.snapshot.triggers).toHaveLength(0);
  });

  it("wakes the assignee when a routine creates a fresh execution issue", async () => {
    const { agentId, routine, svc, wakeups } = await seedFixture();

    const run = await svc.runRoutine(routine.id, { source: "manual" });

    expect(run.status).toBe("issue_created");
    expect(run.linkedIssueId).toBeTruthy();
    expect(wakeups).toEqual([
      {
        agentId,
        opts: {
          source: "assignment",
          triggerDetail: "system",
          reason: "issue_assigned",
          payload: { issueId: run.linkedIssueId, mutation: "create" },
          requestedByActorType: undefined,
          requestedByActorId: null,
          contextSnapshot: { issueId: run.linkedIssueId, source: "routine.dispatch" },
        },
      },
    ]);
  });

  it("records the manual board runner on fresh routine issues so they appear in that user's inbox", async () => {
    const { companyId, agentId, issueSvc, routine, svc } = await seedFixture();
    const userId = randomUUID();

    const run = await svc.runRoutine(routine.id, { source: "manual" }, { userId });

    expect(run.status).toBe("issue_created");
    expect(run.linkedIssueId).toBeTruthy();
    const [createdIssue] = await db
      .select({
        id: issues.id,
        assigneeAgentId: issues.assigneeAgentId,
        createdByUserId: issues.createdByUserId,
        responsibleUserId: issues.responsibleUserId,
      })
      .from(issues)
      .where(eq(issues.id, run.linkedIssueId!));
    expect(createdIssue).toMatchObject({
      id: run.linkedIssueId,
      assigneeAgentId: agentId,
      createdByUserId: userId,
      responsibleUserId: userId,
    });

    const inboxIssues = await issueSvc.list(companyId, {
      touchedByUserId: userId,
      inboxArchivedByUserId: userId,
      includeRoutineExecutions: true,
    });
    expect(inboxIssues.map((issue) => issue.id)).toContain(run.linkedIssueId);
  });

  it("uses the routine revision responsible-user snapshot for automatic runs", async () => {
    const { companyId, agentId, projectId, svc } = await seedFixture();
    const responsibleUserId = randomUUID();
    const driftUserId = randomUUID();
    const routine = await svc.create(
      companyId,
      {
        projectId,
        goalId: null,
        parentIssueId: null,
        title: "snapshotted owner routine",
        description: null,
        assigneeAgentId: agentId,
        priority: "medium",
        status: "active",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
      },
      { userId: responsibleUserId },
    );

    await db
      .update(routines)
      .set({ responsibleUserId: driftUserId, updatedAt: new Date() })
      .where(eq(routines.id, routine.id));

    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.status).toBe("issue_created");
    expect(run.responsibleUserId).toBe(responsibleUserId);
    const [createdIssue] = await db
      .select({
        responsibleUserId: issues.responsibleUserId,
      })
      .from(issues)
      .where(eq(issues.id, run.linkedIssueId!));
    expect(createdIssue?.responsibleUserId).toBe(responsibleUserId);
  });

  it("waits for the assignee wakeup to be queued before returning the routine run", async () => {
    let wakeupResolved = false;
    const { routine, svc } = await seedFixture({
      wakeup: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        wakeupResolved = true;
        return null;
      },
    });

    const run = await svc.runRoutine(routine.id, { source: "manual" });

    expect(run.status).toBe("issue_created");
    expect(wakeupResolved).toBe(true);
  });

  it("coalesces only when the existing routine issue has a live execution run", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();
    const previousRunId = randomUUID();
    const liveHeartbeatRunId = randomUUID();
    const previousIssue = await issueSvc.create(companyId, {
      projectId: routine.projectId,
      title: routine.title,
      description: routine.description,
      status: "in_progress",
      priority: routine.priority,
      assigneeAgentId: routine.assigneeAgentId,
      originKind: "routine_execution",
      originId: routine.id,
      originRunId: previousRunId,
    });

    await db.insert(routineRuns).values({
      id: previousRunId,
      companyId,
      routineId: routine.id,
      triggerId: null,
      source: "manual",
      status: "issue_created",
      triggeredAt: new Date("2026-03-20T12:00:00.000Z"),
      linkedIssueId: previousIssue.id,
    });

    await db.insert(heartbeatRuns).values({
      id: liveHeartbeatRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "running",
      contextSnapshot: { issueId: previousIssue.id },
      // BLO-25692: dated from wall-clock `now`, not the fixed 2026-03-20 clock
      // the issue rows use. Run age is now part of the live test, so a run
      // pinned to a fixed past date reads as stale and stops gating -- which is
      // the behaviour under test here, not the thing being asserted.
      startedAt: new Date(),
    });

    await db
      .update(issues)
      .set({
        checkoutRunId: liveHeartbeatRunId,
        executionRunId: liveHeartbeatRunId,
        executionLockedAt: new Date("2026-03-20T12:01:00.000Z"),
      })
      .where(eq(issues.id, previousIssue.id));

    const detailBefore = await svc.getDetail(routine.id);
    expect(detailBefore?.activeIssue?.id).toBe(previousIssue.id);

    const run = await svc.runRoutine(routine.id, { source: "manual" });
    expect(run.status).toBe("coalesced");
    expect(run.linkedIssueId).toBe(previousIssue.id);
    expect(run.coalescedIntoRunId).toBe(previousRunId);

    const routineIssues = await db
      .select({ id: issues.id })
      .from(issues)
      .where(eq(issues.originId, routine.id));

    expect(routineIssues).toHaveLength(1);
    expect(routineIssues[0]?.id).toBe(previousIssue.id);
  });

  it("lists a live plugin_operation routine issue as the routine's active issue (BLO-68653)", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();
    const liveHeartbeatRunId = randomUUID();
    const pluginIssue = await issueSvc.create(companyId, {
      projectId: routine.projectId,
      title: routine.title,
      status: "in_progress",
      priority: routine.priority,
      assigneeAgentId: routine.assigneeAgentId,
      originKind: "plugin:acme:operation",
      originId: routine.id,
    });
    await db.insert(heartbeatRuns).values({
      id: liveHeartbeatRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "running",
      contextSnapshot: { issueId: pluginIssue.id },
      startedAt: new Date(),
    });
    await db
      .update(issues)
      .set({ checkoutRunId: liveHeartbeatRunId, executionRunId: liveHeartbeatRunId, executionLockedAt: new Date() })
      .where(eq(issues.id, pluginIssue.id));

    const listed = (await svc.list(companyId)).find((item) => item.id === routine.id);
    expect(listed?.activeIssue?.id).toBe(pluginIssue.id);
  });

  it("touches a coalesced routine issue for the manual runner's inbox", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();
    const userId = randomUUID();
    const previousRunId = randomUUID();
    const liveHeartbeatRunId = randomUUID();
    const previousIssue = await issueSvc.create(companyId, {
      projectId: routine.projectId,
      title: routine.title,
      description: routine.description,
      status: "in_progress",
      priority: routine.priority,
      assigneeAgentId: routine.assigneeAgentId,
      originKind: "routine_execution",
      originId: routine.id,
      originRunId: previousRunId,
    });

    await db.insert(routineRuns).values({
      id: previousRunId,
      companyId,
      routineId: routine.id,
      triggerId: null,
      source: "manual",
      status: "issue_created",
      triggeredAt: new Date("2026-03-20T12:00:00.000Z"),
      linkedIssueId: previousIssue.id,
    });
    await db.insert(heartbeatRuns).values({
      id: liveHeartbeatRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "running",
      contextSnapshot: { issueId: previousIssue.id },
      // BLO-25692: dated from wall-clock `now`, not the fixed 2026-03-20 clock
      // the issue rows use. Run age is now part of the live test, so a run
      // pinned to a fixed past date reads as stale and stops gating -- which is
      // the behaviour under test here, not the thing being asserted.
      startedAt: new Date(),
    });
    await db
      .update(issues)
      .set({
        checkoutRunId: liveHeartbeatRunId,
        executionRunId: liveHeartbeatRunId,
        executionLockedAt: new Date("2026-03-20T12:01:00.000Z"),
      })
      .where(eq(issues.id, previousIssue.id));
    await db.insert(issueInboxArchives).values({
      companyId,
      issueId: previousIssue.id,
      userId,
      archivedAt: new Date("2026-03-20T12:02:00.000Z"),
    });

    const run = await svc.runRoutine(routine.id, { source: "manual" }, { userId });

    expect(run.status).toBe("coalesced");
    expect(run.linkedIssueId).toBe(previousIssue.id);
    await expect(
      db.select().from(issueInboxArchives).where(eq(issueInboxArchives.issueId, previousIssue.id)),
    ).resolves.toHaveLength(0);
    await expect(
      db.select().from(issueReadStates).where(eq(issueReadStates.issueId, previousIssue.id)),
    ).resolves.toEqual([
      expect.objectContaining({
        companyId,
        issueId: previousIssue.id,
        userId,
      }),
    ]);

    const inboxIssues = await issueSvc.list(companyId, {
      touchedByUserId: userId,
      inboxArchivedByUserId: userId,
      includeRoutineExecutions: true,
    });
    expect(inboxIssues.map((issue) => issue.id)).toContain(previousIssue.id);
  });

  it("touches a skipped active routine issue for the manual runner's inbox", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();
    const userId = randomUUID();
    const previousRunId = randomUUID();
    const liveHeartbeatRunId = randomUUID();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "skip_if_active" })
      .where(eq(routines.id, routine.id));

    const previousIssue = await issueSvc.create(companyId, {
      projectId: routine.projectId,
      title: routine.title,
      description: routine.description,
      status: "in_progress",
      priority: routine.priority,
      assigneeAgentId: routine.assigneeAgentId,
      originKind: "routine_execution",
      originId: routine.id,
      originRunId: previousRunId,
    });

    await db.insert(routineRuns).values({
      id: previousRunId,
      companyId,
      routineId: routine.id,
      triggerId: null,
      source: "manual",
      status: "issue_created",
      triggeredAt: new Date("2026-03-20T12:00:00.000Z"),
      linkedIssueId: previousIssue.id,
    });
    await db.insert(heartbeatRuns).values({
      id: liveHeartbeatRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "running",
      contextSnapshot: { issueId: previousIssue.id },
      // BLO-25692: dated from wall-clock `now`, not the fixed 2026-03-20 clock
      // the issue rows use. Run age is now part of the live test, so a run
      // pinned to a fixed past date reads as stale and stops gating -- which is
      // the behaviour under test here, not the thing being asserted.
      startedAt: new Date(),
    });
    await db
      .update(issues)
      .set({
        checkoutRunId: liveHeartbeatRunId,
        executionRunId: liveHeartbeatRunId,
        executionLockedAt: new Date("2026-03-20T12:01:00.000Z"),
      })
      .where(eq(issues.id, previousIssue.id));
    await db.insert(issueInboxArchives).values({
      companyId,
      issueId: previousIssue.id,
      userId,
      archivedAt: new Date("2026-03-20T12:02:00.000Z"),
    });

    const run = await svc.runRoutine(routine.id, { source: "manual" }, { userId });

    expect(run.status).toBe("skipped");
    expect(run.linkedIssueId).toBe(previousIssue.id);
    await expect(
      db.select().from(issueInboxArchives).where(eq(issueInboxArchives.issueId, previousIssue.id)),
    ).resolves.toHaveLength(0);
    await expect(
      db.select().from(issueReadStates).where(eq(issueReadStates.issueId, previousIssue.id)),
    ).resolves.toEqual([
      expect.objectContaining({
        companyId,
        issueId: previousIssue.id,
        userId,
      }),
    ]);

    const inboxIssues = await issueSvc.list(companyId, {
      touchedByUserId: userId,
      inboxArchivedByUserId: userId,
      includeRoutineExecutions: true,
    });
    expect(inboxIssues.map((issue) => issue.id)).toContain(previousIssue.id);
  });

  // BLO-23379: seed an open routine execution issue bound to a heartbeat run in
  // the given state, so dispatch gating (skip_if_active / coalesce_if_active)
  // sees it as a candidate "live" issue.
  //
  // `bindExecutionRun` defaults to false to match production: routine execution
  // issues observed on the live board (BLO-23347, BLO-24323) both carry
  // `executionRunId: null`, so they are matched by the contextSnapshot->>'issueId'
  // join rather than the executionRunId join. That also keeps them outside the
  // `issues_open_routine_execution_uq` partial index, which only covers rows with
  // `execution_run_id is not null` -- which is why a bypassed fire can create a
  // second open execution issue without a 23505 conflict.
  //
  // BLO-25692: `runStartedAt` dates the heartbeat run and is deliberately
  // separate from `updatedAt`, which only orders the issue rows. It defaults to
  // "just now" so a seeded run is inside ROUTINE_LIVE_RUN_AGE_HORIZON_MS and
  // reads as genuinely in-flight; pass an older value to seed a run that has
  // been queued/running past the horizon. Before that horizon existed the two
  // were the same field, so every "still gates" fixture was silently seeding a
  // months-old run and only passing because run age was not being checked.
  // `startedAt` is left null for `queued` runs, matching production -- a run
  // that has not started has no start time, and its age comes from `createdAt`.
  //
  // BLO-31996: `issueCreatedAt` dates the FIRE, which is a third clock again --
  // `runStartedAt` ages one run, `updatedAt` only orders the rows, and neither
  // survives a retry. A retry is a fresh heartbeat_runs row whose age restarts
  // at zero, so the fire age is the only clock that accumulates across a retry
  // chain. Defaults to the issue's natural insert time ("just now") so existing
  // fixtures keep seeding a young fire and stay inside the fire-age horizon.
  async function seedGatingExecutionIssue(params: {
    companyId: string;
    agentId: string;
    routine: Awaited<ReturnType<typeof seedFixture>>["routine"];
    issueSvc: Awaited<ReturnType<typeof seedFixture>>["issueSvc"];
    runStatus: string;
    scheduledRetryAt?: Date | null;
    updatedAt: Date;
    runStartedAt?: Date;
    issueCreatedAt?: Date;
    bindExecutionRun?: boolean;
  }) {
    const previousRunId = randomUUID();
    const heartbeatRunId = randomUUID();
    const runStartedAt = params.runStartedAt ?? new Date();
    const issue = await params.issueSvc.create(params.companyId, {
      projectId: params.routine.projectId,
      title: params.routine.title,
      description: params.routine.description,
      status: "in_progress",
      priority: params.routine.priority,
      assigneeAgentId: params.routine.assigneeAgentId,
      originKind: "routine_execution",
      originId: params.routine.id,
      originRunId: previousRunId,
    });

    await db.insert(routineRuns).values({
      id: previousRunId,
      companyId: params.companyId,
      routineId: params.routine.id,
      triggerId: null,
      source: "manual",
      status: "issue_created",
      triggeredAt: params.updatedAt,
      linkedIssueId: issue.id,
    });
    await db.insert(heartbeatRuns).values({
      id: heartbeatRunId,
      companyId: params.companyId,
      agentId: params.agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: params.runStatus,
      contextSnapshot: { issueId: issue.id },
      // A queued run has not started, so it carries no `startedAt` and is aged
      // from `createdAt` instead -- pinned here so the age is deterministic
      // rather than defaulting to insert time.
      createdAt: runStartedAt,
      startedAt: params.runStatus === "queued" ? null : runStartedAt,
      scheduledRetryAt: params.scheduledRetryAt ?? null,
    });
    await db
      .update(issues)
      .set({
        ...(params.bindExecutionRun
          ? {
              checkoutRunId: heartbeatRunId,
              executionRunId: heartbeatRunId,
              executionLockedAt: params.updatedAt,
            }
          : {}),
        ...(params.issueCreatedAt ? { createdAt: params.issueCreatedAt } : {}),
        updatedAt: params.updatedAt,
      })
      .where(eq(issues.id, issue.id));

    return { issue, heartbeatRunId };
  }

  // BLO-23379: a `ccrotate_capacity` park schedules `scheduledRetryAt` days out.
  // Treating that as "live" let a single parked execution issue silently disable
  // routine 4756349d for the whole park (BLO-23347 -> +6d, four consecutive
  // skipped fires). The park must stop gating; a genuine in-flight run must not.
  it("fires when the only live execution issue is parked on a long-horizon scheduled_retry", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "skip_if_active" })
      .where(eq(routines.id, routine.id));

    const parked = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "scheduled_retry",
      // Six days out, matching the BLO-23347 park that triggered this issue.
      scheduledRetryAt: new Date(Date.now() + 6 * 24 * 60 * 60 * 1000),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
    });

    resetRoutineDispatchMetrics();
    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.status).toBe("issue_created");
    expect(run.linkedIssueId).not.toBe(parked.issue.id);
    // The bypass is observable, so "skipped because work is in flight" and
    // "fired past a long-parked gate" are distinguishable from the outside.
    expect(getRoutineDispatchMetric("routine_dispatch_bypassed_parked_execution_issue")).toBe(1);
  });

  it("still skips when the live execution issue is actively running", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "skip_if_active" })
      .where(eq(routines.id, routine.id));

    const running = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "running",
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
    });

    resetRoutineDispatchMetrics();
    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.status).toBe("skipped");
    expect(run.linkedIssueId).toBe(running.issue.id);
    expect(getRoutineDispatchMetric("routine_dispatch_bypassed_parked_execution_issue")).toBe(0);
  });

  // Same bypass, but reached through the executionRunId join rather than the
  // contextSnapshot join, so both arms of findLiveExecutionIssue are covered.
  it("fires past a long-horizon park that is bound via executionRunId", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "skip_if_active" })
      .where(eq(routines.id, routine.id));

    const parked = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "scheduled_retry",
      scheduledRetryAt: new Date(Date.now() + 6 * 24 * 60 * 60 * 1000),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      bindExecutionRun: true,
    });

    resetRoutineDispatchMetrics();
    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.status).toBe("issue_created");
    expect(run.linkedIssueId).not.toBe(parked.issue.id);
    expect(getRoutineDispatchMetric("routine_dispatch_bypassed_parked_execution_issue")).toBe(1);
  });

  it("still skips when the execution issue's scheduled_retry is due within the horizon", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "skip_if_active" })
      .where(eq(routines.id, routine.id));

    const retrying = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "scheduled_retry",
      // A normal short backoff is still in-flight work, not a park.
      scheduledRetryAt: new Date(Date.now() + 5 * 60 * 1000),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
    });

    resetRoutineDispatchMetrics();
    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.status).toBe("skipped");
    expect(run.linkedIssueId).toBe(retrying.issue.id);
    expect(getRoutineDispatchMetric("routine_dispatch_bypassed_parked_execution_issue")).toBe(0);
  });

  it("does not let a parked execution issue shadow a genuinely running one", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "skip_if_active" })
      .where(eq(routines.id, routine.id));

    const running = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "running",
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
    });
    // Touched more recently, so it sorts ahead of the running issue. A
    // single-row lookup would report "nothing live" and fire over the top of a
    // run that is genuinely in flight.
    await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "scheduled_retry",
      scheduledRetryAt: new Date(Date.now() + 6 * 24 * 60 * 60 * 1000),
      updatedAt: new Date("2026-03-20T12:05:00.000Z"),
    });

    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.status).toBe("skipped");
    expect(run.linkedIssueId).toBe(running.issue.id);
  });

  // BLO-23379 review follow-up: the guarantee above must not depend on how many
  // parked rows sort ahead of the running one. A bounded scan ordered by
  // `updatedAt` drops the running row out of the window once enough newer parks
  // exist, and dispatch then fires alongside genuinely in-flight work. Seed more
  // parked issues than the scan window to pin that the live lookup is
  // independent of it.
  it("does not let more parked issues than the scan window shadow a running one", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "skip_if_active" })
      .where(eq(routines.id, routine.id));

    const running = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "running",
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
    });

    // ROUTINE_LIVE_EXECUTION_ISSUE_SCAN_LIMIT is 10; go past it so the running
    // row provably falls outside any top-N window.
    const parkedCount = 12;
    for (let index = 0; index < parkedCount; index += 1) {
      await seedGatingExecutionIssue({
        companyId,
        agentId,
        routine,
        issueSvc,
        runStatus: "scheduled_retry",
        scheduledRetryAt: new Date(Date.now() + 6 * 24 * 60 * 60 * 1000),
        // All newer than the running issue, so every one of them sorts ahead.
        updatedAt: new Date(Date.parse("2026-03-20T12:05:00.000Z") + index * 60_000),
      });
    }

    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.status).toBe("skipped");
    expect(run.linkedIssueId).toBe(running.issue.id);
  });

  // BLO-23379 review follow-up: `always_enqueue` never consults `activeIssue` to
  // gate dispatch, so nothing is bypassed when it fires past a parked row.
  // Counting one there would make the metric fire on every long-parked issue of
  // every always_enqueue routine -- a false positive on the operational signal.
  it("does not count a bypass for always_enqueue, which never gates on an active issue", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "always_enqueue" })
      .where(eq(routines.id, routine.id));

    const parked = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "scheduled_retry",
      scheduledRetryAt: new Date(Date.now() + 6 * 24 * 60 * 60 * 1000),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
    });

    resetRoutineDispatchMetrics();
    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.status).toBe("issue_created");
    expect(run.linkedIssueId).not.toBe(parked.issue.id);
    expect(getRoutineDispatchMetric("routine_dispatch_bypassed_parked_execution_issue")).toBe(0);
  });

  // BLO-25692: the `scheduled_retry` horizon above covers only one of the three
  // live statuses. `queued`/`running` had no bound at all, so a single
  // long-lived execution run gated every later fire. Measured on routine
  // 4756349d: BLO-24323's run was live ~16h47m with `scheduledRetry: null` --
  // so the park horizon never applied -- and suppressed three consecutive
  // scheduled fires, stretching a ~6h cadence to 12h/6h/24h/18h gaps.
  const STALE_RUN_AGE_MS = 7 * 60 * 60 * 1000;

  for (const runStatus of ["running", "queued"] as const) {
    it(`fires when the only live execution issue has been ${runStatus} past the run-age horizon`, async () => {
      const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

      await db
        .update(routines)
        .set({ concurrencyPolicy: "skip_if_active" })
        .where(eq(routines.id, routine.id));

      const stale = await seedGatingExecutionIssue({
        companyId,
        agentId,
        routine,
        issueSvc,
        runStatus,
        runStartedAt: new Date(Date.now() - STALE_RUN_AGE_MS),
        updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      });

      resetRoutineDispatchMetrics();
      const run = await svc.runRoutine(routine.id, { source: "schedule" });

      expect(run.status).toBe("issue_created");
      expect(run.linkedIssueId).not.toBe(stale.issue.id);
      // A stale run and a quota park are different causes, so they must not
      // land on the same label -- an operator has to be able to tell a stalled
      // execution from a provider-quota park.
      expect(getRoutineDispatchMetric("routine_dispatch_bypassed_stale_execution_issue")).toBe(1);
      expect(getRoutineDispatchMetric("routine_dispatch_bypassed_parked_execution_issue")).toBe(0);
    });

    // The guard on the bypass: normal overlapping work must still be gated, or
    // this fix would turn skip_if_active into always_enqueue.
    it(`still skips when the ${runStatus} execution run is inside the run-age horizon`, async () => {
      const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

      await db
        .update(routines)
        .set({ concurrencyPolicy: "skip_if_active" })
        .where(eq(routines.id, routine.id));

      const live = await seedGatingExecutionIssue({
        companyId,
        agentId,
        routine,
        issueSvc,
        runStatus,
        runStartedAt: new Date(Date.now() - 5 * 60 * 1000),
        updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      });

      resetRoutineDispatchMetrics();
      const run = await svc.runRoutine(routine.id, { source: "schedule" });

      expect(run.status).toBe("skipped");
      expect(run.linkedIssueId).toBe(live.issue.id);
      expect(getRoutineDispatchMetric("routine_dispatch_bypassed_stale_execution_issue")).toBe(0);
    });
  }

  // BLO-31996: a fire whose run dies is retried, and each retry is a fresh
  // heartbeat_runs row whose age clock restarts at zero. So the run-age horizon
  // above -- which bounds ONE run -- never accumulates across the fire, and a
  // fire that keeps dying holds the dispatch lock indefinitely in 6h increments
  // while taking no measurement at all.
  //
  // Measured on routine d379fbc5 (6h cadence) for the 2026-09-05T00:23Z fire
  // BLO-31881, whose runs were:
  //   run 1  created 00:23:33  started 04:03:51  failed 04:06:06  job_failed
  //   run 2  created 04:07:19  started 07:57:59  failed 08:13:01  process_lost
  //   run 3  created 08:13:10  started 11:10:45  succeeded 11:24:53
  // At the 06:23Z fire, run 2 was `queued` with `startedAt` still null, so it
  // aged from its own `createdAt` of 04:07 -- 2.3h, comfortably inside the
  // run-age horizon -- and the successor fire was `coalesced` into a run that
  // had not started and would die. One fire held the lock ~11h on a 6h cadence,
  // which is the two-interval blind window this issue exists to close.
  //
  // The fixture is that exact shape: an old fire whose current run is young.
  const STALE_FIRE_AGE_MS = 11 * 60 * 60 * 1000;
  const YOUNG_RETRY_AGE_MS = 2.3 * 60 * 60 * 1000;
  const SUPERSEDE_WARN =
    "cancelled routine execution issue whose fire outlived its cadence so the successor fire can dispatch";

  it("fires when the execution issue's FIRE outlived its cadence even though its retry run is young", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "coalesce_if_active" })
      .where(eq(routines.id, routine.id));

    const wedged = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      // `queued` with a null startedAt is what a retry that has not begun looks
      // like -- nothing is running, so nothing is protected by coalescing.
      runStatus: "queued",
      runStartedAt: new Date(Date.now() - YOUNG_RETRY_AGE_MS),
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
    });

    resetRoutineDispatchMetrics();
    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    // Before the fire-age bound this was `coalesced` and created no issue --
    // the measurement the routine exists to take was simply never made.
    expect(run.status).toBe("issue_created");
    expect(run.linkedIssueId).not.toBe(wedged.issue.id);
    // A stale FIRE and a stale RUN are different operational problems: one run
    // stalling means an execution overran, a stale fire means the fire kept
    // restarting and the routine has been silently disabled for two intervals.
    expect(getRoutineDispatchMetric("routine_dispatch_bypassed_stale_fire_execution_issue")).toBe(1);
    expect(getRoutineDispatchMetric("routine_dispatch_bypassed_stale_execution_issue")).toBe(0);
    expect(getRoutineDispatchMetric("routine_dispatch_bypassed_parked_execution_issue")).toBe(0);
  });

  // The guard that keeps this from becoming always_enqueue: an old fire whose
  // run is genuinely RUNNING is real in-flight work and must still gate. The
  // measured wedge fails this waiver exactly as it should, because its holding
  // run was `queued` with a null startedAt.
  it("still gates an old fire whose run has actually started and is inside the run-age horizon", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "skip_if_active" })
      .where(eq(routines.id, routine.id));

    const live = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "running",
      runStartedAt: new Date(Date.now() - 5 * 60 * 1000),
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
    });

    resetRoutineDispatchMetrics();
    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.status).toBe("skipped");
    expect(run.linkedIssueId).toBe(live.issue.id);
    expect(getRoutineDispatchMetric("routine_dispatch_bypassed_stale_fire_execution_issue")).toBe(0);
  });

  // The other half of the guard: a young fire gates normally, so the new bound
  // only ever engages once the fire has outlived the cadence it belongs to.
  it("still gates a young fire whose run has not started", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "coalesce_if_active" })
      .where(eq(routines.id, routine.id));

    const live = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "queued",
      runStartedAt: new Date(Date.now() - 5 * 60 * 1000),
      issueCreatedAt: new Date(Date.now() - 10 * 60 * 1000),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
    });

    resetRoutineDispatchMetrics();
    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.status).toBe("coalesced");
    expect(run.linkedIssueId).toBe(live.issue.id);
    expect(getRoutineDispatchMetric("routine_dispatch_bypassed_stale_fire_execution_issue")).toBe(0);
  });

  // Aging a fire out of the GATE is only half the fix. A merely-bypassed row is
  // not disposed of, so the fire creates a SECOND open routine-execution row
  // beside it -- silently, because `issueSvc.create` leaves `execution_run_id`
  // null and `issues_open_routine_execution_uq` is partial on that column being
  // non-null, so the INSERT is outside the index and cannot conflict. The 23505
  // lands later, on the successor's checkout, where `executionRunId` is first
  // bound. The predecessor must be disposed of, not ignored. `cancelled` is
  // correct for a superseded point-in-time probe: terminal (so the index frees),
  // honest (no measurement was taken), and it does not create the BLO-27553
  // zero-wake-path strand that `blocked` does.
  it("cancels the superseded fire rather than erroring or stranding it, when the row holds an execution run", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "coalesce_if_active" })
      .where(eq(routines.id, routine.id));

    const wedged = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "queued",
      runStartedAt: new Date(Date.now() - YOUNG_RETRY_AGE_MS),
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      // Binds execution_run_id, putting the row inside the partial unique index.
      bindExecutionRun: true,
    });
    const { trigger } = await svc.createTrigger(routine.id, {
      kind: "schedule",
      cronExpression: "0 6 * * *",
      timezone: "UTC",
    }, {});
    await db.update(routineRuns).set({ triggerId: trigger.id }).where(eq(routineRuns.id, wedged.issue.originRunId!));

    resetRoutineDispatchMetrics();
    const warnSpy = vi.spyOn(logger, "warn");
    let run: Awaited<ReturnType<typeof svc.runRoutine>>;
    let supersedeWarns: unknown[][];
    try {
      // Manual, so the successor does not overwrite the predecessor's trigger result.
      run = await svc.runRoutine(routine.id, { source: "manual" });
    } finally {
      // Read before restoring: `mockRestore` also clears `mock.calls`.
      supersedeWarns = warnSpy.mock.calls.filter((call) => (call as unknown[]).includes(SUPERSEDE_WARN));
      warnSpy.mockRestore();
    }

    expect(run.status).toBe("issue_created");
    expect(run.linkedIssueId).not.toBe(wedged.issue.id);
    expect(getRoutineDispatchMetric("routine_dispatch_superseded_stale_execution_issue")).toBe(1);
    expect(supersedeWarns).toHaveLength(1);
    expect(supersedeWarns[0][0]).toMatchObject({ issueId: wedged.issue.id });

    const [predecessor] = await db.select().from(issues).where(eq(issues.id, wedged.issue.id));
    // Terminal, and specifically NOT `blocked` -- a routine-execution row parked
    // `blocked` with no blocker edge is unwakeable (BLO-27553), which is how the
    // strands in this routine's history were produced.
    expect(predecessor.status).toBe("cancelled");
    expect(predecessor.cancelledAt).not.toBeNull();

    const [fire] = await db.select().from(routineRuns).where(eq(routineRuns.id, wedged.issue.originRunId!));
    expect(fire).toMatchObject({ status: "failed", failureReason: "Execution issue moved to cancelled" });
    expect(fire.completedAt).not.toBeNull();
    const [triggerRow] = await db.select().from(routineTriggers).where(eq(routineTriggers.id, trigger.id));
    expect(triggerRow.lastResult).toBe("Execution issue cancelled");
  });

  it.each([
    { outcome: "persisted", persisted: true, reconciles: true, receipts: 1 },
    { outcome: "rolled back", persisted: false, reconciles: true, receipts: 0 },
    { outcome: "persisted but cannot be reconciled", persisted: true, reconciles: false, receipts: 0 },
  ])("attests a supersede only if it can: $outcome, when COMMIT reports an error", async ({ persisted, reconciles, receipts }) => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();
    const wedged = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "queued",
      runStartedAt: new Date(Date.now() - YOUNG_RETRY_AGE_MS),
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      bindExecutionRun: true,
    });

    resetRoutineDispatchMetrics();
    const warnSpy = vi.spyOn(logger, "warn");
    const transaction = db.transaction.bind(db);
    // The first transaction of a fire is the dispatch one.
    const transactionSpy = vi.spyOn(db, "transaction").mockImplementationOnce(async (work) => {
      await transaction(async (tx) => {
        await work(tx);
        if (!persisted) throw new Error("commit failed");
      });
      throw new Error("commit failed");
    });
    const errorSpy = vi.spyOn(logger, "error");
    const insert = db.insert.bind(db);
    // Outside the dispatch transaction, only the reconcile writes a run row through `db`.
    const insertSpy = vi.spyOn(db, "insert").mockImplementation(((table: Parameters<typeof db.insert>[0]) => {
      if (!reconciles && table === routineRuns) throw new Error("reconcile failed");
      return insert(table);
    }) as typeof db.insert);
    let supersedeWarns: unknown[][];
    let reconcileErrors: unknown[][];
    try {
      await expect(svc.runRoutine(routine.id, { source: "schedule" })).rejects.toThrow("commit failed");
    } finally {
      supersedeWarns = warnSpy.mock.calls.filter((call) => (call as unknown[]).includes(SUPERSEDE_WARN));
      reconcileErrors = errorSpy.mock.calls.filter((call) =>
        (call as unknown[]).includes("failed to reconcile rolled-back routine dispatch"));
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      insertSpy.mockRestore();
      transactionSpy.mockRestore();
    }

    expect(reconcileErrors).toHaveLength(reconciles ? 0 : 1);
    if (!reconciles) expect(reconcileErrors[0][0]).toMatchObject({ supersededIssueIds: [wedged.issue.id] });
    // The run row moves with the cancel, so it is terminal whether or not the receipts got written.
    const [fire] = await db.select().from(routineRuns).where(eq(routineRuns.id, wedged.issue.originRunId!));
    expect(fire.status).toBe(persisted ? "failed" : "issue_created");
    expect(fire.completedAt !== null).toBe(persisted);

    const [predecessor] = await db.select().from(issues).where(eq(issues.id, wedged.issue.id));
    expect(predecessor.status === "cancelled").toBe(persisted);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, wedged.issue.id))).toHaveLength(receipts);
    expect(
      await db.select().from(activityLog)
        .where(and(eq(activityLog.action, "issue.cancelled"), eq(activityLog.entityId, wedged.issue.id))),
    ).toHaveLength(receipts);
    expect(getRoutineDispatchMetric("routine_dispatch_superseded_stale_execution_issue")).toBe(receipts);
    expect(supersedeWarns).toHaveLength(receipts);
  });

  // AC2 of BLO-31996, stated in its own terms: no routine-execution issue is
  // left `blocked` with `blockedBy: []`. That is the exact state the platform
  // recovery path left BLO-31881's dead fire in, and per BLO-27553 it has no
  // wake path at all -- the heartbeat skips `blocked`, so nothing could ever
  // select it again. `blocked` is an open status, so the supersede sweeps it:
  // every subsequent fire is self-healing for this shape, which is what makes
  // the guarantee durable rather than a one-time cleanup.
  it("retires a predecessor already stranded `blocked` with no blocker edge", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "coalesce_if_active" })
      .where(eq(routines.id, routine.id));

    const stranded = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "queued",
      runStartedAt: new Date(Date.now() - YOUNG_RETRY_AGE_MS),
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      bindExecutionRun: true,
    });
    // Exactly what the recovery path produced on BLO-31881: `blocked`, and no
    // blocker edge to ever resolve.
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, stranded.issue.id));
    await db
      .update(routineRuns)
      .set({ status: "completed" })
      .where(eq(routineRuns.id, stranded.issue.originRunId!));

    resetRoutineDispatchMetrics();
    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.status).toBe("issue_created");

    const [predecessor] = await db.select().from(issues).where(eq(issues.id, stranded.issue.id));
    expect(predecessor.status).toBe("cancelled");
    expect(getRoutineDispatchMetric("routine_dispatch_superseded_stale_execution_issue")).toBe(1);

    // The explanatory comment is written inside a savepoint the supersede rolls
    // back on failure, so a broken comment no longer fails the dispatch -- which
    // means nothing else here would notice it silently vanishing. Assert it
    // lands. The first version of this code passed the `routine_runs` id as the
    // comment's `runId`, violating the `heartbeat_runs` FK on every supersede
    // that actually fired; only a DB-backed assertion catches that class.
    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, stranded.issue.id));
    expect(comments).toHaveLength(1);
    expect(comments[0].body).toContain("outlived its own cadence");
    expect(comments[0].createdByRunId).toBeNull();

    // An outcome the fire already recorded is not rewritten by the supersede.
    const [fire] = await db.select().from(routineRuns).where(eq(routineRuns.id, stranded.issue.originRunId!));
    expect(fire).toMatchObject({ status: "completed", failureReason: null });
  });

  it.each([
    { label: "is not a routine run id", rewrite: () => "not-a-uuid", fireStatus: "issue_created" },
    { label: "is a padded routine run id", rewrite: (id: string) => `  ${id}\n`, fireStatus: "failed" },
  ])("supersedes a predecessor whose originRunId $label", async ({ rewrite, fireStatus }) => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();
    const wedged = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "queued",
      runStartedAt: new Date(Date.now() - YOUNG_RETRY_AGE_MS),
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      bindExecutionRun: true,
    });
    // `originRunId` is free text: casting either value to uuid as stored would abort the dispatch transaction.
    const fireRunId = wedged.issue.originRunId!;
    await db.update(issues).set({ originRunId: rewrite(fireRunId) }).where(eq(issues.id, wedged.issue.id));

    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.status).toBe("issue_created");
    const [predecessor] = await db.select().from(issues).where(eq(issues.id, wedged.issue.id));
    expect(predecessor.status).toBe("cancelled");
    const [fire] = await db.select().from(routineRuns).where(eq(routineRuns.id, fireRunId));
    expect(fire.status).toBe(fireStatus);
  });

  // `originRunId` is free text: binding it to a uuid column as stored throws.
  it.each([
    { label: "is not a routine run id", rewrite: () => "not-a-uuid", coalescedInto: null, synced: "issue_created" },
    { label: "is a padded routine run id", rewrite: (id: string) => `  ${id}\n`, coalescedInto: "fire", synced: "completed" },
  ])("coalesces onto and syncs an execution issue whose originRunId $label", async ({ rewrite, coalescedInto, synced }) => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();
    const held = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "running",
      updatedAt: new Date(),
      bindExecutionRun: true,
    });
    const fireRunId = held.issue.originRunId!;
    await db.update(issues).set({ originRunId: rewrite(fireRunId) }).where(eq(issues.id, held.issue.id));

    const run = await svc.runRoutine(routine.id, { source: "schedule" });
    expect(run).toMatchObject({
      status: "coalesced",
      linkedIssueId: held.issue.id,
      coalescedIntoRunId: coalescedInto && fireRunId,
    });

    await db.update(issues).set({ status: "done" }).where(eq(issues.id, held.issue.id));
    await svc.syncRunStatusForIssue(held.issue.id);
    const [fire] = await db.select().from(routineRuns).where(eq(routineRuns.id, fireRunId));
    expect(fire.status).toBe(synced);
  });

  // The dangerous path for the supersede: `always_enqueue` leaves
  // `gatesOnActiveIssue` false, so dispatch reaches the supersede with a live
  // `activeIssue` still in hand. The fire-age filter alone does NOT protect it
  // -- a legitimately long-running fire is old by definition -- so without the
  // explicit `!activeIssue` guard this would cancel a genuinely running
  // execution out from under its own run.
  it("does not cancel a running execution issue on the always_enqueue path, where nothing gates", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "always_enqueue" })
      .where(eq(routines.id, routine.id));

    const running = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      // Genuinely in flight: started two minutes ago...
      runStatus: "running",
      runStartedAt: new Date(Date.now() - 2 * 60 * 1000),
      // ...but the fire itself is older than the horizon, which is exactly the
      // shape a long-running execution has.
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      bindExecutionRun: true,
    });

    resetRoutineDispatchMetrics();
    await svc.runRoutine(routine.id, { source: "schedule" });

    const [predecessor] = await db.select().from(issues).where(eq(issues.id, running.issue.id));
    expect(predecessor.status).not.toBe("cancelled");
    expect(predecessor.cancelledAt).toBeNull();
    expect(getRoutineDispatchMetric("routine_dispatch_superseded_stale_execution_issue")).toBe(0);
  });

  // Ally review, BLO-31996: the `!activeIssue` guard is a snapshot the gate
  // took, and the supersede then cancelled without re-reading `heartbeat_runs`.
  // A heartbeat checking the row out inside that window had its execution
  // cancelled out from under it. No other case here can catch it -- every one
  // of them holds the run status still for the whole dispatch, so the snapshot
  // is never wrong.
  //
  // The interleaving is forced rather than hoped for. A second connection opens
  // a transaction, writes the issue row (taking its lock) and flips the run
  // live, then holds. The gate reads committed data, so it still sees the old
  // stalled run and emits its bypass warning -- which is the one hook that
  // lands between the liveness read and the supersede, and is where the held
  // transaction is released. The supersede's `for update` then BLOCKS on that
  // lock, so it cannot win the race by luck: it resumes only after the
  // checkout-shaped write commits, and its liveness read is a fresh statement
  // snapshot taken while it holds the row.
  it("does not cancel a stale predecessor whose run goes live between the liveness read and the supersede", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    const stalled = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      // Live status, but the run phase is older than the 6h run-age horizon, so
      // the gate bypasses it and the supersede would retire it. That shape is
      // required: the bypass scan inner-joins on live run statuses, so a
      // terminal run produces no warning and there would be no hook.
      runStatus: "running",
      runStartedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      bindExecutionRun: true,
    });

    let lockHeld!: () => void;
    let releaseLock!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      lockHeld = resolve;
    });
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    const racingCheckout = db.transaction(async (tx) => {
      // The write a real checkout makes, which is why locking the issue row is
      // the right thing for the supersede to serialise on.
      await tx
        .update(issues)
        .set({ executionLockedAt: new Date() })
        .where(eq(issues.id, stalled.issue.id));
      await tx
        .update(heartbeatRuns)
        .set({ status: "running", startedAt: new Date() })
        .where(eq(heartbeatRuns.id, stalled.heartbeatRunId));
      lockHeld();
      await lockReleased;
    });
    await lockTaken;

    let raced = false;
    const logWarn = logger.warn.bind(logger);
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(((...args: unknown[]) => {
      if (!raced && args.some((arg) => typeof arg === "string" && arg.includes("bypassing"))) {
        raced = true;
        releaseLock();
      }
      return (logWarn as (...rest: unknown[]) => unknown)(...args);
    }) as never);
    // Safety valve: if the bypass warning never fires the supersede would block
    // on the held lock forever. `raced` is asserted below so releasing here
    // fails the test rather than passing it quietly.
    const valve = setTimeout(() => releaseLock(), 10_000);

    try {
      resetRoutineDispatchMetrics();
      await svc.runRoutine(routine.id, { source: "schedule" });
    } finally {
      clearTimeout(valve);
      releaseLock();
      warnSpy.mockRestore();
      await racingCheckout;
    }

    expect(raced).toBe(true);
    const [predecessor] = await db.select().from(issues).where(eq(issues.id, stalled.issue.id));
    expect(predecessor.status).not.toBe("cancelled");
    expect(predecessor.cancelledAt).toBeNull();
    expect(getRoutineDispatchMetric("routine_dispatch_superseded_stale_execution_issue")).toBe(0);
  });

  // Ally review, BLO-31996 -- regression test for the clock-divergence defect,
  // and for the reason it was invisible to an otherwise green suite.
  //
  // Every other dispatch case here calls `runRoutine(..., { source: "schedule" })`,
  // which passes `trigger: null` and no `triggeredAtOverride`. So `triggeredAt`
  // equals wall clock and the horizon is always the flat fallback -- neither
  // production input to the new code is exercised at all. This case drives
  // `tickScheduledTriggers`, which supplies BOTH: a real schedule trigger (so
  // the horizon is derived from the cron) and a historical `nextRunAt` as
  // `triggeredAtOverride` (so `triggeredAt` is a past cron tick, not now).
  //
  // The original bug: the gate measured fire age from wall clock while the
  // supersede measured it from `triggeredAt`, making the cancel set a strict
  // subset of the bypass set. A predecessor whose `createdAt` fell BETWEEN the
  // two cutoffs was bypassed by the gate but not cancelled, so the successor's
  // INSERT hit `issues_open_routine_execution_uq`, the catch re-ran the gate,
  // still found nothing live, and rethrew -- the run erroring with no
  // measurement taken, strictly worse than the wedge it replaced. Catch-up
  // after a stall is precisely when this fires, which is the scenario this
  // whole change exists to recover.
  //
  // Hourly cron => horizon 1h - 60s jitter = 59m. With the tick 3h in the past:
  //   buggy supersede cutoff = triggeredAt - 59m = now - 3h59m
  //   gate (and fixed) cutoff = now - 59m
  // A predecessor created 2h ago sits inside that window: older than the gate
  // cutoff (so bypassed), younger than the buggy supersede cutoff (so NOT
  // cancelled under the old code).
  it("supersedes a predecessor when the fire is dispatched from a historical cron tick, not wall clock", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "coalesce_if_active" })
      .where(eq(routines.id, routine.id));

    const { trigger } = await svc.createTrigger(routine.id, {
      kind: "schedule",
      cronExpression: "0 * * * *",
      timezone: "UTC",
    }, {});

    const wedged = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "queued",
      runStartedAt: new Date(Date.now() - 10 * 60 * 1000),
      issueCreatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      bindExecutionRun: true,
    });

    // A tick three hours in the past becomes `triggeredAtOverride`, so
    // `triggeredAt !== now` exactly as it is in a real catch-up burst.
    await db
      .update(routineTriggers)
      .set({ nextRunAt: new Date(Date.now() - 3 * 60 * 60 * 1000) })
      .where(eq(routineTriggers.id, trigger.id));

    resetRoutineDispatchMetrics();
    await svc.tickScheduledTriggers(new Date());

    // Under the divergent clocks this row survived, and dispatch created a
    // silent duplicate open execution row beside it rather than a fire the
    // predecessor blocked -- the INSERT carries no execution run, so it is
    // outside the unique index and does not conflict.
    const [predecessor] = await db.select().from(issues).where(eq(issues.id, wedged.issue.id));
    expect(predecessor.status).toBe("cancelled");
    expect(getRoutineDispatchMetric("routine_dispatch_superseded_stale_execution_issue")).toBe(1);

    const runs = await db.select().from(routineRuns).where(eq(routineRuns.routineId, routine.id));
    expect(runs.some((run) => run.status === "issue_created")).toBe(true);
    // The failure mode is an errored run, so assert no run but the superseded
    // predecessor recorded a failure, rather than only that the happy row exists.
    expect(runs.filter((run) => run.status === "failed").map((run) => run.id)).toEqual([wedged.issue.originRunId]);
  });

  // Ally review, BLO-31996: the third supersede protection, and the one that is
  // NOT stored outside `issues`. `SUPERSEDE_PROTECTED_STATUSES` refuses to
  // cancel an `in_review` row because it is waiting on a reviewer, an approval
  // or a pending interaction -- none of which are heartbeat runs, so both of
  // the gate's join arms miss it. Before the gate carried a matching status arm
  // this row was bypassed and refused at once: the fire proceeded and left a
  // second open execution row beside a predecessor nothing would ever cancel.
  // Unlike the two cases below it needs no row in another table, which is
  // precisely why it was the arm left out of the shared set.
  it("does not supersede a stale predecessor parked in_review, and gates the fire on it", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "coalesce_if_active" })
      .where(eq(routines.id, routine.id));

    const reviewParked = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "queued",
      runStartedAt: new Date(Date.now() - YOUNG_RETRY_AGE_MS),
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      bindExecutionRun: true,
    });

    // No blocker edge and no recovery action: the status is the ONLY protection
    // in play, so the other two arms cannot carry this test.
    await db
      .update(issues)
      .set({ status: "in_review" })
      .where(eq(issues.id, reviewParked.issue.id));

    resetRoutineDispatchMetrics();
    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    // The row the supersede refused to cancel must read as live to the gate, so
    // the fire coalesces onto it instead of creating a duplicate open row.
    expect(run.status).toBe("coalesced");
    expect(run.linkedIssueId).toBe(reviewParked.issue.id);
    const [predecessor] = await db.select().from(issues).where(eq(issues.id, reviewParked.issue.id));
    expect(predecessor.status).toBe("in_review");
    expect(predecessor.cancelledAt).toBeNull();
    expect(getRoutineDispatchMetric("routine_dispatch_superseded_stale_execution_issue")).toBe(0);
  });

  // Ally review, BLO-31996: the supersede predicate must not reach a row that
  // has its own wake path. A `blocked` row with a GENUINE unresolved blocker
  // edge is dependency-parked, not wedged -- it self-drains when the blocker
  // closes -- so cancelling it would be a behaviour change in the unsafe
  // direction. Contrast with the edge-less `blocked` row above, which has no
  // wake path at all (BLO-27553) and is exactly what this change retires.
  it("does not supersede a stale predecessor that has a genuine unresolved blocker edge", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "coalesce_if_active" })
      .where(eq(routines.id, routine.id));

    const dependencyParked = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "queued",
      runStartedAt: new Date(Date.now() - YOUNG_RETRY_AGE_MS),
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      bindExecutionRun: true,
    });

    const blocker = await issueSvc.create(companyId, {
      title: "Real blocker",
      assigneeAgentId: agentId,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blocker.id,
      relatedIssueId: dependencyParked.issue.id,
      type: "blocks",
    });
    await db
      .update(issues)
      .set({ status: "blocked" })
      .where(eq(issues.id, dependencyParked.issue.id));

    resetRoutineDispatchMetrics();
    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    // The row the supersede refused to cancel must read as live to the gate, so
    // the fire coalesces onto it instead of creating a duplicate open row.
    expect(run.status).toBe("coalesced");
    expect(run.linkedIssueId).toBe(dependencyParked.issue.id);
    const [predecessor] = await db.select().from(issues).where(eq(issues.id, dependencyParked.issue.id));
    expect(predecessor.status).toBe("blocked");
    expect(predecessor.cancelledAt).toBeNull();
    expect(getRoutineDispatchMetric("routine_dispatch_superseded_stale_execution_issue")).toBe(0);
  });

  // Ally review, BLO-31996: the same protected predecessor on the production
  // row shape, `executionRunId` null (the seed helper's default). The supersede
  // never cancels an unbound row, so the gate is the only thing between it and a
  // second open execution row -- and the INSERT is outside the unique index, so
  // nothing fails loudly. Every protected-arm case above binds the run, which is
  // how the gate's inherited `executionRunId IS NOT NULL` scope went unnoticed.
  it("gates the fire on a protected stale predecessor whose execution run is not bound", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "coalesce_if_active" })
      .where(eq(routines.id, routine.id));

    const dependencyParked = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "queued",
      runStartedAt: new Date(Date.now() - YOUNG_RETRY_AGE_MS),
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
    });

    const blocker = await issueSvc.create(companyId, {
      title: "Real blocker",
      assigneeAgentId: agentId,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blocker.id,
      relatedIssueId: dependencyParked.issue.id,
      type: "blocks",
    });
    await db
      .update(issues)
      .set({ status: "blocked" })
      .where(eq(issues.id, dependencyParked.issue.id));

    resetRoutineDispatchMetrics();
    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.status).toBe("coalesced");
    expect(run.linkedIssueId).toBe(dependencyParked.issue.id);
    const [predecessor] = await db.select().from(issues).where(eq(issues.id, dependencyParked.issue.id));
    expect(predecessor.status).toBe("blocked");
    expect(predecessor.executionRunId).toBeNull();
    expect(getRoutineDispatchMetric("routine_dispatch_superseded_stale_execution_issue")).toBe(0);
  });

  // Ally review, BLO-31996: a live recovery action is a wake path stored in
  // `issue_recovery_actions`, not `issue_relations`, so the blocker-edge check
  // alone would still let the supersede cancel its source row.
  it("does not supersede a stale predecessor that has an active recovery action", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "coalesce_if_active" })
      .where(eq(routines.id, routine.id));

    const dependencyParked = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "queued",
      runStartedAt: new Date(Date.now() - YOUNG_RETRY_AGE_MS),
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      bindExecutionRun: true,
    });

    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: dependencyParked.issue.id,
      kind: "stranded_assigned_issue",
      status: "active",
      cause: "test",
      fingerprint: randomUUID(),
      nextAction: "wait",
    });
    await db
      .update(issues)
      .set({ status: "blocked" })
      .where(eq(issues.id, dependencyParked.issue.id));

    resetRoutineDispatchMetrics();
    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    // The row the supersede refused to cancel must read as live to the gate, so
    // the fire coalesces onto it instead of creating a duplicate open row.
    expect(run.status).toBe("coalesced");
    expect(run.linkedIssueId).toBe(dependencyParked.issue.id);
    const [predecessor] = await db.select().from(issues).where(eq(issues.id, dependencyParked.issue.id));
    expect(predecessor.status).toBe("blocked");
    expect(predecessor.cancelledAt).toBeNull();
    expect(getRoutineDispatchMetric("routine_dispatch_superseded_stale_execution_issue")).toBe(0);
    const [recoveryAction] = await db
      .select({ status: issueRecoveryActions.status })
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, dependencyParked.issue.id));
    expect(recoveryAction.status).toBe("active");
  });

  // BLO-48716: an escalated recovery action past its horizon wakes nobody, so it
  // must stop protecting its source once a fire-age horizon has passed since its
  // `timeoutAt`. Before the fix it gated `skip_if_active` until someone closed
  // the row by hand (BLO-47801 ~39h; BLO-48616, unbound, `blocked`, no edge).
  for (const bindExecutionRun of [true, false]) {
    it(`fires past an escalated recovery action whose horizon has expired (bound run: ${bindExecutionRun})`, async () => {
      const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();
      const held = await seedGatingExecutionIssue({
        companyId,
        agentId,
        routine,
        issueSvc,
        runStatus: "succeeded",
        runStartedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
        issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
        updatedAt: new Date("2026-03-20T12:01:00.000Z"),
        bindExecutionRun,
      });
      await db.insert(issueRecoveryActions).values({
        companyId,
        sourceIssueId: held.issue.id,
        kind: "missing_disposition",
        status: "escalated",
        cause: "successful_run_missing_state",
        fingerprint: randomUUID(),
        nextAction: "wait",
        timeoutAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      });
      await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, held.issue.id));

      const run = await svc.runRoutine(routine.id, { source: "schedule" });

      expect(run.status).toBe("issue_created");
      expect(run.linkedIssueId).not.toBe(held.issue.id);
      const [predecessor] = await db.select().from(issues).where(eq(issues.id, held.issue.id));
      // A bound row is retired by the supersede; an unbound one cannot block the
      // successor's INSERT and is left to its recovery owner.
      expect(predecessor.status).toBe(bindExecutionRun ? "cancelled" : "blocked");
    });
  }

  // Ally review: with no `timeoutAt`, the fallback anchor must be immutable.
  // The recovery sweep rewrites `updatedAt` on every pass, so a fresh
  // `updatedAt` on an old action must not keep it protecting forever.
  it("fires past an escalated recovery action with no timeoutAt and a sweep-fresh updatedAt", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();
    const held = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "succeeded",
      runStartedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      bindExecutionRun: true,
    });
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: held.issue.id,
      kind: "missing_disposition",
      status: "escalated",
      cause: "successful_run_missing_state",
      fingerprint: randomUUID(),
      nextAction: "wait",
      timeoutAt: null,
      createdAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date(),
    });
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, held.issue.id));

    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.status).toBe("issue_created");
    expect(run.linkedIssueId).not.toBe(held.issue.id);
  });

  it("still gates on an escalated recovery action inside its horizon", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();
    const held = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "succeeded",
      runStartedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      bindExecutionRun: true,
    });
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: held.issue.id,
      kind: "missing_disposition",
      status: "escalated",
      cause: "successful_run_missing_state",
      fingerprint: randomUUID(),
      nextAction: "wait",
      timeoutAt: new Date(Date.now() - 60 * 1000),
    });
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, held.issue.id));

    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.linkedIssueId).toBe(held.issue.id);
    const [predecessor] = await db.select().from(issues).where(eq(issues.id, held.issue.id));
    expect(predecessor.status).toBe("blocked");
  });

  // Ally review, BLO-31996: the recovery-action guard must also be decided after
  // the row lock. A recovery upsert never writes the `issues` row, so the issue
  // lock does not serialise it, and a `for update` that blocked on that lock
  // evaluated the guard under a snapshot taken before the upsert committed.
  // The lock is released only once Postgres reports a backend waiting on it,
  // which can only be the supersede's `for update`. Releasing from the gate's
  // bypass warning instead is too early: the racing COMMIT lands before the
  // `for update` starts, its snapshot already sees the action, and the test
  // passes without the fix.
  it("does not supersede a stale predecessor whose recovery action is created while the supersede is blocked on the row lock", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "coalesce_if_active" })
      .where(eq(routines.id, routine.id));

    const stranded = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "queued",
      runStartedAt: new Date(Date.now() - YOUNG_RETRY_AGE_MS),
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      bindExecutionRun: true,
    });
    await db
      .update(issues)
      .set({ status: "blocked" })
      .where(eq(issues.id, stranded.issue.id));

    let lockHeld!: () => void;
    let releaseLock!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      lockHeld = resolve;
    });
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    const racingTx = db.transaction(async (tx) => {
      await tx
        .update(issues)
        .set({ executionLockedAt: new Date() })
        .where(eq(issues.id, stranded.issue.id));
      await tx.insert(issueRecoveryActions).values({
        companyId,
        sourceIssueId: stranded.issue.id,
        kind: "stranded_assigned_issue",
        status: "active",
        cause: "test",
        fingerprint: randomUUID(),
        nextAction: "wait",
      });
      lockHeld();
      await lockReleased;
    });
    await lockTaken;

    resetRoutineDispatchMetrics();
    const dispatch = svc.runRoutine(routine.id, { source: "schedule" });
    let raced = false;
    let run!: Awaited<typeof dispatch>;
    try {
      // Safety valve: if the supersede never blocks, `raced` stays false and
      // the assertion below fails the test rather than passing it quietly.
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const waitingRows = await db.execute(sql<{ count: number }>`
          select count(*)::int as count
          from pg_stat_activity
          where datname = current_database()
            and pid <> pg_backend_pid()
            and wait_event_type = 'Lock'
        `);
        if ((Array.from(waitingRows)[0]?.count ?? 0) >= 1) {
          raced = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      releaseLock();
      await racingTx;
      run = await dispatch;
    }

    expect(raced).toBe(true);
    // The first gate's snapshot predates the recovery action, so what has to
    // find the protected row is the SECOND gate, which `dispatchRoutineRun`
    // runs after the supersede's row lock on a fresh statement snapshot. Not
    // the 23505 catch: that cannot fire on this path at all, because
    // `issueSvc.create` leaves `execution_run_id` null and the unique index is
    // partial on it being non-null. Without the second gate this run would
    // create a duplicate open execution row and report success.
    expect(run.status).toBe("coalesced");
    expect(run.linkedIssueId).toBe(stranded.issue.id);
    const [predecessor] = await db.select().from(issues).where(eq(issues.id, stranded.issue.id));
    expect(predecessor.status).toBe("blocked");
    expect(predecessor.cancelledAt).toBeNull();
    expect(getRoutineDispatchMetric("routine_dispatch_superseded_stale_execution_issue")).toBe(0);
    const [recoveryAction] = await db
      .select({ status: issueRecoveryActions.status })
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, stranded.issue.id));
    expect(recoveryAction.status).toBe("active");
  });

  // Ally review, BLO-31996: the activity row is the second supersede receipt,
  // and the first version left it in a bare try/catch inside the dispatch
  // transaction. That is not best-effort: a failed INSERT aborts the whole
  // transaction, so the cancellation UPDATE rolls back with it and dispatch
  // dies on the successor INSERT with 25P02 -- the wedge returns, reached from
  // the disposal path instead of the gate.
  //
  // The second version wrapped each receipt in `savepoint` / `rollback to
  // savepoint`, which is the textbook answer and still fails HERE: postgres.js
  // `begin` records the first failed query of the scope in `uncaughtError` and
  // rethrows it once the callback resolves, so the rolled-back statement still
  // aborts the transaction at commit. This case is what caught that -- the
  // failure it injects is a real SQL error on the dispatch executor, not a JS
  // rejection, which is the only shape that reaches the driver's bookkeeping.
  // The receipts are now written after the transaction commits, so a failed one
  // can only cost the receipt.
  it("keeps the cancellation and dispatches the successor when the supersede activity row cannot be written", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "coalesce_if_active" })
      .where(eq(routines.id, routine.id));

    const wedged = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "queued",
      runStartedAt: new Date(Date.now() - YOUNG_RETRY_AGE_MS),
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      bindExecutionRun: true,
    });

    const originalLogActivity = activityLogModule.logActivity;
    const logActivitySpy = vi
      .spyOn(activityLogModule, "logActivity")
      .mockImplementation(async (executor, input, options) => {
        if (input.action === "issue.cancelled" && input.details?.reason === "routine_execution_fire_superseded") {
          // Aborts the dispatch transaction the way a failed INSERT would.
          await executor.execute(sql`select 1 / 0`);
        }
        return originalLogActivity(executor, input, options);
      });

    try {
      resetRoutineDispatchMetrics();
      const run = await svc.runRoutine(routine.id, { source: "schedule" });

      expect(run.status).toBe("issue_created");
      expect(run.linkedIssueId).not.toBe(wedged.issue.id);
      expect(logActivitySpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.cancelled", entityId: wedged.issue.id }),
      );

      const [predecessor] = await db.select().from(issues).where(eq(issues.id, wedged.issue.id));
      expect(predecessor.status).toBe("cancelled");
      expect(predecessor.cancelledAt).not.toBeNull();

      // The on-row comment is written independently of the activity row, so the
      // broken activity row
      // does not take it down too.
      const comments = await db
        .select()
        .from(issueComments)
        .where(eq(issueComments.issueId, wedged.issue.id));
      expect(comments).toHaveLength(1);
      expect(comments[0].body).toContain("outlived its own cadence");

      // The failed receipt is the only thing that rolled back.
      const cancelledActivity = await db
        .select()
        .from(activityLog)
        .where(eq(activityLog.entityId, wedged.issue.id));
      expect(cancelledActivity.filter((row) => row.action === "issue.cancelled")).toHaveLength(0);

      // Counted after commit, so it attests a cancellation that persisted.
      expect(getRoutineDispatchMetric("routine_dispatch_superseded_stale_execution_issue")).toBe(1);
    } finally {
      logActivitySpy.mockRestore();
    }
  });

  // Ally review, BLO-31996: the cancellation log line, like the counter, is
  // process-local and does not roll back, so it must be emitted only after the
  // dispatch transaction commits. The injected failure is a real SQL error on
  // the dispatch transaction after the supersede: the successor's run cannot be
  // finalized, the catch's next statement raises 25P02, and the whole
  // transaction, cancellation included, rolls back. The trigger sits on
  // `routine_runs` because the successor issue INSERT runs on the service's own
  // pool, outside this transaction, so failing it would not roll anything back.
  it("does not log a supersede cancellation when the dispatch transaction rolls back", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "coalesce_if_active" })
      .where(eq(routines.id, routine.id));

    const wedged = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "queued",
      runStartedAt: new Date(Date.now() - YOUNG_RETRY_AGE_MS),
      issueCreatedAt: new Date(Date.now() - STALE_FIRE_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
      bindExecutionRun: true,
    });

    await db.execute(sql.raw(`
      create function fail_routine_run_issue_created() returns trigger language plpgsql as $$
      begin
        raise exception 'injected dispatch failure';
      end
      $$
    `));
    await db.execute(sql.raw(`
      create trigger fail_routine_run_issue_created
      before update on routine_runs
      for each row
      when (new.status = 'issue_created' and new.routine_id = '${routine.id}')
      execute function fail_routine_run_issue_created()
    `));

    resetRoutineDispatchMetrics();
    const warnSpy = vi.spyOn(logger, "warn");
    try {
      await expect(svc.runRoutine(routine.id, { source: "schedule" })).rejects.toThrow();

      const [predecessor] = await db.select().from(issues).where(eq(issues.id, wedged.issue.id));
      expect(predecessor.status).not.toBe("cancelled");
      expect(predecessor.cancelledAt).toBeNull();
      expect(getRoutineDispatchMetric("routine_dispatch_superseded_stale_execution_issue")).toBe(0);
      expect(warnSpy.mock.calls.filter((call) => (call as unknown[]).includes(SUPERSEDE_WARN))).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
      await db.execute(sql.raw("drop trigger if exists fail_routine_run_issue_created on routine_runs"));
      await db.execute(sql.raw("drop function if exists fail_routine_run_issue_created()"));
    }
  });

  // The run-age bound must not weaken the guarantee BLO-23379 established: a
  // bypassable row sorting ahead of a genuinely in-flight one must never let
  // dispatch fire alongside real work. Here the newer row is stale rather than
  // parked, exercising the same shadowing hazard through the new branch.
  it("does not let a stale execution issue shadow a recently started one", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "skip_if_active" })
      .where(eq(routines.id, routine.id));

    const running = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "running",
      runStartedAt: new Date(Date.now() - 5 * 60 * 1000),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
    });
    // Touched more recently, so it sorts ahead of the running issue.
    await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "running",
      runStartedAt: new Date(Date.now() - STALE_RUN_AGE_MS),
      updatedAt: new Date("2026-03-20T12:05:00.000Z"),
    });

    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.status).toBe("skipped");
    expect(run.linkedIssueId).toBe(running.issue.id);
  });

  // A run past the age horizon whose retry is imminent stays gating: the
  // scheduled_retry branch keeps its own rule, so the age bound must not leak
  // into it and start firing over work that is about to resume.
  it("still skips when an old run is parked on a scheduled_retry due within the horizon", async () => {
    const { agentId, companyId, issueSvc, routine, svc } = await seedFixture();

    await db
      .update(routines)
      .set({ concurrencyPolicy: "skip_if_active" })
      .where(eq(routines.id, routine.id));

    const retrying = await seedGatingExecutionIssue({
      companyId,
      agentId,
      routine,
      issueSvc,
      runStatus: "scheduled_retry",
      scheduledRetryAt: new Date(Date.now() + 5 * 60 * 1000),
      runStartedAt: new Date(Date.now() - STALE_RUN_AGE_MS),
      updatedAt: new Date("2026-03-20T12:01:00.000Z"),
    });

    resetRoutineDispatchMetrics();
    const run = await svc.runRoutine(routine.id, { source: "schedule" });

    expect(run.status).toBe("skipped");
    expect(run.linkedIssueId).toBe(retrying.issue.id);
    expect(getRoutineDispatchMetric("routine_dispatch_bypassed_stale_execution_issue")).toBe(0);
  });

  it("does not coalesce live routine runs with different resolved variables", async () => {
    const { companyId, agentId, projectId, svc } = await seedFixture();
    const variableRoutine = await svc.create(
      companyId,
      {
        projectId,
        goalId: null,
        parentIssueId: null,
        title: "pre-pr for {{branch}}",
        description: "Create a pre-PR from {{branch}}",
        assigneeAgentId: agentId,
        priority: "medium",
        status: "active",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        variables: [
          { name: "branch", label: null, type: "text", defaultValue: null, required: true, options: [] },
        ],
      },
      {},
    );

    const first = await svc.runRoutine(variableRoutine.id, {
      source: "manual",
      variables: { branch: "feature/a" },
    });
    const second = await svc.runRoutine(variableRoutine.id, {
      source: "manual",
      variables: { branch: "feature/b" },
    });

    expect(first.status).toBe("issue_created");
    expect(second.status).toBe("issue_created");
    expect(first.linkedIssueId).toBeTruthy();
    expect(second.linkedIssueId).toBeTruthy();
    expect(first.linkedIssueId).not.toBe(second.linkedIssueId);

    const routineIssues = await db
      .select({
        id: issues.id,
        title: issues.title,
        originFingerprint: issues.originFingerprint,
      })
      .from(issues)
      .where(eq(issues.originId, variableRoutine.id));

    expect(routineIssues).toHaveLength(2);
    expect(routineIssues.map((issue) => issue.title).sort()).toEqual([
      "pre-pr for feature/a",
      "pre-pr for feature/b",
    ]);
    expect(new Set(routineIssues.map((issue) => issue.originFingerprint)).size).toBe(2);
  });

  it("interpolates routine variables into the execution issue and stores resolved values", async () => {
    const { companyId, agentId, projectId, svc } = await seedFixture();
    const variableRoutine = await svc.create(
      companyId,
      {
        projectId,
        goalId: null,
        parentIssueId: null,
        title: "repo triage for {{repo}}",
        description: "Review {{repo}} for {{priority}} bugs",
        assigneeAgentId: agentId,
        priority: "medium",
        status: "active",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        variables: [
          { name: "repo", label: null, type: "text", defaultValue: null, required: true, options: [] },
          { name: "priority", label: null, type: "select", defaultValue: "high", required: true, options: ["high", "low"] },
        ],
      },
      {},
    );
    expect(variableRoutine.variables.map((variable) => variable.name)).toEqual(["repo", "priority"]);

    const run = await svc.runRoutine(variableRoutine.id, {
      source: "manual",
      variables: { repo: "paperclip" },
    });

    const storedIssue = await db
      .select({ title: issues.title, description: issues.description })
      .from(issues)
      .where(eq(issues.id, run.linkedIssueId!))
      .then((rows) => rows[0] ?? null);
    const storedRun = await db
      .select({ triggerPayload: routineRuns.triggerPayload })
      .from(routineRuns)
      .where(eq(routineRuns.id, run.id))
      .then((rows) => rows[0] ?? null);

    expect(storedIssue?.title).toBe("repo triage for paperclip");
    expect(storedIssue?.description).toBe("Review paperclip for high bugs");
    expect(storedRun?.triggerPayload).toEqual({
      variables: {
        repo: "paperclip",
        priority: "high",
      },
    });
  });

  it("infers capital-Date variables, preserves builtin date, and validates submitted date values", async () => {
    const { companyId, agentId, projectId, svc } = await seedFixture();
    const dateRoutine = await svc.create(
      companyId,
      {
        projectId,
        goalId: null,
        parentIssueId: null,
        title: "date check {{startDate}} on {{date}}",
        description: "Range {{startDate}} to {{endDate}}",
        assigneeAgentId: agentId,
        priority: "medium",
        status: "active",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
      },
      {},
    );

    expect(dateRoutine.variables).toEqual([
      { name: "startDate", label: null, type: "date", defaultValue: null, required: true, options: [] },
      { name: "endDate", label: null, type: "date", defaultValue: null, required: true, options: [] },
    ]);

    await expect(
      svc.runRoutine(dateRoutine.id, {
        source: "manual",
        variables: { startDate: "2024-02-30", endDate: "2024-03-01" },
      }),
    ).rejects.toThrow(/valid YYYY-MM-DD date/i);

    const run = await svc.runRoutine(dateRoutine.id, {
      source: "manual",
      variables: { startDate: "2024-02-29", endDate: "2024-03-01" },
    });

    const storedIssue = await db
      .select({ title: issues.title, description: issues.description })
      .from(issues)
      .where(eq(issues.id, run.linkedIssueId!))
      .then((rows) => rows[0] ?? null);
    const storedRun = await db
      .select({ triggerPayload: routineRuns.triggerPayload })
      .from(routineRuns)
      .where(eq(routineRuns.id, run.id))
      .then((rows) => rows[0] ?? null);

    expect(storedIssue?.title).toMatch(/^date check 2024-02-29 on \d{4}-\d{2}-\d{2}$/);
    expect(storedIssue?.description).toBe("Range 2024-02-29 to 2024-03-01");
    expect(storedRun?.triggerPayload).toEqual({
      variables: {
        startDate: "2024-02-29",
        endDate: "2024-03-01",
      },
    });
  });

  it("attaches the selected execution workspace to manually triggered routine issues", async () => {
    const { companyId, projectId, routine, svc } = await seedFixture();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db
      .update(projects)
      .set({
        executionWorkspacePolicy: {
          enabled: true,
          defaultMode: "shared_workspace",
          defaultProjectWorkspaceId: projectWorkspaceId,
        },
      })
      .where(eq(projects.id, projectId));
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      isPrimary: true,
      sharedWorkspaceKey: "routine-primary",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Routine worktree",
      status: "active",
      providerType: "git_worktree",
    });

    const run = await svc.runRoutine(routine.id, {
      source: "manual",
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "isolated_workspace" },
    });

    const storedIssue = await db
      .select({
        projectWorkspaceId: issues.projectWorkspaceId,
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
        executionWorkspaceSettings: issues.executionWorkspaceSettings,
      })
      .from(issues)
      .where(eq(issues.id, run.linkedIssueId!))
      .then((rows) => rows[0] ?? null);

    expect(storedIssue).toEqual({
      projectWorkspaceId,
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "isolated_workspace" },
    });
  });

  it("auto-populates workspaceBranch from a reused isolated workspace", async () => {
    const { companyId, agentId, projectId, svc } = await seedFixture();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db
      .update(projects)
      .set({
        executionWorkspacePolicy: {
          enabled: true,
          defaultMode: "shared_workspace",
          defaultProjectWorkspaceId: projectWorkspaceId,
        },
      })
      .where(eq(projects.id, projectId));
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      isPrimary: true,
      sharedWorkspaceKey: "routine-primary",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Routine worktree",
      status: "active",
      providerType: "git_worktree",
      branchName: "pap-1634-routine-branch",
    });

    const branchRoutine = await svc.create(
      companyId,
      {
        projectId,
        goalId: null,
        parentIssueId: null,
        title: "Review {{workspaceBranch}}",
        description: "Use branch {{workspaceBranch}}",
        assigneeAgentId: agentId,
        priority: "medium",
        status: "active",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        variables: [
          { name: "workspaceBranch", label: null, type: "text", defaultValue: null, required: true, options: [] },
        ],
      },
      {},
    );

    const run = await svc.runRoutine(branchRoutine.id, {
      source: "manual",
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "isolated_workspace" },
    });

    const storedIssue = await db
      .select({ title: issues.title, description: issues.description })
      .from(issues)
      .where(eq(issues.id, run.linkedIssueId!))
      .then((rows) => rows[0] ?? null);
    const storedRun = await db
      .select({ triggerPayload: routineRuns.triggerPayload })
      .from(routineRuns)
      .where(eq(routineRuns.id, run.id))
      .then((rows) => rows[0] ?? null);

    expect(storedIssue?.title).toBe("Review pap-1634-routine-branch");
    expect(storedIssue?.description).toBe("Use branch pap-1634-routine-branch");
    expect(storedRun?.triggerPayload).toEqual({
      variables: {
        workspaceBranch: "pap-1634-routine-branch",
      },
    });
  });

  it("runs draft routines with one-off agent and project overrides", async () => {
    const { companyId, agentId, projectId, svc } = await seedFixture();
    const draftRoutine = await svc.create(
      companyId,
      {
        projectId: null,
        goalId: null,
        parentIssueId: null,
        title: "draft dispatch",
        description: "Pick defaults at run time",
        assigneeAgentId: null,
        priority: "medium",
        status: "paused",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        variables: [],
      },
      {},
    );

    const run = await svc.runRoutine(draftRoutine.id, {
      source: "manual",
      projectId,
      assigneeAgentId: agentId,
    });

    expect(run.status).toBe("issue_created");
    expect(run.linkedIssueId).toBeTruthy();

    const storedIssue = await db
      .select({
        projectId: issues.projectId,
        assigneeAgentId: issues.assigneeAgentId,
      })
      .from(issues)
      .where(eq(issues.id, run.linkedIssueId!))
      .then((rows) => rows[0] ?? null);

    expect(storedIssue).toEqual({
      projectId,
      assigneeAgentId: agentId,
    });
  });

  it("rejects enabling automation for routines without a default agent", async () => {
    const { companyId, svc } = await seedFixture();
    const draftRoutine = await svc.create(
      companyId,
      {
        projectId: null,
        goalId: null,
        parentIssueId: null,
        title: "draft routine",
        description: null,
        assigneeAgentId: null,
        priority: "medium",
        status: "paused",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        variables: [],
      },
      {},
    );

    await expect(
      svc.update(draftRoutine.id, { status: "active" }, {}),
    ).rejects.toThrow(/default agent required/i);
  });

  it("blocks schedule triggers when required variables do not have defaults", async () => {
    const { companyId, agentId, projectId, svc } = await seedFixture();
    const variableRoutine = await svc.create(
      companyId,
      {
        projectId,
        goalId: null,
        parentIssueId: null,
        title: "repo triage",
        description: "Review {{repo}}",
        assigneeAgentId: agentId,
        priority: "medium",
        status: "active",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        variables: [
          { name: "repo", label: null, type: "text", defaultValue: null, required: true, options: [] },
        ],
      },
      {},
    );

    await expect(
      svc.createTrigger(variableRoutine.id, {
        kind: "schedule",
        enabled: true,
        label: "daily",
        cronExpression: "0 10 * * *",
        timezone: "UTC",
      }, {}),
    ).rejects.toThrow(/require defaults for required variables/i);
  });

  it("treats malformed stored defaults as missing when validating schedule triggers", async () => {
    const { companyId, agentId, projectId, svc } = await seedFixture();
    const variableRoutine = await svc.create(
      companyId,
      {
        projectId,
        goalId: null,
        parentIssueId: null,
        title: "ship check",
        description: "Review {{approved}}",
        assigneeAgentId: agentId,
        priority: "medium",
        status: "active",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        variables: [
          { name: "approved", label: null, type: "boolean", defaultValue: true, required: true, options: [] },
        ],
      },
      {},
    );

    await db
      .update(routines)
      .set({
        variables: [
          {
            name: "approved",
            label: null,
            type: "boolean",
            defaultValue: "definitely",
            required: true,
            options: [],
          },
        ],
      })
      .where(eq(routines.id, variableRoutine.id));

    await expect(
      svc.createTrigger(variableRoutine.id, {
        kind: "schedule",
        enabled: true,
        label: "daily",
        cronExpression: "0 10 * * *",
        timezone: "UTC",
      }, {}),
    ).rejects.toThrow(/require defaults for required variables/i);
  });

  it("rejects invalid date defaults before persisting routine variables", async () => {
    const { companyId, agentId, projectId, svc } = await seedFixture();

    await expect(
      svc.create(
        companyId,
        {
          projectId,
          goalId: null,
          parentIssueId: null,
          title: "date check {{startDate}}",
          description: null,
          assigneeAgentId: agentId,
          priority: "medium",
          status: "active",
          concurrencyPolicy: "coalesce_if_active",
          catchUpPolicy: "skip_missed",
          variables: [
            { name: "startDate", label: null, type: "date", defaultValue: "2024-02-30", required: true, options: [] },
          ],
        },
        {},
      ),
    ).rejects.toThrow(/valid YYYY-MM-DD date/i);
  });

  it("serializes concurrent dispatches until the first execution issue is linked to a queued run", async () => {
    const { routine, svc } = await seedFixture({
      wakeup: async (wakeupAgentId, wakeupOpts) => {
        const issueId =
          (typeof wakeupOpts.payload?.issueId === "string" && wakeupOpts.payload.issueId) ||
          (typeof wakeupOpts.contextSnapshot?.issueId === "string" && wakeupOpts.contextSnapshot.issueId) ||
          null;
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (!issueId) return null;
        const queuedRunId = randomUUID();
        await db.insert(heartbeatRuns).values({
          id: queuedRunId,
          companyId: routine.companyId,
          agentId: wakeupAgentId,
          invocationSource: wakeupOpts.source ?? "assignment",
          triggerDetail: wakeupOpts.triggerDetail ?? null,
          status: "queued",
          contextSnapshot: { ...(wakeupOpts.contextSnapshot ?? {}), issueId },
        });
        await db
          .update(issues)
          .set({
            executionRunId: queuedRunId,
            executionLockedAt: new Date(),
          })
          .where(eq(issues.id, issueId));
        return { id: queuedRunId };
      },
    });

    const [first, second] = await Promise.all([
      svc.runRoutine(routine.id, { source: "manual" }),
      svc.runRoutine(routine.id, { source: "manual" }),
    ]);

    expect([first.status, second.status].sort()).toEqual(["coalesced", "issue_created"]);
    expect(first.linkedIssueId).toBeTruthy();
    expect(second.linkedIssueId).toBeTruthy();
    expect(first.linkedIssueId).toBe(second.linkedIssueId);

    const routineIssues = await db
      .select({ id: issues.id })
      .from(issues)
      .where(eq(issues.originId, routine.id));

    expect(routineIssues).toHaveLength(1);
  });

  it("fails the run and cleans up the execution issue when wakeup queueing fails", async () => {
    const { routine, svc } = await seedFixture({
      wakeup: async () => {
        throw new Error("queue unavailable");
      },
    });

    const run = await svc.runRoutine(routine.id, { source: "manual" });

    expect(run.status).toBe("failed");
    expect(run.failureReason).toContain("queue unavailable");
    expect(run.linkedIssueId).toBeNull();

    const routineIssues = await db
      .select({ id: issues.id })
      .from(issues)
      .where(eq(issues.originId, routine.id));

    expect(routineIssues).toHaveLength(0);
  });

  // BLO-40337: a dispatch that dies before `issue_created` leaves a `failed`
  // run row with `linkedIssueId IS NULL`. The issue-keyed scheduler heartbeat
  // (BLO-21395) takes an execution issue, so it cannot see this class at all --
  // six windows of the live agent-health routine went dark in September with a
  // `failed` run row sitting right there and nothing on the alert surface. The
  // receipt is emittable from the run row alone.
  describe("scheduler-side heartbeat for a dispatch that fails before issue creation", () => {
    async function seedWithAlertSurface(opts?: Parameters<typeof seedFixture>[0]) {
      const fixture = await seedFixture(opts);
      const alertIssueId = randomUUID();
      await db.insert(issues).values({
        id: alertIssueId,
        companyId: fixture.companyId,
        title: "[Sweep] Agent health & stalled-issue alerts",
        status: "in_progress",
        priority: "medium",
        issueNumber: 9100,
      });
      await db.update(routines).set({ parentIssueId: alertIssueId })
        .where(eq(routines.id, fixture.routine.id));
      return { ...fixture, alertIssueId };
    }

    async function schedulerReceipts(alertIssueId: string) {
      return db
        .select({ body: issueComments.body, idempotencyKey: issueComments.idempotencyKey })
        .from(issueComments)
        .where(eq(issueComments.issueId, alertIssueId))
        .then((rows) =>
          rows.filter((row) => row.idempotencyKey?.startsWith("scheduler-heartbeat:"))
        );
    }

    it("emits exactly one receipt naming the run, window and failure reason", async () => {
      const { routine, svc, alertIssueId } = await seedWithAlertSurface({
        wakeup: async () => {
          throw new Error("queue unavailable");
        },
      });

      const run = await svc.runRoutine(routine.id, { source: "manual" });
      expect(run.status).toBe("failed");
      expect(run.linkedIssueId).toBeNull();

      const receipts = await schedulerReceipts(alertIssueId);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]!.idempotencyKey).toBe(
        `scheduler-heartbeat:${routine.id}:${run.triggeredAt.toISOString()}`,
      );
      expect(receipts[0]!.body).toContain(run.id);
      expect(receipts[0]!.body).toContain("queue unavailable");
      expect(receipts[0]!.body).toContain(
        "dispatch failed before the execution issue was created",
      );
      // A timestamped observation, never a terminal claim: a later catch-up
      // fire that emits normally must read as "stranded, then recovered".
      expect(receipts[0]!.body).toMatch(/As of `[^`]+`, window `[^`]+`/);
    });

    it("emits no receipt when the window already carries the runbook's own receipt", async () => {
      const { companyId, routine, svc, alertIssueId } = await seedWithAlertSurface({
        wakeup: async () => {
          throw new Error("queue unavailable");
        },
      });
      // Keyed inside this window: the runbook floors to its own slot, so the
      // match is by interval, not by string equality (BLO-28871).
      await db.insert(issueComments).values({
        id: randomUUID(),
        companyId,
        issueId: alertIssueId,
        authorType: "system",
        body: "Agent health sweep completed normally for this window.",
        idempotencyKey: `agent-health:${new Date().toISOString()}:fingerprint`,
      });

      const run = await svc.runRoutine(routine.id, { source: "manual" });
      expect(run.status).toBe("failed");

      expect(await schedulerReceipts(alertIssueId)).toHaveLength(0);
    });

    it("emits no receipt for a dispatch that reaches issue_created", async () => {
      const { routine, svc, alertIssueId } = await seedWithAlertSurface();

      const run = await svc.runRoutine(routine.id, { source: "manual" });
      expect(run.status).toBe("issue_created");

      expect(await schedulerReceipts(alertIssueId)).toHaveLength(0);
    });

    // AC5. Driving this through `runRoutine` cannot test it: every reachable
    // way to break the receipt from outside -- deleting the alert surface,
    // pointing `parentIssueId` at nothing -- either nulls the column (early
    // return, no throw) or is refused by its own FK. So inject the failure at
    // the module boundary, and note the other half of the contract is
    // structural: `postDispatchFailureHeartbeat` in routines.ts deliberately
    // wraps this call in no try/catch of its own, so this swallow is the only
    // thing standing between a failed receipt and a worse dispatch failure.
    it("swallows its own errors so a failed receipt cannot reach the dispatch path", async () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
      try {
        await expect(postRoutineDispatchFailureHeartbeat(
          {
            db: {
              select: () => {
                throw new Error("connection terminated");
              },
            } as never,
            addComment: async () => undefined,
            logger,
          },
          {
            companyId: randomUUID(),
            routineId: randomUUID(),
            run: { id: randomUUID(), triggeredAt: new Date(), failureReason: "boom" },
          },
        )).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ err: expect.any(Error) }),
          "failed to post scheduler-side failure heartbeat",
        );
      } finally {
        warn.mockRestore();
      }
    });

    // COMMIT can report an error after the writes landed; what follows a commit must still happen.
    it.each([
      { status: "issue_created", wakeup: undefined, receiptCount: 0 },
      {
        status: "failed",
        wakeup: async () => {
          throw new Error("queue unavailable");
        },
        receiptCount: 1,
      },
    ])("records an automated $status fire whose COMMIT reported an error", async ({ status, wakeup, receiptCount }) => {
      const { routine, svc, alertIssueId } = await seedWithAlertSurface({ wakeup });
      const { trigger } = await svc.createTrigger(routine.id, { kind: "webhook", signingMode: "none" }, {});
      const transaction = db.transaction.bind(db);
      // The first transaction of a fire is the dispatch one.
      const spy = vi.spyOn(db, "transaction").mockImplementationOnce(async (work) => {
        await transaction(work);
        throw new Error("commit reply lost");
      });
      try {
        await expect(svc.firePublicTrigger(trigger.publicId!, { payload: {} })).rejects.toThrow("commit reply lost");
      } finally {
        spy.mockRestore();
      }

      const [run] = await db.select().from(routineRuns).where(eq(routineRuns.routineId, routine.id));
      expect(run?.status).toBe(status);
      const logged = await db.select({ details: activityLog.details }).from(activityLog)
        .where(and(eq(activityLog.action, "routine.run_triggered"), eq(activityLog.entityId, run!.id)));
      expect(logged.map((row) => row.details?.status)).toEqual([status]);
      expect(await schedulerReceipts(alertIssueId)).toHaveLength(receiptCount);
    });

    it("leaves the dispatch failure itself intact", async () => {
      const { routine, svc, alertIssueId } = await seedWithAlertSurface({
        wakeup: async () => {
          throw new Error("queue unavailable");
        },
      });

      const run = await svc.runRoutine(routine.id, { source: "manual" });
      expect(run.status).toBe("failed");
      expect(run.failureReason).toContain("queue unavailable");
      expect(await schedulerReceipts(alertIssueId)).toHaveLength(1);
    });

    // Ally review: every test above throws a plain JS error from `wakeup`, which
    // never aborts the transaction, so they only reach the post-commit call
    // site. This one aborts the transaction for real -- the same
    // `pg_terminate_backend` technique as the BLO-28952 test below -- so only
    // `reconcileRolledBackDispatch` can emit the receipt. The issue INSERT runs
    // on the service's own pool, so a trigger on it is the only hook between
    // the run INSERT and `issueSvc.create`; it raises so the abort lands before
    // an execution issue exists.
    it("emits the receipt from the rollback path, and none once the execution issue exists", async () => {
      const terminateDispatchSession = sql`
        select pg_terminate_backend(pid)
        from pg_stat_activity
        where datname = current_database()
          and pid <> pg_backend_pid()
          and state = 'idle in transaction'
      `;

      const beforeIssue = await seedWithAlertSurface();
      await db.execute(sql.raw(`
        create function abort_dispatch_before_issue() returns trigger language plpgsql as $$
        begin
          perform pg_terminate_backend(pid)
          from pg_stat_activity
          where datname = current_database()
            and pid <> pg_backend_pid()
            and state = 'idle in transaction';
          raise exception 'injected issue insert failure';
        end
        $$
      `));
      await db.execute(sql.raw(`
        create trigger abort_dispatch_before_issue
        before insert on issues
        for each row
        when (new.origin_id = '${beforeIssue.routine.id}')
        execute function abort_dispatch_before_issue()
      `));
      try {
        await expect(beforeIssue.svc.runRoutine(beforeIssue.routine.id, { source: "manual" })).rejects.toThrow();
      } finally {
        await db.execute(sql.raw("drop trigger if exists abort_dispatch_before_issue on issues"));
        await db.execute(sql.raw("drop function if exists abort_dispatch_before_issue()"));
      }

      // Re-persisted by the rollback path: the in-transaction catch rolled back.
      const [rolledBackRun] = await db.select().from(routineRuns)
        .where(eq(routineRuns.routineId, beforeIssue.routine.id));
      expect(rolledBackRun).toMatchObject({ status: "failed", linkedIssueId: null });
      const receipts = await schedulerReceipts(beforeIssue.alertIssueId);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]!.idempotencyKey).toBe(
        `scheduler-heartbeat:${beforeIssue.routine.id}:${rolledBackRun!.triggeredAt.toISOString()}`,
      );

      // An abort that reached `issueSvc.create` leaves a durable orphan issue,
      // which the issue-keyed heartbeat owns; a dispatch-failure receipt here
      // would double-report it.
      const afterIssue = await seedWithAlertSurface({
        wakeup: async () => {
          await db.execute(terminateDispatchSession);
          return null;
        },
      });
      await expect(afterIssue.svc.runRoutine(afterIssue.routine.id, { source: "manual" })).rejects.toThrow();
      const [orphanedRun] = await db.select().from(routineRuns)
        .where(eq(routineRuns.routineId, afterIssue.routine.id));
      expect(orphanedRun?.status).toBe("failed");
      expect(orphanedRun?.linkedIssueId).toBeTruthy();
      expect(await schedulerReceipts(afterIssue.alertIssueId)).toHaveLength(0);
    });
  });

  it("accepts standard second-precision webhook timestamps for HMAC triggers", async () => {
    const { routine, svc } = await seedFixture();
    const { trigger, secretMaterial } = await svc.createTrigger(
      routine.id,
      {
        kind: "webhook",
        enabled: true,
        signingMode: "hmac_sha256",
        replayWindowSec: 300,
      },
      {},
    );

    expect(trigger.publicId).toBeTruthy();
    expect(secretMaterial?.webhookSecret).toBeTruthy();

    const payload = { ok: true };
    const rawBody = Buffer.from(JSON.stringify(payload));
    const timestampSeconds = String(Math.floor(Date.now() / 1000));
    const signature = `sha256=${createHmac("sha256", secretMaterial!.webhookSecret)
      .update(`${timestampSeconds}.`)
      .update(rawBody)
      .digest("hex")}`;

    const run = await svc.firePublicTrigger(trigger.publicId!, {
      signatureHeader: signature,
      timestampHeader: timestampSeconds,
      rawBody,
      payload,
    });

    expect(run.source).toBe("webhook");
    expect(run.status).toBe("issue_created");
    expect(run.linkedIssueId).toBeTruthy();
  });

  it("uses the configured provider for generated webhook trigger secrets", async () => {
    process.env.PAPERCLIP_SECRETS_PROVIDER = "aws_secrets_manager";
    const originalGetSecretProvider = providerRegistry.getSecretProvider;
    const getSecretProviderSpy = vi.spyOn(providerRegistry, "getSecretProvider").mockImplementation((provider) => {
      if (provider !== "aws_secrets_manager") {
        return originalGetSecretProvider(provider);
      }
      return {
        id: "aws_secrets_manager",
        descriptor: () => ({
          id: "aws_secrets_manager",
          label: "AWS Secrets Manager",
          supportsManaged: true,
          supportsExternalReference: true,
        }),
        validateConfig: async () => ({ ok: true, warnings: [] }),
        // Param types annotated explicitly: the outer `as unknown as
        // SecretProviderModule` cast below severs structural inference for
        // these inner callbacks, so destructured args would otherwise widen
        // to `any` (TS7031).
        createSecret: async ({ value }: { value: string }) => ({
          material: { source: "managed", secretId: "arn:aws:secretsmanager:stub", versionId: "v1" },
          valueSha256: `sha:${value}`,
          fingerprintSha256: `sha:${value}`,
          externalRef: "arn:aws:secretsmanager:stub",
          providerVersionRef: "v1",
        }),
        createVersion: async ({ value }: { value: string }) => ({
          material: { source: "managed", secretId: "arn:aws:secretsmanager:stub", versionId: "v2" },
          valueSha256: `sha:${value}`,
          fingerprintSha256: `sha:${value}`,
          externalRef: "arn:aws:secretsmanager:stub",
          providerVersionRef: "v2",
        }),
        linkExternalSecret: async (
          { externalRef, providerVersionRef }: { externalRef: string; providerVersionRef?: string | null },
        ) => ({
          material: { source: "external", secretId: externalRef, versionId: providerVersionRef ?? null },
          valueSha256: "external",
          fingerprintSha256: "external",
          externalRef,
          providerVersionRef: providerVersionRef ?? null,
        }),
        resolveVersion: async () => "resolved-secret",
        deleteOrArchive: async () => undefined,
        healthCheck: async () => ({
          provider: "aws_secrets_manager",
          status: "ok",
          message: "stubbed",
        }),
        // The inline mock descriptor() omits `requiresExternalRef` (along with
        // other optional fields the stub doesn't need). Two-step cast via
        // `unknown` keeps the literal minimal while resolving the
        // NormalizedProcedure<…> return-type union vitest expects from a spy.
      } as unknown as SecretProviderModule;
    });

    try {
      const { routine, svc } = await seedFixture();
      const { trigger } = await svc.createTrigger(
        routine.id,
        {
          kind: "webhook",
          enabled: true,
          signingMode: "hmac_sha256",
          replayWindowSec: 300,
        },
        {},
      );

      const [secret] = await db
        .select({
          id: companySecrets.id,
          provider: companySecrets.provider,
        })
        .from(companySecrets)
        .where(eq(companySecrets.id, trigger.secretId!));

      expect(secret).toMatchObject({
        id: trigger.secretId,
        provider: "aws_secrets_manager",
      });
    } finally {
      getSecretProviderSpy.mockRestore();
    }
  });

  it("accepts GitHub-style X-Hub-Signature-256 with github_hmac signing mode", async () => {
    const { routine, svc } = await seedFixture();
    const { trigger, secretMaterial } = await svc.createTrigger(
      routine.id,
      {
        kind: "webhook",
        enabled: true,
        signingMode: "github_hmac",
        replayWindowSec: 300,
      },
      {},
    );

    const payload = { action: "opened", pull_request: { number: 1 } };
    const rawBody = Buffer.from(JSON.stringify(payload));
    const signature = `sha256=${createHmac("sha256", secretMaterial!.webhookSecret)
      .update(rawBody)
      .digest("hex")}`;

    const run = await svc.firePublicTrigger(trigger.publicId!, {
      hubSignatureHeader: signature,
      rawBody,
      payload,
    });

    expect(run.source).toBe("webhook");
    expect(run.status).toBe("issue_created");
  });

  it("rejects invalid signature for github_hmac signing mode", async () => {
    const { routine, svc } = await seedFixture();
    const { trigger } = await svc.createTrigger(
      routine.id,
      {
        kind: "webhook",
        enabled: true,
        signingMode: "github_hmac",
        replayWindowSec: 300,
      },
      {},
    );

    const rawBody = Buffer.from(JSON.stringify({ ok: true }));

    await expect(
      svc.firePublicTrigger(trigger.publicId!, {
        hubSignatureHeader: "sha256=0000000000000000000000000000000000000000000000000000000000000000",
        rawBody,
        payload: { ok: true },
      }),
    ).rejects.toThrow();
  });

  it("accepts any request with none signing mode", async () => {
    const { routine, svc } = await seedFixture();
    const { trigger } = await svc.createTrigger(
      routine.id,
      {
        kind: "webhook",
        enabled: true,
        signingMode: "none",
        replayWindowSec: 300,
      },
      {},
    );

    const run = await svc.firePublicTrigger(trigger.publicId!, {
      payload: { event: "error.created" },
    });

    expect(run.source).toBe("webhook");
    expect(run.status).toBe("issue_created");
  });

  it("records suppressed automatic runs when worktree execution is disabled while allowing manual runs", async () => {
    const runtimeEnv = { PAPERCLIP_IN_WORKTREE: "yes", PAPERCLIP_INSTANCE_ID: "worktree-routines-test" };
    const { companyId, routine, svc } = await seedFixture({ runtimeEnv });
    const { trigger: scheduleTrigger } = await svc.createTrigger(
      routine.id,
      { kind: "schedule", cronExpression: "0 0 * * *", timezone: "UTC" },
      {},
    );
    const { trigger: webhookTrigger } = await svc.createTrigger(
      routine.id,
      { kind: "webhook", signingMode: "none" },
      {},
    );
    const pastDue = new Date("2020-01-01T00:00:00.000Z");
    await db.update(routineTriggers).set({ nextRunAt: pastDue }).where(eq(routineTriggers.id, scheduleTrigger.id));

    expect(await svc.tickScheduledTriggers(new Date())).toEqual({ triggered: 0 });
    const webhookRun = await svc.firePublicTrigger(webhookTrigger.publicId!, { payload: { event: "created" } });
    expect(webhookRun).toMatchObject({ source: "webhook", status: "skipped", failureReason: "worktree_execution_cutoff" });

    const manualRun = await svc.runRoutine(routine.id, { source: "manual" });
    expect(manualRun.status).toBe("issue_created");

    const automatedRuns = await db.select().from(routineRuns).where(eq(routineRuns.routineId, routine.id));
    expect(automatedRuns.filter((run) => run.failureReason === "worktree_execution_cutoff")).toHaveLength(2);
    expect(automatedRuns.filter((run) => run.linkedIssueId)).toHaveLength(1);
    const scheduleAfter = await db.select().from(routineTriggers).where(eq(routineTriggers.id, scheduleTrigger.id)).then((rows) => rows[0]);
    expect(scheduleAfter!.nextRunAt!.getTime()).toBeGreaterThan(pastDue.getTime());
    expect((await db.select().from(issues).where(eq(issues.companyId, companyId))).filter((issue) => issue.originKind === "routine_execution")).toHaveLength(1);
  });

  it("dispatches only post-cutoff scheduled routines in an armed worktree", async () => {
    const runtimeEnv = { PAPERCLIP_IN_WORKTREE: "true", PAPERCLIP_INSTANCE_ID: "worktree-routines-test" };
    const { companyId, agentId, projectId, routine: oldRoutine, svc } = await seedFixture({ runtimeEnv });
    const cutoff = new Date("2025-01-01T00:00:00.000Z");
    await armWorktreeExecution(cutoff);
    const newRoutine = await svc.create(companyId, {
      projectId,
      goalId: null,
      parentIssueId: null,
      title: "new routine",
      description: null,
      assigneeAgentId: agentId,
      priority: "medium",
      status: "active",
      concurrencyPolicy: "coalesce_if_active",
      catchUpPolicy: "skip_missed",
    }, {});
    await db.update(routines).set({ createdAt: new Date("2024-12-31T23:59:59.000Z") }).where(eq(routines.id, oldRoutine.id));
    await db.update(routines).set({ createdAt: new Date("2025-01-01T00:00:01.000Z") }).where(eq(routines.id, newRoutine.id));
    const { trigger: oldTrigger } = await svc.createTrigger(oldRoutine.id, { kind: "schedule", cronExpression: "0 0 * * *", timezone: "UTC" }, {});
    const { trigger: newTrigger } = await svc.createTrigger(newRoutine.id, { kind: "schedule", cronExpression: "0 0 * * *", timezone: "UTC" }, {});
    await db.update(routineTriggers).set({ nextRunAt: new Date("2020-01-01T00:00:00.000Z") }).where(eq(routineTriggers.id, oldTrigger.id));
    await db.update(routineTriggers).set({ nextRunAt: new Date("2020-01-01T00:00:00.000Z") }).where(eq(routineTriggers.id, newTrigger.id));

    expect(await svc.tickScheduledTriggers(new Date())).toEqual({ triggered: 1 });
    const oldRuns = await db.select().from(routineRuns).where(eq(routineRuns.routineId, oldRoutine.id));
    expect(oldRuns).toMatchObject([{ status: "skipped", failureReason: "worktree_execution_cutoff", linkedIssueId: null }]);
    const newRuns = await db.select().from(routineRuns).where(eq(routineRuns.routineId, newRoutine.id));
    expect(newRuns).toMatchObject([{ status: "issue_created" }]);
  });

  it("coalesces multiple missed sub-hourly ticks into one catch-up run", async () => {
    const { routine, svc } = await seedFixture();
    await db.update(routines).set({
      catchUpPolicy: "enqueue_missed_with_cap",
    }).where(eq(routines.id, routine.id));
    const { trigger } = await svc.createTrigger(routine.id, {
      kind: "schedule",
      cronExpression: "*/10 * * * *",
      timezone: "UTC",
    }, {});
    await db.update(routineTriggers).set({
      nextRunAt: new Date("2026-07-16T00:00:00.000Z"),
    }).where(eq(routineTriggers.id, trigger.id));

    expect(await svc.tickScheduledTriggers(new Date("2026-07-16T01:05:00.000Z"))).toEqual({ triggered: 1 });

    const runs = await db.select().from(routineRuns).where(eq(routineRuns.routineId, routine.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("issue_created");
    const updatedTrigger = await db.select().from(routineTriggers).where(eq(routineTriggers.id, trigger.id)).then((rows) => rows[0]);
    expect(updatedTrigger?.nextRunAt).toEqual(new Date("2026-07-16T01:10:00.000Z"));
  });

  it("continues replaying each missed hourly tick", async () => {
    const { routine, svc } = await seedFixture();
    await db.update(routines).set({
      catchUpPolicy: "enqueue_missed_with_cap",
    }).where(eq(routines.id, routine.id));
    const { trigger } = await svc.createTrigger(routine.id, {
      kind: "schedule",
      cronExpression: "0 * * * *",
      timezone: "UTC",
    }, {});
    await db.update(routineTriggers).set({
      nextRunAt: new Date("2026-07-16T00:00:00.000Z"),
    }).where(eq(routineTriggers.id, trigger.id));

    expect(await svc.tickScheduledTriggers(new Date("2026-07-16T02:30:00.000Z"))).toEqual({ triggered: 3 });

    // Ordered explicitly: the two assertions below are positional, and Postgres
    // guarantees no row order without ORDER BY. This passed on heap order alone
    // until BLO-31996 added cases earlier in the file, whose rows changed the
    // layout and permuted the result -- the replay itself was never wrong.
    const runs = await db
      .select()
      .from(routineRuns)
      .where(eq(routineRuns.routineId, routine.id))
      .orderBy(routineRuns.triggeredAt);
    expect(runs).toHaveLength(3);
    expect(runs.filter((run) => run.status === "issue_created")).toHaveLength(1);
    expect(runs.filter((run) => run.status === "coalesced")).toHaveLength(2);
    expect(runs.map((run) => run.triggerPayload?.__paperclipRoutineWindowClosesAt)).toEqual([
      "2026-07-16T01:00:00.000Z",
      "2026-07-16T02:00:00.000Z",
      "2026-07-16T03:00:00.000Z",
    ]);
    expect(runs.map((run) => run.triggeredAt)).toEqual([
      new Date("2026-07-16T00:00:00.000Z"),
      new Date("2026-07-16T01:00:00.000Z"),
      new Date("2026-07-16T02:00:00.000Z"),
    ]);
    const updatedTrigger = await db.select().from(routineTriggers).where(eq(routineTriggers.id, trigger.id)).then((rows) => rows[0]);
    expect(updatedTrigger?.nextRunAt).toEqual(new Date("2026-07-16T03:00:00.000Z"));
  });

  it("continues replaying missed ticks for daily schedules with multiple minute values", async () => {
    const { routine, svc } = await seedFixture();
    await db.update(routines).set({
      catchUpPolicy: "enqueue_missed_with_cap",
    }).where(eq(routines.id, routine.id));
    const { trigger } = await svc.createTrigger(routine.id, {
      kind: "schedule",
      cronExpression: "0,30 9 * * *",
      timezone: "UTC",
    }, {});
    await db.update(routineTriggers).set({
      nextRunAt: new Date("2026-07-14T09:00:00.000Z"),
    }).where(eq(routineTriggers.id, trigger.id));

    expect(await svc.tickScheduledTriggers(new Date("2026-07-15T10:00:00.000Z"))).toEqual({ triggered: 4 });

    const runs = await db.select().from(routineRuns).where(eq(routineRuns.routineId, routine.id));
    expect(runs).toHaveLength(4);
    expect(runs.filter((run) => run.status === "issue_created")).toHaveLength(1);
    expect(runs.filter((run) => run.status === "coalesced")).toHaveLength(3);
    const updatedTrigger = await db.select().from(routineTriggers).where(eq(routineTriggers.id, trigger.id)).then((rows) => rows[0]);
    expect(updatedTrigger?.nextRunAt).toEqual(new Date("2026-07-16T09:00:00.000Z"));
  });

  it("coalesces sub-hourly schedules restricted to weekdays", async () => {
    const { routine, svc } = await seedFixture();
    await db.update(routines).set({
      catchUpPolicy: "enqueue_missed_with_cap",
    }).where(eq(routines.id, routine.id));
    const { trigger } = await svc.createTrigger(routine.id, {
      kind: "schedule",
      cronExpression: "*/10 * * * 1-5",
      timezone: "UTC",
    }, {});
    await db.update(routineTriggers).set({
      nextRunAt: new Date("2026-07-13T00:00:00.000Z"),
    }).where(eq(routineTriggers.id, trigger.id));

    expect(await svc.tickScheduledTriggers(new Date("2026-07-13T01:05:00.000Z"))).toEqual({ triggered: 1 });

    const runs = await db.select().from(routineRuns).where(eq(routineRuns.routineId, routine.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("issue_created");
    const updatedTrigger = await db.select().from(routineTriggers).where(eq(routineTriggers.id, trigger.id)).then((rows) => rows[0]);
    expect(updatedTrigger?.nextRunAt).toEqual(new Date("2026-07-13T01:10:00.000Z"));
  });

  it("applies the armed cutoff to webhook dispatch but not manual API runs", async () => {
    const runtimeEnv = { PAPERCLIP_IN_WORKTREE: "true", PAPERCLIP_INSTANCE_ID: "worktree-routines-test" };
    const { routine, svc } = await seedFixture({ runtimeEnv });
    await armWorktreeExecution(new Date("2025-01-01T00:00:00.000Z"));
    await db.update(routines).set({ createdAt: new Date("2024-12-31T23:59:59.000Z") }).where(eq(routines.id, routine.id));
    const { trigger } = await svc.createTrigger(routine.id, { kind: "webhook", signingMode: "none" }, {});

    const webhookRun = await svc.firePublicTrigger(trigger.publicId!, { payload: { event: "created" } });
    expect(webhookRun).toMatchObject({ status: "skipped", failureReason: "worktree_execution_cutoff", linkedIssueId: null });
    expect((await svc.runRoutine(routine.id, { source: "api" })).status).toBe("issue_created");
  });

  it("suppresses scheduled ticks while the routine project is paused, then resumes when unpaused", async () => {
    const { companyId, projectId, routine, svc } = await seedFixture();
    const { trigger } = await svc.createTrigger(
      routine.id,
      {
        kind: "schedule",
        label: "daily",
        cronExpression: "0 0 * * *",
        timezone: "UTC",
      },
      {},
    );

    const pastDue = new Date("2020-01-01T00:00:00.000Z");

    // Pause the project and make the schedule trigger due.
    await db
      .update(projects)
      .set({ pausedAt: new Date(), pauseReason: "manual pause" })
      .where(eq(projects.id, projectId));
    await db
      .update(routineTriggers)
      .set({ nextRunAt: pastDue })
      .where(eq(routineTriggers.id, trigger.id));

    const pausedResult = await svc.tickScheduledTriggers(new Date());
    expect(pausedResult.triggered).toBe(0);

    // No execution issue should be created while paused.
    const issuesWhilePaused = await db
      .select()
      .from(issues)
      .where(eq(issues.companyId, companyId));
    expect(issuesWhilePaused).toHaveLength(0);

    // One skipped routine run with pause-specific reason and no linked issue.
    const skippedRuns = await db
      .select()
      .from(routineRuns)
      .where(eq(routineRuns.routineId, routine.id));
    expect(skippedRuns).toHaveLength(1);
    expect(skippedRuns[0]?.status).toBe("skipped");
    expect(skippedRuns[0]?.source).toBe("schedule");
    expect(skippedRuns[0]?.failureReason).toBe("paused");
    expect(skippedRuns[0]?.linkedIssueId).toBeNull();
    expect(skippedRuns[0]?.completedAt).not.toBeNull();

    // Trigger advanced past the paused firing and audit reflects the pause skip.
    const pausedTrigger = await db
      .select()
      .from(routineTriggers)
      .where(eq(routineTriggers.id, trigger.id))
      .then((rows) => rows[0]);
    expect(pausedTrigger?.nextRunAt).not.toBeNull();
    expect(pausedTrigger!.nextRunAt!.getTime()).toBeGreaterThan(pastDue.getTime());
    expect(pausedTrigger?.lastResult).toMatch(/paused/i);

    // Unpause and make the trigger due again; a normal tick now creates an issue.
    await db
      .update(projects)
      .set({ pausedAt: null, pauseReason: null })
      .where(eq(projects.id, projectId));
    await db
      .update(routineTriggers)
      .set({ nextRunAt: pastDue })
      .where(eq(routineTriggers.id, trigger.id));

    const resumedResult = await svc.tickScheduledTriggers(new Date());
    expect(resumedResult.triggered).toBe(1);

    const issuesAfterResume = await db
      .select()
      .from(issues)
      .where(eq(issues.companyId, companyId));
    expect(issuesAfterResume).toHaveLength(1);

    const runsAfterResume = await db
      .select()
      .from(routineRuns)
      .where(eq(routineRuns.routineId, routine.id));
    expect(runsAfterResume).toHaveLength(2);
    expect(runsAfterResume.some((run) => run.status === "issue_created")).toBe(true);
  });

  it("skips a gated scheduled tick when quiet without advancing the activity window", async () => {
    const { companyId, routine, svc } = await seedFixture();
    await db.update(routines).set({
      activityGatePolicy: "require_external_activity",
    }).where(eq(routines.id, routine.id));
    const gatedRoutine = { ...routine, activityGatePolicy: "require_external_activity" };
    const { trigger } = await svc.createTrigger(routine.id, {
      kind: "schedule",
      cronExpression: "* * * * *",
      timezone: "UTC",
    }, {});
    const firstTick = new Date();
    await db.update(routineTriggers).set({ nextRunAt: new Date(firstTick.getTime() - 1_000) }).where(eq(routineTriggers.id, trigger.id));

    expect(await svc.tickScheduledTriggers(firstTick)).toEqual({ triggered: 1 });
    const [firstRun] = await db.select().from(routineRuns).where(eq(routineRuns.routineId, routine.id));
    expect(firstRun?.status).toBe("issue_created");

    const quietTick = new Date(firstTick.getTime() + 60_000);
    await db.update(routineTriggers).set({ nextRunAt: new Date(quietTick.getTime() - 1_000) }).where(eq(routineTriggers.id, trigger.id));
    expect(await svc.tickScheduledTriggers(quietTick)).toEqual({ triggered: 0 });

    const runsAfterQuietTick = await db.select().from(routineRuns).where(eq(routineRuns.routineId, routine.id));
    const quietRun = runsAfterQuietTick.find((run) => run.failureReason === "no_external_activity");
    expect(quietRun).toMatchObject({
      status: "skipped",
      source: "schedule",
      linkedIssueId: null,
      triggerPayload: {
        activityGate: {
          verdict: "quiet",
          windowStart: firstTick.toISOString(),
          matchedActivityId: null,
        },
      },
    });

    const activityAt = new Date(firstRun!.triggeredAt.getTime() + 30_000);
    await db.insert(activityLog).values({
      companyId,
      actorType: "user",
      actorId: "user-1",
      action: "issue.comment_added",
      entityType: "issue",
      entityId: firstRun!.linkedIssueId!,
      createdAt: activityAt,
    });
    await db.update(issues).set({ status: "done", completedAt: activityAt }).where(eq(issues.id, firstRun!.linkedIssueId!));
    const resumedTick = new Date(quietTick.getTime() + 60_000);
    await db.update(routineTriggers).set({ nextRunAt: new Date(resumedTick.getTime() - 1_000) }).where(eq(routineTriggers.id, trigger.id));

    await expect(svc.evaluateActivityGate(gatedRoutine, resumedTick)).resolves.toMatchObject({
      fire: true,
      windowStart: firstTick,
    });
    expect(await svc.tickScheduledTriggers(resumedTick)).toEqual({ triggered: 1 });
  });

  it("does not count pause-time activity again after a resume (BLO-65871)", async () => {
    const { companyId, routine, svc } = await seedFixture();
    await db.update(routines).set({ activityGatePolicy: "require_external_activity" }).where(eq(routines.id, routine.id));
    const { trigger } = await svc.createTrigger(routine.id, {
      kind: "schedule",
      cronExpression: "* * * * *",
      timezone: "UTC",
    }, {});
    const now = new Date();
    const ago = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    // A manual run made during the pause sorts above the stale slot by `triggeredAt`.
    await db.insert(routineRuns).values({
      companyId,
      routineId: routine.id,
      source: "manual",
      status: "completed",
      triggeredAt: ago(2),
      createdAt: ago(2),
    });
    await db.insert(activityLog).values({
      companyId,
      actorType: "user",
      actorId: "user-1",
      action: "issue.comment_added",
      entityType: "company",
      entityId: companyId,
      createdAt: ago(1),
    });
    // Resume: the overdue slot is still the pre-pause one.
    await db.update(routineTriggers).set({ nextRunAt: ago(17) }).where(eq(routineTriggers.id, trigger.id));
    expect(await svc.tickScheduledTriggers(now)).toEqual({ triggered: 1 });
    await db.update(issues).set({ status: "done", completedAt: now }).where(eq(issues.companyId, companyId));

    const nextTick = new Date(now.getTime() + 60_000);
    await db.update(routineTriggers).set({ nextRunAt: now }).where(eq(routineTriggers.id, trigger.id));
    expect(await svc.tickScheduledTriggers(nextTick)).toEqual({ triggered: 0 });
  });

  it("ignores another routine's scheduler rows (BLO-65929)", async () => {
    const { companyId, agentId, projectId, routine, svc } = await seedFixture();
    const gated = { activityGatePolicy: "require_external_activity" };
    const other = await svc.create(
      companyId,
      { projectId, title: "other gated routine", assigneeAgentId: agentId },
      {},
    );
    await db.update(routines).set(gated).where(eq(routines.id, other.id));
    const { trigger } = await svc.createTrigger(other.id, {
      kind: "schedule",
      cronExpression: "* * * * *",
      timezone: "UTC",
    }, {});
    const tickOther = async (tick: Date) => {
      await db.update(routineTriggers).set({ nextRunAt: tick }).where(eq(routineTriggers.id, trigger.id));
      return svc.tickScheduledTriggers(tick);
    };
    await insertDispatchedRun({ companyId, routineId: routine.id, triggeredAt: new Date(Date.now() - 60_000) });

    // One dispatched tick and one quiet tick: the scheduler logs both kinds of row.
    expect(await tickOther(new Date())).toEqual({ triggered: 1 });
    await db.update(issues).set({ status: "done" }).where(eq(issues.companyId, companyId));
    expect(await tickOther(new Date(Date.now() + 1_000))).toEqual({ triggered: 0 });
    const logged = await db.select({ action: activityLog.action }).from(activityLog);
    expect(logged.map((row) => row.action)).toEqual(
      expect.arrayContaining(["routine.run_triggered", "routine.run_skipped"]),
    );

    await expect(
      svc.evaluateActivityGate({ ...routine, ...gated }, new Date(Date.now() + 2_000)),
    ).resolves.toMatchObject({ fire: false, matchedActivity: null });
  });

  it.each([
    ["always", true],
    ["require_external_activity", false],
  ])("counts another routine's failed or superseded fire only when it is not gated: %s", async (policy, fire) => {
    const { companyId, agentId, projectId, routine, svc } = await seedFixture({
      wakeup: async () => {
        throw new Error("queue unavailable");
      },
    });
    const gated = { activityGatePolicy: "require_external_activity" };
    const other = await svc.create(
      companyId,
      { projectId, title: "other routine", assigneeAgentId: agentId },
      {},
    );
    await db.update(routines).set({ activityGatePolicy: policy }).where(eq(routines.id, other.id));
    const { trigger } = await svc.createTrigger(other.id, {
      kind: "schedule",
      cronExpression: "* * * * *",
      timezone: "UTC",
    }, {});
    await insertDispatchedRun({ companyId, routineId: routine.id, triggeredAt: new Date(Date.now() - 60_000) });
    const evaluate = () => svc.evaluateActivityGate({ ...routine, ...gated }, new Date(Date.now() + 2_000));

    const tick = new Date();
    await db.update(routineTriggers).set({ nextRunAt: tick }).where(eq(routineTriggers.id, trigger.id));
    await svc.tickScheduledTriggers(tick);
    const logged = await db.select({ details: activityLog.details }).from(activityLog)
      .where(eq(activityLog.action, "routine.run_triggered"));
    expect(logged).toEqual([{ details: expect.objectContaining({ status: "failed" }) }]);
    await expect(evaluate()).resolves.toMatchObject({ fire });

    await db.delete(activityLog);
    await db.insert(activityLog).values({
      companyId,
      actorType: "system",
      actorId: "routine-scheduler",
      action: "issue.cancelled",
      entityType: "issue",
      entityId: randomUUID(),
      details: { routineId: other.id, reason: "routine_execution_fire_superseded" },
    });
    await expect(evaluate()).resolves.toMatchObject({ fire });
  });

  it("lets a rolled-back scheduled dispatch open another routine's gate (BLO-66246)", async () => {
    const { companyId, agentId, projectId, routine, svc } = await seedFixture({
      wakeup: async () => {
        await db.execute(sql`
          select pg_terminate_backend(pid)
          from pg_stat_activity
          where datname = current_database()
            and pid <> pg_backend_pid()
            and state = 'idle in transaction'
        `);
        return null;
      },
    });
    const other = await svc.create(
      companyId,
      { projectId, title: "other routine", assigneeAgentId: agentId },
      {},
    );
    const { trigger } = await svc.createTrigger(other.id, {
      kind: "schedule",
      cronExpression: "* * * * *",
      timezone: "UTC",
    }, {});
    await insertDispatchedRun({ companyId, routineId: routine.id, triggeredAt: new Date(Date.now() - 60_000) });

    const tick = new Date();
    await db.update(routineTriggers).set({ nextRunAt: tick }).where(eq(routineTriggers.id, trigger.id));
    await svc.tickScheduledTriggers(tick).catch(() => {});

    const [run] = await db.select().from(routineRuns).where(eq(routineRuns.routineId, other.id));
    expect(run?.status).toBe("failed");
    await expect(
      svc.evaluateActivityGate({ ...routine, activityGatePolicy: "require_external_activity" }, new Date(Date.now() + 2_000)),
    ).resolves.toMatchObject({ fire: true, matchedActivity: { action: "routine.run_triggered" } });
  });

  it("keeps activity logged after a tick's evaluation when that dispatch fails", async () => {
    const { companyId, routine, svc } = await seedFixture();
    await db.update(routines).set({ activityGatePolicy: "require_external_activity" }).where(eq(routines.id, routine.id));
    const gatedRoutine = { ...routine, activityGatePolicy: "require_external_activity" };
    const { trigger } = await svc.createTrigger(routine.id, {
      kind: "schedule",
      cronExpression: "* * * * *",
      timezone: "UTC",
    }, {});
    // The tick's `now` is well before the run row is inserted.
    const tick = new Date(Date.now() - 60 * 60_000);
    await db.update(routineTriggers).set({ nextRunAt: tick }).where(eq(routineTriggers.id, trigger.id));
    expect(await svc.tickScheduledTriggers(tick)).toEqual({ triggered: 1 });
    await db.update(routineRuns).set({ status: "failed" }).where(eq(routineRuns.routineId, routine.id));
    const [activity] = await db.insert(activityLog).values({
      companyId,
      actorType: "user",
      actorId: "user-1",
      action: "issue.comment_added",
      entityType: "company",
      entityId: companyId,
      createdAt: new Date(tick.getTime() + 1_000),
    }).returning();

    await expect(svc.evaluateActivityGate(gatedRoutine, new Date())).resolves.toMatchObject({
      fire: true,
      windowStart: tick,
      matchedActivity: { id: activity!.id },
    });
  });

  it("counts a late commit once, even after a counted row is deleted and a manual run", async () => {
    const { companyId, routine, svc } = await seedFixture();
    await db.update(routines).set({ activityGatePolicy: "require_external_activity" }).where(eq(routines.id, routine.id));
    const gatedRoutine = { ...routine, activityGatePolicy: "require_external_activity" };
    const { trigger } = await svc.createTrigger(routine.id, {
      kind: "schedule",
      cronExpression: "* * * * *",
      timezone: "UTC",
    }, {});
    const tick = new Date(Date.now() - 60 * 60_000);
    const [counted] = await db.insert(activityLog).values({
      companyId,
      actorType: "user",
      actorId: "user-1",
      action: "issue.comment_added",
      entityType: "company",
      entityId: companyId,
      createdAt: new Date(tick.getTime() - 2_000),
    }).returning();
    await db.update(routineTriggers).set({ nextRunAt: tick }).where(eq(routineTriggers.id, trigger.id));
    expect(await svc.tickScheduledTriggers(tick)).toEqual({ triggered: 1 });
    // A count would net these two changes to zero.
    await db.delete(activityLog).where(eq(activityLog.id, counted!.id));
    await db.insert(routineRuns).values({
      companyId,
      routineId: routine.id,
      source: "manual",
      status: "completed",
      triggeredAt: new Date(),
      createdAt: new Date(),
    });
    // Stamped before the tick's `now`, visible only after its query.
    await db.insert(activityLog).values({
      companyId,
      actorType: "user",
      actorId: "user-1",
      action: "issue.comment_added",
      entityType: "company",
      entityId: companyId,
      createdAt: new Date(tick.getTime() - 1_000),
    });

    await expect(svc.evaluateActivityGate(gatedRoutine, new Date())).resolves.toMatchObject({ fire: true });
    await db.update(issues).set({ status: "done", completedAt: tick }).where(eq(issues.companyId, companyId));
    const nextTick = new Date(tick.getTime() + 5 * 60_000);
    await db.update(routineTriggers).set({ nextRunAt: nextTick }).where(eq(routineTriggers.id, trigger.id));
    expect(await svc.tickScheduledTriggers(nextTick)).toEqual({ triggered: 1 });
    await expect(svc.evaluateActivityGate(gatedRoutine, new Date())).resolves.toMatchObject({ fire: false });
  });

  it("reads a saved evaluation whose ids are not a list", async () => {
    const { companyId, routine, svc } = await seedFixture();
    const at = new Date(Date.now() - 60_000);
    await db.insert(routineRuns).values({
      companyId,
      routineId: routine.id,
      source: "schedule",
      status: "completed",
      triggeredAt: at,
      createdAt: at,
      triggerPayload: { __paperclipActivityGateEvaluation: { at: at.toISOString(), settling: 1 } },
    });

    await expect(
      svc.evaluateActivityGate({ ...routine, activityGatePolicy: "require_external_activity" }, new Date()),
    ).resolves.toMatchObject({ fire: false, windowStart: at });
  });

  it("counts activity from the minute before a tick on that tick, once", async () => {
    const { companyId, routine, svc } = await seedFixture();
    await db.update(routines).set({ activityGatePolicy: "require_external_activity" }).where(eq(routines.id, routine.id));
    const { trigger } = await svc.createTrigger(routine.id, {
      kind: "schedule",
      cronExpression: "* * * * *",
      timezone: "UTC",
    }, {});
    const tick = new Date(Date.now() - 60 * 60_000);
    await insertDispatchedRun({ companyId, routineId: routine.id, triggeredAt: new Date(tick.getTime() - 10 * 60_000) });
    await db.insert(activityLog).values({
      companyId,
      actorType: "user",
      actorId: "user-1",
      action: "issue.comment_added",
      entityType: "company",
      entityId: companyId,
      createdAt: new Date(tick.getTime() - 1_000),
    });
    await db.update(routineTriggers).set({ nextRunAt: tick }).where(eq(routineTriggers.id, trigger.id));
    expect(await svc.tickScheduledTriggers(tick)).toEqual({ triggered: 1 });
    await db.update(issues).set({ status: "done", completedAt: tick }).where(eq(issues.companyId, companyId));

    const nextTick = new Date(tick.getTime() + 30_000);
    await db.update(routineTriggers).set({ nextRunAt: nextTick }).where(eq(routineTriggers.id, trigger.id));
    expect(await svc.tickScheduledTriggers(nextTick)).toEqual({ triggered: 0 });
  });

  it("ignores an evaluation instant supplied in a webhook payload", async () => {
    const { companyId, routine, svc } = await seedFixture();
    const createdAt = new Date(Date.now() - 60_000);
    await db.insert(routineRuns).values({
      companyId,
      routineId: routine.id,
      source: "webhook",
      status: "completed",
      triggeredAt: createdAt,
      createdAt,
      triggerPayload: { __paperclipActivityGateEvaluation: { at: "2999-01-01T00:00:00.000Z", settling: [] } },
    });

    await expect(
      svc.evaluateActivityGate({ ...routine, activityGatePolicy: "require_external_activity" }, new Date()),
    ).resolves.toMatchObject({ windowStart: createdAt });
  });

  it("bypasses the activity gate for webhook dispatches", async () => {
    const { routine, svc } = await seedFixture();
    await db.update(routines).set({ activityGatePolicy: "require_external_activity" }).where(eq(routines.id, routine.id));
    const { trigger } = await svc.createTrigger(routine.id, { kind: "webhook", signingMode: "none" }, {});

    const run = await svc.firePublicTrigger(trigger.publicId!, { payload: { source: "test" } });

    expect(run).toMatchObject({ source: "webhook", status: "issue_created" });
  });

  // BLO-28952: `issueSvc.create` commits the execution issue on its own
  // connection, so a rollback of the dispatch transaction erases the
  // `routine_runs` row the issue's `originRunId` names — and the compensation
  // inside that transaction rolls back with it. The invariant asserted here is
  // the one that failed in production: every `routine_execution` issue must
  // resolve to a run row for its routine.
  //
  // The abort is produced for real rather than mocked: the wakeup hook runs
  // inside the dispatch transaction, at which point that session is
  // `idle in transaction`, so terminating it makes every subsequent statement
  // on the transaction fail exactly as a database-level abort does.
  it("keeps the execution issue's originRunId resolvable when the dispatch transaction rolls back", async () => {
    const { companyId, routine, svc } = await seedFixture({
      wakeup: async () => {
        await db.execute(sql`
          select pg_terminate_backend(pid)
          from pg_stat_activity
          where datname = current_database()
            and pid <> pg_backend_pid()
            and state = 'idle in transaction'
        `);
        return null;
      },
    });

    await expect(svc.runRoutine(routine.id, { source: "manual" })).rejects.toThrow();

    const executionIssue = await db
      .select({ id: issues.id, originRunId: issues.originRunId })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originId, routine.id)))
      .then((rows) => rows[0] ?? null);
    // The issue survives the rollback — that is the defect's premise, not an
    // assertion about desired behaviour.
    expect(executionIssue?.originRunId).toBeTruthy();

    const reconciledRun = await db
      .select()
      .from(routineRuns)
      .where(eq(routineRuns.id, executionIssue!.originRunId!))
      .then((rows) => rows[0] ?? null);

    expect(reconciledRun).toMatchObject({ routineId: routine.id, status: "failed" });
    expect(reconciledRun?.failureReason).toBeTruthy();
  });

  // PEN-5281: the sibling of the test above. That one stops at "the run row
  // still resolves"; this one follows the same aborted fire all the way to the
  // agent closing its execution issue `done`, which is what actually happened
  // on routine 2eae26b3 / run 6a75b5ee. The recovery left three fields
  // disagreeing about one run: `status: "completed"` next to the abort's
  // `failureReason`, and a trigger still reading "Execution failed".
  //
  // Asserting only the run's `status` passes against the broken code, so the
  // pre-state is asserted too: the test has to show the fire really was red
  // before it can mean anything by the fire being green afterwards.
  describe("carrying a terminal execution issue back onto its run and trigger", () => {
    async function abortDispatchWithTrigger() {
      const fixture = await seedFixture({
        wakeup: async () => {
          await db.execute(sql`
            select pg_terminate_backend(pid)
            from pg_stat_activity
            where datname = current_database()
              and pid <> pg_backend_pid()
              and state = 'idle in transaction'
          `);
          return null;
        },
      });
      const { trigger } = await fixture.svc.createTrigger(fixture.routine.id, {
        kind: "schedule",
        label: "Daily capacity re-check",
        cronExpression: "0 6 * * *",
        timezone: "UTC",
      }, {});

      await expect(
        fixture.svc.runRoutine(fixture.routine.id, { source: "manual", triggerId: trigger.id }),
      ).rejects.toThrow();

      const executionIssue = await db
        .select({ id: issues.id, originRunId: issues.originRunId })
        .from(issues)
        .where(and(eq(issues.companyId, fixture.companyId), eq(issues.originId, fixture.routine.id)))
        .then((rows) => rows[0] ?? null);
      expect(executionIssue?.originRunId).toBeTruthy();

      return { ...fixture, trigger, executionIssue: executionIssue! };
    }

    const readRun = (runId: string) =>
      db.select().from(routineRuns).where(eq(routineRuns.id, runId)).then((rows) => rows[0] ?? null);
    const readTrigger = (triggerId: string) =>
      db.select().from(routineTriggers).where(eq(routineTriggers.id, triggerId)).then((rows) => rows[0] ?? null);

    // The two defects are asserted in SEPARATE tests on purpose. They are
    // independent -- one is the run row, one is the trigger -- and a single
    // test stops at its first failing assertion, so the second leg would never
    // be exercised against broken code and could ship uncovered.
    async function recoverViaDoneIssue() {
      const fixture = await abortDispatchWithTrigger();

      // Pre-state: the abort is correctly red everywhere. Without this the
      // green assertions below cannot distinguish "corrected" from
      // "never was red".
      const abortedRun = await readRun(fixture.executionIssue.originRunId!);
      expect(abortedRun?.status).toBe("failed");
      expect(abortedRun?.failureReason).toBeTruthy();
      expect((await readTrigger(fixture.trigger.id))?.lastResult).toBe("Execution failed");

      // The issue survives the abort, so the agent still runs the work and
      // closes it. `routes/issues.ts` calls the service exactly like this.
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, fixture.executionIssue.id));
      await fixture.svc.syncRunStatusForIssue(fixture.executionIssue.id);
      return fixture;
    }

    it("clears the dispatch abort's failureReason once the execution issue closes done", async () => {
      const { executionIssue } = await recoverViaDoneIssue();

      const recoveredRun = await readRun(executionIssue.originRunId!);
      expect(recoveredRun?.status).toBe("completed");
      // The part a bare `.set(patch)` does not do: the abort's reason has to go.
      expect(recoveredRun?.failureReason).toBeNull();
      expect(recoveredRun?.completedAt).toBeTruthy();
    });

    it("corrects the trigger's lastResult once the execution issue closes done", async () => {
      const { trigger } = await recoverViaDoneIssue();

      // The §S8 carrier-health surface, which the run row alone never reaches.
      expect((await readTrigger(trigger.id))?.lastResult).toBe("Execution issue completed");
    });

    it("reports the fire red on the trigger when the execution issue is blocked", async () => {
      // Deliberately NOT the aborted fire: an abort already leaves the trigger
      // reading "Execution failed", so asserting that here would pass whether
      // or not this arm touches the trigger. Start from a clean dispatch, where
      // the trigger reads "Created execution issue ...", and the flip is real.
      const { svc, routine } = await seedFixture();
      const { trigger } = await svc.createTrigger(routine.id, {
        kind: "schedule",
        label: "Daily capacity re-check",
        cronExpression: "0 6 * * *",
        timezone: "UTC",
      }, {});

      const run = await svc.runRoutine(routine.id, { source: "manual", triggerId: trigger.id });
      expect(run.status).toBe("issue_created");
      expect(run.linkedIssueId).toBeTruthy();
      expect((await readTrigger(trigger.id))?.lastResult).toMatch(/^Created execution issue /);

      await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, run.linkedIssueId!));
      await svc.syncRunStatusForIssue(run.linkedIssueId!);

      const blockedRun = await readRun(run.id);
      expect(blockedRun?.status).toBe("failed");
      expect(blockedRun?.failureReason).toBe("Execution issue moved to blocked");
      // Not "Execution failed": the run row records blocked as failed, but the
      // trigger is the carrier-health surface and a dependency wait is not a
      // failed firing.
      expect((await readTrigger(trigger.id))?.lastResult).toBe("Execution issue blocked");
    });

    it("leaves a newer fire's result on the trigger when an older issue closes late", async () => {
      const { companyId, routine, svc, trigger, executionIssue } = await abortDispatchWithTrigger();
      const runId = executionIssue.originRunId!;
      const abortedRun = await readRun(runId);

      // A later firing now owns what the trigger reports. Correcting the
      // trigger from the older run would clobber that result and rewind
      // `lastFiredAt` to the older fire.
      const newerFiredAt = new Date(abortedRun!.triggeredAt.getTime() + 60 * 60 * 1000);
      await db.insert(routineRuns).values({
        id: randomUUID(),
        companyId,
        routineId: routine.id,
        triggerId: trigger.id,
        source: "schedule",
        status: "issue_created",
        triggeredAt: newerFiredAt,
      });
      await db
        .update(routineTriggers)
        .set({ lastFiredAt: newerFiredAt, lastResult: "Created execution issue NEWER" })
        .where(eq(routineTriggers.id, trigger.id));

      await db.update(issues).set({ status: "done" }).where(eq(issues.id, executionIssue.id));
      await svc.syncRunStatusForIssue(executionIssue.id);

      const triggerRow = await readTrigger(trigger.id);
      expect(triggerRow?.lastResult).toBe("Created execution issue NEWER");
      expect(triggerRow?.lastFiredAt).toEqual(newerFiredAt);

      // The older run itself is still corrected -- it is its own row.
      const recoveredRun = await readRun(runId);
      expect(recoveredRun?.status).toBe("completed");
      expect(recoveredRun?.failureReason).toBeNull();
    });

    // Ally review on #3276: the trigger-level guard above does not cover the
    // ROUTINE row. A newer fire can arrive on a path this trigger never sees --
    // a manual run carries `triggerId: null` yet still advances
    // `routines.lastTriggeredAt` -- so a correction that went through
    // `updateRoutineTouchedState` would rewind the routine to the older fire
    // and make a live routine read as if it had not run since. Same defect,
    // one table over.
    it("does not rewind the routine's lastTriggeredAt when a newer untriggered run exists", async () => {
      const { companyId, routine, svc, trigger, executionIssue } = await abortDispatchWithTrigger();
      const runId = executionIssue.originRunId!;
      const abortedRun = await readRun(runId);

      const readRoutine = () =>
        db.select().from(routines).where(eq(routines.id, routine.id)).then((rows) => rows[0] ?? null);

      // The newer fire is seeded rather than dispatched: this fixture's wakeup
      // hook aborts EVERY dispatch, so a second `runRoutine` would abort too
      // and never advance anything. What matters is the shape -- a manual run
      // carries `triggerId: null`, and the dispatch path still advances
      // `routines.lastTriggeredAt` for it.
      const newerTriggeredAt = new Date(abortedRun!.triggeredAt.getTime() + 60 * 60 * 1000);
      await db.insert(routineRuns).values({
        id: randomUUID(),
        companyId,
        routineId: routine.id,
        triggerId: null,
        source: "manual",
        status: "issue_created",
        triggeredAt: newerTriggeredAt,
      });
      await db.update(routines).set({ lastTriggeredAt: newerTriggeredAt })
        .where(eq(routines.id, routine.id));

      await db.update(issues).set({ status: "done" }).where(eq(issues.id, executionIssue.id));
      await svc.syncRunStatusForIssue(executionIssue.id);

      // The routine must still report the manual fire as its latest.
      expect((await readRoutine())?.lastTriggeredAt).toEqual(newerTriggeredAt);
      // The trigger's OWN newest fire is still the aborted one, so its
      // `lastResult` is corrected -- the two guards are independent.
      expect((await readTrigger(trigger.id))?.lastResult).toBe("Execution issue completed");
      expect((await readRun(runId))?.status).toBe("completed");
    });

    it("finalizes a run without a link when its execution issue closes", async () => {
      const { svc, executionIssue } = await abortDispatchWithTrigger();
      await db.update(routineRuns).set({ linkedIssueId: null }).where(eq(routineRuns.id, executionIssue.originRunId!));

      await db.update(issues).set({ status: "done" }).where(eq(issues.id, executionIssue.id));
      await svc.syncRunStatusForIssue(executionIssue.id);

      expect(await readRun(executionIssue.originRunId!)).toMatchObject({ status: "completed", failureReason: null });
    });

    // BLO-68653: a plugin can patch `originRunId`, so the sync must not finalize a run of another issue or routine.
    it("does not finalize a run of another issue or routine, and tolerates a non-uuid originRunId", async () => {
      const { companyId, routine, svc, executionIssue } = await abortDispatchWithTrigger();
      const [otherIssue] = await db.insert(issues).values({ companyId, title: "Other issue", status: "todo" }).returning();
      const otherRoutine = (await seedFixture()).routine;
      const base = { companyId, triggerId: null, source: "manual", status: "issue_created", triggeredAt: new Date() };
      const foreignRuns = await db.insert(routineRuns).values([
        { ...base, routineId: routine.id, linkedIssueId: otherIssue!.id },
        { ...base, routineId: otherRoutine.id },
      ]).returning();

      for (const originRunId of [...foreignRuns.map((run) => run.id), "not-a-uuid"]) {
        await db.update(issues).set({ status: "done", originRunId }).where(eq(issues.id, executionIssue.id));
        await expect(svc.syncRunStatusForIssue(executionIssue.id)).resolves.toBeNull();
      }
      for (const run of foreignRuns) expect((await readRun(run.id))?.status).toBe("issue_created");
    });
  });
});
