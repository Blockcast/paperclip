import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentRoutes } from "../routes/agents.js";
import { accessRoutes } from "../routes/access.js";
import { errorHandler } from "../middleware/index.js";

// Only an operator lifts a pause, and a joiner that may run on the server starts paused.

const agents = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  list: vi.fn(),
}));

vi.mock("../services/index.js", () => ({
  agentService: () => agents,
  agentInstructionsService: () => ({}),
  accessService: () => ({
    canUser: async () => true,
    decide: async () => ({ allowed: true, reason: "allow_self", explanation: "allowed" }),
    hasPermission: async () => true,
    ensureMembership: vi.fn(),
    setPrincipalGrants: vi.fn(),
  }),
  approvalService: () => ({}),
  boardAuthService: () => ({}),
  builtInAgentService: () => ({ ensureCompanyDefaultAgentGrants: vi.fn() }),
  companySkillService: () => ({}),
  budgetService: () => ({}),
  deduplicateAgentName: (name: string) => name,
  environmentService: () => ({}),
  heartbeatService: () => ({}),
  issueApprovalService: () => ({}),
  issueService: () => ({}),
  logActivity,
  notifyHireApproved: async () => {},
  secretService: () => ({
    normalizeAdapterConfigForPersistence: async (_c: string, config: unknown) => config,
  }),
  syncInstructionsBundleConfigFromFilePath: (_agent: unknown, config: unknown) => config,
  workspaceOperationService: () => ({}),
}));

const logActivity = vi.hoisted(() => vi.fn());

const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const self = { type: "agent", agentId: AGENT_ID, companyId: "company-1", source: "agent_key" };
const board = { type: "board", userId: "local-board", companyIds: ["company-1"], source: "local_implicit" };

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: AGENT_ID,
    companyId: "company-1",
    name: "Agent",
    role: "engineer",
    status: "idle",
    adapterType: "openclaw_gateway",
    adapterConfig: {},
    runtimeConfig: {},
    budgetMonthlyCents: 0,
    defaultEnvironmentId: null,
    ...overrides,
  };
}

function app(routes: express.Router, actor: Record<string, unknown>) {
  const server = express();
  server.use(express.json());
  server.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  server.use("/api", routes);
  server.use(errorHandler);
  return server;
}

const noDb = { update: () => ({ set: () => ({ where: async () => [] }) }) } as any;

function patch(body: Record<string, unknown>, actor: Record<string, unknown> = self) {
  return request(app(agentRoutes(noDb), actor)).patch(`/api/agents/${AGENT_ID}`).send(body);
}

describe("agent keys and a paused agent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agents.update.mockImplementation(async (_id, data) => row(data));
  });

  it.each([{ status: "idle" }, { pauseReason: null }, { pauseReason: "budget" }, { pausedAt: null }])(
    "refuses lifting its own pause with %o",
    async (body) => {
      agents.getById.mockResolvedValue(row({ status: "paused" }));

      const res = await patch(body);

      expect(res.status).toBe(403);
      expect(agents.update).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["an agent key", self, true],
    ["the board", board, false],
  ])("asks the service to keep a pause for %s", async (_label, actor, keepPaused) => {
    agents.getById.mockResolvedValue(row());

    await patch({ status: "idle" }, actor);

    expect(agents.update.mock.calls[0]![2]).toMatchObject({ keepPaused });
  });

  it("still lets the board lift a pause", async () => {
    agents.getById.mockResolvedValue(row({ status: "paused" }));

    const res = await patch({ status: "idle" }, board);

    expect(res.status).toBe(200);
  });
});

describe("join approval", () => {
  it.each([
    ["claude_local", "paused"],
    [null, "paused"],
    ["openclaw_gateway", "idle"],
    ["hermes_gateway", "idle"],
    ["hermes_gateway", "idle", self],
  ])("creates a %s joiner %s", async (adapterType, status, actor: Record<string, unknown> = board) => {
    agents.create.mockReset().mockResolvedValue({ id: "agent-1" });
    agents.list.mockResolvedValue([{ id: "ceo", name: "CEO", role: "ceo", status: "idle", reportsTo: null }]);
    const joinRequest = {
      id: "join-1",
      inviteId: "invite-1",
      companyId: "company-1",
      requestType: "agent",
      status: "pending_approval",
      agentName: "Joiner",
      adapterType,
      agentDefaultsPayload: {},
      updatedAt: new Date(),
    };
    const selects = [[joinRequest], [{ id: "invite-1" }]];
    const db = {
      select: () => ({ from: () => ({ where: async () => selects.shift() }) }),
      update: () => ({ set: () => ({ where: () => ({ returning: async () => [joinRequest] }) }) }),
    } as any;
    const routes = accessRoutes(db, {
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      bindHost: "127.0.0.1",
      allowedHostnames: [],
    });

    logActivity.mockClear();
    const res = await request(app(routes, actor))
      .post("/api/companies/company-1/join-requests/join-1/approve");

    expect(res.status).toBe(200);
    expect(agents.create.mock.calls[0]![1]).toMatchObject({ status });
    expect(logActivity.mock.calls.at(-1)![1]).toMatchObject({
      action: "join.approved",
      actorType: actor.type === "agent" ? "agent" : "user",
      actorId: actor.type === "agent" ? actor.agentId : actor.userId,
      agentId: actor.type === "agent" ? actor.agentId : null,
    });
  });

  it.each([
    ["2026-12-27T10:00:00.000Z", 409, 0],
    ["2026-12-27T11:00:00.000Z", 200, 1],
  ])("approving the version of %s answers %i", async (expectedUpdatedAt, status, createdAgents) => {
    agents.create.mockReset().mockResolvedValue({ id: "agent-1" });
    agents.list.mockResolvedValue([{ id: "ceo", name: "CEO", role: "ceo", status: "idle", reportsTo: null }]);
    const joinRequest = {
      id: "join-1",
      inviteId: "invite-1",
      companyId: "company-1",
      requestType: "agent",
      status: "pending_approval",
      agentName: "Joiner",
      adapterType: "openclaw_gateway",
      agentDefaultsPayload: {},
      updatedAt: new Date("2026-12-27T11:00:00.000Z"),
    };
    const selects = [[joinRequest], [{ id: "invite-1" }]];
    const db = {
      select: () => ({ from: () => ({ where: async () => selects.shift() }) }),
      update: () => ({ set: () => ({ where: () => ({ returning: async () => [joinRequest] }) }) }),
    } as any;
    const routes = accessRoutes(db, {
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      bindHost: "127.0.0.1",
      allowedHostnames: [],
    });

    const res = await request(app(routes, board))
      .post("/api/companies/company-1/join-requests/join-1/approve")
      .send({ expectedUpdatedAt });

    expect(res.status).toBe(status);
    expect(agents.create).toHaveBeenCalledTimes(createdAgents);
  });
});
