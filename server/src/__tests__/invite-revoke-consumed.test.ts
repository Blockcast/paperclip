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

describeEmbeddedPostgres("revoking an invite that is consumed mid-revoke", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-invite-revoke-consumed-");
    db = createDb(tempDb.connectionString);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  /** Runs `revoke` against a locked invite, and accepts the invite once the revoke queues on the lock. */
  async function revokeDuringAccept<T>(revoke: (companyId: string, inviteId: string) => Promise<T>) {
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
      pending = Promise.allSettled([revoke(companyId, invite!.id)]);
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
        .toBe(1);
      await tx.update(invites).set({ acceptedAt: new Date() }).where(eq(invites.id, invite!.id));
    });

    const [result] = await pending;
    const [after] = await db.select().from(invites).where(eq(invites.id, invite!.id));
    const logged = await db.select().from(activityLog).where(eq(activityLog.companyId, companyId));
    return { result: result!, after: after!, logged };
  }

  it("returns a conflict from the route", async () => {
    const { result, after, logged } = await revokeDuringAccept((_companyId, inviteId) => {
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
    });

    expect(result).toEqual({ status: "fulfilled", value: 409 });
    expect(after.revokedAt).toBeNull();
    expect(logged).toEqual([]);
  });

  it("returns an error to a plugin", async () => {
    const eventBus = { forPlugin: () => ({ emit: async () => {}, subscribe: () => {}, clear: () => {} }) };
    const services = buildHostServices(db, "plugin-record-id", "paperclip.test", eventBus as never);

    const { result, after, logged } = await revokeDuringAccept((companyId, inviteId) =>
      services.access.revokeInvite({ companyId, inviteId }),
    );
    services.dispose();

    expect(result).toMatchObject({ status: "rejected", reason: { message: "Invite already consumed" } });
    expect(after.revokedAt).toBeNull();
    expect(logged).toEqual([]);
  });
});
