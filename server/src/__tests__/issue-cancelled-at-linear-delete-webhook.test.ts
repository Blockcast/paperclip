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

describeDb("POST /api/auth/linear/webhook close times", () => {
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

  async function seedLinked(values: { status: string; completedAt?: Date | null; cancelledAt?: Date | null }) {
    const id = randomUUID();
    const linearId = randomUUID();
    await db.insert(issues).values({ id, companyId, title: "linked", assigneeUserId: "user-1", ...values });
    await db.insert(pluginState).values({ pluginId, scopeKind: "instance", stateKey: `linear:${linearId}`, valueJson: id });
    return { id, linearId };
  }

  async function deliver(action: "update" | "remove", data: Record<string, unknown>, updatedFrom?: object) {
    const app = express();
    registerBodyParsers(app);
    app.use("/api/auth/linear", linearAuthRoutes(db, {} as never));
    const body = JSON.stringify({ type: "Issue", action, data, updatedFrom, webhookTimestamp: Date.now() });

    const res = await request(app)
      .post("/api/auth/linear/webhook")
      .set("Content-Type", "application/json")
      .set("Linear-Signature", createHmac("sha256", secret).update(body).digest("hex"))
      .send(body);

    expect(res.status).toBe(200);
  }

  it.each([
    { before: "todo", cancelledBefore: null, keeps: false },
    { before: "cancelled", cancelledBefore: earlier, keeps: true },
    // Reopened before reopening cleared the old cancel time.
    { before: "todo", cancelledBefore: earlier, keeps: false },
    { before: "done", cancelledBefore: null, keeps: false },
  ])("sets cancelledAt on a removed $before issue (keeps its own: $keeps)", async ({ before, cancelledBefore, keeps }) => {
    const completedAt = before === "done" ? earlier : null;
    const { id, linearId } = await seedLinked({ status: before, completedAt, cancelledAt: cancelledBefore });
    const startedAt = Date.now();

    await deliver("remove", { id: linearId });

    const [issue] = await db.select().from(issues).where(eq(issues.id, id));
    expect(issue!.status).toBe("cancelled");
    expect(issue!.completedAt).toBeNull();
    if (keeps) expect(issue!.cancelledAt).toEqual(cancelledBefore);
    else expect(issue!.cancelledAt!.getTime()).toBeGreaterThanOrEqual(startedAt);
  });

  it.each([
    { before: "todo", state: "canceled", after: "cancelled", keeps: false },
    { before: "cancelled", state: "canceled", after: "cancelled", keeps: true },
    { before: "cancelled", state: "unstarted", after: "todo", keeps: false },
    { before: "todo", state: "completed", after: "done", keeps: false },
    { before: "done", state: "completed", after: "done", keeps: true },
    { before: "done", state: "started", after: "in_progress", keeps: false },
  ])("maintains the close times when an update moves $before to $after", async ({ before, state, after, keeps }) => {
    const { id, linearId } = await seedLinked({
      status: before,
      completedAt: before === "done" ? earlier : null,
      cancelledAt: before === "cancelled" ? earlier : null,
    });
    const startedAt = Date.now();

    await deliver("update", { id: linearId, state: { type: state } }, { stateId: "old" });

    const [issue] = await db.select().from(issues).where(eq(issues.id, id));
    expect(issue!.status).toBe(after);
    for (const [status, at] of [["done", issue!.completedAt], ["cancelled", issue!.cancelledAt]] as const) {
      if (after !== status) expect(at).toBeNull();
      else if (keeps) expect(at).toEqual(earlier);
      else expect(at!.getTime()).toBeGreaterThanOrEqual(startedAt);
    }
  });
});
