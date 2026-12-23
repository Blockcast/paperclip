import { createHmac, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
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
const SECRET = "lin_wh_route_test";

describeDb("POST /api/auth/linear/webhook signature", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const pluginId = randomUUID();
  const signingCompany = randomUUID();
  const otherCompany = randomUUID();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-linear-webhook-signature-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values([
      { id: signingCompany, name: "Signing", issuePrefix: "SIG" },
      { id: otherCompany, name: "Other", issuePrefix: "OTH" },
    ]);
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: "paperclip-plugin-linear",
      packageName: "paperclip-plugin-linear",
      version: "0.0.0",
      manifestJson: {} as never,
    });
    await db.insert(pluginConfig).values([
      { pluginId, companyId: signingCompany, configJson: { linearWebhookSigningSecret: SECRET } },
      { pluginId, companyId: otherCompany, configJson: {} },
    ]);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedLinkedIssue(companyId: string) {
    const id = randomUUID();
    const linearId = randomUUID();
    await db.insert(issues).values({ id, companyId, title: "linked", status: "todo" });
    await db.insert(pluginState).values({
      pluginId,
      scopeKind: "instance",
      stateKey: `linear:${linearId}`,
      valueJson: id,
    });
    return { id, linearId };
  }

  async function sendRemove(linearId: string, secret: string | null) {
    const app = express();
    registerBodyParsers(app);
    app.use("/api/auth/linear", linearAuthRoutes(db, {} as never));
    const body = JSON.stringify({ type: "Issue", action: "remove", data: { id: linearId } });
    const req = request(app).post("/api/auth/linear/webhook").set("Content-Type", "application/json");
    if (secret) req.set("Linear-Signature", createHmac("sha256", secret).update(body).digest("hex"));
    return req.send(body);
  }

  const statusOf = async (id: string) =>
    (await db.select({ status: issues.status }).from(issues).where(eq(issues.id, id)))[0]!.status;

  it("refuses unsigned and wrongly signed requests without writing", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    expect((await sendRemove(issue.linearId, null)).status).toBe(401);
    expect((await sendRemove(issue.linearId, "wrong")).status).toBe(401);
    expect(await statusOf(issue.id)).toBe("todo");
  });

  it("applies a correctly signed request", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    expect((await sendRemove(issue.linearId, SECRET)).status).toBe(200);
    expect(await statusOf(issue.id)).toBe("cancelled");
  });

  it("does not write to a company whose secret did not sign the request", async () => {
    const issue = await seedLinkedIssue(otherCompany);
    expect((await sendRemove(issue.linearId, SECRET)).status).toBe(200);
    expect(await statusOf(issue.id)).toBe("todo");
  });

  it("fails closed when no secret is configured", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    await db.update(pluginConfig).set({ configJson: {} });
    expect((await sendRemove(issue.linearId, SECRET)).status).toBe(401);
    expect(await statusOf(issue.id)).toBe("todo");
  });
});
