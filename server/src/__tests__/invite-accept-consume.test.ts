import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, companies, companyMemberships, companySecrets, createDb, invites, joinRequests, type DbTransaction } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { accessRoutes } from "../routes/access.js";
import { errorHandler } from "../middleware/index.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("invite accept consumes the invite exactly once", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  const previousKeyFile = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
  const secretsDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-invite-consume-"));

  beforeAll(async () => {
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(secretsDir, "master.key");
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-invite-accept-consume-");
    db = createDb(tempDb.connectionString);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
    if (previousKeyFile === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = previousKeyFile;
    rmSync(secretsDir, { recursive: true, force: true });
  });

  async function createInvite(companyId: string, acceptedAt: Date | null = null) {
    const token = `pcp_invite_${randomUUID()}`;
    const [invite] = await db
      .insert(invites)
      .values({
        companyId,
        inviteType: "company_join",
        tokenHash: createHash("sha256").update(token).digest("hex"),
        allowedJoinTypes: "both",
        defaultsPayload: { human: { role: "operator" } },
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        acceptedAt,
      })
      .returning();
    return { id: invite!.id, token };
  }

  async function createCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    return companyId;
  }

  const hermesJoin = {
    requestType: "agent",
    agentName: "Hermes Gateway",
    adapterType: "hermes_gateway",
    agentDefaultsPayload: {
      apiBaseUrl: "https://hermes.example",
      apiKey: "not-a-real-key",
      paperclipApiUrl: "https://paperclip.example",
    },
  };

  function accept(userId: string | null, token: string, body: object = { requestType: "human" }) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = userId
        ? { type: "board", source: "session", userId, companyIds: [], memberships: [] }
        : { type: "none" };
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
    // `.then` sends the request now rather than at the later await.
    return request(app)
      .post(`/api/invites/${token}/accept`)
      .send(body)
      .then((res) => res);
  }

  /** Runs `start` while the invite row is locked, and releases once `blocked` writers queue on it. */
  async function whileInviteLocked<T>(
    inviteId: string,
    blocked: number,
    start: () => Promise<T>[],
    beforeRelease?: (tx: DbTransaction) => Promise<unknown>,
  ) {
    let pending: Promise<T>[] = [];
    await db.transaction(async (tx) => {
      await tx.select().from(invites).where(eq(invites.id, inviteId)).for("update");
      pending = start();
      await expect
        .poll(
          async () => {
            const rows = await db.execute(
              sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
            );
            return Number((Array.from(rows)[0] as { n: number }).n);
          },
          { timeout: 10_000 },
        )
        .toBe(blocked);
      await beforeRelease?.(tx);
    });
    return Promise.all(pending);
  }

  const memberships = (companyId: string) =>
    db.select().from(companyMemberships).where(eq(companyMemberships.companyId, companyId));

  const secrets = (companyId: string) =>
    db.select().from(companySecrets).where(eq(companySecrets.companyId, companyId));

  it("admits only one of two concurrent accepts", async () => {
    const companyId = await createCompany();
    const users = [`user-${randomUUID()}`, `user-${randomUUID()}`];
    // Earlier join requests put both accepts on the reuse path.
    for (const userId of users) {
      const old = await createInvite(companyId, new Date());
      await db.insert(joinRequests).values({
        inviteId: old.id,
        companyId,
        requestType: "human",
        status: "approved",
        requestIp: "127.0.0.1",
        requestingUserId: userId,
      });
    }
    const invite = await createInvite(companyId);

    const responses = await whileInviteLocked(invite.id, 2, () =>
      users.map((userId) => accept(userId, invite.token)),
    );

    expect(responses.map((res) => res.status).sort()).toEqual([202, 409]);
    expect(await memberships(companyId)).toHaveLength(1);
  });

  it.each([
    ["grant access", "principal_permission_grants", "false"],
    ["log the approval", "activity_log", "action <> 'join.approved'"],
  ])("leaves the invite usable when a reused join fails to %s", async (_step, table, check) => {
    const companyId = await createCompany();
    const userId = `user-${randomUUID()}`;
    const old = await createInvite(companyId, new Date());
    await db.insert(joinRequests).values({
      inviteId: old.id,
      companyId,
      requestType: "human",
      status: "pending_approval",
      requestIp: "127.0.0.1",
      requestingUserId: userId,
    });
    // An archived member rejoining: a replay would refuse them, so only a rollback helps.
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "archived",
      membershipRole: "operator",
    });
    const invite = await createInvite(companyId);

    await db.execute(sql.raw(`alter table ${table} add constraint fail_write check (${check}) not valid`));
    let failed;
    try {
      failed = await accept(userId, invite.token);
    } finally {
      await db.execute(sql.raw(`alter table ${table} drop constraint fail_write`));
    }

    expect(failed.status).toBe(500);
    expect((await memberships(companyId))[0]!.status).toBe("archived");
    const [unused] = await db.select().from(invites).where(eq(invites.id, invite.id));
    expect(unused!.acceptedAt).toBeNull();

    const retried = await accept(userId, invite.token);

    expect(retried.status).toBe(202);
    expect((await memberships(companyId))[0]!.status).toBe("active");
    const logged = await db.select().from(activityLog).where(eq(activityLog.companyId, companyId));
    // The failed attempt leaves no rows behind; the retry writes one of each.
    expect(logged.map((row) => row.action).filter((a) => a.startsWith("join.")).sort())
      .toEqual(["join.approved", "join.requested"]);
  });

  it("admits nobody when the invite is revoked mid-accept", async () => {
    const companyId = await createCompany();
    const invite = await createInvite(companyId);

    const [res] = await whileInviteLocked(
      invite.id,
      1,
      () => [accept(`user-${randomUUID()}`, invite.token)],
      (tx) => tx.update(invites).set({ revokedAt: new Date() }).where(eq(invites.id, invite.id)),
    );

    expect(res!.status).toBe(409);
    expect(await memberships(companyId)).toHaveLength(0);
    expect(await db.select().from(joinRequests).where(eq(joinRequests.inviteId, invite.id))).toHaveLength(0);
  });

  it("stores the gateway key secret with the accept that consumes the invite", async () => {
    const companyId = await createCompany();
    const invite = await createInvite(companyId);

    const res = await accept(null, invite.token, hermesJoin);

    expect(res.status).toBe(202);
    const [secret] = await secrets(companyId);
    const [joinRequest] = await db.select().from(joinRequests).where(eq(joinRequests.inviteId, invite.id));
    expect(joinRequest!.agentDefaultsPayload).toMatchObject({ apiKey: { type: "secret_ref", secretId: secret!.id } });
  });

  it("leaves no gateway key secret behind when the accept is refused", async () => {
    const companyId = await createCompany();
    const invite = await createInvite(companyId);

    const [res] = await whileInviteLocked(
      invite.id,
      1,
      () => [accept(null, invite.token, hermesJoin)],
      (tx) => tx.update(invites).set({ revokedAt: new Date() }).where(eq(invites.id, invite.id)),
    );

    expect(res!.status).toBe(409);
    expect(await secrets(companyId)).toHaveLength(0);
  });

  it("still returns the claim secret when the branding read fails after the commit", async () => {
    const companyId = await createCompany();
    const invite = await createInvite(companyId);
    await db.execute(sql`alter table company_logos rename to company_logos_off`);
    try {
      const res = await accept(null, invite.token, {
        requestType: "agent",
        agentName: "Gateway Agent",
        adapterType: "openclaw_gateway",
        agentDefaultsPayload: { url: "wss://gateway.example", headers: { "x-openclaw-token": "gateway-token-1234567890" } },
      });
      expect(res.status).toBe(202);
      expect(res.body.claimSecret).toMatch(/^pcp_claim_/);
    } finally {
      await db.execute(sql`alter table company_logos_off rename to company_logos`);
    }
  });

  it("still returns the claim secret when the activity log write fails after the commit", async () => {
    const companyId = await createCompany();
    const invite = await createInvite(companyId);
    await db.execute(sql`alter table activity_log rename to activity_log_off`);
    try {
      const res = await accept(null, invite.token, {
        requestType: "agent",
        agentName: "Gateway Agent",
        adapterType: "openclaw_gateway",
        agentDefaultsPayload: { url: "wss://gateway.example", headers: { "x-openclaw-token": "gateway-token-1234567890" } },
      });
      expect(res.status).toBe(202);
      expect(res.body.claimSecret).toMatch(/^pcp_claim_/);
    } finally {
      await db.execute(sql`alter table activity_log_off rename to activity_log`);
    }
  });
});
