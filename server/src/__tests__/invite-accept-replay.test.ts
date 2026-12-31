import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, invites, joinRequests } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  accessRoutes,
  buildJoinDefaultsPayloadForAccept,
  canReplayOpenClawGatewayInviteAccept,
  mergeJoinDefaultsPayloadForReplay,
} from "../routes/access.js";
import { errorHandler } from "../middleware/index.js";
import { conflict } from "../errors.js";

const accessServiceMock = vi.hoisted(() => ({
  isInstanceAdmin: vi.fn(),
  canUser: vi.fn(),
  hasPermission: vi.fn(),
  decide: vi.fn(),
  ensureMembership: vi.fn(),
  setPrincipalGrants: vi.fn(),
}));
const agentServiceMock = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
  list: vi.fn(),
  create: vi.fn(),
  remove: vi.fn(),
}));
const cleanupMock = vi.hoisted(() => vi.fn());
const logActivityMock = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  accessService: () => accessServiceMock,
  agentService: () => agentServiceMock,
  boardAuthService: () => ({}),
  heartbeatService: () => ({}),
  deduplicateAgentName: (name: string) => name,
  logActivity: logActivityMock,
  notifyHireApproved: vi.fn(async () => undefined),
}));
vi.mock("../services/agent-adapter-change.js", () => ({
  cleanupIfAdapterTypeChangeOwed: cleanupMock,
}));

describe("canReplayOpenClawGatewayInviteAccept", () => {
  it("allows replay only for openclaw_gateway agent joins in pending or approved state", () => {
    expect(
      canReplayOpenClawGatewayInviteAccept({
        requestType: "agent",
        adapterType: "openclaw_gateway",
        existingJoinRequest: {
          requestType: "agent",
          adapterType: "openclaw_gateway",
          status: "pending_approval",
        },
      }),
    ).toBe(true);

    expect(
      canReplayOpenClawGatewayInviteAccept({
        requestType: "agent",
        adapterType: "openclaw_gateway",
        existingJoinRequest: {
          requestType: "agent",
          adapterType: "openclaw_gateway",
          status: "approved",
        },
      }),
    ).toBe(true);

    expect(
      canReplayOpenClawGatewayInviteAccept({
        requestType: "agent",
        adapterType: "openclaw_gateway",
        existingJoinRequest: {
          requestType: "agent",
          adapterType: "openclaw_gateway",
          status: "rejected",
        },
      }),
    ).toBe(false);

    expect(
      canReplayOpenClawGatewayInviteAccept({
        requestType: "human",
        adapterType: "openclaw_gateway",
        existingJoinRequest: {
          requestType: "agent",
          adapterType: "openclaw_gateway",
          status: "pending_approval",
        },
      }),
    ).toBe(false);
  });
});

describe("mergeJoinDefaultsPayloadForReplay", () => {
  it("merges replay payloads and allows gateway token override", () => {
    const merged = mergeJoinDefaultsPayloadForReplay(
      {
        url: "ws://old.example:18789",
        paperclipApiUrl: "http://host.docker.internal:3100",
        headers: {
          "x-openclaw-token": "old-token-1234567890",
          "x-custom": "keep-me",
        },
      },
      {
        paperclipApiUrl: "https://paperclip.example.com",
        headers: {
          "x-openclaw-token": "new-token-1234567890",
        },
      },
    );

    const normalized = buildJoinDefaultsPayloadForAccept({
      adapterType: "openclaw_gateway",
      defaultsPayload: merged,
      inboundOpenClawAuthHeader: null,
    }) as Record<string, unknown>;

    expect(normalized.url).toBe("ws://old.example:18789");
    expect(normalized.paperclipApiUrl).toBe("https://paperclip.example.com");
    expect(normalized.headers).toMatchObject({
      "x-openclaw-token": "new-token-1234567890",
      "x-custom": "keep-me",
    });
  });

  it("keeps a saved proxy Bearer on rotation when the saved x-openclaw-token contains whitespace", () => {
    const merged = mergeJoinDefaultsPayloadForReplay(
      {
        headers: {
          "x-openclaw-token": "saved token 1234567890",
          authorization: "Bearer proxy-credential-1234567890",
        },
      },
      { headers: { "x-openclaw-token": "new-token-1234567890" } },
    ) as { headers: Record<string, string> };

    expect(merged.headers).toEqual({
      "x-openclaw-token": "new-token-1234567890",
      authorization: "Bearer proxy-credential-1234567890",
    });
  });

  it.each([
    ["alone", {}],
    ["beside a proxy Bearer", { authorization: "Bearer proxy-credential-1234567890" }],
  ])("keeps the saved token when a replayed x-openclaw-auth holds none, %s", (_case, proxy) => {
    const merged = mergeJoinDefaultsPayloadForReplay(
      { headers: { "x-openclaw-token": "saved-token-1234567890", ...proxy } },
      { headers: { "x-openclaw-auth": "Basic dXNlcjpwYXNzd29yZA==" } },
    );

    const normalized = buildJoinDefaultsPayloadForAccept({
      adapterType: "openclaw_gateway",
      defaultsPayload: merged,
    }) as Record<string, unknown>;

    expect(normalized.headers).toMatchObject({ "x-openclaw-token": "saved-token-1234567890", ...proxy });
  });

  it("replaces the saved token when the new one arrives only as an inbound header", () => {
    const sent = buildJoinDefaultsPayloadForAccept({
      adapterType: "openclaw_gateway",
      defaultsPayload: null,
      inboundOpenClawTokenHeader: "new-token-1234567890",
    });
    const merged = mergeJoinDefaultsPayloadForReplay(
      { headers: { "x-openclaw-token": "old-token-1234567890", "x-custom": "keep-me" } },
      sent,
    );
    expect((merged as { headers: Record<string, string> }).headers).toEqual({
      "x-openclaw-token": "new-token-1234567890",
      "x-custom": "keep-me",
    });
  });

  it("keeps the saved gateway token when a replay body carries only a proxy Bearer", () => {
    const sent = buildJoinDefaultsPayloadForAccept({
      adapterType: "openclaw_gateway",
      defaultsPayload: { headers: { authorization: "Bearer proxy-credential-1234567890" } },
      skipAuthorizationToken: true,
    });
    const merged = mergeJoinDefaultsPayloadForReplay(
      {
        headers: {
          "x-openclaw-token": "saved-token-1234567890",
          authorization: "Bearer saved-proxy-1234567890",
        },
      },
      sent,
    );
    expect((merged as { headers: Record<string, string> }).headers).toMatchObject({
      "x-openclaw-token": "saved-token-1234567890",
      authorization: "Bearer proxy-credential-1234567890",
    });
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const CLAIM_SECRET = "pcp_claim_right-secret-000000";

function createReplayApp(
  actor: Record<string, unknown>,
  status: "pending_approval" | "approved" = "approved",
  savedDefaults: unknown = {
    url: "wss://gateway.example",
    headers: { "x-openclaw-token": "saved-token-1234567890" },
  },
) {
  const invite = {
    id: "invite-1",
    companyId: "company-1",
    inviteType: "company_join",
    allowedJoinTypes: "agent",
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    revokedAt: null,
    acceptedAt: new Date(),
  };
  const joinRequest = {
    id: "join-1",
    inviteId: "invite-1",
    companyId: "company-1",
    requestType: "agent",
    adapterType: "openclaw_gateway",
    status,
    agentName: "Gateway Agent",
    agentDefaultsPayload: savedDefaults,
    claimSecretHash: createHash("sha256").update(CLAIM_SECRET).digest("hex"),
    createdAgentId: status === "approved" ? "agent-1" : null,
  };
  const selects: unknown[][] = [[invite], [joinRequest]];
  const updates: Record<string, unknown>[] = [];
  const db = {
    select: () => ({
      from: () => ({ where: () => Promise.resolve(selects.shift() ?? []) }),
    }),
    update: () => ({
      set: (value: Record<string, unknown>) => {
        updates.push(value);
        return {
          where: () => ({
            returning: () => Promise.resolve([{ ...joinRequest, ...value }]),
          }),
        };
      },
    }),
  };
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
  return { app, updates };
}

const ANONYMOUS = { type: "none", source: "none" };
const BOARD = {
  type: "board",
  source: "session",
  userId: "user-1",
  companyIds: ["company-1"],
  memberships: [{ companyId: "company-1", membershipRole: "operator", status: "active" }],
};

function replay(
  app: express.Express,
  extra: Record<string, unknown> = {},
  httpHeaders: Record<string, string> = {},
) {
  return request(app)
    .post("/api/invites/pcp_invite_test/accept")
    .set({ "X-Forwarded-For": "203.0.113.9", ...httpHeaders })
    .send({
      requestType: "agent",
      adapterType: "openclaw_gateway",
      agentDefaultsPayload: { url: "wss://other.example" },
      ...extra,
    });
}

describe("POST /invites/:token/accept on an accepted agent invite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agentServiceMock.getById.mockResolvedValue({
      id: "agent-1",
      adapterType: "openclaw_gateway",
      adapterConfig: {},
    });
    agentServiceMock.update.mockImplementation(async (id: string, data: { adapterType: string }) => ({
      id,
      adapterType: data.adapterType,
    }));
  });

  it.each(["approved", "pending_approval"] as const)(
    "changes nothing for a token-only caller (%s join)",
    async (status) => {
      for (const extra of [{}, { claimSecret: "pcp_claim_wrong-secret-000000" }]) {
        const { app, updates } = createReplayApp(ANONYMOUS, status);
        const res = await replay(app, extra);
        expect(res.status).toBe(401);
        expect(updates).toEqual([]);
        expect(agentServiceMock.update).not.toHaveBeenCalled();
      }
    },
  );

  it("changes nothing for a board user without joins:approve", async () => {
    accessServiceMock.canUser.mockResolvedValue(false);
    const { app, updates } = createReplayApp(BOARD);
    const res = await replay(app);
    expect(res.status).toBe(403);
    expect(updates).toEqual([]);
    expect(agentServiceMock.update).not.toHaveBeenCalled();
  });

  it("changes nothing for a board user who cannot configure the joined agent", async () => {
    accessServiceMock.canUser.mockResolvedValue(true);
    accessServiceMock.decide.mockResolvedValue({ allowed: false });
    const { app, updates } = createReplayApp(BOARD);
    const res = await replay(app);
    expect(res.status).toBe(403);
    expect(accessServiceMock.decide).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "agent_config:update",
        resource: { type: "agent", companyId: "company-1", agentId: "agent-1" },
      }),
    );
    expect(updates).toEqual([]);
    expect(agentServiceMock.update).not.toHaveBeenCalled();
  });

  it.each([
    ["the original joiner", ANONYMOUS, { claimSecret: CLAIM_SECRET }],
    [
      "a board user who may approve joins and configure the agent",
      BOARD,
      { agentDefaultsPayload: { url: "wss://other.example", headers: { "x-openclaw-token": "board-token-1234567890" } } },
    ],
  ])("updates the agent for %s", async (_label, actor, extra) => {
    accessServiceMock.canUser.mockResolvedValue(true);
    accessServiceMock.decide.mockResolvedValue({ allowed: true });
    const { app, updates } = createReplayApp(actor);
    const res = await replay(app, extra);
    expect(res.status).toBe(202);
    expect(agentServiceMock.update).toHaveBeenCalledWith(
      "agent-1",
      expect.objectContaining({
        adapterConfig: expect.objectContaining({ url: "wss://other.example/" }),
      }),
      expect.objectContaining({ unchangedSince: expect.objectContaining({ id: "agent-1" }) }),
    );
    expect(updates[0].requestIp).not.toBe("203.0.113.9");
  });

  it("refuses a url on another origin from a board user who sends no gateway token", async () => {
    accessServiceMock.canUser.mockResolvedValue(true);
    accessServiceMock.decide.mockResolvedValue({ allowed: true });
    for (const status of ["approved", "pending_approval"] as const) {
      const { app, updates } = createReplayApp(BOARD, status);
      const res = await replay(app);
      expect(res.status).toBe(400);
      expect(updates).toEqual([]);
    }
    expect(agentServiceMock.update).not.toHaveBeenCalled();
  });

  it("stores a gateway token sent only as an x-openclaw-token header on replay", async () => {
    accessServiceMock.canUser.mockResolvedValue(true);
    const { app } = createReplayApp(ANONYMOUS);
    const res = await replay(app, { claimSecret: CLAIM_SECRET }).set(
      "x-openclaw-token",
      "new-token-1234567890",
    );
    expect(res.status).toBe(202);
    const written = JSON.stringify(agentServiceMock.update.mock.calls);
    expect(written).toContain("new-token-1234567890");
    expect(written).not.toContain("saved-token-1234567890");
  });

  it("does not record a session-less caller as board", async () => {
    const { app } = createReplayApp(ANONYMOUS);
    await replay(app, { claimSecret: CLAIM_SECRET });
    for (const action of ["agent.updated_from_join_replay", "join.request_replayed"]) {
      expect(logActivityMock.mock.calls.map((call) => call[1])).toContainEqual(
        expect.objectContaining({ action, actorType: "user", actorId: "invite-anon" }),
      );
    }
  });

  // What an operator set on the agent after the first accept.
  const live = {
    url: "wss://other.example/operator",
    timeoutSec: 900,
    devicePrivateKeyPem: "live-device-key",
    headers: { "X-OpenClaw-Token": "live-token-1234567890", "x-custom": "live" },
  };

  function mockLiveAgent(adapterConfig: Record<string, unknown>, adapterType = "openclaw_gateway") {
    agentServiceMock.getById.mockResolvedValue({ id: "agent-1", adapterType, adapterConfig });
  }

  async function replayedConfig(
    body: Record<string, unknown>,
    httpHeaders: Record<string, string> = {},
  ) {
    const { app } = createReplayApp(ANONYMOUS);
    const res = await replay(app, { claimSecret: CLAIM_SECRET, ...body }, httpHeaders);
    expect(res.status).toBe(202);
    return agentServiceMock.update.mock.calls[0]![1].adapterConfig;
  }

  it("keeps live fields when only the url is sent", async () => {
    mockLiveAgent(live);
    expect(await replayedConfig({})).toEqual({ ...live, url: "wss://other.example/" });
  });

  it("keeps live fields when only a header is sent", async () => {
    const authorization = "Bearer live-token-1234567890";
    mockLiveAgent({ ...live, headers: { ...live.headers, authorization } });
    const sent = { headers: { "x-openclaw-token": "next-token-1234567890" } };
    expect(await replayedConfig({ agentDefaultsPayload: sent })).toEqual({
      ...live,
      headers: { "x-custom": "live", ...sent.headers },
    });
  });

  it("does not send live credentials to a new origin", async () => {
    mockLiveAgent({ ...live, url: "wss://operator.example/", authToken: "live-auth", password: "live-pw" });
    expect(await replayedConfig({})).toEqual({
      url: "wss://other.example/",
      timeoutSec: 900,
      devicePrivateKeyPem: "live-device-key",
      headers: { "x-openclaw-token": "saved-token-1234567890" },
    });
  });

  const proxied = {
    "x-openclaw-token": "live-token-1234567890",
    authorization: "Bearer proxy-token-1234567890",
  };

  it.each<[Record<string, string>, Record<string, string>]>([
    [
      { authorization: "Bearer next-proxy-1234567890" },
      { ...proxied, authorization: "Bearer next-proxy-1234567890" },
    ],
    [
      { "x-openclaw-token": "next-token-1234567890" },
      { ...proxied, "x-openclaw-token": "next-token-1234567890" },
    ],
  ])("replaces a proxy Bearer and the gateway token alone %o", async (headers, expected) => {
    mockLiveAgent({ ...live, headers: proxied });
    const { app, updates } = createReplayApp(ANONYMOUS, "approved", {
      url: "wss://other.example/",
      headers: proxied,
    });
    const res = await replay(app, { claimSecret: CLAIM_SECRET, agentDefaultsPayload: { headers } });
    expect(res.status).toBe(202);
    expect(agentServiceMock.update.mock.calls[0]![1].adapterConfig.headers).toEqual(expected);
    expect(updates[0]!.agentDefaultsPayload).toMatchObject({ headers: expected });
  });

  const plain = { "x-openclaw-token": "live-token-1234567890" };
  const nextProxy = { authorization: "Bearer next-proxy-1234567890" };
  const nextToken = { "x-openclaw-token": "next-token-1234567890" };

  it.each<[string, Record<string, string>, Record<string, string>, Record<string, string>, Record<string, string>, Record<string, string>]>([
    ["saved only, short Bearer", proxied, plain, { authorization: "Bearer short" },
      { ...proxied, authorization: "Bearer short" }, { ...plain, authorization: "Bearer short" }],
    ["live only", plain, proxied, nextProxy, { ...plain, ...nextProxy }, { ...proxied, ...nextProxy }],
    ["live only, token rotation", { ...plain, authorization: "Bearer live-token-1234567890" }, proxied, nextToken,
      nextToken, { ...proxied, ...nextToken }],
  ])("decides on a proxy once for both writes: %s", async (_name, saved, liveHeaders, headers, join, agent) => {
    mockLiveAgent({ ...live, headers: liveHeaders });
    const { app, updates } = createReplayApp(ANONYMOUS, "approved", { url: live.url, headers: saved });
    const res = await replay(app, { claimSecret: CLAIM_SECRET, agentDefaultsPayload: { headers } });
    expect(res.status).toBe(202);
    expect((updates[0]!.agentDefaultsPayload as { headers: unknown }).headers).toEqual(join);
    expect(agentServiceMock.update.mock.calls[0]![1].adapterConfig.headers).toEqual(agent);
  });

  it("does not count a live proxy the url moves away from", async () => {
    mockLiveAgent({ ...live, headers: proxied });
    const { app } = createReplayApp(ANONYMOUS, "approved", { url: live.url, headers: plain });
    const res = await replay(app, {
      claimSecret: CLAIM_SECRET,
      agentDefaultsPayload: {
        url: "wss://moved.example",
        headers: { authorization: "Bearer next-token-1234567890" },
      },
    });
    expect(res.status).toBe(202);
    expect(agentServiceMock.update.mock.calls[0]![1].adapterConfig.headers).toEqual({
      authorization: "Bearer next-token-1234567890",
      ...nextToken,
    });
  });

  it("takes an inbound gateway token when the body sends only a proxy Bearer", async () => {
    mockLiveAgent({ ...live, headers: proxied });
    const { app, updates } = createReplayApp(ANONYMOUS, "approved", { url: "wss://other.example/", headers: proxied });
    const body = { claimSecret: CLAIM_SECRET, agentDefaultsPayload: { headers: { authorization: proxied.authorization } } };
    const res = await replay(app, body, { "x-openclaw-token": "next-token-1234567890" });
    expect(res.status).toBe(202);
    // The inbound token is folded into the saved join only; the live write never takes inbound headers.
    expect((updates[0]!.agentDefaultsPayload as { headers: unknown }).headers).toEqual({
      ...proxied,
      "x-openclaw-token": "next-token-1234567890",
    });
    expect(agentServiceMock.update.mock.calls[0]![1].adapterConfig.headers).toEqual(proxied);
  });

  it("ignores inbound gateway HTTP headers", async () => {
    mockLiveAgent(live);
    const config = await replayedConfig({}, { "x-openclaw-token": "stale-token-1234567890" });
    expect(config.headers).toEqual(live.headers);
  });

  it.each([
    { authorization: "Bearer short" },
    { "x-openclaw-auth": "short" },
    { "X-OpenClaw-Token": "short" },
  ])("rejects a short sent token %o", async (headers) => {
    mockLiveAgent(live);
    const { app, updates } = createReplayApp(ANONYMOUS);
    const res = await replay(app, { claimSecret: CLAIM_SECRET, agentDefaultsPayload: { headers } });
    expect(res.status).toBe(400);
    expect(updates).toEqual([]);
    expect(agentServiceMock.update).not.toHaveBeenCalled();
  });

  it("does not take a token from a Basic authorization", async () => {
    mockLiveAgent(live);
    const headers = { authorization: "Basic made-up-value" };
    const config = await replayedConfig({ agentDefaultsPayload: { headers } });
    expect(config.headers).toEqual({ ...live.headers, ...headers });
  });

  it("repairs a device-auth agent that has no key", async () => {
    mockLiveAgent({ url: "wss://other.example/" });
    const config = await replayedConfig({});
    expect(config.devicePrivateKeyPem).toEqual(expect.any(String));
  });

  it.each(["", null])("keeps the live device key when %o is sent", async (devicePrivateKeyPem) => {
    mockLiveAgent(live);
    const config = await replayedConfig({ agentDefaultsPayload: { devicePrivateKeyPem } });
    expect(config.devicePrivateKeyPem).toBe("live-device-key");
  });

  it("adds a device key when the replay turns device auth on", async () => {
    mockLiveAgent({ disableDeviceAuth: true });
    const config = await replayedConfig({ agentDefaultsPayload: { disableDeviceAuth: false } });
    expect(config.devicePrivateKeyPem).toEqual(expect.any(String));
  });

  it("keeps an edit made while the re-accept runs", async () => {
    mockLiveAgent({ ...live, timeoutSec: 1200 });
    agentServiceMock.getById.mockResolvedValueOnce({
      id: "agent-1",
      adapterType: "openclaw_gateway",
      adapterConfig: live,
    });
    expect(await replayedConfig({})).toMatchObject({ timeoutSec: 1200 });
  });

  it("writes only if the agent is unchanged since the read, and surfaces a refusal", async () => {
    mockLiveAgent(live);
    await replayedConfig({});
    expect(agentServiceMock.update.mock.calls[0]![2]).toMatchObject({
      unchangedSince: expect.objectContaining({ id: "agent-1", adapterConfig: live }),
    });
    agentServiceMock.update.mockRejectedValueOnce(conflict("The agent's configuration changed"));
    const { app } = createReplayApp(ANONYMOUS);
    const res = await replay(app, { claimSecret: CLAIM_SECRET });
    expect(res.status).toBe(409);
  });

  it("records a config revision for the rewrite", async () => {
    mockLiveAgent(live);
    await replayedConfig({});
    expect(agentServiceMock.update.mock.calls[0]![2].recordRevision).toMatchObject({ source: "invite_reaccept" });
  });

  it("asks for the adapter-change cleanup on every rewrite, with the previous type as a hint", async () => {
    mockLiveAgent({}, "process");
    await replayedConfig({});
    expect(cleanupMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      agentId: "agent-1",
      companyId: "company-1",
      to: "openclaw_gateway",
      fromHint: "process",
    });
  });

  it("keeps the re-accept (and its claimSecret) when the owed cleanup throws; the marker makes the next one retry", async () => {
    mockLiveAgent({}, "process");
    cleanupMock.mockRejectedValueOnce(new Error("db blip"));
    const { app } = createReplayApp(ANONYMOUS);
    expect((await replay(app, { claimSecret: CLAIM_SECRET })).status).toBe(202);
    expect(logActivityMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "agent.updated_from_join_replay" }));
    mockLiveAgent({});
    await replayedConfig({});
    expect(cleanupMock).toHaveBeenCalledTimes(2);
  });

  it("records the claimSecret re-accept revision with the source marker and no user or agent", async () => {
    mockLiveAgent(live);
    await replayedConfig({});
    expect(agentServiceMock.update.mock.calls[0]![2].recordRevision).toEqual({
      createdByAgentId: null,
      createdByUserId: null,
      source: "invite_reaccept",
    });
  });

  it("keeps a proxy Bearer added while the re-accept runs", async () => {
    mockLiveAgent({ ...live, headers: proxied });
    agentServiceMock.getById.mockResolvedValueOnce({
      id: "agent-1",
      adapterType: "openclaw_gateway",
      adapterConfig: { ...live, headers: plain },
    });
    const config = await replayedConfig({ agentDefaultsPayload: { headers: nextToken } });
    expect(config.headers).toEqual({ ...proxied, ...nextToken });
  });

  it("does not carry another adapter's credentials into the restored gateway config", async () => {
    mockLiveAgent({ authToken: "x", token: "y", password: "z", deviceToken: "w", model: "m" }, "process");
    const config = await replayedConfig({});
    expect(config).toMatchObject({ model: "m", url: "wss://other.example/" });
    for (const key of ["authToken", "token", "password", "deviceToken"]) expect(config).not.toHaveProperty(key);
  });

  it.each(["authToken", "token"])("drops a live top-level %s when the re-accept rotates a header token", async (key) => {
    mockLiveAgent({ ...live, [key]: "live-top-level-token" });
    const config = await replayedConfig({ agentDefaultsPayload: { headers: { "x-openclaw-token": "next-token-1234567890" } } });
    expect(config).not.toHaveProperty(key);
    expect(config.headers).toMatchObject({ "x-openclaw-token": "next-token-1234567890" });
  });

  it("restores the saved gateway defaults to an agent moved to another adapter", async () => {
    mockLiveAgent({}, "process");
    expect(await replayedConfig({})).toMatchObject({
      url: "wss://other.example/",
      headers: { "x-openclaw-token": "saved-token-1234567890" },
    });
  });

  it.each([
    { authorization: "Bearer next-token-1234567890" },
    { "x-openclaw-auth": "next-token-1234567890" },
    { "X-OpenClaw-Token": "next-token-1234567890" },
  ])("keeps a rotated token across a url move %o", async (headers) => {
    mockLiveAgent({}, "process");
    const first = createReplayApp(ANONYMOUS);
    const rotate = { claimSecret: CLAIM_SECRET, agentDefaultsPayload: { headers } };
    await replay(first.app, rotate, { "x-openclaw-token": "stale-token-1234567890" });
    const rotated = agentServiceMock.update.mock.calls[0]![1].adapterConfig;

    mockLiveAgent(rotated);
    const second = createReplayApp(ANONYMOUS, "approved", first.updates[0]!.agentDefaultsPayload);
    await replay(second.app, { claimSecret: CLAIM_SECRET });
    const moved = agentServiceMock.update.mock.calls[1]![1].adapterConfig;

    expect(moved.url).toBe("wss://other.example/");
    for (const config of [rotated, moved]) {
      expect(JSON.stringify(config.headers)).toContain("next-token");
      expect(JSON.stringify(config.headers)).not.toMatch(/saved-token|stale-token/);
    }
  });

  it("stores the forwarded IP from a trusted proxy", async () => {
    const { app, updates } = createReplayApp(ANONYMOUS);
    app.set("trust proxy", "loopback");
    await replay(app, { claimSecret: CLAIM_SECRET });
    expect(updates[0].requestIp).toBe("203.0.113.9");
  });
});

// Real Postgres: the guard is the UPDATE's WHERE clause, which the mock db above ignores.
describeEmbeddedPostgres("a board re-accept when the join changes after the permission check", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-invite-replay-");
    db = createDb(tempDb.connectionString);
  });
  afterAll(async () => {
    await tempDb?.cleanup();
  });

  type Join = { status: "pending_approval" | "approved" | "rejected"; agent: 0 | 1 | null };
  it.each<[string, Join, Join]>([
    ["approved", { status: "pending_approval", agent: null }, { status: "approved", agent: 0 }],
    ["rejected", { status: "pending_approval", agent: null }, { status: "rejected", agent: null }],
    ["moved", { status: "approved", agent: 0 }, { status: "approved", agent: 1 }],
  ])("writes nothing when the join is %s meanwhile", async (_label, read, now) => {
    vi.clearAllMocks();
    const companyId = randomUUID();
    const agentIds = [randomUUID(), randomUUID()];
    const token = `pcp_invite_${companyId}`;
    await db.insert(companies).values({ id: companyId, name: "Race", issuePrefix: companyId.slice(0, 6) });
    await db.insert(agents).values(agentIds.map((id) => ({ id, companyId, name: id })));
    const [invite] = await db
      .insert(invites)
      .values({
        companyId,
        inviteType: "company_join",
        allowedJoinTypes: "agent",
        tokenHash: createHash("sha256").update(token).digest("hex"),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        acceptedAt: new Date(),
      })
      .returning();
    const saved = { url: "wss://gateway.example/", headers: { "x-openclaw-token": "saved-token-1234567890" } };
    const [join] = await db
      .insert(joinRequests)
      .values({
        inviteId: invite!.id,
        companyId,
        requestType: "agent",
        adapterType: "openclaw_gateway",
        status: read.status,
        requestIp: "127.0.0.1",
        agentName: "Gateway Agent",
        agentDefaultsPayload: saved,
        createdAgentId: read.agent === null ? null : agentIds[read.agent],
      })
      .returning();
    accessServiceMock.decide.mockResolvedValue({ allowed: true });
    accessServiceMock.canUser.mockImplementation(async () => {
      await db
        .update(joinRequests)
        .set({ status: now.status, createdAgentId: now.agent === null ? null : agentIds[now.agent] })
        .where(eq(joinRequests.id, join!.id));
      return true;
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = { ...BOARD, companyIds: [companyId], memberships: [{ ...BOARD.memberships[0], companyId }] };
      next();
    });
    app.use(
      "/api",
      accessRoutes(db, {
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        bindHost: "127.0.0.1",
        allowedHostnames: [],
      }),
    );
    app.use(errorHandler);
    const res = await request(app)
      .post(`/api/invites/${token}/accept`)
      .send({
        requestType: "agent",
        adapterType: "openclaw_gateway",
        agentDefaultsPayload: { url: "wss://other.example", headers: { "x-openclaw-token": "board-token-1234567890" } },
      });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Join request changed while re-accepting; retry");
    const [after] = await db.select().from(joinRequests).where(eq(joinRequests.id, join!.id));
    expect(after!.agentDefaultsPayload).toEqual(saved);
    expect(agentServiceMock.update).not.toHaveBeenCalled();
  });

  async function seedPendingJoin() {
    const companyId = randomUUID();
    const token = `pcp_invite_${companyId}`;
    await db.insert(companies).values({ id: companyId, name: "Approve", issuePrefix: companyId.slice(0, 6) });
    const [invite] = await db
      .insert(invites)
      .values({
        companyId,
        inviteType: "company_join",
        allowedJoinTypes: "agent",
        tokenHash: createHash("sha256").update(token).digest("hex"),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        acceptedAt: new Date(),
      })
      .returning();
    const saved = { url: "wss://gateway.example/", headers: { "x-openclaw-token": "saved-token-1234567890" } };
    const [join] = await db
      .insert(joinRequests)
      .values({
        inviteId: invite!.id,
        companyId,
        requestType: "agent",
        adapterType: "openclaw_gateway",
        status: "pending_approval",
        requestIp: "127.0.0.1",
        agentName: "Gateway Agent",
        agentDefaultsPayload: saved,
        claimSecretHash: createHash("sha256").update(CLAIM_SECRET).digest("hex"),
      })
      .returning();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = { ...BOARD, companyIds: [companyId], memberships: [{ ...BOARD.memberships[0], companyId }] };
      next();
    });
    app.use(
      "/api",
      accessRoutes(db, {
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        bindHost: "127.0.0.1",
        allowedHostnames: [],
      }),
    );
    app.use(errorHandler);
    accessServiceMock.decide.mockResolvedValue({ allowed: true });
    accessServiceMock.canUser.mockResolvedValue(true);
    accessServiceMock.hasPermission.mockResolvedValue(true);
    accessServiceMock.ensureMembership.mockResolvedValue(undefined);
    accessServiceMock.setPrincipalGrants.mockResolvedValue(undefined);
    agentServiceMock.list.mockResolvedValue([{ id: randomUUID(), role: "ceo", reportsTo: null, name: "CEO", status: "idle" }]);
    return { app, companyId, token, join: join!, saved };
  }
  // join_requests.created_agent_id is a foreign key, so the mocked create must hand back a real row.
  const realAgent = async (companyId: string) =>
    (await db.insert(agents).values({ companyId, name: `Agent ${randomUUID()}` }).returning())[0]!;
  const reaccept = (app: express.Express, token: string) =>
    request(app)
      .post(`/api/invites/${token}/accept`)
      .send({
        requestType: "agent",
        adapterType: "openclaw_gateway",
        claimSecret: CLAIM_SECRET,
        agentDefaultsPayload: { url: "wss://other.example" },
      });

  it("refuses a re-accept that lands while an approval builds the agent", async () => {
    vi.clearAllMocks();
    const { app, companyId, token, join, saved } = await seedPendingJoin();
    let overlapped: request.Response | undefined;
    agentServiceMock.create.mockImplementation(async (_company: string, input: { adapterConfig: unknown }) => {
      overlapped = await reaccept(app, token);
      return { ...(await realAgent(companyId)), adapterConfig: input.adapterConfig };
    });
    const res = await request(app).post(`/api/companies/${companyId}/join-requests/${join.id}/approve`).send({});
    expect(res.status).toBe(200);
    expect(overlapped!.status).toBe(409);
    const [after] = await db.select().from(joinRequests).where(eq(joinRequests.id, join.id));
    expect(after!.agentDefaultsPayload).toEqual(saved);
    expect(agentServiceMock.create.mock.calls[0]![1].adapterConfig).toMatchObject({ url: "wss://gateway.example/" });
  });

  it("does not approve twice, and gives the join back when creating the agent fails", async () => {
    vi.clearAllMocks();
    const { app, companyId, join } = await seedPendingJoin();
    agentServiceMock.create.mockRejectedValueOnce(new Error("boom"));
    const url = `/api/companies/${companyId}/join-requests/${join.id}/approve`;
    expect((await request(app).post(url).send({})).status).toBe(500);
    const [released] = await db.select().from(joinRequests).where(eq(joinRequests.id, join.id));
    expect(released!.status).toBe("pending_approval");

    let second: request.Response | undefined;
    agentServiceMock.create.mockImplementationOnce(async () => {
      second = await request(app).post(url).send({});
      return realAgent(companyId);
    });
    expect((await request(app).post(url).send({})).status).toBe(200);
    expect(second!.status).toBe(409);
    expect(agentServiceMock.create).toHaveBeenCalledTimes(2);
  });

  it("gives a join back as pending when its approval claim outlived the lease", async () => {
    vi.clearAllMocks();
    const { app, token, join } = await seedPendingJoin();
    await db
      .update(joinRequests)
      .set({ status: "approved", updatedAt: new Date(Date.now() - 10 * 60_000) })
      .where(eq(joinRequests.id, join.id));
    const res = await reaccept(app, token);
    expect(res.status).toBeLessThan(300);
    const [after] = await db.select().from(joinRequests).where(eq(joinRequests.id, join.id));
    expect(after!.status).toBe("pending_approval");
  });

  it("fences a lease-expired approver: it cannot finalize or release a row that was reset and re-claimed", async () => {
    vi.clearAllMocks();
    const { app, companyId, token, join } = await seedPendingJoin();
    const url = `/api/companies/${companyId}/join-requests/${join.id}/approve`;
    const staleAgentId = randomUUID();
    let second: request.Response | undefined;
    agentServiceMock.create.mockImplementationOnce(async () => {
      // A's lease lapses, the joiner re-accepts (reset to pending), and B claims the row.
      await db.update(joinRequests).set({ updatedAt: new Date(Date.now() - 10 * 60_000) }).where(eq(joinRequests.id, join.id));
      expect((await reaccept(app, token)).status).toBeLessThan(300);
      agentServiceMock.create.mockImplementationOnce(async () => {
        const [claimedByB] = await db.select().from(joinRequests).where(eq(joinRequests.id, join.id));
        expect(claimedByB!.status).toBe("approved");
        return realAgent(companyId);
      });
      second = await request(app).post(url).send({});
      return { id: staleAgentId };
    });
    const res = await request(app).post(url).send({});
    expect(res.status).toBe(409);
    expect(second!.status).toBe(200);
    const [after] = await db.select().from(joinRequests).where(eq(joinRequests.id, join.id));
    expect(after!.status).toBe("approved");
    expect(after!.createdAgentId).not.toBe(staleAgentId);
    expect(agentServiceMock.remove).toHaveBeenCalledWith(staleAgentId);
  });
});
