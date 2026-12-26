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
  decide: vi.fn(),
}));
const agentServiceMock = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
}));

vi.mock("../services/index.js", () => ({
  accessService: () => accessServiceMock,
  agentService: () => agentServiceMock,
  boardAuthService: () => ({}),
  deduplicateAgentName: vi.fn(),
  logActivity: vi.fn(),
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
    agentDefaultsPayload: {
      url: "wss://gateway.example",
      headers: { "x-openclaw-token": "saved-token-1234567890" },
    },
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

function replay(app: express.Express, extra: Record<string, unknown> = {}) {
  return request(app)
    .post("/api/invites/pcp_invite_test/accept")
    .set("X-Forwarded-For", "203.0.113.9")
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
    agentServiceMock.getById.mockResolvedValue({ id: "agent-1", adapterConfig: {} });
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
    ["a board user who may approve joins and configure the agent", BOARD, {}],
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
    );
    expect(updates[0].requestIp).not.toBe("203.0.113.9");
  });

  it("stores the forwarded IP from a trusted proxy", async () => {
    const { app, updates } = createReplayApp(ANONYMOUS);
    app.set("trust proxy", "loopback");
    await replay(app, { claimSecret: CLAIM_SECRET });
    expect(updates[0].requestIp).toBe("203.0.113.9");
  });
});
