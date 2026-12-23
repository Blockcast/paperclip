import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { executionWorkspaceRoutes } from "../routes/execution-workspaces.js";

const mockExecutionWorkspaceService = vi.hoisted(() => ({
  list: vi.fn(),
  listOverview: vi.fn(),
  listSummaries: vi.fn(),
  getById: vi.fn(),
  getCloseReadiness: vi.fn(),
  reconcileExecutionWorkspaceBranch: vi.fn(),
  update: vi.fn(),
  replaceRecordedBaseRef: vi.fn(),
  recordBaseRefSnapshot: vi.fn(),
}));

const mockWorkspaceOperationService = vi.hoisted(() => ({
  listForExecutionWorkspace: vi.fn(),
  createRecorder: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  decide: vi.fn(),
}));
const mockLogActivity = vi.hoisted(() => vi.fn(async () => undefined));

const mockEnsureWorkspace = vi.hoisted(() => vi.fn());
const mockRunJob = vi.hoisted(() => vi.fn(async () => null));
const mockStartServices = vi.hoisted(() => vi.fn(async () => []));

vi.mock("../services/workspace-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/workspace-runtime.js")>()),
  ensurePersistedExecutionWorkspaceAvailable: mockEnsureWorkspace,
  runWorkspaceJobForControl: mockRunJob,
  startRuntimeServicesForWorkspaceControl: mockStartServices,
}));

vi.mock("../services/index.js", () => ({
  accessService: () => mockAccessService,
  executionWorkspaceService: () => mockExecutionWorkspaceService,
  heartbeatService: () => mockHeartbeatService,
  logActivity: mockLogActivity,
  workspaceOperationService: () => mockWorkspaceOperationService,
}));

function createApp(actor: Record<string, unknown> = {
  type: "board",
  userId: "local-board",
  companyIds: ["company-1"],
  source: "session",
  isInstanceAdmin: false,
}, db: object = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", executionWorkspaceRoutes(db as any));
  app.use(errorHandler);
  return app;
}

describe.sequential("execution workspace routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      action: "company_scope:read",
      reason: "allow_test",
      explanation: "Allowed by test mock.",
    });
    mockExecutionWorkspaceService.list.mockResolvedValue([]);
    mockExecutionWorkspaceService.listOverview.mockResolvedValue({
      items: [],
      total: 0,
      limit: 50,
      offset: 0,
      hasMore: false,
      nextOffset: null,
    });
    mockExecutionWorkspaceService.listSummaries.mockResolvedValue([
      {
        id: "workspace-1",
        name: "Alpha",
        mode: "isolated_workspace",
        projectWorkspaceId: null,
      },
    ]);
    mockExecutionWorkspaceService.getById.mockResolvedValue(null);
    mockExecutionWorkspaceService.reconcileExecutionWorkspaceBranch.mockResolvedValue(null);
    mockHeartbeatService.wakeup.mockResolvedValue(null);
  });

  it("uses summary mode for lightweight workspace lookups", async () => {
    const res = await request(createApp())
      .get("/api/companies/company-1/execution-workspaces?summary=true&reuseEligible=true");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        id: "workspace-1",
        name: "Alpha",
        mode: "isolated_workspace",
        projectWorkspaceId: null,
      },
    ]);
    expect(mockExecutionWorkspaceService.listSummaries).toHaveBeenCalledWith("company-1", {
      projectId: undefined,
      projectWorkspaceId: undefined,
      issueId: undefined,
      status: undefined,
      reuseEligible: true,
    });
    expect(mockExecutionWorkspaceService.list).not.toHaveBeenCalled();
  });

  it("delegates bounded workspace overview queries", async () => {
    const res = await request(createApp())
      .get("/api/companies/company-1/workspace-overview?status=active,idle&limit=25&offset=10");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      items: [],
      total: 0,
      limit: 50,
      offset: 0,
      hasMore: false,
      nextOffset: null,
    });
    expect(mockExecutionWorkspaceService.listOverview).toHaveBeenCalledWith("company-1", {
      status: ["active", "idle"],
      limit: 25,
      offset: 10,
    });
  });

  it("rejects invalid workspace overview pagination", async () => {
    const res = await request(createApp())
      .get("/api/companies/company-1/workspace-overview?limit=1000");

    expect(res.status).toBe(422);
    expect(mockExecutionWorkspaceService.listOverview).not.toHaveBeenCalled();
  });

  it.each([
    ["forward", { mode: "forward" }],
    ["override", { mode: "override", reason: "operator break-glass" }],
    ["quarantine_restore", { mode: "quarantine_restore", reason: "rescue dirty branch" }],
  ])("rejects agent actors for %s branch reconciliation", async (_mode, body) => {
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
    });

    const res = await request(createApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_jwt",
      runId: "run-1",
    }))
      .post("/api/execution-workspaces/workspace-1/reconcile-branch")
      .send(body);

    expect(res.status).toBe(403);
    expect(mockExecutionWorkspaceService.reconcileExecutionWorkspaceBranch).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("logs branch reconciliation activity after the service operation succeeds", async () => {
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
    });
    mockExecutionWorkspaceService.reconcileExecutionWorkspaceBranch.mockResolvedValue({
      workspace: {
        id: "workspace-1",
        companyId: "company-1",
        sourceIssueId: "issue-1",
        branchName: "feature/current",
      },
      inspection: {
        fingerprint: "workspace_incoherence:v1:sha256:test",
        worktreePath: "/tmp/worktree",
        repoRoot: "/tmp/repo",
        fromBranch: "feature/recorded",
        toBranch: "feature/current",
        fromSha: "1111111",
        toSha: "2222222",
        ancestryVerdict: "ancestor",
        cleanliness: "clean",
        statusEntryCount: 0,
        plainLanguageReason: "forward",
      },
      recoveryAction: {
        id: "recovery-1",
      },
      auditCommentId: "comment-1",
    });

    const res = await request(createApp())
      .post("/api/execution-workspaces/workspace-1/reconcile-branch")
      .send({ mode: "forward" });

    expect(res.status).toBe(200);
    expect(mockExecutionWorkspaceService.reconcileExecutionWorkspaceBranch).toHaveBeenCalledWith("workspace-1", {
      mode: "forward",
      reason: null,
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    });
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "execution_workspace.branch_reconciled",
      entityType: "execution_workspace",
      entityId: "workspace-1",
      details: expect.objectContaining({
        mode: "forward",
        fromBranch: "feature/recorded",
        toBranch: "feature/current",
        fromSha: "1111111",
        toSha: "2222222",
        ancestryVerdict: "ancestor",
        fingerprint: "workspace_incoherence:v1:sha256:test",
        sourceIssueId: "issue-1",
        auditCommentId: "comment-1",
        recoveryActionId: "recovery-1",
      }),
    }));
  });

  it("accepts quarantine_restore, logs the rescue ref, and wakes the restored source issue", async () => {
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
    });
    mockExecutionWorkspaceService.reconcileExecutionWorkspaceBranch.mockResolvedValue({
      workspace: {
        id: "workspace-1",
        companyId: "company-1",
        sourceIssueId: "issue-1",
        branchName: "feature/recorded",
      },
      inspection: {
        fingerprint: "workspace_incoherence:v1:sha256:dirty",
        worktreePath: "/tmp/worktree",
        repoRoot: "/tmp/repo",
        fromBranch: "feature/recorded",
        toBranch: "feature/live",
        fromSha: "1111111",
        toSha: "2222222",
        ancestryVerdict: "diverged",
        cleanliness: "dirty",
        statusEntryCount: 2,
        plainLanguageReason: "dirty live branch",
      },
      recoveryAction: {
        id: "recovery-1",
      },
      auditCommentId: "comment-1",
      rescueRef: {
        branchName: "paperclip/rescue/PAP-123/20260709T120000Z",
        commitSha: "3333333",
        fileCount: 2,
        sourceAuditCommentId: "comment-0",
        claimantAuditCommentId: null,
      },
      restoredSourceIssue: {
        id: "issue-1",
        companyId: "company-1",
        status: "todo",
        assigneeAgentId: "agent-1",
      },
      sourceIssueStatusChanged: true,
    });

    const res = await request(createApp())
      .post("/api/execution-workspaces/workspace-1/reconcile-branch")
      .send({ mode: "quarantine_restore" });

    expect(res.status).toBe(200);
    expect(mockExecutionWorkspaceService.reconcileExecutionWorkspaceBranch).toHaveBeenCalledWith("workspace-1", {
      mode: "quarantine_restore",
      reason: null,
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    });
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "execution_workspace.branch_reconciled",
      entityType: "execution_workspace",
      entityId: "workspace-1",
      details: expect.objectContaining({
        mode: "quarantine_restore",
        fingerprint: "workspace_incoherence:v1:sha256:dirty",
        recoveryActionId: "recovery-1",
        rescueRef: expect.objectContaining({
          branchName: "paperclip/rescue/PAP-123/20260709T120000Z",
          commitSha: "3333333",
        }),
        sourceIssueStatus: "todo",
      }),
    }));
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith("agent-1", expect.objectContaining({
      source: "automation",
      reason: "issue_recovery_action_restored",
      payload: expect.objectContaining({
        issueId: "issue-1",
        recoveryActionId: "recovery-1",
        executionWorkspaceId: "workspace-1",
        rescueRef: "paperclip/rescue/PAP-123/20260709T120000Z",
        mutation: "execution_workspace_quarantine_restore",
      }),
      contextSnapshot: expect.objectContaining({
        issueId: "issue-1",
        taskId: "issue-1",
        wakeReason: "issue_recovery_action_restored",
        source: "execution_workspace.quarantine_restore",
        recoveryActionId: "recovery-1",
        executionWorkspaceId: "workspace-1",
        rescueRef: "paperclip/rescue/PAP-123/20260709T120000Z",
      }),
    }));
  });

  it("wakes a restored in_review agent participant after quarantine_restore", async () => {
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
    });
    mockExecutionWorkspaceService.reconcileExecutionWorkspaceBranch.mockResolvedValue({
      workspace: {
        id: "workspace-1",
        companyId: "company-1",
        sourceIssueId: "issue-1",
        branchName: "feature/recorded",
      },
      inspection: {
        fingerprint: "workspace_incoherence:v1:sha256:dirty",
        worktreePath: "/tmp/worktree",
        repoRoot: "/tmp/repo",
        fromBranch: "feature/recorded",
        toBranch: "feature/live",
        fromSha: "1111111",
        toSha: "2222222",
        ancestryVerdict: "diverged",
        cleanliness: "dirty",
        statusEntryCount: 2,
        plainLanguageReason: "dirty live branch",
      },
      recoveryAction: {
        id: "recovery-1",
      },
      auditCommentId: "comment-1",
      rescueRef: null,
      restoredSourceIssue: {
        id: "issue-1",
        companyId: "company-1",
        status: "in_review",
        assigneeAgentId: "reviewer-agent-1",
      },
      sourceIssueStatusChanged: true,
    });

    const res = await request(createApp())
      .post("/api/execution-workspaces/workspace-1/reconcile-branch")
      .send({ mode: "quarantine_restore" });

    expect(res.status).toBe(200);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      details: expect.objectContaining({
        sourceIssueStatus: "in_review",
      }),
    }));
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith("reviewer-agent-1", expect.objectContaining({
      reason: "issue_recovery_action_restored",
      payload: expect.objectContaining({
        issueId: "issue-1",
        mutation: "execution_workspace_quarantine_restore",
      }),
      contextSnapshot: expect.objectContaining({
        issueId: "issue-1",
        wakeReason: "issue_recovery_action_restored",
        source: "execution_workspace.quarantine_restore",
      }),
    }));
  });
  // BLO-42036: every closed-workspace guard keys on `closedAt`, which this route
  // does not accept, while it accepted any `status`. A `status: "active"` write
  // on an archived row returned 200 and changed nothing that mattered: the
  // caller then read `status: "active"` and "linked to the closed workspace" out
  // of the same payload.
  it("refuses to reopen a closed workspace by status alone", async () => {
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      name: "Alpha",
      mode: "isolated_workspace",
      status: "archived",
      closedAt: new Date("2026-10-09T04:33:41.181Z"),
    });

    const res = await request(createApp())
      .patch("/api/execution-workspaces/workspace-1")
      .send({ status: "active" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error).toContain("cannot be reopened");
    expect(mockExecutionWorkspaceService.update).not.toHaveBeenCalled();
  });

  it("still allows an ordinary status write on an open workspace", async () => {
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      name: "Alpha",
      mode: "isolated_workspace",
      status: "active",
      closedAt: null,
    });
    mockExecutionWorkspaceService.update.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      name: "Alpha",
      mode: "isolated_workspace",
      status: "idle",
      closedAt: null,
    });

    const res = await request(createApp())
      .patch("/api/execution-workspaces/workspace-1")
      .send({ status: "idle" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockExecutionWorkspaceService.update).toHaveBeenCalled();
  });

  it.each([true, false])("stores and logs a re-detected HEAD base only when the row still says HEAD (%s)", async (stillHead) => {
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      name: "Alpha",
      mode: "isolated_workspace",
      status: "active",
      cwd: "/tmp/workspace-1",
      baseRef: "HEAD",
      config: { workspaceRuntime: { commands: [{ id: "build", name: "build", kind: "job", command: "true" }] } },
    });
    mockExecutionWorkspaceService.replaceRecordedBaseRef.mockResolvedValue(stillHead);
    mockWorkspaceOperationService.createRecorder.mockReturnValue({
      recordOperation: async ({ run }: { run: () => Promise<object> }) => ({ id: "operation-1", ...(await run()) }),
    });
    mockEnsureWorkspace.mockImplementation(async ({ onBaseRefRedetected }) => {
      await onBaseRefRedetected("origin/trunk", "HEAD");
      return { repoRef: "origin/trunk" };
    });

    const res = await request(createApp())
      .post("/api/execution-workspaces/workspace-1/runtime-commands/run")
      .send({ workspaceCommandId: "build" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockRunJob).toHaveBeenCalled();
    expect(mockExecutionWorkspaceService.replaceRecordedBaseRef).toHaveBeenCalledWith("workspace-1", "origin/trunk", "HEAD");
    expect(mockExecutionWorkspaceService.update).not.toHaveBeenCalled();
    expect(
      mockLogActivity.mock.calls.filter((call: unknown[]) => (call[1] as { action: string }).action === "execution_workspace.updated"),
    ).toHaveLength(stillHead ? 1 : 0);
  });

  it("keeps the base recorded by a restore when it then saves the runtime state (BLO-64822)", async () => {
    const stored = {
      id: "workspace-1",
      companyId: "company-1",
      name: "Alpha",
      mode: "isolated_workspace",
      status: "active",
      cwd: "/tmp/workspace-1",
      baseRef: "origin/master",
      metadata: { baseRefSnapshot: { baseRef: "origin/master", resolvedSha: "0".repeat(40) } },
      config: { workspaceRuntime: { services: [{ name: "web", command: "true" }] } },
    };
    const snapshot = { baseRef: "origin/master", resolvedSha: "a".repeat(40) };
    mockExecutionWorkspaceService.getById.mockImplementation(async () => structuredClone(stored));
    mockExecutionWorkspaceService.recordBaseRefSnapshot.mockImplementation(async (_id, next) => {
      stored.metadata.baseRefSnapshot = next;
    });
    mockWorkspaceOperationService.createRecorder.mockReturnValue({
      recordOperation: async ({ run }: { run: () => Promise<object> }) => ({ id: "operation-1", ...(await run()) }),
    });
    mockEnsureWorkspace.mockImplementation(async ({ onBaseShaChanged }) => {
      await onBaseShaChanged({ ...snapshot, resolvedSha: "b".repeat(40) });
      await onBaseShaChanged(snapshot);
      return { cwd: "/tmp/workspace-1" };
    });

    const res = await request(createApp())
      .post("/api/execution-workspaces/workspace-1/runtime-services/start")
      .send({});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockExecutionWorkspaceService.recordBaseRefSnapshot).toHaveBeenCalledWith("workspace-1", snapshot);
    expect(mockExecutionWorkspaceService.update).toHaveBeenCalledWith(
      "workspace-1",
      { metadata: expect.objectContaining({ baseRefSnapshot: snapshot }) },
    );
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "execution_workspace.updated",
      details: {
        changedKeys: ["metadata.baseRefSnapshot"],
        previousResolvedSha: "b".repeat(40),
        resolvedSha: snapshot.resolvedSha,
      },
    }));
  });

  it.each([null, "gone"])("passes the project workspace's ref to a restore with recorded base %s (BLO-64470)", async (baseRef) => {
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      name: "Alpha",
      mode: "isolated_workspace",
      status: "active",
      cwd: "/tmp/workspace-1",
      projectWorkspaceId: "project-workspace-1",
      baseRef,
      config: { workspaceRuntime: { commands: [{ id: "build", name: "build", kind: "job", command: "true" }] } },
    });
    mockWorkspaceOperationService.createRecorder.mockReturnValue({
      recordOperation: async ({ run }: { run: () => Promise<object> }) => ({ id: "operation-1", ...(await run()) }),
    });
    mockEnsureWorkspace.mockResolvedValue(null);
    const db = {
      select: () => ({ from: () => ({ where: async () => [{ cwd: "/tmp/repo", repoRef: "origin/release" }] }) }),
    };

    await request(createApp(undefined, db))
      .post("/api/execution-workspaces/workspace-1/runtime-commands/run")
      .send({ workspaceCommandId: "build" });

    expect(mockEnsureWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ base: expect.objectContaining({ repoRef: "origin/release" }) }),
    );
  });
});
