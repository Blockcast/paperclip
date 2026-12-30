import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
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
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issuePlanDecompositions,
  issueRelations,
  issues,
  issueWatchdogs,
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
import { taskWatchdogService } from "../services/task-watchdogs.ts";
import { waitForRunToFinish } from "./helpers/wait-for-run-to-finish.js";

const execFileAsync = promisify(execFile);

const adapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    resultJson: { subtype: "success" },
    summary: "Finalization branch guard test run.",
    provider: "test",
    model: "test-model",
  })),
);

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
    `Skipping embedded Postgres heartbeat workspace finalize branch tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

type Db = ReturnType<typeof createDb>;
type Heartbeat = ReturnType<typeof heartbeatService>;

async function runGit(cwd: string, args: string[]) {
  await execFileAsync("git", args, { cwd });
}

async function createGitRepo() {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-finalize-branch-repo-"));
  await runGit(repoRoot, ["init"]);
  await runGit(repoRoot, ["config", "user.email", "paperclip-test@example.com"]);
  await runGit(repoRoot, ["config", "user.name", "Paperclip Test"]);
  await writeFile(path.join(repoRoot, "README.md"), "finalization branch guard\n", "utf8");
  await runGit(repoRoot, ["add", "README.md"]);
  await runGit(repoRoot, ["commit", "-m", "initial"]);
  return repoRoot;
}

// CI-load margin (BLO-22985): these budgets bound how long a run may take to reach a
// terminal status, not the behaviour under test — a run that never terminates still
// fails, just later. Across six passing merge_group runs this file's wall time spanned
// 11_236ms..28_668ms (2.55x), so the previous 10_000ms sat at ~1.05x margin against its
// own observed p100 and tripped under normal queue load. Widened to 3x the old budget
// (30_000 at each `waitForRunToFinish` call site, 15_000 for the idle / runtime-state
// waits below), above the observed spread. The shared helper throws on expiry
// (BLO-33449), so an overrun now surfaces as a timeout rather than a
// `status: 'succeeded'` mismatch.
async function waitForHeartbeatIdle(db: Db, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const runs = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns);
    if (!runs.some((run) => run.status === "queued" || run.status === "running")) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function waitForRuntimeStateLastRun(db: Db, agentId: string, runId: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await db
      .select({ lastRunId: agentRuntimeState.lastRunId })
      .from(agentRuntimeState)
      .where(eq(agentRuntimeState.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    if (state?.lastRunId === runId) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function deleteHeartbeatRowsAfterActivityLogDrains(db: Db) {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await db.delete(activityLog);
    await db.delete(heartbeatRunEvents);
    try {
      await db.delete(heartbeatRuns);
      await db.delete(agentWakeupRequests);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw lastError;
}

function readAdapterWorkspace(input: unknown) {
  const context = (input as { context?: Record<string, unknown> }).context ?? {};
  const workspace = context.paperclipWorkspace as Record<string, unknown> | undefined;
  const cwd = typeof workspace?.cwd === "string" ? workspace.cwd : null;
  const branchName = typeof workspace?.branchName === "string" ? workspace.branchName : null;
  const executionWorkspaceId =
    typeof context.executionWorkspaceId === "string" ? context.executionWorkspaceId : null;
  if (!cwd || !branchName || !executionWorkspaceId) {
    throw new Error("Adapter input is missing the realized execution workspace context");
  }
  return { cwd, branchName, executionWorkspaceId };
}

async function seedRunTarget(db: Db, repoRoot: string) {
  const companyId = randomUUID();
  const projectId = randomUUID();
  const projectWorkspaceId = randomUUID();
  const issueId = randomUUID();
  const agentId = randomUUID();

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
    name: "Workspace Finalize Branch Guard",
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
    id: issueId,
    companyId,
    projectId,
    projectWorkspaceId,
    title: "Publish without drifting managed workspace",
    status: "in_progress",
    workMode: "standard",
    priority: "medium",
    assigneeAgentId: agentId,
    identifier: `PAP-${issueId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    executionWorkspaceSettings: {
      mode: "isolated_workspace",
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  return { companyId, projectId, projectWorkspaceId, issueId, agentId };
}

async function wakeIssue(heartbeat: Heartbeat, agentId: string, issueId: string) {
  return heartbeat.wakeup(agentId, {
    source: "automation",
    triggerDetail: "system",
    reason: "issue_commented",
    payload: { issueId },
    contextSnapshot: {
      issueId,
      taskId: issueId,
      wakeReason: "issue_commented",
      skipIssueComment: true,
    },
  });
}

async function listFinalizeOperations(db: Db, runId: string) {
  return db
    .select()
    .from(workspaceOperations)
    .where(and(
      eq(workspaceOperations.heartbeatRunId, runId),
      eq(workspaceOperations.phase, "workspace_finalize"),
    ))
    .orderBy(asc(workspaceOperations.startedAt), asc(workspaceOperations.createdAt));
}

async function listRunWorkspaceOperations(db: Db, runId: string) {
  return db
    .select()
    .from(workspaceOperations)
    .where(eq(workspaceOperations.heartbeatRunId, runId))
    .orderBy(asc(workspaceOperations.startedAt), asc(workspaceOperations.createdAt));
}

describeEmbeddedPostgres("heartbeat workspace finalization branch guard", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempRoots: string[] = [];
  const heartbeatServices = new Set<Heartbeat>();
  const createHeartbeat = () => {
    const service = heartbeatService(db);
    heartbeatServices.add(service);
    return service;
  };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-finalize-branch-");
    db = createDb(tempDb.connectionString);
  });

  afterEach(async () => {
    const servicesToDrain = [...heartbeatServices];
    await cleanupHeartbeatTestState(db, {
      async drainInFlightExecutions(timeoutMs) {
        await Promise.all(servicesToDrain.map((service) => service.drainInFlightExecutions(timeoutMs)));
      },
    }, {
      extraTruncateTables: ["environments", "instance_settings"],
    });
    heartbeatServices.clear();
    adapterExecute.mockReset();
    adapterExecute.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      resultJson: { subtype: "success" },
      summary: "Finalization branch guard test run.",
      provider: "test",
      model: "test-model",
    }));
    while (tempRoots.length > 0) {
      const root = tempRoots.pop();
      if (root) await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  afterAll(async () => {
    await db.$client.end();
    await tempDb?.cleanup();
  }, 120_000);

  it("starts a run-filed follow-up in its own worktree after the source worktree moved branch", async () => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    const { companyId, projectId, agentId, issueId } = await seedRunTarget(db, repoRoot);
    const seen: ReturnType<typeof readAdapterWorkspace>[] = [];
    adapterExecute.mockImplementation(async (input) => {
      seen.push(readAdapterWorkspace(input));
      return { exitCode: 0, signal: null, timedOut: false, resultJson: { subtype: "success" }, summary: "ok", provider: "test", model: "test-model" };
    });
    const heartbeat = createHeartbeat();
    const runIssue = async (id: string) => {
      const run = await wakeIssue(heartbeat, agentId, id);
      expect((await waitForRunToFinish(heartbeat, run!.id, 30_000))?.status).toBe("succeeded");
      await waitForHeartbeatIdle(db);
    };
    await runIssue(issueId);
    const source = seen[0]!;

    // What `POST /issues` from a run sends.
    const followUp = await issueService(db).create(companyId, {
      projectId,
      title: "Follow-up filed from the run",
      status: "todo",
      assigneeAgentId: agentId,
      inheritExecutionWorkspaceFromIssueId: issueId,
      runDerivedWorkspaceInheritance: true,
    });
    expect(followUp.executionWorkspaceId).toBeNull();

    // Diverge, and keep another run live in the worktree: restoring is refused.
    await runGit(source.cwd, ["commit", "--allow-empty", "-m", "recorded branch work"]);
    await runGit(source.cwd, ["checkout", "-b", "another-task", "HEAD~1"]);
    await runGit(source.cwd, ["commit", "--allow-empty", "-m", "another task"]);
    const peerAgentId = randomUUID();
    await db.insert(agents).values({
      id: peerAgentId,
      companyId,
      name: "Peer",
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId: peerAgentId,
      status: "running",
      contextSnapshot: { issueId },
    });
    await runIssue(followUp.id);

    expect(seen.at(-1)!.cwd).not.toBe(source.cwd);
    const { stdout } = await execFileAsync("git", ["branch", "--show-current"], { cwd: source.cwd });
    expect(stdout.trim()).toBe("another-task");
  }, 90_000);

  it.each(["task_watchdog", "harness_liveness_escalation"])(
    "gives a system-filed %s issue its own worktree once the source's moved branch",
    async (originKind) => {
      const repoRoot = await createGitRepo();
      tempRoots.push(repoRoot);
      const { companyId, projectId, agentId, issueId } = await seedRunTarget(db, repoRoot);
      const seen: ReturnType<typeof readAdapterWorkspace>[] = [];
      adapterExecute.mockImplementation(async (input?: unknown) => {
        seen.push(readAdapterWorkspace(input));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: { subtype: "success" }, summary: "ok", provider: "test", model: "test-model" };
      });
      const heartbeat = createHeartbeat();
      const sourceRun = await wakeIssue(heartbeat, agentId, issueId);
      expect((await waitForRunToFinish(heartbeat, sourceRun!.id, 30_000))?.status).toBe("succeeded");
      await waitForHeartbeatIdle(db);
      const source = seen[0]!;

      // Diverged, with another run live in the worktree, so restoring the recorded branch is refused.
      await runGit(source.cwd, ["commit", "--allow-empty", "-m", "recorded branch work"]);
      await runGit(source.cwd, ["checkout", "-b", "another-task", "HEAD~1"]);
      await runGit(source.cwd, ["commit", "--allow-empty", "-m", "another task"]);
      const peerAgentId = randomUUID();
      const peerIssueId = randomUUID();
      await db.insert(agents).values({
        id: peerAgentId,
        companyId,
        name: "Peer",
        role: "engineer",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      await db.insert(issues).values({
        id: peerIssueId,
        companyId,
        projectId,
        title: "Another task in the same worktree",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: peerAgentId,
        executionWorkspaceId: source.executionWorkspaceId,
      });
      await db.insert(heartbeatRuns).values({
        companyId,
        agentId: peerAgentId,
        status: "running",
        contextSnapshot: { issueId: peerIssueId },
      });

      const findFiled = () =>
        db
          .select()
          .from(issues)
          .where(and(eq(issues.companyId, companyId), eq(issues.originKind, originKind)))
          .then((rows) => rows[0]!);
      let filed: Awaited<ReturnType<typeof findFiled>>;
      if (originKind === "task_watchdog") {
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));
        await db.insert(issueWatchdogs).values({ companyId, issueId, watchdogAgentId: agentId, status: "active" });
        await taskWatchdogService(db).reconcileTaskWatchdogs({ companyId });
        filed = await findFiled();
        const run = await wakeIssue(heartbeat, agentId, filed.id);
        expect((await waitForRunToFinish(heartbeat, run!.id, 30_000))?.status).toBe("succeeded");
      } else {
        await instanceSettingsService(db).updateExperimental({ enableIssueGraphLivenessAutoRecovery: true });
        const stale = new Date(Date.now() - 25 * 60 * 60 * 1000);
        const blockedIssueId = randomUUID();
        await db
          .update(issues)
          .set({ status: "backlog", createdAt: stale, updatedAt: stale, lastActivityAt: stale })
          .where(eq(issues.id, issueId));
        await db.insert(issues).values({
          id: blockedIssueId,
          companyId,
          projectId,
          title: "Blocked parent",
          status: "blocked",
          priority: "medium",
          assigneeAgentId: agentId,
          createdAt: stale,
          updatedAt: stale,
          lastActivityAt: stale,
        });
        await db.insert(issueRelations).values({ companyId, issueId, relatedIssueId: blockedIssueId, type: "blocks" });
        // The sweep wakes the escalation itself. A late write from the source's earlier run
        // can bump its lastActivityAt, which makes the finding read as recently active and
        // the sweep skip it, so re-age both issues and retry until it lands.
        let created = 0;
        for (let attempt = 0; attempt < 20 && created === 0; attempt += 1) {
          await db
            .update(issues)
            .set({ updatedAt: stale, lastActivityAt: stale })
            .where(inArray(issues.id, [issueId, blockedIssueId]));
          created = (await heartbeat.reconcileIssueGraphLiveness()).escalationsCreated;
          if (created === 0) await new Promise((resolve) => setTimeout(resolve, 250));
        }
        expect(created).toBe(1);
        filed = await findFiled();
      }

      await waitForHeartbeatIdle(db, 30_000);
      expect(seen.length).toBeGreaterThan(1);
      expect(seen.at(-1)!.cwd).not.toBe(source.cwd);
      const { stdout } = await execFileAsync("git", ["branch", "--show-current"], { cwd: source.cwd });
      expect(stdout.trim()).toBe("another-task");
      // Filed through parentId, so it is not pinned to the source's worktree.
      expect(filed.executionWorkspacePreference).not.toBe("reuse_existing");
      expect(filed.executionWorkspaceId).not.toBe(source.executionWorkspaceId);
    },
    90_000,
  );

  it("repairs clean unrecorded branch drift before recording workspace finalization", async () => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    const { agentId, issueId } = await seedRunTarget(db, repoRoot);
    const publishBranch = `publish-${issueId.slice(0, 8)}`;
    let recordedBranch: string | null = null;
    let executionWorkspaceId: string | null = null;
    let workspaceCwd: string | null = null;

    adapterExecute.mockImplementationOnce(async (input) => {
      const workspace = readAdapterWorkspace(input);
      recordedBranch = workspace.branchName;
      executionWorkspaceId = workspace.executionWorkspaceId;
      workspaceCwd = workspace.cwd;
      await runGit(workspace.cwd, ["checkout", "-b", publishBranch]);
      await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, issueId));
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        resultJson: { subtype: "success" },
        summary: "Adapter completed after switching to a publish branch.",
        provider: "test",
        model: "test-model",
      };
    });

    const heartbeat = createHeartbeat();
    const run = await wakeIssue(heartbeat, agentId, issueId);
    expect(run).not.toBeNull();

    const finishedRun = await waitForRunToFinish(heartbeat, run!.id, 30_000);
    expect(finishedRun).toMatchObject({
      status: "succeeded",
      errorCode: null,
      error: null,
    });
    await waitForRuntimeStateLastRun(db, agentId, run!.id);
    expect(adapterExecute).toHaveBeenCalledTimes(1);
    await expect(execFileAsync("git", ["branch", "--show-current"], { cwd: workspaceCwd! }))
      .resolves.toMatchObject({ stdout: `${recordedBranch}\n` });

    const operations = await listRunWorkspaceOperations(db, run!.id);
    expect(operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          phase: "worktree_prepare",
          command: `git checkout ${recordedBranch}`,
          status: "succeeded",
          executionWorkspaceId,
          metadata: expect.objectContaining({
            branchIncoherenceRepair: true,
            expectedBranchName: recordedBranch,
            actualBranchName: publishBranch,
            executionWorkspaceId,
            sourceIssueId: issueId,
          }),
        }),
      ]),
    );

    const finalizeOps = await listFinalizeOperations(db, run!.id);
    expect(finalizeOps).toHaveLength(1);
    expect(finalizeOps[0]).toMatchObject({
      status: "succeeded",
      executionWorkspaceId,
    });
    expect(finalizeOps[0]?.metadata).toMatchObject({
      managedGitWorktreeBranch: {
        executionWorkspaceId,
        valid: true,
        reasonCode: null,
        expectedBranchName: recordedBranch,
        actualBranchName: recordedBranch,
      },
      managedGitWorktreeBranchRepair: {
        attempted: true,
        succeeded: true,
        initial: expect.objectContaining({
          valid: false,
          reasonCode: "branch_mismatch",
          expectedBranchName: recordedBranch,
          actualBranchName: publishBranch,
        }),
      },
    });
  }, 90_000);

  it("adopts unrecorded forward branch drift for finalization without persisting it", async () => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    const { agentId, issueId } = await seedRunTarget(db, repoRoot);
    const publishBranch = `publish-${issueId.slice(0, 8)}`;
    let recordedBranch: string | null = null;
    let executionWorkspaceId: string | null = null;

    adapterExecute.mockImplementationOnce(async (input) => {
      const workspace = readAdapterWorkspace(input);
      recordedBranch = workspace.branchName;
      executionWorkspaceId = workspace.executionWorkspaceId;
      await runGit(workspace.cwd, ["checkout", "-b", publishBranch]);
      await writeFile(path.join(workspace.cwd, "publish.txt"), "publish branch work\n", "utf8");
      await runGit(workspace.cwd, ["add", "publish.txt"]);
      await runGit(workspace.cwd, ["commit", "-m", "Add publish branch work"]);
      await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, issueId));
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        resultJson: { subtype: "success" },
        summary: "Adapter completed after switching to a publish branch with commits.",
        provider: "test",
        model: "test-model",
      };
    });

    const heartbeat = createHeartbeat();
    const run = await wakeIssue(heartbeat, agentId, issueId);
    expect(run).not.toBeNull();

    const finishedRun = await waitForRunToFinish(heartbeat, run!.id, 30_000);
    expect(finishedRun).toMatchObject({
      status: "succeeded",
      errorCode: null,
      error: null,
    });
    await waitForRuntimeStateLastRun(db, agentId, run!.id);
    expect(adapterExecute).toHaveBeenCalledTimes(1);

    const finalizedWorkspace = await db
      .select({ branchName: executionWorkspaces.branchName })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId!))
      .then((rows) => rows[0] ?? null);
    expect(finalizedWorkspace?.branchName).toBe(recordedBranch);

    const finalizeOps = await listFinalizeOperations(db, run!.id);
    expect(finalizeOps).toHaveLength(1);
    expect(finalizeOps[0]).toMatchObject({
      status: "succeeded",
      executionWorkspaceId,
    });
    expect(finalizeOps[0]?.metadata).toMatchObject({
      managedGitWorktreeBranch: expect.objectContaining({
        executionWorkspaceId,
        valid: true,
        reasonCode: null,
        expectedBranchName: publishBranch,
        actualBranchName: publishBranch,
      }),
      managedGitWorktreeBranchRepair: expect.objectContaining({
        attempted: true,
        succeeded: true,
      }),
    });
    expect(recordedBranch).not.toBe(publishBranch);
  }, 90_000);

  it("allows a successful adapter run when the branch transition is recorded before finalization", async () => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    const { agentId, issueId } = await seedRunTarget(db, repoRoot);
    const publishBranch = `publish-${issueId.slice(0, 8)}`;
    let executionWorkspaceId: string | null = null;

    adapterExecute.mockImplementationOnce(async (input) => {
      const workspace = readAdapterWorkspace(input);
      executionWorkspaceId = workspace.executionWorkspaceId;
      await runGit(workspace.cwd, ["checkout", "-b", publishBranch]);
      await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, issueId));
      await db
        .update(executionWorkspaces)
        .set({
          branchName: publishBranch,
          updatedAt: new Date(),
        })
        .where(eq(executionWorkspaces.id, workspace.executionWorkspaceId));
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        resultJson: { subtype: "success" },
        summary: "Adapter completed after recording a branch transition.",
        provider: "test",
        model: "test-model",
      };
    });

    const heartbeat = createHeartbeat();
    const run = await wakeIssue(heartbeat, agentId, issueId);
    expect(run).not.toBeNull();

    const finishedRun = await waitForRunToFinish(heartbeat, run!.id, 30_000);
    expect(finishedRun).toMatchObject({
      status: "succeeded",
      errorCode: null,
      error: null,
    });
    await waitForRuntimeStateLastRun(db, agentId, run!.id);
    expect(adapterExecute).toHaveBeenCalledTimes(1);

    const finalizedWorkspace = await db
      .select({ branchName: executionWorkspaces.branchName })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId!))
      .then((rows) => rows[0] ?? null);
    expect(finalizedWorkspace?.branchName).toBe(publishBranch);

    const finalizeOps = await listFinalizeOperations(db, run!.id);
    expect(finalizeOps).toHaveLength(1);
    expect(finalizeOps[0]).toMatchObject({
      status: "succeeded",
      executionWorkspaceId,
    });
    expect(finalizeOps[0]?.metadata).toMatchObject({
      managedGitWorktreeBranch: {
        executionWorkspaceId,
        valid: true,
        reasonCode: null,
        expectedBranchName: publishBranch,
        actualBranchName: publishBranch,
      },
    });
  }, 90_000);

  it.each([
    { name: "a successful run", restoreError: "restore rejected", result: {}, errorCode: "adapter_failed", error: "restore rejected", errorFamily: null },
    {
      name: "a restore error that reads like a provider fault",
      restoreError: "fork: Resource temporarily unavailable",
      result: {},
      errorCode: "adapter_failed",
      error: "fork: Resource temporarily unavailable",
      errorFamily: null,
    },
    {
      name: "a false adapter timeout",
      restoreError: "restore rejected",
      result: { timedOut: true, errorCode: "timeout", errorMessage: "Timed out" },
      errorCode: "adapter_failed",
      error: "restore rejected",
      errorFamily: null,
    },
    {
      name: "a run that also hit a real provider fault",
      restoreError: "restore rejected",
      result: { exitCode: 1, resultJson: {}, errorMessage: "503 Service Unavailable" },
      errorCode: "provider_transient_upstream",
      error: "503 Service Unavailable",
      errorFamily: "transient_upstream",
    },
  ])("keeps the result but fails finalization when the restore rejects after $name", async (scenario) => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    const { agentId, issueId } = await seedRunTarget(db, repoRoot);

    adapterExecute.mockImplementationOnce(async (input) => {
      await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, issueId));
      await input.onWorkspaceRestoreFailure!(new Error(scenario.restoreError));
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        resultJson: { subtype: "success" },
        summary: "Adapter completed; restore failed.",
        sessionId: "session-after-restore-failure",
        usage: { inputTokens: 11, outputTokens: 7 },
        costUsd: 0.25,
        provider: "test",
        model: "test-model",
        ...scenario.result,
      };
    });

    const heartbeat = createHeartbeat();
    const run = await wakeIssue(heartbeat, agentId, issueId);

    const finishedRun = await waitForRunToFinish(heartbeat, run!.id, 30_000);
    expect(finishedRun?.resultJson?.errorFamily ?? null).toBe(scenario.errorFamily);
    expect(finishedRun?.stderrExcerpt).toContain(`Workspace restore failed: ${scenario.restoreError}`);
    expect(finishedRun).toMatchObject({
      status: "failed",
      errorCode: scenario.errorCode,
      error: scenario.error,
      sessionIdAfter: "session-after-restore-failure",
      usageJson: { inputTokens: 11, outputTokens: 7, costUsd: 0.25 },
    });

    await waitForRuntimeStateLastRun(db, agentId, run!.id);
    const [runtimeState] = await db.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, agentId));
    expect(runtimeState?.lastError).toBe(scenario.error);

    // The task session is written after the runtime state, on an already terminal run.
    await vi.waitFor(async () => {
      const [taskSession] = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId));
      expect(taskSession).toMatchObject({
        sessionDisplayId: "session-after-restore-failure",
        lastError: scenario.error,
      });
    }, { timeout: 15_000 });

    const finalizeOps = await listFinalizeOperations(db, run!.id);
    expect(finalizeOps.map((op) => op.status)).toEqual(["failed"]);
  }, 90_000);

  it("warns the runs after a failed restore until one of them succeeds", async () => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    const { agentId, issueId } = await seedRunTarget(db, repoRoot);
    const warnings: string[][] = [];
    const adapterParams: unknown[] = [];
    const heartbeat = createHeartbeat();

    // restore fails -> next run throws -> next run fails -> next run succeeds -> quiet again
    for (const step of ["restore-fails", "throws", "fails", "succeeds", "succeeds"]) {
      adapterExecute.mockImplementationOnce(async (input) => {
        const wake = input.context.paperclipWake as { executionWorkspace?: { warnings?: string[] } };
        warnings.push(wake.executionWorkspace?.warnings ?? []);
        adapterParams.push(input.runtime.sessionParams);
        await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, issueId));
        if (step === "restore-fails") await input.onWorkspaceRestoreFailure!(new Error("restore rejected"));
        if (step === "throws") throw new Error("adapter crashed");
        return {
          exitCode: step === "fails" ? 1 : 0,
          signal: null,
          timedOut: false,
          errorMessage: step === "fails" ? "adapter failed" : null,
          sessionId: "session-1",
          resultJson: step === "succeeds" ? { subtype: "success" } : null,
          provider: "test",
          model: "test-model",
        };
      });
      await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId));
      const run = await wakeIssue(heartbeat, agentId, issueId);
      await waitForRunToFinish(heartbeat, run!.id, 30_000);
      // The task session is written after the run turns terminal.
      await vi.waitFor(async () => {
        const [taskSession] = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId));
        expect(taskSession?.lastRunId).toBe(run!.id);
      }, { timeout: 15_000 });
      await waitForHeartbeatIdle(db);
    }

    const warned = warnings.map((list) => list.some((warning) => warning.includes("could not copy its workspace")));
    expect(warned).toEqual([false, true, true, true, false]);
    expect(JSON.stringify(adapterParams)).not.toContain("__paperclipWorkspaceRestoreFailed");
  }, 120_000);

  it.each([
    { exit: "clears its session", flagWriteFails: false },
    { exit: "is cancelled", flagWriteFails: false },
    { exit: "succeeds", flagWriteFails: true },
    { exit: "clears its session", flagWriteFails: true },
    { exit: "throws", flagWriteFails: true },
    { exit: "is cancelled", flagWriteFails: true },
  ])("still warns when the run whose restore failed $exit (flag write fails: $flagWriteFails)", async ({ exit, flagWriteFails }) => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    const { agentId, issueId } = await seedRunTarget(db, repoRoot);
    const warnings: string[][] = [];
    const heartbeat = createHeartbeat();

    for (const step of ["restore-fails", "next"]) {
      adapterExecute.mockImplementationOnce(async (input) => {
        const wake = input.context.paperclipWake as { executionWorkspace?: { warnings?: string[] } };
        warnings.push(wake.executionWorkspace?.warnings ?? []);
        await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, issueId));
        if (step === "restore-fails") {
          if (exit === "is cancelled") {
            await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, input.runId));
          }
          const insert = db.insert.bind(db);
          const spy = flagWriteFails
            ? vi.spyOn(db, "insert").mockImplementation((table) => {
              if (table !== agentTaskSessions) return insert(table);
              spy!.mockRestore();
              throw new Error("database unavailable");
            })
            : null;
          await input.onWorkspaceRestoreFailure!(new Error("restore rejected"));
          if (exit === "throws") throw new Error("adapter crashed");
        }
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          errorMessage: null,
          clearSession: step === "restore-fails" && exit === "clears its session",
          sessionId: exit === "succeeds" ? "session-1" : null,
          resultJson: { subtype: "success" },
          provider: "test",
          model: "test-model",
        };
      });
      await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId));
      const run = await wakeIssue(heartbeat, agentId, issueId);
      await waitForRunToFinish(heartbeat, run!.id, 30_000);
      await waitForHeartbeatIdle(db);
      await heartbeat.drainInFlightExecutions(15_000);
      if (step === "restore-fails") {
        const [taskSession] = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId));
        // Without the fingerprint the next run reports a configuration reset that never happened.
        expect(taskSession?.sessionParamsJson).toHaveProperty("__paperclipConfigFingerprint");
      }
    }

    const warned = warnings.map((list) => list.some((warning) => warning.includes("could not copy its workspace")));
    expect(warned).toEqual([false, true]);
  }, 120_000);

  it("stores the flag before the run is released when the first write failed", async () => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    const { agentId, issueId } = await seedRunTarget(db, repoRoot);
    const heartbeat = createHeartbeat();

    // The terminal status write precedes the release that starts a queued run.
    await db.execute(sql`create table restore_flag_probe (flagged boolean not null)`);
    await db.execute(sql`create function probe_restore_flag() returns trigger language plpgsql as $$ begin
      insert into restore_flag_probe select exists (
        select 1 from agent_task_sessions where session_params_json ? '__paperclipWorkspaceRestoreFailed');
      return new; end $$`);
    await db.execute(sql`create trigger probe_restore_flag after update on heartbeat_runs for each row
      when (old.status = 'running' and new.status in ('succeeded', 'failed')) execute function probe_restore_flag()`);
    try {
      adapterExecute.mockImplementationOnce(async (input) => {
        await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, issueId));
        const insert = db.insert.bind(db);
        const spy = vi.spyOn(db, "insert").mockImplementation((table) => {
          if (table !== agentTaskSessions) return insert(table);
          spy.mockRestore();
          throw new Error("database unavailable");
        });
        await input.onWorkspaceRestoreFailure!(new Error("restore rejected"));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: { subtype: "success" } };
      });
      const run = await wakeIssue(heartbeat, agentId, issueId);
      await waitForRunToFinish(heartbeat, run!.id, 30_000);
      await waitForHeartbeatIdle(db);
      await heartbeat.drainInFlightExecutions(15_000);

      expect(await db.execute(sql`select flagged from restore_flag_probe`)).toMatchObject([{ flagged: true }]);
    } finally {
      await db.execute(sql`drop function probe_restore_flag() cascade`);
      await db.execute(sql`drop table restore_flag_probe`);
    }
  }, 120_000);

  it("leaves a session alone that another run writes while this one is clearing its own", async () => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    const { companyId, agentId, issueId } = await seedRunTarget(db, repoRoot);
    const heartbeat = createHeartbeat();
    const remove = db.delete.bind(db);

    adapterExecute.mockImplementationOnce(async () => {
      await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, issueId));
      const spy = vi.spyOn(db, "delete").mockImplementation((table) => {
        if (table !== agentTaskSessions) return remove(table);
        spy.mockRestore();
        return {
          where: (condition: Parameters<ReturnType<typeof remove>["where"]>[0]) => ({
            returning: async () => {
              const rows = await remove(agentTaskSessions).where(condition).returning();
              await db.insert(agentTaskSessions).values({
                companyId,
                agentId,
                adapterType: "codex_local",
                taskKey: issueId,
                sessionDisplayId: "newer-session",
              });
              return rows;
            },
          }),
        } as never;
      });
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        clearSession: true,
        resultJson: { subtype: "success" },
        provider: "test",
        model: "test-model",
      };
    });

    const run = await wakeIssue(heartbeat, agentId, issueId);
    await waitForRunToFinish(heartbeat, run!.id, 30_000);
    await waitForHeartbeatIdle(db);
    await heartbeat.drainInFlightExecutions(15_000);

    const rows = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId));
    expect(rows.map((row) => row.sessionDisplayId)).toEqual(["newer-session"]);
  }, 120_000);

  it.each([
    { exit: "succeeds", earlierFailure: false },
    { exit: "clears its session", earlierFailure: false },
    { exit: "throws", earlierFailure: false },
    { exit: "succeeds", earlierFailure: true },
  ])(
    "keeps a failure reported after a later run started, when that run $exit (earlier failure: $earlierFailure)",
    async ({ exit, earlierFailure }) => {
      const repoRoot = await createGitRepo();
      tempRoots.push(repoRoot);
      const { agentId, issueId } = await seedRunTarget(db, repoRoot);
      const warnings: boolean[] = [];
      const heartbeat = createHeartbeat();
      const result = (extra: Record<string, unknown> = {}) => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        sessionId: "session-1",
        resultJson: { subtype: "success" },
        provider: "test",
        model: "test-model",
        ...extra,
      });
      const record = (input: { context: Record<string, unknown> }) => {
        const wake = input.context.paperclipWake as { executionWorkspace?: { warnings?: string[] } };
        warnings.push(
          (wake.executionWorkspace?.warnings ?? []).some((warning) => warning.includes("could not copy its workspace")),
        );
      };
      const wake = async () => {
        await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId));
        return wakeIssue(heartbeat, agentId, issueId);
      };
      const finish = async (runId: string) => {
        await waitForRunToFinish(heartbeat, runId, 30_000);
        await waitForHeartbeatIdle(db);
      };
      const done = () => db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));

      // A first run records a session for the two overlapping runs to share.
      adapterExecute.mockImplementationOnce(async (input) => {
        await done();
        if (earlierFailure) await input.onWorkspaceRestoreFailure!(new Error("earlier restore rejected"));
        return result();
      });
      await finish((await wake())!.id);

      let failSlowRun!: () => void;
      const slowRunMayFail = new Promise<void>((resolve) => { failSlowRun = resolve; });
      let slowRunReported!: () => void;
      const slowRunHasReported = new Promise<void>((resolve) => { slowRunReported = resolve; });
      let slowRunStarted!: () => void;
      const slowRunIsExecuting = new Promise<void>((resolve) => { slowRunStarted = resolve; });

      adapterExecute.mockImplementationOnce(async (input) => {
        slowRunStarted();
        await slowRunMayFail;
        await input.onWorkspaceRestoreFailure!(new Error("restore rejected"));
        slowRunReported();
        return result();
      });
      const slowRun = await wake();
      await slowRunIsExecuting;
      await heartbeat.cancelRun(slowRun!.id);

      adapterExecute.mockImplementationOnce(async (input) => {
        record(input);
        await done();
        failSlowRun();
        await slowRunHasReported;
        if (exit === "throws") throw new Error("adapter crashed");
        return result(exit === "clears its session" ? { clearSession: true, sessionId: null } : {});
      });
      await finish((await wake())!.id);

      adapterExecute.mockImplementationOnce(async (input) => {
        record(input);
        await done();
        return result();
      });
      await finish((await wake())!.id);

      // The overlapping run could not have known; the one after it must.
      expect(warnings).toEqual([earlierFailure, true]);
    },
    120_000,
  );
});
