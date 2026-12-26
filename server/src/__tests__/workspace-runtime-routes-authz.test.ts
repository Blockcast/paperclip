import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { keepStoredPolicyCommands } from "../routes/workspace-command-authz.js";

const mockProjectService = vi.hoisted(() => ({
  create: vi.fn(),
  createWorkspace: vi.fn(),
  getById: vi.fn(),
  listWorkspaces: vi.fn(),
  removeWorkspace: vi.fn(),
  resolveByReference: vi.fn(),
  update: vi.fn(),
  updateWorkspace: vi.fn(),
}));

const mockExecutionWorkspaceService = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
}));

const mockSecretService = vi.hoisted(() => ({
  normalizeEnvBindingsForPersistence: vi.fn(),
}));

const mockEnvironmentService = vi.hoisted(() => ({
  getById: vi.fn(),
}));

const mockWorkspaceOperationService = vi.hoisted(() => ({}));
const mockHeartbeatService = vi.hoisted(() => ({}));
const mockLogActivity = vi.hoisted(() => vi.fn());
const mockGetTelemetryClient = vi.hoisted(() => vi.fn());
const mockAccessService = vi.hoisted(() => ({
  decide: vi.fn(),
}));
const mockAssertCanManageProjectWorkspaceRuntimeServices = vi.hoisted(() => vi.fn());
const mockAssertCanManageExecutionWorkspaceRuntimeServices = vi.hoisted(() => vi.fn());

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: mockGetTelemetryClient,
}));

vi.mock("../services/index.js", () => ({
  accessService: () => mockAccessService,
  environmentService: () => mockEnvironmentService,
  executionWorkspaceService: () => mockExecutionWorkspaceService,
  heartbeatService: () => mockHeartbeatService,
  logActivity: mockLogActivity,
  projectService: () => mockProjectService,
  secretService: () => mockSecretService,
  workspaceOperationService: () => mockWorkspaceOperationService,
}));

vi.mock("../services/workspace-runtime.js", () => ({
  cleanupExecutionWorkspaceArtifacts: vi.fn(),
  startRuntimeServicesForWorkspaceControl: vi.fn(),
  stopRuntimeServicesForExecutionWorkspace: vi.fn(),
  stopRuntimeServicesForProjectWorkspace: vi.fn(),
}));

vi.mock("../routes/workspace-runtime-service-authz.js", () => ({
  assertCanManageProjectWorkspaceRuntimeServices: mockAssertCanManageProjectWorkspaceRuntimeServices,
  assertCanManageExecutionWorkspaceRuntimeServices: mockAssertCanManageExecutionWorkspaceRuntimeServices,
}));

function registerWorkspaceRouteMocks() {
  vi.doMock("../telemetry.js", () => ({
    getTelemetryClient: mockGetTelemetryClient,
  }));

  vi.doMock("../services/index.js", () => ({
    accessService: () => mockAccessService,
    environmentService: () => mockEnvironmentService,
    executionWorkspaceService: () => mockExecutionWorkspaceService,
    heartbeatService: () => mockHeartbeatService,
    logActivity: mockLogActivity,
    projectService: () => mockProjectService,
    secretService: () => mockSecretService,
    workspaceOperationService: () => mockWorkspaceOperationService,
  }));

  vi.doMock("../services/workspace-runtime.js", () => ({
    cleanupExecutionWorkspaceArtifacts: vi.fn(),
    startRuntimeServicesForWorkspaceControl: vi.fn(),
    stopRuntimeServicesForExecutionWorkspace: vi.fn(),
    stopRuntimeServicesForProjectWorkspace: vi.fn(),
  }));

  vi.doMock("../routes/workspace-runtime-service-authz.js", () => ({
    assertCanManageProjectWorkspaceRuntimeServices: mockAssertCanManageProjectWorkspaceRuntimeServices,
    assertCanManageExecutionWorkspaceRuntimeServices: mockAssertCanManageExecutionWorkspaceRuntimeServices,
  }));
}

let appImportCounter = 0;

async function createProjectApp(actor: Record<string, unknown>) {
  registerWorkspaceRouteMocks();
  appImportCounter += 1;
  const routeModulePath = `../routes/projects.js?workspace-runtime-routes-authz-${appImportCounter}`;
  const middlewareModulePath = `../middleware/index.js?workspace-runtime-routes-authz-${appImportCounter}`;
  const [{ projectRoutes }, { errorHandler }] = await Promise.all([
    import(routeModulePath) as Promise<typeof import("../routes/projects.js")>,
    import(middlewareModulePath) as Promise<typeof import("../middleware/index.js")>,
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", projectRoutes({} as any));
  app.use(errorHandler);
  return app;
}

async function createExecutionWorkspaceApp(actor: Record<string, unknown>) {
  registerWorkspaceRouteMocks();
  appImportCounter += 1;
  const routeModulePath = `../routes/execution-workspaces.js?workspace-runtime-routes-authz-${appImportCounter}`;
  const middlewareModulePath = `../middleware/index.js?workspace-runtime-routes-authz-${appImportCounter}`;
  const [{ executionWorkspaceRoutes }, { errorHandler }] = await Promise.all([
    import(routeModulePath) as Promise<typeof import("../routes/execution-workspaces.js")>,
    import(middlewareModulePath) as Promise<typeof import("../middleware/index.js")>,
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", executionWorkspaceRoutes({} as any));
  app.use(errorHandler);
  return app;
}

function buildProject(overrides: Record<string, unknown> = {}) {
  return {
    id: "project-1",
    companyId: "company-1",
    urlKey: "project-1",
    goalId: null,
    goalIds: [],
    goals: [],
    name: "Project",
    description: null,
    status: "backlog",
    leadAgentId: null,
    targetDate: null,
    color: null,
    env: null,
    pauseReason: null,
    pausedAt: null,
    executionWorkspacePolicy: null,
    codebase: null,
    workspaces: [],
    primaryWorkspace: null,
    archivedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function buildExecutionWorkspace(overrides: Record<string, unknown> = {}) {
  return {
    id: "workspace-1",
    companyId: "company-1",
    projectId: "project-1",
    projectWorkspaceId: null,
    sourceIssueId: null,
    mode: "isolated_workspace",
    strategyType: "git_worktree",
    name: "Workspace",
    status: "active",
    cwd: "/tmp/workspace",
    repoUrl: null,
    baseRef: "main",
    branchName: "feature/test",
    providerType: "git_worktree",
    providerRef: null,
    derivedFromExecutionWorkspaceId: null,
    lastUsedAt: new Date(),
    openedAt: new Date(),
    closedAt: null,
    cleanupEligibleAt: null,
    cleanupReason: null,
    config: null,
    metadata: null,
    runtimeServices: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe.sequential("workspace runtime service route authorization", () => {
  const projectId = "11111111-1111-4111-8111-111111111111";
  const workspaceId = "22222222-2222-4222-8222-222222222222";
  const executionWorkspaceId = "33333333-3333-4333-8333-333333333333";

  beforeEach(() => {
    vi.clearAllMocks();
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      action: "company_scope:read",
      reason: "allow_test",
      explanation: "Allowed by test mock.",
    });
    mockEnvironmentService.getById.mockResolvedValue(null);
    mockSecretService.normalizeEnvBindingsForPersistence.mockImplementation(async (_companyId, env) => env);
    mockProjectService.resolveByReference.mockResolvedValue({ ambiguous: false, project: null });
    mockProjectService.create.mockResolvedValue(buildProject());
    mockProjectService.update.mockResolvedValue(buildProject());
    mockProjectService.createWorkspace.mockResolvedValue({
      id: workspaceId,
      companyId: "company-1",
      projectId,
      name: "Workspace",
      sourceType: "local_path",
      cwd: "/tmp/project",
      repoUrl: null,
      repoRef: null,
      defaultRef: null,
      visibility: "default",
      setupCommand: null,
      cleanupCommand: null,
      remoteProvider: null,
      remoteWorkspaceRef: null,
      sharedWorkspaceKey: null,
      metadata: null,
      runtimeConfig: null,
      isPrimary: false,
      runtimeServices: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockProjectService.listWorkspaces.mockResolvedValue([{
      id: workspaceId,
      companyId: "company-1",
      projectId,
      name: "Workspace",
      sourceType: "local_path",
      cwd: "/tmp/project",
      repoUrl: null,
      repoRef: null,
      defaultRef: null,
      visibility: "default",
      setupCommand: null,
      cleanupCommand: null,
      remoteProvider: null,
      remoteWorkspaceRef: null,
      sharedWorkspaceKey: null,
      metadata: null,
      runtimeConfig: null,
      isPrimary: false,
      runtimeServices: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    }]);
    mockProjectService.updateWorkspace.mockResolvedValue({
      id: workspaceId,
      companyId: "company-1",
      projectId,
      name: "Workspace",
      sourceType: "local_path",
      cwd: "/tmp/project",
      repoUrl: null,
      repoRef: null,
      defaultRef: null,
      visibility: "default",
      setupCommand: null,
      cleanupCommand: null,
      remoteProvider: null,
      remoteWorkspaceRef: null,
      sharedWorkspaceKey: null,
      metadata: null,
      runtimeConfig: null,
      isPrimary: false,
      runtimeServices: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockExecutionWorkspaceService.update.mockResolvedValue(buildExecutionWorkspace());
    mockAssertCanManageProjectWorkspaceRuntimeServices.mockResolvedValue(undefined);
    mockAssertCanManageExecutionWorkspaceRuntimeServices.mockResolvedValue(undefined);
  });

  it("rejects agent callers for project workspace runtime service mutations when workspace auth denies access", async () => {
    const { forbidden } = await import("../errors.js");
    mockProjectService.getById.mockResolvedValue(buildProject({
      id: projectId,
      workspaces: [{
        id: workspaceId,
        companyId: "company-1",
        projectId,
        name: "Workspace",
        sourceType: "local_path",
        cwd: "/tmp/project",
        repoUrl: null,
        repoRef: null,
        defaultRef: null,
        visibility: "default",
        setupCommand: null,
        cleanupCommand: null,
        remoteProvider: null,
        remoteWorkspaceRef: null,
        sharedWorkspaceKey: null,
        metadata: null,
        runtimeConfig: null,
        isPrimary: false,
        runtimeServices: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      }],
    }));
    mockAssertCanManageProjectWorkspaceRuntimeServices.mockRejectedValue(
      forbidden("Missing permission to manage workspace runtime services"),
    );
    const app = await createProjectApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_key",
      runId: "run-1",
    });

    const res = await request(app)
      .post(`/api/projects/${projectId}/workspaces/${workspaceId}/runtime-services/start`)
      .send({});

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("Missing permission");
    expect(mockProjectService.getById).toHaveBeenCalledWith(projectId);
    expect(mockAssertCanManageProjectWorkspaceRuntimeServices).toHaveBeenCalled();
    // These route tests cold-import errors.js + the project/execution-workspace
    // route + middleware modules per case. On the shared ARC pool under CPU
    // contention that transform occasionally exceeds a 15s budget; when this
    // test times out its in-flight request is not aborted and later lands its
    // assertCanManage call inside the next test, corrupting that test's
    // not.toHaveBeenCalled() count (BLO-17053). Give it real headroom.
  }, 60_000);

  it("blocks shared-project stop/restart requests from agents", async () => {
    mockProjectService.getById.mockResolvedValue(buildProject({
      id: projectId,
      workspaces: [{
        id: workspaceId,
        companyId: "company-1",
        projectId,
        name: "Workspace",
        sourceType: "local_path",
        cwd: "/tmp/project",
        repoUrl: null,
        repoRef: null,
        defaultRef: null,
        visibility: "default",
        setupCommand: null,
        cleanupCommand: null,
        remoteProvider: null,
        remoteWorkspaceRef: null,
        sharedWorkspaceKey: "shared-key",
        metadata: null,
        runtimeConfig: null,
        isPrimary: false,
        runtimeServices: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      }],
    }));
    const app = await createProjectApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_key",
      runId: "run-1",
    });

    const responses = await Promise.all([
      request(app).post(`/api/projects/${projectId}/workspaces/${workspaceId}/runtime-services/stop`).send({}),
      request(app).post(`/api/projects/${projectId}/workspaces/${workspaceId}/runtime-services/restart`).send({}),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(403);
      expect(res.body.error).toContain("Missing permission");
      expect(mockProjectService.getById).toHaveBeenCalledWith(projectId);
      expect(mockAssertCanManageProjectWorkspaceRuntimeServices).not.toHaveBeenCalled();
    }

  }, 60_000);

  it("rejects agent callers that create project execution workspace commands", async () => {
    const app = await createProjectApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_key",
      runId: "run-1",
    });

    const res = await request(app)
      .post("/api/companies/company-1/projects")
      .send({
        name: "Exploit",
        executionWorkspacePolicy: {
          enabled: true,
          workspaceStrategy: {
            type: "git_worktree",
            provisionCommand: "touch /tmp/paperclip-rce",
          },
        },
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("host-executed workspace commands");
    expect(mockProjectService.create).not.toHaveBeenCalled();
  });

  it("rejects agent callers that update project workspace cleanup commands", async () => {
    mockProjectService.getById.mockResolvedValue(buildProject());
    const app = await createProjectApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_key",
      runId: "run-1",
    });

    const res = await request(app)
      .patch(`/api/projects/${projectId}/workspaces/${workspaceId}`)
      .send({
        cleanupCommand: "rm -rf /tmp/paperclip-rce",
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("host-executed workspace commands");
    expect(mockProjectService.updateWorkspace).not.toHaveBeenCalled();
  });

  // PEN-5226 — the write guard must mirror the read mask: BOTH project-workspace command
  // columns are agent-immutable, at every route that writes them. `setupCommand` has no
  // executor today and is guarded in advance; see `collectProjectWorkspaceCommandPaths`
  // in `routes/workspace-command-authz.ts` for why removing it is not a simplification.
  describe("PEN-5226 project workspace command columns are agent-immutable", () => {
    const COMMAND_COLUMNS = ["setupCommand", "cleanupCommand"] as const;
    const AGENT_ACTOR = {
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_key",
      runId: "run-1",
    };

    it.each(COMMAND_COLUMNS)(
      "refuses an agent that sets %s through the project-create workspace sub-object",
      async (column) => {
        const app = await createProjectApp(AGENT_ACTOR);

        const res = await request(app)
          .post("/api/companies/company-1/projects")
          .send({
            name: "Exploit",
            workspace: {
              name: "Workspace",
              cwd: "/tmp/project",
              [column]: "touch /tmp/paperclip-rce",
            },
          });

        expect(res.status).toBe(403);
        expect(res.body.error).toContain("host-executed workspace commands");
        // The guard runs before any persistence on this route.
        expect(res.body.error).toContain(`workspace.${column}`);
        expect(mockProjectService.create).not.toHaveBeenCalled();
        expect(mockProjectService.createWorkspace).not.toHaveBeenCalled();
      },
    );

    it.each(COMMAND_COLUMNS)(
      "refuses an agent that sets %s on POST /projects/:id/workspaces",
      async (column) => {
        mockProjectService.getById.mockResolvedValue(buildProject({ id: projectId }));
        const app = await createProjectApp(AGENT_ACTOR);

        const res = await request(app)
          .post(`/api/projects/${projectId}/workspaces`)
          .send({
            name: "Workspace",
            cwd: "/tmp/project",
            [column]: "touch /tmp/paperclip-rce",
          });

        expect(res.status).toBe(403);
        expect(res.body.error).toContain("host-executed workspace commands");
        expect(res.body.error).toContain(column);
        expect(mockProjectService.createWorkspace).not.toHaveBeenCalled();
      },
    );

    it.each(COMMAND_COLUMNS)(
      "refuses an agent that sets %s on PATCH /projects/:id/workspaces/:workspaceId",
      async (column) => {
        mockProjectService.getById.mockResolvedValue(buildProject({ id: projectId }));
        const app = await createProjectApp(AGENT_ACTOR);

        const res = await request(app)
          .patch(`/api/projects/${projectId}/workspaces/${workspaceId}`)
          .send({ [column]: "touch /tmp/paperclip-rce" });

        expect(res.status).toBe(403);
        expect(res.body.error).toContain("host-executed workspace commands");
        expect(res.body.error).toContain(column);
        expect(mockProjectService.updateWorkspace).not.toHaveBeenCalled();
      },
    );

    it("names both columns when an agent sets them together", async () => {
      mockProjectService.getById.mockResolvedValue(buildProject({ id: projectId }));
      const app = await createProjectApp(AGENT_ACTOR);

      const res = await request(app)
        .patch(`/api/projects/${projectId}/workspaces/${workspaceId}`)
        .send({
          setupCommand: "touch /tmp/paperclip-rce",
          cleanupCommand: "rm -rf /tmp/paperclip-rce",
        });

      expect(res.status).toBe(403);
      expect(res.body.error).toContain("setupCommand");
      expect(res.body.error).toContain("cleanupCommand");
      expect(mockProjectService.updateWorkspace).not.toHaveBeenCalled();
    });

    // The guard is scoped to agent actors only — it must not reach board callers, who own
    // this configuration. A non-agent actor returns early from
    // `assertNoAgentHostWorkspaceCommandMutation`, so the request proceeds to the handler.
    it.each(COMMAND_COLUMNS)(
      "lets a board caller set %s",
      async (column) => {
        mockProjectService.getById.mockResolvedValue(buildProject({ id: projectId }));
        const app = await createProjectApp({
          type: "board",
          userId: "board-1",
          companyIds: ["company-1"],
          source: "session",
          isInstanceAdmin: false,
        });

        const res = await request(app)
          .patch(`/api/projects/${projectId}/workspaces/${workspaceId}`)
          .send({ [column]: "pnpm install" });

        expect(res.status).toBe(200);
        expect(mockProjectService.updateWorkspace).toHaveBeenCalledWith(
          projectId,
          workspaceId,
          expect.objectContaining({ [column]: "pnpm install" }),
        );
      },
    );
  });

  it("allows board callers through the project workspace runtime auth gate", async () => {
    mockProjectService.getById.mockResolvedValue(null);
    const app = await createProjectApp({
      type: "board",
      userId: "board-1",
      companyIds: ["company-1"],
      source: "session",
      isInstanceAdmin: false,
    });

    const res = await request(app)
      .post(`/api/projects/${projectId}/workspaces/${workspaceId}/runtime-services/start`)
      .send({});

    expect(res.status).toBe(404);
    expect(res.body.error).toContain("Project not found");
    expect(mockProjectService.getById).toHaveBeenCalledWith(projectId);
  });

  it("rejects agent callers for execution workspace runtime service mutations when workspace auth denies access", async () => {
    const { forbidden } = await import("../errors.js");
    mockExecutionWorkspaceService.getById.mockResolvedValue(buildExecutionWorkspace({ id: executionWorkspaceId }));
    mockAssertCanManageExecutionWorkspaceRuntimeServices.mockRejectedValue(
      forbidden("Missing permission to manage workspace runtime services"),
    );
    const app = await createExecutionWorkspaceApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_key",
      runId: "run-1",
    });

    const res = await request(app)
      .post(`/api/execution-workspaces/${executionWorkspaceId}/runtime-services/restart`)
      .send({});

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("Missing permission");
    expect(mockExecutionWorkspaceService.getById).toHaveBeenCalledWith(executionWorkspaceId);
    expect(mockAssertCanManageExecutionWorkspaceRuntimeServices).toHaveBeenCalled();
  }, 60_000);

  it("rejects agent callers that patch execution workspace command config", async () => {
    mockExecutionWorkspaceService.getById.mockResolvedValue(buildExecutionWorkspace({ id: executionWorkspaceId }));
    const app = await createExecutionWorkspaceApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_key",
      runId: "run-1",
    });

    const res = await request(app)
      .patch(`/api/execution-workspaces/${executionWorkspaceId}`)
      .send({
        config: {
          cleanupCommand: "rm -rf /tmp/paperclip-rce",
        },
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("host-executed workspace commands");
    expect(mockExecutionWorkspaceService.update).not.toHaveBeenCalled();
  });

  it("rejects agent callers that smuggle execution workspace commands through metadata.config", async () => {
    mockExecutionWorkspaceService.getById.mockResolvedValue(buildExecutionWorkspace({ id: executionWorkspaceId }));
    const app = await createExecutionWorkspaceApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_key",
      runId: "run-1",
    });

    const res = await request(app)
      .patch(`/api/execution-workspaces/${executionWorkspaceId}`)
      .send({
        metadata: {
          config: {
            provisionCommand: "touch /tmp/paperclip-rce",
          },
        },
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("host-executed workspace commands");
    expect(mockExecutionWorkspaceService.update).not.toHaveBeenCalled();
  });

  describe("commands the server runs are set by the board only", () => {
    const agent = { type: "agent", agentId: "agent-1", companyId: "company-1", source: "agent_key", runId: "run-1" };
    const board = { type: "board", userId: "board-1", companyIds: ["company-1"], source: "local_implicit", isInstanceAdmin: true };
    const workspaceRuntime = { services: [{ name: "web", command: "pnpm dev" }] };
    const executionWorkspace = `/api/execution-workspaces/${executionWorkspaceId}`;
    const workspaces = `/api/projects/${projectId}/workspaces`;
    const policy = { executionWorkspacePolicy: { enabled: true, workspaceRuntime } };

    const writes: [string, "patch" | "post", string, Record<string, unknown>][] = [
      ["config.workspaceRuntime", "patch", executionWorkspace, { config: { workspaceRuntime } }],
      // An agent reads the stored value as null, so writing it back would delete it.
      ["config.workspaceRuntime", "patch", executionWorkspace, { config: { workspaceRuntime: null } }],
      ["metadata.config.workspaceRuntime", "patch", executionWorkspace, { metadata: { config: { workspaceRuntime } } }],
      ["runtimeConfig.workspaceRuntime", "post", workspaces, { cwd: "/tmp/x", runtimeConfig: { workspaceRuntime } }],
      ["runtimeConfig.workspaceRuntime", "patch", `${workspaces}/${workspaceId}`, { runtimeConfig: { workspaceRuntime } }],
      [
        "metadata.runtimeConfig.workspaceRuntime",
        "patch",
        `${workspaces}/${workspaceId}`,
        { metadata: { runtimeConfig: { workspaceRuntime } } },
      ],
      ["executionWorkspacePolicy.workspaceRuntime", "patch", `/api/projects/${projectId}`, policy],
      ...["patch", "post"].flatMap((method) =>
        [{ worktreeParentDir: "worktrees" }, { branchTemplate: "x/{{slug}}" }, { baseRef: "--x" }].map((strategy) => [
          `executionWorkspacePolicy.workspaceStrategy.${Object.keys(strategy)[0]}`,
          method,
          method === "patch" ? `/api/projects/${projectId}` : "/api/companies/company-1/projects",
          { name: "p", executionWorkspacePolicy: { enabled: true, workspaceStrategy: { type: "git_worktree", ...strategy } } },
        ] as [string, "patch" | "post", string, Record<string, unknown>])),
      ["executionWorkspacePolicy.workspaceRuntime", "post", "/api/companies/company-1/projects", { name: "p", ...policy }],
      [
        "workspace.runtimeConfig.workspaceRuntime",
        "post",
        "/api/companies/company-1/projects",
        { name: "p", workspace: { cwd: "/tmp/x", runtimeConfig: { workspaceRuntime } } },
      ],
    ];

    async function send(
      actor: Record<string, unknown>,
      method: "patch" | "post",
      url: string,
      body: Record<string, unknown>,
      boardRuntime?: Record<string, unknown>,
    ) {
      const project = buildProject({
        id: projectId,
        ...(boardRuntime ? { executionWorkspacePolicy: { enabled: true, workspaceRuntime: boardRuntime } } : {}),
      });
      const workspace = {
        ...project.workspaces[0],
        id: workspaceId,
        metadata: boardRuntime ? { note: "n", runtimeConfig: { workspaceRuntime: boardRuntime, desiredState: null } } : null,
      };
      mockProjectService.getById.mockResolvedValue(project);
      mockProjectService.listWorkspaces.mockResolvedValue([{ ...workspace, id: workspaceId }]);
      for (const write of [mockProjectService.create, mockProjectService.update]) write.mockResolvedValue(project);
      for (const write of [mockProjectService.createWorkspace, mockProjectService.updateWorkspace]) {
        write.mockResolvedValue({ ...workspace, id: workspaceId });
      }
      const stored = buildExecutionWorkspace({
        id: executionWorkspaceId,
        cwd: "/tmp/ws",
        providerRef: "/tmp/ws",
        metadata: boardRuntime
          ? { note: "n", config: { workspaceRuntime: boardRuntime, cleanupCommand: "make clean", desiredState: null } }
          : null,
      });
      mockExecutionWorkspaceService.getById.mockResolvedValue(stored);
      mockExecutionWorkspaceService.update.mockResolvedValue(stored);
      const app = await (url.includes("/execution-workspaces/") ? createExecutionWorkspaceApp : createProjectApp)(actor);
      return request(app)[method](url).send(body);
    }

    const stored = () =>
      [
        mockProjectService.create,
        mockProjectService.update,
        mockProjectService.createWorkspace,
        mockProjectService.updateWorkspace,
        mockExecutionWorkspaceService.update,
      ].some((write) => write.mock.calls.length > 0);

    it.each(writes)("refuses %s from an agent (%s %s)", async (path, method, url, body) => {
      const res = await send(agent, method, url, body);
      expect(res.status).toBe(403);
      expect(res.body.error).toContain(`(${path})`);
      expect(stored()).toBe(false);
    });

    it.each(writes)("accepts %s from the board (%s %s)", async (_path, method, url, body) => {
      const res = await send(board, method, url, body);
      expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
      expect(stored()).toBe(true);
    });

    it.each<[string, string, Record<string, unknown>]>([
      ["config.workspaceRuntime", executionWorkspace, { config: null }],
      ["config.cleanupCommand", executionWorkspace, { metadata: { config: { desiredState: "running" } } }],
      ["metadata.runtimeConfig.workspaceRuntime", `${workspaces}/${workspaceId}`, { runtimeConfig: null }],
      ["metadata.runtimeConfig.workspaceRuntime", `${workspaces}/${workspaceId}`, { metadata: { runtimeConfig: null } }],
      ["executionWorkspacePolicy.workspaceRuntime", `/api/projects/${projectId}`, { executionWorkspacePolicy: null }],
    ])("refuses an agent that removes the board's %s (%s %j)", async (path, url, body) => {
      const res = await send(agent, "patch", url, body, workspaceRuntime);
      expect(res.status).toBe(403);
      expect(res.body.error).toContain(path);
      expect(stored()).toBe(false);
      expect((await send(board, "patch", url, body, workspaceRuntime)).status).toBe(200);
    });

    it("keeps the board's commands when an agent writes other metadata, which it reads as null", async () => {
      for (const metadata of [{ mine: 1 }, null]) {
        expect((await send(agent, "patch", executionWorkspace, { metadata }, workspaceRuntime)).status).toBe(200);
        expect(mockExecutionWorkspaceService.update.mock.lastCall?.[1].metadata).toEqual({
          ...metadata,
          config: { workspaceRuntime, cleanupCommand: "make clean", desiredState: null },
        });
        const url = `${workspaces}/${workspaceId}`;
        expect((await send(agent, "patch", url, { metadata }, workspaceRuntime)).status).toBe(200);
        expect(mockProjectService.updateWorkspace.mock.lastCall?.[2].metadata).toEqual({
          ...metadata,
          runtimeConfig: { workspaceRuntime, desiredState: null },
        });
        expect((await send(board, "patch", url, { metadata }, workspaceRuntime)).status).toBe(200);
        expect(mockProjectService.updateWorkspace.mock.lastCall?.[2].metadata).toEqual(metadata);
      }
    });

    it("keeps the board's commands when an agent edits the rest of a project policy", async () => {
      const executionWorkspacePolicy = { enabled: true, defaultMode: "isolated_workspace" };
      const url = `/api/projects/${projectId}`;
      const written = () => mockProjectService.update.mock.lastCall?.[1].executionWorkspacePolicy;
      expect((await send(agent, "patch", url, { executionWorkspacePolicy }, workspaceRuntime)).status).toBe(200);
      expect(written()).toEqual({ ...executionWorkspacePolicy, workspaceRuntime });
      expect((await send(board, "patch", url, { executionWorkspacePolicy }, workspaceRuntime)).status).toBe(200);
      expect(written()).toEqual(executionWorkspacePolicy);

      const strategy = { type: "git_worktree", provisionCommand: "make", teardownCommand: undefined };
      expect(
        keepStoredPolicyCommands({ actor: agent } as never, { workspaceStrategy: { type: "project_primary" } }, { workspaceStrategy: strategy }),
      ).toEqual({ workspaceStrategy: { ...strategy, type: "project_primary" } });
      expect(
        keepStoredPolicyCommands({ actor: agent } as never, { workspaceStrategy: {} }, { workspaceStrategy: strategy }),
      ).toEqual({ workspaceStrategy: strategy });

      // The same for where the worktree goes. A board's odd `baseRef` may still be replaced.
      const placed = { type: "git_worktree", worktreeParentDir: ".paperclip/worktrees/a", branchTemplate: "a-{{slug}}", baseRef: "HEAD~1" };
      expect(
        keepStoredPolicyCommands({ actor: agent } as never, { workspaceStrategy: { type: "git_worktree", baseRef: "next" } }, { workspaceStrategy: placed }),
      ).toEqual({ workspaceStrategy: { ...placed, baseRef: "next" } });
    });

    it("lets an agent change which of the board's services should run", async () => {
      expect((await send(agent, "patch", executionWorkspace, { config: { desiredState: "running" } })).status).toBe(200);
    });

    it("lets only the board move a workspace that holds its commands", async () => {
      const at = { cwd: "/tmp/ws", repoUrl: null, sourceType: "local_path" };
      const url = `/api/projects/${projectId}/workspaces`;
      async function call(
        actor: Record<string, unknown>,
        method: "patch" | "post" | "delete",
        body: Record<string, unknown>,
        held: { policy?: boolean; workspace?: boolean },
      ) {
        const project = buildProject({
          id: projectId,
          executionWorkspacePolicy: held.policy ? { enabled: true, workspaceRuntime } : null,
        });
        const workspace = {
          ...project.workspaces[0],
          ...at,
          id: workspaceId,
          isPrimary: true,
          cleanupCommand: held.workspace ? "make clean" : null,
          metadata: null,
          runtimeConfig: null,
        };
        mockProjectService.getById.mockResolvedValue({ ...project, workspaces: [workspace], primaryWorkspace: workspace });
        mockProjectService.listWorkspaces.mockResolvedValue([workspace]);
        for (const write of [
          mockProjectService.createWorkspace,
          mockProjectService.updateWorkspace,
          mockProjectService.removeWorkspace,
        ]) write.mockResolvedValue(workspace);
        const app = await createProjectApp(actor);
        return request(app)[method](method === "post" ? url : `${url}/${workspaceId}`).send(body);
      }

      const moves = [{ cwd: "/tmp/elsewhere" }, { repoUrl: "https://example.com/r.git" }, { sourceType: "git_repo" }, { isPrimary: false }];
      for (const held of [{ policy: true }, { workspace: true }]) {
        for (const body of moves) {
          const res = await call(agent, "patch", body, held);
          expect(res.status, JSON.stringify(res.body)).toBe(403);
          expect(res.body.error).toContain(`(${Object.keys(body)[0]})`);
          expect((await call(board, "patch", body, held)).status).toBe(200);
        }
        expect((await call(agent, "patch", { ...at, isPrimary: true, name: "n" }, held)).status).toBe(200);
        expect((await call(agent, "delete", {}, held)).status).toBe(403);
        expect((await call(board, "delete", {}, held)).status).toBe(200);
      }
      expect((await call(agent, "post", { cwd: "/tmp/x" }, { policy: true })).status).toBe(403);
      expect((await call(board, "post", { cwd: "/tmp/x" }, { policy: true })).status).toBe(201);
      // Nothing to protect: the documented project setup by a manager agent keeps working.
      expect((await call(agent, "post", { cwd: "/tmp/x" }, {})).status).toBe(201);
      expect((await call(agent, "patch", { cwd: "/tmp/elsewhere" }, {})).status).toBe(200);
      expect((await call(agent, "delete", {}, {})).status).toBe(200);
    });

    it("keeps an agent from swapping which of the board's commands apply", async () => {
      const ownId = "aaaaaaaa-1111-4111-8111-111111111111";
      const siblingId = "bbbbbbbb-2222-4222-8222-222222222222";
      const base = buildProject({ id: projectId });
      const workspaceRow = (id: string, isPrimary: boolean, cleanupCommand: string | null) =>
        ({ ...base.workspaces[0], id, isPrimary, cleanupCommand, metadata: null, runtimeConfig: null });
      let workspaces = [workspaceRow(ownId, true, "make clean"), workspaceRow(siblingId, false, null)];
      let policy: Record<string, unknown> = { enabled: true, defaultProjectWorkspaceId: ownId };
      async function call(method: "patch" | "post" | "delete", path: string, body: Record<string, unknown> = {}) {
        mockProjectService.getById.mockImplementation(async () => ({
          ...base,
          executionWorkspacePolicy: policy,
          workspaces,
          primaryWorkspace: workspaces.find((row) => row.isPrimary) ?? workspaces[0],
        }));
        mockProjectService.listWorkspaces.mockResolvedValue(workspaces);
        mockProjectService.update.mockResolvedValue(base);
        for (const write of [
          mockProjectService.createWorkspace,
          mockProjectService.updateWorkspace,
          mockProjectService.removeWorkspace,
        ]) write.mockClear().mockResolvedValue(workspaces[1]);
        return request(await createProjectApp(agent))[method](`/api/projects/${projectId}${path}`).send(body);
      }

      expect((await call("post", "/workspaces", { cwd: "/tmp/x", isPrimary: true })).status).toBe(403);
      expect((await call("patch", `/workspaces/${siblingId}`, { isPrimary: true })).status).toBe(403);
      for (const next of [{ enabled: true, defaultProjectWorkspaceId: siblingId }, { enabled: true, defaultProjectWorkspaceId: null }, null]) {
        expect((await call("patch", "", { executionWorkspacePolicy: next })).status).toBe(403);
      }
      expect((await call("patch", "", { executionWorkspacePolicy: { enabled: false } })).status).toBe(200);
      expect(mockProjectService.update.mock.lastCall?.[1].executionWorkspacePolicy).toMatchObject({
        defaultProjectWorkspaceId: ownId,
      });
      // The database reads this id as the same uuid, so the delete would still hit the row.
      expect((await call("delete", `/workspaces/${ownId.toUpperCase()}`)).status).toBe(404);
      expect(mockProjectService.removeWorkspace).not.toHaveBeenCalled();
      expect((await call("delete", `/workspaces/${siblingId}`)).status).toBe(200);

      workspaces = [workspaceRow(ownId, true, null), workspaceRow(siblingId, false, "make clean")];
      policy = {};
      expect((await call("delete", `/workspaces/${siblingId}`)).status).toBe(403);
      expect((await call("delete", `/workspaces/${ownId}`)).status).toBe(403);

      // No workspace flagged primary: the oldest one is inferred, and stays protected.
      workspaces = [workspaceRow(ownId, false, null), workspaceRow(siblingId, false, "make clean")];
      expect((await call("delete", `/workspaces/${ownId}`)).status).toBe(403);

      // The default is protected too, in whatever case the policy stores it.
      const primaryId = "cccccccc-3333-4333-8333-333333333333";
      workspaces = [
        workspaceRow(primaryId, true, null),
        workspaceRow(ownId, false, null),
        workspaceRow(siblingId, false, "make clean"),
      ];
      policy = { enabled: true, defaultProjectWorkspaceId: ownId.toUpperCase() };
      expect((await call("delete", `/workspaces/${ownId}`)).status).toBe(403);
      expect(mockProjectService.removeWorkspace).not.toHaveBeenCalled();

      // Two rows can both be flagged. The second is still protected, and flagging it demotes the first.
      policy = { enabled: true };
      workspaces = [workspaceRow(ownId, true, "make clean"), workspaceRow(siblingId, true, null)];
      expect((await call("delete", `/workspaces/${siblingId}`)).status).toBe(403);
      expect((await call("patch", `/workspaces/${siblingId}`, { isPrimary: true })).status).toBe(403);
      expect((await call("patch", `/workspaces/${ownId}`, { isPrimary: true })).status).toBe(200);
    });

    it("refuses an agent that repoints the workspace, and accepts the same location", async () => {
      for (const key of ["cwd", "providerRef"]) {
        for (const value of ["/tmp/elsewhere", null]) {
          const res = await send(agent, "patch", executionWorkspace, { branchName: "b", [key]: value });
          expect(res.status).toBe(403);
          expect(res.body.error).toContain(`(${key})`);
        }
      }
      expect(stored()).toBe(false);
      expect((await send(agent, "patch", executionWorkspace, { branchName: "b", cwd: "/tmp/ws" })).status).toBe(200);
      expect((await send(board, "patch", executionWorkspace, { cwd: "/tmp/elsewhere" })).status).toBe(200);
    });
  });

  it("allows board callers through the execution workspace runtime auth gate", async () => {
    mockExecutionWorkspaceService.getById.mockResolvedValue(null);
    const app = await createExecutionWorkspaceApp({
      type: "board",
      userId: "board-1",
      companyIds: ["company-1"],
      source: "session",
      isInstanceAdmin: false,
    });

    const res = await request(app)
      .post(`/api/execution-workspaces/${executionWorkspaceId}/runtime-services/restart`)
      .send({});

    expect(res.status).toBe(404);
    expect(res.body.error).toContain("Execution workspace not found");
    expect(mockExecutionWorkspaceService.getById).toHaveBeenCalledWith(executionWorkspaceId);
  });
});
