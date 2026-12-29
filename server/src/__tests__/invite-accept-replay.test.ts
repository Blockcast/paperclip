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
        agentDefaultsPayload: { url: "wss://other.example" },
      });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Join request changed while re-accepting; retry");
    const [after] = await db.select().from(joinRequests).where(eq(joinRequests.id, join!.id));
    expect(after!.agentDefaultsPayload).toEqual(saved);
    expect(agentServiceMock.update).not.toHaveBeenCalled();
  });
});
