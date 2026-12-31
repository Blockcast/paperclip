import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { eq, ne, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentTaskSessions,
  agentWakeupRequests,
  agents,
  companies,
  companySkills,
  createDb,
  documentRevisions,
  documents,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issuePlanDecompositions,
  issueThreadInteractions,
  issues,
  projects,
  projectWorkspaces,
  workspaceOperations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { cleanupHeartbeatTestState } from "./helpers/cleanup-heartbeat-test-state.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { instanceSettingsService } from "../services/instance-settings.ts";
import { issueService } from "../services/issues.ts";
import { issueRoutes, wakePlanAcceptancesDeferredByStaleClaims } from "../routes/issues.ts";
import { errorHandler } from "../middleware/index.ts";

const execFileAsync = promisify(execFile);

const adapterExecute = vi.hoisted(() =>
  vi.fn<
    (ctx: {
      runtime: { sessionId: string | null; sessionParams: Record<string, unknown> | null };
      context: Record<string, unknown>;
    }) => Promise<{
      exitCode: number;
      signal: string | null;
      timedOut: boolean;
      sessionParams?: Record<string, unknown>;
      sessionDisplayId?: string;
      summary?: string;
      resultJson?: Record<string, unknown>;
      provider: string;
      model: string;
    }>
  >(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    sessionParams: { sessionId: "fresh-session" },
    sessionDisplayId: "fresh-session",
    summary: "Accepted plan workspace refresh test run.",
    resultJson: { summary: "Accepted plan workspace refresh test run." },
    provider: "test",
    model: "test-model",
  })),
);

const allowPenstockGate = {
  checkAdapter: async () => ({ allow: true as const }),
  _resetForTesting: () => {},
};

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({
    type: "codex_local",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  findActiveServerAdapter: () => ({
    type: "codex_local",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  listAdapterModelProfiles: async () => [],
  runningProcesses: new Map(),
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres accepted-plan workspace refresh tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

async function runGit(cwd: string, args: string[]) {
  const result = await execFileAsync("git", args, { cwd });
  return result.stdout.trim();
}

async function createGitRepo() {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-accepted-plan-repo-"));
  await runGit(repoRoot, ["init"]);
  await runGit(repoRoot, ["checkout", "-B", "master"]);
  await runGit(repoRoot, ["config", "user.email", "paperclip-test@example.com"]);
  await runGit(repoRoot, ["config", "user.name", "Paperclip Test"]);
  await writeFile(path.join(repoRoot, "README.md"), "accepted plan workspace refresh\n");
  await runGit(repoRoot, ["add", "README.md"]);
  await runGit(repoRoot, ["commit", "-m", "initial"]);
  return repoRoot;
}

async function createGitRepoWithOrigin() {
  const repoRoot = await createGitRepo();
  const originRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-accepted-plan-origin-"));
  await runGit(originRoot, ["init", "--bare"]);
  await runGit(repoRoot, ["remote", "add", "origin", originRoot]);
  await runGit(repoRoot, ["push", "-u", "origin", "master"]);
  await runGit(repoRoot, ["fetch", "origin", "master"]);
  return { repoRoot, originRoot };
}

describeEmbeddedPostgres("accepted plan workspace refresh", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempRoots: string[] = [];
  const heartbeatServices = new Set<ReturnType<typeof heartbeatService>>();
  const createHeartbeat = (options?: Parameters<typeof heartbeatService>[1]) => {
    const service = heartbeatService(db, options);
    heartbeatServices.add(service);
    return service;
  };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-accepted-plan-workspace-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
    adapterExecute.mockClear();
    const servicesToDrain = [...heartbeatServices];
    await cleanupHeartbeatTestState(db, {
      async drainInFlightExecutions(timeoutMs) {
        await Promise.all(servicesToDrain.map((service) => service.drainInFlightExecutions(timeoutMs)));
      },
    });
    heartbeatServices.clear();
    while (tempRoots.length > 0) {
      const root = tempRoots.pop();
      if (root) await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  afterAll(async () => {
    await db.$client.end();
    await tempDb?.cleanup();
  });

  async function seedAcceptedPlanClaim(args: {
    companyId: string;
    issueId: string;
    ownerAgentId: string;
    status?: "in_flight" | "completed";
  }) {
    const documentId = randomUUID();
    const revisionId = randomUUID();

    await db.insert(documents).values({
      id: documentId,
      companyId: args.companyId,
      title: "Plan",
      format: "markdown",
      latestBody: "Plan body",
      latestRevisionId: revisionId,
      latestRevisionNumber: 1,
      createdByAgentId: args.ownerAgentId,
      updatedByAgentId: args.ownerAgentId,
    });
    await db.insert(documentRevisions).values({
      id: revisionId,
      companyId: args.companyId,
      documentId,
      revisionNumber: 1,
      title: "Plan",
      format: "markdown",
      body: "Plan body",
      createdByAgentId: args.ownerAgentId,
    });
    await db.insert(issueDocuments).values({
      companyId: args.companyId,
      issueId: args.issueId,
      documentId,
      key: "plan",
    });
    await db.insert(issuePlanDecompositions).values({
      companyId: args.companyId,
      sourceIssueId: args.issueId,
      acceptedPlanRevisionId: revisionId,
      status: args.status ?? "in_flight",
      requestFingerprint: `claim:${args.issueId}`,
      requestedChildCount: 1,
      requestedChildren: [{ title: "child-1" }],
      childIssueIds: [],
      ownerAgentId: args.ownerAgentId,
      updatedAt: new Date(),
      ...(args.status === "completed" ? { completedAt: new Date() } : {}),
    });
  }

  async function seedAcceptedPlanAcceptance(args: {
    companyId: string;
    issueId: string;
    ownerAgentId: string;
  }) {
    const documentId = randomUUID();
    const revisionId = randomUUID();
    const interactionId = randomUUID();

    await db.insert(documents).values({
      id: documentId,
      companyId: args.companyId,
      title: "Plan",
      format: "markdown",
      latestBody: "Plan body",
      latestRevisionId: revisionId,
      latestRevisionNumber: 1,
      createdByAgentId: args.ownerAgentId,
      updatedByAgentId: args.ownerAgentId,
    });
    await db.insert(documentRevisions).values({
      id: revisionId,
      companyId: args.companyId,
      documentId,
      revisionNumber: 1,
      title: "Plan",
      format: "markdown",
      body: "Plan body",
      createdByAgentId: args.ownerAgentId,
    });
    await db.insert(issueDocuments).values({
      companyId: args.companyId,
      issueId: args.issueId,
      documentId,
      key: "plan",
    });
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId: args.companyId,
      issueId: args.issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        prompt: "Approve this plan?",
        target: {
          type: "issue_document",
          issueId: args.issueId,
          documentId,
          key: "plan",
          revisionId,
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

    return revisionId;
  }

  it("realizes an isolated workspace and drops stale shared task-session params before executing", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const sharedExecutionWorkspaceId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);

    await instanceSettingsService(db).updateExperimental({
      enableIsolatedWorkspaces: true,
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Accepted Plan Workspace Refresh",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: repoRoot,
      isPrimary: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(executionWorkspaces).values({
      id: sharedExecutionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Shared planning workspace",
      status: "active",
      cwd: repoRoot,
      providerType: "local_fs",
      providerRef: repoRoot,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Implement accepted plan",
      status: "in_progress",
      workMode: "planning",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      identifier: "PAP-9122",
      executionWorkspaceId: sharedExecutionWorkspaceId,
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType: "codex_local",
      taskKey: issueId,
      sessionParamsJson: {
        sessionId: "stale-shared-session",
        cwd: repoRoot,
        workspaceId: projectWorkspaceId,
      },
      sessionDisplayId: "stale-shared-session",
    });
    adapterExecute.mockImplementationOnce(async () => {
      await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, issueId));
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        sessionParams: { sessionId: "fresh-session" },
        sessionDisplayId: "fresh-session",
        summary: "Accepted plan workspace refresh test run.",
        resultJson: { summary: "Accepted plan workspace refresh test run." },
        provider: "test",
        model: "test-model",
      };
    });

    const heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const run = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_commented",
        interactionKind: "request_confirmation",
        interactionStatus: "accepted",
        forceFreshSession: true,
        workspaceRefreshReason: "accepted_plan_confirmation",
      },
    });

    expect(run).not.toBeNull();
    await vi.waitFor(async () => {
      const latest = await heartbeat.getRun(run!.id);
      expect(latest?.status, JSON.stringify({
        error: latest?.error,
        resultError: latest?.resultError,
        resultJson: latest?.resultJson,
      })).toBe("succeeded");
    }, { timeout: 60_000 });

    expect(adapterExecute).toHaveBeenCalledTimes(1);
    const adapterInput = adapterExecute.mock.calls[0]?.[0] as {
      runtime: { sessionId: string | null; sessionParams: Record<string, unknown> | null };
      context: Record<string, unknown>;
    };
    expect(adapterInput.runtime.sessionId).toBeNull();
    expect(adapterInput.runtime.sessionParams).toBeNull();
    expect(adapterInput.context.paperclipWorkspace).toEqual(expect.objectContaining({
      mode: "isolated_workspace",
      strategy: "git_worktree",
    }));
    expect((adapterInput.context.paperclipWorkspace as { cwd: string }).cwd).not.toBe(repoRoot);

    const refreshedIssue = await db
      .select({
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspaceSettings: issues.executionWorkspaceSettings,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(refreshedIssue?.executionWorkspaceId).toBeTruthy();
    expect(refreshedIssue?.executionWorkspaceId).not.toBe(sharedExecutionWorkspaceId);
    expect(refreshedIssue?.executionWorkspaceSettings).toMatchObject({
      mode: "isolated_workspace",
    });

    const isolatedRows = await db
      .select()
      .from(executionWorkspaces)
      .where(ne(executionWorkspaces.id, sharedExecutionWorkspaceId));
    expect(isolatedRows).toHaveLength(1);
    expect(isolatedRows[0]).toMatchObject({
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      sourceIssueId: issueId,
    });
    expect(isolatedRows[0]?.cwd).not.toBe(repoRoot);
  }, 120_000);

  it("keeps accepted-plan children strategy-only until first realization after the base ref moves", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const sourceIssueId = randomUUID();
    const agentId = randomUUID();
    const { repoRoot, originRoot } = await createGitRepoWithOrigin();
    tempRoots.push(repoRoot, originRoot);

    await instanceSettingsService(db).updateExperimental({
      enableIsolatedWorkspaces: true,
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Accepted Plan Branch Freshness",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: repoRoot,
      isPrimary: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Planning source issue",
      status: "in_progress",
      workMode: "planning",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      identifier: "PAP-1584",
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
        workspaceStrategy: {
          type: "git_worktree",
          baseRef: "origin/master",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const heartbeat = createHeartbeat();
    adapterExecute.mockImplementationOnce(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      sessionParams: { sessionId: "planning-source-session" },
      sessionDisplayId: "planning-source-session",
      summary: "Realized the planning source workspace.",
      resultJson: { summary: "Realized the planning source workspace." },
      provider: "test",
      model: "test-model",
    }));

    const sourceRun = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      contextSnapshot: {
        issueId: sourceIssueId,
        taskId: sourceIssueId,
        wakeReason: "issue_commented",
        skipIssueComment: true,
      },
    });
    expect(sourceRun).not.toBeNull();
    await vi.waitFor(async () => {
      const latest = await heartbeat.getRun(sourceRun!.id);
      if (latest && !["queued", "running"].includes(latest.status) && latest.status !== "succeeded") {
        throw new Error(
          `Planning source run failed: ${latest.errorCode ?? "unknown"}: ${latest.error ?? "unknown"} ${JSON.stringify(latest.resultJson)}`,
        );
      }
      expect(latest?.status).toBe("succeeded");
    }, { timeout: 60_000 });

    const sourceWorkspace = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.sourceIssueId, sourceIssueId))
      .then((rows) => rows[0] ?? null);
    expect(sourceWorkspace).toMatchObject({
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      baseRef: "origin/master",
    });
    expect(sourceWorkspace?.branchName).toBeTruthy();

    await writeFile(path.join(repoRoot, "base-moved.txt"), "base moved after planning\n");
    await runGit(repoRoot, ["add", "base-moved.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Move base after planning"]);
    const movedBaseSha = await runGit(repoRoot, ["rev-parse", "HEAD"]);
    await runGit(repoRoot, ["push", "origin", "HEAD:master"]);
    await runGit(repoRoot, ["fetch", "origin", "master"]);

    const acceptedPlanRevisionId = await seedAcceptedPlanAcceptance({
      companyId,
      issueId: sourceIssueId,
      ownerAgentId: agentId,
    });
    const decomposition = await issueService(db).decomposeAcceptedPlan(sourceIssueId, {
      acceptedPlanRevisionId,
      children: [
        {
          title: "Implement approved child after base move",
          status: "todo",
          workMode: "standard",
          priority: "medium",
          assigneeAgentId: agentId,
        },
      ],
      actorAgentId: agentId,
    });
    const childIssueId = decomposition.childIssueIds[0];
    expect(childIssueId).toBeTruthy();

    const childBeforeRun = await db
      .select({
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
        executionWorkspaceSettings: issues.executionWorkspaceSettings,
      })
      .from(issues)
      .where(eq(issues.id, childIssueId!))
      .then((rows) => rows[0] ?? null);
    expect(childBeforeRun?.executionWorkspaceId).toBeNull();
    expect(childBeforeRun?.executionWorkspacePreference).toBeNull();
    expect(childBeforeRun?.executionWorkspaceSettings).toMatchObject({
      mode: "isolated_workspace",
      workspaceStrategy: {
        type: "git_worktree",
        baseRef: "origin/master",
        branchTemplate: "{{issue.identifier}}-{{slug}}",
      },
    });

    let childRunWorkspace:
      | { cwd: string; branchName: string; executionWorkspaceId: string }
      | null = null;
    adapterExecute.mockImplementationOnce(async (input) => {
      const context = (input as { context?: Record<string, unknown> }).context ?? {};
      const workspace = context.paperclipWorkspace as Record<string, unknown> | undefined;
      const cwd = typeof workspace?.cwd === "string" ? workspace.cwd : null;
      const branchName = typeof workspace?.branchName === "string" ? workspace.branchName : null;
      const executionWorkspaceId =
        typeof context.executionWorkspaceId === "string" ? context.executionWorkspaceId : null;
      if (!cwd || !branchName || !executionWorkspaceId) {
        throw new Error("Accepted-plan child run did not receive a realized workspace");
      }
      childRunWorkspace = { cwd, branchName, executionWorkspaceId };
      expect(branchName).not.toBe(sourceWorkspace?.branchName);
      await expect(runGit(cwd, ["rev-parse", "HEAD"])).resolves.toBe(movedBaseSha);
      await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, childIssueId!));
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        sessionParams: { sessionId: "child-session" },
        sessionDisplayId: "child-session",
        summary: "Child realized from the moved base.",
        resultJson: { summary: "Child realized from the moved base." },
        provider: "test",
        model: "test-model",
      };
    });

    const childRun = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_assigned",
      contextSnapshot: {
        issueId: childIssueId,
        taskId: childIssueId,
        wakeReason: "issue_assigned",
        skipIssueComment: true,
      },
    });
    expect(childRun).not.toBeNull();
    await vi.waitFor(async () => {
      const latest = await heartbeat.getRun(childRun!.id);
      expect(latest?.status).toBe("succeeded");
    }, { timeout: 60_000 });

    expect(childRunWorkspace).not.toBeNull();
    expect(childRunWorkspace?.executionWorkspaceId).not.toBe(sourceWorkspace?.id);
    const childAfterRun = await db
      .select({ executionWorkspaceId: issues.executionWorkspaceId })
      .from(issues)
      .where(eq(issues.id, childIssueId!))
      .then((rows) => rows[0] ?? null);
    expect(childAfterRun?.executionWorkspaceId).toBe(childRunWorkspace?.executionWorkspaceId);
  }, 120_000);

  it("forces a fresh session and suppresses accepted-plan continuation when another issue owns the in-flight claim", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const issueId = randomUUID();
    const otherPlanningIssueId = randomUUID();
    const agentId = randomUUID();
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);

    await instanceSettingsService(db).updateExperimental({
      enableIsolatedWorkspaces: false,
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Accepted Plan Routing",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: repoRoot,
      isPrimary: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(issues).values([
      {
        id: issueId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Later planning wake",
        status: "in_progress",
        workMode: "planning",
        priority: "medium",
        responsibleUserId: "responsible-user",
        assigneeAgentId: agentId,
        identifier: "PAP-9301",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: otherPlanningIssueId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Earlier accepted plan",
        status: "in_progress",
        workMode: "planning",
        priority: "medium",
        responsibleUserId: "responsible-user",
        assigneeAgentId: agentId,
        identifier: "PAP-9302",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    await seedAcceptedPlanClaim({
      companyId,
      issueId: otherPlanningIssueId,
      ownerAgentId: agentId,
      status: "in_flight",
    });
    await db.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType: "codex_local",
      taskKey: issueId,
      sessionParamsJson: {
        sessionId: "stale-cross-issue-session",
        cwd: repoRoot,
      },
      sessionDisplayId: "stale-cross-issue-session",
    });
    adapterExecute.mockImplementationOnce(async () => {
      await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, issueId));
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        sessionParams: { sessionId: "fresh-session" },
        sessionDisplayId: "fresh-session",
        summary: "Suppressed cross-issue accepted-plan continuation.",
        resultJson: { summary: "Suppressed cross-issue accepted-plan continuation." },
        provider: "test",
        model: "test-model",
      };
    });

    const heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const run = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      payload: {
        issueId,
        interactionId: "interaction-cross-issue",
        interactionKind: "request_confirmation",
        interactionStatus: "accepted",
        mutation: "interaction",
      },
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_blockers_resolved",
        interactionKind: "request_confirmation",
        interactionStatus: "accepted",
      },
    });

    expect(run).not.toBeNull();
    await vi.waitFor(async () => {
      const latest = await heartbeat.getRun(run!.id);
      expect(latest?.status, JSON.stringify({
        error: latest?.error,
        resultError: latest?.resultError,
        resultJson: latest?.resultJson,
      })).toBe("succeeded");
    }, { timeout: 60_000 });

    expect(adapterExecute).toHaveBeenCalledTimes(1);
    const adapterInput = adapterExecute.mock.calls[0]?.[0] as {
      runtime: { sessionId: string | null; sessionParams: Record<string, unknown> | null };
      context: Record<string, unknown>;
    };
    expect(adapterInput.runtime.sessionId).toBeNull();
    expect(adapterInput.runtime.sessionParams).toBeNull();
    expect(adapterInput.context.acceptedPlanWakeRouting).toEqual(expect.objectContaining({
      reason: "other_issue_claim_in_flight",
      otherActiveClaimIssueId: otherPlanningIssueId,
      otherActiveClaimIdentifier: "PAP-9302",
    }));
    expect(adapterInput.context.paperclipTaskMarkdown).toContain("Make the plan only.");
    expect(adapterInput.context.paperclipTaskMarkdown).toContain(
      "in-flight plan decomposition claim on \"PAP-9302\"",
    );
    expect(adapterInput.context.paperclipWake).toMatchObject({ acceptedPlanDeferredFor: "PAP-9302" });
    expect(adapterInput.context.paperclipTaskMarkdown).not.toContain("Create child issues from the approved plan only");
  }, 120_000);

  it("guards cross-issue accepted-plan retries even when the waking issue is standard work mode", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const issueId = randomUUID();
    const otherPlanningIssueId = randomUUID();
    const agentId = randomUUID();
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);

    await instanceSettingsService(db).updateExperimental({
      enableIsolatedWorkspaces: false,
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Accepted Plan Routing",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: repoRoot,
      isPrimary: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(issues).values([
      {
        id: issueId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Implementation wake after accepted plan",
        status: "in_progress",
        workMode: "standard",
        priority: "medium",
        responsibleUserId: "responsible-user",
        assigneeAgentId: agentId,
        identifier: "PAP-9401",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: otherPlanningIssueId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Earlier accepted plan",
        status: "in_progress",
        workMode: "planning",
        priority: "medium",
        responsibleUserId: "responsible-user",
        assigneeAgentId: agentId,
        identifier: "PAP-9402",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    await seedAcceptedPlanClaim({
      companyId,
      issueId: otherPlanningIssueId,
      ownerAgentId: agentId,
      status: "in_flight",
    });
    await db.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType: "codex_local",
      taskKey: issueId,
      sessionParamsJson: {
        sessionId: "stale-standard-cross-issue-session",
        cwd: repoRoot,
      },
      sessionDisplayId: "stale-standard-cross-issue-session",
    });
    adapterExecute.mockImplementationOnce(async () => {
      await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, issueId));
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        sessionParams: { sessionId: "fresh-session" },
        sessionDisplayId: "fresh-session",
        summary: "Suppressed cross-issue accepted-plan continuation for a standard-work wake.",
        resultJson: { summary: "Suppressed cross-issue accepted-plan continuation for a standard-work wake." },
        provider: "test",
        model: "test-model",
      };
    });

    const heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const run = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: {
        issueId,
        interactionId: "interaction-standard-cross-issue",
        interactionKind: "request_confirmation",
        interactionStatus: "accepted",
        mutation: "interaction",
      },
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_commented",
        interactionKind: "request_confirmation",
        interactionStatus: "accepted",
        forceFreshSession: true,
        workspaceRefreshReason: "accepted_plan_confirmation",
      },
    });

    expect(run).not.toBeNull();
    await vi.waitFor(async () => {
      const latest = await heartbeat.getRun(run!.id);
      expect(latest?.status, JSON.stringify({
        error: latest?.error,
        resultError: latest?.resultError,
        resultJson: latest?.resultJson,
      })).toBe("succeeded");
    }, { timeout: 60_000 });

    expect(adapterExecute).toHaveBeenCalledTimes(1);
    const adapterInput = adapterExecute.mock.calls[0]?.[0] as {
      runtime: { sessionId: string | null; sessionParams: Record<string, unknown> | null };
      context: Record<string, unknown>;
    };
    expect(adapterInput.runtime.sessionId).toBeNull();
    expect(adapterInput.runtime.sessionParams).toBeNull();
    expect(adapterInput.context.acceptedPlanWakeRouting).toEqual(expect.objectContaining({
      reason: "other_issue_claim_in_flight",
      otherActiveClaimIssueId: otherPlanningIssueId,
      otherActiveClaimIdentifier: "PAP-9402",
    }));
    expect(adapterInput.context.paperclipTaskMarkdown).toContain("Issue: \"PAP-9401\"");
    expect(adapterInput.context.paperclipTaskMarkdown).toContain(
      "in-flight plan decomposition claim on \"PAP-9402\"",
    );
    expect(adapterInput.context.paperclipWake).toMatchObject({ acceptedPlanDeferredFor: "PAP-9402" });
    expect(adapterInput.context.paperclipTaskMarkdown).not.toContain("Create child issues from the approved plan only");
  }, 120_000);

  it.each([
    { name: "a newer card rejected later", createdMs: 1_000, resolvedMs: 2_000, accepted: "plan", voided: true },
    { name: "a rejection older than the approval", createdMs: 1_000, resolvedMs: -1_000, accepted: "plan", voided: false },
    { name: "an older leftover card rejected later", createdMs: -60_000, resolvedMs: 2_000, accepted: "plan", voided: false },
    { name: "a later non-plan confirmation", createdMs: 1_000, resolvedMs: 2_000, accepted: "other", voided: true },
  ])("applies $name to a queued acceptance", async ({ createdMs, resolvedMs, accepted, voided }) => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Rejected follow-up plan",
      status: "in_progress",
      workMode: "planning",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      identifier: "PAP-9601",
    });
    await seedAcceptedPlanAcceptance({ companyId, issueId, ownerAgentId: agentId });
    const [planCard] = await db
      .select({ id: issueThreadInteractions.id, createdAt: issueThreadInteractions.createdAt })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.issueId, issueId));
    const otherCardId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: otherCardId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee",
      payload: { version: 1, prompt: "Run the migration?" },
      result: { version: 1, outcome: "accepted" },
      resolvedAt: new Date(),
    });
    const interactionId = accepted === "plan" ? planCard!.id : otherCardId;
    await db.insert(issueThreadInteractions).values({
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "rejected",
      continuationPolicy: "wake_assignee_on_accept",
      payload: {
        version: 1,
        prompt: "Approve the revised plan?",
        target: { type: "issue_document", issueId, key: "plan", revisionId: randomUUID() },
      },
      result: { version: 1, outcome: "rejected" },
      createdAt: new Date(planCard!.createdAt.getTime() + createdMs),
      resolvedAt: new Date(Date.now() + resolvedMs),
    });
    adapterExecute.mockImplementationOnce(async () => {
      await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, issueId));
      return { exitCode: 0, signal: null, timedOut: false, summary: "ok", resultJson: { summary: "ok" }, provider: "test", model: "test-model" };
    });

    const heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const run = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId, mutation: "interaction" },
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_commented",
        interactionId,
        interactionKind: "request_confirmation",
        interactionStatus: "accepted",
        workspaceRefreshReason: "accepted_plan_confirmation",
      },
    });

    await vi.waitFor(async () => {
      const latest = await heartbeat.getRun(run!.id);
      expect(latest?.status, JSON.stringify({ error: latest?.error, code: latest?.errorCode })).toBe("succeeded");
    }, { timeout: 60_000 });
    const adapterInput = adapterExecute.mock.calls[0]?.[0] as { context: Record<string, unknown> };
    expect(adapterInput.context.paperclipTaskMarkdown).toContain(
      voided ? "Make the plan only." : "Create child issues from the approved plan only",
    );
    expect(adapterInput.context.paperclipWake).toMatchObject({
      acceptedPlanContinuation: !voided,
      planRejected: voided,
      // Only the voided plan approval loses its interaction; another accepted confirmation keeps it.
      interactionStatus: voided && accepted === "plan" ? null : "accepted",
    });
  }, 120_000);

  it("preserves accepted-plan continuation resume state when the wake issue owns the in-flight claim", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);

    await instanceSettingsService(db).updateExperimental({
      enableIsolatedWorkspaces: false,
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Accepted Plan Retry",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: repoRoot,
      isPrimary: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Accepted plan retry",
      status: "in_progress",
      workMode: "planning",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      identifier: "PAP-9303",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await seedAcceptedPlanClaim({
      companyId,
      issueId,
      ownerAgentId: agentId,
      status: "in_flight",
    });
    await db.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType: "codex_local",
      taskKey: issueId,
      sessionParamsJson: {
        sessionId: "accepted-plan-retry-session",
        cwd: repoRoot,
      },
      sessionDisplayId: "accepted-plan-retry-session",
    });
    adapterExecute.mockImplementationOnce(async () => {
      await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, issueId));
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        sessionParams: { sessionId: "accepted-plan-retry-session" },
        sessionDisplayId: "accepted-plan-retry-session",
        summary: "Resumed accepted-plan continuation for the same issue.",
        resultJson: { summary: "Resumed accepted-plan continuation for the same issue." },
        provider: "test",
        model: "test-model",
      };
    });

    const heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const run = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      payload: {
        issueId,
        interactionId: "interaction-same-issue",
        interactionKind: "request_confirmation",
        interactionStatus: "accepted",
        mutation: "interaction",
      },
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_blockers_resolved",
        interactionKind: "request_confirmation",
        interactionStatus: "accepted",
      },
    });

    expect(run).not.toBeNull();
    await vi.waitFor(async () => {
      const latest = await heartbeat.getRun(run!.id);
      expect(latest?.status).toBe("succeeded");
    }, { timeout: 60_000 });

    expect(adapterExecute).toHaveBeenCalledTimes(1);
    const adapterInput = adapterExecute.mock.calls[0]?.[0] as {
      runtime: { sessionId: string | null; sessionParams: Record<string, unknown> | null };
      context: Record<string, unknown>;
    };
    expect(adapterInput.runtime.sessionId).toBe("accepted-plan-retry-session");
    expect(adapterInput.context.acceptedPlanWakeRouting).toBeUndefined();
    expect(adapterInput.context.paperclipTaskMarkdown).toContain("Create child issues from the approved plan only");
  }, 120_000);

  it.each([
    ["at work", true],
    ["done", false],
  ])("handles an acceptance once when the claim completes while the deferral is saved, and its wake finds the run %s", async (_, wokenAtWork) => {
    const companyId = randomUUID();
    const claimIssueId = randomUUID();
    const deferredIssueId = randomUUID();
    const agentId = randomUUID();

    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const planningIssue = {
      companyId,
      status: "in_progress",
      workMode: "planning",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
    };
    await db.insert(issues).values([
      { ...planningIssue, id: claimIssueId, title: "Earlier accepted plan", identifier: "PAP-9601" },
      { ...planningIssue, id: deferredIssueId, title: "Later accepted plan", identifier: "PAP-9602" },
    ]);
    await seedAcceptedPlanClaim({ companyId, issueId: claimIssueId, ownerAgentId: agentId });
    // Completes the claim in the same statement that saves the deferral.
    await db.execute(sql`
      create function complete_claim_on_deferral() returns trigger language plpgsql as $$
      begin
        update issue_plan_decompositions set status = 'completed' where company_id = new.company_id;
        return new;
      end $$`);
    await db.execute(sql`
      create trigger complete_claim_on_deferral after update on heartbeat_runs for each row
      when (new.context_snapshot -> 'acceptedPlanWakeRouting' is not null)
      execute function complete_claim_on_deferral()`);
    try {
      const heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
      const acceptance = {
        issueId: deferredIssueId,
        interactionId: randomUUID(),
        interactionKind: "request_confirmation",
        interactionStatus: "accepted",
      };
      const revisionId = randomUUID();
      const planReviewInteraction = {
        id: acceptance.interactionId,
        status: "accepted",
        acceptedTargetRevision: { type: "issue_document", issueId: deferredIssueId, key: "plan", revisionId },
      };
      // The claim's completion can see the deferral before the run drops it, and then queues one more wake.
      const rewake = () =>
        heartbeat.wakeup(agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "issue_commented",
          payload: { ...acceptance, mutation: "interaction", deferredPlanAcceptanceId: acceptance.interactionId },
          contextSnapshot: {
            ...acceptance,
            taskId: deferredIssueId,
            wakeReason: "issue_commented",
            source: "issue.accepted_plan_decomposition",
            forceFreshSession: true,
            workspaceRefreshReason: "accepted_plan_confirmation",
            rewokenPlanRevisionId: revisionId,
          },
        });
      const finish = adapterExecute.getMockImplementation()!;
      if (wokenAtWork) {
        adapterExecute.mockImplementationOnce(async (input) => {
          await rewake();
          return finish(input);
        });
      }
      const run = await heartbeat.wakeup(agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_commented",
        payload: { ...acceptance, mutation: "interaction" },
        contextSnapshot: { ...acceptance, planReviewInteraction, taskId: deferredIssueId, wakeReason: "issue_commented" },
      });
      await vi.waitFor(async () => {
        expect((await heartbeat.getRun(run!.id))?.status).toBe("succeeded");
      }, { timeout: 60_000 });
      const context = adapterExecute.mock.calls[0]![0].context;
      expect(context.acceptedPlanWakeRouting).toBeUndefined();
      expect(context.paperclipTaskMarkdown).toContain("Create child issues from the approved plan only");

      // Whenever it comes, the claim's own wake runs nothing more.
      if (!wokenAtWork) await rewake();
      await vi.waitFor(async () => {
        const [woken] = await db
          .select({ wakeStatus: agentWakeupRequests.status, runStatus: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
          .from(agentWakeupRequests)
          .leftJoin(heartbeatRuns, eq(heartbeatRuns.id, agentWakeupRequests.runId))
          .where(sql`${agentWakeupRequests.payload} ->> 'deferredPlanAcceptanceId' = ${acceptance.interactionId}`);
        expect(woken).toMatchObject({ runStatus: "cancelled", errorCode: "accepted_plan_handled_by_deferred_run" });
      }, { timeout: 60_000 });
      expect(adapterExecute).toHaveBeenCalledTimes(1);
    } finally {
      await db.execute(sql`drop function complete_claim_on_deferral cascade`);
    }
  }, 120_000);

  it("does not take a deferred acceptance back when it is attached to its Job again", async () => {
    const issueId = randomUUID();
    const { companyId, agentId } = await seedPlanningAgent([{ id: issueId, identifier: "PAP-9651" }]);
    const runId = randomUUID();
    const acceptedPlanWakeRouting = { runId, otherActiveClaimIssueId: randomUUID() };
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      startedAt: new Date(),
      contextSnapshot: {
        issueId,
        taskId: issueId,
        interactionKind: "request_confirmation",
        interactionStatus: "accepted",
        workspaceRefreshReason: "accepted_plan_confirmation",
        acceptedPlanWakeRouting,
      },
    });
    const heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    await heartbeat.__test_executeRunForTesting(runId, { name: "agent-job", uid: "job-uid" });
    // The claim is done, but the Job runs with the prompt that deferred the plan: the claim's re-wake is owed.
    const context = (await heartbeat.getRun(runId))!.contextSnapshot;
    expect(context).toMatchObject({ acceptedPlanWakeRouting });
    expect(context).not.toHaveProperty("acceptedPlanTakenBackByRunId");
  }, 120_000);

  it("keeps a deferred plan acceptance on retry and re-wakes it when the other claim completes", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const claimIssueId = randomUUID();
    const deferredIssueId = randomUUID();
    const agentId = randomUUID();
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);

    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Deferred Plan", status: "active" });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: repoRoot,
      isPrimary: true,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const planningIssue = {
      companyId,
      projectId,
      projectWorkspaceId,
      status: "in_progress",
      workMode: "planning",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
    };
    await db.insert(issues).values([
      { ...planningIssue, id: claimIssueId, title: "Earlier accepted plan", identifier: "PAP-9501" },
      { ...planningIssue, id: deferredIssueId, title: "Later accepted plan", identifier: "PAP-9502" },
    ]);
    const claimRevisionId = await seedAcceptedPlanAcceptance({ companyId, issueId: claimIssueId, ownerAgentId: agentId });
    await seedAcceptedPlanAcceptance({ companyId, issueId: deferredIssueId, ownerAgentId: agentId });
    const interactionId = await db
      .select({ id: issueThreadInteractions.id })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.issueId, deferredIssueId))
      .then((rows) => rows[0]!.id);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = { type: "board", userId: "local-board", source: "local_implicit", isInstanceAdmin: true };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
    const decompose = () =>
      request(app)
        .post(`/api/issues/${claimIssueId}/accepted-plan-decompositions`)
        .send({ acceptedPlanRevisionId: claimRevisionId, children: [{ title: "child-1" }] });

    // Run the decomposition once for a real claim row, then put it back in flight under the agent.
    expect((await decompose()).status).toBe(200);
    await db
      .update(issuePlanDecompositions)
      .set({ status: "in_flight", completedAt: null, ownerAgentId: agentId, ownerUserId: null })
      .where(eq(issuePlanDecompositions.sourceIssueId, claimIssueId));

    const heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const acceptance = {
      issueId: deferredIssueId,
      interactionId,
      interactionKind: "request_confirmation",
      interactionStatus: "accepted",
    };
    const run = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { ...acceptance, mutation: "interaction" },
      contextSnapshot: {
        ...acceptance,
        taskId: deferredIssueId,
        wakeReason: "issue_commented",
        workspaceRefreshReason: "accepted_plan_confirmation",
      },
    });
    const runContexts = () =>
      adapterExecute.mock.calls
        .map(([input]) => input.context)
        .filter((context) => context.interactionId === interactionId);
    await vi.waitFor(async () => {
      expect((await heartbeat.getRun(run!.id))?.status).toBe("succeeded");
    }, { timeout: 60_000 });
    expect(runContexts()).toHaveLength(1);
    // The run reads succeeded before it releases the issue's execution lock; retrying earlier deadlocks on that row.
    await vi.waitFor(async () => {
      const [row] = await db.select({ lock: issues.executionRunId }).from(issues).where(eq(issues.id, deferredIssueId));
      expect(row?.lock).toBeNull();
    }, { timeout: 60_000 });

    await db
      .update(heartbeatRuns)
      .set({ status: "failed", errorCode: "adapter_failed", error: "boom" })
      .where(eq(heartbeatRuns.id, run!.id));
    const now = new Date();
    await heartbeat.scheduleBoundedRetry(run!.id, { now, delayMs: 1_000 });
    await heartbeat.promoteDueScheduledRetries(new Date(now.getTime() + 2_000));
    await heartbeat.resumeQueuedRuns();
    await vi.waitFor(() => expect(runContexts()).toHaveLength(2), { timeout: 60_000 });
    const retry = runContexts()[1]!;
    expect(retry.paperclipWake).toMatchObject({ acceptedPlanDeferredFor: "PAP-9501", interactionStatus: "accepted" });
    expect(retry.paperclipTaskMarkdown).toContain("in-flight plan decomposition claim on \"PAP-9501\"");
    expect(retry.paperclipTaskMarkdown).not.toContain("Create child issues from the approved plan only");

    // A run can start before the claim it defers to, so the claim is dated after these runs.
    await db
      .update(issuePlanDecompositions)
      .set({ createdAt: new Date() })
      .where(eq(issuePlanDecompositions.sourceIssueId, claimIssueId));
    expect((await decompose()).status).toBe(200);
    await vi.waitFor(() => {
      const woken = runContexts().find((context) => !context.acceptedPlanWakeRouting);
      expect(woken?.issueId).toBe(deferredIssueId);
      expect(woken?.paperclipTaskMarkdown).toContain("Create child issues from the approved plan only");
    }, { timeout: 60_000 });
    // The requested wake is on record, so a replay of the decomposition wakes nothing more.
    const [claim] = await db
      .select()
      .from(issuePlanDecompositions)
      .where(eq(issuePlanDecompositions.sourceIssueId, claimIssueId));
    await expect(
      issueService(db).listPlanAcceptancesDeferredBy({
        companyId,
        sourceIssueId: claimIssueId,
        createdAt: claim!.createdAt,
      }),
    ).resolves.toEqual([]);
  }, 180_000);

  async function seedPlanningAgent(issueRows: Array<{ id: string; identifier: string }>) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values(issueRows.map((row) => ({
      ...row,
      companyId,
      title: row.identifier,
      status: "in_progress",
      workMode: "planning",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
    })));
    return { companyId, agentId };
  }

  // A claim on `claimIssueId` left in flight by `ownerRunStatus`, untouched for `idleMs`.
  async function seedStuckClaim(args: {
    companyId: string;
    agentId: string;
    claimIssueId: string;
    ownerRunStatus: string;
    idleMs: number;
  }) {
    const revisionId = await seedAcceptedPlanAcceptance({
      companyId: args.companyId,
      issueId: args.claimIssueId,
      ownerAgentId: args.agentId,
    });
    const [ownerRun] = await db
      .insert(heartbeatRuns)
      .values({ companyId: args.companyId, agentId: args.agentId, status: args.ownerRunStatus, startedAt: new Date() })
      .returning();
    const [claim] = await db
      .insert(issuePlanDecompositions)
      .values({
        companyId: args.companyId,
        sourceIssueId: args.claimIssueId,
        acceptedPlanRevisionId: revisionId,
        status: "in_flight",
        requestFingerprint: "stuck",
        ownerAgentId: args.agentId,
        ownerRunId: ownerRun!.id,
        updatedAt: new Date(Date.now() - args.idleMs),
      })
      .returning();
    return claim!;
  }

  it("sweeps only the claims that nothing is finishing, and wakes what they deferred once", async () => {
    const claimIssueId = randomUUID();
    const issueId = randomUUID();
    const { companyId, agentId } = await seedPlanningAgent([
      { id: claimIssueId, identifier: "PAP-9801" },
      { id: issueId, identifier: "PAP-9802" },
    ]);
    const hour = 60 * 60 * 1000;
    const claim = await seedStuckClaim({ companyId, agentId, claimIssueId, ownerRunStatus: "failed", idleMs: hour });
    const stale = async () =>
      (await issueService(db).listStalePlanDecompositionClaims()).filter((row) => row.companyId === companyId);
    expect((await stale()).map((row) => row.id)).toEqual([claim.id]);

    // The owner run is alive, or the claim moved a moment ago: still a live claim.
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, claim.ownerRunId!));
    expect(await stale()).toEqual([]);
    await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, claim.ownerRunId!));
    await db.update(issuePlanDecompositions).set({ updatedAt: new Date() }).where(eq(issuePlanDecompositions.id, claim.id));
    expect(await stale()).toEqual([]);
    await db.update(issuePlanDecompositions).set({ updatedAt: new Date(Date.now() - hour) }).where(eq(issuePlanDecompositions.id, claim.id));
    expect((await stale()).map((row) => row.id)).toEqual([claim.id]);

    // A plan this claim deferred before its owner run failed.
    await seedAcceptedPlanAcceptance({ companyId, issueId, ownerAgentId: agentId });
    const deferredRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: deferredRunId,
      companyId,
      agentId,
      status: "succeeded",
      startedAt: new Date(),
      contextSnapshot: {
        issueId,
        acceptedPlanWakeRouting: { runId: deferredRunId, otherActiveClaimIssueId: claimIssueId },
      },
    });
    const wakeup = vi.fn(async () => null);
    const heartbeat = { wakeup } as any;
    expect(await wakePlanAcceptancesDeferredByStaleClaims(db, heartbeat)).toBeGreaterThanOrEqual(1);
    expect(wakeup).toHaveBeenCalledWith(agentId, expect.objectContaining({
      payload: expect.objectContaining({ deferredPlanDecompositionId: claim.id }),
    }));

    // The wake is on record, so the next sweep wakes nothing for it.
    const [recorded] = wakeup.mock.calls as unknown as Array<[string, { payload: Record<string, unknown> }]>;
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      status: "completed",
      payload: { deferredPlanAcceptanceId: recorded![1].payload.deferredPlanAcceptanceId },
    });
    wakeup.mockClear();
    await wakePlanAcceptancesDeferredByStaleClaims(db, heartbeat);
    expect(wakeup).not.toHaveBeenCalledWith(agentId, expect.objectContaining({
      payload: expect.objectContaining({ deferredPlanDecompositionId: claim.id }),
    }));
  }, 60_000);

  it("does not defer a plan behind a claim whose owner run is over, but still does behind a live one", async () => {
    const claimIssueId = randomUUID();
    const issueId = randomUUID();
    const { companyId, agentId } = await seedPlanningAgent([
      { id: claimIssueId, identifier: "PAP-9811" },
      { id: issueId, identifier: "PAP-9812" },
    ]);
    const claim = await seedStuckClaim({
      companyId,
      agentId,
      claimIssueId,
      ownerRunStatus: "failed",
      idleMs: 60 * 60 * 1000,
    });
    await seedAcceptedPlanAcceptance({ companyId, issueId, ownerAgentId: agentId });
    const [card] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, issueId));
    const heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const wake = async () => {
      const acceptance = {
        issueId,
        interactionId: card!.id,
        interactionKind: "request_confirmation",
        interactionStatus: "accepted",
      };
      return heartbeat.wakeup(agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_commented",
        payload: { ...acceptance, mutation: "interaction" },
        contextSnapshot: {
          ...acceptance,
          taskId: issueId,
          wakeReason: "issue_commented",
          workspaceRefreshReason: "accepted_plan_confirmation",
        },
      });
    };
    const contexts = () =>
      adapterExecute.mock.calls.map(([input]) => input.context).filter((context) => context.interactionId === card!.id);

    const first = await wake();
    await vi.waitFor(async () => {
      expect((await heartbeat.getRun(first!.id))?.status).toBe("succeeded");
    }, { timeout: 60_000 });
    expect(contexts()).toHaveLength(1);
    expect(contexts()[0]!.acceptedPlanWakeRouting).toBeUndefined();

    // Same claim, owner run alive: the next acceptance is deferred as before.
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, claim.ownerRunId!));
    await vi.waitFor(async () => {
      const [row] = await db.select({ lock: issues.executionRunId }).from(issues).where(eq(issues.id, issueId));
      expect(row?.lock).toBeNull();
    }, { timeout: 60_000 });
    const second = await wake();
    await vi.waitFor(async () => {
      expect((await heartbeat.getRun(second!.id))?.status).toBe("succeeded");
    }, { timeout: 60_000 });
    expect(contexts().at(-1)!.acceptedPlanWakeRouting).toMatchObject({ otherActiveClaimIssueId: claimIssueId });
  }, 180_000);

  it("lists only the deferred plan acceptances that are still waiting", async () => {
    const claimIssueId = randomUUID();
    const issueId = randomUUID();
    const { companyId, agentId } = await seedPlanningAgent([{ id: issueId, identifier: "PAP-9701" }]);
    const revisionId = await seedAcceptedPlanAcceptance({ companyId, issueId, ownerAgentId: agentId });
    const [card] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.issueId, issueId));
    // The run's `interactionId` was overwritten by a later answer.
    const deferredRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: deferredRunId,
      companyId,
      agentId,
      status: "succeeded",
      startedAt: new Date(),
      contextSnapshot: {
        issueId,
        interactionId: randomUUID(),
        interactionKind: "ask_user_questions",
        acceptedPlanWakeRouting: { runId: deferredRunId, otherActiveClaimIssueId: claimIssueId },
      },
    });
    const waiting = async () =>
      (await issueService(db).listPlanAcceptancesDeferredBy({
        companyId,
        sourceIssueId: claimIssueId,
        createdAt: new Date(),
      })).map((row) => row.interaction.id);
    expect(await waiting()).toEqual([card!.id]);

    // Agent comments do not withdraw an acceptance; a human comment does.
    await db.insert(issueComments).values({ companyId, issueId, authorAgentId: agentId, body: "working on it" });
    expect(await waiting()).toEqual([card!.id]);
    await db.insert(issueComments).values({
      companyId,
      issueId,
      authorUserId: "local-board",
      body: "hold off",
      createdAt: new Date(Date.now() + 1_000),
    });
    expect(await waiting()).toEqual([]);
    await db.delete(issueComments).where(eq(issueComments.issueId, issueId));

    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      status: "skipped",
      payload: { deferredPlanAcceptanceId: card!.id },
    });
    expect(await waiting()).toEqual([card!.id]);
    await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.companyId, companyId));
    expect(await waiting()).toEqual([]);
    // A retry starts with a copy of the deferral. The copy is not a deferral of its own.
    const [retryCopy] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        status: "running",
        startedAt: new Date(Date.now() + 60_000),
        contextSnapshot: { issueId, acceptedPlanWakeRouting: { runId: deferredRunId, otherActiveClaimIssueId: claimIssueId } },
      })
      .returning();
    expect(await waiting()).toEqual([]);
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, retryCopy!.id));
    // Deferred again after that wake (here behind a later claim): it is owed its own wake.
    const deferredAgainId = randomUUID();
    const [deferredAgain] = await db
      .insert(heartbeatRuns)
      .values({
        id: deferredAgainId,
        companyId,
        agentId,
        status: "succeeded",
        startedAt: new Date(Date.now() + 60_000),
        contextSnapshot: {
          issueId,
          acceptedPlanWakeRouting: { runId: deferredAgainId, otherActiveClaimIssueId: claimIssueId },
        },
      })
      .returning();
    expect(await waiting()).toEqual([card!.id]);
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, deferredAgain!.id));
    // A wake merged into a run that was then cancelled was never delivered.
    const [cancelledRun] = await db
      .insert(heartbeatRuns)
      .values({ companyId, agentId, status: "cancelled", contextSnapshot: { issueId } })
      .returning();
    await db
      .update(agentWakeupRequests)
      .set({ status: "coalesced", runId: cancelledRun!.id })
      .where(eq(agentWakeupRequests.companyId, companyId));
    expect(await waiting()).toEqual([card!.id]);
    await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));

    // A later run found the claim done and handled the acceptance itself: no wake, unless that run failed.
    const takenBackId = randomUUID();
    const ofTakenBack = eq(heartbeatRuns.id, takenBackId);
    const takenBack = { acceptedPlanTakenBackByRunId: takenBackId, acceptedPlanTakenBackRevisionId: revisionId };
    await db.insert(heartbeatRuns).values({
      id: takenBackId,
      companyId,
      agentId,
      status: "succeeded",
      startedAt: new Date(Date.now() + 60_000),
      contextSnapshot: { issueId, ...takenBack },
    });
    expect(await waiting()).toEqual([]);
    // A later run that was cancelled does not undo that.
    const cancelledId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: cancelledId,
      companyId,
      agentId,
      status: "cancelled",
      startedAt: new Date(Date.now() + 120_000),
      contextSnapshot: {
        issueId,
        acceptedPlanTakenBackByRunId: cancelledId,
        acceptedPlanTakenBackRevisionId: revisionId,
      },
    });
    expect(await waiting()).toEqual([]);
    // Unless it had deferred the acceptance again before it was cancelled.
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: { issueId, acceptedPlanWakeRouting: { runId: cancelledId, otherActiveClaimIssueId: claimIssueId } } })
      .where(eq(heartbeatRuns.id, cancelledId));
    expect(await waiting()).toEqual([card!.id]);
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, cancelledId));
    // An earlier revision that a run took back says nothing about this one.
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: { issueId, ...takenBack, acceptedPlanTakenBackRevisionId: randomUUID() } })
      .where(ofTakenBack);
    expect(await waiting()).toEqual([card!.id]);
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId, ...takenBack } }).where(ofTakenBack);
    await db.update(heartbeatRuns).set({ status: "failed" }).where(ofTakenBack);
    expect(await waiting()).toEqual([card!.id]);
    // It was queued again after it took the acceptance back, and deferred it on its second start.
    await db
      .update(heartbeatRuns)
      .set({
        status: "succeeded",
        contextSnapshot: {
          issueId,
          ...takenBack,
          acceptedPlanWakeRouting: { runId: takenBackId, otherActiveClaimIssueId: claimIssueId },
        },
      })
      .where(ofTakenBack);
    expect(await waiting()).toEqual([card!.id]);
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: { issueId, ...takenBack } })
      .where(ofTakenBack);
    // The deferral started after that run, so it is owed its wake.
    await db.update(heartbeatRuns).set({ status: "succeeded", startedAt: new Date(Date.now() - 60_000) }).where(ofTakenBack);
    expect(await waiting()).toEqual([card!.id]);
    await db.delete(heartbeatRuns).where(ofTakenBack);

    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId,
      name: "OtherCoder",
      role: "engineer",
      adapterType: "codex_local",
    });
    await db.update(issues).set({ assigneeAgentId: otherAgentId }).where(eq(issues.id, issueId));
    expect(await waiting()).toEqual([]);
    await db.update(issues).set({ assigneeAgentId: agentId }).where(eq(issues.id, issueId));
    expect(await waiting()).toEqual([card!.id]);

    await db.insert(issueThreadInteractions).values({
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: "wake_assignee",
      payload: card!.payload,
      createdByUserId: "local-board",
      createdAt: new Date(Date.now() + 1_000),
    });
    expect(await waiting()).toEqual([]);
  }, 60_000);

  it.each([
    ["cancels a re-woken acceptance whose plan was decomposed before the run started", null, "cancelled"],
    ["cancels a retry of a re-woken run that did not decompose the plan", "other", "cancelled"],
    ["runs a retry of the run that decomposed the plan", "owner", "succeeded"],
    // An older pod's merge keeps the marker but overwrites `source` with the other wake's.
    ["keeps a run whose marker survived a merge with another wake", null, "succeeded", "issue.assigned"],
    ["cancels a re-woken acceptance that the deferred run handled itself", null, "cancelled", undefined, "this revision"],
    ["runs a follow-up of the run that took the acceptance back", "owner", "succeeded", undefined, "this revision"],
    ["runs a re-woken acceptance when the deferred run handled an earlier revision", null, "succeeded", undefined, "an earlier one"],
  ])("%s", async (_name, retryOf, status, source = "issue.accepted_plan_decomposition", takenBack = "") => {
    const issueId = randomUUID();
    const { companyId, agentId } = await seedPlanningAgent([{ id: issueId, identifier: "PAP-9801" }]);
    const revisionId = await seedAcceptedPlanAcceptance({ companyId, issueId, ownerAgentId: agentId });
    const [card] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.issueId, issueId));
    const earlierRun = async () => {
      const [row] = await db
        .insert(heartbeatRuns)
        .values({ companyId, agentId, status: "failed", contextSnapshot: { issueId } })
        .returning();
      return row!.id;
    };
    const ownerRunId = await earlierRun();
    const retryOfRunId = retryOf === "owner" ? ownerRunId : retryOf === "other" ? await earlierRun() : null;
    if (takenBack) {
      await db
        .update(heartbeatRuns)
        .set({
          status: "succeeded",
          startedAt: new Date(Date.now() - 60_000),
          contextSnapshot: {
            issueId,
            acceptedPlanTakenBackByRunId: ownerRunId,
            acceptedPlanTakenBackRevisionId: takenBack === "this revision" ? revisionId : randomUUID(),
          },
        })
        .where(eq(heartbeatRuns.id, ownerRunId));
      // The run that deferred this revision was sent back to the queue, and cancelled before it started again.
      const deferredId = await earlierRun();
      await db
        .update(heartbeatRuns)
        .set({
          status: "cancelled",
          startedAt: null,
          contextSnapshot: { issueId, acceptedPlanWakeRouting: { runId: deferredId, otherActiveClaimIssueId: randomUUID() } },
        })
        .where(eq(heartbeatRuns.id, deferredId));
    } else {
      await db.insert(issuePlanDecompositions).values({
        companyId,
        sourceIssueId: issueId,
        acceptedPlanRevisionId: revisionId,
        acceptedInteractionId: card!.id,
        status: "completed",
        completedAt: new Date(),
        requestFingerprint: "done",
        ownerAgentId: agentId,
        ownerRunId,
      });
    }
    const heartbeat = createHeartbeat({ penstockAvailabilityGate: allowPenstockGate });
    const acceptance = {
      issueId,
      interactionId: card!.id,
      interactionKind: "request_confirmation",
      interactionStatus: "accepted",
    };
    // The retry link has to be on the row before it is claimed, so queue it directly.
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        status: "queued",
        invocationSource: "automation",
        retryOfRunId,
        contextSnapshot: {
          ...acceptance,
          taskId: issueId,
          wakeReason: "issue_commented",
          source,
          rewokenPlanRevisionId: revisionId,
        },
      })
      .returning();
    await heartbeat.resumeQueuedRuns();
    await vi.waitFor(async () => {
      expect((await heartbeat.getRun(run!.id))?.status).toBe(status);
    }, { timeout: 30_000 });
    expect((await heartbeat.getRun(run!.id))?.errorCode ?? null)
      .toBe(
        status !== "cancelled" ? null : takenBack ? "accepted_plan_handled_by_deferred_run" : "accepted_plan_already_decomposed",
      );
  }, 60_000);
});
