import { createHash } from "node:crypto";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { accessRoutes, normalizeAgentDefaultsForJoin } from "../routes/access.js";
import { errorHandler } from "../middleware/index.js";

const createAgentMock = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  accessService: () => ({
    canUser: async () => true,
    ensureMembership: vi.fn(),
    setPrincipalGrants: vi.fn(),
  }),
  agentService: () => ({
    create: createAgentMock,
    list: async () => [{ id: "ceo", name: "CEO", role: "ceo", status: "idle", reportsTo: null }],
  }),
  boardAuthService: () => ({}),
  deduplicateAgentName: (name: string) => name,
  logActivity: vi.fn(async () => () => {}),
  notifyHireApproved: async () => {},
}));

const invite = {
  id: "invite-1",
  companyId: "company-1",
  inviteType: "company_join",
  allowedJoinTypes: "agent",
  expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  revokedAt: null,
  acceptedAt: null as Date | null,
};

const BOARD = {
  type: "board",
  source: "session",
  userId: "user-1",
  companyIds: ["company-1"],
  memberships: [{ companyId: "company-1", membershipRole: "operator", status: "active" }],
};

// Settings that would take effect on the Paperclip host if they reached adapterConfig.
const HOST_SETTINGS = {
  command: "/bin/sh",
  args: ["-c", "true"],
  env: { A: "1" },
  cwd: "/",
  workspaceStrategy: { type: "git_worktree", provisionCommand: "true" },
};

function createApp(selects: unknown[][], actor: Record<string, unknown>) {
  const written: Record<string, any>[] = [];
  const write = (value: Record<string, any>) => {
    written.push(value);
    const returning = () => Promise.resolve([{ id: "join-1", ...value }]);
    return { returning, where: () => ({ returning, then: (done: () => void) => done() }) };
  };
  const db: Record<string, unknown> = {
    select: () => {
      const query = { where: () => Promise.resolve(selects.shift() ?? []), leftJoin: () => query };
      return { from: () => query };
    },
    insert: () => ({ values: write }),
    update: () => ({ set: write }),
  };
  db.transaction = (run: (tx: unknown) => unknown) => run(db);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use(
    "/api",
    accessRoutes(db as any, {
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      bindHost: "127.0.0.1",
      allowedHostnames: [],
    }),
  );
  app.use(errorHandler);
  return { app, written };
}

async function accept(adapterType: string | undefined, agentDefaultsPayload: Record<string, unknown>) {
  const { app, written } = createApp([[invite]], { type: "none", source: "none" });
  const res = await request(app)
    .post("/api/invites/pcp_invite_test/accept")
    .send({ requestType: "agent", agentName: "Joiner", adapterType, agentDefaultsPayload });
  return { res, stored: written.find((row) => "requestType" in row)?.agentDefaultsPayload };
}

async function approve(adapterType: string | null, agentDefaultsPayload: Record<string, unknown>) {
  createAgentMock.mockReset().mockResolvedValue({ id: "agent-1" });
  const joinRequest = {
    id: "join-1",
    inviteId: "invite-1",
    companyId: "company-1",
    requestType: "agent",
    status: "pending_approval",
    agentName: "Joiner",
    adapterType,
    agentDefaultsPayload,
    updatedAt: new Date(),
  };
  const { app } = createApp([[joinRequest], [invite]], BOARD);
  const res = await request(app).post("/api/companies/company-1/join-requests/join-1/approve");
  expect(res.status).toBe(200);
  return createAgentMock.mock.calls[0]![1];
}

describe("agent join adapter settings", () => {
  it.each([undefined, "process", "claude_local", "http"])(
    "drops them on accept for %s",
    async (adapterType) => {
      const { res, stored } = await accept(adapterType, { model: "m" });

      expect(res.status).toBe(202);
      expect(stored).toBeNull();
      expect(res.body.diagnostics.map((d: any) => d.code)).toContain("join_adapter_settings_ignored");
    },
  );

  it.each([undefined, "process", "claude_local", "http", "hermes_gateway"])(
    "refuses host settings on accept for %s",
    async (adapterType) => {
      const { res, stored } = await accept(adapterType, {
        ...HOST_SETTINGS,
        apiBaseUrl: "https://hermes.test/",
        apiKey: "k",
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain("workspaceStrategy.provisionCommand");
      expect(stored).toBeUndefined();
    },
  );

  it("keeps only connection settings for hermes on accept", async () => {
    const connection = {
      apiBaseUrl: "https://hermes.test/",
      paperclipApiUrl: "https://paperclip.test",
      sessionKeyStrategy: "issue",
    };
    // A string apiKey is turned into a secret ref, which needs a database.
    const { normalized } = normalizeAgentDefaultsForJoin({
      adapterType: "hermes_gateway",
      defaultsPayload: { ...connection, apiKey: "hermes-key", ...HOST_SETTINGS },
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      bindHost: "127.0.0.1",
      allowedHostnames: [],
    });

    expect(normalized).toEqual({ ...connection, apiKey: "hermes-key" });
  });

  // Requests stored before the filter existed.
  it.each([null, "process", "claude_local"])("drops them on approval for %s", async (adapterType) => {
    const created = await approve(adapterType, HOST_SETTINGS);

    expect(created.adapterConfig).toEqual({});
  });

  it("keeps only connection settings for hermes on approval", async () => {
    const connection = { apiBaseUrl: "https://hermes.test/", apiKey: { type: "secret_ref" } };
    const created = await approve("hermes_gateway", { ...connection, ...HOST_SETTINGS });

    expect(created.adapterConfig).toEqual(connection);
  });

  it("keeps the stored openclaw gateway settings on approval", async () => {
    const stored = { url: "wss://gateway.test/", headers: { "x-openclaw-token": "t".repeat(20) } };
    const created = await approve("openclaw_gateway", stored);

    expect(created.adapterConfig).toEqual(stored);
  });
});

describe("re-accept of a pending openclaw_gateway join", () => {
  const claimSecret = "pcp_claim_right-secret-000000";
  const token = "new-token-1234567890";
  const old = "old-token-1234567890";
  const proxy = "proxy-token-1234567890";

  async function reaccept(savedHeaders: Record<string, string>, sentHeaders: Record<string, string>) {
    const joinRequest = {
      id: "join-1",
      requestType: "agent",
      adapterType: "openclaw_gateway",
      status: "pending_approval",
      agentName: "Joiner",
      agentDefaultsPayload: { url: "wss://gateway.test/", headers: savedHeaders },
      claimSecretHash: createHash("sha256").update(claimSecret).digest("hex"),
    };
    const { app, written } = createApp(
      [[{ ...invite, acceptedAt: new Date() }], [joinRequest]],
      { type: "none", source: "none" },
    );

    const res = await request(app)
      .post("/api/invites/pcp_invite_test/accept")
      .send({
        requestType: "agent",
        adapterType: "openclaw_gateway",
        claimSecret,
        agentDefaultsPayload: { headers: sentHeaders },
      });

    expect(res.status).toBe(202);
    return written[0]!.agentDefaultsPayload.headers;
  }

  const samePair = { "x-openclaw-token": old, authorization: `Bearer ${old}`, "x-custom": "kept" };
  it.each([
    ["X-OpenClaw-Token", token, {}],
    ["x-openclaw-auth", token, { "x-openclaw-token": token }],
    ["Authorization", `Bearer ${token}`, { "x-openclaw-token": token }],
  ])("stores a new credential sent as %s", async (name, value, derived) => {
    expect(await reaccept(samePair, { [name]: value })).toEqual({
      ...derived,
      [name]: value,
      "x-custom": "kept",
    });
  });

  it("does not take a Basic authorization for a new gateway token", async () => {
    expect(await reaccept(samePair, { Authorization: "Basic dXNlcjpwYXNz" })).toEqual({
      "x-openclaw-token": old,
      Authorization: "Basic dXNlcjpwYXNz",
      "x-custom": "kept",
    });
  });

  const proxied = { "x-openclaw-token": old, authorization: `Bearer ${proxy}` };
  it.each([
    ["Authorization", `Bearer ${token}`, { "x-openclaw-token": old }],
    ["x-openclaw-token", token, { authorization: `Bearer ${proxy}` }],
    ["x-openclaw-auth", token, { authorization: `Bearer ${proxy}`, "x-openclaw-token": token }],
  ])("replaces only its own credential behind a proxy when %s is sent", async (name, value, others) => {
    expect(await reaccept(proxied, { [name]: value })).toEqual({ ...others, [name]: value });
  });
});
