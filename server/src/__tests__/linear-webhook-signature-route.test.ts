import { createHmac, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { companies, createDb, issues, pluginConfig, plugins, pluginState } from "@paperclipai/db";
import { registerBodyParsers } from "../http/body-parsers.js";
import { registerWebhookWithToken } from "../linear-tunnel.js";
import { logger } from "../middleware/logger.js";
import { findLinearTunnelTarget, linearAuthRoutes } from "../routes/linear-auth.js";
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
  });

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

  async function sendRemove(linearId: string, secret: string | null, sentAt = Date.now()) {
    const app = express();
    registerBodyParsers(app);
    app.use("/api/auth/linear", linearAuthRoutes(db, {} as never));
    const body = JSON.stringify({ type: "Issue", action: "remove", data: { id: linearId }, webhookTimestamp: sentAt });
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

  it("accepts a delivery as old as Linear's last retry and refuses one past the window", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    const hoursAgo = (hours: number) => Date.now() - hours * 60 * 60_000;
    expect((await sendRemove(issue.linearId, SECRET, hoursAgo(9))).status).toBe(401);
    expect(await statusOf(issue.id)).toBe("todo");
    expect((await sendRemove(issue.linearId, SECRET, hoursAgo(7))).status).toBe(200);
    expect(await statusOf(issue.id)).toBe("cancelled");
  });

  it("refuses a delivery stamped further ahead than the allowed clock error", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    const minutesAhead = (minutes: number) => Date.now() + minutes * 60_000;
    expect((await sendRemove(issue.linearId, SECRET, minutesAhead(6))).status).toBe(401);
    expect(await statusOf(issue.id)).toBe("todo");
    expect((await sendRemove(issue.linearId, SECRET, minutesAhead(4))).status).toBe(200);
    expect(await statusOf(issue.id)).toBe("cancelled");
  });

  it("applies a replayed delivery only once", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    const sentAt = Date.now();
    await sendRemove(issue.linearId, SECRET, sentAt);
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, issue.id));
    expect((await sendRemove(issue.linearId, SECRET, sentAt)).status).toBe(200);
    expect(await statusOf(issue.id)).toBe("todo");
  });

  it("fails tunnel selection on a database error instead of reading it as unset", async () => {
    const broken = { select: () => { throw new Error("db down"); } } as never;
    await expect(findLinearTunnelTarget(broken, [signingCompany], async () => "token")).rejects.toThrow("db down");
  });

  it("builds the tunnel from one company's token, team and secret", async () => {
    const tokens: Record<string, string> = { [otherCompany]: "token-other", [signingCompany]: "token-signing" };
    const target = () => findLinearTunnelTarget(db, [otherCompany, signingCompany], async (id) => tokens[id]!);
    await db.update(pluginConfig)
      .set({ configJson: { teamId: "team-signing", linearWebhookSigningSecret: SECRET } })
      .where(eq(pluginConfig.companyId, signingCompany));
    // otherCompany has a token but no teamId, so it must not end the search.
    expect(await target()).toEqual({ linearToken: "token-signing", teamId: "team-signing", webhookSecret: SECRET });
    await db.update(pluginConfig)
      .set({ configJson: { teamId: "team-other" } })
      .where(eq(pluginConfig.companyId, otherCompany));
    expect(await target()).toEqual({ linearToken: "token-other", teamId: "team-other", webhookSecret: undefined });
  });

  it("neither reports success nor creates a duplicate when Linear answers an update with 200 + errors", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: { webhooks: { nodes: [{ id: "w1", label: "Paperclip Sync (auto)", url: "" }] } } }))
      .mockResolvedValue(Response.json({ errors: [{ message: "nope" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const info = vi.spyOn(logger, "info");
    try {
      await registerWebhookWithToken("https://example.test", "token", "team", SECRET);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(info).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      info.mockRestore();
    }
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
