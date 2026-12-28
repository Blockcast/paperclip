import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, companies, createDb, invites } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { accessRoutes } from "../routes/access.js";
import { errorHandler } from "../middleware/index.js";
import { buildHostServices } from "../services/plugin-host-services.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("revoking an invite that changes mid-revoke", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-invite-revoke-consumed-");
    db = createDb(tempDb.connectionString);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  /**
   * Starts `revokes` calls of `revoke` against a locked invite. Once all queue on the lock, releases
   * it, accepting or deleting the invite first when `accept` or `remove` is set.
   */
  async function revokeWhileLocked<T>(
    revoke: (companyId: string, inviteId: string) => Promise<T>,
    { revokes, accept = false, remove = false }: { revokes: number; accept?: boolean; remove?: boolean },
  ) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    const [invite] = await db
      .insert(invites)
      .values({
        companyId,
        inviteType: "company_join",
        tokenHash: randomUUID(),
        allowedJoinTypes: "both",
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      })
      .returning();

    let pending!: Promise<PromiseSettledResult<T>[]>;
    await db.transaction(async (tx) => {
      await tx.select().from(invites).where(eq(invites.id, invite!.id)).for("update");
      pending = Promise.allSettled(Array.from({ length: revokes }, () => revoke(companyId, invite!.id)));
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
        .toBe(revokes);
      if (accept) await tx.update(invites).set({ acceptedAt: new Date() }).where(eq(invites.id, invite!.id));
      if (remove) await tx.delete(invites).where(eq(invites.id, invite!.id));
    });

    const results = await pending;
    const [after] = await db.select().from(invites).where(eq(invites.id, invite!.id));
    const logged = await db.select().from(activityLog).where(eq(activityLog.companyId, companyId));
    return { results, after: after!, logged };
  }

  function revokeByRoute(_companyId: string, inviteId: string) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = { type: "board", source: "local_implicit", userId: "local-board" };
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
    return request(app).post(`/api/invites/${inviteId}/revoke`).then((res) => res.status);
  }

  function pluginServices() {
    const eventBus = { forPlugin: () => ({ emit: async () => {}, subscribe: () => {}, clear: () => {} }) };
    return buildHostServices(db, "plugin-record-id", "paperclip.test", eventBus as never);
  }

  it("returns a conflict from the route", async () => {
    const { results, after, logged } = await revokeWhileLocked(revokeByRoute, { revokes: 1, accept: true });

    expect(results).toEqual([{ status: "fulfilled", value: 409 }]);
    expect(after.revokedAt).toBeNull();
    expect(logged).toEqual([]);
  });

  it("returns an error to a plugin", async () => {
    const services = pluginServices();

    const { results, after, logged } = await revokeWhileLocked(
      (companyId, inviteId) => services.access.revokeInvite({ companyId, inviteId }),
      { revokes: 1, accept: true },
    );
    services.dispose();

    expect(results).toMatchObject([{ status: "rejected", reason: { message: "Invite already consumed" } }]);
    expect(after.revokedAt).toBeNull();
    expect(logged).toEqual([]);
  });

  it("returns not found from the route when the invite is deleted", async () => {
    const { results, logged } = await revokeWhileLocked(revokeByRoute, { revokes: 1, remove: true });

    expect(results).toEqual([{ status: "fulfilled", value: 404 }]);
    expect(logged).toEqual([]);
  });

  it("returns not found to a plugin when the invite is deleted", async () => {
    const services = pluginServices();

    const { results, logged } = await revokeWhileLocked(
      (companyId, inviteId) => services.access.revokeInvite({ companyId, inviteId }),
      { revokes: 1, remove: true },
    );
    services.dispose();

    expect(results).toMatchObject([{ status: "rejected", reason: { message: "Invite not found" } }]);
    expect(logged).toEqual([]);
  });

  it("logs one revoke for two concurrent route calls", async () => {
    const { results, after, logged } = await revokeWhileLocked(revokeByRoute, { revokes: 2, accept: false });

    expect(results).toEqual([
      { status: "fulfilled", value: 200 },
      { status: "fulfilled", value: 200 },
    ]);
    expect(after.revokedAt).not.toBeNull();
    expect(logged.map((entry) => entry.action)).toEqual(["invite.revoked"]);
  });

  it("logs one revoke for two concurrent plugin calls", async () => {
    const services = pluginServices();

    const { results, after, logged } = await revokeWhileLocked(
      (companyId, inviteId) => services.access.revokeInvite({ companyId, inviteId }),
      { revokes: 2, accept: false },
    );
    services.dispose();

    // Both callers see the one `revokedAt` that was written.
    for (const result of results) {
      expect(result).toMatchObject({ status: "fulfilled", value: { revokedAt: after.revokedAt } });
    }
    expect(logged.map((entry) => entry.action)).toEqual(["invite.revoked_by_plugin"]);
  });
});
