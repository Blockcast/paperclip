import express from "express";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { ServerAdapterModule } from "../adapters/index.js";

const mockAgentService = vi.hoisted(() => ({
  create: vi.fn(),
  getById: vi.fn(),
  update: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  decide: vi.fn(),
  hasPermission: vi.fn(),
  ensureMembership: vi.fn(),
  setPrincipalPermission: vi.fn(),
}));

const mockCompanySkillService = vi.hoisted(() => ({
  listRuntimeSkillEntries: vi.fn(),
  resolveRequestedSkillKeys: vi.fn(),
}));

const mockSecretService = vi.hoisted(() => ({
  normalizeAdapterConfigForPersistence: vi.fn(async (_companyId: string, config: Record<string, unknown>) => config),
  resolveAdapterConfigForRuntime: vi.fn(async (_companyId: string, config: Record<string, unknown>) => ({ config })),
  syncEnvBindingsForTarget: vi.fn(),
}));

const mockAgentInstructionsService = vi.hoisted(() => ({
  materializeManagedBundle: vi.fn(),
  getBundle: vi.fn(),
  readFile: vi.fn(),
  updateBundle: vi.fn(),
  writeFile: vi.fn(),
  deleteFile: vi.fn(),
  exportFiles: vi.fn(),
  ensureManagedBundle: vi.fn(),
}));

const mockBudgetService = vi.hoisted(() => ({
  upsertPolicy: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  cancelActiveForAgent: vi.fn(),
  cancelExternalRuntimeReservationHoldersForAgent: vi.fn(),
}));

const mockIssueApprovalService = vi.hoisted(() => ({
  linkManyForApproval: vi.fn(),
}));

const mockApprovalService = vi.hoisted(() => ({
  create: vi.fn(),
  getById: vi.fn(),
}));

const mockInstanceSettingsService = vi.hoisted(() => ({
  getGeneral: vi.fn(async () => ({ censorUsernameInLogs: false })),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  agentService: () => mockAgentService,
  agentInstructionsService: () => mockAgentInstructionsService,
  accessService: () => mockAccessService,
  approvalService: () => mockApprovalService,
  builtInAgentService: () => ({ ensureCompanyDefaultAgentGrants: vi.fn() }),
  companySkillService: () => mockCompanySkillService,
  budgetService: () => mockBudgetService,
  heartbeatService: () => mockHeartbeatService,
  issueApprovalService: () => mockIssueApprovalService,
  issueService: () => ({}),
  logActivity: mockLogActivity,
  secretService: () => mockSecretService,
  syncInstructionsBundleConfigFromFilePath: vi.fn((_agent, config) => config),
  workspaceOperationService: () => ({}),
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => mockInstanceSettingsService,
}));

vi.mock("../services/secrets.js", () => ({
  secretService: () => mockSecretService,
}));

function registerModuleMocks() {
  vi.doMock("../services/index.js", () => ({
    agentService: () => mockAgentService,
    agentInstructionsService: () => mockAgentInstructionsService,
    accessService: () => mockAccessService,
    approvalService: () => mockApprovalService,
    builtInAgentService: () => ({ ensureCompanyDefaultAgentGrants: vi.fn() }),
    companySkillService: () => mockCompanySkillService,
    budgetService: () => mockBudgetService,
    heartbeatService: () => mockHeartbeatService,
    issueApprovalService: () => mockIssueApprovalService,
    issueService: () => ({}),
    logActivity: mockLogActivity,
    secretService: () => mockSecretService,
    syncInstructionsBundleConfigFromFilePath: vi.fn((_agent, config) => config),
    workspaceOperationService: () => ({}),
  }));

  vi.doMock("../services/instance-settings.js", () => ({
    instanceSettingsService: () => mockInstanceSettingsService,
  }));

  vi.doMock("../services/secrets.js", () => ({
    secretService: () => mockSecretService,
  }));
}

const externalAdapter: ServerAdapterModule = {
  type: "external_test",
  execute: async () => ({ exitCode: 0, signal: null, timedOut: false }),
  testEnvironment: async () => ({
    adapterType: "external_test",
    status: "pass",
    checks: [],
    testedAt: new Date(0).toISOString(),
  }),
};

const opencodeK8sAdapter: ServerAdapterModule = {
  ...externalAdapter,
  type: "opencode_k8s",
  testEnvironment: async () => ({
    adapterType: "opencode_k8s",
    status: "pass",
    checks: [],
    testedAt: new Date(0).toISOString(),
  }),
};

const missingAdapterType = "missing_adapter_validation_test";

async function createApp() {
  const [{ agentRoutes }, { errorHandler }] = await Promise.all([
    vi.importActual<typeof import("../routes/agents.js")>("../routes/agents.js"),
    vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId: "local-board",
      companyIds: ["company-1"],
      source: "local_implicit",
      isInstanceAdmin: false,
    };
    next();
  });
  const db = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(async () => [
          {
            id: "company-1",
            requireBoardApprovalForNewAgents: false,
          },
        ]),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => Object.assign(Promise.resolve([]), { returning: async () => [{ agentId: "agent-1" }] })),
      })),
    })),
    // A failed cancel writes the retry marker row when none exists (BLO-70325).
    insert: vi.fn(() => ({ values: vi.fn(() => ({ onConflictDoNothing: async () => [] })) })),
  };
  app.use("/api", agentRoutes(db as any));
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

async function unregisterTestAdapter(type: string) {
  const { unregisterServerAdapter } = await import("../adapters/index.js");
  unregisterServerAdapter(type);
}

describe("agent routes adapter validation", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.doUnmock("../routes/agents.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    vi.doUnmock("../routes/agents.js");
    registerModuleMocks();
    vi.clearAllMocks();
    mockCompanySkillService.listRuntimeSkillEntries.mockResolvedValue([]);
    mockCompanySkillService.resolveRequestedSkillKeys.mockResolvedValue([]);
    mockAccessService.canUser.mockResolvedValue(true);
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      reason: "allow_explicit_grant",
      explanation: "Allowed by test grant",
    });
    mockAccessService.hasPermission.mockResolvedValue(true);
    mockAccessService.ensureMembership.mockResolvedValue(undefined);
    mockAccessService.setPrincipalPermission.mockResolvedValue(undefined);
    mockLogActivity.mockResolvedValue(undefined);
    mockSecretService.syncEnvBindingsForTarget.mockResolvedValue(undefined);
    mockAgentInstructionsService.materializeManagedBundle.mockImplementation(async (agent: { adapterConfig: unknown }) => ({
      adapterConfig: agent.adapterConfig,
    }));
    mockAgentService.create.mockImplementation(async (_companyId: string, input: Record<string, unknown>) => ({
      id: String(input.id ?? "11111111-1111-4111-8111-111111111111"),
      companyId: "company-1",
      name: String(input.name ?? "Agent"),
      urlKey: "agent",
      role: String(input.role ?? "general"),
      title: null,
      icon: null,
      status: "idle",
      reportsTo: null,
      capabilities: null,
      adapterType: String(input.adapterType ?? "process"),
      adapterConfig: (input.adapterConfig as Record<string, unknown> | undefined) ?? {},
      runtimeConfig: (input.runtimeConfig as Record<string, unknown> | undefined) ?? {},
      budgetMonthlyCents: 0,
      spentMonthlyCents: 0,
      pauseReason: null,
      pausedAt: null,
      permissions: { canCreateAgents: false },
      lastHeartbeatAt: null,
      metadata: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));
    mockAgentService.getById.mockResolvedValue({
      id: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      name: "Codex",
      urlKey: "codex",
      role: "engineer",
      title: null,
      icon: null,
      status: "idle",
      reportsTo: null,
      capabilities: null,
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      budgetMonthlyCents: 0,
      spentMonthlyCents: 0,
      pauseReason: null,
      pausedAt: null,
      permissions: { canCreateAgents: false },
      lastHeartbeatAt: null,
      metadata: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockAgentService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...(await mockAgentService.getById()),
      ...patch,
    }));
    const { registerServerAdapter } = await import("../adapters/index.js");
    await unregisterTestAdapter("external_test");
    await unregisterTestAdapter("opencode_k8s");
    await unregisterTestAdapter(missingAdapterType);
    registerServerAdapter(opencodeK8sAdapter);
  });

  afterEach(async () => {
    await unregisterTestAdapter("external_test");
    await unregisterTestAdapter("opencode_k8s");
    await unregisterTestAdapter(missingAdapterType);
  });

  it("creates agents for dynamically registered external adapter types", async () => {
    const { registerServerAdapter } = await import("../adapters/index.js");
    registerServerAdapter(externalAdapter);

    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .post("/api/companies/company-1/agents")
        .send({
          name: "External Agent",
          adapterType: "external_test",
        }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.adapterType).toBe("external_test");
  });

  it("enforces the external-lifecycle ceiling without narrowing local adapters", async () => {
    const app = await createApp();
    const rejected = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .post("/api/companies/company-1/agents")
        .send({
          name: "Over-cap K8s Agent",
          adapterType: "opencode_k8s",
          runtimeConfig: { heartbeat: { maxConcurrentRuns: 17 } },
        }),
    );
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(422);
    expect(String(rejected.body.error ?? rejected.body.message ?? "")).toContain(
      "must not exceed 16 for external-lifecycle adapters",
    );

    const accepted = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .post("/api/companies/company-1/agents")
        .send({
          name: "High-concurrency Local Agent",
          adapterType: "codex_local",
          runtimeConfig: { heartbeat: { maxConcurrentRuns: 50 } },
        }),
    );
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    expect(mockAgentService.create.mock.calls.at(-1)?.[1]).toEqual(expect.objectContaining({
      runtimeConfig: expect.objectContaining({
        heartbeat: expect.objectContaining({ maxConcurrentRuns: 50 }),
      }),
    }));
  });

  it("defaults external-lifecycle agents to the effective ceiling", async () => {
    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .post("/api/companies/company-1/agents")
        .send({
          name: "Default K8s Agent",
          adapterType: "opencode_k8s",
        }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockAgentService.create.mock.calls.at(-1)?.[1]).toEqual(expect.objectContaining({
      runtimeConfig: expect.objectContaining({
        heartbeat: expect.objectContaining({ maxConcurrentRuns: 16 }),
      }),
    }));
  });

  /**
   * PEN-4240. `stripRedactedEnvBindingsFromAdapterConfig` runs BEFORE
   * `normalizeAdapterConfigForPersistence` on this route. While its accumulator
   * was seeded `{}`, a posted env key named `__proto__` was swallowed by
   * `Object.prototype`'s inherited setter and was GONE before the validator
   * ran — so PEN-3257's `ENV_KEY_RE` 422, which exists to stop exactly this
   * silent no-op write returning `200`, could never fire here.
   *
   * This pins the HANDOFF, not the refusal: `secrets-service.test.ts` already
   * owns the 422 itself, and this suite mocks persistence. What has to hold is
   * that the key is still an own property of `env` when the route hands it over.
   * A future reordering in `routes/agents.ts` that re-introduced a `{}`-seeded
   * walk ahead of the validator would fail here.
   */
  it("hands a posted env key named `__proto__` to persistence validation", async () => {
    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111")
        // Raw JSON text, not an object literal: `{ __proto__: … }` in JS assigns
        // the prototype instead of creating an own key, so the obvious spelling
        // would pass vacuously against the pre-fix source.
        .set("Content-Type", "application/json")
        .send(
          '{"adapterConfig":{"env":{"__proto__":{"type":"plain","value":"x"},'
          + '"NORMAL":{"type":"plain","value":"y"}}}}',
        ),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const handedOver = mockSecretService.normalizeAdapterConfigForPersistence.mock.calls.at(-1);
    expect(handedOver, "persistence normalization was never reached").toBeTruthy();
    const env = (handedOver?.[1] as { env?: Record<string, unknown> } | undefined)?.env ?? {};
    // Reach control: the ordinary sibling must be here too, or the fixture
    // never got as far as the env walk and the `__proto__` assertion below
    // would be measuring nothing.
    expect(Object.keys(env)).toContain("NORMAL");
    expect(Object.keys(env)).toContain("__proto__");
  });

  it("passes over-cap runtime updates to persistence validation", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...(await mockAgentService.getById()),
      adapterType: "opencode_k8s",
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 15 } },
    });
    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111")
        .send({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 17 } } }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update.mock.calls.at(-1)?.[1]).toEqual({
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 17 } },
    });
  });

  it("keeps empty runtime updates sparse for locked-row normalization", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...(await mockAgentService.getById()),
      adapterType: "opencode_k8s",
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 15, wakeOnDemand: true } },
    });
    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111")
        .send({ runtimeConfig: {} }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update.mock.calls.at(-1)?.[1]).toEqual({ runtimeConfig: {} });
  });

  it("keeps partial heartbeat updates sparse for locked-row merging", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...(await mockAgentService.getById()),
      adapterType: "opencode_k8s",
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 15, wakeOnDemand: false } },
    });
    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111")
        .send({ runtimeConfig: { heartbeat: { wakeOnDemand: true } } }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update.mock.calls.at(-1)?.[1]).toEqual({
      runtimeConfig: { heartbeat: { wakeOnDemand: true } },
    });
  });

  it("keeps adapter-only updates sparse so the service can use the locked runtime config", async () => {
    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111")
        .send({ adapterType: "opencode_k8s" }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update.mock.calls.at(-1)?.[1]).toEqual(expect.objectContaining({
      adapterType: "opencode_k8s",
    }));
    expect(mockAgentService.update.mock.calls.at(-1)?.[1]).not.toHaveProperty("runtimeConfig");
  });

  it("does not overwrite a concurrent runtime update during an adapter-only route update", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...(await mockAgentService.getById()),
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 15 } },
    });
    let lockedRuntimeConfig = { heartbeat: { maxConcurrentRuns: 15 } };
    let signalUpdateStarted!: () => void;
    const updateStarted = new Promise<void>((resolve) => {
      signalUpdateStarted = resolve;
    });
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    mockAgentService.update.mockImplementationOnce(async (_id: string, patch: Record<string, unknown>) => {
      signalUpdateStarted();
      await updateGate;
      const runtimeConfig = (patch.runtimeConfig as typeof lockedRuntimeConfig | undefined) ?? lockedRuntimeConfig;
      const maxConcurrentRuns = runtimeConfig.heartbeat.maxConcurrentRuns;
      if (patch.adapterType === "opencode_k8s" && maxConcurrentRuns > 16) {
        const { unprocessable } = await import("../errors.js");
        throw unprocessable("heartbeat.maxConcurrentRuns must not exceed 16 for external-lifecycle adapters");
      }
      return {
        ...(await mockAgentService.getById()),
        ...patch,
        runtimeConfig,
      };
    });
    const app = await createApp();
    const response = requestApp(app, (baseUrl) =>
      request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111")
        .send({ adapterType: "opencode_k8s" }),
    );

    await updateStarted;
    lockedRuntimeConfig = { heartbeat: { maxConcurrentRuns: 50 } };
    releaseUpdate();
    const res = await response;

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(mockAgentService.update.mock.calls.at(-1)?.[1]).not.toHaveProperty("runtimeConfig");
  });

  it("does not inject CODEX_HOME or OPENAI_API_KEY when creating a keyless codex_local agent", async () => {
    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .post("/api/companies/company-1/agents")
        .send({
          name: "Codex Agent",
          adapterType: "codex_local",
          adapterConfig: {},
        }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const createInput = mockAgentService.create.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    const adapterConfig = createInput.adapterConfig as Record<string, unknown>;
    const env = (adapterConfig.env as Record<string, unknown> | undefined) ?? {};
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.CODEX_HOME).toBeUndefined();
  });

  it("does not re-inject CODEX_HOME or OPENAI_API_KEY when updating a keyless codex_local agent", async () => {
    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111")
        .send({
          adapterConfig: { model: "gpt-5.4" },
        }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const patch = mockAgentService.update.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    const adapterConfig = patch.adapterConfig as Record<string, unknown>;
    const env = (adapterConfig.env as Record<string, unknown> | undefined) ?? {};
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.CODEX_HOME).toBeUndefined();
  });

  it("isolates CODEX_HOME when updating a codex_local agent to set its own OPENAI_API_KEY", async () => {
    const agentId = "11111111-1111-4111-8111-111111111111";
    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .patch(`/api/agents/${agentId}`)
        .send({
          adapterConfig: {
            env: {
              OPENAI_API_KEY: "sk-test-key",
            },
          },
        }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const patch = mockAgentService.update.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    const adapterConfig = patch.adapterConfig as Record<string, unknown>;
    const env = adapterConfig.env as Record<string, unknown>;
    expect(env.OPENAI_API_KEY).toBe("sk-test-key");
    expect(String(env.CODEX_HOME)).toContain(`/companies/company-1/agents/${agentId}/codex-home`);
  });

  it("allows codex_local agents to share the host Codex home", async () => {
    const app = await createApp();
    const sharedHome = path.join(os.homedir(), ".codex");
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .post("/api/companies/company-1/agents")
        .send({
          name: "Shared Codex",
          adapterType: "codex_local",
          adapterConfig: {
            env: {
              CODEX_HOME: sharedHome,
            },
          },
        }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const createInput = mockAgentService.create.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    const adapterConfig = createInput.adapterConfig as Record<string, unknown>;
    const env = adapterConfig.env as Record<string, unknown>;
    expect(env.CODEX_HOME).toBe(sharedHome);
  });

  it("isolates CODEX_HOME when a codex_local agent sets its own OPENAI_API_KEY", async () => {
    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .post("/api/companies/company-1/agents")
        .send({
          name: "Keyed Codex",
          adapterType: "codex_local",
          adapterConfig: {
            env: {
              OPENAI_API_KEY: "sk-test-key",
            },
          },
        }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const createInput = mockAgentService.create.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    const agentId = String(createInput.id);
    const adapterConfig = createInput.adapterConfig as Record<string, unknown>;
    const env = adapterConfig.env as Record<string, unknown>;
    expect(env.OPENAI_API_KEY).toBe("sk-test-key");
    expect(String(env.CODEX_HOME)).toContain(`/companies/company-1/agents/${agentId}/codex-home`);
  });

  it("rejects unknown adapter types even when schema accepts arbitrary strings", async () => {
    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .post("/api/companies/company-1/agents")
        .send({
          name: "Missing Adapter",
          adapterType: missingAdapterType,
        }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(String(res.body.error ?? res.body.message ?? "")).toContain(`Unknown adapter type: ${missingAdapterType}`);
  });
  // BLO-28865 (parent BLO-27700). The adapter-type change itself is what
  // strands the reservation: `recordExpectedExternalRuntimeJobName` matches a
  // `launched` row by exact `expectedJobName` equality, so once the runtime
  // starts presenting a differently-prefixed Job name every launch throws and
  // the unreleased row keeps holding the agent's slot. The route is the only
  // place that sees both the old and new adapter type, and it must hand the
  // in-flight run to the cancel cascade -- which is what tears the old-named
  // Job down while the reservation still carries that name.
  it("cancels in-flight runs when an external-lifecycle agent's adapter type changes (BLO-28865)", async () => {
    mockAgentService.getById.mockResolvedValue({
      id: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      name: "Migrating",
      urlKey: "migrating",
      role: "engineer",
      title: null,
      icon: null,
      status: "running",
      reportsTo: null,
      capabilities: null,
      adapterType: "opencode_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      budgetMonthlyCents: 0,
      spentMonthlyCents: 0,
      pauseReason: null,
      pausedAt: null,
      permissions: { canCreateAgents: false },
      lastHeartbeatAt: null,
      metadata: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111")
        .send({ adapterType: "codex_local" }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockHeartbeatService.cancelExternalRuntimeReservationHoldersForAgent).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.stringContaining("adapter type changed"),
    );
    // The reason must name BOTH adapter types: it lands in the run's cancel
    // event and is the only breadcrumb tying a cancelled run to the migration
    // that caused it.
    const [, reason] = mockHeartbeatService.cancelExternalRuntimeReservationHoldersForAgent.mock.calls.at(-1) ?? [];
    expect(String(reason)).toContain("opencode_k8s");
    expect(String(reason)).toContain("codex_local");
  });

  it("does not cancel runs when the PREVIOUS adapter had no external lifecycle (BLO-28865)", async () => {
    // Default `existing` is codex_local. There is no k8s Job and no runtime
    // reservation to strand, so cancelling in-flight work here would be pure
    // collateral damage -- the gate is on the adapter being migrated AWAY
    // from, not the one being migrated to.
    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111")
        .send({ adapterType: "opencode_k8s" }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockHeartbeatService.cancelExternalRuntimeReservationHoldersForAgent).not.toHaveBeenCalled();
  });

  it("does not cancel runs when a PATCH leaves the adapter type unchanged (BLO-28865 AC#6)", async () => {
    mockAgentService.getById.mockResolvedValue({
      id: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      name: "Steady",
      urlKey: "steady",
      role: "engineer",
      title: null,
      icon: null,
      status: "running",
      reportsTo: null,
      capabilities: null,
      adapterType: "opencode_k8s",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true } },
      budgetMonthlyCents: 0,
      spentMonthlyCents: 0,
      pauseReason: null,
      pausedAt: null,
      permissions: { canCreateAgents: false },
      lastHeartbeatAt: null,
      metadata: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // The regression this guards is the expensive one: an unrelated PATCH on
    // an external-lifecycle agent (a title edit, a runtime tweak) must never
    // kill that agent's in-flight run. The normal reservation lifecycle
    // reserved -> launching -> launched -> released has to be untouched.
    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111")
        .send({ title: "Staff Engineer" }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockHeartbeatService.cancelExternalRuntimeReservationHoldersForAgent).not.toHaveBeenCalled();
  });

  it("still applies the adapter-type change when the cancel cascade throws (BLO-28865)", async () => {
    mockAgentService.getById.mockResolvedValue({
      id: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      name: "Migrating",
      urlKey: "migrating",
      role: "engineer",
      title: null,
      icon: null,
      status: "running",
      reportsTo: null,
      capabilities: null,
      adapterType: "opencode_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      budgetMonthlyCents: 0,
      spentMonthlyCents: 0,
      pauseReason: null,
      pausedAt: null,
      permissions: { canCreateAgents: false },
      lastHeartbeatAt: null,
      metadata: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockHeartbeatService.cancelExternalRuntimeReservationHoldersForAgent.mockRejectedValueOnce(new Error("kube unavailable"));

    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111")
        .send({ adapterType: "codex_local" }),
    );

    // The agent row is already committed at this point. Returning 500 would
    // tell the caller the migration failed when it did not, and would invite a
    // retry against an agent that has ALREADY changed type. Degrading to the
    // pre-fix behaviour (the reaper clears it at the 45m hard-stale boundary)
    // is strictly better than lying about the outcome.
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.adapterType).toBe("codex_local");
  });
  /**
   * PEN-6586. `adapterConfig.claudeCodeVersion` is interpolated into the agent
   * Job's shell command, so the vendored claude_k8s adapter's
   * `resolveClaudeCodeVersion` throws on anything outside its grammar. It was
   * called from exactly one place — while BUILDING THE JOB MANIFEST — and from
   * no write path, so a malformed value was accepted at 200 and surfaced later
   * as the agent simply failing to dispatch.
   *
   * That is the PEN-4447 shape with one extra turn of the screw: an agent may
   * write this key on itself, and a bricked agent cannot run, so the lock lands
   * on the only principal positioned to notice it.
   */
  function claudeK8sAgentRow(adapterConfig: Record<string, unknown>) {
    return {
      id: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      name: "Pinned",
      urlKey: "pinned",
      role: "engineer",
      title: null,
      icon: null,
      status: "running",
      reportsTo: null,
      capabilities: null,
      adapterType: "claude_k8s",
      adapterConfig,
      runtimeConfig: {},
      budgetMonthlyCents: 0,
      spentMonthlyCents: 0,
      pauseReason: null,
      pausedAt: null,
      permissions: { canCreateAgents: false },
      lastHeartbeatAt: null,
      metadata: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }

  async function patchAdapterConfig(adapterConfig: Record<string, unknown>) {
    const app = await createApp();
    return requestApp(app, (baseUrl) =>
      request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111")
        .send({ adapterConfig }),
    );
  }

  it("refuses a malformed claudeCodeVersion at the write (PEN-6586)", async () => {
    mockAgentService.getById.mockResolvedValue(claudeK8sAgentRow({ model: "claude-opus-5" }));

    const res = await patchAdapterConfig({ claudeCodeVersion: "latest" });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(JSON.stringify(res.body)).toContain("claudeCodeVersion");
    // The refusal has to land BEFORE persistence, or the brick is stored and
    // the 4xx is cosmetic.
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  it("accepts an exact claudeCodeVersion, so the guard does not cost the pin (PEN-6586)", async () => {
    mockAgentService.getById.mockResolvedValue(claudeK8sAgentRow({ model: "claude-opus-5" }));

    const res = await patchAdapterConfig({ claudeCodeVersion: "2.1.292" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalled();
  });

  it("accepts the image sentinel and a cleared pin (PEN-6586)", async () => {
    mockAgentService.getById.mockResolvedValue(claudeK8sAgentRow({ model: "claude-opus-5" }));
    expect((await patchAdapterConfig({ claudeCodeVersion: "image" })).status).toBe(200);
    expect((await patchAdapterConfig({ claudeCodeVersion: null })).status).toBe(200);
  });

  it("leaves an agent that already stores a malformed version repairable (PEN-6586)", async () => {
    // The PATCH path validates the EFFECTIVE config — stored shallow-merged
    // with the request — so a stored bad value rides into every later write.
    // Refusing on it would wedge the agent out of unrelated repairs AND out of
    // the repair to this very key, which is the opposite of the intent: the
    // agent is already undispatchable, and the guard must keep it fixable.
    mockAgentService.getById.mockResolvedValue(
      claudeK8sAgentRow({ claudeCodeVersion: "latest", model: "claude-opus-5" }),
    );

    const unrelated = await patchAdapterConfig({ nodeSelector: { workload: "paperclip" } });
    expect(unrelated.status, JSON.stringify(unrelated.body)).toBe(200);

    const repair = await patchAdapterConfig({ claudeCodeVersion: "2.1.292" });
    expect(repair.status, JSON.stringify(repair.body)).toBe(200);
  });

  it("refuses a change from one malformed version to another (PEN-6586)", async () => {
    mockAgentService.getById.mockResolvedValue(
      claudeK8sAgentRow({ claudeCodeVersion: "latest", model: "claude-opus-5" }),
    );

    const res = await patchAdapterConfig({ claudeCodeVersion: "^2.1.0" });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
  });

  /**
   * PEN-6586 review. The two tests above cover the TOP-LEVEL adapterConfig
   * PATCH, where the validated config and the introduce reference are the same
   * scope. The model-profile path is not: it validates
   * `{...agent top-level, ...adapter profile default, ...the profile's own}`
   * against the PROFILE's stored config alone, so a `claudeCodeVersion` that
   * falls through from agent scope was read as introduced by a write that
   * never named it — refusing `runtimeConfig` PATCHes on exactly the agents
   * the introduce-only test exists to keep repairable.
   */
  async function patchModelProfile(adapterConfig: Record<string, unknown>) {
    const app = await createApp();
    return requestApp(app, (baseUrl) =>
      request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111")
        .send({ runtimeConfig: { modelProfiles: { cheap: { adapterConfig } } } }),
    );
  }

  it("does not refuse a model-profile write over a stored malformed version (PEN-6586)", async () => {
    mockAgentService.getById.mockResolvedValue(
      claudeK8sAgentRow({ claudeCodeVersion: "latest", model: "claude-opus-5" }),
    );

    const res = await patchModelProfile({ model: "claude-haiku-5-5" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalled();
  });

  it("still refuses a malformed version the model profile itself introduces (PEN-6586)", async () => {
    // The control for the test above. Tolerating the fall-through must not
    // turn into tolerating anything written through this path.
    mockAgentService.getById.mockResolvedValue(
      claudeK8sAgentRow({ claudeCodeVersion: "latest", model: "claude-opus-5" }),
    );

    const res = await patchModelProfile({ claudeCodeVersion: "^2.1.0" });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(JSON.stringify(res.body)).toContain("claudeCodeVersion");
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  it("refuses a malformed version on a model profile of a clean agent (PEN-6586)", async () => {
    // Nothing stored anywhere, so no scope can vouch for it. This is the arm
    // that would break if the fix had been written as "skip the key on the
    // profile path" rather than "ask every scope that fed the merge".
    mockAgentService.getById.mockResolvedValue(claudeK8sAgentRow({ model: "claude-opus-5" }));

    const res = await patchModelProfile({ claudeCodeVersion: "latest" });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });
});
