import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, companyMemberships, createDb, invites, joinRequests } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { accessRoutes } from "../routes/access.js";
import { errorHandler } from "../middleware/index.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("invite accept consumes the invite exactly once", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-invite-accept-consume-");
    db = createDb(tempDb.connectionString);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function createInvite(companyId: string, acceptedAt: Date | null = null) {
    const token = `pcp_invite_${randomUUID()}`;
    const [invite] = await db
      .insert(invites)
      .values({
        companyId,
        inviteType: "company_join",
        tokenHash: createHash("sha256").update(token).digest("hex"),
        allowedJoinTypes: "human",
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

  function accept(userId: string, token: string) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = { type: "board", source: "session", userId, companyIds: [], memberships: [] };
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
      .send({ requestType: "human" })
      .then((res) => res);
  }

  /** Runs `start` while the invite row is locked, and releases once `blocked` writers queue on it. */
  async function whileInviteLocked<T>(
    inviteId: string,
    blocked: number,
    start: () => Promise<T>[],
    beforeRelease?: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<unknown>,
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
});
