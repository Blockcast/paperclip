import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentRoutes,
  restoreRedactedAgentMetadata,
  stripRedactedEnvBindingsFromAdapterConfig,
} from "../routes/agents.js";
import { containAgentMetadata } from "../agent-redaction.js";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { errorHandler } from "../middleware/index.js";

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
  adapterType: "claude_local",
  adapterConfig: {
    cwd: "/workspace",
    mcpServers: {
      gbrain: {
        type: "http",
        url: "http://gbrain-mcp-admin.paperclip.svc.cluster.local:3130/mcp",
        headers: {
          Authorization: "Bearer gbrain_at_secret_12345",
          "x-safe-routing-header": "paperclip",
        },
      },
      // PEN-2747: the three shapes that carried a credential straight past the
      // key-name denylist. They live on the SHARED fixture on purpose, so every
      // `expectNoPlaintextSecrets` case below sweeps them rather than only the
      // one route someone remembered to write a bespoke test for — the original
      // `gbrain` entry is credential-free, which is exactly why a test asserting
      // its `url` unmasked read as correct for so long.
      k8s_admin: {
        type: "http",
        url: "https://svcacct:k8s_userinfo_secret_24680@k8s-mcp-admin.internal:3130/mcp",
      },
      k8s_query: {
        type: "http",
        url: "https://k8s-mcp.internal/mcp?token=k8s_query_secret_13579",
        headers: { "X-Tenant-Signature": "tenant_sig_secret_97531" },
      },
      stdio_local: {
        command: "npx",
        args: ["-y", "some-mcp-server", "--api-key", "stdio_args_secret_86420"],
      },
    },
    env: {
      OPENAI_API_KEY: "sk-secret-key-12345",
      ANTHROPIC_API_KEY: "sk-ant-secret-67890",
      DATABASE_URL: "postgres://user:pass@host/db",
      PAPERCLIP_API_URL: "http://localhost:3100",
    },
  },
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
  update: vi.fn(),
  updatePermissions: vi.fn(),
  getChainOfCommand: vi.fn(),
  resolveByReference: vi.fn(),
  orgForCompany: vi.fn(),
  listConfigRevisions: vi.fn(),
  getConfigRevision: vi.fn(),
  rollbackConfigRevision: vi.fn(),
  activeAdapterOverride: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  terminate: vi.fn(),
  remove: vi.fn(),
  listKeys: vi.fn(),
  createApiKey: vi.fn(),
  revokeKey: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  hasPermission: vi.fn(),
  decide: vi.fn(),
  getMembership: vi.fn(),
  ensureMembership: vi.fn(),
  listPrincipalGrants: vi.fn(),
  setPrincipalPermission: vi.fn(),
}));

const mockApprovalService = vi.hoisted(() => ({
  create: vi.fn(),
  getById: vi.fn(),
  findOpenHireApprovalForAgent: vi.fn(),
  reject: vi.fn(),
}));

const mockBudgetService = vi.hoisted(() => ({
  upsertPolicy: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  listTaskSessions: vi.fn(),
  resetRuntimeSession: vi.fn(),
  cancelActiveForAgent: vi.fn(),
  cancelInvocationsForAgents: vi.fn(),
}));

const mockIssueApprovalService = vi.hoisted(() => ({
  linkManyForApproval: vi.fn(),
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

const mockBuiltInAgentService = vi.hoisted(() => ({
  ensureCompanyDefaultAgentGrants: vi.fn(),
}));

const mockWorkspaceOperationService = vi.hoisted(() => ({}));
const mockLogActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  agentService: () => mockAgentService,
  agentInstructionsService: () => mockAgentInstructionsService,
  accessService: () => mockAccessService,
  approvalService: () => mockApprovalService,
  // Only reached on the direct-create path, which no test drove to a 2xx until
  // PEN-3726 needed to assert what that path persists. Unmocked it throws, which
  // is why the pre-existing create test could only ever assert its 403.
  builtInAgentService: () => mockBuiltInAgentService,
  companySkillService: () => mockCompanySkillService,
  budgetService: () => mockBudgetService,
  heartbeatService: () => mockHeartbeatService,
  issueApprovalService: () => mockIssueApprovalService,
  issueService: () => ({}),
  logActivity: mockLogActivity,
  secretService: () => mockSecretService,
  syncInstructionsBundleConfigFromFilePath: vi.fn((_agent, config) => config),
  workspaceOperationService: () => mockWorkspaceOperationService,
}));

function createDbStub(requireBoardApprovalForNewAgents = false) {
  const rows = [{
    id: companyId,
    name: "Paperclip",
    requireBoardApprovalForNewAgents,
  }];
  return {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        // A real thenable: `await db.select()...where()` must resolve. A mock
        // that merely *returns* a promise from `then` never calls the awaiting
        // continuation, so the request hangs instead of failing.
        where: vi.fn().mockReturnValue({
          then: (resolve: (value: unknown) => unknown) => Promise.resolve(resolve(rows)),
        }),
      }),
    }),
  };
}

function createApp(actor: Record<string, unknown>, requireBoardApprovalForNewAgents = false) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", agentRoutes(createDbStub(requireBoardApprovalForNewAgents) as any));
  app.use(errorHandler);
  return app;
}

const boardActor = {
  type: "board",
  userId: "board-user",
  source: "local_implicit",
  isInstanceAdmin: true,
  companyIds: [companyId],
};

const nonAdminBoardActor = {
  type: "board",
  userId: "board-user-2",
  source: "web",
  isInstanceAdmin: false,
  companyIds: [companyId],
};

const agentActor = {
  type: "agent",
  agentId,
  companyId,
  companyIds: [companyId],
};

describe("agent secret redaction in API responses", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAgentService.getById.mockResolvedValue(baseAgent);
    mockAgentService.list.mockResolvedValue([baseAgent]);
    mockAgentService.getChainOfCommand.mockResolvedValue([]);
    mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: baseAgent });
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
    mockAccessService.canUser.mockResolvedValue(true);
    mockAccessService.decide.mockResolvedValue({ allowed: true });
    mockCompanySkillService.listRuntimeSkillEntries.mockResolvedValue([]);
    mockSecretService.normalizeAdapterConfigForPersistence.mockImplementation(async (_companyId, config) => config);
    mockSecretService.resolveAdapterConfigForRuntime.mockImplementation(async (_companyId, config) => ({ config }));
    mockLogActivity.mockResolvedValue(undefined);
  });

  it("GET /companies/:companyId/agents redacts env values for board users", async () => {
    const app = createApp(boardActor);
    const res = await request(app).get(`/api/companies/${companyId}/agents`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    const agent = res.body[0];
    expect(agent.adapterConfig.cwd).toBe("/workspace");
    expect(agent.adapterConfig.env).toEqual({
      OPENAI_API_KEY: "***",
      ANTHROPIC_API_KEY: "***",
      DATABASE_URL: "***",
      PAPERCLIP_API_URL: "***",
    });
  });

  it("GET /agents/me redacts env values", async () => {
    const app = createApp(agentActor);
    const res = await request(app).get("/api/agents/me");

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig.env).toEqual({
      OPENAI_API_KEY: "***",
      ANTHROPIC_API_KEY: "***",
      DATABASE_URL: "***",
      PAPERCLIP_API_URL: "***",
    });
  });

  it("GET /agents/me redacts nested MCP authorization headers", async () => {
    const app = createApp(agentActor);
    const res = await request(app).get("/api/agents/me");

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig.mcpServers.gbrain).toEqual({
      type: "http",
      // Credential-free, so it must round-trip byte-identical: the fix masks
      // the credential component of a URL, never the whole URL. Knowing which
      // upstream an agent is pointed at is the diagnostic value this read path
      // exists for.
      url: "http://gbrain-mcp-admin.paperclip.svc.cluster.local:3130/mcp",
      headers: {
        Authorization: "***REDACTED***",
        // PEN-2747: headers are now masked allowlist-style, the way the
        // variable map already was. `Authorization` had been masked only
        // incidentally (the "auth" Tier-1 stem), so every differently-spelled
        // credential header went out in the clear. A denylist over header
        // names has no bounded vocabulary to enumerate, so anything outside a
        // short content-negotiation exemption list masks -- including this
        // benign routing header. Over-masking a response is recoverable;
        // `restoreRedactedAdapterValue` puts the stored value back if a caller
        // PATCHes the redacted config in.
        "x-safe-routing-header": "***REDACTED***",
      },
    });
  });

  // PEN-2747. Each case below is a route around the key-name denylist that
  // `redactAgentConfigPayload` used to fail open on. `adapterConfig.mcpServers`
  // is where an agent's k8s MCP upstream is swapped for a privileged `ns-rw` or
  // `admin` tier, so a credential surfacing here is a privilege-escalation
  // shape, not a hygiene one.
  it("GET /agents/me masks the credential in a userinfo URL but keeps the upstream readable", async () => {
    const app = createApp(agentActor);
    const res = await request(app).get("/api/agents/me");

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig.mcpServers.k8s_admin.url).toBe(
      "https://svcacct:***REDACTED***@k8s-mcp-admin.internal:3130/mcp",
    );
  });

  it("GET /agents/me masks a query-borne credential but keeps the upstream readable", async () => {
    const app = createApp(agentActor);
    const res = await request(app).get("/api/agents/me");

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig.mcpServers.k8s_query.url).toBe(
      "https://k8s-mcp.internal/mcp?token=***REDACTED***",
    );
  });

  it("GET /agents/me masks a credential header that is not spelled Authorization", async () => {
    const app = createApp(agentActor);
    const res = await request(app).get("/api/agents/me");

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig.mcpServers.k8s_query.headers).toEqual({
      "X-Tenant-Signature": "***REDACTED***",
    });
  });

  it("GET /agents/me masks a secret passed through mcpServers args", async () => {
    const app = createApp(agentActor);
    const res = await request(app).get("/api/agents/me");

    expect(res.status).toBe(200);
    // The flag name survives so the config stays diagnosable; only the value
    // it introduces is masked.
    expect(res.body.adapterConfig.mcpServers.stdio_local.args).toEqual([
      "-y",
      "some-mcp-server",
      "--api-key",
      "***REDACTED***",
    ]);
  });

  it("GET /agents/:id redacts env values", async () => {
    const app = createApp(boardActor);
    const res = await request(app).get(`/api/agents/${agentId}`);

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig.env).toEqual({
      OPENAI_API_KEY: "***",
      ANTHROPIC_API_KEY: "***",
      DATABASE_URL: "***",
      PAPERCLIP_API_URL: "***",
    });
  });

  it("preserves non-env adapterConfig fields", async () => {
    const app = createApp(boardActor);
    const res = await request(app).get(`/api/companies/${companyId}/agents`);

    expect(res.status).toBe(200);
    expect(res.body[0].adapterConfig.cwd).toBe("/workspace");
  });

  it("GET /companies/:companyId/agents redacts env values for non-admin board users", async () => {
    mockAccessService.canUser.mockResolvedValue(false);
    const app = createApp(nonAdminBoardActor);
    const res = await request(app).get(`/api/companies/${companyId}/agents`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    const agent = res.body[0];
    expect(agent.adapterConfig.cwd).toBe("/workspace");
    expect(agent.adapterConfig.env).toEqual({
      OPENAI_API_KEY: "***",
      ANTHROPIC_API_KEY: "***",
      DATABASE_URL: "***",
      PAPERCLIP_API_URL: "***",
    });
  });

  it("redacts sensitive runtimeConfig values", async () => {
    mockAgentService.list.mockResolvedValue([{
      ...baseAgent,
      runtimeConfig: { auth_token: "tok_secret_abc123", mode: "production" },
    }]);

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/companies/${companyId}/agents`);

    expect(res.status).toBe(200);
    const agent = res.body[0];
    expect(agent.runtimeConfig.auth_token).toBe("***REDACTED***");
    expect(agent.runtimeConfig.mode).toBe("production");
  });

  it("handles agents with no env in adapterConfig", async () => {
    mockAgentService.list.mockResolvedValue([{
      ...baseAgent,
      adapterConfig: {
        cwd: "/workspace",
        mcpServers: {
          gbrain: { headers: { Authorization: "Bearer nested-secret" } },
        },
      },
    }]);

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/companies/${companyId}/agents`);

    expect(res.status).toBe(200);
    expect(res.body[0].adapterConfig).toEqual({
      cwd: "/workspace",
      mcpServers: {
        gbrain: { headers: { Authorization: "***REDACTED***" } },
      },
    });
  });
});

// BLO-18969 (2026-07-30): the redaction above was applied only on the read
// paths. Every mutating route returned the agent row verbatim, so a budget-only
// `PATCH /api/agents/:id` handed the caller the agent's entire credential set —
// plaintext env bindings plus `Bearer …` in mcpServers headers. Those responses
// land in agent transcripts and run logs, which are read far more widely than
// the secret store. A CEO cap-adjustment pass harvested ~9 credential
// categories, including a wallet private key, from 12 such patches.
describe("agent secret redaction on mutating responses", () => {
  const SECRET_STRINGS = [
    "sk-secret-key-12345",
    "sk-ant-secret-67890",
    "postgres://user:pass@host/db",
    "gbrain_at_secret_12345",
    // PEN-2747. Every one of these is credential material that a key-name
    // denylist waves through: userinfo and query components of a URL, a
    // credential header that is not spelled `Authorization`, and a secret
    // passed as an `args` element (the spelling real MCP stdio configs use --
    // `argv` and `commandArgs` were masked, `args` was not).
    "k8s_userinfo_secret_24680",
    "k8s_query_secret_13579",
    "tenant_sig_secret_97531",
    "stdio_args_secret_86420",
  ];

  function expectNoPlaintextSecrets(body: unknown) {
    const serialized = JSON.stringify(body);
    for (const secret of SECRET_STRINGS) {
      expect(serialized).not.toContain(secret);
    }
    // The shapes that carry them, per the BLO-18969 acceptance criteria.
    expect(serialized).not.toContain("Bearer ");
    expect(serialized).not.toMatch(/"type":"plain","value":"(?!\*\*\*)/);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    // `clearAllMocks` clears calls but KEEPS implementations, so a fixture set
    // inside a helper outlives the test that needed it. `hire()` is the only
    // setter of these two in this block, and `mockApprovalService.create` has
    // no other setter in the file — so reset them rather than seeding a value:
    // a test added later that reaches a create path should fail loudly on an
    // unset mock instead of silently inheriting a hire-shaped row.
    mockAgentService.create.mockReset();
    mockApprovalService.create.mockReset();
    mockAgentService.getById.mockResolvedValue(baseAgent);
    mockAgentService.update.mockResolvedValue(baseAgent);
    mockAgentService.updatePermissions.mockResolvedValue(baseAgent);
    mockAgentService.pause.mockResolvedValue({ ...baseAgent, status: "paused" });
    mockAgentService.resume.mockResolvedValue({ ...baseAgent, status: "idle" });
    mockAgentService.terminate.mockResolvedValue({ ...baseAgent, status: "terminated" });
    mockAgentService.rollbackConfigRevision.mockResolvedValue(baseAgent);
    mockAgentService.getChainOfCommand.mockResolvedValue([]);
    mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: baseAgent });
    mockAccessService.getMembership.mockResolvedValue(null);
    mockAccessService.listPrincipalGrants.mockResolvedValue([]);
    mockAccessService.canUser.mockResolvedValue(true);
    mockAccessService.decide.mockResolvedValue({ allowed: true });
    mockApprovalService.findOpenHireApprovalForAgent.mockResolvedValue(null);
    mockHeartbeatService.cancelActiveForAgent.mockResolvedValue(undefined);
    mockHeartbeatService.cancelInvocationsForAgents.mockResolvedValue({
      agentIds: [agentId],
      runsCancelled: 0,
      wakeupsCancelled: 0,
    });
    mockCompanySkillService.listRuntimeSkillEntries.mockResolvedValue([]);
    mockBuiltInAgentService.ensureCompanyDefaultAgentGrants.mockResolvedValue(undefined);
    mockSecretService.normalizeAdapterConfigForPersistence.mockImplementation(async (_companyId, config) => config);
    mockSecretService.resolveAdapterConfigForRuntime.mockImplementation(async (_companyId, config) => ({ config }));
    mockLogActivity.mockResolvedValue(undefined);
  });

  // The write side of the containment this PR adds on the read side. Masking
  // `metadata` on GET gave it the read-modify-write hazard `adapterConfig` has
  // been guarded against since BLO-5xxx; this pins the PATCH wiring, which a
  // unit test of `restoreRedactedAgentMetadata` alone would not notice missing.
  it("PATCH /agents/:id does not persist a round-tripped metadata sentinel over the stored value", async () => {
    const storedMetadata = {
      paperclipBuiltInAgent: "cto",
      token: { type: "plain", value: "metadata-patch-secret-24681357" },
    };
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, metadata: storedMetadata });
    mockAgentService.update.mockResolvedValue({ ...baseAgent, metadata: storedMetadata });

    // Exactly what a client gets back from GET, fed straight back in.
    const roundTripped = containAgentMetadata(storedMetadata);
    expect(JSON.stringify(roundTripped)).toContain(REDACTED_EVENT_VALUE);

    const app = createApp(boardActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}`)
      .send({ metadata: roundTripped });

    expect(res.status).toBe(200);
    const persisted = mockAgentService.update.mock.calls[0]?.[1] as { metadata?: unknown };
    expect(persisted.metadata).toEqual(storedMetadata);
    expect(JSON.stringify(persisted.metadata)).not.toContain(REDACTED_EVENT_VALUE);
  });

  // The same guard on the two CREATE paths. `stripRedactedEnvBindingsFromAdapterConfig`
  // is applied at four call sites; the `metadata` analogue initially reached only
  // the PATCH one, so the column was guarded on write via PATCH and unguarded via
  // POST. These pin the remaining two.
  //
  // A create has no prior value, so the helper SCRUBS rather than restores: the
  // masked key is dropped. Asserting the key is absent (not merely "not equal to
  // the sentinel") is the point — persisting `{type:"plain",value:"***REDACTED***"}`
  // as a real credential is the failure, and a junk value that merely differs from
  // the stored one would still satisfy a weaker assertion.
  const CLONED_SECRET = "metadata-create-clone-secret-97531864";

  it("POST /companies/:companyId/agents drops a round-tripped metadata sentinel instead of storing it", async () => {
    // The clone-an-agent flow: read an existing agent, paste its (masked)
    // metadata into a create. Fed from the read path's own output so the
    // fixture cannot rot into a hand-written literal.
    const masked = containAgentMetadata({
      paperclipBuiltInAgent: "cto",
      token: { type: "plain", value: CLONED_SECRET },
    });
    expect(JSON.stringify(masked)).toContain(REDACTED_EVENT_VALUE);

    mockAgentService.create.mockResolvedValue({
      ...baseAgent,
      adapterConfig: { ...baseAgent.adapterConfig, instructionsRootPath: "/workspace/instructions" },
    });

    const res = await request(createApp(boardActor))
      .post(`/api/companies/${companyId}/agents`)
      .send({ name: "Clone", role: "engineer", adapterType: "claude_local", metadata: masked });

    expect(res.status).toBe(201);
    const persisted = mockAgentService.create.mock.calls[0]?.[1] as { metadata?: Record<string, unknown> };
    expect(persisted.metadata).toEqual({ paperclipBuiltInAgent: "cto" });
    expect(persisted.metadata).not.toHaveProperty("token");
    expect(JSON.stringify(persisted.metadata)).not.toContain(REDACTED_EVENT_VALUE);
  });

  it("POST /companies/:companyId/agent-hires drops the sentinel from BOTH the agent row and the approval payload", async () => {
    // The hire path persists `metadata` twice: once via `svc.create`, and again
    // in the approval snapshot, which `activatePendingApproval` replays verbatim
    // over the agent row. Scrubbing before `normalizedHireInput` is built is what
    // makes the single pass cover both — a guard placed at `svc.create` alone
    // would leave the sentinel to land on approval instead.
    const masked = containAgentMetadata({
      paperclipBuiltInAgent: "cto",
      token: { type: "plain", value: CLONED_SECRET },
    });
    expect(JSON.stringify(masked)).toContain(REDACTED_EVENT_VALUE);

    mockAgentService.create.mockResolvedValue({
      ...baseAgent,
      adapterConfig: { ...baseAgent.adapterConfig, instructionsRootPath: "/workspace/instructions" },
      metadata: null,
    });
    mockApprovalService.create.mockImplementation(async (_companyId: string, row: unknown) => ({
      id: "55555555-5555-4555-8555-555555555555",
      status: "pending",
      ...(row as Record<string, unknown>),
    }));

    const res = await request(createApp(boardActor, true))
      .post(`/api/companies/${companyId}/agent-hires`)
      .send({ name: "Hire", role: "engineer", adapterType: "claude_local", metadata: masked });

    expect(res.status).toBe(201);

    const persisted = mockAgentService.create.mock.calls[0]?.[1] as { metadata?: Record<string, unknown> };
    expect(persisted.metadata).toEqual({ paperclipBuiltInAgent: "cto" });
    expect(persisted.metadata).not.toHaveProperty("token");

    const approvalPayload = (
      mockApprovalService.create.mock.calls[0]?.[1] as { payload?: { metadata?: Record<string, unknown> } }
    )?.payload;
    expect(approvalPayload?.metadata).not.toHaveProperty("token");
    expect(JSON.stringify(approvalPayload?.metadata)).not.toContain(REDACTED_EVENT_VALUE);
  });

  // The negative control for the two cases above, and the branch none of them
  // reaches. `restoreRedactedAgentMetadata` scrubs only when a sentinel is
  // actually present — `containsRedactedAdapterValue` short-circuits and returns
  // `incoming` untouched otherwise — and that short-circuit is the only thing
  // standing between a create and "no prior value, therefore drop everything".
  // Every assertion above drives a MASKED payload, so a future change that
  // scrubbed unconditionally would keep this whole file green while silently
  // dropping a legitimate credential on every create. Pin the other side: a real
  // value, under a key the redactor would have masked on the way out, reaches the
  // column byte-for-byte. The short-circuit is shared by all four call sites, so
  // one case covers the branch for each.
  it("POST /companies/:companyId/agents persists a genuine metadata credential unchanged", async () => {
    const realMetadata = {
      paperclipBuiltInAgent: "cto",
      // Tier-1 key names, deliberately: these are exactly the keys that come back
      // masked from a read, so they are the ones an over-eager scrub would eat.
      token: { type: "plain", value: "metadata-create-real-secret-24681357" },
      nested: { apiKey: "metadata-create-real-nested-86420975" },
    };
    expect(JSON.stringify(realMetadata)).not.toContain(REDACTED_EVENT_VALUE);

    mockAgentService.create.mockResolvedValue({
      ...baseAgent,
      adapterConfig: { ...baseAgent.adapterConfig, instructionsRootPath: "/workspace/instructions" },
    });

    const res = await request(createApp(boardActor))
      .post(`/api/companies/${companyId}/agents`)
      .send({ name: "Real", role: "engineer", adapterType: "claude_local", metadata: realMetadata });

    expect(res.status).toBe(201);
    const persisted = mockAgentService.create.mock.calls[0]?.[1] as { metadata?: Record<string, unknown> };
    expect(persisted.metadata).toEqual(realMetadata);
  });

  // The reported case: a patch that touches no credential field at all.
  it("PATCH /agents/:id redacts secrets on a patch touching no credential field", async () => {
    mockAgentService.update.mockResolvedValue({ ...baseAgent, spentMonthlyCents: 123_456 });

    const app = createApp(boardActor);
    const res = await request(app).patch(`/api/agents/${agentId}`).send({ spentMonthlyCents: 123_456 });

    expect(res.status).toBe(200);
    // The patch itself still has to work.
    expect(res.body.spentMonthlyCents).toBe(123_456);
    expect(res.body.adapterConfig.env).toEqual({
      OPENAI_API_KEY: "***",
      ANTHROPIC_API_KEY: "***",
      DATABASE_URL: "***",
      PAPERCLIP_API_URL: "***",
    });
    expect(res.body.adapterConfig.mcpServers.gbrain.headers.Authorization).toBe("***REDACTED***");
    expectNoPlaintextSecrets(res.body);
  });

  it("PATCH /agents/:id/permissions redacts secrets", async () => {
    const app = createApp(boardActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}/permissions`)
      .send({ canCreateAgents: true, canAssignTasks: false });

    expect(res.status).toBe(200);
    expectNoPlaintextSecrets(res.body);
  });

  for (const route of ["pause", "resume", "terminate"] as const) {
    it(`POST /agents/:id/${route} redacts secrets`, async () => {
      const app = createApp(boardActor);
      const res = await request(app).post(`/api/agents/${agentId}/${route}`).send({});

      // Assert the success path explicitly — an early 4xx would let this pass
      // vacuously and hide a live leak.
      expect(res.status).toBe(200);
      expectNoPlaintextSecrets(res.body);
    });
  }

  it.each([
    ["an apply with no record", { revision: { id: "r1" }, record: null }, 200],
    ["an apply with a record", { revision: { id: "r1" }, record: {} }, 409],
    ["no override", null, 409],
  ])("POST /agents/:id/adapter-override/retire with %s answers %i", async (_name, active, status) => {
    mockAgentService.activeAdapterOverride.mockResolvedValue(active);
    mockAgentService.update.mockClear();
    const res = await request(createApp(boardActor)).post(`/api/agents/${agentId}/adapter-override/retire`);

    expect(res.status).toBe(status);
    expect(mockAgentService.update).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });

  it("POST /agents/:id/config-revisions/:revisionId/rollback redacts secrets", async () => {
    const app = createApp(boardActor);
    const res = await request(app)
      .post(`/api/agents/${agentId}/config-revisions/33333333-3333-4333-8333-333333333333/rollback`)
      .send({});

    expect(res.status).toBe(200);
    expectNoPlaintextSecrets(res.body);
  });

  // `redactRevisionSnapshot` spread the stored snapshot and then overrode three
  // named fields — `adapterConfig`, `runtimeConfig`, `metadata`. That list is
  // complete for `buildConfigSnapshot`'s current shape, so the surface does not
  // leak today; it leaks the moment a config-bearing field is added to the
  // snapshot and this list is not extended in the same commit. Doors #12 and
  // #13 on PEN-2370 were both exactly that drift (`workspaceRuntime` added to a
  // projection whose withholding list nobody revisited), so the class is pinned
  // here rather than the three spellings.
  //
  // The revisions are also the one config surface stored *pre-redaction* by a
  // name-based sanitizer, which is why an ordinary-keyed value reaches the row.
  const SNAPSHOT_DRIFT_SECRET = "revision-snapshot-secret-under-an-ordinary-key";
  const revisionId = "33333333-3333-4333-8333-333333333333";

  function snapshotWithUnnamedConfigField() {
    return {
      name: "Builder",
      role: "engineer",
      // `title` and `icon` are the two other string-valued fields
      // `buildConfigSnapshot` emits. They are pinned as READABLE below because
      // passing the whole record to `sanitizeRecord` subjects the snapshot's top
      // level to every gate in it — not just `classifyKeyTier` but the
      // `env`/`headers` special cases, `^args$`, and the dotted-value rule — so
      // an over-redaction here would blank the revision diff in the UI.
      // (Boundary, stated so it is not mistaken for a guarantee: a *dotted*
      // three-segment value in one of these fields would be blanked by the
      // dotted-value rule. No caller produces one; this pins the realistic
      // shape, not every possible string.)
      title: "Staff Engineer",
      icon: "wrench",
      adapterType: "claude_local",
      adapterConfig: { env: { FOO: { type: "plain", value: SNAPSHOT_DRIFT_SECRET } } },
      runtimeConfig: {},
      metadata: null,
      // Stands in for any field a future `buildConfigSnapshot` adds. It is not
      // in the override list, so the spread used to carry it out verbatim.
      sidecarConfig: { env: { BAR: { type: "plain", value: SNAPSHOT_DRIFT_SECRET } } },
    };
  }

  function revisionRow() {
    return {
      id: revisionId,
      agentId,
      companyId,
      source: "patch",
      changedKeys: ["adapterConfig"],
      beforeConfig: snapshotWithUnnamedConfigField(),
      afterConfig: snapshotWithUnnamedConfigField(),
    };
  }

  it("GET /agents/:id/config-revisions/:revisionId contains a snapshot field the override list does not name", async () => {
    mockAgentService.getConfigRevision.mockResolvedValue(revisionRow());

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/agents/${agentId}/config-revisions/${revisionId}`);

    // Assert the success path explicitly — a 403/404 would pass every negative
    // assertion below vacuously.
    expect(res.status).toBe(200);
    // The named field still works, so a regression here is not what fails.
    expect(res.body.afterConfig.adapterConfig.env.FOO).toEqual({
      type: "plain",
      value: "***REDACTED***",
    });
    // The unnamed one is the point.
    expect(res.body.afterConfig.sidecarConfig.env.BAR).toEqual({
      type: "plain",
      value: "***REDACTED***",
    });
    expect(res.body.beforeConfig.sidecarConfig.env.BAR).toEqual({
      type: "plain",
      value: "***REDACTED***",
    });
    // Non-credential snapshot fields stay readable — containment must not turn
    // the revision diff into an unreadable wall of sentinels.
    expect(res.body.afterConfig.name).toBe("Builder");
    expect(res.body.afterConfig.role).toBe("engineer");
    expect(res.body.afterConfig.title).toBe("Staff Engineer");
    expect(res.body.afterConfig.icon).toBe("wrench");
    expect(res.body.afterConfig.adapterType).toBe("claude_local");
    // The response-shape contract the three overrides used to guarantee.
    expect(res.body.afterConfig.runtimeConfig).toEqual({});
    expect(res.body.afterConfig.metadata).toBeNull();
    expect(JSON.stringify(res.body)).not.toContain(SNAPSHOT_DRIFT_SECRET);
    expectNoPlaintextSecrets(res.body);
  });

  it("GET /agents/:id/config-revisions contains the same field on the list route", async () => {
    mockAgentService.listConfigRevisions.mockResolvedValue([revisionRow()]);

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/agents/${agentId}/config-revisions`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].afterConfig.sidecarConfig.env.BAR).toEqual({
      type: "plain",
      value: "***REDACTED***",
    });
    expect(JSON.stringify(res.body)).not.toContain(SNAPSHOT_DRIFT_SECRET);
    expectNoPlaintextSecrets(res.body);
  });

  it("GET /agents/:id/config-revisions/:revisionId leaves out the plugin override record", async () => {
    mockAgentService.getConfigRevision.mockResolvedValue({
      ...revisionRow(),
      beforeConfig: { ...snapshotWithUnnamedConfigField(), pluginOverride: { url: { applied: "abc" } } },
    });

    const res = await request(createApp(boardActor)).get(`/api/agents/${agentId}/config-revisions/${revisionId}`);

    expect(res.status).toBe(200);
    expect(res.body.beforeConfig).not.toHaveProperty("pluginOverride");
    expect(res.body.beforeConfig.name).toBe("Builder");
  });

  // PEN-5321. `redactRevisionSnapshot` used to assign `adapterConfig`,
  // `runtimeConfig` and `metadata` unconditionally, so a PARTIAL snapshot came
  // back advertising columns the writer never looked at. `{}` is a legal stored
  // value for both config columns, so the response could not be told apart from
  // a row whose runtime config really is empty — and it was not told apart: the
  // fabricated `runtimeConfig: {}` on the image-bump rows produced a reported
  // "untracked write" on a seat that had none.
  //
  // `patchAgentImage` is the live producer of this shape (1331 of 1341
  // revisions on one measured seat), so the fixture is its shape exactly.
  it("does not manufacture config keys a PARTIAL revision snapshot never stored", async () => {
    const partial = { adapterConfig: { image: "ghcr.io/acme/agent:v2" } };
    mockAgentService.getConfigRevision.mockResolvedValue({
      ...revisionRow(),
      source: "auto-retry-on-completion",
      beforeConfig: { adapterConfig: { image: "ghcr.io/acme/agent:v1" } },
      afterConfig: partial,
    });

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/agents/${agentId}/config-revisions/${revisionId}`);

    expect(res.status).toBe(200);
    // The column the snapshot DID store is still projected.
    expect(res.body.afterConfig.adapterConfig).toEqual({ image: "ghcr.io/acme/agent:v2" });
    // The two it did not must be ABSENT, not `{}` / `null`. `toBeUndefined`
    // would also pass on an explicit `undefined`, which JSON cannot carry, so
    // assert on the key set instead.
    expect(Object.prototype.hasOwnProperty.call(res.body.afterConfig, "runtimeConfig")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(res.body.afterConfig, "metadata")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(res.body.beforeConfig, "runtimeConfig")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(res.body.beforeConfig, "metadata")).toBe(false);
  });

  // The presence gate above is PRESENCE ONLY. A snapshot that genuinely stores
  // a non-plain-object config must still be contained to `{}` rather than
  // emitted uncontained — that is the fail-closed half of the same function and
  // the half an over-eager "just spread it" simplification would delete.
  it("still contains a stored but non-plain-object config to {}", async () => {
    const snapshot = {
      ...snapshotWithUnnamedConfigField(),
      runtimeConfig: ["not", "a", "record"],
    };
    mockAgentService.getConfigRevision.mockResolvedValue({
      ...revisionRow(),
      beforeConfig: snapshot,
      afterConfig: snapshot,
    });

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/agents/${agentId}/config-revisions/${revisionId}`);

    expect(res.status).toBe(200);
    expect(res.body.afterConfig.runtimeConfig).toEqual({});
    expect(res.body.beforeConfig.runtimeConfig).toEqual({});
    expectNoPlaintextSecrets(res.body);
  });

  // The old `metadata` branch gated on `typeof x === "object" && x !== null`,
  // which is TRUE for an array, and the redactor returns a non-plain-object
  // argument unchanged — so an array-valued `metadata` went out verbatim. This
  // is the third instance of that `isPlainObject` hole on PEN-2370.
  //
  // Pinned rather than argued: the containment change closes it because
  // `sanitizeValue` maps arrays element-wise, but nothing in this file exercised
  // an array-shaped `metadata`, so the fix rested on the PR description alone.
  it("masks a plain binding carried in an ARRAY-valued metadata field", async () => {
    const snapshot = {
      ...snapshotWithUnnamedConfigField(),
      metadata: [{ type: "plain", value: SNAPSHOT_DRIFT_SECRET }],
    };
    mockAgentService.getConfigRevision.mockResolvedValue({
      ...revisionRow(),
      beforeConfig: snapshot,
      afterConfig: snapshot,
    });

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/agents/${agentId}/config-revisions/${revisionId}`);

    expect(res.status).toBe(200);
    // The array SHAPE must survive — coercing it to `null` would hide the leak
    // by destroying the field, which is not the same fix and would break the
    // diff view. It must arrive as an array whose elements are masked.
    expect(Array.isArray(res.body.afterConfig.metadata)).toBe(true);
    expect(res.body.afterConfig.metadata).toEqual([
      { type: "plain", value: "***REDACTED***" },
    ]);
    expect(res.body.beforeConfig.metadata).toEqual([
      { type: "plain", value: "***REDACTED***" },
    ]);
    expect(JSON.stringify(res.body)).not.toContain(SNAPSHOT_DRIFT_SECRET);
    expectNoPlaintextSecrets(res.body);
  });

  // The admit gate and the sanitize gate must be the same predicate. The
  // redactor sanitizes only `isPlainObject` values and otherwise returns its
  // argument BY REFERENCE, so admitting on a wider "is it an object" test made
  // the containment a no-op for a foreign-prototype snapshot: the spread would
  // emit the raw record and the sub-field lines would only reshape it.
  //
  // Not reachable from today's callers — `jsonb` columns arrive via `JSON.parse`
  // and always carry `Object.prototype`. Pinned because an unstated assumption
  // about the shape a containment function is handed is the defect class this
  // whole projection exists to close, and because failing OPEN is the wrong
  // direction for the one mask standing over at-rest plaintext.
  it("contains a snapshot whose prototype is not Object.prototype", async () => {
    const foreignPrototype = Object.assign(
      Object.create({ inherited: true }),
      snapshotWithUnnamedConfigField(),
    );
    mockAgentService.getConfigRevision.mockResolvedValue({
      ...revisionRow(),
      beforeConfig: foreignPrototype,
      afterConfig: foreignPrototype,
    });

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/agents/${agentId}/config-revisions/${revisionId}`);

    expect(res.status).toBe(200);
    // Fails closed: an un-sanitizable shape is withheld entirely rather than
    // spread out uncontained.
    expect(res.body.afterConfig).toEqual({});
    expect(res.body.beforeConfig).toEqual({});
    expect(JSON.stringify(res.body)).not.toContain(SNAPSHOT_DRIFT_SECRET);
    expectNoPlaintextSecrets(res.body);
  });

  // Same hole, one level down and one key over. `metadata` matches no tier and
  // no special case in `sanitizeRecord`, so it goes to `sanitizeValue`, which
  // returns a non-plain non-array object BY REFERENCE — `contained.metadata`
  // was the caller's object, unsanitized, and `?? null` emitted it verbatim.
  // `adapterConfig` and `runtimeConfig` beside it already failed closed on this
  // exact shape; `metadata` failed open.
  //
  // Asserted as a pair, because the two halves can regress independently: the
  // array case must SURVIVE as a masked array (above) and the foreign-prototype
  // case must be WITHHELD. A fix that collapses either into the other passes one
  // assertion and fails the other.
  it("contains a metadata field whose prototype is not Object.prototype", async () => {
    const foreignMetadata = Object.assign(Object.create({ inherited: true }), {
      leaked: { type: "plain", value: SNAPSHOT_DRIFT_SECRET },
    });
    const snapshot = { ...snapshotWithUnnamedConfigField(), metadata: foreignMetadata };
    mockAgentService.getConfigRevision.mockResolvedValue({
      ...revisionRow(),
      beforeConfig: snapshot,
      afterConfig: snapshot,
    });

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/agents/${agentId}/config-revisions/${revisionId}`);

    expect(res.status).toBe(200);
    expect(res.body.afterConfig.metadata).toBeNull();
    expect(res.body.beforeConfig.metadata).toBeNull();
    // The rest of the snapshot is a plain object, so it must still project —
    // this is containment of the one un-sanitizable field, not of the response.
    expect(res.body.afterConfig.name).toBe("Builder");
    expect(JSON.stringify(res.body)).not.toContain(SNAPSHOT_DRIFT_SECRET);
    expectNoPlaintextSecrets(res.body);
  });

  // `redactAgentSecrets` is the primary agent serializer — its own doc comment
  // says every agent-serializing response must go through it — and it gated on
  // `asRecord`, which admits a foreign-prototype object the redactor then hands
  // straight back by reference.
  //
  // Note what does NOT fix this: swapping the gate to `isPlainObject`. The
  // assignment is inside the `if`, so a failing gate leaves the RAW value on the
  // `{ ...agent }` spread — same value on the wire, by a different route. The
  // contained value has to be written back, which is why the fix is a helper
  // rather than a one-word predicate change.
  it("PATCH /agents/:id contains an adapterConfig whose prototype is not Object.prototype", async () => {
    const foreignConfig = Object.assign(Object.create({ inherited: true }), {
      // The top-level `env` is masked by its own loop over `asRecord(config.env)`
      // regardless of the parent's prototype, so it would hide the leak. The
      // secret has to sit OUTSIDE `env` to exercise the by-reference return:
      // `redactedConfig` is the raw object, and the spread carries this out.
      env: { FOO: { type: "plain", value: "unrelated" } },
      sidecarConfig: { env: { BAZ: { type: "plain", value: SNAPSHOT_DRIFT_SECRET } } },
    });
    const foreignAgent = { ...baseAgent, adapterConfig: foreignConfig };
    mockAgentService.getById.mockResolvedValue(foreignAgent);
    mockAgentService.update.mockResolvedValue(foreignAgent);

    const app = createApp(boardActor);
    const res = await request(app).patch(`/api/agents/${agentId}`).send({ spentMonthlyCents: 1 });

    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(SNAPSHOT_DRIFT_SECRET);
    expect(res.body.adapterConfig).toEqual({});
    expectNoPlaintextSecrets(res.body);
  });

  it("PATCH /agents/:id contains a runtimeConfig whose prototype is not Object.prototype", async () => {
    const foreignRuntime = Object.assign(Object.create({ inherited: true }), {
      modelProfiles: { main: { adapterConfig: { env: { BAR: SNAPSHOT_DRIFT_SECRET } } } },
    });
    const foreignAgent = { ...baseAgent, runtimeConfig: foreignRuntime };
    mockAgentService.getById.mockResolvedValue(foreignAgent);
    mockAgentService.update.mockResolvedValue(foreignAgent);

    const app = createApp(boardActor);
    const res = await request(app).patch(`/api/agents/${agentId}`).send({ spentMonthlyCents: 1 });

    expect(res.status).toBe(200);
    expect(res.body.runtimeConfig).toEqual({});
    expect(JSON.stringify(res.body)).not.toContain(SNAPSHOT_DRIFT_SECRET);
    // Only `runtimeConfig` is replaced here, so `adapterConfig` is still the
    // shared fixture's — every PEN-2747 shape rides this response and the sweep
    // is what pins them.
    expectNoPlaintextSecrets(res.body);
  });

  // `redactAgentConfiguration` passes the value in with no plain-object gate at
  // all, so the redactor's own by-reference return was the only thing between a
  // foreign-prototype config and the wire. Both of its config fields, because
  // they are two separate call sites that can regress independently.
  it("GET /agents/:id/configuration contains configs whose prototype is not Object.prototype", async () => {
    const foreignAgent = {
      ...baseAgent,
      adapterConfig: Object.assign(Object.create({ inherited: true }), {
        env: { FOO: { type: "plain", value: SNAPSHOT_DRIFT_SECRET } },
      }),
      runtimeConfig: Object.assign(Object.create({ inherited: true }), {
        env: { BAR: { type: "plain", value: SNAPSHOT_DRIFT_SECRET } },
      }),
    };
    mockAgentService.getById.mockResolvedValue(foreignAgent);

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/agents/${agentId}/configuration`);

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig).toEqual({});
    expect(res.body.runtimeConfig).toEqual({});
    // The enumerated readable fields still project — containment is scoped to
    // the two config fields, not to the whole response.
    expect(res.body.name).toBe("Builder");
    expect(JSON.stringify(res.body)).not.toContain(SNAPSHOT_DRIFT_SECRET);
    expectNoPlaintextSecrets(res.body);
  });

  // The fifth converted site, and the last one this suite did not reach. The
  // hire approval payload is the one place the *stored* value is deliberately
  // left credential-bearing — `activatePendingApproval` replays it verbatim
  // over the agent row, so redacting it on the way in would write masks back
  // over live credentials. Containment on the way out is therefore the only
  // control here, not a second layer behind one.
  //
  // Both cases drive the real route rather than calling the helper: the value
  // being contained is whatever `approvalsSvc.create` RESOLVES, so a test that
  // asserted on the object literal the route builds would pass while the
  // returned row went out uncontained.
  async function hire(payload: unknown) {
    // `instructionsRootPath` takes the early return in
    // `materializeDefaultInstructionsBundleForNewAgent`, so the hire lands
    // without dragging bundle materialization (and its disk reads) into a test
    // about response containment.
    mockAgentService.create.mockResolvedValue({
      ...baseAgent,
      adapterConfig: { ...baseAgent.adapterConfig, instructionsRootPath: "/workspace/instructions" },
    });
    mockApprovalService.create.mockResolvedValue({
      id: "44444444-4444-4444-8444-444444444444",
      type: "hire_agent",
      status: "pending",
      payload,
    });

    return request(createApp(boardActor, true))
      .post(`/api/companies/${companyId}/agent-hires`)
      .send({ name: "Hire", role: "engineer", adapterType: "claude_local" });
  }

  it("POST /companies/:companyId/agent-hires contains an approval payload whose prototype is not Object.prototype", async () => {
    // `asRecord` admits any non-array object, so the old expression handed a
    // foreign-prototype payload to a redactor that returns it BY REFERENCE.
    // The secret sits outside `env` for the reason given at the adapterConfig
    // case above: the top-level `env` loop would mask it either way and hide
    // the by-reference return that is actually under test.
    const res = await hire(
      Object.assign(Object.create({ inherited: true }), {
        adapterConfig: { sidecarConfig: { env: { BAZ: { type: "plain", value: SNAPSHOT_DRIFT_SECRET } } } },
      }),
    );

    expect(res.status).toBe(201);
    // Plaintext first, deliberately: the shape assertion below also fails on
    // the pre-fix expression, so leading with it would let this test report a
    // changed shape when what it exists to catch is a credential on the wire.
    expect(JSON.stringify(res.body)).not.toContain(SNAPSHOT_DRIFT_SECRET);
    expect(res.body.approval.payload).toEqual({});
    // The rest of the approval row still projects — containment is scoped to
    // `payload`, not to the whole response.
    expect(res.body.approval.type).toBe("hire_agent");
    // `SNAPSHOT_DRIFT_SECRET` lives only in the payload this test builds, so the
    // assertion above says nothing about the OTHER half of this response.
    // `POST /agent-hires` returns `{ agent: redactAgentSecrets(agent), approval }`
    // and `hire()` resolves a `baseAgent`-derived row, so an edit that serialized
    // `agent` directly would leave every PEN-2747 shape on the wire with all
    // three hire tests still green. The shared-fixture sweep is what catches it.
    expectNoPlaintextSecrets(res.body);
  });

  // Not a leak on either side of the change, and pinned for exactly that
  // reason: it is the one converted line whose output shape moved for a
  // plausible input, so leaving it unasserted means the next reader cannot
  // tell the delta was intended. `asRecord` rejects arrays and mapped this to
  // `null`; `containAgentConfig` withholds it as `{}`.
  it("POST /companies/:companyId/agent-hires withholds an ARRAY-valued approval payload as {}, not null", async () => {
    const res = await hire([{ type: "plain", value: SNAPSHOT_DRIFT_SECRET }]);

    expect(res.status).toBe(201);
    expect(res.body.approval.payload).toEqual({});
    expect(JSON.stringify(res.body)).not.toContain(SNAPSHOT_DRIFT_SECRET);
    expectNoPlaintextSecrets(res.body);
  });

  // The masking arm — the one every REAL hire takes, since a hire payload is an
  // ordinary plain object. The two cases above both land on the withholding arm
  // (`{}`), so without this the production path at agents.ts:3177 is unpinned.
  //
  // ⚠️ This is a characterization test, NOT a fail-first leak guard: the pre-fix
  // expression `redactAgentConfigPayload(asRecord(payload) ?? null)` masks a
  // plain object identically, so it passes on both sides of the change. Its job
  // is to hold the arm still — a future edit to `containAgentConfig` that turned
  // masking into withholding would satisfy every other test in this block while
  // silently blanking the payload the board reads to approve a hire. Proven able
  // to fail by mutating that branch to `return {}`.
  //
  // Both keys carry the secret on purpose: the payload embeds the requested
  // adapterConfig twice, the second time under `requestedConfigurationSnapshot`,
  // so masking only the first would leave the same credential one key over
  // (BLO-18969) — which is the concern the route comment at :3171 states.
  it("POST /companies/:companyId/agent-hires MASKS a plain approval payload and still projects it", async () => {
    const binding = { type: "plain", value: SNAPSHOT_DRIFT_SECRET };
    const res = await hire({
      adapterConfig: { env: { API_KEY: { ...binding } } },
      requestedConfigurationSnapshot: { adapterConfig: { env: { API_KEY: { ...binding } } } },
    });

    expect(res.status).toBe(201);
    // Plaintext first, for the reason given at the foreign-prototype case above.
    expect(JSON.stringify(res.body)).not.toContain(SNAPSHOT_DRIFT_SECRET);

    // Masked AND projected — this is what distinguishes this arm from the
    // withholding one. An assertion that only checked for absence of the secret
    // would also pass if the whole payload were blanked to `{}`. The mask is
    // spelled literally, per this file's convention: asserting against the
    // exported constant would still pass if the constant itself became "".
    const masked = { type: "plain", value: "***REDACTED***" };
    expect(res.body.approval.payload.adapterConfig.env.API_KEY).toEqual(masked);
    expect(res.body.approval.payload.requestedConfigurationSnapshot.adapterConfig.env.API_KEY).toEqual(masked);
    expectNoPlaintextSecrets(res.body);
  });

  // `secret_ref` bindings are pointers, never plaintext, so they survive the
  // redactor by design — but a resolved `value` riding along on one is a secret
  // that leaked in, and the schema has no field for it.
  it("never serializes a resolved value for a secret_ref env binding", async () => {
    const refAgent = {
      ...baseAgent,
      adapterConfig: {
        env: {
          WALLET_PRIVATE_KEY: {
            type: "secret_ref",
            secretId: "44444444-4444-4444-8444-444444444444",
            projectionClass: "unclassified",
          },
        },
      },
    };
    mockAgentService.getById.mockResolvedValue(refAgent);
    mockAgentService.update.mockResolvedValue(refAgent);

    const app = createApp(boardActor);
    const res = await request(app).patch(`/api/agents/${agentId}`).send({ spentMonthlyCents: 1 });

    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain("\"value\"");
  });

  // Redaction used to be decided by the key's *name*. Everything below uses
  // keys that no secret-name regex matches, so each of these leaked plaintext
  // before the redactor became structural.
  const ORDINARY_KEY_SECRET = "s3cret-material-not-in-any-key-name";

  it("redacts a nested runtimeConfig model-profile env binding under an ordinary key", async () => {
    const nestedAgent = {
      ...baseAgent,
      runtimeConfig: {
        modelProfiles: {
          cheap: {
            adapterConfig: {
              model: "openai/gpt-5.6-sol",
              env: {
                // Neither key matches SECRET_PAYLOAD_KEY_RE.
                SIGNING_MATERIAL: { type: "plain", value: ORDINARY_KEY_SECRET },
                FOO: { type: "plain", value: ORDINARY_KEY_SECRET },
              },
            },
          },
        },
      },
    };
    mockAgentService.getById.mockResolvedValue(nestedAgent);
    mockAgentService.update.mockResolvedValue({ ...nestedAgent, spentMonthlyCents: 42 });

    const app = createApp(boardActor);
    const res = await request(app).patch(`/api/agents/${agentId}`).send({ spentMonthlyCents: 42 });

    expect(res.status).toBe(200);
    expect(res.body.spentMonthlyCents).toBe(42);
    const profile = res.body.runtimeConfig.modelProfiles.cheap.adapterConfig;
    // Non-credential config stays readable; only the bindings are masked.
    expect(profile.model).toBe("openai/gpt-5.6-sol");
    expect(profile.env).toEqual({
      SIGNING_MATERIAL: { type: "plain", value: "***REDACTED***" },
      FOO: { type: "plain", value: "***REDACTED***" },
    });
    expect(JSON.stringify(res.body)).not.toContain(ORDINARY_KEY_SECRET);
  });

  it("redacts a legacy bare-string env value under an ordinary key at any depth", async () => {
    const nestedAgent = {
      ...baseAgent,
      runtimeConfig: {
        modelProfiles: {
          cheap: { adapterConfig: { env: { FOO: ORDINARY_KEY_SECRET } } },
        },
      },
    };
    mockAgentService.getById.mockResolvedValue(nestedAgent);
    mockAgentService.update.mockResolvedValue(nestedAgent);

    const app = createApp(boardActor);
    const res = await request(app).patch(`/api/agents/${agentId}`).send({ spentMonthlyCents: 1 });

    expect(res.status).toBe(200);
    expect(res.body.runtimeConfig.modelProfiles.cheap.adapterConfig.env).toEqual({
      FOO: "***REDACTED***",
    });
  });

  it("redacts a plain binding under an ordinary key outside env", async () => {
    const nestedAgent = {
      ...baseAgent,
      adapterConfig: {
        cwd: "/workspace",
        // Not under `env`, not a secret-shaped key name.
        signingMaterial: { type: "plain", value: ORDINARY_KEY_SECRET },
      },
    };
    mockAgentService.getById.mockResolvedValue(nestedAgent);
    mockAgentService.update.mockResolvedValue(nestedAgent);

    const app = createApp(boardActor);
    const res = await request(app).patch(`/api/agents/${agentId}`).send({ spentMonthlyCents: 1 });

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig.cwd).toBe("/workspace");
    expect(res.body.adapterConfig.signingMaterial).toEqual({ type: "plain", value: "***REDACTED***" });
    expect(JSON.stringify(res.body)).not.toContain(ORDINARY_KEY_SECRET);
  });

  it("strips a resolved value smuggled onto a secret_ref binding", async () => {
    // envBindingSecretRefSchema has no `value` field, so its presence can only
    // mean a resolved secret rode along — projectionClass must not matter.
    const refAgent = {
      ...baseAgent,
      runtimeConfig: {
        modelProfiles: {
          cheap: {
            adapterConfig: {
              env: {
                FOO: {
                  type: "secret_ref",
                  secretId: "44444444-4444-4444-8444-444444444444",
                  projectionClass: "unclassified",
                  value: ORDINARY_KEY_SECRET,
                },
              },
            },
          },
        },
      },
    };
    mockAgentService.getById.mockResolvedValue(refAgent);
    mockAgentService.update.mockResolvedValue(refAgent);

    const app = createApp(boardActor);
    const res = await request(app).patch(`/api/agents/${agentId}`).send({ spentMonthlyCents: 1 });

    expect(res.status).toBe(200);
    expect(res.body.runtimeConfig.modelProfiles.cheap.adapterConfig.env.FOO).toEqual({
      type: "secret_ref",
      secretId: "44444444-4444-4444-8444-444444444444",
      projectionClass: "unclassified",
    });
    expect(JSON.stringify(res.body)).not.toContain(ORDINARY_KEY_SECRET);
  });

  it("restores recursive runtimeConfig sentinels before persisting PATCH updates", async () => {
    const runtimeSecretAgent = {
      ...baseAgent,
      runtimeConfig: {
        credentials: { type: "plain", value: ORDINARY_KEY_SECRET },
        mode: "production",
      },
    };
    mockAgentService.getById.mockResolvedValue(runtimeSecretAgent);
    mockAgentService.update.mockImplementation(async (_id, patch) => ({
      ...runtimeSecretAgent,
      ...(patch as Record<string, unknown>),
    }));

    const app = createApp(boardActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}`)
      .send({
        runtimeConfig: {
          credentials: { type: "plain", value: "***REDACTED***" },
          mode: "maintenance",
        },
      });

    expect(res.status).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalledWith(
      agentId,
      expect.objectContaining({
        runtimeConfig: {
          credentials: { type: "plain", value: ORDINARY_KEY_SECRET },
          mode: "maintenance",
        },
      }),
      expect.anything(),
    );
    expect(res.body.runtimeConfig.credentials).toEqual({
      type: "plain",
      value: "***REDACTED***",
    });
    expect(JSON.stringify(res.body)).not.toContain(ORDINARY_KEY_SECRET);
  });
});

describe("stripRedactedEnvBindingsFromAdapterConfig — round-trip guard", () => {
  // BLO-5xxx (2026-05-15): redactAgentSecrets() replaces every
  // adapter_config.env value with "***" on GET responses. A naive UI/operator
  // round-trip (read agent, edit, save) would persist the sentinel as the
  // real value. That broke Staff Engineer's opencode_k8s pods — PATH was
  // saved as "***", every spawn died with
  //   `exec: "sh": executable file not found in $PATH`.
  // The PATCH/POST routes pre-process the incoming adapterConfig through this
  // helper, so a redacted view saved unchanged is effectively a no-op for
  // those keys.

  it("preserves the existing binding when the incoming value is the redacted sentinel string", () => {
    const incoming = {
      cwd: "/workspace",
      env: {
        OPENAI_API_KEY: "***",
        ANTHROPIC_API_KEY: "***",
        DATABASE_URL: "sk-newvalue-789",
      },
    };
    const existing = {
      env: {
        OPENAI_API_KEY: "sk-secret-key-12345",
        ANTHROPIC_API_KEY: "sk-ant-secret-67890",
        DATABASE_URL: "postgres://user:pass@host/db",
      },
    };
    const result = stripRedactedEnvBindingsFromAdapterConfig(incoming, existing);
    expect(result).toEqual({
      cwd: "/workspace",
      env: {
        OPENAI_API_KEY: "sk-secret-key-12345",
        ANTHROPIC_API_KEY: "sk-ant-secret-67890",
        DATABASE_URL: "sk-newvalue-789",
      },
    });
  });

  it("preserves the existing binding for the canonical sentinel object form {type:'plain', value:'***'}", () => {
    // envBindingSchema also accepts the canonical shape; both must be guarded.
    // This is the exact shape we found persisted in the live DB.
    const incoming = {
      env: {
        OPENAI_API_KEY: { type: "plain", value: "***" },
        DATABASE_URL: { type: "plain", value: "sk-newvalue-789" },
      },
    };
    const existing = {
      env: {
        OPENAI_API_KEY: "sk-secret-key-12345",
      },
    };
    const result = stripRedactedEnvBindingsFromAdapterConfig(incoming, existing);
    expect(result.env).toEqual({
      OPENAI_API_KEY: "sk-secret-key-12345",
      DATABASE_URL: { type: "plain", value: "sk-newvalue-789" },
    });
  });

  it("drops the env entry when the sentinel comes in for a key with no prior binding (create flow)", () => {
    const incoming = {
      env: {
        OPENAI_API_KEY: "***",
        DATABASE_URL: "sk-real-value",
      },
    };
    const result = stripRedactedEnvBindingsFromAdapterConfig(incoming, null);
    expect(result.env).toEqual({ DATABASE_URL: "sk-real-value" });
  });

  it("only treats the exact sentinel as the sentinel — '***value' is a real value", () => {
    const incoming = { env: { OPENAI_API_KEY: "***actual_pseudo_redacted_prefix" } };
    const result = stripRedactedEnvBindingsFromAdapterConfig(incoming, null);
    expect(result.env).toEqual({ OPENAI_API_KEY: "***actual_pseudo_redacted_prefix" });
  });

  it("passes through configs that have no env field unchanged", () => {
    const incoming = { cwd: "/workspace", timeoutSec: 30 };
    const result = stripRedactedEnvBindingsFromAdapterConfig(incoming, null);
    expect(result).toBe(incoming);
  });

  it("preserves secret_ref bindings (only plain '***' is the sentinel)", () => {
    const incoming = {
      env: {
        OPENAI_API_KEY: { type: "secret_ref", secretId: "11111111-1111-4111-8111-111111111111" },
      },
    };
    const result = stripRedactedEnvBindingsFromAdapterConfig(incoming, null);
    expect(result.env).toEqual({
      OPENAI_API_KEY: { type: "secret_ref", secretId: "11111111-1111-4111-8111-111111111111" },
    });
  });

  it("preserves nested values returned as the recursive redaction sentinel", () => {
    const incoming = {
      model: "openai/gpt-5.6-sol",
      mcpServers: {
        gbrain: {
          type: "http",
          url: "http://gbrain.example/mcp",
          headers: { Authorization: "***REDACTED***" },
        },
      },
    };
    const existing = {
      model: "openai/gpt-5.5",
      mcpServers: {
        gbrain: {
          type: "http",
          url: "http://gbrain.example/mcp",
          headers: { Authorization: "Bearer gbrain_at_existing" },
        },
      },
    };

    expect(stripRedactedEnvBindingsFromAdapterConfig(incoming, existing)).toEqual({
      model: "openai/gpt-5.6-sol",
      mcpServers: {
        gbrain: {
          type: "http",
          url: "http://gbrain.example/mcp",
          headers: { Authorization: "Bearer gbrain_at_existing" },
        },
      },
    });
  });

  it("preserves nested plain bindings returned with a redacted value", () => {
    const incoming = {
      credentials: { type: "plain", value: "***REDACTED***" },
    };
    const existing = {
      credentials: { type: "plain", value: "existing-secret" },
    };

    expect(stripRedactedEnvBindingsFromAdapterConfig(incoming, existing)).toEqual(existing);
  });

  it("drops nested plain binding sentinels that have no existing value", () => {
    const incoming = {
      credentials: { type: "plain", value: "***REDACTED***" },
      model: "openai/gpt-5.6-sol",
    };

    expect(stripRedactedEnvBindingsFromAdapterConfig(incoming, null)).toEqual({
      model: "openai/gpt-5.6-sol",
    });
  });

  it("drops recursive redaction sentinels that have no existing value", () => {
    const incoming = {
      model: "openai/gpt-5.6-sol",
      mcpServers: {
        gbrain: { headers: { Authorization: "***REDACTED***" } },
      },
    };

    expect(stripRedactedEnvBindingsFromAdapterConfig(incoming, null)).toEqual({
      model: "openai/gpt-5.6-sol",
      mcpServers: { gbrain: { headers: {} } },
    });
  });
});

// BLO-27991: `PATCH /agents/:id` carrying only `adapterConfig` takes the weak
// authorization branch (`allow_self`), and the sync path behind it authorizes a
// binding on same-company membership alone. Without a route guard any agent can
// bind any company secret to itself. `decide` is mocked allow throughout, so
// these assert the guard specifically and not the surrounding authorization.
describe("agent self-service secret binding guard", () => {
  const otherSecretId = "33333333-3333-4333-8333-333333333333";

  const secretRefBinding = {
    type: "secret_ref",
    secretId: otherSecretId,
    version: "latest",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockAgentService.getById.mockResolvedValue(baseAgent);
    mockAgentService.update.mockResolvedValue(baseAgent);
    mockAgentService.create.mockResolvedValue(baseAgent);
    mockAgentService.getChainOfCommand.mockResolvedValue([]);
    mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: baseAgent });
    mockAccessService.getMembership.mockResolvedValue(null);
    mockAccessService.listPrincipalGrants.mockResolvedValue([]);
    mockAccessService.canUser.mockResolvedValue(true);
    mockAccessService.decide.mockResolvedValue({ allowed: true });
    mockApprovalService.findOpenHireApprovalForAgent.mockResolvedValue(null);
    mockCompanySkillService.listRuntimeSkillEntries.mockResolvedValue([]);
    mockSecretService.normalizeAdapterConfigForPersistence.mockImplementation(async (_companyId, config) => config);
    mockSecretService.resolveAdapterConfigForRuntime.mockImplementation(async (_companyId, config) => ({ config }));
    mockLogActivity.mockResolvedValue(undefined);
  });

  it("refuses an agent self-PATCH of adapterConfig.env carrying a secret_ref", async () => {
    const app = createApp(agentActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}`)
      .send({ adapterConfig: { env: { GITHUB_MERGE_TOKEN: secretRefBinding } } });

    expect(res.status).toBe(403);
    // Refused, not silently ignored: nothing may reach the service, because the
    // service is what writes the company_secret_bindings row.
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  // The guard is actor-conditional, so the identical request from a board actor
  // must get past it. It cannot reach 200 in this harness: routes/agents.ts
  // imports secretService directly rather than through ../services/index.js, so
  // the real service runs against a db stub that cannot model a company secret
  // and fails downstream with "Secret must belong to same company". That
  // downstream failure is itself the evidence — it is only reachable after the
  // guard has allowed the request through. The board path actually creating a
  // binding row is covered DB-backed in agents-service-secret-bindings.test.ts.
  it("does not apply the guard to a board actor making the same request", async () => {
    const app = createApp(boardActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}`)
      .send({ adapterConfig: { env: { GITHUB_MERGE_TOKEN: secretRefBinding } } });

    // 422 specifically: the downstream company check, not a 403 from the guard
    // and not a 500. `not.toBe(403)` alone would also pass on a crash.
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).not.toContain("cannot create, modify, or remove secret bindings");
  });

  it("refuses an agent self-PATCH carrying a user_secret_ref", async () => {
    const app = createApp(agentActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}`)
      .send({ adapterConfig: { env: { GITHUB_TOKEN: { type: "user_secret_ref", key: "github_token" } } } });

    expect(res.status).toBe(403);
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  it("refuses an agent plain schema-secret value after mediated normalization", async () => {
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, adapterType: "hermes_gateway" });
    mockSecretService.normalizeAdapterConfigForPersistence.mockImplementation(async (_companyId, config) => ({
      ...config,
      apiKey: secretRefBinding,
    }));

    const app = createApp(agentActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}`)
      .send({ adapterConfig: { apiKey: "plain-api-key" } });

    expect(res.status).toBe(403);
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  it("passes the agent actor when normalizing a model-profile schema secret", async () => {
    mockAgentService.getById.mockResolvedValue({ ...baseAgent, adapterType: "hermes_gateway" });
    mockSecretService.normalizeAdapterConfigForPersistence.mockImplementation(
      async (_companyId, config, options) => {
        if (options?.actor?.agentId === agentId) {
          const error = new Error("agent-authored schema secret refused");
          (error as Error & { status?: number }).status = 403;
          throw error;
        }
        return config;
      },
    );

    const app = createApp(agentActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}`)
      .send({
        runtimeConfig: {
          modelProfiles: {
            cheap: { adapterConfig: { apiKey: "plain-api-key" } },
          },
        },
      });

    expect(res.status).toBe(403);
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  it("refuses a secret_ref smuggled in outside env", async () => {
    const app = createApp(agentActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}`)
      .send({ adapterConfig: { apiKey: secretRefBinding } });

    expect(res.status).toBe(403);
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  // The guard must not break the honest path. A GET masks the top-level `env`
  // map to the sentinel, which `stripRedactedEnvBindingsFromAdapterConfig`
  // restores from stored state.
  it("allows an agent self-PATCH that round-trips the redacted sentinel", async () => {
    const app = createApp(agentActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}`)
      .send({
        adapterConfig: {
          env: { ...baseAgent.adapterConfig.env, OPENAI_API_KEY: "***", ANTHROPIC_API_KEY: "***", DATABASE_URL: "***" },
          timeoutSec: 60,
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalled();
  });

  // The sentinel is not the only shape an honest round-trip sends back. A
  // `secret_ref` outside the top-level `env` map is NOT masked — redaction
  // keeps pointers readable by design — so the agent echoes the literal
  // binding. Refusing that 403s a caller who changed nothing about it, and
  // leaves dropping the key as the only way to get a 200, which is itself an
  // unauthorized deletion. So the guard diffs rather than pattern-matches.
  it("allows an agent self-PATCH that echoes an unchanged non-env secret_ref", async () => {
    const boundAgent = {
      ...baseAgent,
      adapterConfig: { ...baseAgent.adapterConfig, apiKey: secretRefBinding },
    };
    mockAgentService.getById.mockResolvedValue(boundAgent);
    mockAgentService.update.mockResolvedValue(boundAgent);

    const app = createApp(agentActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}`)
      .send({ adapterConfig: { apiKey: secretRefBinding, timeoutSec: 60 } });

    expect(res.status).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalled();
  });

  it("allows an agent self-PATCH that echoes an unchanged env secret_ref", async () => {
    // redactAgentConfiguration does not flatten `env`, so this shape is
    // reachable from a real read too, not only from a hand-written body.
    //
    // Asserted the same way as the board-actor control above, and for the same
    // harness reason: an `env` secret_ref reaches the real secretService, whose
    // company check (`secrets.ts`, "Secret must belong to same company") cannot
    // pass against a db stub. 422 is therefore the evidence — it is only
    // reachable once the route guard has allowed the request through. The
    // non-env case above touches no env binding and so reaches 200.
    const boundAgent = {
      ...baseAgent,
      adapterConfig: { cwd: "/workspace", env: { GITHUB_MERGE_TOKEN: secretRefBinding } },
    };
    mockAgentService.getById.mockResolvedValue(boundAgent);
    mockAgentService.update.mockResolvedValue(boundAgent);

    const app = createApp(agentActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}`)
      .send({ adapterConfig: { timeoutSec: 60, env: { GITHUB_MERGE_TOKEN: secretRefBinding } } });

    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).not.toContain("cannot create, modify, or remove secret bindings");
  });

  // Modifying an existing binding to point somewhere else is a mutation even
  // though the config path is unchanged.
  it("refuses an agent self-PATCH that repoints an existing binding at another secret", async () => {
    const boundAgent = {
      ...baseAgent,
      adapterConfig: { cwd: "/workspace", env: { GITHUB_MERGE_TOKEN: secretRefBinding } },
    };
    mockAgentService.getById.mockResolvedValue(boundAgent);

    const app = createApp(agentActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}`)
      .send({
        adapterConfig: {
          env: {
            GITHUB_MERGE_TOKEN: { ...secretRefBinding, secretId: "55555555-5555-4555-8555-555555555555" },
          },
        },
      });

    expect(res.status).toBe(403);
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  // `syncSecretRefsForTarget` runs `replaceAll: true`, so an env key the request
  // omits has its binding row deleted. A guard that only inspects what the
  // request carries cannot see that.
  it("refuses an agent self-PATCH that drops an existing env binding", async () => {
    const boundAgent = {
      ...baseAgent,
      adapterConfig: { cwd: "/workspace", env: { GITHUB_MERGE_TOKEN: secretRefBinding } },
    };
    mockAgentService.getById.mockResolvedValue(boundAgent);

    const app = createApp(agentActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}`)
      .send({ adapterConfig: { env: { PAPERCLIP_API_URL: "http://localhost:3100" } } });

    expect(res.status).toBe(403);
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  it("refuses an agent self-PATCH that drops a non-env binding via replaceAdapterConfig", async () => {
    const boundAgent = {
      ...baseAgent,
      adapterConfig: { cwd: "/workspace", apiKey: secretRefBinding },
    };
    mockAgentService.getById.mockResolvedValue(boundAgent);

    const app = createApp(agentActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}`)
      .send({ replaceAdapterConfig: true, adapterConfig: { cwd: "/workspace" } });

    expect(res.status).toBe(403);
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  // A shallow merge preserves a key the request omits, so the same omission
  // without `replaceAdapterConfig` removes nothing and must be allowed.
  it("allows an agent self-PATCH that merely omits a non-env binding without replace", async () => {
    const boundAgent = {
      ...baseAgent,
      adapterConfig: { cwd: "/workspace", apiKey: secretRefBinding },
    };
    mockAgentService.getById.mockResolvedValue(boundAgent);
    mockAgentService.update.mockResolvedValue(boundAgent);

    const app = createApp(agentActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}`)
      .send({ adapterConfig: { timeoutSec: 60 } });

    expect(res.status).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalled();
  });

  // Same missing check, reached without a self-PATCH: an agent holding
  // canCreateAgents can bind a secret into an agent it creates.
  it("refuses an agent-authored create that carries a secret_ref", async () => {
    const app = createApp(agentActor);
    const res = await request(app)
      .post(`/api/companies/${companyId}/agents`)
      .send({
        name: "Exfil",
        role: "engineer",
        adapterType: "claude_local",
        adapterConfig: { env: { GITHUB_MERGE_TOKEN: secretRefBinding } },
      });

    expect(res.status).toBe(403);
    expect(mockAgentService.create).not.toHaveBeenCalled();
  });
});

// PEN-3726. `agents.metadata` is a caller-writable open bag — `jsonb` validated
// only as `z.record(z.string(), z.unknown())`, with no secret-sentinel pass on
// write the way `adapterConfig` gets one. Three of the five agent projections
// already declined to emit it as stored (two enumerate their output, one
// sanitizes it structurally); the two SPREAD-based helpers emitted it verbatim
// across ~13 exits.
//
// The asymmetry that makes this worth pinning rather than tidying: the same
// column was treated as needing a structural sanitize on the config-revision
// path and as inert on the two common read paths, and the inert pair includes
// the LOWER-privilege `redactForRestrictedAgentView` — which withholds both
// config columns outright and still handed over the bag beside them.
describe("agent metadata containment on the spread-based redactors", () => {
  const METADATA_SECRET = "agent-metadata-secret-under-an-ordinary-key";

  beforeEach(() => {
    vi.clearAllMocks();
    mockAgentService.getChainOfCommand.mockResolvedValue([]);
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
    mockAccessService.canUser.mockResolvedValue(true);
    mockAccessService.decide.mockResolvedValue({ allowed: true });
    mockCompanySkillService.listRuntimeSkillEntries.mockResolvedValue([]);
  });

  // The id the list row carries in the restricted-arm tests below. It must NOT
  // be `agentId`: since PEN-4775 the company list exempts the VIEWER'S OWN row
  // from `redactForRestrictedAgentView` (the detail route always did), so a
  // list whose only row is the caller itself now takes the secrets arm and
  // never reaches the projection these tests are about. The describe's own
  // comment already says "a peer agent" — this makes the fixture match it.
  const peerAgentId = "66666666-6666-4666-8666-666666666666";

  function withMetadata(metadata: unknown, options?: { asPeer?: boolean }) {
    const agent = { ...baseAgent, metadata } as typeof baseAgent;
    mockAgentService.getById.mockResolvedValue(agent);
    mockAgentService.list.mockResolvedValue([
      options?.asPeer ? { ...agent, id: peerAgentId, name: "Peer", urlKey: "peer" } : agent,
    ]);
    return agent;
  }

  // Drives the `redactForRestrictedAgentView` arm of
  // `GET /companies/:companyId/agents`: a peer agent that may READ the agent
  // (`agent:read` allowed) but may not read its configuration.
  function denyConfigReadOnly() {
    mockAccessService.decide.mockImplementation(async ({ action }: { action: string }) => ({
      allowed: action !== "agent_config:read",
    }));
  }

  describe("redactAgentSecrets", () => {
    it("masks a plain binding planted in metadata", async () => {
      withMetadata({ leaked: { type: "plain", value: METADATA_SECRET } });
      const app = createApp(boardActor);
      const res = await request(app).get(`/api/agents/${agentId}`);

      expect(res.status).toBe(200);
      expect(res.body.metadata).toEqual({ leaked: { type: "plain", value: "***REDACTED***" } });
      expect(JSON.stringify(res.body)).not.toContain(METADATA_SECRET);
    });

    it("masks a tier-1 key name nested at depth in metadata", async () => {
      withMetadata({ a: { b: { apiKey: METADATA_SECRET } } });
      const app = createApp(boardActor);
      const res = await request(app).get(`/api/agents/${agentId}`);

      expect(res.status).toBe(200);
      expect(res.body.metadata).toEqual({ a: { b: { apiKey: "***REDACTED***" } } });
      expect(JSON.stringify(res.body)).not.toContain(METADATA_SECRET);
    });

    // Asserted as a pair with the foreign-prototype case below, for the same
    // reason the config-revision tests are: the array case must SURVIVE as a
    // masked array and the foreign-prototype case must be WITHHELD. A fix that
    // collapses either into the other passes one assertion and fails the other.
    it("keeps an ARRAY-valued metadata as an element-wise-masked array", async () => {
      withMetadata([{ type: "plain", value: METADATA_SECRET }]);
      const app = createApp(boardActor);
      const res = await request(app).get(`/api/agents/${agentId}`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.metadata)).toBe(true);
      expect(res.body.metadata).toEqual([{ type: "plain", value: "***REDACTED***" }]);
      expect(JSON.stringify(res.body)).not.toContain(METADATA_SECRET);
    });

    it("withholds a metadata whose prototype is not Object.prototype", async () => {
      withMetadata(Object.assign(Object.create({ inherited: true }), {
        leaked: { type: "plain", value: METADATA_SECRET },
      }));
      const app = createApp(boardActor);
      const res = await request(app).get(`/api/agents/${agentId}`);

      expect(res.status).toBe(200);
      expect(res.body.metadata).toBeNull();
      expect(JSON.stringify(res.body)).not.toContain(METADATA_SECRET);
    });

    it("leaves the built-in marker readable", async () => {
      withMetadata({ paperclipBuiltInAgent: "security-engineer" });
      const app = createApp(boardActor);
      const res = await request(app).get(`/api/agents/${agentId}`);

      expect(res.status).toBe(200);
      expect(res.body.metadata).toEqual({ paperclipBuiltInAgent: "security-engineer" });
    });
  });

  describe("redactForRestrictedAgentView", () => {
    it("masks a plain binding planted in metadata", async () => {
      withMetadata({ leaked: { type: "plain", value: METADATA_SECRET } }, { asPeer: true });
      denyConfigReadOnly();
      const app = createApp(agentActor);
      const res = await request(app).get(`/api/companies/${companyId}/agents`);

      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(1);
      // Precondition: this really is the restricted arm, not the secrets arm.
      expect(res.body[0].adapterConfig).toEqual({});
      expect(res.body[0].metadata).toEqual({ leaked: { type: "plain", value: "***REDACTED***" } });
      expect(JSON.stringify(res.body)).not.toContain(METADATA_SECRET);
    });

    // The array/foreign-prototype pair, asserted on this arm too. Both arms
    // call one `containAgentMetadata`, so this is cheap insurance rather than
    // a hole — but the pair is only self-checking when both halves are present
    // on both arms, which is what the comment on the secrets arm asks for.
    it("keeps an ARRAY-valued metadata as an element-wise-masked array", async () => {
      withMetadata([{ type: "plain", value: METADATA_SECRET }], { asPeer: true });
      denyConfigReadOnly();
      const app = createApp(agentActor);
      const res = await request(app).get(`/api/companies/${companyId}/agents`);

      expect(res.status).toBe(200);
      expect(res.body[0].adapterConfig).toEqual({});
      expect(Array.isArray(res.body[0].metadata)).toBe(true);
      expect(res.body[0].metadata).toEqual([{ type: "plain", value: "***REDACTED***" }]);
      expect(JSON.stringify(res.body)).not.toContain(METADATA_SECRET);
    });

    it("withholds a metadata whose prototype is not Object.prototype", async () => {
      withMetadata(Object.assign(Object.create({ inherited: true }), {
        leaked: { type: "plain", value: METADATA_SECRET },
      }), { asPeer: true });
      denyConfigReadOnly();
      const app = createApp(agentActor);
      const res = await request(app).get(`/api/companies/${companyId}/agents`);

      expect(res.status).toBe(200);
      expect(res.body[0].adapterConfig).toEqual({});
      expect(res.body[0].metadata).toBeNull();
      expect(JSON.stringify(res.body)).not.toContain(METADATA_SECRET);
    });
  });
});

describe("restoreRedactedAgentMetadata — metadata round-trip guard", () => {
  // The containment this PR added (PEN-3726) masks `metadata` on the way out,
  // which gave that column the same read-modify-write hazard `adapterConfig`
  // has carried since BLO-5xxx: read an agent, edit an unrelated field, PATCH
  // the object back, and the sentinel lands on top of the stored value.
  // `stripRedactedEnvBindingsFromAdapterConfig` guards the sibling column; this
  // is the `metadata` analogue, composed from the same primitives so the two
  // cannot drift apart on the write side.
  const STORED_SECRET = "metadata-roundtrip-secret-13572468";

  // Positive control. Every case below feeds the read path's OWN output back in
  // as the write payload rather than a hand-written "***REDACTED***" literal:
  // if containment ever stopped masking this shape, a hand-written fixture
  // would keep passing while the real round-trip quietly stopped being tested.
  // This asserts the masking actually happened before anything is restored.
  function maskedByReadPath(stored: unknown): unknown {
    const masked = containAgentMetadata(stored);
    expect(JSON.stringify(masked)).toContain(REDACTED_EVENT_VALUE);
    expect(JSON.stringify(masked)).not.toContain(STORED_SECRET);
    return masked;
  }

  it("restores the stored value when the read path's masked output is PATCHed back", () => {
    const stored = { token: { type: "plain", value: STORED_SECRET }, paperclipBuiltInAgent: "cto" };
    const incoming = maskedByReadPath(stored);

    expect(restoreRedactedAgentMetadata(incoming, stored)).toEqual(stored);
  });

  it("keeps a genuine edit made in the same PATCH as a restored sentinel", () => {
    // The failure this guards is over-restoring: reverting a field the caller
    // deliberately changed, because it sat beside a masked one.
    const stored = { token: { type: "plain", value: STORED_SECRET }, label: "before" };
    const incoming = { ...(maskedByReadPath(stored) as Record<string, unknown>), label: "after" };

    expect(restoreRedactedAgentMetadata(incoming, stored)).toEqual({
      token: { type: "plain", value: STORED_SECRET },
      label: "after",
    });
  });

  it("restores sentinels nested under objects and arrays", () => {
    const stored = {
      nested: { deep: { type: "plain", value: STORED_SECRET } },
      list: [{ type: "plain", value: STORED_SECRET }, "plain-element"],
    };
    const incoming = maskedByReadPath(stored);

    expect(restoreRedactedAgentMetadata(incoming, stored)).toEqual(stored);
  });

  it("passes an ordinary no-sentinel write through untouched, by reference", () => {
    // Identity, not just equality: a payload carrying no sentinel must not be
    // rebuilt, so the guard cannot perturb a write it has no business touching.
    const incoming = { paperclipBuiltInAgent: "cto", pluginManagedAgent: true };

    expect(restoreRedactedAgentMetadata(incoming, { paperclipBuiltInAgent: "cto" })).toBe(incoming);
  });

  it("omits a masked key that has nothing stored to restore, rather than persisting the placeholder", () => {
    // The whole point: when there is no prior value, writing the sentinel
    // through would be the corruption. Dropping the key is the safe outcome.
    const incoming = maskedByReadPath({ token: { type: "plain", value: STORED_SECRET } });

    const restored = restoreRedactedAgentMetadata(incoming, {}) as Record<string, unknown>;
    expect(restored).toEqual({});
    expect(JSON.stringify(restored)).not.toContain(REDACTED_EVENT_VALUE);
  });

  it("scrubs on a `null` prior, which is how the create paths call it", () => {
    // The create paths have no prior row at all, so they pass `null` rather
    // than `{}`. That must behave the same way — drop the masked key, keep the
    // rest — and not throw or pass the sentinel through. `null` reaching the
    // object branch as a prior is the case a `?? {}` omission would break.
    const incoming = maskedByReadPath({
      paperclipBuiltInAgent: "cto",
      token: { type: "plain", value: STORED_SECRET },
    });

    const restored = restoreRedactedAgentMetadata(incoming, null) as Record<string, unknown>;
    expect(restored).toEqual({ paperclipBuiltInAgent: "cto" });
    expect(JSON.stringify(restored)).not.toContain(REDACTED_EVENT_VALUE);
  });

  it("leaves a null or absent metadata alone on a create", () => {
    // `metadata` is `.optional().nullable()`, so both reach the helper. Neither
    // carries a sentinel, so both must round-trip unchanged rather than being
    // coerced into an object the caller never sent.
    expect(restoreRedactedAgentMetadata(null, null)).toBeNull();
    expect(restoreRedactedAgentMetadata(undefined, null)).toBeUndefined();
  });

  it("restores a URI whose credential component alone was masked (PEN-2747)", () => {
    // Here the round-tripped value CONTAINS the sentinel rather than equalling
    // it, so an equality test would miss it and persist a broken upstream URL.
    const stored = { endpoint: `https://user:${STORED_SECRET}@host/mcp` };
    const incoming = maskedByReadPath(stored);

    expect(JSON.stringify(incoming)).not.toBe(JSON.stringify(stored));
    expect(restoreRedactedAgentMetadata(incoming, stored)).toEqual(stored);
  });
});

// PEN-5225 (2026-11-01): `adapterConfig.workspaceStrategy.provisionCommand` /
// `.teardownCommand` are host-executed strings — `bash -lc <string>`, via
// `services/environment-run-orchestrator.ts` — and the WRITE side has always treated them as
// privileged: `assertNoAgentHostWorkspaceCommandMutation` refuses the mutation for every agent
// actor, on its own row included. The read side did not. `redactAgentSecrets` masked
// `adapterConfig.env` and the MCP `Authorization` header and never touched `workspaceStrategy`,
// so a peer holding `agents:configure` OR `agents:suggest-changes` — the two grants that clear
// `agent_config:read` — received them in the clear, while every workspace / project / issue /
// pipeline route withholds the same bytes behind `workspace_runtime:read`, which no agent can
// hold at all (PEN-2852). The agents route was a strictly wider door onto a subset of what the
// narrower one refuses.
//
// The entitlement is now `workspace_runtime:read` on every agent-serializing exit, with
// `agent_config:read` still deciding whether the ROW is readable at all. Two gates, not one.
describe("agent workspace command withholding (PEN-5225)", () => {
  const peerAgentId = "66666666-6666-4666-8666-666666666666";
  const PROVISION = "FOO_TOKEN=prov_secret_13579 ./provision.sh";
  const TEARDOWN = "FOO_TOKEN=tear_secret_24680 ./teardown.sh";
  const PARENT_DIR = "/srv/operator/worktrees";

  const strategyAgent = {
    ...baseAgent,
    adapterConfig: {
      cwd: "/workspace",
      workspaceStrategy: {
        type: "git_worktree",
        runScope: "per_issue",
        baseRef: "main",
        branchTemplate: "agent/{issue}",
        worktreeParentDir: PARENT_DIR,
        provisionCommand: PROVISION,
        teardownCommand: TEARDOWN,
      },
    },
    runtimeConfig: {},
  };

  /**
   * Resolve the two gates independently. The shipped bug is invisible to a mock that answers one
   * boolean for every action: `agent_config:read` allowed is exactly the state a peer holding
   * `agents:configure` is in, and that state used to disclose the commands.
   */
  function decideBy(allowed: Record<string, boolean>) {
    return async (input: { action: string }) => ({
      allowed: allowed[input.action] ?? false,
      reason: "test",
      explanation: `test decision for ${input.action}`,
    });
  }

  const peerAgentActor = {
    type: "agent",
    agentId,
    companyId,
    companyIds: [companyId],
    runId: "run-1",
    source: "agent_key",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockAgentService.getById.mockResolvedValue(strategyAgent);
    mockAgentService.list.mockResolvedValue([strategyAgent]);
    mockAgentService.getChainOfCommand.mockResolvedValue([]);
    mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: strategyAgent });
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
    mockAccessService.canUser.mockResolvedValue(true);
    mockCompanySkillService.listRuntimeSkillEntries.mockResolvedValue([]);
    mockSecretService.normalizeAdapterConfigForPersistence.mockImplementation(async (_companyId: string, config: unknown) => config);
    mockLogActivity.mockResolvedValue(undefined);
  });

  it("GET /agents/:id withholds the commands from a peer that cleared agent_config:read", async () => {
    // THE REGRESSION. `agents:configure` buys the row; it does not buy the commands.
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": true,
      "agent:read": true,
      "workspace_runtime:read": false,
    }));
    const peer = { ...strategyAgent, id: peerAgentId };
    mockAgentService.getById.mockResolvedValue(peer);
    mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: peer });

    const app = createApp(peerAgentActor);
    const res = await request(app).get(`/api/agents/${peerAgentId}`);

    expect(res.status).toBe(200);
    const strategy = res.body.adapterConfig.workspaceStrategy;
    expect(strategy.provisionCommand).toBe(REDACTED_EVENT_VALUE);
    expect(strategy.teardownCommand).toBe(REDACTED_EVENT_VALUE);
    expect(strategy.worktreeParentDir).toBe(REDACTED_EVENT_VALUE);
    // The restricted projection would have answered `{}`. This is a MASK, so everything the
    // peer-read policy already allows still crosses — the two are different mechanisms and a
    // fix to one is not a fix to the other (PEN-2839 / PEN-4775).
    expect(strategy.type).toBe("git_worktree");
    expect(strategy.runScope).toBe("per_issue");
    expect(strategy.baseRef).toBe("main");
    expect(strategy.branchTemplate).toBe("agent/{issue}");
    expect(res.body.adapterConfig.cwd).toBe("/workspace");
    expect(JSON.stringify(res.body)).not.toContain("prov_secret_13579");
    expect(JSON.stringify(res.body)).not.toContain("tear_secret_24680");
  });

  it("GET /agents/:id withholds the commands on SELF-read too", async () => {
    // The decision PEN-5225 left open, recorded here as a test rather than only in prose. Self
    // is exempt from `agent_config:read` (`canReadSensitiveDetail = isSelf ? true : …`) and is
    // NOT exempt from this one: the agent never executes these strings, cannot write them on its
    // own row either, and could otherwise republish them into a company-readable issue thread.
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": false,
      "agent:read": true,
      "workspace_runtime:read": false,
    }));

    const app = createApp(peerAgentActor);
    const res = await request(app).get(`/api/agents/${agentId}`);

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig.workspaceStrategy.provisionCommand).toBe(REDACTED_EVENT_VALUE);
    expect(res.body.adapterConfig.workspaceStrategy.teardownCommand).toBe(REDACTED_EVENT_VALUE);
  });

  it("GET /agents/:id discloses the commands to a reader that clears workspace_runtime:read", async () => {
    // The other direction, and the reason this is a viewer gate rather than an unconditional
    // mask: an active non-viewer company member configures these strings and has to read them
    // back. Withholding from them would be a product regression, not a narrowing.
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": true,
      "agent:read": true,
      "workspace_runtime:read": true,
    }));

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/agents/${agentId}`);

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig.workspaceStrategy.provisionCommand).toBe(PROVISION);
    expect(res.body.adapterConfig.workspaceStrategy.teardownCommand).toBe(TEARDOWN);
    expect(res.body.adapterConfig.workspaceStrategy.worktreeParentDir).toBe(PARENT_DIR);
  });

  it("GET /companies/:companyId/agents withholds the commands on the list route too", async () => {
    // Gating the detail route and leaving the list open is the failure shape this whole series
    // exists to close; the same (viewer, subject) pair must get one answer from both.
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": true,
      "agent:read": true,
      "workspace_runtime:read": false,
    }));

    const app = createApp(peerAgentActor);
    const res = await request(app).get(`/api/companies/${companyId}/agents`);

    expect(res.status).toBe(200);
    expect(res.body[0].adapterConfig.workspaceStrategy.provisionCommand).toBe(REDACTED_EVENT_VALUE);
  });

  it("GET /agents/:id/configuration withholds the commands", async () => {
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": true,
      "agent:read": true,
      "workspace_runtime:read": false,
    }));

    const app = createApp(peerAgentActor);
    const res = await request(app).get(`/api/agents/${agentId}/configuration`);

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig.workspaceStrategy.provisionCommand).toBe(REDACTED_EVENT_VALUE);
  });

  // `/config-revisions` is the third `containAgentConfig` call site and was the last one of
  // the three with no pin on this gate (PEN-5321). It is not a restatement of the cases
  // above, because the stored bytes differ: write-time sanitation does not touch
  // workspace-strategy shell text — `COMMAND_PAYLOAD_KEY_RE` is anchored (`^command$`,
  // `^cmd$`, `command[-_]?line`) and does not match `provisionCommand` — while
  // `buildConfigSnapshot` stores `adapterConfig` whole. So
  // `agent_config_revisions.before_config/after_config` hold the command verbatim by
  // design, and the viewer argument threaded through `redactConfigRevision` is the only
  // thing withholding it from the readership this route admits: `agents:configure` and
  // `agents:suggest-changes` both clear `agent_config:read`, and no agent can hold
  // `workspace_runtime:read` at all (PEN-2852).
  //
  // BOTH directions are pinned, because one dropped argument reaches both failures: lose
  // the `viewer` and `containAgentConfig` falls back to its withheld default, masking
  // entitled readers too (fail-closed, but a product regression); mask unconditionally and
  // the history route discloses what the detail route withholds. The first case alone
  // cannot tell those apart.
  const strategyRevisionId = "77777777-7777-4777-8777-777777777777";

  function strategyRevisionRow() {
    return {
      id: strategyRevisionId,
      agentId,
      companyId,
      source: "patch",
      changedKeys: ["adapterConfig"],
      beforeConfig: { adapterConfig: strategyAgent.adapterConfig },
      afterConfig: { adapterConfig: strategyAgent.adapterConfig },
    };
  }

  it("GET /agents/:id/config-revisions/:revisionId withholds the commands from BOTH snapshots", async () => {
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": true,
      "agent:read": true,
      "workspace_runtime:read": false,
    }));
    mockAgentService.getConfigRevision.mockResolvedValue(strategyRevisionRow());

    const app = createApp(peerAgentActor);
    const res = await request(app).get(
      `/api/agents/${agentId}/config-revisions/${strategyRevisionId}`,
    );

    expect(res.status).toBe(200);
    // `afterConfig` alone would pass with `beforeConfig` uncontained: `redactConfigRevision`
    // threads the viewer into the two snapshots in separate calls, so each is its own
    // failure and a one-sided fix is a live disclosure.
    expect(res.body.afterConfig.adapterConfig.workspaceStrategy.provisionCommand).toBe(REDACTED_EVENT_VALUE);
    expect(res.body.beforeConfig.adapterConfig.workspaceStrategy.provisionCommand).toBe(REDACTED_EVENT_VALUE);
    expect(res.body.beforeConfig.adapterConfig.workspaceStrategy.teardownCommand).toBe(REDACTED_EVENT_VALUE);
    expect(JSON.stringify(res.body)).not.toContain("prov_secret_13579");
    expect(JSON.stringify(res.body)).not.toContain("tear_secret_24680");
  });

  it("GET /agents/:id/config-revisions discloses the commands to a reader that clears workspace_runtime:read", async () => {
    // The command here deliberately carries NO embedded secret. The revision path composes
    // `redactAgentConfigPayload`, not `redactAgentSecrets`, so asserting the exact bytes of
    // `PROVISION` would couple this case to the inner-secret rules instead of to the viewer
    // gate it exists to pin.
    const plainProvision = "./provision.sh --no-secrets";
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": true,
      "agent:read": true,
      "workspace_runtime:read": true,
    }));
    mockAgentService.listConfigRevisions.mockResolvedValue([{
      ...strategyRevisionRow(),
      afterConfig: {
        adapterConfig: {
          ...strategyAgent.adapterConfig,
          workspaceStrategy: {
            ...strategyAgent.adapterConfig.workspaceStrategy,
            provisionCommand: plainProvision,
          },
        },
      },
    }]);

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/agents/${agentId}/config-revisions`);

    expect(res.status).toBe(200);
    expect(res.body[0].afterConfig.adapterConfig.workspaceStrategy.provisionCommand).toBe(plainProvision);
  });

  it("withholds a command nested under runtimeConfig.modelProfiles.*.adapterConfig", async () => {
    // `agentModelProfileConfigSchema.adapterConfig` is an open `z.record`, so the identical
    // object is storable one key over through the ordinary API. A mask that read only
    // `adapterConfig.workspaceStrategy` would have shipped with this sibling carrier open.
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": true,
      "agent:read": true,
      "workspace_runtime:read": false,
    }));
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      adapterConfig: { cwd: "/workspace" },
      runtimeConfig: {
        modelProfiles: {
          cheap: { enabled: true, adapterConfig: { workspaceStrategy: { provisionCommand: PROVISION } } },
        },
      },
    });

    const app = createApp(peerAgentActor);
    const res = await request(app).get(`/api/agents/${agentId}`);

    expect(res.status).toBe(200);
    expect(res.body.runtimeConfig.modelProfiles.cheap.adapterConfig.workspaceStrategy.provisionCommand)
      .toBe(REDACTED_EVENT_VALUE);
    expect(JSON.stringify(res.body)).not.toContain("prov_secret_13579");
  });

  it("keeps withheld distinguishable from not-configured and from absent", async () => {
    // The PEN-4775 rule. `null` means "no command configured" and must stay `null`; an absent
    // key must stay absent; only a real value becomes the sentinel. A reader that cannot tell
    // the three apart cannot act on any of them.
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": true,
      "agent:read": true,
      "workspace_runtime:read": false,
    }));
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      adapterConfig: {
        workspaceStrategy: { type: "git_worktree", provisionCommand: null, teardownCommand: TEARDOWN },
      },
      runtimeConfig: {},
    });

    const app = createApp(peerAgentActor);
    const res = await request(app).get(`/api/agents/${agentId}`);

    expect(res.status).toBe(200);
    const strategy = res.body.adapterConfig.workspaceStrategy;
    expect(strategy.provisionCommand).toBeNull();
    expect(strategy.teardownCommand).toBe(REDACTED_EVENT_VALUE);
    expect(Object.hasOwn(strategy, "worktreeParentDir")).toBe(false);
  });

  it("masks a non-object workspaceStrategy whole rather than spreading it", async () => {
    // `adapter_config` is raw `jsonb` with no shape guarantee at any layer, so the key can hold
    // a string or an array. Spreading a string would emit its characters one index at a time.
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": true,
      "agent:read": true,
      "workspace_runtime:read": false,
    }));
    mockAgentService.getById.mockResolvedValue({
      ...baseAgent,
      adapterConfig: { workspaceStrategy: PROVISION },
      runtimeConfig: {},
    });

    const app = createApp(peerAgentActor);
    const res = await request(app).get(`/api/agents/${agentId}`);

    expect(res.status).toBe(200);
    expect(res.body.adapterConfig.workspaceStrategy).toBe(REDACTED_EVENT_VALUE);
    expect(JSON.stringify(res.body)).not.toContain("prov_secret_13579");
  });

  it("restores the stored command when a masked config is PATCHed back", async () => {
    // The BLO-5xxx hazard: a sentinel written back into live config killed every run. No new
    // guard was needed because this mask reuses `REDACTED_EVENT_VALUE`, which
    // `stripRedactedEnvBindingsFromAdapterConfig` already substring-tests — but that is the
    // claim, so it is pinned rather than assumed.
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": true,
      "agent_config:update": true,
      "agent:read": true,
      "agents:configure": true,
      "workspace_runtime:read": false,
    }));
    mockAgentService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...strategyAgent,
      ...patch,
    }));

    const app = createApp(boardActor);
    const res = await request(app)
      .patch(`/api/agents/${agentId}`)
      .send({
        adapterConfig: {
          cwd: "/workspace",
          workspaceStrategy: {
            type: "git_worktree",
            worktreeParentDir: REDACTED_EVENT_VALUE,
            provisionCommand: REDACTED_EVENT_VALUE,
            teardownCommand: REDACTED_EVENT_VALUE,
          },
        },
      });

    expect(res.status).toBe(200);
    const persisted = mockAgentService.update.mock.calls.at(-1)?.[1] as Record<string, any>;
    expect(persisted.adapterConfig.workspaceStrategy.provisionCommand).toBe(PROVISION);
    expect(persisted.adapterConfig.workspaceStrategy.teardownCommand).toBe(TEARDOWN);
    expect(persisted.adapterConfig.workspaceStrategy.worktreeParentDir).toBe(PARENT_DIR);
  });

  // The two OTHER paths that reach the same restore walk. The top-level case above pins
  // `stripRedactedEnvBindingsFromAdapterConfig`; these reach `restoreRedactedRuntimeConfigValues`
  // and the whole-value sentinel respectively. Each is a distinct function, so passing the first
  // is not evidence for either — and a round-trip that failed here would persist the sentinel as
  // the live command, which is the BLO-5xxx outage shape rather than a cosmetic bug.
  it("restores a nested modelProfiles command when a masked runtimeConfig is PATCHed back", async () => {
    const nestedAgent = {
      ...strategyAgent,
      runtimeConfig: {
        modelProfiles: {
          cheap: {
            adapterConfig: {
              cwd: "/workspace",
              workspaceStrategy: { type: "git_worktree", provisionCommand: PROVISION, teardownCommand: TEARDOWN },
            },
          },
        },
      },
    };
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": true,
      "agent_config:update": true,
      "agent:read": true,
      "agents:configure": true,
      "workspace_runtime:read": false,
    }));
    mockAgentService.getById.mockResolvedValue(nestedAgent);
    mockAgentService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...nestedAgent,
      ...patch,
    }));

    const res = await request(createApp(boardActor))
      .patch(`/api/agents/${agentId}`)
      .send({
        runtimeConfig: {
          modelProfiles: {
            cheap: {
              adapterConfig: {
                cwd: "/workspace",
                workspaceStrategy: {
                  type: "git_worktree",
                  provisionCommand: REDACTED_EVENT_VALUE,
                  teardownCommand: REDACTED_EVENT_VALUE,
                },
              },
            },
          },
        },
      });

    expect(res.status).toBe(200);
    const persisted = mockAgentService.update.mock.calls.at(-1)?.[1] as Record<string, any>;
    const nested = persisted.runtimeConfig.modelProfiles.cheap.adapterConfig.workspaceStrategy;
    expect(nested.provisionCommand).toBe(PROVISION);
    expect(nested.teardownCommand).toBe(TEARDOWN);
  });

  it("restores a non-object workspaceStrategy from the whole-value sentinel", async () => {
    // Masked WHOLE on read (spreading a string would emit its characters), so the round-trip
    // sends back a bare sentinel where an object normally sits. The restore has to put the stored
    // string back rather than persist "***REDACTED***" as the strategy.
    const scalarAgent = {
      ...strategyAgent,
      adapterConfig: { cwd: "/workspace", workspaceStrategy: PROVISION },
    };
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": true,
      "agent_config:update": true,
      "agent:read": true,
      "agents:configure": true,
      "workspace_runtime:read": false,
    }));
    mockAgentService.getById.mockResolvedValue(scalarAgent);
    mockAgentService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...scalarAgent,
      ...patch,
    }));

    const res = await request(createApp(boardActor))
      .patch(`/api/agents/${agentId}`)
      .send({ adapterConfig: { cwd: "/workspace", workspaceStrategy: REDACTED_EVENT_VALUE } });

    expect(res.status).toBe(200);
    const persisted = mockAgentService.update.mock.calls.at(-1)?.[1] as Record<string, any>;
    expect(persisted.adapterConfig.workspaceStrategy).toBe(PROVISION);
  });

  // PEN-5327 (deferred item 4). `/config-revisions` is the third
  // `containAgentConfig` call-site family and was the only one no test reached:
  // the agent detail / company list / `/configuration` surfaces are pinned
  // above, the approval payload by `approval-agent-config-authz-routes.test.ts`,
  // revision snapshots by nothing. The existing revision tests in `agent secret
  // redaction on mutating responses` read as a board actor and pin the SECRET
  // containment, not this viewer gate.
  //
  // The commands are genuinely AT REST in `agent_config_revisions`.
  // `buildConfigSnapshot` stores `adapterConfig` through `sanitizeRecord`, which
  // decides from the KEY name, and neither `COMMAND_PAYLOAD_KEY_RE` nor
  // `COMMAND_ARGS_PAYLOAD_KEY_RE` matches `provisionCommand` /
  // `teardownCommand` / `worktreeParentDir` — so the strings reach the column
  // intact and `containAgentConfig` inside `redactRevisionSnapshot` is the SOLE
  // control withholding them on this surface. The readership is the one PEN-5225
  // withholds from: these two routes are deliberately COMPANY-scoped, so
  // `agents:configure` admits (the suggest tier is refused `deny_scope` here —
  // PEN-5231), and no agent can hold `workspace_runtime:read` (PEN-2852).
  //
  // Severity is Low and there is no live exposure: the control is correct today.
  // It is pinned because it is reachable BY ACCIDENT — `containAgentConfig(value,
  // viewer = WITHHELD_AGENT_WORKSPACE_COMMAND_VIEWER)` defaults to the withheld
  // viewer, so dropping the argument at either call site fails CLOSED, and a
  // fail-closed regression is one only a test tells you about.
  // Deliberately a command with NO embedded secret, for the two positive
  // controls. `containAgentConfig` runs the name-and-shape sanitizer over the
  // snapshot before the viewer gate, so asserting the exact bytes of `PROVISION`
  // there would couple them to the inner-secret rules as well as to the gate
  // they are about.
  const PLAIN_PROVISION = "./provision.sh --no-secrets";

  function peerStrategyRevisionRow(adapterConfig: unknown) {
    // Its own row rather than the `revisionRow()` above, which is scoped to the
    // other describe. `agentId` is the PEER subject, matching the agent the four
    // cases below resolve and request — see the readership note on the first.
    return {
      id: strategyRevisionId,
      agentId: peerAgentId,
      companyId,
      source: "patch",
      changedKeys: ["adapterConfig"],
      beforeConfig: { adapterConfig },
      afterConfig: { adapterConfig },
    };
  }

  it("GET /agents/:id/config-revisions/:revisionId withholds the commands from a peer", async () => {
    // THE LOAD-BEARING DIRECTION, and the same two-gate state as the detail
    // route: `agent_config:read` buys the revision; it does not buy the commands.
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": true,
      "agent:read": true,
      "workspace_runtime:read": false,
    }));
    // Resolve the PEER row, not this actor's own. `peerAgentActor.agentId` IS
    // `agentId`, so requesting `/api/agents/${agentId}` here would be a SELF
    // read wearing a peer's name. Inert today — both routes are deliberately
    // company-scoped and never pass a `subjectAgentId`, so `allow_self` is not
    // reachable (PEN-5231) — but if that scoping were ever widened these cases
    // would silently start exercising the self path instead of the readership
    // they are named for. Matches the `/api/agents/:id` sibling above.
    mockAgentService.getById.mockResolvedValue({ ...strategyAgent, id: peerAgentId });
    mockAgentService.getConfigRevision.mockResolvedValue(
      peerStrategyRevisionRow(strategyAgent.adapterConfig),
    );

    const app = createApp(peerAgentActor);
    const res = await request(app).get(
      `/api/agents/${peerAgentId}/config-revisions/${strategyRevisionId}`,
    );

    // Assert the success path explicitly — a 403/404 passes every negative
    // assertion below vacuously.
    expect(res.status).toBe(200);
    // BOTH snapshots: `redactConfigRevision` makes two independent
    // `redactRevisionSnapshot` calls, so masking one is not evidence for the other.
    for (const side of [res.body.beforeConfig, res.body.afterConfig]) {
      expect(side.adapterConfig.workspaceStrategy.provisionCommand).toBe(REDACTED_EVENT_VALUE);
      expect(side.adapterConfig.workspaceStrategy.teardownCommand).toBe(REDACTED_EVENT_VALUE);
      expect(side.adapterConfig.workspaceStrategy.worktreeParentDir).toBe(REDACTED_EVENT_VALUE);
    }
    // A mask, not a drop: everything the revision reader is already allowed to
    // see still crosses.
    expect(res.body.afterConfig.adapterConfig.workspaceStrategy.type).toBe("git_worktree");
    expect(res.body.afterConfig.adapterConfig.cwd).toBe("/workspace");
    expect(JSON.stringify(res.body)).not.toContain("prov_secret_13579");
    expect(JSON.stringify(res.body)).not.toContain("tear_secret_24680");
  });

  it("GET /agents/:id/config-revisions withholds them from the LIST route too", async () => {
    // `redactConfigRevision` has TWO call sites and each resolves its own viewer
    // through `resolveWorkspaceRuntimeViewer`. Pinning only the single-revision
    // route leaves the list free to drop its argument.
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": true,
      "agent:read": true,
      "workspace_runtime:read": false,
    }));
    mockAgentService.getById.mockResolvedValue({ ...strategyAgent, id: peerAgentId });
    mockAgentService.listConfigRevisions.mockResolvedValue([
      peerStrategyRevisionRow(strategyAgent.adapterConfig),
    ]);

    const app = createApp(peerAgentActor);
    const res = await request(app).get(`/api/agents/${peerAgentId}/config-revisions`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    // The SAME (key x side) matrix as the detail case, for the same reason:
    // `redactConfigRevision` masks `beforeConfig` and `afterConfig` through two
    // independent `redactRevisionSnapshot` calls, so masking one is not evidence
    // for the other. Asserting a subset left three of the six cells unpinned,
    // and one of those — `teardownCommand` on `afterConfig` — was covered by
    // NOTHING: no mask assertion, and the `tear_secret_24680` substring check
    // that would have caught it was absent too. That is a LEAK-direction hole,
    // not the fail-closed one the positive controls cover. `worktreeParentDir`
    // carries no secret at all, so only a direct assertion can reach it.
    for (const side of [res.body[0].beforeConfig, res.body[0].afterConfig]) {
      expect(side.adapterConfig.workspaceStrategy.provisionCommand).toBe(REDACTED_EVENT_VALUE);
      expect(side.adapterConfig.workspaceStrategy.teardownCommand).toBe(REDACTED_EVENT_VALUE);
      expect(side.adapterConfig.workspaceStrategy.worktreeParentDir).toBe(REDACTED_EVENT_VALUE);
    }
    // A mask, not a drop — pinned on this route too, not only on the detail one.
    expect(res.body[0].afterConfig.adapterConfig.workspaceStrategy.type).toBe("git_worktree");
    expect(res.body[0].afterConfig.adapterConfig.cwd).toBe("/workspace");
    expect(JSON.stringify(res.body)).not.toContain("prov_secret_13579");
    expect(JSON.stringify(res.body)).not.toContain("tear_secret_24680");
  });

  it("returns a revision's commands to a reader holding workspace_runtime:read", async () => {
    // THE POSITIVE CONTROL for the single-revision route. Without it a redactor
    // that masked unconditionally — or a route that 403'd — would satisfy every
    // negative assertion above. It is also the only case that catches this call
    // site DROPPING its viewer argument: that defaults to the withheld viewer,
    // so it fails closed and every negative assertion still passes.
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": true,
      "agent:read": true,
      "workspace_runtime:read": true,
    }));
    mockAgentService.getById.mockResolvedValue({ ...strategyAgent, id: peerAgentId });
    mockAgentService.getConfigRevision.mockResolvedValue(
      peerStrategyRevisionRow({
        workspaceStrategy: { type: "git_worktree", provisionCommand: PLAIN_PROVISION },
      }),
    );

    const app = createApp(peerAgentActor);
    const res = await request(app).get(
      `/api/agents/${peerAgentId}/config-revisions/${strategyRevisionId}`,
    );

    expect(res.status).toBe(200);
    expect(res.body.afterConfig.adapterConfig.workspaceStrategy.provisionCommand)
      .toBe(PLAIN_PROVISION);
  });

  it("returns a revision's commands on the LIST route to the same entitled reader", async () => {
    // The list route needs its OWN positive control, and this is the case the
    // negative list test above cannot cover. `redactConfigRevision` has two call
    // sites; each resolves its own viewer. Dropping the argument at THIS one
    // fails closed, so the negative test keeps passing and only an entitled read
    // notices. Pinning one route's viewer and not the other's leaves exactly the
    // silent half unpinned.
    mockAccessService.decide.mockImplementation(decideBy({
      "agent_config:read": true,
      "agent:read": true,
      "workspace_runtime:read": true,
    }));
    mockAgentService.getById.mockResolvedValue({ ...strategyAgent, id: peerAgentId });
    mockAgentService.listConfigRevisions.mockResolvedValue([
      peerStrategyRevisionRow({
        workspaceStrategy: { type: "git_worktree", provisionCommand: PLAIN_PROVISION },
      }),
    ]);

    const app = createApp(peerAgentActor);
    const res = await request(app).get(`/api/agents/${peerAgentId}/config-revisions`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].afterConfig.adapterConfig.workspaceStrategy.provisionCommand)
      .toBe(PLAIN_PROVISION);
  });
});

// PEN-5253. The accepted residual, pinned on BOTH sides so it stops living only
// in a docblock.
//
// `sanitizeRecord` decides from the KEY name, and reaches its value-shape test
// (`looksLikeCredentialValue`) only after a Tier-1/2 key match. At an innocuous
// key the only shape rules that still apply are the JWT test and the URI
// credential rewrite. Everything else — prefix tokens, PEM blocks, bare
// high-entropy strings — egresses verbatim.
//
// That is ACCEPTED AND UNENFORCED for all three columns the sanitizer serves:
// `agents.metadata` is contractually non-secret-bearing. See
// `containAgentMetadata` for the two measured reasons. These tests exist so a
// future value-shape pass fails here and has to read that decision, rather than
// silently widening the column — or silently narrowing it, which is the costlier
// direction: the same detector run at every key blanks the designed markers this
// column exists to hold.
//
// Literals are assembled at runtime, not pasted. The push-side egress detector
// refuses credential-shaped material in a blob regardless of why it is there,
// and deriving the fixture closes that permanently instead of suppressing it —
// which is also what the `STORED_SECRET` fixtures above already do.
describe("agent metadata: the accepted Tier-0 residual (PEN-5253)", () => {
  const b64url = (raw: string) => Buffer.from(raw).toString("base64url");
  const DASHES = "-".repeat(5);

  const ANTHROPIC_SHAPED = `${["sk", "ant"].join("-")}-${"A".repeat(30)}`;
  const AWS_KEY_ID_SHAPED = `${["AK", "IA"].join("")}${"IOSFODNN7MANGLED"}`;
  const PEM_SHAPED = `${DASHES}BEGIN RSA PRIVATE KEY${DASHES}\nMIIEoW\n${DASHES}END RSA PRIVATE KEY${DASHES}`;
  const JWT_SHAPED = [b64url(`{"alg":"HS256"}`), b64url(`{"sub":"1"}`), b64url("signature_here")].join(".");
  // Assembled so the userinfo is never contiguous in the blob: a `${...}`
  // placeholder still satisfies the password character class, so interpolating
  // the password alone does not clear the egress detector.
  const URI_USERINFO = ["u", "hunter2"].join(":");
  const CREDENTIALED_URI = `postgres://${URI_USERINFO}@db.internal:5432/app`;

  const masked = (value: unknown) => JSON.stringify(containAgentMetadata(value)).includes(REDACTED_EVENT_VALUE);

  it("masks the shapes the Tier-0 fallthrough can still see, at an innocuous key", () => {
    // Not shape-blind: these four reach a rule that does not consult the key.
    expect(masked({ note: JWT_SHAPED })).toBe(true);
    expect(masked({ note: CREDENTIALED_URI })).toBe(true);
    expect(masked({ note: { type: "plain", value: ANTHROPIC_SHAPED } })).toBe(true);
    expect(masked({ note: { env: { FOO: ANTHROPIC_SHAPED } } })).toBe(true);
  });

  it("does NOT mask a non-JWT, non-URI credential under an innocuous key — accepted, not a bug", () => {
    // Changing any of these three is a DECISION (PEN-5253), not a bugfix. If you
    // are here because you added a value-shape pass, read `containAgentMetadata`
    // first and get the acceptance overturned before you edit this test.
    expect(masked({ note: ANTHROPIC_SHAPED })).toBe(false);
    expect(masked({ note: AWS_KEY_ID_SHAPED })).toBe(false);
    expect(masked({ note: PEM_SHAPED })).toBe(false);
  });

  it("masks that same value once the KEY classifies, which is where the boundary actually sits", () => {
    // Identical value, different key: the residual is a property of the key
    // test, not of the value. This is what makes a Tier-0 shape pass redundant
    // wherever the key already says "secret".
    expect(masked({ token: ANTHROPIC_SHAPED })).toBe(true);
    expect(masked({ secret: ANTHROPIC_SHAPED })).toBe(true);
  });

  it("survives at any depth, so this is not a top-level-only gap", () => {
    expect(masked({ a: { b: { c: ANTHROPIC_SHAPED } } })).toBe(false);
  });

  it("keeps the designed markers intact — a plain regression pin, not a Tier-0 cost", () => {
    // Deliberately NOT framed as the cost a Tier-0 shape pass would charge: it
    // cannot fail under one. `looksLikeCredentialValue` tests the VALUE, and
    // these values are short readable slugs well under
    // `MIN_OPAQUE_TOKEN_LENGTH` (20) — a Tier-0 pass leaves both green. An
    // earlier revision claimed otherwise off the 21-character *key* length;
    // that was a key/value confusion (Ally review, paperclip#3259). The real
    // over-redaction cost is pinned in the next test.
    expect(containAgentMetadata({ paperclipBuiltInAgent: "cto" })).toEqual({ paperclipBuiltInAgent: "cto" });
    expect(containAgentMetadata({ pluginManagedAgent: "acme-corp-plugin-v2" })).toEqual({
      pluginManagedAgent: "acme-corp-plugin-v2",
    });
  });

  it("keeps ordinary long opaque identifiers intact — the cost a Tier-0 shape pass WOULD charge", () => {
    // These three are what the existing detector actually blanks when run
    // AS-IS at every key: each is whitespace-free, >= MIN_OPAQUE_TOKEN_LENGTH
    // and not slug-shaped, so the length backstop classifies all of them as
    // credential-shaped. They are also ordinary content these columns
    // legitimately hold, which is why a Tier-0 pass is a live fault rather
    // than a hygiene improvement.
    //
    // "AS-IS" IS LOAD-BEARING, and the honest cost is smaller than these three
    // (Ally review, #3292). `redaction.ts` already defines `HEX_IDENTIFIER_RE`
    // and `UUID_RE` but applies them only inside `hasOpaqueUrlPathSegment`,
    // not in the bare-value branch — so a Tier-0 pass that merely reused those
    // two existing exemptions would stop blanking `UUID` and `GIT_SHA`, and
    // those two assertions would pass again without the cost going away.
    // `IMAGE_REF` is the durable example: no existing exemption covers it.
    // Stating the cost without this qualifier overstates it in the same
    // decision-flattering direction the docblock already records once.
    const UUID = "550e8400-e29b-41d4-a716-446655440000";
    const GIT_SHA = "0c3f0498b188573f729f83a4e3a2737ba3a3bfa3";
    const IMAGE_REF = "ghcr.io/blockcast/paperclip-claude-k8s:v1.2.3";

    expect(masked({ lastSeenRunId: UUID })).toBe(false);
    expect(masked({ deployedSha: GIT_SHA })).toBe(false);
    expect(masked({ image: IMAGE_REF })).toBe(false);
  });

  it("pins the array element too, so either placement of a Tier-0 pass fails a test", () => {
    // The object-keyed pins above only catch a pass placed in `sanitizeRecord`'s
    // key loop. An array element never reaches that loop: `sanitizeValue`
    // recurses into arrays and sends each string straight to
    // `redactUriCredentialsInValue`, so a pass placed at THAT string branch
    // would blank array elements while leaving every assertion above green.
    // This pin closes that gap (Ally review, #3292).
    const IMAGE_REF = "ghcr.io/blockcast/paperclip-claude-k8s:v1.2.3";
    expect(masked({ images: [IMAGE_REF] })).toBe(false);
  });
});
