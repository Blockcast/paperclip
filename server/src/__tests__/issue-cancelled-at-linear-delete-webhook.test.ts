import { createHmac, randomUUID } from "node:crypto";
import request from "supertest";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { companies, createDb, issues, pluginConfig, plugins, pluginState } from "@paperclipai/db";
import { registerBodyParsers } from "../http/body-parsers.js";
import { linearAuthRoutes } from "../routes/linear-auth.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("POST /api/auth/linear/webhook issue removal", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const pluginId = randomUUID();
  const companyId = randomUUID();
  const secret = randomUUID();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-linear-webhook-delete-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Linear", issuePrefix: "LIN" });
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: "paperclip-plugin-linear",
      packageName: "paperclip-plugin-linear",
      version: "0.0.0",
      manifestJson: {} as never,
    });
    await db.insert(pluginConfig).values({ pluginId, companyId, configJson: { linearWebhookSigningSecret: secret } });
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  const earlier = new Date("2026-01-01T00:00:00.000Z");

  it.each([
    { before: "todo", cancelledBefore: null, keeps: false },
    { before: "cancelled", cancelledBefore: earlier, keeps: true },
    // Reopened from Linear: that update leaves the old cancel time behind.
    { before: "todo", cancelledBefore: earlier, keeps: false },
  ])("sets cancelledAt on a $before issue (keeps its own: $keeps)", async ({ before, cancelledBefore, keeps }) => {
    const id = randomUUID();
    const linearId = randomUUID();
    await db.insert(issues).values({ id, companyId, title: "linked", status: before, cancelledAt: cancelledBefore });
    await db.insert(pluginState).values({ pluginId, scopeKind: "instance", stateKey: `linear:${linearId}`, valueJson: id });
    const app = express();
    registerBodyParsers(app);
    app.use("/api/auth/linear", linearAuthRoutes(db, {} as never));
    const startedAt = Date.now();
    const body = JSON.stringify({ type: "Issue", action: "remove", data: { id: linearId }, webhookTimestamp: startedAt });

    const res = await request(app)
      .post("/api/auth/linear/webhook")
      .set("Content-Type", "application/json")
      .set("Linear-Signature", createHmac("sha256", secret).update(body).digest("hex"))
      .send(body);

    expect(res.status).toBe(200);
    const [issue] = await db.select().from(issues).where(eq(issues.id, id));
    expect(issue!.status).toBe("cancelled");
    if (keeps) expect(issue!.cancelledAt).toEqual(cancelledBefore);
    else expect(issue!.cancelledAt!.getTime()).toBeGreaterThanOrEqual(startedAt);
  });
});
