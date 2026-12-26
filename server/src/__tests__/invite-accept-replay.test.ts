import { createHash } from "node:crypto";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  accessRoutes,
  buildJoinDefaultsPayloadForAccept,
  canReplayOpenClawGatewayInviteAccept,
  mergeJoinDefaultsPayloadForReplay,
} from "../routes/access.js";
import { errorHandler } from "../middleware/index.js";

const accessServiceMock = vi.hoisted(() => ({
  isInstanceAdmin: vi.fn(),
  canUser: vi.fn(),
  hasPermission: vi.fn(),
}));
const agentServiceMock = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
}));
const logActivityMock = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  accessService: () => accessServiceMock,
  agentService: () => agentServiceMock,
  boardAuthService: () => ({}),
  deduplicateAgentName: vi.fn(),
  logActivity: logActivityMock,
  notifyHireApproved: vi.fn(),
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
});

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
    agentServiceMock.update.mockResolvedValue({ id: "agent-1" });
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

  it.each([
    ["the original joiner", ANONYMOUS, { claimSecret: CLAIM_SECRET }],
    ["a board user with joins:approve", BOARD, {}],
  ])("updates the agent for %s", async (_label, actor, extra) => {
    accessServiceMock.canUser.mockResolvedValue(true);
    const { app, updates } = createReplayApp(actor);
    const res = await replay(app, extra);
    expect(res.status).toBe(202);
    expect(agentServiceMock.update).toHaveBeenCalledWith(
      "agent-1",
      expect.objectContaining({
        adapterConfig: expect.objectContaining({ url: "wss://other.example/" }),
      }),
    );
    expect(updates[0].requestIp).not.toBe("203.0.113.9");
  });

  it("does not record a session-less caller as board", async () => {
    const { app } = createReplayApp(ANONYMOUS);
    await replay(app, { claimSecret: CLAIM_SECRET });
    for (const action of ["agent.updated_from_join_replay", "join.request_replayed"]) {
      expect(logActivityMock).toHaveBeenCalledWith(
        expect.anything(),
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
