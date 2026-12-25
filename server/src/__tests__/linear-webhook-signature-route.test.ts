import { createHmac, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DrizzleQueryError, eq } from "drizzle-orm";
import { companies, createDb, issueComments, issues, labels, pluginConfig, plugins, pluginState, projects } from "@paperclipai/db";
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

  const sendRemove = (linearId: string, secret: string | null, sentAt = Date.now()) =>
    send({ type: "Issue", action: "remove", data: { id: linearId } }, secret, sentAt);

  async function send(event: object, secret: string | null, sentAt = Date.now()) {
    const app = express();
    registerBodyParsers(app);
    app.use("/api/auth/linear", linearAuthRoutes(db, {} as never));
    const body = JSON.stringify({ ...event, webhookTimestamp: sentAt });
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

  it("answers Comment, Project and IssueLabel events without writing: the plugin webhook owns them", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    // data.id is linked to an issue, so these would pass the route's lookup if it had a branch for them.
    const data = { id: issue.linearId, issue: { id: issue.linearId }, name: "from-linear", body: "from Linear" };
    for (const type of ["Comment", "Project", "IssueLabel"]) {
      expect((await send({ type, action: "create", data }, SECRET)).status).toBe(200);
    }
    expect(await db.select().from(issueComments)).toEqual([]);
    expect(await db.select().from(projects)).toEqual([]);
    expect(await db.select().from(labels)).toEqual([]);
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

  it("leaves delivery to the plugin when its webhook reaches this instance", async () => {
    await db.update(pluginConfig)
      .set({ configJson: { teamId: "team", paperclipBaseUrl: "https://pc.example/" } })
      .where(eq(pluginConfig.companyId, signingCompany));
    await db.update(pluginConfig).set({ configJson: {} }).where(eq(pluginConfig.companyId, otherCompany));
    const target = (publicUrl?: string) =>
      findLinearTunnelTarget(db, [signingCompany], async () => "token", publicUrl);
    expect(await target("https://pc.example/app")).toBeNull();
    // Another instance's address, or none configured here: the tunnel is still needed.
    expect(await target("https://other.example")).toMatchObject({ teamId: "team" });
    expect(await target()).toMatchObject({ teamId: "team" });
  });

  it("moves on to the next company when one company's token fails to resolve", async () => {
    for (const [companyId, secret] of [[signingCompany, SECRET], [otherCompany, undefined]] as const) {
      await db.update(pluginConfig)
        .set({ configJson: { teamId: "team", linearWebhookSigningSecret: secret } })
        .where(eq(pluginConfig.companyId, companyId));
    }
    const readToken = async (id: string) => {
      if (id === otherCompany) throw new Error("vault down");
      return "token-signing";
    };
    expect(await findLinearTunnelTarget(db, [otherCompany, signingCompany], readToken))
      .toMatchObject({ linearToken: "token-signing" });
  });

  it("stops tunnel selection when the token lookup fails in the database", async () => {
    await db.update(pluginConfig)
      .set({ configJson: { teamId: "team" } })
      .where(eq(pluginConfig.companyId, otherCompany));
    const readToken = async () => {
      throw new DrizzleQueryError("select 1", [], new Error("connection reset"));
    };
    await expect(findLinearTunnelTarget(db, [otherCompany, signingCompany], readToken)).rejects.toThrow("Failed query");
  });

  const existingWebhook = () =>
    Response.json({ data: { webhooks: { nodes: [{ id: "w1", label: "Paperclip Sync (auto)", url: "https://old.trycloudflare.com/api/auth/linear/webhook", allPublicTeams: false, team: { id: "team" } }] } } });

  it.each([
    ["the list is refused", () => [new Response("", { status: 500 })]],
    ["the list answers 200 + errors", () => [Response.json({ errors: [{ message: "nope" }] })]],
    ["the update is refused", () => [existingWebhook(), new Response("", { status: 500 })]],
  ])("creates no second webhook when %s", async (_name, responses) => {
    const queued = responses();
    const fetchMock = vi.fn();
    for (const response of queued) fetchMock.mockResolvedValueOnce(response);
    vi.stubGlobal("fetch", fetchMock);
    try {
      await registerWebhookWithToken("https://example.test", "token", "team", SECRET);
      expect(fetchMock).toHaveBeenCalledTimes(queued.length);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("neither reports success nor creates a duplicate when Linear answers an update with 200 + errors", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(existingWebhook())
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

  it("reuses only a webhook that covers the team, reading every page", async () => {
    const hook = (id: string, teamId: string) =>
      ({ id, label: "Paperclip Sync (auto)", url: "https://old.trycloudflare.com/api/auth/linear/webhook", allPublicTeams: false, team: { id: teamId } });
    const page = (nodes: unknown[], endCursor: string | null) =>
      Response.json({ data: { webhooks: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes } } });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(page([hook("other-team", "team-old")], "c1"))
      .mockResolvedValueOnce(page([hook("same-team", "team")], null))
      .mockResolvedValue(Response.json({ data: {} }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await registerWebhookWithToken("https://example.test", "token", "team", SECRET);
      const variables = fetchMock.mock.calls.map((c) => JSON.parse(c[1].body as string).variables);
      expect(variables[1]).toEqual({ after: "c1" });
      expect(variables[2].id).toBe("same-team");
    } finally {
      vi.unstubAllGlobals();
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
