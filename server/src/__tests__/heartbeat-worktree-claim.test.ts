import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs, { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentTaskSessions,
  branchRunClaims,
  companies,
  createDb,
  executionWorkspaces,
  externalRuntimeReservations,
  heartbeatRuns,
  issues,
  projects,
  projectWorkspaces,
  worktreeClaims,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { cleanupHeartbeatTestState } from "./helpers/cleanup-heartbeat-test-state.js";
import { acquireBranchRunClaim, computeBranchClaimKey, releaseBranchRunClaim } from "../services/branch-run-claims.js";
import { releaseExternalRuntimeReservation } from "../services/external-runtime-reservations.js";
import { heartbeatService } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  claimWorktreeForCollector,
  claimWorktreeForRun,
  releaseWorktreeClaim,
  releaseWorktreeClaimsForRun,
  WorktreeClaimConflictError,
} from "../services/worktree-claims.js";
import {
  realizeExecutionWorkspace,
  reclaimFsOutstandingCount,
  resolveWorktreeClaimPath,
} from "../services/workspace-runtime.js";

const adapterExecute = vi.hoisted(() =>
  vi.fn(async (_input: unknown) => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    resultJson: { subtype: "success" },
    summary: "done",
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

describeEmbeddedPostgres("a run and the worktree collector", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempRoots: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-worktree-claim-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db, { penstockAvailabilityGate: allowPenstockGate });
  }, 120_000);

  afterEach(async () => {
    adapterExecute.mockClear();
    await cleanupHeartbeatTestState(db, heartbeat, { extraTruncateTables: ["environments", "instance_settings"] });
    for (const root of tempRoots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  afterAll(async () => {
    await db.$client.end();
    await tempDb?.cleanup();
  });

  async function retryDeferred(runId: string) {
    // The deferring executeRun still owns the run until its cleanup ends; a retry before then does nothing.
    await heartbeat.drainInFlightExecutions();
    const deferred = await heartbeat.getRun(runId);
    await db.update(heartbeatRuns)
      .set({
        contextSnapshot: {
          ...(deferred!.contextSnapshot as Record<string, unknown>),
          paperclipBranchClaimRetryAt: new Date(0).toISOString(),
        },
      })
      .where(eq(heartbeatRuns.id, runId));
    await heartbeat.resumeQueuedRuns();
  }

  async function expectDeferred(runId: string) {
    await vi.waitFor(async () => {
      const latest = await heartbeat.getRun(runId);
      expect(latest?.status).toBe("queued");
      expect(latest?.contextSnapshot).toHaveProperty("paperclipBranchClaimRetryAt");
    }, { timeout: 10_000 });
  }

  async function seedRunningRun() {
    const [companyId, agentId, runId] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({ id: agentId, companyId, name: "Holder", role: "engineer" });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "automation",
    });
    return { companyId, agentId, runId };
  }

  it("keeps a worktree while a run is in a directory inside it", async () => {
    const { companyId, runId } = await seedRunningRun();
    const root = path.join(os.tmpdir(), `paperclip-wt-${randomUUID()}`);
    await claimWorktreeForRun(db, { companyId, runId, worktreePath: path.join(root, "packages", "db") });

    expect(await claimWorktreeForCollector(db, { companyId, worktreePath: root })).toBeNull();
    // A sibling that only shares a name prefix is another worktree.
    expect(await claimWorktreeForCollector(db, { companyId, worktreePath: `${root}-2` })).not.toBeNull();

    await releaseWorktreeClaimsForRun(db, runId);
    expect(await claimWorktreeForCollector(db, { companyId, worktreePath: root })).not.toBeNull();
    await expect(claimWorktreeForRun(db, { companyId, runId, worktreePath: path.join(root, "server") }))
      .rejects.toThrow(WorktreeClaimConflictError);
  });

  it("keeps a cancelled run's claim until its external runtime is released", async () => {
    const { companyId, agentId, runId } = await seedRunningRun();
    const worktreePath = path.join(os.tmpdir(), `paperclip-wt-${randomUUID()}`);
    await claimWorktreeForRun(db, { companyId, runId, worktreePath });
    await db.insert(externalRuntimeReservations).values({ companyId, agentId, runId, slotId: 1, state: "launched" });
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, runId));

    await releaseWorktreeClaimsForRun(db, runId);
    expect(await claimWorktreeForCollector(db, { companyId, worktreePath })).toBeNull();

    await db.update(externalRuntimeReservations).set({ releasedAt: new Date(), releaseReason: "job_gone" });
    expect(await claimWorktreeForCollector(db, { companyId, worktreePath })).not.toBeNull();
  });

  it("drops an ended run's claim when its external runtime is released, and keeps a running one", async () => {
    const { companyId, agentId, runId } = await seedRunningRun();
    const worktreePath = path.join(os.tmpdir(), `paperclip-wt-${randomUUID()}`);
    await claimWorktreeForRun(db, { companyId, runId, worktreePath });
    const reserve = () => db.insert(externalRuntimeReservations)
      .values({ companyId, agentId, runId, slotId: 1, state: "launched" });

    await reserve();
    await releaseExternalRuntimeReservation(db, { runId, reason: "deferred" });
    expect(await db.select().from(worktreeClaims)).toHaveLength(1);

    await db.delete(externalRuntimeReservations);
    await reserve();
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, runId));
    await releaseExternalRuntimeReservation(db, { runId, reason: "job_gone" });
    expect(await db.select().from(worktreeClaims)).toEqual([]);
  });

  it("claims nothing under a path whose real path cannot be read", async () => {
    const { companyId, runId } = await seedRunningRun();
    const worktreePath = path.join(os.tmpdir(), `paperclip-wt-${randomUUID()}`);
    const stalled = vi.spyOn(fs, "realpath").mockRejectedValue(Object.assign(new Error("stale"), { code: "ESTALE" }));
    try {
      await expect(claimWorktreeForRun(db, { companyId, runId, worktreePath }))
        .rejects.toThrow(WorktreeClaimConflictError);
      expect(await claimWorktreeForCollector(db, { companyId, worktreePath })).toBeNull();
    } finally {
      stalled.mockRestore();
    }
    expect(await db.select().from(worktreeClaims)).toEqual([]);
  });

  it("does not hold a stalled directory against its healthy neighbours", async () => {
    const { companyId, runId } = await seedRunningRun();
    const parent = path.join(os.tmpdir(), `paperclip-wt-${randomUUID()}`);
    const [first, second, healthy] = ["first", "second", "healthy"].map((name) => path.join(parent, name));
    const claim = (worktreePath: string) =>
      claimWorktreeForRun(db, { companyId, runId, worktreePath }).then(() => null, (error: unknown) => error);
    const unwedge: Array<() => void> = [];
    const realpath = fs.realpath;
    const stalled = vi.spyOn(fs, "realpath").mockImplementation(((target: string) =>
      target === first || target === second
        ? new Promise<string>((resolve) => unwedge.push(() => resolve(target)))
        : realpath(target)) as typeof fs.realpath);
    const stall = async (worktreePath: string) => {
      vi.useFakeTimers();
      const pending = resolveWorktreeClaimPath(worktreePath).catch(() => undefined);
      await vi.runOnlyPendingTimersAsync();
      await pending;
      vi.useRealTimers();
    };
    try {
      await stall(first!);
      expect(await claim(healthy!)).toBeNull();
      expect(await claim(first!)).toMatchObject({ unreadable: true });

      // A read beside a stall holds the last slot until it answers, so a concurrent one waits.
      const slow = claim(second!);
      await vi.waitFor(() => expect(unwedge).toHaveLength(2));
      expect(await claim(healthy!)).toMatchObject({ unreadable: false });
      unwedge.pop()!();
      expect(await slow).toBeNull();

      // At the thread limit a neighbour is not read, so the refusal does not count against it.
      await stall(second!);
      expect(await claim(healthy!)).toMatchObject({ unreadable: false });
    } finally {
      vi.useRealTimers();
      for (const release of unwedge) release();
      await vi.waitFor(() => expect(reclaimFsOutstandingCount()).toBe(0));
      stalled.mockRestore();
    }
  });

  /** An issue that gets its own git worktree. */
  async function seedIsolatedIssue() {
    const [companyId, agentId, issueId, projectId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-claim-repo-"));
    tempRoots.push(repoRoot);
    const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: repoRoot });
    await git("init");
    await writeFile(path.join(repoRoot, "README.md"), "claim\n", "utf8");
    await git("add", "README.md");
    await git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "initial");

    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Claims", status: "active" });
    const [projectWorkspace] = await db
      .insert(projectWorkspaces)
      .values({ companyId, projectId, name: "Primary", cwd: repoRoot, isPrimary: true })
      .returning();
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
      projectId,
      projectWorkspaceId: projectWorkspace!.id,
      title: "Takes its worktree up again",
      status: "in_progress",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      identifier: "PAP-65855",
      executionWorkspaceSettings: { mode: "isolated_workspace" },
    });
    const wake = () =>
      heartbeat.wakeup(agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_commented",
        payload: { issueId },
        contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_commented", skipIssueComment: true },
      });
    return { companyId, agentId, issueId, git, wake };
  }

  async function seedBranchHolder(companyId: string, issueId: string, branchKey: string) {
    const [agentId, runId] = [randomUUID(), randomUUID()];
    await db.insert(agents).values({ id: agentId, companyId, name: "Holder", role: "engineer" });
    await db.insert(heartbeatRuns)
      .values({ id: runId, companyId, agentId, status: "running", invocationSource: "automation" });
    await acquireBranchRunClaim(db, { companyId, branchKey, executionWorkspaceId: null, issueId, runId, agentId });
    return runId;
  }

  it("claims a new worktree's branch before it removes a stale registration (BLO-67159)", async () => {
    const { companyId, issueId, git, wake } = await seedIsolatedIssue();
    const first = await wake();
    await vi.waitFor(async () => {
      expect(await heartbeat.getRun(first!.id)).toMatchObject({ status: "succeeded" });
      expect(await db.select().from(worktreeClaims)).toEqual([]);
    }, { timeout: 30_000 });
    const [row] = await db.select().from(executionWorkspaces);
    await db.update(executionWorkspaces).set({ status: "archived" });
    await db.update(issues).set({ executionWorkspaceId: null, executionWorkspacePreference: null });
    // The first run's ownership lock stays on the registration.
    await rm(row!.providerRef!, { recursive: true });
    const holderRunId = await seedBranchHolder(
      companyId,
      issueId,
      computeBranchClaimKey({ repoUrl: row!.repoUrl, branchName: row!.branchName! }),
    );
    adapterExecute.mockClear();

    const run = await wake();
    await expectDeferred(run!.id);
    expect((await git("worktree", "list", "--porcelain")).stdout).toContain("locked paperclip-owned");
    // Neither removed nor added again: a claim taken only after realization would have recreated it.
    await expect(fs.stat(row!.providerRef!)).rejects.toThrow("ENOENT");

    await releaseBranchRunClaim(db, { runId: holderRunId, reason: "test" });
    await retryDeferred(run!.id);
    await vi.waitFor(() => expect(adapterExecute).toHaveBeenCalled(), { timeout: 30_000 });
    const [created] = (await db.select().from(executionWorkspaces)).filter((w) => w.id !== row!.id);
    const [claim] = await db.select().from(branchRunClaims).where(eq(branchRunClaims.heartbeatRunId, run!.id));
    expect(claim!.executionWorkspaceId).toBe(created!.id);
  }, 120_000);

  it("holds no first branch while it waits for a second one (BLO-67844)", async () => {
    const { companyId, agentId, issueId, wake } = await seedIsolatedIssue();
    const first = await wake();
    await vi.waitFor(async () => {
      expect(await heartbeat.getRun(first!.id)).toMatchObject({ status: "succeeded" });
    }, { timeout: 30_000 });
    const [row] = await db.select().from(executionWorkspaces);
    await seedBranchHolder(
      companyId,
      issueId,
      computeBranchClaimKey({ repoUrl: row!.repoUrl, branchName: row!.branchName! }),
    );
    const run = await wake();
    await expectDeferred(run!.id);
    // As if this run had claimed another branch before the refusal.
    await acquireBranchRunClaim(db, {
      companyId,
      branchKey: "repo#first",
      executionWorkspaceId: null,
      issueId,
      runId: run!.id,
      agentId,
    });

    await retryDeferred(run!.id);
    await vi.waitFor(async () => {
      expect((await heartbeat.getRun(run!.id))!.contextSnapshot)
        .toHaveProperty("paperclipBranchClaimRetryAttempt", 2);
    }, { timeout: 30_000 });
    await heartbeat.drainInFlightExecutions();

    expect((await heartbeat.getRun(run!.id))!.status).toBe("queued");
    // Another run can take the first branch; this throws while the queued run still holds it.
    await seedBranchHolder(companyId, issueId, "repo#first");
  }, 120_000);

  it.each(["on its workspace row", "on a new workspace row"] as const)(
    "waits for the collector before it takes a worktree up again %s",
    async (how) => {
      const { companyId, agentId, issueId, wake } = await seedIsolatedIssue();

      const first = await wake();
      await vi.waitFor(async () => {
        expect(await heartbeat.getRun(first!.id)).toMatchObject({ status: "succeeded", error: null, errorCode: null });
        expect(await db.select().from(worktreeClaims)).toEqual([]);
      }, { timeout: 30_000 });
      const [row] = await db.select().from(executionWorkspaces);
      const worktreePath = row!.providerRef!;
      if (how === "on a new workspace row") {
        await db.update(executionWorkspaces).set({ status: "archived" });
        await db.update(issues).set({ executionWorkspaceId: null, executionWorkspacePreference: null });
      }
      const claimId = await claimWorktreeForCollector(db, { companyId, worktreePath });
      expect(claimId).not.toBeNull();
      adapterExecute.mockClear();

      const run = await wake();
      await expectDeferred(run!.id);
      expect(adapterExecute).not.toHaveBeenCalled();
      // Refused again while it holds a branch, as after a late claim in realization.
      await acquireBranchRunClaim(db, {
        companyId,
        branchKey: "repo#held",
        executionWorkspaceId: null,
        issueId,
        runId: run!.id,
        agentId,
      });
      await retryDeferred(run!.id);
      await vi.waitFor(async () => {
        expect((await heartbeat.getRun(run!.id))!.contextSnapshot)
          .toHaveProperty("paperclipWorktreeClaimRetryAttempt", 2);
        const held = await db.select().from(branchRunClaims).where(eq(branchRunClaims.heartbeatRunId, run!.id));
        expect(held.map((claim) => claim.releaseReason)).toEqual(["worktree_claim_deferred"]);
      }, { timeout: 10_000 });
      // Not branch contention, so its backoff is untouched.
      expect((await heartbeat.getRun(run!.id))!.contextSnapshot)
        .not.toHaveProperty("paperclipBranchClaimRetryAttempt");
      expect(adapterExecute).not.toHaveBeenCalled();

      await releaseWorktreeClaim(db, claimId!);

      // Another run holds the branch. The worktree claims hold, so earlier failed reads no longer count.
      const holderRunId = await seedBranchHolder(
        companyId,
        issueId,
        computeBranchClaimKey({ repoUrl: row!.repoUrl, branchName: row!.branchName! }),
      );
      const context = (await heartbeat.getRun(run!.id))!.contextSnapshot as Record<string, unknown>;
      await db.update(heartbeatRuns)
        .set({ contextSnapshot: { ...context, paperclipWorktreeUnreadableAttempt: 7 } })
        .where(eq(heartbeatRuns.id, run!.id));
      await retryDeferred(run!.id);
      await vi.waitFor(async () => {
        const latest = (await heartbeat.getRun(run!.id))!;
        expect(latest.status).toBe("queued");
        expect(latest.contextSnapshot).toHaveProperty("paperclipBranchClaimRetryAttempt", 1);
        expect(latest.contextSnapshot).not.toHaveProperty("paperclipWorktreeUnreadableAttempt");
      }, { timeout: 30_000 });
      expect(adapterExecute).not.toHaveBeenCalled();

      await releaseBranchRunClaim(db, { runId: holderRunId, reason: "test" });
      await retryDeferred(run!.id);
      await vi.waitFor(() => expect(adapterExecute).toHaveBeenCalled(), { timeout: 30_000 });
      expect(JSON.stringify(adapterExecute.mock.calls[0]?.[0])).toContain(worktreePath);
    },
    120_000,
  );

  /** An issue whose saved session, not a project or a worktree row, names the directory. */
  async function seedResumedSession(adapterType = "codex_local") {
    const [companyId, agentId, issueId, priorRunId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const sessionDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-session-dir-"));
    tempRoots.push(sessionDir);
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
      adapterType,
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Resumes a session",
      status: "in_progress",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      identifier: "PAP-65854",
    });
    await db.insert(heartbeatRuns).values({
      id: priorRunId,
      companyId,
      agentId,
      status: "succeeded",
      invocationSource: "automation",
      contextSnapshot: { issueId },
      sessionIdAfter: "session-1",
    });
    await db.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType,
      taskKey: issueId,
      sessionParamsJson: { sessionId: "session-1", cwd: sessionDir },
      sessionDisplayId: "session-1",
      lastRunId: priorRunId,
    });
    const wake = () => heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId, resumeFromRunId: priorRunId },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_commented" },
    });
    return { companyId, issueId, sessionDir, wake };
  }

  // The run has no project and no worktree row: only the session names the directory.
  it("waits for the collector before it enters the session's directory", async () => {
    const { companyId, sessionDir, wake } = await seedResumedSession();
    const claimId = await claimWorktreeForCollector(db, { companyId, worktreePath: sessionDir });
    expect(claimId).not.toBeNull();

    const run = await wake();
    await expectDeferred(run!.id);
    expect(adapterExecute).not.toHaveBeenCalled();

    await releaseWorktreeClaim(db, claimId!);
    await retryDeferred(run!.id);

    await vi.waitFor(() => expect(adapterExecute).toHaveBeenCalled(), { timeout: 10_000 });
    expect(JSON.stringify(adapterExecute.mock.calls[0]?.[0])).toContain(sessionDir);
    // The run's own claim goes with it.
    await vi.waitFor(async () => {
      expect(await db.select().from(worktreeClaims)).toEqual([]);
    });
  }, 120_000);

  it("frees a K8s run's agent slot while it waits for the collector", async () => {
    const { companyId, sessionDir, wake } = await seedResumedSession("claude_k8s");
    const claimId = await claimWorktreeForCollector(db, { companyId, worktreePath: sessionDir });

    const run = await wake();
    await expectDeferred(run!.id);
    await vi.waitFor(async () => {
      const [reservation] = await db.select().from(externalRuntimeReservations);
      expect(reservation).toMatchObject({ runId: run!.id, releaseReason: "worktree_claim_deferred" });
    });

    await releaseWorktreeClaim(db, claimId!);
    await retryDeferred(run!.id);
    await vi.waitFor(() => expect(adapterExecute).toHaveBeenCalled(), { timeout: 10_000 });
  }, 120_000);

  it("defers a run whose directory was removed before its base checkout claim", async () => {
    const { sessionDir, wake } = await seedResumedSession();
    const realpath = fs.realpath;
    let claims = 0;
    const removal = vi.spyOn(fs, "realpath").mockImplementation((async (target: string) => {
      // The second claim of the directory is the base checkout's, after the run resolved it.
      if (target === sessionDir && ++claims === 2) await rm(sessionDir, { recursive: true });
      return realpath(target);
    }) as typeof fs.realpath);
    let runId: string;
    try {
      runId = (await wake())!.id;
      await expectDeferred(runId);
      expect(adapterExecute).not.toHaveBeenCalled();
      // It counts against the limit: nothing else ends it if the path stays unusable.
      expect((await heartbeat.getRun(runId))!.contextSnapshot)
        .toHaveProperty("paperclipWorktreeUnreadableAttempt", 1);
    } finally {
      removal.mockRestore();
    }
    // The retry resolves a directory that exists.
    await retryDeferred(runId);
    await vi.waitFor(() => expect(adapterExecute).toHaveBeenCalled(), { timeout: 10_000 });
  }, 120_000);

  it("claims the base checkout of a run that gets no worktree of its own", async () => {
    const baseCwd = await mkdtemp(path.join(os.tmpdir(), "paperclip-claim-base-"));
    tempRoots.push(baseCwd);
    const claimWorktree = vi.fn(async () => {
      throw new Error("held");
    });

    await expect(realizeExecutionWorkspace({
      base: {
        baseCwd,
        source: "project_primary",
        projectId: null,
        workspaceId: null,
        repoUrl: null,
        repoRef: null,
      },
      config: {},
      issue: null,
      agent: { id: "agent", name: "Coder", companyId: "company" },
      claimWorktree,
    })).rejects.toThrow("held");
    expect(claimWorktree).toHaveBeenCalledWith(baseCwd, true);
  });

  async function seedBranchWorktreeRepo() {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-claim-list-"));
    tempRoots.push(root);
    const repoRoot = path.join(root, "repo");
    const elsewhere = path.join(root, "elsewhere");
    const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: repoRoot });
    await fs.mkdir(repoRoot);
    await git("init", "-b", "main");
    await writeFile(path.join(repoRoot, "README.md"), "claim\n", "utf8");
    await git("add", "README.md");
    await git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "initial");
    const realize = (
      claimWorktree: (worktreePath: string, mustExist?: boolean) => Promise<void>,
      recorder?: Parameters<typeof realizeExecutionWorkspace>[0]["recorder"],
    ) =>
      realizeExecutionWorkspace({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: null,
          workspaceId: null,
          repoUrl: null,
          repoRef: "main",
        },
        config: { workspaceStrategy: { type: "git_worktree", branchTemplate: "claimed" } },
        issue: null,
        agent: { id: "agent", name: "Coder", companyId: "company" },
        claimWorktree,
        recorder,
      });
    return { git, elsewhere, realize };
  }

  it("creates the worktree again when the branch's one is removed before its claim", async () => {
    const { git, elsewhere, realize } = await seedBranchWorktreeRepo();
    await git("worktree", "add", "-b", "claimed", elsewhere);
    const listed = await fs.realpath(elsewhere);

    const workspace = await realize(async (worktreePath) => {
      if (worktreePath === listed) await git("worktree", "remove", listed);
    });

    expect(workspace.cwd).not.toBe(listed);
    expect((await fs.stat(workspace.cwd)).isDirectory()).toBe(true);
  }, 120_000);

  it("refuses the branch's worktree when it cannot be listed again after its claim", async () => {
    const { git, elsewhere, realize } = await seedBranchWorktreeRepo();
    await git("worktree", "add", "-b", "claimed", elsewhere);
    const listed = await fs.realpath(elsewhere);

    await expect(realize(async (worktreePath) => {
      if (worktreePath === listed) await git("config", "core.repositoryFormatVersion", "99");
    })).rejects.toThrow("is not reusable");
  }, 120_000);

  it("requires a worktree found after a failed add to still exist once claimed", async () => {
    const { git, elsewhere, realize } = await seedBranchWorktreeRepo();
    const claims: Array<[string, boolean | undefined]> = [];
    const addErrors = ["already exists", "already checked out"];

    await expect(realize(
      async (worktreePath, mustExist) => {
        claims.push([worktreePath, mustExist]);
        if (claims.length === 2) throw new Error("held");
      },
      {
        attachExecutionWorkspaceId: async () => {},
        // Another run takes the branch between the list and the add. The errors are git's before 2.42.
        recordOperation: (async () => {
          if (addErrors.length === 2) await git("worktree", "add", "-b", "claimed", elsewhere);
          throw new Error(addErrors.shift());
        }) as never,
      },
    )).rejects.toThrow("held");

    expect(claims[1]).toEqual([await fs.realpath(elsewhere), true]);
  }, 120_000);

  function failReadsOf(dir: string) {
    const realpath = fs.realpath;
    return vi.spyOn(fs, "realpath").mockImplementation(((target: string) =>
      target === dir
        ? Promise.reject(Object.assign(new Error("stale"), { code: "ESTALE" }))
        : realpath(target)) as typeof fs.realpath);
  }

  it("forgets failed reads once every claim of a dispatch has held", async () => {
    const { sessionDir, wake } = await seedResumedSession();
    const stalled = failReadsOf(sessionDir);
    let runId: string;
    try {
      runId = (await wake())!.id;
      await expectDeferred(runId);
    } finally {
      stalled.mockRestore();
    }
    await retryDeferred(runId);
    await vi.waitFor(async () => {
      expect((await heartbeat.getRun(runId))?.status).toBe("succeeded");
    }, { timeout: 10_000 });
    expect((await heartbeat.getRun(runId))!.contextSnapshot).not.toHaveProperty("paperclipWorktreeUnreadableAttempt");
  }, 120_000);

  it("gives a directory that never becomes readable to recovery instead of retrying it forever", async () => {
    const { issueId, sessionDir, wake } = await seedResumedSession();
    const stalled = failReadsOf(sessionDir);
    try {
      const run = await wake();
      await expectDeferred(run!.id);
      const context = (await heartbeat.getRun(run!.id))!.contextSnapshot as Record<string, unknown>;
      expect(context).toHaveProperty("paperclipWorktreeUnreadableAttempt", 1);
      // One read short of the limit.
      await db.update(heartbeatRuns)
        .set({ contextSnapshot: { ...context, paperclipWorktreeUnreadableAttempt: 7 } })
        .where(eq(heartbeatRuns.id, run!.id));
      await retryDeferred(run!.id);

      await vi.waitFor(async () => {
        expect(await heartbeat.getRun(run!.id))
          .toMatchObject({ status: "failed", errorCode: "workspace_validation_failed" });
        const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
        expect(issue!.status).toBe("blocked");
      }, { timeout: 10_000 });
      expect(adapterExecute).not.toHaveBeenCalled();
    } finally {
      stalled.mockRestore();
    }
  }, 120_000);
});
