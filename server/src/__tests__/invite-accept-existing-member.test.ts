import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { accessRoutes } from "../routes/access.js";
import { errorHandler } from "../middleware/index.js";

/**
 * PEN-3658: `isInviteExpired` (routes/access.ts) is `expiresAt <= Date.now()`, so a
 * fixed future date here is an *expiring* fixture — these cases stop granting access
 * on the calendar day it passes, with nothing in the diff that changed. Derive it
 * from the clock. Same defect class as the BLO-27912 park deadline, which lapsed at
 * 2026-09-30T00:00:00Z and ejected six consecutive merge groups.
 */
const ACTIVE_INVITE_EXPIRES_AT = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

const accessServiceMock = vi.hoisted(() => ({
  isInstanceAdmin: vi.fn(),
  canUser: vi.fn(),
  hasPermission: vi.fn(),
  getMembership: vi.fn(),
  ensureMembership: vi.fn(),
  setPrincipalGrants: vi.fn(),
}));
const logActivityMock = vi.hoisted(() => vi.fn(async () => async () => {}));

vi.mock("../services/index.js", () => ({
  accessService: () => accessServiceMock,
  agentService: () => ({
    getById: vi.fn(),
  }),
  boardAuthService: () => ({
    createChallenge: vi.fn(),
    resolveBoardAccess: vi.fn(),
    assertCurrentBoardKey: vi.fn(),
    revokeBoardApiKey: vi.fn(),
  }),
  deduplicateAgentName: vi.fn(),
  logActivity: logActivityMock,
  notifyHireApproved: vi.fn(),
}));

type QueryHooks = {
  onSet?: (value: unknown) => void;
  onValues?: (value: unknown) => void;
};

function createQuery(rows: unknown[], hooks: QueryHooks = {}) {
  const query = {
    from: vi.fn(() => query),
    where: vi.fn(() => query),
    orderBy: vi.fn(() => query),
    set: vi.fn((value: unknown) => {
      hooks.onSet?.(value);
      return query;
    }),
    values: vi.fn((value: unknown) => {
      hooks.onValues?.(value);
      return query;
    }),
    returning: vi.fn(() => query),
    then(resolve: (value: unknown[]) => unknown, reject?: (reason: unknown) => unknown) {
      return Promise.resolve(rows).then(resolve, reject);
    },
  };
  return query;
}

function createDbStub() {
  const updateMock = vi.fn();
  const invite = {
    id: "invite-1",
    companyId: "company-1",
    inviteType: "company_join",
    allowedJoinTypes: "human",
    tokenHash: "hash",
    defaultsPayload: { humanRole: "viewer" },
    expiresAt: ACTIVE_INVITE_EXPIRES_AT,
    invitedByUserId: "user-1",
    revokedAt: null,
    acceptedAt: null,
    createdAt: new Date("2026-03-07T00:00:00.000Z"),
    updatedAt: new Date("2026-03-07T00:00:00.000Z"),
  };

  const db = {
    select() {
      return {
        from() {
          return {
            where() {
              return Promise.resolve([invite]);
            },
          };
        },
      };
    },
    update(...args: unknown[]) {
      updateMock(...args);
      return {
        set() {
          return {
            where() {
              return {
                returning() {
                  return Promise.resolve([]);
                },
              };
            },
          };
        },
      };
    },
  };

  return { db, updateMock };
}

function createApp(db: Record<string, unknown>) {
  return createAppWithActor(db, {
    type: "board",
    source: "session",
    userId: "user-1",
    companyIds: ["company-1"],
    memberships: [
      {
        companyId: "company-1",
        membershipRole: "owner",
        status: "active",
      },
    ],
  });
}

function createAppWithActor(db: Record<string, unknown>, actor: Record<string, unknown>) {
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
  return app;
}

function createDirectHumanInviteDbStub(opts: { approveMatchesPending?: boolean } = {}) {
  const insertedValues: unknown[] = [];
  const updateValues: unknown[] = [];
  const invite = {
    id: "invite-1",
    companyId: "company-1",
    inviteType: "company_join",
    allowedJoinTypes: "human",
    tokenHash: "hash",
    defaultsPayload: { human: { role: "owner" } },
    expiresAt: ACTIVE_INVITE_EXPIRES_AT,
    invitedByUserId: "inviter-user",
    revokedAt: null,
    acceptedAt: null,
    createdAt: new Date("2026-03-07T00:00:00.000Z"),
    updatedAt: new Date("2026-03-07T00:00:00.000Z"),
  };
  const createdJoinRequest = {
    id: "join-1",
    inviteId: "invite-1",
    companyId: "company-1",
    requestType: "human",
    status: "pending_approval",
    requestIp: "::ffff:127.0.0.1",
    requestingUserId: "invitee-user",
    requestEmailSnapshot: "invitee@example.com",
    agentName: null,
    adapterType: null,
    capabilities: null,
    agentDefaultsPayload: null,
    claimSecretHash: null,
    claimSecretExpiresAt: null,
    claimSecretConsumedAt: null,
    createdAgentId: null,
    approvedByUserId: null,
    approvedAt: null,
    rejectedByUserId: null,
    rejectedAt: null,
    createdAt: new Date("2026-03-07T00:01:00.000Z"),
    updatedAt: new Date("2026-03-07T00:01:00.000Z"),
  };
  const approvedJoinRequest = {
    ...createdJoinRequest,
    status: "approved",
    approvedByUserId: "inviter-user",
    approvedAt: new Date("2026-03-07T00:02:00.000Z"),
    updatedAt: new Date("2026-03-07T00:02:00.000Z"),
  };
  const selectResponses = [
    [invite],
    [{ email: "invitee@example.com" }],
    [],
  ];
  // An empty result is the status-conditioned update matching nothing (rejected in between).
  const updateResponses = [[{ id: invite.id }], opts.approveMatchesPending === false ? [] : [approvedJoinRequest]];
  const insertResponses = [[createdJoinRequest]];

  const db = {
    select() {
      return createQuery(selectResponses.shift() ?? []);
    },
    update() {
      return createQuery(updateResponses.shift() ?? [], {
        onSet: (value) => updateValues.push(value),
      });
    },
    insert() {
      return createQuery(insertResponses.shift() ?? [], {
        onValues: (value) => insertedValues.push(value),
      });
    },
    transaction(callback: (tx: unknown) => unknown) {
      return callback(db);
    },
  };

  return { db, insertedValues, updateValues };
}

function createAcceptedHumanInviteReplayDbStub() {
  const updateValues: unknown[] = [];
  const invite = {
    id: "invite-1",
    companyId: "company-1",
    inviteType: "company_join",
    allowedJoinTypes: "human",
    tokenHash: "hash",
    defaultsPayload: { human: { role: "operator" } },
    expiresAt: ACTIVE_INVITE_EXPIRES_AT,
    invitedByUserId: "inviter-user",
    revokedAt: null,
    acceptedAt: new Date("2026-03-07T00:05:00.000Z"),
    createdAt: new Date("2026-03-07T00:00:00.000Z"),
    updatedAt: new Date("2026-03-07T00:05:00.000Z"),
  };
  const pendingJoinRequest = {
    id: "join-1",
    inviteId: "invite-1",
    companyId: "company-1",
    requestType: "human",
    status: "pending_approval",
    requestIp: "::ffff:127.0.0.1",
    requestingUserId: "invitee-user",
    requestEmailSnapshot: "invitee@example.com",
    agentName: null,
    adapterType: null,
    capabilities: null,
    agentDefaultsPayload: null,
    claimSecretHash: null,
    claimSecretExpiresAt: null,
    claimSecretConsumedAt: null,
    createdAgentId: null,
    approvedByUserId: null,
    approvedAt: null,
    rejectedByUserId: null,
    rejectedAt: null,
    createdAt: new Date("2026-03-07T00:01:00.000Z"),
    updatedAt: new Date("2026-03-07T00:01:00.000Z"),
  };
  const replayedJoinRequest = {
    ...pendingJoinRequest,
    requestIp: "::ffff:127.0.0.1",
    updatedAt: new Date("2026-03-07T00:06:00.000Z"),
  };
  const approvedJoinRequest = {
    ...replayedJoinRequest,
    status: "approved",
    approvedByUserId: "inviter-user",
    approvedAt: new Date("2026-03-07T00:07:00.000Z"),
    updatedAt: new Date("2026-03-07T00:07:00.000Z"),
  };
  const selectResponses = [
    [invite],
    [pendingJoinRequest],
    [{ email: "invitee@example.com" }],
    [pendingJoinRequest],
  ];
  const updateResponses = [[replayedJoinRequest], [approvedJoinRequest]];

  const db = {
    select() {
      return createQuery(selectResponses.shift() ?? []);
    },
    update() {
      return createQuery(updateResponses.shift() ?? [], {
        onSet: (value) => updateValues.push(value),
      });
    },
    insert: vi.fn(),
    transaction(callback: (tx: unknown) => unknown) {
      return callback(db);
    },
  };

  return { db, updateValues };
}

const inviteeActor = {
  type: "board",
  source: "session",
  userId: "invitee-user",
  companyIds: [],
  memberships: [],
};

describe("POST /invites/:token/accept", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not consume a human invite when the signed-in user is already a company member", async () => {
    const { db, updateMock } = createDbStub();
    const app = createApp(db);

    const res = await request(app)
      .post("/api/invites/pcp_invite_test/accept")
      .send({ requestType: "human" });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("You already belong to this company");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("refuses an unused invite for a suspended member without writing anything", async () => {
    accessServiceMock.getMembership.mockResolvedValueOnce({ status: "suspended", membershipRole: "viewer" });
    const { db, insertedValues, updateValues } = createDirectHumanInviteDbStub();
    const app = createAppWithActor(db, {
      type: "board",
      source: "session",
      userId: "invitee-user",
      companyIds: [],
      memberships: [],
    });

    const res = await request(app)
      .post("/api/invites/pcp_invite_test/accept")
      .send({ requestType: "human" });

    expect(res.status).toBe(403);
    expect(accessServiceMock.getMembership).toHaveBeenCalledWith("company-1", "user", "invitee-user");
    expect(accessServiceMock.ensureMembership).not.toHaveBeenCalled();
    expect(accessServiceMock.setPrincipalGrants).not.toHaveBeenCalled();
    expect(insertedValues).toEqual([]);
    expect(updateValues).toEqual([]);
  });

  it("lets an archived member rejoin with an unused invite", async () => {
    accessServiceMock.getMembership.mockResolvedValueOnce({ status: "archived", membershipRole: "viewer" });
    const { db } = createDirectHumanInviteDbStub();
    const app = createAppWithActor(db, {
      type: "board",
      source: "session",
      userId: "invitee-user",
      companyIds: [],
      memberships: [],
    });

    const res = await request(app)
      .post("/api/invites/pcp_invite_test/accept")
      .send({ requestType: "human" });

    expect(res.status).toBe(202);
    expect(accessServiceMock.ensureMembership).toHaveBeenCalledWith(
      "company-1",
      "user",
      "invitee-user",
      "owner",
      "active",
    );
  });

  it("grants company access immediately for a human invite", async () => {
    const { db, insertedValues, updateValues } = createDirectHumanInviteDbStub();
    const app = createAppWithActor(db, {
      type: "board",
      source: "session",
      userId: "invitee-user",
      companyIds: [],
      memberships: [],
    });

    const res = await request(app)
      .post("/api/invites/pcp_invite_test/accept")
      .send({ requestType: "human" });

    expect(res.status).toBe(202);
    expect(res.body.status).toBe("approved");
    expect(insertedValues).toEqual([
      expect.objectContaining({
        inviteId: "invite-1",
        companyId: "company-1",
        requestType: "human",
        status: "pending_approval",
        requestingUserId: "invitee-user",
        requestEmailSnapshot: "invitee@example.com",
      }),
    ]);
    expect(updateValues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          acceptedAt: expect.any(Date),
        }),
        expect.objectContaining({
          status: "approved",
          approvedByUserId: "inviter-user",
          approvedAt: expect.any(Date),
        }),
      ]),
    );
    expect(accessServiceMock.ensureMembership).toHaveBeenCalledWith(
      "company-1",
      "user",
      "invitee-user",
      "owner",
      "active",
    );
    expect(accessServiceMock.setPrincipalGrants).toHaveBeenCalledWith(
      "company-1",
      "user",
      "invitee-user",
      expect.arrayContaining([
        expect.objectContaining({ permissionKey: "users:invite" }),
        expect.objectContaining({ permissionKey: "users:manage_permissions" }),
      ]),
      "inviter-user",
    );
    expect(logActivityMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "join.approved",
        entityId: "join-1",
        details: expect.objectContaining({ source: "human_invite_accept" }),
      }),
      { deferPublish: true },
    );
  });

  it("does not grant access when the join request was rejected after it was read", async () => {
    const { db } = createDirectHumanInviteDbStub({ approveMatchesPending: false });
    const app = createAppWithActor(db, inviteeActor);

    const res = await request(app)
      .post("/api/invites/pcp_invite_test/accept")
      .send({ requestType: "human" });

    expect(res.status).toBe(409);
    expect(accessServiceMock.ensureMembership).not.toHaveBeenCalled();
    expect(accessServiceMock.setPrincipalGrants).not.toHaveBeenCalled();
  });

  it("approves the request before granting, so a failed grant leaves a replayable request", async () => {
    accessServiceMock.ensureMembership.mockRejectedValueOnce(new Error("db down"));
    const { db, updateValues } = createDirectHumanInviteDbStub();
    const app = createAppWithActor(db, inviteeActor);

    const res = await request(app)
      .post("/api/invites/pcp_invite_test/accept")
      .send({ requestType: "human" });

    expect(res.status).toBe(500);
    expect(updateValues).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: "approved" })]),
    );
  });

  it("replays a consumed human invite for the same user and repairs company access", async () => {
    const { db, updateValues } = createAcceptedHumanInviteReplayDbStub();
    const app = createAppWithActor(db, {
      type: "board",
      source: "session",
      userId: "invitee-user",
      companyIds: [],
      memberships: [],
    });

    const res = await request(app)
      .post("/api/invites/pcp_invite_test/accept")
      .send({ requestType: "human" });

    expect(res.status).toBe(202);
    expect(res.body.status).toBe("approved");
    expect(updateValues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          requestIp: expect.any(String),
          updatedAt: expect.any(Date),
        }),
        expect.objectContaining({
          status: "approved",
          approvedByUserId: "inviter-user",
          approvedAt: expect.any(Date),
        }),
      ]),
    );
    expect(updateValues).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ acceptedAt: expect.any(Date) })]),
    );
    expect(accessServiceMock.ensureMembership).toHaveBeenCalledWith(
      "company-1",
      "user",
      "invitee-user",
      "operator",
      "active",
    );
    expect(logActivityMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "join.request_replayed",
        entityId: "join-1",
        details: expect.objectContaining({ inviteReplay: true }),
      }),
      undefined,
    );
    expect(logActivityMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "join.approved",
        entityId: "join-1",
        details: expect.objectContaining({ source: "human_invite_accept" }),
      }),
      undefined,
    );
  });

  it.each(["suspended", "archived"])(
    "does not replay a consumed human invite over a %s membership",
    async (status) => {
      accessServiceMock.getMembership.mockResolvedValueOnce({ status, membershipRole: "viewer" });
      const { db, updateValues } = createAcceptedHumanInviteReplayDbStub();
      const app = createAppWithActor(db, inviteeActor);

      const res = await request(app)
        .post("/api/invites/pcp_invite_test/accept")
        .send({ requestType: "human" });

      expect(res.status).toBe(404);
      expect(accessServiceMock.getMembership).toHaveBeenCalledWith("company-1", "user", "invitee-user");
      expect(accessServiceMock.ensureMembership).not.toHaveBeenCalled();
      expect(accessServiceMock.setPrincipalGrants).not.toHaveBeenCalled();
      expect(updateValues).toEqual([]);
    },
  );

  it("refuses an agent that joins with commands the server runs", async () => {
    const { db } = createDbStub();
    const agentInvite = { ...(await db.select().from().where())[0], allowedJoinTypes: "agent", defaultsPayload: null };
    db.select = () => ({ from: () => ({ where: () => Promise.resolve([agentInvite]) }) }) as never;
    const join = (agentDefaultsPayload: Record<string, unknown>, adapterType: string | null = "hermes_gateway") =>
      request(createAppWithActor(db as any, { type: "none", source: "none" }))
        .post("/api/invites/pcp_invite_test/accept")
        .send({
          requestType: "agent",
          agentName: "A",
          ...(adapterType ? { adapterType } : {}),
          agentDefaultsPayload: { apiBaseUrl: "http://127.0.0.1:8642", apiKey: "k", ...agentDefaultsPayload },
        });

    for (const [payload, path] of [
      [{ workspaceRuntime: { services: [] } }, "adapterConfig.workspaceRuntime"],
      [{ workspaceStrategy: { provisionCommand: "true" } }, "adapterConfig.workspaceStrategy.provisionCommand"],
    ] as const) {
      const res = await join(payload);
      expect(res.status).toBe(400);
      expect(res.body.error).toContain(`(${path})`);
    }
    // Approval creates a `process` agent when the request names no type.
    for (const type of ["process", "claude_local", null]) {
      const res = await join({ command: "sh", env: { PATH: "/tmp" } }, type);
      expect(res.status).toBe(400);
      expect(res.body.error).toContain("adapterConfig.command");
      expect(res.body.error).toContain("adapterConfig.env");
    }
    expect((await join({ command: "sh" })).body.error).toContain("(adapterConfig.command)");
    const withUrl = await join({ paperclipApiUrl: "https://paperclip.example" }, "claude_local");
    expect(withUrl.body.error ?? "").not.toContain("paperclipApiUrl");
    expect((await join({ image: "x" })).body.error).toContain("cannot set image");
    expect((await join({ model: "m" })).body.error ?? "").not.toMatch(/commands the server runs|adapter type|program/);
  });

  it("lets a join request name a type that runs on the server, and only a board user approve it", async () => {
    const { db } = createDbStub();
    const agentInvite = { ...(await db.select().from().where())[0], allowedJoinTypes: "agent", defaultsPayload: null };
    db.select = () => ({ from: () => ({ where: () => Promise.resolve([agentInvite]) }) }) as never;
    const joined = await request(createAppWithActor(db as any, { type: "none", source: "none" }))
      .post("/api/invites/pcp_invite_test/accept")
      .send({ requestType: "agent", agentName: "A", adapterType: "claude_local" });
    expect(joined.status).not.toBe(400);

    accessServiceMock.hasPermission.mockResolvedValue(true);
    accessServiceMock.canUser.mockResolvedValue(true);
    const approve = (adapterType: string | null, actor: Record<string, unknown>) => {
      const joinRequest = { id: "join-1", companyId: "company-1", inviteId: "invite-1", status: "pending_approval", requestType: "agent", adapterType, agentDefaultsPayload: null };
      const rows = [[joinRequest], [agentInvite]];
      const queued = { select: () => createQuery(rows.shift() ?? []) };
      return request(createAppWithActor(queued, actor)).post("/api/companies/company-1/join-requests/join-1/approve").send({});
    };
    const agentActor = { type: "agent", source: "agent_key", agentId: "agent-1", companyId: "company-1" };
    const boardActor = { type: "board", source: "session", userId: "user-1", companyIds: ["company-1"], memberships: [{ companyId: "company-1", membershipRole: "owner", status: "active" }] };
    for (const [type, message] of [["claude_local", "claude_local"], [null, "process"]] as const) {
      const refused = await approve(type, agentActor);
      expect(refused.status).toBe(403);
      expect(refused.body.error).toContain(`adapter type "${message}"`);
      // The mocked agent service has no `list`, so an approval that is let through ends in a 500.
      expect((await approve(type, boardActor)).status).toBe(500);
    }
    expect((await approve("claude_k8s", agentActor)).status).toBe(500);
  });
});
