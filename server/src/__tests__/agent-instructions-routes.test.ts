import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
  resolveByReference: vi.fn(),
}));

const mockBuiltInAgentService = vi.hoisted(() => ({
  ensureCompanyDefaultAgentGrants: vi.fn(),
}));

const mockAgentInstructionsService = vi.hoisted(() => ({
  getBundle: vi.fn(),
  readFile: vi.fn(),
  updateBundle: vi.fn(),
  writeFile: vi.fn(),
  deleteFile: vi.fn(),
  exportFiles: vi.fn(),
  ensureManagedBundle: vi.fn(),
  materializeManagedBundle: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  decide: vi.fn(),
  hasPermission: vi.fn(),
}));

const mockSecretService = vi.hoisted(() => ({
  resolveAdapterConfigForRuntime: vi.fn(),
  normalizeAdapterConfigForPersistence: vi.fn(async (_companyId: string, config: Record<string, unknown>) => config),
}));
const mockEnvironmentService = vi.hoisted(() => ({
  getById: vi.fn(),
}));

const mockCompanySkillService = vi.hoisted(() => ({
  listRuntimeSkillEntries: vi.fn(),
  resolveRequestedSkillEntries: vi.fn(async () => ({ entries: [], unresolved: [] })),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());
const mockSyncInstructionsBundleConfigFromFilePath = vi.hoisted(() => vi.fn());
const mockFindServerAdapter = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  agentService: () => mockAgentService,
  agentInstructionsService: () => mockAgentInstructionsService,
  accessService: () => mockAccessService,
  approvalService: () => ({}),
  builtInAgentService: () => mockBuiltInAgentService,
  companySkillService: () => mockCompanySkillService,
  budgetService: () => ({}),
  environmentService: () => mockEnvironmentService,
  heartbeatService: () => ({}),
  issueApprovalService: () => ({}),
  issueService: () => ({}),
  logActivity: mockLogActivity,
  secretService: () => mockSecretService,
  syncInstructionsBundleConfigFromFilePath: mockSyncInstructionsBundleConfigFromFilePath,
  workspaceOperationService: () => ({}),
}));

vi.mock("../services/secrets.js", () => ({
  secretService: () => mockSecretService,
}));

vi.mock("../services/environments.js", () => ({
  environmentService: () => mockEnvironmentService,
}));

vi.mock("../adapters/index.js", () => ({
  findServerAdapter: mockFindServerAdapter,
  listAdapterModels: vi.fn(),
}));

function registerModuleMocks() {
  vi.doMock("../services/index.js", () => ({
    agentService: () => mockAgentService,
    agentInstructionsService: () => mockAgentInstructionsService,
    accessService: () => mockAccessService,
    approvalService: () => ({}),
    builtInAgentService: () => mockBuiltInAgentService,
    companySkillService: () => mockCompanySkillService,
    budgetService: () => ({}),
    heartbeatService: () => ({}),
    issueApprovalService: () => ({}),
    issueService: () => ({}),
    logActivity: mockLogActivity,
    secretService: () => mockSecretService,
    syncInstructionsBundleConfigFromFilePath: mockSyncInstructionsBundleConfigFromFilePath,
    workspaceOperationService: () => ({}),
  }));

  vi.doMock("../services/secrets.js", () => ({
    secretService: () => mockSecretService,
  }));

  vi.doMock("../services/environments.js", () => ({
    environmentService: () => mockEnvironmentService,
  }));

  vi.doMock("../adapters/index.js", () => ({
    findServerAdapter: mockFindServerAdapter,
    listAdapterModels: vi.fn(),
  }));
}

function boardActor() {
  return {
    type: "board",
    userId: "local-board",
    companyIds: ["company-1"],
    source: "local_implicit",
    isInstanceAdmin: false,
  };
}

async function createApp(actor: Record<string, unknown> = boardActor()) {
  const [{ agentRoutes }, { errorHandler }] = await Promise.all([
    vi.importActual<typeof import("../routes/agents.js")>("../routes/agents.js"),
    vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  // The adapter-change cleanup reads the marker, then moves it with `update().set().where().returning()`.
  const done = () => Object.assign(Promise.resolve([]), { returning: async () => [{ agentId: "agent-1" }] });
  const db = {
    select: () => ({ from: () => ({ where: async () => [] }) }),
    update: () => ({
      set: () => ({ where: done }),
    }),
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

function makeAgent() {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    companyId: "company-1",
    name: "Agent",
    role: "engineer",
    title: "Engineer",
    status: "active",
    reportsTo: null,
    capabilities: null,
    adapterType: "codex_local",
    adapterConfig: {},
    runtimeConfig: {},
    defaultEnvironmentId: null,
    permissions: null,
    updatedAt: new Date(),
  };
}

function makeReflectionCoachAgent(overrides: Record<string, unknown> = {}) {
  return {
    ...makeAgent(),
    id: "22222222-2222-4222-8222-222222222222",
    name: "Reflection Coach",
    metadata: {
      paperclipBuiltInAgent: {
        key: "reflection-coach",
        featureKeys: ["reflection-coach"],
      },
    },
    ...overrides,
  };
}

describe("agent instructions bundle routes", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("../routes/agents.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    registerModuleMocks();
    vi.clearAllMocks();
    mockBuiltInAgentService.ensureCompanyDefaultAgentGrants.mockResolvedValue(0);
    mockCompanySkillService.resolveRequestedSkillEntries.mockResolvedValue({ entries: [], unresolved: [] });
    mockSyncInstructionsBundleConfigFromFilePath.mockImplementation((_agent, config) => config);
    mockFindServerAdapter.mockImplementation((_type: string) => ({ type: _type }));
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      reason: "allow_explicit_grant",
      explanation: "Allowed by test grant",
    });
    mockAgentService.getById.mockResolvedValue(makeAgent());
    mockAgentService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeAgent(),
      adapterConfig: patch.adapterConfig ?? {},
    }));
    mockAgentInstructionsService.getBundle.mockResolvedValue({
      agentId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      mode: "managed",
      rootPath: "/tmp/agent-1",
      managedRootPath: "/tmp/agent-1",
      entryFile: "AGENTS.md",
      resolvedEntryPath: "/tmp/agent-1/AGENTS.md",
      editable: true,
      warnings: [],
      legacyPromptTemplateActive: false,
      legacyBootstrapPromptTemplateActive: false,
      files: [{
        path: "AGENTS.md",
        size: 12,
        language: "markdown",
        markdown: true,
        isEntryFile: true,
        editable: true,
        deprecated: false,
        virtual: false,
      }],
    });
    mockAgentInstructionsService.readFile.mockResolvedValue({
      path: "AGENTS.md",
      size: 12,
      language: "markdown",
      markdown: true,
      isEntryFile: true,
      editable: true,
      deprecated: false,
      virtual: false,
      content: "# Agent\n",
    });
    mockAgentInstructionsService.writeFile.mockResolvedValue({
      bundle: null,
      file: {
        path: "AGENTS.md",
        size: 18,
        language: "markdown",
        markdown: true,
        isEntryFile: true,
        editable: true,
        deprecated: false,
        virtual: false,
        content: "# Updated Agent\n",
      },
      adapterConfig: {
        instructionsBundleMode: "managed",
        instructionsRootPath: "/tmp/agent-1",
        instructionsEntryFile: "AGENTS.md",
        instructionsFilePath: "/tmp/agent-1/AGENTS.md",
      },
    });
  });

  it("returns bundle metadata", async () => {
    const res = await requestApp(
      await createApp(),
      (baseUrl) => request(baseUrl)
        .get("/api/agents/11111111-1111-4111-8111-111111111111/instructions-bundle?companyId=company-1"),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      mode: "managed",
      rootPath: "/tmp/agent-1",
      managedRootPath: "/tmp/agent-1",
      entryFile: "AGENTS.md",
    });
    expect(mockAgentInstructionsService.getBundle).toHaveBeenCalled();
  });

  it("denies non-privileged agents from reading peer instructions bundles", async () => {
    mockAgentService.getById.mockImplementation(async (id: string) => {
      if (id === "agent-reader") {
        return {
          ...makeAgent(),
          id: "agent-reader",
          name: "Reader",
          permissions: { canCreateAgents: false },
        };
      }
      return makeAgent();
    });
    mockAccessService.decide.mockResolvedValue({
      allowed: false,
      reason: "deny_no_grant",
      explanation: "Missing permission: agents:configure or agents:suggest-changes.",
    });

    const res = await requestApp(
      await createApp({
        type: "agent",
        agentId: "agent-reader",
        companyId: "company-1",
        source: "agent_key",
      }),
      (baseUrl) => request(baseUrl)
        .get("/api/agents/11111111-1111-4111-8111-111111111111/instructions-bundle"),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain("Missing permission");
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
      action: "agent_config:read",
      resource: {
        type: "agent",
        companyId: "company-1",
        agentId: "11111111-1111-4111-8111-111111111111",
      },
    }));
    expect(mockAgentInstructionsService.getBundle).not.toHaveBeenCalled();
  });

  it("allows agents to read their own instructions bundles", async () => {
    const res = await requestApp(
      await createApp({
        type: "agent",
        agentId: "11111111-1111-4111-8111-111111111111",
        companyId: "company-1",
        source: "agent_key",
      }),
      (baseUrl) => request(baseUrl)
        .get("/api/agents/11111111-1111-4111-8111-111111111111/instructions-bundle"),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentInstructionsService.getBundle).toHaveBeenCalled();
  });

  it("allows agents with suggest grants to read peer instructions bundles", async () => {
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      reason: "allow_explicit_grant",
      explanation: "Allowed by explicit grant agents:suggest-changes.",
      grant: {
        principalType: "agent",
        principalId: "coach-agent",
        permissionKey: "agents:suggest-changes",
        scope: null,
      },
    });
    mockAgentService.getById.mockImplementation(async (id: string) => {
      if (id === "coach-agent") {
        return makeReflectionCoachAgent({ id: "coach-agent" });
      }
      return makeAgent();
    });

    const res = await requestApp(
      await createApp({
        type: "agent",
        agentId: "coach-agent",
        companyId: "company-1",
        source: "agent_key",
      }),
      (baseUrl) => request(baseUrl)
        .get("/api/agents/11111111-1111-4111-8111-111111111111/instructions-bundle/file")
        .query({ path: "AGENTS.md" }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
      action: "agent_config:read",
      resource: {
        type: "agent",
        companyId: "company-1",
        agentId: "11111111-1111-4111-8111-111111111111",
      },
    }));
    expect(mockAgentInstructionsService.readFile).toHaveBeenCalledWith(
      expect.objectContaining({ id: "11111111-1111-4111-8111-111111111111" }),
      "AGENTS.md",
    );
  });

  it("lets only a board user choose the directory of an instructions bundle", async () => {
    mockAccessService.decide.mockResolvedValue({ allowed: true, reason: "allow_grant", explanation: "Granted." });
    mockAgentInstructionsService.updateBundle.mockResolvedValue({ bundle: { mode: "managed" }, adapterConfig: {} });
    const patch = async (actor: Record<string, unknown> | undefined, body: Record<string, unknown>) =>
      requestApp(await createApp(actor), (baseUrl) => request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111/instructions-bundle?companyId=company-1")
        .send(body));
    const agent = { type: "agent", agentId: "agent-caller", companyId: "company-1", source: "agent_key", runId: "run-1" };
    for (const body of [{ mode: "external", rootPath: "/srv/other" }, { mode: "external" }, { rootPath: "/srv/other" }]) {
      const res = await patch(agent, body);
      expect(res.status, JSON.stringify(body)).toBe(403);
      expect(res.body.error).toContain("instructions path or bundle configuration");
    }
    expect(mockAgentInstructionsService.updateBundle).not.toHaveBeenCalled();
    expect((await patch(agent, { entryFile: "AGENTS.md" })).status).toBe(200);
    // What GET shows may be sent back, also when the agent row holds only the path of a file.
    mockAgentInstructionsService.getBundle.mockResolvedValueOnce({ mode: "external", rootPath: "/srv/agent" });
    expect((await patch(agent, { mode: "external", rootPath: "/srv/agent" })).status).toBe(200);
    expect((await patch(undefined, { mode: "external", rootPath: "/srv/other" })).status).toBe(200);
  });

  it("writes a bundle file and persists compatibility config", async () => {
    const res = await requestApp(await createApp(), (baseUrl) => request(baseUrl)
      .put("/api/agents/11111111-1111-4111-8111-111111111111/instructions-bundle/file?companyId=company-1")
      .send({
        path: "AGENTS.md",
        content: "# Updated Agent\n",
        clearLegacyPromptTemplate: true,
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentInstructionsService.writeFile).toHaveBeenCalledWith(
      expect.objectContaining({ id: "11111111-1111-4111-8111-111111111111" }),
      "AGENTS.md",
      "# Updated Agent\n",
      { clearLegacyPromptTemplate: true },
    );
    expect(mockAgentService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        adapterConfig: expect.objectContaining({
          instructionsBundleMode: "managed",
          instructionsRootPath: "/tmp/agent-1",
          instructionsEntryFile: "AGENTS.md",
          instructionsFilePath: "/tmp/agent-1/AGENTS.md",
        }),
      }),
      expect.any(Object),
    );
  });

  // The model id is incidental to what this asserts, so it is the CLI alias
  // rather than a versioned id: PEN-4447 made `claude_local` refuse ids it
  // does not register, and this fixture's previous `claude-sonnet-4` was one
  // (Sonnet 4 is spelled `claude-sonnet-4-0`). An alias cannot age out of the
  // registry the way a versioned id can, so do not "fix" it back to one.
  it("preserves managed instructions config when switching adapters", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...makeAgent(),
      adapterType: "codex_local",
      adapterConfig: {
        instructionsBundleMode: "managed",
        instructionsRootPath: "/tmp/agent-1",
        instructionsEntryFile: "AGENTS.md",
        instructionsFilePath: "/tmp/agent-1/AGENTS.md",
        model: "gpt-5.4",
      },
    });

    const res = await requestApp(await createApp(), (baseUrl) => request(baseUrl)
      .patch("/api/agents/11111111-1111-4111-8111-111111111111?companyId=company-1")
      .send({
        adapterType: "claude_local",
        adapterConfig: {
          model: "sonnet",
        },
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        adapterType: "claude_local",
        adapterConfig: expect.objectContaining({
          model: "sonnet",
          instructionsBundleMode: "managed",
          instructionsRootPath: "/tmp/agent-1",
          instructionsEntryFile: "AGENTS.md",
          instructionsFilePath: "/tmp/agent-1/AGENTS.md",
        }),
      }),
      expect.any(Object),
    );
  });

  it("preserves paperclip skill-sync selections when switching adapters", async () => {
    // Desired skills live inside the per-adapter config under
    // `paperclipSkillSync`, yet they are adapter-agnostic company-level
    // selections. Switching adapter type must not silently wipe them — the
    // server carries them over from the existing config the same way it
    // preserves env/cwd and the instructions bundle.
    mockAgentService.getById.mockResolvedValue({
      ...makeAgent(),
      adapterType: "claude_local",
      adapterConfig: {
        model: "sonnet",
        paperclipSkillSync: { desiredSkills: ["research", "code-review"] },
      },
    });

    const res = await requestApp(await createApp(), (baseUrl) => request(baseUrl)
      .patch("/api/agents/11111111-1111-4111-8111-111111111111?companyId=company-1")
      .send({
        adapterType: "codex_local",
        replaceAdapterConfig: true,
        adapterConfig: {
          model: "gpt-5.4",
        },
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        adapterType: "codex_local",
        adapterConfig: expect.objectContaining({
          model: "gpt-5.4",
          paperclipSkillSync: { desiredSkills: ["research", "code-review"] },
        }),
      }),
      expect.any(Object),
    );
  });

  it("merges same-adapter config patches so instructions metadata is not dropped", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...makeAgent(),
      adapterType: "codex_local",
      adapterConfig: {
        instructionsBundleMode: "managed",
        instructionsRootPath: "/tmp/agent-1",
        instructionsEntryFile: "AGENTS.md",
        instructionsFilePath: "/tmp/agent-1/AGENTS.md",
        model: "gpt-5.4",
      },
    });

    const res = await requestApp(await createApp(), (baseUrl) => request(baseUrl)
      .patch("/api/agents/11111111-1111-4111-8111-111111111111?companyId=company-1")
      .send({
        adapterConfig: {
          command: "codex --profile engineer",
        },
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        adapterConfig: expect.objectContaining({
          command: "codex --profile engineer",
          model: "gpt-5.4",
          instructionsBundleMode: "managed",
          instructionsRootPath: "/tmp/agent-1",
          instructionsEntryFile: "AGENTS.md",
          instructionsFilePath: "/tmp/agent-1/AGENTS.md",
        }),
      }),
      expect.any(Object),
    );
  });

  it("replaces adapter config when replaceAdapterConfig is true", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...makeAgent(),
      adapterType: "codex_local",
      adapterConfig: {
        instructionsBundleMode: "managed",
        instructionsRootPath: "/tmp/agent-1",
        instructionsEntryFile: "AGENTS.md",
        instructionsFilePath: "/tmp/agent-1/AGENTS.md",
        model: "gpt-5.4",
      },
    });

    const res = await requestApp(await createApp(), (baseUrl) => request(baseUrl)
      .patch("/api/agents/11111111-1111-4111-8111-111111111111?companyId=company-1")
      .send({
        replaceAdapterConfig: true,
        adapterConfig: {
          command: "codex --profile engineer",
        },
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.adapterConfig).toMatchObject({
      command: "codex --profile engineer",
    });
    expect(res.body.adapterConfig.instructionsBundleMode).toBeUndefined();
    expect(res.body.adapterConfig.instructionsRootPath).toBeUndefined();
    expect(res.body.adapterConfig.instructionsEntryFile).toBeUndefined();
    expect(res.body.adapterConfig.instructionsFilePath).toBeUndefined();
  });

  // BLO-32332. The agent-actor instructions guard tested presence, not a diff,
  // and `PATCH /agents/:id` runs it against the config it will persist — which
  // shallow-merges onto the stored one to preserve exactly these keys. So every
  // bundle-managed agent re-introduced all four keys into the guard and no
  // agent-authored adapterConfig write of any shape could pass. Both directions
  // are pinned here: a 200-only test would also pass on a deleted guard.
  describe("agent-authenticated adapterConfig writes", () => {
    const bundleManagedConfig = {
      // `external`, and root/entry exactly dirname/basename of the file path,
      // so the real sync below is a no-op on this fixture. A `managed` mode on
      // a /tmp path would be internally inconsistent and the sync would rewrite
      // it, which is a fixture artifact rather than anything under test.
      instructionsBundleMode: "external",
      instructionsRootPath: "/tmp/agent-1",
      instructionsEntryFile: "AGENTS.md",
      instructionsFilePath: "/tmp/agent-1/AGENTS.md",
      model: "gpt-5.4",
    };

    function agentActor() {
      return {
        type: "agent",
        agentId: "11111111-1111-4111-8111-111111111111",
        companyId: "company-1",
        runId: "run-1",
      };
    }

    beforeEach(async () => {
      // The rest of this file stubs the sync to identity, which would make the
      // preservation assertions below a claim about the mock: in production the
      // persisted value is the sync's *output*, and the sync is the step that
      // re-derives these keys from `instructionsFilePath` + `cwd`. Run the real
      // one here so the claim is load-bearing (it is pure, `(agent, config)`).
      const { syncInstructionsBundleConfigFromFilePath } = await import("../services/agent-instructions.js");
      mockSyncInstructionsBundleConfigFromFilePath.mockImplementation(syncInstructionsBundleConfigFromFilePath);
      mockAgentService.getById.mockResolvedValue({
        ...makeAgent(),
        adapterType: "codex_local",
        adapterConfig: bundleManagedConfig,
      });
    });

    it("allows a write naming no instructions key and preserves the stored ones", async () => {
      const res = await requestApp(await createApp(agentActor()), (baseUrl) => request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111?companyId=company-1")
        .send({
          adapterConfig: {
            paperclipSkillSync: { desiredSkills: ["paperclipai/paperclip/evidence-before-in-review"] },
          },
        }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const persisted = mockAgentService.update.mock.calls.at(-1)?.[1].adapterConfig as Record<string, unknown>;
      expect(persisted.instructionsBundleMode).toBe("external");
      expect(persisted.instructionsRootPath).toBe("/tmp/agent-1");
      expect(persisted.instructionsEntryFile).toBe("AGENTS.md");
      expect(persisted.instructionsFilePath).toBe("/tmp/agent-1/AGENTS.md");
      expect(persisted.paperclipSkillSync).toEqual({
        desiredSkills: ["paperclipai/paperclip/evidence-before-in-review"],
      });
    });

    it("allows an unchanged instructions key echoed back by a read-modify-write", async () => {
      const res = await requestApp(await createApp(agentActor()), (baseUrl) => request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111?companyId=company-1")
        .send({
          adapterConfig: {
            instructionsRootPath: "/tmp/agent-1",
            model: "gpt-5.5",
          },
        }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
    });

    it("still refuses an instructions key whose value differs from stored", async () => {
      const res = await requestApp(await createApp(agentActor()), (baseUrl) => request(baseUrl)
        .patch("/api/agents/11111111-1111-4111-8111-111111111111?companyId=company-1")
        .send({
          adapterConfig: {
            instructionsRootPath: "/tmp/somewhere-else",
          },
        }));

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toContain("adapterConfig.instructionsRootPath");
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    // `cwd` is not an instructions key, but the sync resolves a legacy relative
    // `instructionsFilePath` against it, so a write that names only `cwd` would
    // relocate the whole bundle. Agents may not change `cwd` at all.
    describe("with a legacy relative instructionsFilePath", () => {
      const relativeConfig = {
        instructionsBundleMode: "external",
        instructionsRootPath: "/tmp/agent-1",
        instructionsEntryFile: "AGENTS.md",
        instructionsFilePath: "AGENTS.md",
        cwd: "/tmp/agent-1",
        model: "gpt-5.4",
      };

      beforeEach(() => {
        mockAgentService.getById.mockResolvedValue({
          ...makeAgent(),
          adapterType: "codex_local",
          adapterConfig: relativeConfig,
        });
      });

      it("refuses a cwd-only write that would relocate the bundle", async () => {
        const res = await requestApp(await createApp(agentActor()), (baseUrl) => request(baseUrl)
          .patch("/api/agents/11111111-1111-4111-8111-111111111111?companyId=company-1")
          .send({ adapterConfig: { cwd: "/tmp/attacker" } }));

        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(res.body.error).toContain("adapterConfig.cwd");
        expect(mockAgentService.update).not.toHaveBeenCalled();
      });

      it("still allows an unrelated write that leaves cwd alone", async () => {
        const res = await requestApp(await createApp(agentActor()), (baseUrl) => request(baseUrl)
          .patch("/api/agents/11111111-1111-4111-8111-111111111111?companyId=company-1")
          .send({ adapterConfig: { model: "gpt-5.5" } }));

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const persisted = mockAgentService.update.mock.calls.at(-1)?.[1].adapterConfig as Record<string, unknown>;
        expect(persisted.instructionsRootPath).toBe("/tmp/agent-1");
        expect(persisted.instructionsEntryFile).toBe("AGENTS.md");
      });

      // The post-sync guard's baseline argument syncs the *stored* config, and
      // argument evaluation precedes the guard's own actor early return. With
      // no stored `cwd` that sync throws 422, so evaluating it for every actor
      // refused the board write that repairs the state by supplying `cwd` —
      // the one operation that fixes it. `svc.create`/hire persist this shape
      // with no sync and no absolute-path validation, so it is reachable.
      it("lets a board actor supply a missing cwd when the stored config has none", async () => {
        mockAgentService.getById.mockResolvedValue({
          ...makeAgent(),
          adapterType: "codex_local",
          adapterConfig: {
            instructionsBundleMode: "external",
            instructionsRootPath: "/tmp/agent-1",
            instructionsEntryFile: "AGENTS.md",
            instructionsFilePath: "AGENTS.md",
            model: "gpt-5.4",
          },
        });

        const res = await requestApp(await createApp(), (baseUrl) => request(baseUrl)
          .patch("/api/agents/11111111-1111-4111-8111-111111111111?companyId=company-1")
          .send({ adapterConfig: { cwd: "/tmp/agent-1" } }));

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const persisted = mockAgentService.update.mock.calls.at(-1)?.[1].adapterConfig as Record<string, unknown>;
        expect(persisted.instructionsRootPath).toBe("/tmp/agent-1");
        expect(persisted.instructionsEntryFile).toBe("AGENTS.md");
      });
    });
  });
});
