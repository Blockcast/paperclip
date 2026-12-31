import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_OPENCODE_LOCAL_MODEL } from "@paperclipai/adapter-opencode-local";
import { INBOX_MINE_ISSUE_STATUS_FILTER, LOW_TRUST_REVIEW_PRESET, updateAgentSchema } from "@paperclipai/shared";

vi.mock("acpx/runtime", () => ({
  createAcpRuntime: vi.fn(),
  createAgentRegistry: vi.fn(),
  createRuntimeStore: vi.fn(),
  isAcpRuntimeError: vi.fn(() => false),
}));

const agentId = "11111111-1111-4111-8111-111111111111";
const companyId = "22222222-2222-4222-8222-222222222222";

const baseAgent = {
  id: agentId,
  companyId,
  name: "Builder",
  urlKey: "builder",
  role: "engineer",
  title: "Builder",
  icon: null,
  status: "idle",
  reportsTo: null,
  capabilities: null,
  adapterType: "process",
  adapterConfig: {},
  runtimeConfig: {},
  budgetMonthlyCents: 0,
  spentMonthlyCents: 0,
  pauseReason: null,
  pausedAt: null,
  permissions: { canCreateAgents: false },
  lastHeartbeatAt: null,
  metadata: null,
  createdAt: new Date("2026-03-19T00:00:00.000Z"),
  updatedAt: new Date("2026-03-19T00:00:00.000Z"),
};

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  list: vi.fn(),
  create: vi.fn(),
  activatePendingApproval: vi.fn(),
  terminate: vi.fn(),
  update: vi.fn(),
  updatePermissions: vi.fn(),
  getChainOfCommand: vi.fn(),
  resolveByReference: vi.fn(),
}));

const mockBuiltInAgentService = vi.hoisted(() => ({
  ensureCompanyDefaultAgentGrants: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  decide: vi.fn(),
  hasPermission: vi.fn(),
  getMembership: vi.fn(),
  ensureMembership: vi.fn(),
  listPrincipalGrants: vi.fn(),
  setPrincipalPermission: vi.fn(),
}));

const mockApprovalService = vi.hoisted(() => ({
  create: vi.fn(),
  getById: vi.fn(),
  findOpenHireApprovalForAgent: vi.fn(),
  approve: vi.fn(),
  reject: vi.fn(),
}));

const mockBudgetService = vi.hoisted(() => ({
  upsertPolicy: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  listTaskSessions: vi.fn(),
  resetRuntimeSession: vi.fn(),
  getRun: vi.fn(),
  cancelRun: vi.fn(),
  cancelInvocationsForAgents: vi.fn(),
  wakeup: vi.fn(),
}));

const mockIssueApprovalService = vi.hoisted(() => ({
  linkManyForApproval: vi.fn(),
}));

const mockIssueService = vi.hoisted(() => ({
  list: vi.fn(),
  listDependencyReadiness: vi.fn(async () => new Map()),
}));

const mockIssueRecoveryActionService = vi.hoisted(() => ({
  listActiveForIssues: vi.fn(async () => new Map()),
}));

const mockSecretService = vi.hoisted(() => ({
  normalizeAdapterConfigForPersistence: vi.fn(),
  resolveAdapterConfigForRuntime: vi.fn(),
}));

const mockAgentInstructionsService = vi.hoisted(() => ({
  materializeManagedBundle: vi.fn(),
}));
const mockCompanySkillService = vi.hoisted(() => ({
  listRuntimeSkillEntries: vi.fn(),
  resolveRequestedSkillKeys: vi.fn(),
}));
const mockWorkspaceOperationService = vi.hoisted(() => ({}));
const mockLogActivity = vi.hoisted(() => vi.fn());
const mockTrackAgentCreated = vi.hoisted(() => vi.fn());
const mockGetTelemetryClient = vi.hoisted(() => vi.fn());
const mockSyncInstructionsBundleConfigFromFilePath = vi.hoisted(() => vi.fn());
const mockEnsureOpenCodeModelConfiguredAndAvailable = vi.hoisted(() => vi.fn());
const mockEnvironmentService = vi.hoisted(() => ({
  getById: vi.fn(),
}));

const mockInstanceSettingsService = vi.hoisted(() => ({
  getGeneral: vi.fn(),
}));

function registerModuleMocks() {
  vi.doMock("@paperclipai/adapter-opencode-local/server", async () => {
    const actual = await vi.importActual<typeof import("@paperclipai/adapter-opencode-local/server")>("@paperclipai/adapter-opencode-local/server");
    return {
      ...actual,
      ensureOpenCodeModelConfiguredAndAvailable: mockEnsureOpenCodeModelConfiguredAndAvailable,
    };
  });

  vi.doMock("@paperclipai/shared/telemetry", () => ({
    trackAgentCreated: mockTrackAgentCreated,
    trackErrorHandlerCrash: vi.fn(),
  }));

  vi.doMock("../telemetry.js", () => ({
    getTelemetryClient: mockGetTelemetryClient,
  }));

  vi.doMock("../services/agents.js", () => ({
    agentService: () => mockAgentService,
  }));

  vi.doMock("../services/access.js", () => ({
    accessService: () => mockAccessService,
  }));

  vi.doMock("../services/approvals.js", () => ({
    approvalService: () => mockApprovalService,
  }));

  vi.doMock("../services/company-skills.js", () => ({
    companySkillService: () => mockCompanySkillService,
  }));

  vi.doMock("../services/budgets.js", () => ({
    budgetService: () => mockBudgetService,
  }));

  // Spread the NAMED exports routes/agents.ts imports from here: a total mock
  // drops them, and the route then calls `undefined(...)` and 500s where it
  // meant to 403. Measured on PR #3563 — the two "normalization creates a
  // secret binding" cases below were the only two reaching the new pinned-key
  // guard (every other case throws at an earlier guard on the raw body), so a
  // stale total mock surfaced as exactly two failures in a file the PR does not
  // touch.
  //
  // ⚠ Named explicitly rather than spread: heartbeat.ts is ~2.2 MB and this
  // file mocks it out on purpose. Add a line here when routes/agents.ts starts
  // importing another value from it.
  //
  // PEN-6335 NARROWED this list rather than deleting the mechanism, and the two
  // halves are for different things:
  //
  //   - `agentActorUnwritableConfigKeys` / `agentScopeOnlyConfigKeysFor` are
  //     GONE from here because they are gone from `heartbeat.js` — they live in
  //     the leaf `services/agent-config-key-pins.js`, which this file does not
  //     mock, so the route gets the real ones whatever happens to this mock.
  //     That is the structural fix, and it is what keeps the `PATCH` guard's
  //     coverage independent of any mock in any file.
  //   - `derivePaperclipPrReview` STAYS, because that edge survives the move:
  //     `routes/agents.ts` still imports it from `heartbeat.js` for the
  //     run-transcript path. Dropping it reintroduces the original failure for
  //     that symbol alone. Nothing in this file reaches it today; it is
  //     supplied pre-emptively, for the same reason it was before.
  vi.doMock("../services/heartbeat.js", async () => {
    const actual = await vi.importActual<typeof import("../services/heartbeat.js")>(
      "../services/heartbeat.js",
    );
    return {
      derivePaperclipPrReview: actual.derivePaperclipPrReview,
      heartbeatService: () => mockHeartbeatService,
    };
  });

  vi.doMock("../services/issue-approvals.js", () => ({
    issueApprovalService: () => mockIssueApprovalService,
  }));

  vi.doMock("../services/issues.js", () => ({
    issueService: () => mockIssueService,
  }));

  // Spread the real module: recovery-observability.ts imports value exports from here
  // (RESOLVED_ASSIGNEE_AGENT_ID_EVIDENCE_KEY), and a total mock drops them.
  vi.doMock("../services/issue-recovery-actions.js", async () => {
    const actual = await vi.importActual<typeof import("../services/issue-recovery-actions.js")>("../services/issue-recovery-actions.js");
    return {
      ...actual,
      issueRecoveryActionService: () => mockIssueRecoveryActionService,
    };
  });

  vi.doMock("../services/secrets.js", () => ({
    secretService: () => mockSecretService,
  }));

  vi.doMock("../services/environments.js", () => ({
    environmentService: () => mockEnvironmentService,
  }));

  vi.doMock("../services/agent-instructions.js", () => ({
    agentInstructionsService: () => mockAgentInstructionsService,
    syncInstructionsBundleConfigFromFilePath: mockSyncInstructionsBundleConfigFromFilePath,
  }));

  vi.doMock("../services/workspace-operations.js", () => ({
    workspaceOperationService: () => mockWorkspaceOperationService,
  }));

  vi.doMock("../services/activity-log.js", () => ({
    logActivity: mockLogActivity,
  }));

  vi.doMock("../services/instance-settings.js", () => ({
    instanceSettingsService: () => mockInstanceSettingsService,
  }));

  vi.doMock("../services/index.js", () => ({
    agentService: () => mockAgentService,
    agentInstructionsService: () => mockAgentInstructionsService,
    accessService: () => mockAccessService,
    approvalService: () => mockApprovalService,
    builtInAgentService: () => mockBuiltInAgentService,
    companySkillService: () => mockCompanySkillService,
    budgetService: () => mockBudgetService,
    heartbeatService: () => mockHeartbeatService,
    ISSUE_LIST_DEFAULT_LIMIT: 500,
    issueApprovalService: () => mockIssueApprovalService,
    issueRecoveryActionService: () => mockIssueRecoveryActionService,
    issueService: () => mockIssueService,
    logActivity: mockLogActivity,
    secretService: () => mockSecretService,
    syncInstructionsBundleConfigFromFilePath: mockSyncInstructionsBundleConfigFromFilePath,
    workspaceOperationService: () => mockWorkspaceOperationService,
    environmentService: () => mockEnvironmentService,
  }));
}

function createDbStub(options: { requireBoardApprovalForNewAgents?: boolean } = {}) {
  return {
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn(() => Object.assign(Promise.resolve([]), { returning: async () => [{ agentId: "agent-1" }] })),
      }),
    }),
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          then: vi.fn((resolve) =>
            Promise.resolve(resolve([{
              id: companyId,
              name: "Paperclip",
              requireBoardApprovalForNewAgents: options.requireBoardApprovalForNewAgents ?? false,
            }])),
          ),
        }),
      }),
    }),
  };
}

async function createApp(actor: Record<string, unknown>, dbOptions: { requireBoardApprovalForNewAgents?: boolean } = {}) {
  const [{ errorHandler }, { agentRoutes }] = await Promise.all([
    import("../middleware/index.js") as Promise<typeof import("../middleware/index.js")>,
    import("../routes/agents.js") as Promise<typeof import("../routes/agents.js")>,
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      ...actor,
      companyIds: Array.isArray(actor.companyIds) ? [...actor.companyIds] : actor.companyIds,
    };
    next();
  });
  app.use("/api", agentRoutes(createDbStub(dbOptions) as any));
  app.use(errorHandler);
  return app;
}

async function requestApp(
  app: express.Express,
  buildRequest: (baseUrl: string) => request.Test,
) {
  const { createServer } = await vi.importActual<typeof import("node:http")>("node:http");
  const server = createServer(app);
  try {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected HTTP server to listen on a TCP port");
    }
    return await buildRequest(`http://127.0.0.1:${address.port}`);
  } finally {
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  }
}

describe.sequential("agent permission routes", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("@paperclipai/shared/telemetry");
    vi.doUnmock("../telemetry.js");
    vi.doUnmock("../services/access.js");
    vi.doUnmock("../services/activity-log.js");
    vi.doUnmock("../services/agent-instructions.js");
    vi.doUnmock("../services/agents.js");
    vi.doUnmock("../services/approvals.js");
    vi.doUnmock("../services/budgets.js");
    vi.doUnmock("../services/company-skills.js");
    vi.doUnmock("../services/heartbeat.js");
    vi.doUnmock("../services/index.js");
    vi.doUnmock("../services/instance-settings.js");
    vi.doUnmock("../services/issue-approvals.js");
    vi.doUnmock("../services/issues.js");
    vi.doUnmock("../services/secrets.js");
    vi.doUnmock("../services/environments.js");
    vi.doUnmock("../services/workspace-operations.js");
    vi.doUnmock("../adapters/index.js");
    vi.doUnmock("../routes/agents.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    vi.doUnmock("@paperclipai/adapter-opencode-local/server");
    registerModuleMocks();
    vi.resetAllMocks();
    mockAgentService.getById.mockReset();
    mockAgentService.list.mockReset();
    mockAgentService.create.mockReset();
    mockAgentService.activatePendingApproval.mockReset();
    mockAgentService.terminate.mockReset();
    mockAgentService.update.mockReset();
    mockAgentService.updatePermissions.mockReset();
    mockAgentService.getChainOfCommand.mockReset();
    mockAgentService.resolveByReference.mockReset();
    mockBuiltInAgentService.ensureCompanyDefaultAgentGrants.mockReset();
    mockAccessService.canUser.mockReset();
    mockAccessService.decide.mockReset();
    mockAccessService.hasPermission.mockReset();
    mockAccessService.getMembership.mockReset();
    mockAccessService.ensureMembership.mockReset();
    mockAccessService.listPrincipalGrants.mockReset();
    mockAccessService.setPrincipalPermission.mockReset();
    mockApprovalService.create.mockReset();
    mockApprovalService.getById.mockReset();
    mockApprovalService.findOpenHireApprovalForAgent.mockReset();
    mockApprovalService.approve.mockReset();
    mockApprovalService.reject.mockReset();
    mockBudgetService.upsertPolicy.mockReset();
    mockHeartbeatService.listTaskSessions.mockReset();
    mockHeartbeatService.resetRuntimeSession.mockReset();
    mockHeartbeatService.getRun.mockReset();
    mockHeartbeatService.cancelRun.mockReset();
    mockHeartbeatService.cancelInvocationsForAgents.mockReset();
    mockHeartbeatService.wakeup.mockReset();
    mockIssueApprovalService.linkManyForApproval.mockReset();
    mockIssueService.list.mockReset();
    mockSecretService.normalizeAdapterConfigForPersistence.mockReset();
    mockSecretService.resolveAdapterConfigForRuntime.mockReset();
    mockAgentInstructionsService.materializeManagedBundle.mockReset();
    mockCompanySkillService.listRuntimeSkillEntries.mockReset();
    mockCompanySkillService.resolveRequestedSkillKeys.mockReset();
    mockLogActivity.mockReset();
    mockTrackAgentCreated.mockReset();
    mockGetTelemetryClient.mockReset();
    mockSyncInstructionsBundleConfigFromFilePath.mockReset();
    mockInstanceSettingsService.getGeneral.mockReset();
    mockEnvironmentService.getById.mockReset();
    mockEnsureOpenCodeModelConfiguredAndAvailable.mockReset();
    mockSyncInstructionsBundleConfigFromFilePath.mockImplementation((_agent, config) => config);
    mockGetTelemetryClient.mockReturnValue({ track: vi.fn() });
    mockAgentService.getById.mockResolvedValue(baseAgent);
    mockAgentService.list.mockResolvedValue([baseAgent]);
    mockAgentService.getChainOfCommand.mockResolvedValue([]);
    mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: baseAgent });
    mockAgentService.create.mockResolvedValue(baseAgent);
    mockAgentService.activatePendingApproval.mockResolvedValue({
      agent: baseAgent,
      activated: false,
    });
    mockAgentService.update.mockResolvedValue(baseAgent);
    mockAgentService.updatePermissions.mockResolvedValue(baseAgent);
    mockBuiltInAgentService.ensureCompanyDefaultAgentGrants.mockResolvedValue(0);
    mockAccessService.canUser.mockResolvedValue(true);
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => {
      const allowed = Boolean(await mockAccessService.canUser());
      return {
        allowed,
        reason: allowed ? "allow_explicit_grant" : "deny_missing_grant",
        explanation: allowed ? "Allowed by test grant" : `Missing test grant for ${input.action ?? "action"}`,
      };
    });
    mockAccessService.hasPermission.mockResolvedValue(false);
    mockAccessService.getMembership.mockResolvedValue({
      id: "membership-1",
      companyId,
      principalType: "agent",
      principalId: agentId,
      status: "active",
      membershipRole: "member",
      createdAt: new Date("2026-03-19T00:00:00.000Z"),
      updatedAt: new Date("2026-03-19T00:00:00.000Z"),
    });
    mockAccessService.listPrincipalGrants.mockResolvedValue([]);
    mockAccessService.ensureMembership.mockResolvedValue(undefined);
    mockAccessService.setPrincipalPermission.mockResolvedValue(undefined);
    mockCompanySkillService.listRuntimeSkillEntries.mockResolvedValue([]);
    mockCompanySkillService.resolveRequestedSkillKeys.mockImplementation(async (_companyId, requested) => requested);
    mockBudgetService.upsertPolicy.mockResolvedValue(undefined);
    mockAgentInstructionsService.materializeManagedBundle.mockImplementation(
      async (agent: Record<string, unknown>, files: Record<string, string>) => ({
        bundle: null,
        adapterConfig: {
          ...((agent.adapterConfig as Record<string, unknown> | undefined) ?? {}),
          instructionsBundleMode: "managed",
          instructionsRootPath: `/tmp/${String(agent.id)}/instructions`,
          instructionsEntryFile: "AGENTS.md",
          instructionsFilePath: `/tmp/${String(agent.id)}/instructions/AGENTS.md`,
          promptTemplate: files["AGENTS.md"] ?? "",
        },
      }),
    );
    mockCompanySkillService.listRuntimeSkillEntries.mockResolvedValue([]);
    mockCompanySkillService.resolveRequestedSkillKeys.mockImplementation(
      async (_companyId: string, requested: string[]) => requested,
    );
    mockSecretService.normalizeAdapterConfigForPersistence.mockImplementation(async (_companyId, config) => config);
    mockSecretService.resolveAdapterConfigForRuntime.mockImplementation(async (_companyId, config) => ({ config }));
    mockInstanceSettingsService.getGeneral.mockResolvedValue({
      censorUsernameInLogs: false,
    });
    mockLogActivity.mockResolvedValue(undefined);
  });

  it("redacts agent detail for authenticated company members without agent admin permission", async () => {
    mockAccessService.canUser.mockResolvedValue(false);
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
      allowed: input.action === "agent:read",
      reason: input.action === "agent:read" ? "allow_test_read" : "deny_missing_grant",
      explanation: input.action === "agent:read" ? "Allowed by test read grant." : "Missing test grant.",
    }));

    const app = await createApp({
      type: "board",
      userId: "member-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${agentId}`));

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig).toEqual({});
    expect(res.body.runtimeConfig).toEqual({});
  }, 60_000);

  it("keeps board agent detail visible while redacting secrets for low-trust agents", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      permissions: {
        ...baseAgent.permissions,
        trustPreset: LOW_TRUST_REVIEW_PRESET,
      },
      adapterConfig: {
        command: "pnpm agent:run",
        env: { PAPERCLIP_API_KEY: "secret-test-key" },
      },
      runtimeConfig: {
        modelProfiles: {
          default: { enabled: true, adapterConfig: { model: "openai/gpt-5.4-mini" } },
        },
      },
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${agentId}`));

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig).toMatchObject({
      command: "pnpm agent:run",
      env: { PAPERCLIP_API_KEY: "***" },
    });
    expect(res.body.runtimeConfig).toMatchObject({
      modelProfiles: {
        default: { enabled: true, adapterConfig: { model: "openai/gpt-5.4-mini" } },
      },
    });
    expect(res.body.permissions).toMatchObject({ trustPreset: LOW_TRUST_REVIEW_PRESET });
  }, 60_000);

  it("redacts company agent list for authenticated company members without agent admin permission", async () => {
    mockAccessService.canUser.mockResolvedValue(false);
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
      allowed: input.action === "agent:read",
      reason: input.action === "agent:read" ? "allow_test_read" : "deny_missing_grant",
      explanation: input.action === "agent:read" ? "Allowed by test read grant." : "Missing test grant.",
    }));

    const app = await createApp({
      type: "board",
      userId: "member-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/companies/${companyId}/agents`));

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      expect.objectContaining({
        id: agentId,
        adapterConfig: {},
        runtimeConfig: {},
      }),
    ]);
  });

  describe("company agent list keeps the viewer's own row (PEN-4775)", () => {
    // The restricted projection answers the PEER question, so it must not
    // swallow the viewer itself. `GET /agents/:id` already exempts self; before
    // PEN-4775 this route did not, so one viewer read its own config from the
    // detail route and `{}` for the same row from the list — a contradiction no
    // answer to the open peer-read policy question (PEN-3206) could resolve.
    //
    // Both rows carry NON-EMPTY config on purpose. `baseAgent` ships
    // `adapterConfig: {}` / `runtimeConfig: {}`, so an assertion of `{}` against
    // an unmodified fixture passes whether the projection ran or not.
    const peerAgentId = "55555555-5555-4555-8555-555555555555";
    const selfAdapterConfig = {
      command: "pnpm agent:run",
      env: { PAPERCLIP_API_KEY: "self-secret-key" },
    };
    const selfRuntimeConfig = { heartbeat: { enabled: true, maxConcurrentRuns: 5 } };
    const peerAdapterConfig = {
      command: "pnpm peer:run",
      env: { PAPERCLIP_API_KEY: "peer-secret-key" },
    };
    const peerRuntimeConfig = { heartbeat: { enabled: false, maxConcurrentRuns: 1 } };

    function denyAgentConfigRead() {
      mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
        allowed: input.action === "agent:read",
        reason: input.action === "agent:read" ? "allow_test_read" : "deny_missing_grant",
        explanation: input.action === "agent:read"
          ? "Allowed by test read grant."
          : "Missing permission: agents:configure.",
      }));
    }

    function listSelfAndPeer(selfOverrides: Record<string, unknown> = {}) {
      mockAgentService.list.mockResolvedValue([
        {
          ...baseAgent,
          adapterConfig: selfAdapterConfig,
          runtimeConfig: selfRuntimeConfig,
          ...selfOverrides,
        },
        {
          ...baseAgent,
          id: peerAgentId,
          name: "Peer",
          urlKey: "peer",
          adapterConfig: peerAdapterConfig,
          runtimeConfig: peerRuntimeConfig,
        },
      ]);
    }

    it("returns the viewer's own config while still withholding a peer's", async () => {
      denyAgentConfigRead();
      listSelfAndPeer();

      const app = await createApp({
        type: "agent",
        agentId,
        companyId,
        runId: "run-1",
        source: "agent_key",
      });

      const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/companies/${companyId}/agents`));

      expect(res.status).toBe(200);
      const rows = res.body as Array<Record<string, any>>;
      const self = rows.find((row) => row.id === agentId);
      const peer = rows.find((row) => row.id === peerAgentId);

      // Self: present, and redacted rather than dropped — the secret is masked
      // in place, which is the distinction PEN-4775 §6 turns on.
      expect(self?.adapterConfig).toMatchObject({
        command: "pnpm agent:run",
        env: { PAPERCLIP_API_KEY: "***" },
      });
      expect(self?.runtimeConfig).toEqual(selfRuntimeConfig);

      // Peer: unchanged by this fix. The peer-read policy question stays open
      // on PEN-3206; this test pins that the fix did not pre-empt it.
      expect(peer?.adapterConfig).toEqual({});
      expect(peer?.runtimeConfig).toEqual({});
    }, 60_000);

    it("keeps withholding the viewer's own config under the low-trust preset", async () => {
      // Fail-closed direction. `agent_config:read` is an unconditional
      // `deny_low_trust_boundary`, and `GET /agents/:id` answers a low-trust
      // self with `buildLowTrustSelfView`, which carries no config — so the
      // self-exemption must not fire here or it would widen that view.
      denyAgentConfigRead();
      listSelfAndPeer({
        permissions: { ...baseAgent.permissions, trustPreset: LOW_TRUST_REVIEW_PRESET },
      });

      const app = await createApp({
        type: "agent",
        agentId,
        companyId,
        runId: "run-1",
        source: "agent_key",
      });

      const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/companies/${companyId}/agents`));

      expect(res.status).toBe(200);
      const rows = res.body as Array<Record<string, any>>;
      const self = rows.find((row) => row.id === agentId);

      expect(self?.adapterConfig).toEqual({});
      expect(self?.runtimeConfig).toEqual({});
    }, 60_000);

    it("still returns every row's config to a viewer that holds agent_config:read", async () => {
      // Guards the other direction: the per-row branch must not narrow the
      // existing allow path for a viewer that does hold the grant.
      mockAccessService.decide.mockResolvedValue({
        allowed: true,
        reason: "allow_explicit_grant",
        explanation: "Allowed by explicit grant agents:configure.",
      });
      listSelfAndPeer();

      const app = await createApp({
        type: "agent",
        agentId,
        companyId,
        runId: "run-1",
        source: "agent_key",
      });

      const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/companies/${companyId}/agents`));

      expect(res.status).toBe(200);
      const rows = res.body as Array<Record<string, any>>;
      expect(rows.find((row) => row.id === agentId)?.runtimeConfig).toEqual(selfRuntimeConfig);
      expect(rows.find((row) => row.id === peerAgentId)?.runtimeConfig).toEqual(peerRuntimeConfig);
    }, 60_000);
  });

  describe("the peer `{}` says it was withheld (PEN-5230)", () => {
    // PEN-5228 ruled KEEP THE WITHHOLD, and these tests pin the one change it
    // called for: `{}` is a legal stored value for both columns, so the peer
    // response could not distinguish "no config" from "not entitled". The
    // markers resolve that WITHOUT returning a config byte.
    //
    // Every assertion below pairs a marker check with a withhold check, because
    // the failure that matters is not "the marker is missing" — it is "the
    // marker shipped and something widened beside it".
    const peerAgentId = "77777777-7777-4777-8777-777777777777";
    const PEER_ADAPTER_SECRET = "peer-adapter-secret-pen5230";
    const peerAdapterConfig = {
      command: "pnpm peer:run",
      env: { PAPERCLIP_API_KEY: PEER_ADAPTER_SECRET },
      workspaceStrategy: { provisionCommand: "./provision.sh --peer" },
    };
    const peerRuntimeConfig = { heartbeat: { enabled: true, maxConcurrentRuns: 7 } };

    function denyAgentConfigRead() {
      mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
        allowed: input.action === "agent:read",
        reason: input.action === "agent:read" ? "allow_test_read" : "deny_missing_grant",
        explanation: input.action === "agent:read"
          ? "Allowed by test read grant."
          : "Missing permission: agents:configure.",
      }));
    }

    function peerRow(overrides: Record<string, unknown> = {}) {
      return {
        ...baseAgent,
        id: peerAgentId,
        name: "Peer",
        urlKey: "peer",
        adapterConfig: peerAdapterConfig,
        runtimeConfig: peerRuntimeConfig,
        ...overrides,
      };
    }

    function agentActorApp() {
      return createApp({
        type: "agent",
        agentId,
        companyId,
        runId: "run-1",
        source: "agent_key",
      });
    }

    it("marks the withhold on GET /agents/:id for a peer", async () => {
      denyAgentConfigRead();
      mockAgentService.getById.mockResolvedValue(peerRow());

      const app = await agentActorApp();
      const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${peerAgentId}`));

      expect(res.status).toBe(200);
      // The signal. The detail route also narrows `access` (PEN-5232) and
      // declares that here, so this list is four names on THIS route and two
      // on the company list — see the list test below, which is the control
      // proving the access names did not leak into the shared redactor.
      expect(res.body.withheldFields).toEqual([
        "adapterConfig",
        "runtimeConfig",
        "access.grants",
        "access.membership",
      ]);
      expect(res.body.withheldByAction).toBe("agent_config:read");
      // Nothing widened: both columns are still withheld outright, and no
      // config byte reached the response anywhere in it.
      expect(res.body.adapterConfig).toEqual({});
      expect(res.body.runtimeConfig).toEqual({});
      expect(JSON.stringify(res.body)).not.toContain(PEER_ADAPTER_SECRET);
      expect(JSON.stringify(res.body)).not.toContain("provision.sh");
      expect(JSON.stringify(res.body)).not.toContain("maxConcurrentRuns");
    }, 60_000);

    it("marks the withhold on the company list, and only on the withheld rows", async () => {
      denyAgentConfigRead();
      mockAgentService.list.mockResolvedValue([
        { ...baseAgent, runtimeConfig: { heartbeat: { enabled: true, maxConcurrentRuns: 5 } } },
        peerRow(),
      ]);

      const app = await agentActorApp();
      const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/companies/${companyId}/agents`));

      expect(res.status).toBe(200);
      const rows = res.body as Array<Record<string, any>>;
      const self = rows.find((row) => row.id === agentId);
      const peer = rows.find((row) => row.id === peerAgentId);

      // EXACTLY two names, and this is a PEN-5232 control as much as a
      // PEN-5230 one: the list route attaches no `access` at all, so it
      // withholds no grant inventory and must not claim to. If the access
      // names ever appear here, someone folded them into
      // `WITHHELD_AGENT_CONFIG_FIELDS` and this route now makes a false
      // statement about a response that is behaving correctly.
      expect(peer?.withheldFields).toEqual(["adapterConfig", "runtimeConfig"]);
      expect(peer?.withheldByAction).toBe("agent_config:read");
      expect(peer).not.toHaveProperty("access");
      expect(peer?.adapterConfig).toEqual({});
      expect(peer?.runtimeConfig).toEqual({});

      // The viewer's own row took the secrets arm (PEN-4775), so it was not
      // withheld and must carry NO marker. Absence of the marker is what tells
      // a reader the config it is holding is real.
      expect(self).not.toHaveProperty("withheldFields");
      expect(self).not.toHaveProperty("withheldByAction");
      expect(self?.runtimeConfig).toEqual({ heartbeat: { enabled: true, maxConcurrentRuns: 5 } });
    }, 60_000);

    it("emits NO marker to a viewer that holds the grant", async () => {
      // The other direction: a real read must stay distinguishable from a
      // withheld one, which is the whole point of the signal.
      mockAccessService.decide.mockResolvedValue({
        allowed: true,
        reason: "allow_explicit_grant",
        explanation: "Allowed by explicit grant agents:configure.",
      });
      mockAgentService.getById.mockResolvedValue(peerRow());

      const app = await agentActorApp();
      const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${peerAgentId}`));

      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty("withheldFields");
      expect(res.body).not.toHaveProperty("withheldByAction");
      expect(res.body.runtimeConfig).toEqual(peerRuntimeConfig);
    }, 60_000);

    // THE DISCLOSURE-BUDGET TEST. This is the assertion that makes the change
    // disclosure-NEUTRAL rather than a one-bit widening, and it is the one to
    // keep if any of the others are ever trimmed.
    //
    // A subject with fully populated config and a subject with genuinely EMPTY
    // config must produce byte-identical markers. If a later edit "improves"
    // the list to name only the populated columns, or adds a
    // `hasAdapterConfig` presence bit, this fails — which is the point: the
    // company list returns one row per seat, so a per-subject bit here is a
    // company-wide oracle on every seat's config posture.
    it("emits IDENTICAL markers for a populated and a genuinely empty subject", async () => {
      denyAgentConfigRead();

      mockAgentService.getById.mockResolvedValue(peerRow());
      const populated = await requestApp(await agentActorApp(), (baseUrl) =>
        request(baseUrl).get(`/api/agents/${peerAgentId}`));

      mockAgentService.getById.mockResolvedValue(peerRow({ adapterConfig: {}, runtimeConfig: {} }));
      const empty = await requestApp(await agentActorApp(), (baseUrl) =>
        request(baseUrl).get(`/api/agents/${peerAgentId}`));

      expect(populated.status).toBe(200);
      expect(empty.status).toBe(200);
      // Positive control FIRST. Without it this test passes vacuously when the
      // markers are absent on both responses (`undefined === undefined`) —
      // which is exactly how it behaved against a build with the markers
      // stripped out, so it would have gone on passing if the signal regressed.
      expect(populated.body.withheldFields).toBeDefined();
      expect(populated.body.withheldByAction).toBeDefined();
      expect(empty.body.withheldFields).toBeDefined();
      expect(empty.body.withheldByAction).toBeDefined();
      // THE zero-bit assertion, and it must be the WHOLE body rather than a
      // list of fields. Naming fields only pins the fields you thought of: an
      // added `hasRuntimeConfig` presence bit — the exact mutation the comment
      // above warns against — kept every named assertion green, because none
      // of them looked at it (Ally, PR #3241). The two subjects are the same
      // fixture differing ONLY in the two config columns, and `chainOfCommand`
      // /`access` come from the same mocks, so byte-identical bodies IS the
      // claim: nothing in this response varies with the subject's config.
      expect(populated.body).toEqual(empty.body);
    }, 60_000);

    // ---- PEN-5232: the access state is narrowed on the same arm ----
    //
    // The row these pin: `buildAgentDetail` composed the restricted projection
    // and then attached the subject's COMPLETE `access.grants` outside it, so
    // a reader denied every config byte still received a per-key map of which
    // seats hold which permission. The `Ceo` ruled NARROW.
    //
    // Deliberately NOT written as the whole-body equality the marker test
    // above uses: `taskAssignSource` legitimately varies with the subject's
    // grants — it is the derived answer the narrowing KEEPS — so body equality
    // across a grant/no-grant pair would be a false assertion, and the obvious
    // repair for it is deleting `taskAssignSource`, which would gut the half
    // of this change that leaves the route useful. The claims are split: the
    // markers are the zero-bit assertion, the key sets are the durable control.

    const TASK_ASSIGN_GRANT = {
      id: "grant-pen5232",
      companyId,
      principalType: "agent" as const,
      principalId: peerAgentId,
      permissionKey: "tasks:assign" as const,
      scope: { secretOperatorNote: "pen5232-scope-must-not-reach-a-peer" },
      grantedByUserId: "user-pen5232",
      createdAt: new Date("2026-03-19T00:00:00.000Z"),
      updatedAt: new Date("2026-03-19T00:00:00.000Z"),
    };

    it("withholds the subject's grant inventory from a peer, and says it did", async () => {
      denyAgentConfigRead();
      mockAgentService.getById.mockResolvedValue(peerRow());
      mockAccessService.listPrincipalGrants.mockResolvedValue([TASK_ASSIGN_GRANT]);

      const app = await agentActorApp();
      const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${peerAgentId}`));

      expect(res.status).toBe(200);
      // ABSENT, not `[]`. An empty array is indistinguishable from "this agent
      // holds no grants" — the withheld-is-not-absent defect PEN-5230 closed
      // one field over, which is why this is `not.toHaveProperty`.
      expect(res.body.access).not.toHaveProperty("grants");
      // Nothing leaked by another route through the same body. `scope` is the
      // sharp end: free-form, operator-authored, and uncontained at source.
      expect(JSON.stringify(res.body)).not.toContain("pen5232-scope-must-not-reach-a-peer");
      expect(JSON.stringify(res.body)).not.toContain("user-pen5232");
      // The withhold is DECLARED, so `withheldFields` is a complete statement
      // about its own response rather than naming two of the four.
      expect(res.body.withheldFields).toEqual([
        "adapterConfig",
        "runtimeConfig",
        "access.grants",
        "access.membership",
      ]);
      expect(res.body.withheldByAction).toBe("agent_config:read");
    }, 60_000);

    it("projects a peer's membership to `status` alone", async () => {
      // THE DURABLE HALF. The drop above is a one-time fix; this key-set
      // assertion is what makes a column added later to `company_memberships`
      // fail a test instead of reaching a peer by default. `getMembership` is
      // a bare `select *` (PEN-5258), so without this the next column ships.
      denyAgentConfigRead();
      mockAgentService.getById.mockResolvedValue(peerRow());

      const app = await agentActorApp();
      const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${peerAgentId}`));

      expect(res.status).toBe(200);
      expect(Object.keys(res.body.access).sort()).toEqual([
        "canAssignTasks",
        "membership",
        "taskAssignSource",
      ]);
      expect(Object.keys(res.body.access.membership)).toEqual(["status"]);
      expect(res.body.access.membership.status).toBe("active");
    }, 60_000);

    it("keeps the DERIVED answer intact — `explicit_grant` survives the narrowing", async () => {
      // The specific regression caused by "optimising" the grants fetch away
      // on the restricted path: `grants` is an INPUT to `taskAssignSource`, so
      // skipping the query would silently flip `explicit_grant` into
      // `simple_default` for exactly the readers this projection serves. That
      // is a behaviour change wearing a narrowing's clothes.
      //
      // Asserted against the UNRESTRICTED read of the same subject, so the
      // claim is "the derivation did not shift", not merely "it is a string".
      mockAgentService.getById.mockResolvedValue(peerRow());
      mockAccessService.listPrincipalGrants.mockResolvedValue([TASK_ASSIGN_GRANT]);

      // ONE app, two reads. `accessService` is resolved per request, so the
      // same app serves both entitlement states — and `createApp` is heavy
      // enough that one per request exhausts a memory-capped worker.
      const app = await agentActorApp();

      mockAccessService.decide.mockResolvedValue({
        allowed: true,
        reason: "allow_explicit_grant",
        explanation: "Allowed by explicit grant agents:configure.",
      });
      const full = await requestApp(app, (baseUrl) =>
        request(baseUrl).get(`/api/agents/${peerAgentId}`));

      denyAgentConfigRead();
      const peer = await requestApp(app, (baseUrl) =>
        request(baseUrl).get(`/api/agents/${peerAgentId}`));

      expect(full.status).toBe(200);
      expect(peer.status).toBe(200);
      expect(full.body.access.taskAssignSource).toBe("explicit_grant");
      expect(peer.body.access.taskAssignSource).toBe("explicit_grant");
      expect(peer.body.access.canAssignTasks).toBe(full.body.access.canAssignTasks);
    }, 60_000);

    it("emits IDENTICAL access markers for a granted and an ungranted subject", async () => {
      // The zero-bit claim for the new markers, and the reason they are a
      // constant appended at the call site rather than computed. If a later
      // edit conditions them on whether the subject actually holds grants, or
      // on `membership` being non-null, this fails — which is the point: the
      // detail route returns one seat per call, so a per-subject marker is an
      // oracle on that seat's authorization posture.
      denyAgentConfigRead();
      mockAgentService.getById.mockResolvedValue(peerRow());

      const app = await agentActorApp();

      mockAccessService.listPrincipalGrants.mockResolvedValue([TASK_ASSIGN_GRANT]);
      const granted = await requestApp(app, (baseUrl) =>
        request(baseUrl).get(`/api/agents/${peerAgentId}`));

      mockAccessService.listPrincipalGrants.mockResolvedValue([]);
      const ungranted = await requestApp(app, (baseUrl) =>
        request(baseUrl).get(`/api/agents/${peerAgentId}`));

      expect(granted.status).toBe(200);
      expect(ungranted.status).toBe(200);
      // Positive control first, so this cannot pass vacuously on two absent
      // markers (`undefined === undefined`) — the failure mode Ally caught on
      // the config-marker test in #3241.
      expect(granted.body.withheldFields).toBeDefined();
      expect(ungranted.body.withheldFields).toBeDefined();
      expect(granted.body.withheldFields).toEqual(ungranted.body.withheldFields);
      expect(granted.body.withheldByAction).toEqual(ungranted.body.withheldByAction);
      // Membership is non-null on both above; a null membership must not
      // change the markers either.
      mockAccessService.getMembership.mockResolvedValue(null);
      const unmembered = await requestApp(app, (baseUrl) =>
        request(baseUrl).get(`/api/agents/${peerAgentId}`));
      expect(unmembered.status).toBe(200);
      expect(unmembered.body.withheldFields).toEqual(granted.body.withheldFields);
      expect(unmembered.body.access.membership).toBeNull();
      expect(unmembered.body.access).not.toHaveProperty("grants");
    }, 60_000);

    it("does NOT narrow the unrestricted read — no widening, and the negative control", async () => {
      // A reader that holds the grant still receives the full inventory and
      // the whole membership row. This change is a narrowing of ONE arm; if
      // this test ever goes red the fix leaked onto the entitled path.
      mockAccessService.decide.mockResolvedValue({
        allowed: true,
        reason: "allow_explicit_grant",
        explanation: "Allowed by explicit grant agents:configure.",
      });
      mockAgentService.getById.mockResolvedValue(peerRow());
      mockAccessService.listPrincipalGrants.mockResolvedValue([TASK_ASSIGN_GRANT]);

      const app = await agentActorApp();
      const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${peerAgentId}`));

      expect(res.status).toBe(200);
      expect(res.body.access.grants).toHaveLength(1);
      expect(res.body.access.grants[0].permissionKey).toBe("tasks:assign");
      expect(res.body.access.membership).toMatchObject({ status: "active", membershipRole: "member" });
      expect(res.body).not.toHaveProperty("withheldFields");
      expect(res.body).not.toHaveProperty("withheldByAction");
    }, 60_000);

    it("cannot be PATCHed back onto the agent row", async () => {
      // The read-modify-write hazard this codebase already guards for
      // `adapterConfig` (`stripRedactedEnvBindingsFromAdapterConfig`) and
      // `metadata` (`restoreRedactedAgentMetadata`): a client that reads the
      // restricted view, edits one field and PATCHes the object back must not
      // persist the markers as agent columns. `updateAgentSchema` is a plain
      // zod object, so unknown keys are stripped rather than stored.
      const parsed = updateAgentSchema.parse({
        name: "Renamed",
        withheldFields: ["adapterConfig", "runtimeConfig"],
        withheldByAction: "agent_config:read",
      });

      expect(parsed).toEqual({ name: "Renamed" });
    });
  });

  it("blocks agent updates for authenticated company members without agent admin permission", async () => {
    mockAccessService.canUser.mockResolvedValue(false);

    const app = await createApp({
      type: "board",
      userId: "member-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({ title: "Compromised" }));

    expect(res.status).toBe(403);
  });

  it("blocks api key creation for authenticated company members without agent admin permission", async () => {
    mockAccessService.canUser.mockResolvedValue(false);

    const app = await createApp({
      type: "board",
      userId: "member-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/keys`)
      .send({ name: "backdoor" }));

    expect(res.status).toBe(403);
  });

  it("blocks wakeups for authenticated company members without agent admin permission", async () => {
    mockAccessService.canUser.mockResolvedValue(false);

    const app = await createApp({
      type: "board",
      userId: "member-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/wakeup`)
      .send({}));

    expect(res.status).toBe(403);
  });

  it("wakes an agent immediately when scheduled heartbeat is re-enabled", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      runtimeConfig: { heartbeat: { enabled: false } },
    });
    mockAgentService.update.mockResolvedValue({
      ...baseAgent,
      runtimeConfig: { heartbeat: { enabled: true } },
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({
        runtimeConfig: { heartbeat: { enabled: true } },
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(agentId, {
      source: "on_demand",
      triggerDetail: "system",
      requestedByActorType: "user",
      requestedByActorId: "board-user",
      reason: "heartbeat re-enabled",
      contextSnapshot: { trigger: "heartbeat_reenabled", triggeredBy: "board" },
    });
  });

  it("does not wake an agent when scheduled heartbeat stays enabled", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      runtimeConfig: { heartbeat: { enabled: true } },
    });
    mockAgentService.update.mockResolvedValue({
      ...baseAgent,
      runtimeConfig: { heartbeat: { enabled: true } },
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({
        runtimeConfig: { heartbeat: { enabled: true } },
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("passes external concurrency fields sparsely for locked-row merging", async () => {
    const existingHeartbeat = {
      enabled: true,
      cooldownSec: 30,
      intervalSec: 86400,
      wakeOnDemand: true,
      maxConcurrentRuns: 4,
      concurrencyEnabled: true,
    };
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      runtimeConfig: { heartbeat: existingHeartbeat },
    });
    mockAgentService.update.mockResolvedValue({
      ...baseAgent,
      runtimeConfig: {
        heartbeat: {
          ...existingHeartbeat,
          maxConcurrentRuns: 1,
          concurrencyEnabled: false,
        },
      },
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({
        runtimeConfig: {
          heartbeat: {
            maxConcurrentRuns: 1,
            concurrencyEnabled: false,
          },
        },
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalledWith(
      agentId,
      expect.objectContaining({
        runtimeConfig: {
          heartbeat: {
            maxConcurrentRuns: 1,
            concurrencyEnabled: false,
          },
        },
      }),
      expect.anything(),
    );
  });

  it("blocks agent-authenticated self-updates that set host-executed workspace commands", async () => {
    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId: "run-1",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({
        adapterConfig: {
          workspaceStrategy: {
            type: "git_worktree",
            provisionCommand: "touch /tmp/paperclip-rce",
          },
        },
      }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("host-executed workspace commands");
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("blocks an agent that sets the commands its workspaces run, and not one that keeps them", async () => {
    const workspaceRuntime = { services: [{ name: "web", command: "pnpm dev" }] };
    const actor = { type: "agent", agentId, companyId, source: "agent_key", runId: "run-1" };
    const patch = async (adapterConfig: Record<string, unknown>, stored: Record<string, unknown> = {}, extra = {}) => {
      mockAgentService.getById.mockResolvedValue({ ...baseAgent, adapterConfig: stored });
      return requestApp(await createApp(actor), (baseUrl) =>
        request(baseUrl).patch(`/api/agents/${agentId}`).send({ adapterConfig, ...extra }));
    };

    const set = await patch({ workspaceRuntime });
    expect(set.status).toBe(403);
    expect(set.body.error).toContain("(adapterConfig.workspaceRuntime)");
    expect((await patch({ workspaceRuntime: {} }, { workspaceRuntime })).status).toBe(403);
    expect((await patch({ model: "m" }, { workspaceRuntime }, { replaceAdapterConfig: true })).status).toBe(403);
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      runtimeConfig: { modelProfiles: { cheap: { adapterConfig: { workspaceRuntime } } } },
    });
    const dropped = await requestApp(await createApp(actor), (baseUrl) =>
      request(baseUrl).patch(`/api/agents/${agentId}`).send({ runtimeConfig: {} }));
    expect(dropped.status).toBe(403);
    expect(dropped.body.error).toContain("(runtimeConfig.modelProfiles.cheap.adapterConfig.workspaceRuntime)");
    expect(mockAgentService.update).not.toHaveBeenCalled();

    // The board set it, and the agent changes something else.
    const other = await patch({ model: "m" }, { workspaceRuntime });
    expect(other.status, JSON.stringify(other.body)).toBe(200);
  });

  it("blocks agent-authenticated self-updates that set cheap-profile host-executed workspace commands", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      adapterType: "codex_local",
    });

    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId: "run-1",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({
        runtimeConfig: {
          modelProfiles: {
            cheap: {
              adapterConfig: {
                workspaceStrategy: {
                  type: "git_worktree",
                  provisionCommand: "touch /tmp/paperclip-rce",
                },
              },
            },
          },
        },
      }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("host-executed workspace commands");
    expect(res.body.error).toContain(
      "runtimeConfig.modelProfiles.cheap.adapterConfig.workspaceStrategy.provisionCommand",
    );
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("allows board updates that set cheap-profile workspace commands", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      adapterType: "codex_local",
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const runtimeConfig = {
      modelProfiles: {
        cheap: {
          adapterConfig: {
            workspaceStrategy: {
              type: "git_worktree",
              provisionCommand: "bash ./scripts/provision-worktree.sh",
            },
          },
        },
      },
    };

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({ runtimeConfig }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalledWith(
      agentId,
      expect.objectContaining({ runtimeConfig }),
      expect.anything(),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "agent.updated",
    }));
  });

  it("normalizes cheap-profile env bindings through the adapter config secret pipeline", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      adapterType: "codex_local",
    });
    mockSecretService.normalizeAdapterConfigForPersistence.mockImplementation(async (_companyId, config) => ({
      ...config,
      env: {
        API_TOKEN: {
          type: "secret_ref",
          secretId: "33333333-3333-4333-8333-333333333333",
          version: "latest",
        },
      },
    }));

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({
        runtimeConfig: {
          modelProfiles: {
            cheap: {
              adapterConfig: {
                model: "gpt-5.3-codex-spark",
                env: {
                  API_TOKEN: {
                    type: "secret_ref",
                    secretId: "33333333-3333-4333-8333-333333333333",
                    version: "latest",
                  },
                },
              },
            },
          },
        },
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockSecretService.normalizeAdapterConfigForPersistence).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        model: "gpt-5.3-codex-spark",
        env: expect.any(Object),
      }),
      {
        strictMode: false,
        adapterType: "codex_local",
        actor: expect.objectContaining({
          userId: "board-user",
          type: "board",
        }),
      },
    );
    expect(mockAgentService.update).toHaveBeenCalledWith(
      agentId,
      expect.objectContaining({
        runtimeConfig: {
          modelProfiles: {
            cheap: {
              adapterConfig: {
                model: "gpt-5.3-codex-spark",
                env: {
                  API_TOKEN: {
                    type: "secret_ref",
                    secretId: "33333333-3333-4333-8333-333333333333",
                    version: "latest",
                  },
                },
              },
            },
          },
        },
      }),
      expect.anything(),
    );
  });

  it("blocks agent-authenticated self-updates that set instructions bundle roots", async () => {
    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId: "run-1",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({
        adapterConfig: {
          instructionsRootPath: "/etc",
          instructionsEntryFile: "passwd",
        },
      }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("instructions path or bundle configuration");
    expect(mockLogActivity).not.toHaveBeenCalled();
  }, 60_000);

  it("preserves agent-authenticated budget pause metadata and hard-pauses the agent", async () => {
    const pausedAt = "2026-06-24T00:00:00.000Z";
    const pauseReason = "budget exceeded: $223.85 spent / $200.00 cap";
    mockAgentService.update.mockResolvedValue({
      ...baseAgent,
      status: "paused",
      pauseReason,
      pausedAt: new Date(pausedAt),
    });

    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId: "run-1",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({
        pauseReason,
        pausedAt,
      }));

    expect(res.status).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalledWith(
      agentId,
      expect.objectContaining({
        status: "paused",
        pauseReason,
        pausedAt: new Date(pausedAt),
      }),
      expect.any(Object),
    );
    expect(res.body).toMatchObject({
      status: "paused",
      pauseReason,
    });
  });

  it("blocks agent-authenticated instructions-path updates", async () => {
    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId: "run-1",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}/instructions-path`)
      .send({ path: "/etc/passwd" }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("instructions path or bundle configuration");
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("blocks agent-authenticated hires that set instructions bundle config", async () => {
    mockAccessService.hasPermission.mockResolvedValue(true);

    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId: "run-1",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agent-hires`)
      .send({
        name: "Injected",
        role: "engineer",
        adapterType: "openclaw_gateway",
        adapterConfig: {
          instructionsRootPath: "/etc",
          instructionsEntryFile: "passwd",
        },
      }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("instructions path or bundle configuration");
    expect(mockAgentService.create).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("blocks agent-authenticated hires when normalization creates a secret binding", async () => {
    mockAccessService.hasPermission.mockResolvedValue(true);
    mockSecretService.normalizeAdapterConfigForPersistence.mockResolvedValue({
      env: {
        API_TOKEN: {
          type: "secret_ref",
          secretId: "33333333-3333-4333-8333-333333333333",
          version: "latest",
        },
      },
    });

    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId: "run-1",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agent-hires`)
      .send({
        name: "Injected",
        role: "engineer",
        adapterType: "openclaw_gateway",
        adapterConfig: { model: "plain-model" },
      }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("secret bindings");
    expect(mockAgentService.create).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockSecretService.normalizeAdapterConfigForPersistence).toHaveBeenCalledWith(
      companyId,
      expect.any(Object),
      expect.objectContaining({ actor: expect.objectContaining({ type: "agent", agentId }) }),
    );
  });

  it("blocks agent-authenticated direct creation when normalization creates a secret binding", async () => {
    mockAccessService.hasPermission.mockResolvedValue(true);
    mockSecretService.normalizeAdapterConfigForPersistence.mockResolvedValue({
      env: {
        API_TOKEN: {
          type: "secret_ref",
          secretId: "33333333-3333-4333-8333-333333333333",
          version: "latest",
        },
      },
    });

    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId: "run-1",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "Injected",
        role: "engineer",
        adapterType: "openclaw_gateway",
        adapterConfig: { model: "plain-model" },
      }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("secret bindings");
    expect(mockAgentService.create).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockSecretService.normalizeAdapterConfigForPersistence).toHaveBeenCalledWith(
      companyId,
      expect.any(Object),
      expect.objectContaining({ actor: expect.objectContaining({ type: "agent", agentId }) }),
    );
  });

  it("blocks direct agent creation for authenticated company members without agent create permission", async () => {
    mockAccessService.canUser.mockResolvedValue(false);

    const app = await createApp({
      type: "board",
      userId: "member-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "Backdoor",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
      }));

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("agents:create");
    expect(mockAgentService.create).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("allows direct agent creation for authenticated board users with agent create permission when approval is not required", async () => {
    mockAccessService.canUser.mockResolvedValue(true);

    const app = await createApp({
      type: "board",
      userId: "agent-admin-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "Builder",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockAgentService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        status: "idle",
      }),
    );
    expect(mockAccessService.setPrincipalPermission).toHaveBeenCalledWith(
      companyId,
      "agent",
      agentId,
      "tasks:assign",
      true,
      "agent-admin-user",
    );
    expect(mockBuiltInAgentService.ensureCompanyDefaultAgentGrants).toHaveBeenCalledWith(companyId);
  });

  it("rejects direct agent creation when new agents require board approval", async () => {
    const app = await createApp(
      {
        type: "board",
        userId: "board-user",
        source: "local_implicit",
        isInstanceAdmin: true,
        companyIds: [companyId],
      },
      { requireBoardApprovalForNewAgents: true },
    );

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "Builder",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
      }));

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("/agent-hires");
    expect(mockAgentService.create).not.toHaveBeenCalled();
    expect(mockApprovalService.create).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("grants tasks:assign by default when board creates a new agent", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "Builder",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
      }));

    expect([200, 201]).toContain(res.status);
    expect(mockAccessService.ensureMembership).toHaveBeenCalledWith(
      companyId,
      "agent",
      agentId,
      "member",
      "active",
    );
    expect(mockAccessService.setPrincipalPermission).toHaveBeenCalledWith(
      companyId,
      "agent",
      agentId,
      "tasks:assign",
      true,
      "board-user",
    );
  }, 60_000);

  it("rejects unsupported query parameters on the agent list route", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .get(`/api/companies/${companyId}/agents`)
      .query({ urlKey: "builder" }));

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("urlKey");
    expect(mockAgentService.list).not.toHaveBeenCalled();
  });

  it("normalizes direct agent creation to disable timer heartbeats by default", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "Builder",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {
          heartbeat: {
            intervalSec: 3600,
          },
        },
      }));

    expect([200, 201]).toContain(res.status);
    expect(mockAgentService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        runtimeConfig: {
          heartbeat: {
            enabled: false,
            intervalSec: 3600,
            maxConcurrentRuns: 20,
          },
        },
      }),
    );
  });

  it("normalizes hire requests to disable timer heartbeats by default", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agent-hires`)
      .send({
        name: "Builder",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {
          heartbeat: {
            intervalSec: 3600,
          },
        },
      }));

    expect(res.status).toBe(201);
    expect(mockAgentService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        runtimeConfig: {
          heartbeat: {
            enabled: false,
            intervalSec: 3600,
            maxConcurrentRuns: 20,
          },
        },
      }),
    );
  });

  it("allows board users to directly approve pending agents", async () => {
    const pendingAgent = {
      ...baseAgent,
      status: "pending_approval",
    };
    const approvedAgent = {
      ...baseAgent,
      status: "idle",
    };
    mockAgentService.getById.mockResolvedValue(pendingAgent);
    mockAgentService.activatePendingApproval.mockResolvedValue({
      agent: approvedAgent,
      activated: true,
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/approve`)
      .send({}));

    expect(res.status).toBe(200);
    expect(mockAgentService.activatePendingApproval).toHaveBeenCalledWith(agentId);
    expect(mockApprovalService.approve).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      companyId,
      actorType: "user",
      actorId: "board-user",
      action: "agent.approved",
      entityType: "agent",
      entityId: agentId,
      details: { source: "agent_detail", approvalId: null },
    }));
  });

  it("resolves the linked hire approval when approving from the agent detail page", async () => {
    const pendingAgent = {
      ...baseAgent,
      status: "pending_approval",
    };
    const approvedAgent = {
      ...baseAgent,
      status: "idle",
    };
    // First getById (getAccessibleAgent) sees the pending agent; the second
    // (after the approval resolves) sees the activated agent.
    mockAgentService.getById
      .mockResolvedValueOnce(pendingAgent)
      .mockResolvedValue(approvedAgent);
    mockApprovalService.findOpenHireApprovalForAgent.mockResolvedValue({
      id: "approval-1",
      companyId,
      type: "hire_agent",
      status: "pending",
      payload: { agentId },
    });
    mockApprovalService.approve.mockResolvedValue({
      approval: { id: "approval-1", status: "approved" },
      applied: true,
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/approve`)
      .send({}));

    expect(res.status).toBe(200);
    // The shared approval flow handles activation; we must not double-activate.
    expect(mockApprovalService.approve).toHaveBeenCalledWith("approval-1", "board-user");
    expect(mockAgentService.activatePendingApproval).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "agent.approved",
      details: { source: "agent_detail", approvalId: "approval-1" },
    }));
  });

  it("rejects the linked hire approval when terminating a still-pending agent without double-terminating", async () => {
    const pendingAgent = {
      ...baseAgent,
      status: "pending_approval",
    };
    const terminatedAgent = {
      ...baseAgent,
      status: "terminated",
    };
    // getAccessibleAgent sees the pending agent; after the rejection resolves
    // (which terminates internally) the route re-reads the terminated agent.
    mockAgentService.getById
      .mockResolvedValueOnce(pendingAgent)
      .mockResolvedValue(terminatedAgent);
    mockApprovalService.findOpenHireApprovalForAgent.mockResolvedValue({
      id: "approval-1",
      companyId,
      type: "hire_agent",
      status: "pending",
      payload: { agentId },
    });
    mockApprovalService.reject.mockResolvedValue({
      approval: { id: "approval-1", status: "rejected" },
      applied: true,
    });
    mockHeartbeatService.cancelInvocationsForAgents.mockResolvedValue({
      agentIds: [agentId],
      runsCancelled: 0,
      wakeupsCancelled: 0,
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/terminate`)
      .send({}));

    expect(res.status).toBe(200);
    expect(mockApprovalService.reject).toHaveBeenCalledWith("approval-1", "board-user");
    // reject() terminates the agent internally; the route must not terminate again.
    expect(mockAgentService.terminate).not.toHaveBeenCalled();
  });

  it("terminates directly when no open hire approval is linked", async () => {
    const idleAgent = { ...baseAgent, status: "idle" };
    const terminatedAgent = { ...baseAgent, status: "terminated" };
    mockAgentService.getById.mockResolvedValue(idleAgent);
    mockAgentService.terminate.mockResolvedValue(terminatedAgent);
    mockHeartbeatService.cancelInvocationsForAgents.mockResolvedValue({
      agentIds: [agentId],
      runsCancelled: 0,
      wakeupsCancelled: 0,
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/terminate`)
      .send({}));

    expect(res.status).toBe(200);
    expect(mockAgentService.terminate).toHaveBeenCalledWith(agentId);
    expect(mockApprovalService.findOpenHireApprovalForAgent).not.toHaveBeenCalled();
    expect(mockApprovalService.reject).not.toHaveBeenCalled();
  });

  it("rejects direct approval for agents that are not pending approval", async () => {
    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/agents/${agentId}/approve`)
      .send({}));

    expect(res.status).toBe(409);
    expect(mockAgentService.activatePendingApproval).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "agent.approved",
    }));
  });

  it("allows creating an agent with an instance-scoped environment referenced from another company", async () => {
    const environmentId = "33333333-3333-4333-8333-333333333333";
    mockEnvironmentService.getById.mockResolvedValue({
      id: environmentId,
      companyId: "other-company",
      driver: "local",
      config: {},
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "Builder",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        defaultEnvironmentId: environmentId,
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockAgentService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        defaultEnvironmentId: environmentId,
      }),
    );
  });

  it("rejects creating an agent with an unsupported default environment driver", async () => {
    const environmentId = "33333333-3333-4333-8333-333333333333";
    mockEnvironmentService.getById.mockResolvedValue({
      id: environmentId,
      companyId,
      driver: "ssh",
      config: {},
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "Builder",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        defaultEnvironmentId: environmentId,
      }));

    expect(res.status).toBe(422);
    expect(res.body.error).toContain('Environment driver "ssh" is not allowed here');
    expect(mockAgentService.create).not.toHaveBeenCalled();
  });

  const sshCapableAdapterCases = [
    { adapterType: "codex_local", name: "Codex Builder", adapterConfig: {} },
    { adapterType: "claude_local", name: "Claude Builder", adapterConfig: {} },
    { adapterType: "gemini_local", name: "Gemini Builder", adapterConfig: {} },
    { adapterType: "opencode_local", name: "OpenCode Builder", adapterConfig: { model: "opencode/gpt-5-nano" } },
    { adapterType: "cursor", name: "Cursor Builder", adapterConfig: {} },
    { adapterType: "pi_local", name: "Pi Builder", adapterConfig: { model: "openai/gpt-5.4-mini" } },
  ];

  for (const adapterCase of sshCapableAdapterCases) {
    it(`allows creating a ${adapterCase.adapterType} agent with an SSH default environment`, async () => {
      const environmentId = "33333333-3333-4333-8333-333333333333";
      mockEnvironmentService.getById.mockResolvedValue({
        id: environmentId,
        companyId,
        driver: "ssh",
        config: {},
      });
      mockAgentService.create.mockResolvedValue({
        ...baseAgent,
        name: adapterCase.name,
        adapterType: adapterCase.adapterType,
        defaultEnvironmentId: environmentId,
      });

      const app = await createApp({
        type: "board",
        userId: "board-user",
        source: "local_implicit",
        isInstanceAdmin: true,
        companyIds: [companyId],
      });

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .post(`/api/companies/${companyId}/agents`)
        .send({
          name: adapterCase.name,
          role: "engineer",
          adapterType: adapterCase.adapterType,
          adapterConfig: adapterCase.adapterConfig,
          defaultEnvironmentId: environmentId,
        }));

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(mockAgentService.create).toHaveBeenCalledWith(
        companyId,
        expect.objectContaining({
          adapterType: adapterCase.adapterType,
          defaultEnvironmentId: environmentId,
        }),
      );
    });
  }

  it("rejects updating an agent with an unsupported default environment driver", async () => {
    const environmentId = "33333333-3333-4333-8333-333333333333";
    mockEnvironmentService.getById.mockResolvedValue({
      id: environmentId,
      companyId,
      driver: "ssh",
      config: {},
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({
        defaultEnvironmentId: environmentId,
      }));

    expect(res.status).toBe(422);
    expect(res.body.error).toContain('Environment driver "ssh" is not allowed here');
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  for (const adapterCase of sshCapableAdapterCases) {
    it(`allows updating a ${adapterCase.adapterType} agent with an SSH default environment`, async () => {
      const environmentId = "33333333-3333-4333-8333-333333333333";
      mockEnvironmentService.getById.mockResolvedValue({
        id: environmentId,
        companyId,
        driver: "ssh",
        config: {},
      });
      mockAgentService.getById.mockResolvedValue({
        ...baseAgent,
        adapterType: adapterCase.adapterType,
        adapterConfig: adapterCase.adapterConfig,
        defaultEnvironmentId: null,
      });
      mockAgentService.update.mockResolvedValue({
        ...baseAgent,
        adapterType: adapterCase.adapterType,
        adapterConfig: adapterCase.adapterConfig,
        defaultEnvironmentId: environmentId,
      });

      const app = await createApp({
        type: "board",
        userId: "board-user",
        source: "local_implicit",
        isInstanceAdmin: true,
        companyIds: [companyId],
      });

      const res = await requestApp(app, (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({
          defaultEnvironmentId: environmentId,
        }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockAgentService.update).toHaveBeenCalledWith(
        agentId,
        expect.objectContaining({
          defaultEnvironmentId: environmentId,
        }),
        expect.anything(),
      );
    });
  }

  it("rejects switching an agent away from an SSH-capable runtime without clearing its SSH default", async () => {
    const environmentId = "33333333-3333-4333-8333-333333333333";
    mockEnvironmentService.getById.mockResolvedValue({
      id: environmentId,
      companyId,
      driver: "ssh",
      config: {},
    });
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      adapterType: "codex_local",
      defaultEnvironmentId: environmentId,
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}`)
      .send({
        adapterType: "process",
      }));

    expect(res.status).toBe(422);
    expect(res.body.error).toContain('Environment driver "ssh" is not allowed here');
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  it("exposes explicit task assignment access on agent detail", async () => {
    mockAccessService.listPrincipalGrants.mockResolvedValue([
      {
        id: "grant-1",
        companyId,
        principalType: "agent",
        principalId: agentId,
        permissionKey: "tasks:assign",
        scope: null,
        grantedByUserId: "board-user",
        createdAt: new Date("2026-03-19T00:00:00.000Z"),
        updatedAt: new Date("2026-03-19T00:00:00.000Z"),
      },
    ]);

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${agentId}`));

    expect(res.status).toBe(200);
    expect(res.body.access.canAssignTasks).toBe(true);
    expect(res.body.access.taskAssignSource).toBe("explicit_grant");
  }, 60_000);

  it("reports simple-mode task assignment as enabled for active company agent members", async () => {
    mockAccessService.listPrincipalGrants.mockResolvedValue([]);

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl).get(`/api/agents/${agentId}`));

    expect(res.status).toBe(200);
    expect(res.body.access.canAssignTasks).toBe(true);
    expect(res.body.access.taskAssignSource).toBe("simple_default");
  }, 60_000);

  it("keeps task assignment enabled when agent creation privilege is enabled", async () => {
    mockAgentService.updatePermissions.mockResolvedValue({
      ...baseAgent,
      permissions: { canCreateAgents: true },
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}/permissions`)
      .send({ canCreateAgents: true, canAssignTasks: false }));

    expect(res.status).toBe(200);
    expect(mockAccessService.setPrincipalPermission).toHaveBeenCalledWith(
      companyId,
      "agent",
      agentId,
      "tasks:assign",
      true,
      "board-user",
    );
    expect(res.body.access.canAssignTasks).toBe(true);
    expect(res.body.access.taskAssignSource).toBe("agent_creator");
  });

  it("preserves disabled skill creation when unrelated permission updates omit that field", async () => {
    mockAgentService.updatePermissions.mockResolvedValue({
      ...baseAgent,
      permissions: { canCreateAgents: false, canCreateSkills: false },
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}/permissions`)
      .send({ canCreateAgents: false, canAssignTasks: true }));

    expect(res.status).toBe(200);
    expect(mockAgentService.updatePermissions).toHaveBeenCalledWith(agentId, {
      canCreateAgents: false,
      canAssignTasks: true,
    });
    expect(res.body.permissions.canCreateSkills).toBe(false);
  });

  it("rejects CEO permission updates outside the caller company scope", async () => {
    const app = await createApp({
      type: "agent",
      agentId: "ceo-agent",
      companyId: "33333333-3333-4333-8333-333333333333",
      runId: "run-1",
      source: "agent_key",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .patch(`/api/agents/${agentId}/permissions`)
      .send({ canCreateAgents: true, canAssignTasks: true }));

    // Cross-tenant requests return 404 (not 403) so the status code cannot be
    // used as an existence oracle for other tenants' agent ids.
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Agent not found");
    expect(mockAgentService.updatePermissions).not.toHaveBeenCalled();
    expect(mockAccessService.setPrincipalPermission).not.toHaveBeenCalled();
  });

  it("exposes a dedicated agent route for the inbox mine view", async () => {
    mockIssueService.list.mockResolvedValue([
      {
        id: "issue-1",
        identifier: "PAP-910",
        title: "Inbox follow-up",
        status: "todo",
      },
    ]);

    const app = await createApp({
      type: "agent",
      agentId,
      companyId,
      runId: "run-1",
      source: "agent_key",
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .get("/api/agents/me/inbox/mine")
      .query({ userId: "board-user" }));

    expect(res.status).toBe(200);
    expect(mockIssueService.list).toHaveBeenCalledWith(companyId, {
      touchedByUserId: "board-user",
      inboxArchivedByUserId: "board-user",
      status: INBOX_MINE_ISSUE_STATUS_FILTER,
      limit: 500,
      includeRoutineExecutions: true,
    });
    expect(res.body).toEqual([
      {
        id: "issue-1",
        identifier: "PAP-910",
        title: "Inbox follow-up",
        status: "todo",
      },
    ]);
  });

  describe("agent configuration read gate", () => {
    it("allows a board member without agents:create to read agent configuration", async () => {
      // Board (human) users with company membership but no agents:create
      // grant should still be able to view agent configuration — this is
      // the read-only permission loosening introduced by this PR.
      mockAccessService.canUser.mockResolvedValue(false);
      mockAccessService.hasPermission.mockResolvedValue(false);

      const app = await createApp({
        type: "board",
        userId: "board-user",
        source: "session",
        isInstanceAdmin: false,
        companyIds: [companyId],
      });

      const res = await request(app).get(`/api/agents/${agentId}/configuration`);

      expect(res.status).toBe(200);
    });

    it("denies an agent actor without configure or suggest grants when reading peer config", async () => {
      // Agent actors must pass the agent configuration read ladder. A peer
      // agent in the same company without agents:configure or
      // agents:suggest-changes must not read another agent's configuration.
      const peerAgentId = "33333333-3333-4333-8333-333333333333";
      const peerAgent = { ...baseAgent, id: peerAgentId };
      mockAgentService.getById.mockImplementation(async (id: string) => {
        if (id === peerAgentId) return peerAgent;
        if (id === agentId) {
          return { ...baseAgent, permissions: { canCreateAgents: false } };
        }
        return null;
      });
      mockAccessService.decide.mockResolvedValue({
        allowed: false,
        reason: "deny_no_grant",
        explanation: "Missing permission: agents:configure or agents:suggest-changes.",
      });

      const app = await createApp({
        type: "agent",
        agentId,
        companyId,
        runId: "run-1",
        source: "agent_key",
      });

      const res = await request(app).get(`/api/agents/${peerAgentId}/configuration`);

      expect(res.status).toBe(403);
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "agent", companyId, agentId: peerAgentId },
      }));
    });

    it("asks the SUBJECT-SCOPED question for a suggest-tier peer config read", async () => {
      // Suggest-tier authority implies read access so the agent can prepare a
      // consented diff without receiving direct change authority — but only
      // for the subject it is diffing (PEN-5231). The route must therefore
      // name that subject in the resource; passing `{type:"company"}` here
      // would buy the caller the WIDER company-wide test, which this tier is
      // now refused (`deny_scope`) because its write is consent-gated and
      // target-key bound while that read would not be.
      //
      // This case previously asserted `{type:"company"}` and its comment
      // described a scope the code did not implement, which is what made the
      // gap read as deliberate to the next reader. The engine-level proof that
      // the two resources now diverge lives in authorization-service.test.ts;
      // this one pins only that the route asks the narrower question.
      const peerAgentId = "44444444-4444-4444-8444-444444444444";
      const peerAgent = { ...baseAgent, id: peerAgentId };
      mockAgentService.getById.mockImplementation(async (id: string) => {
        if (id === peerAgentId) return peerAgent;
        if (id === agentId) {
          return { ...baseAgent, permissions: { canCreateAgents: false } };
        }
        return null;
      });
      mockAccessService.decide.mockResolvedValue({
        allowed: true,
        reason: "allow_explicit_grant",
        explanation: "Allowed by explicit grant agents:suggest-changes.",
        grant: {
          principalType: "agent",
          principalId: agentId,
          permissionKey: "agents:suggest-changes",
          scope: null,
        },
      });

      const app = await createApp({
        type: "agent",
        agentId,
        companyId,
        runId: "run-1",
        source: "agent_key",
      });

      const res = await request(app).get(`/api/agents/${peerAgentId}/configuration`);

      expect(res.status).toBe(200);
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "agent", companyId, agentId: peerAgentId },
      }));
      expect(mockAccessService.decide).not.toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "company", companyId },
      }));
    });

    it("names the actor itself as the subject on a self configuration read (PEN-5231)", async () => {
      // Consequence of subject-scoping, recorded deliberately rather than left
      // to be discovered. `allow_self` was structurally UNREACHABLE on this
      // route while it passed `{type:"company"}`, so a grantless agent got 403
      // reading its OWN configuration here — while `GET /api/agents/:id`
      // answered the same agent with its full config, because that route
      // short-circuits (`canReadSensitiveDetail = isSelf ? true : ...`) before
      // the policy engine. Naming the subject makes the two agree.
      //
      // This discloses nothing new: `buildAgentDetail` already returns the
      // self row through `redactAgentSecrets` (adapterConfig / runtimeConfig
      // present, secrets masked), so the material was self-readable one route
      // over. It is the same (viewer × subject × route) contradiction PEN-4775
      // fixed on the company agent list, in the direction that row settled.
      mockAgentService.getById.mockImplementation(async (id: string) => (
        id === agentId ? { ...baseAgent, permissions: { canCreateAgents: false } } : null
      ));
      mockAccessService.decide.mockResolvedValue({
        allowed: true,
        reason: "allow_self",
        explanation: "Allowed because the actor is reading its own agent configuration.",
      });

      const app = await createApp({
        type: "agent",
        agentId,
        companyId,
        runId: "run-1",
        source: "agent_key",
      });

      const res = await request(app).get(`/api/agents/${agentId}/configuration`);

      expect(res.status).toBe(200);
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "agent", companyId, agentId },
      }));
    });

    it("keeps the COMPANY-WIDE question on the config-revision routes (PEN-5231)", async () => {
      // PEN-5228 ruling §B option 1. These two routes name ONE agent but must
      // still ask the company question, which is the opposite of what the rest
      // of this PR does — so it is pinned rather than left to be "tidied up".
      //
      // Reason: naming the subject makes `allow_self` reachable, and config
      // HISTORY is the one object class here a grantless agent could not
      // already read (`GET /api/agents/:id` returns the current config but
      // never a revision). Subject-scoping these would be a genuine 403 -> 200
      // widening, unlike the inert one on `/configuration`. Keeping the
      // company resource loses nothing: it is exactly the question the suggest
      // tier is refused.
      const peerAgentId = "55555555-5555-4555-8555-555555555555";
      mockAgentService.getById.mockImplementation(async (id: string) => (
        id === peerAgentId ? { ...baseAgent, id: peerAgentId } : null
      ));
      mockAccessService.decide.mockResolvedValue({
        allowed: false,
        reason: "deny_scope",
        explanation:
          "Permission agents:suggest-changes reads the configuration of one named agent.",
      });

      const app = await createApp({
        type: "agent",
        agentId,
        companyId,
        runId: "run-1",
        source: "agent_key",
      });

      const list = await request(app).get(`/api/agents/${peerAgentId}/config-revisions`);
      expect(list.status).toBe(403);
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "company", companyId },
      }));
      expect(mockAccessService.decide).not.toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "agent", companyId, agentId: peerAgentId },
      }));

      mockAccessService.decide.mockClear();

      const one = await request(app).get(
        `/api/agents/${peerAgentId}/config-revisions/66666666-6666-4666-8666-666666666666`,
      );
      expect(one.status).toBe(403);
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "company", companyId },
      }));
      expect(mockAccessService.decide).not.toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "agent", companyId, agentId: peerAgentId },
      }));
    });

    it("keeps a SELF-target config-revision read on the company question too (PEN-5231)", async () => {
      // The companion to the peer case above, and the one the peer case cannot
      // express. That test pins the RESOURCE, so it catches someone retyping
      // these routes to `{type:"agent"}`. It does not catch the other way in:
      // an `isSelf` short-circuit placed BEFORE the policy engine, exactly like
      // `canReadSensitiveDetail = isSelf ? true : ...` on `GET /api/agents/:id`.
      // That precedent lives in this same file, so it is the edit a maintainer
      // reaches for when a grantless agent complains it cannot read its own
      // history — and it would leave the peer test entirely green.
      //
      // Why that must stay 403 rather than being "made consistent" with
      // `/configuration`: config HISTORY is the one object class here a
      // grantless agent cannot already read by another door. `GET
      // /api/agents/:id` returns the CURRENT config under every projection but
      // never a revision, so admitting self here is a genuine 403 -> 200
      // widening — unlike the inert one on `/configuration`, where the material
      // was already self-readable one route over. Revisions also carry
      // `beforeConfig`, i.e. values that have since been rotated out.
      //
      // So the asymmetry between this route and `/configuration` is the
      // decision, not an oversight to be tidied away. Pinned so that tidying it
      // fails here with this comment attached.
      mockAgentService.getById.mockImplementation(async (id: string) => (
        id === agentId ? { ...baseAgent } : null
      ));
      mockAccessService.decide.mockResolvedValue({
        allowed: false,
        reason: "deny_missing_grant",
        explanation: "Allowed only with agents:configure in the subject's company.",
      });

      const app = await createApp({
        type: "agent",
        agentId,
        companyId,
        runId: "run-1",
        source: "agent_key",
      });

      const list = await request(app).get(`/api/agents/${agentId}/config-revisions`);
      expect(list.status).toBe(403);
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "company", companyId },
      }));
      // The subject IS the actor and it still must not be named here, because
      // naming it is what would make `allow_self` reachable.
      expect(mockAccessService.decide).not.toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "agent", companyId, agentId },
      }));

      mockAccessService.decide.mockClear();

      const one = await request(app).get(
        `/api/agents/${agentId}/config-revisions/66666666-6666-4666-8666-666666666666`,
      );
      expect(one.status).toBe(403);
      // The engine was consulted at all: a short-circuit that skipped it would
      // leave this at zero calls, which is the failure this case exists for.
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "company", companyId },
      }));
      expect(mockAccessService.decide).not.toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "agent", companyId, agentId },
      }));
    });

    it("names the subject on /skills so the suggest tier keeps its diff-prep read (PEN-5231)", async () => {
      // `reflection-coach` is the only principal granted `agents:suggest-changes`
      // in this repo's defaults (`BUILT_IN_AGENT_DEFAULT_GRANTS`), and step 1 of
      // its bundled skill calls GET /api/agents/<targetAgentId>/skills on the
      // agent it is about to diff. Putting this route back on a `company`
      // resource would 403 that shipped workflow on its first request, so the
      // subject stays named here even though the revision routes above do not.
      const peerAgentId = "77777777-7777-4777-8777-777777777777";
      mockAgentService.getById.mockImplementation(async (id: string) => (
        id === peerAgentId ? { ...baseAgent, id: peerAgentId } : null
      ));
      mockAccessService.decide.mockResolvedValue({
        allowed: true,
        reason: "allow_explicit_grant",
        explanation: "Allowed by grant agents:suggest-changes.",
      });

      const app = await createApp({
        type: "agent",
        agentId,
        companyId,
        runId: "run-1",
        source: "agent_key",
      });

      const res = await request(app).get(`/api/agents/${peerAgentId}/skills`);

      expect(res.status).not.toBe(403);
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "agent", companyId, agentId: peerAgentId },
      }));
    });

    it("keeps the COMPANY-WIDE question on the bulk configuration list (PEN-5231)", async () => {
      // The counterpart to the case above, and the reason the narrowing bites:
      // this route answers with every agent's configuration in one response,
      // so there is no single subject to name. It must keep asking the company
      // question — which `agents:suggest-changes` is now refused and
      // `agents:configure` still passes. If this ever drifts to an `agent`
      // resource the bulk read silently becomes reachable from the suggest
      // tier again.
      mockAccessService.decide.mockResolvedValue({
        allowed: false,
        reason: "deny_scope",
        explanation:
          "Permission agents:suggest-changes reads the configuration of one named agent.",
      });

      const app = await createApp({
        type: "agent",
        agentId,
        companyId,
        runId: "run-1",
        source: "agent_key",
      });

      const res = await request(app).get(`/api/companies/${companyId}/agent-configurations`);

      expect(res.status).toBe(403);
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "agent_config:read",
        resource: { type: "company", companyId },
      }));
    });
  });

  it("rejects heartbeat cancellation outside the caller company scope", async () => {
    mockHeartbeatService.getRun.mockResolvedValue({
      id: "run-1",
      companyId: "33333333-3333-4333-8333-333333333333",
      agentId,
      status: "running",
    });

    const app = await createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl).post("/api/heartbeat-runs/run-1/cancel").send({}));

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Heartbeat run not found");
    expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
  });

  // BLO-21947: an agent may cancel a run it does not own, but only when it
  // manages the run's agent AND the run demonstrably never dispatched. Before
  // this the route was `assertBoard` outright, which left a stranded run
  // repairable only by its own assignee — whose wake path is what is broken in
  // this failure class — or by a human board user.
  describe("stranded-run recovery by a managing agent", () => {
    const strandedRun = {
      id: "run-1",
      companyId,
      agentId: "44444444-4444-4444-8444-444444444444",
      status: "queued",
      startedAt: null,
      processPid: null,
      processGroupId: null,
      createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
    };

    function agentActor() {
      return { type: "agent", agentId, companyId, source: "agent_jwt", isInstanceAdmin: false };
    }

    function allowRecovery() {
      mockAccessService.decide.mockResolvedValue({
        allowed: true,
        action: "run:recover_stranded",
        reason: "allow_explicit_grant",
        explanation: "ok",
      });
    }

    it("cancels an undispatched run for an authorized managing agent", async () => {
      mockHeartbeatService.getRun.mockResolvedValue(strandedRun);
      mockHeartbeatService.cancelRun.mockResolvedValue({ ...strandedRun, status: "cancelled" });
      allowRecovery();

      const app = await createApp(agentActor());
      const res = await requestApp(app, (baseUrl) =>
        request(baseUrl).post("/api/heartbeat-runs/run-1/cancel").send({}));

      expect(res.status).toBe(200);
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalled();
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "run:recover_stranded",
        resource: { type: "agent", companyId, agentId: strandedRun.agentId },
      }));
    });

    it("refuses when the authorization decision denies", async () => {
      mockHeartbeatService.getRun.mockResolvedValue(strandedRun);
      mockAccessService.decide.mockResolvedValue({
        allowed: false,
        action: "run:recover_stranded",
        reason: "deny_scope",
        explanation: "Actor does not manage the run's owning agent in the reporting chain.",
      });

      const app = await createApp(agentActor());
      const res = await requestApp(app, (baseUrl) =>
        request(baseUrl).post("/api/heartbeat-runs/run-1/cancel").send({}));

      expect(res.status).toBe(403);
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    // The safety property: authorization alone must never be enough to kill a
    // run that has in-flight work. A running run stays board-only at any age.
    it("refuses a running run even for an authorized managing agent", async () => {
      mockHeartbeatService.getRun.mockResolvedValue({
        ...strandedRun,
        status: "running",
        startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
        processPid: 4242,
      });
      allowRecovery();

      const app = await createApp(agentActor());
      const res = await requestApp(app, (baseUrl) =>
        request(baseUrl).post("/api/heartbeat-runs/run-1/cancel").send({}));

      expect(res.status).toBe(403);
      expect(res.body.error).toContain("not eligible");
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    it("refuses a freshly queued run so a manager cannot race the dispatcher", async () => {
      mockHeartbeatService.getRun.mockResolvedValue({ ...strandedRun, createdAt: new Date() });
      allowRecovery();

      const app = await createApp(agentActor());
      const res = await requestApp(app, (baseUrl) =>
        request(baseUrl).post("/api/heartbeat-runs/run-1/cancel").send({}));

      expect(res.status).toBe(403);
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    // Board authority is unchanged: no manager-chain decision, and no age or
    // dispatch precondition.
    it("leaves board cancellation of a running run unconditional", async () => {
      mockHeartbeatService.getRun.mockResolvedValue({
        ...strandedRun,
        status: "running",
        startedAt: new Date(),
        processPid: 4242,
      });
      mockHeartbeatService.cancelRun.mockResolvedValue({ ...strandedRun, status: "cancelled" });
      mockAccessService.decide.mockResolvedValue({
        allowed: false,
        action: "run:recover_stranded",
        reason: "deny_scope",
        explanation: "should not be consulted for board actors",
      });

      const app = await createApp({
        type: "board",
        userId: "board-user",
        source: "session",
        isInstanceAdmin: false,
        companyIds: [companyId],
      });
      const res = await requestApp(app, (baseUrl) =>
        request(baseUrl).post("/api/heartbeat-runs/run-1/cancel").send({}));

      expect(res.status).toBe(200);
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalled();
    });
  });
});
