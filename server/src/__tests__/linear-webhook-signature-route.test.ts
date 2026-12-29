import { createHash, createHmac, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DrizzleQueryError, eq, inArray, sql } from "drizzle-orm";
import { activityLog, companies, createDb, issueComments, issues, labels, linearIssueLinks, pluginConfig, plugins, pluginState, projects } from "@paperclipai/db";
import { registerBodyParsers } from "../http/body-parsers.js";
import { registerWebhookWithToken } from "../linear-tunnel.js";
import { logger } from "../middleware/logger.js";
import { findLinearTunnelTarget, linearAuthRoutes } from "../routes/linear-auth.js";
import { secretService } from "../services/index.js";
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

  async function send(event: object, secret: string | null, sentAt = Date.now(), routeDb = db) {
    const app = express();
    registerBodyParsers(app);
    app.use("/api/auth/linear", linearAuthRoutes(routeDb, {} as never));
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

  const update = (linearId: string, createdAt: string, title: string) =>
    ({ type: "Issue", action: "update", createdAt, data: { id: linearId, title } });

  const issueRow = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!;

  const activityCount = async (id: string) =>
    (await db.select().from(activityLog).where(eq(activityLog.entityId, id))).length;

  // The outbox case also proves the plugin event commits or rolls back with the change.
  it.each(["activity_log", "plugin_event_outbox"])("answers 500 when the %s write fails and applies the retried delivery once", async (table) => {
    const issue = await seedLinkedIssue(signingCompany);
    const event = update(issue.linearId, "2026-01-01T00:00:00.000Z", "from Linear");
    const sentAt = Date.now();
    // Fails after the issue row is written, so the whole change has to roll back.
    await db.execute(sql.raw(`
      create function fail_activity() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$;
      create trigger fail_activity before insert on ${table} for each row execute function fail_activity();
    `));
    try {
      expect((await send(event, SECRET, sentAt)).status).toBe(500);
      expect((await issueRow(issue.id)).title).toBe("linked");
    } finally {
      await db.execute(sql.raw("drop function fail_activity cascade"));
    }

    expect((await send(event, SECRET, sentAt)).status).toBe(200);
    expect((await issueRow(issue.id)).title).toBe("from Linear");
    // A retry re-stamped by Linear has a new body, so only the event time identifies it.
    expect((await send(event, SECRET, sentAt + 1)).status).toBe(200);
    expect(await activityCount(issue.id)).toBe(1);
  });

  it("does not apply an update older than one already applied", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    expect((await send(update(issue.linearId, "2026-01-02T00:00:00.000Z", "newer"), SECRET)).status).toBe(200);
    expect((await send(update(issue.linearId, "2026-01-01T00:00:00.000Z", "older"), SECRET)).status).toBe(200);
    expect((await issueRow(issue.id)).title).toBe("newer");
    expect(await activityCount(issue.id)).toBe(1);
    expect((await send(update(issue.linearId, "2026-01-03T00:00:00.000Z", "newest"), SECRET)).status).toBe(200);
    expect((await issueRow(issue.id)).title).toBe("newest");
  });

  it("copies the description only when Linear says it changed and the link is not paperclip-to-linear", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    await db.update(issues).set({ description: "Paperclip edit" }).where(eq(issues.id, issue.id));
    const withDescription = (createdAt: string, updatedFrom: object) => ({
      type: "Issue", action: "update", createdAt, updatedFrom,
      data: { id: issue.linearId, title: "t", description: "stale Linear text" },
    });
    expect((await send(withDescription("2026-01-01T00:00:00.000Z", { title: "old" }), SECRET)).status).toBe(200);
    expect((await issueRow(issue.id)).description).toBe("Paperclip edit");

    await db.insert(pluginState).values({
      pluginId, scopeKind: "instance", stateKey: `link:${issue.id}`,
      valueJson: JSON.stringify({ syncDirection: "paperclip-to-linear" }),
    });
    expect((await send(withDescription("2026-01-02T00:00:00.000Z", { description: "old" }), SECRET)).status).toBe(200);
    expect((await issueRow(issue.id)).description).toBe("Paperclip edit");

    await db.delete(pluginState).where(eq(pluginState.stateKey, `link:${issue.id}`));
    expect((await send(withDescription("2026-01-03T00:00:00.000Z", { description: "old" }), SECRET)).status).toBe(200);
    expect((await issueRow(issue.id)).description).toBe("stale Linear text");
  });

  it("copies a description edit whose event arrives after a newer title update, and ignores a non-object updatedFrom", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    const ev = (createdAt: string, updatedFrom: unknown, data: object) => ({
      type: "Issue", action: "update", createdAt, updatedFrom, data: { id: issue.linearId, ...data },
    });
    expect((await send(ev("2026-01-02T00:00:00.000Z", { title: "old" }, { title: "newer" }), SECRET)).status).toBe(200);
    expect((await send(ev("2026-01-01T00:00:00.000Z", { description: "old" }, { title: "older", description: "edited in Linear" }), SECRET)).status).toBe(200);
    const row = await issueRow(issue.id);
    expect(row.title).toBe("newer");
    expect(row.description).toBe("edited in Linear");
    expect((await send(ev("2026-01-03T00:00:00.000Z", "oops", { description: "x" }), SECRET)).status).toBe(200);
    expect((await issueRow(issue.id)).description).toBe("edited in Linear");
  });

  it("skips a description edit when the unlinked company setting is paperclip-to-linear", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    await db.update(issues).set({ description: "Paperclip edit" }).where(eq(issues.id, issue.id));
    const setConfig = (configJson: object) => db.update(pluginConfig).set({ configJson }).where(eq(pluginConfig.companyId, signingCompany));
    await setConfig({ linearWebhookSigningSecret: SECRET, syncDirection: "paperclip-to-linear" });
    const event = { type: "Issue", action: "update", createdAt: "2026-01-01T00:00:00.000Z", updatedFrom: { description: "old" }, data: { id: issue.linearId, description: "Linear text" } };
    try {
      expect((await send(event, SECRET)).status).toBe(200);
    } finally {
      await setConfig({ linearWebhookSigningSecret: SECRET });
    }
    expect((await issueRow(issue.id)).description).toBe("Paperclip edit");
  });

  it("does not reopen a removed issue with an older update", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    const remove = { type: "Issue", action: "remove", createdAt: "2026-01-02T00:00:00.000Z", data: { id: issue.linearId } };
    expect((await send(remove, SECRET)).status).toBe(200);
    const late = {
      ...update(issue.linearId, "2026-01-01T00:00:00.000Z", "older"),
      data: { id: issue.linearId, state: { type: "started" } },
    };
    expect((await send(late, SECRET)).status).toBe(200);
    expect((await issueRow(issue.id)).status).toBe("cancelled");
  });

  /** An issue with a newer update applied, plus the older removal that is still to be delivered. */
  async function seedLateRemoval() {
    const issue = await seedLinkedIssue(signingCompany);
    const remove = { type: "Issue", action: "remove", createdAt: "2026-01-01T00:00:00.000Z", data: { id: issue.linearId } };
    expect((await send(update(issue.linearId, "2026-01-02T00:00:00.000Z", "newer"), SECRET)).status).toBe(200);
    return { id: issue.id, remove };
  }

  const answer = (issue: object) => Response.json({ data: { issue } });
  const gone = () => answer({ trashed: true, archivedAt: "2026-01-01T00:00:00.000Z" });
  const notFound = () => Response.json({ errors: [{ message: "Entity not found: Issue" }], data: null }, { status: 400 });

  async function withLinear(fetchMock: ReturnType<typeof vi.fn>, run: (secretId: string) => Promise<void>, name = "linear-oauth-token") {
    const secrets = secretService(db);
    const token = await secrets.create(signingCompany, { name, provider: "local_encrypted", value: `value-of-${name}` });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await run(token.id);
    } finally {
      vi.unstubAllGlobals();
      await secrets.remove(token.id);
    }
  }

  it("applies a retried removal after a newer update, and only once", async () => {
    await withLinear(vi.fn().mockImplementation(async () => gone()), async () => {
      const { id, remove } = await seedLateRemoval();
      expect((await send(remove, SECRET)).status).toBe(200);
      expect((await issueRow(id)).status).toBe("cancelled");
      await db.update(issues).set({ status: "todo" }).where(eq(issues.id, id));
      expect((await send(remove, SECRET, Date.now() + 1)).status).toBe(200);
      expect((await issueRow(id)).status).toBe("todo");
    });
  });

  it("asks Linear before a retried removal hides an issue with a newer update", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(answer({ trashed: null, archivedAt: null }))
      .mockResolvedValueOnce(notFound());
    await withLinear(fetchMock, async () => {
      const restored = await seedLateRemoval();
      expect((await send(restored.remove, SECRET)).status).toBe(200);
      expect((await issueRow(restored.id)).hiddenAt).toBeNull();
      // "Entity not found" can also mean the token cannot see the issue.
      const unseen = await seedLateRemoval();
      expect((await send(unseen.remove, SECRET)).status).toBe(200);
      expect((await issueRow(unseen.id)).hiddenAt).toBeNull();
    });
  });

  it.each([
    ["a refusal", () => new Response("", { status: 500 })],
    ["200 with errors", () => Response.json({ errors: [{ message: "Authentication required" }], data: null })],
    ["200 with no issue", () => Response.json({ data: null })],
  ])("retries a late removal when the lookup gets %s", async (_name, response) => {
    await withLinear(vi.fn().mockResolvedValueOnce(response()).mockResolvedValueOnce(gone()), async () => {
      const { id, remove } = await seedLateRemoval();
      expect((await send(remove, SECRET)).status).toBe(500);
      expect((await issueRow(id)).hiddenAt).toBeNull();
      expect((await send(remove, SECRET)).status).toBe(200);
      expect((await issueRow(id)).status).toBe("cancelled");
    });
  });

  it("does not hide an issue on a late removal when there is no token to ask Linear with", async () => {
    const { id, remove } = await seedLateRemoval();
    expect((await send(remove, SECRET)).status).toBe(200);
    expect((await issueRow(id)).hiddenAt).toBeNull();
  });

  it("uses the plugin's own OAuth token only for the company that connected it", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => gone());
    vi.stubGlobal("fetch", fetchMock);
    const owner = (companyId: string, token = "plugin-oauth") => ({
      companyId,
      tokenSha256: createHash("sha256").update(token).digest("hex"),
    });
    const connectedBy = (companyId: string, token?: string) =>
      db.update(pluginState).set({ valueJson: owner(companyId, token) }).where(eq(pluginState.stateKey, "oauth-token-owner"));
    await db.insert(pluginState).values([
      { pluginId, scopeKind: "instance", stateKey: "oauth-token", valueJson: "plugin-oauth" },
      { pluginId, scopeKind: "instance", stateKey: "oauth-token-owner", valueJson: owner(otherCompany) },
    ]);
    try {
      const other = await seedLateRemoval();
      expect((await send(other.remove, SECRET)).status).toBe(200);
      expect((await issueRow(other.id)).hiddenAt).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();

      // The signing company is on record, but the stored token was replaced since.
      await connectedBy(signingCompany, "replaced-token");
      const stale = await seedLateRemoval();
      expect((await send(stale.remove, SECRET)).status).toBe(200);
      expect((await issueRow(stale.id)).hiddenAt).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();

      await connectedBy(signingCompany);
      const own = await seedLateRemoval();
      expect((await send(own.remove, SECRET)).status).toBe(200);
      expect((await issueRow(own.id)).status).toBe("cancelled");
      expect(fetchMock.mock.calls[0]![1].headers.Authorization).toBe("plugin-oauth");
    } finally {
      vi.unstubAllGlobals();
      await db.delete(pluginState).where(inArray(pluginState.stateKey, ["oauth-token", "oauth-token-owner"]));
    }
  });

  const setTokenRef = (linearTokenRef?: string) =>
    db.update(pluginConfig)
      .set({ configJson: { linearWebhookSigningSecret: SECRET, linearTokenRef } })
      .where(eq(pluginConfig.companyId, signingCompany));

  it("asks with the plugin's linearTokenRef, without taking a second connection inside the transaction", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => gone());
    const oneConnection = createDb(tempDb.connectionString, 1);
    await withLinear(fetchMock, async (refId) => {
      await setTokenRef(refId);
      try {
        const { id, remove } = await seedLateRemoval();
        expect((await send(remove, SECRET, Date.now(), oneConnection)).status).toBe(200);
        expect((await issueRow(id)).status).toBe("cancelled");
        expect(fetchMock.mock.calls[0]![1].headers.Authorization).toBe("value-of-api-key");
      } finally {
        await setTokenRef();
      }
    }, "api-key");
  });

  it("applies an in-order removal even when the token cannot be resolved", async () => {
    const foreign = await secretService(db).create(otherCompany, { name: "foreign", provider: "local_encrypted", value: "x" });
    await setTokenRef(foreign.id);
    try {
      const issue = await seedLinkedIssue(signingCompany);
      expect((await sendRemove(issue.linearId, SECRET)).status).toBe(200);
      expect(await statusOf(issue.id)).toBe("cancelled");
      const late = await seedLateRemoval();
      const logged = vi.spyOn(console, "error");
      expect((await send(late.remove, SECRET)).status).toBe(500);
      expect(String(logged.mock.calls[0]?.[1])).toContain("linearTokenRef");
      logged.mockClear();
      await setTokenRef("lin_api_pasted_by_mistake");
      expect((await send(late.remove, SECRET)).status).toBe(500);
      expect(String(logged.mock.calls[0]?.[1])).toContain("linearTokenRef");
      expect(String(logged.mock.calls[0]?.[1])).not.toContain("lin_api");
      logged.mockRestore();
    } finally {
      await setTokenRef();
      await secretService(db).remove(foreign.id);
    }
  });

  it("does not let an event nothing applies make a failed update look stale", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    const create = { type: "Issue", action: "create", createdAt: "2026-01-02T00:00:00.000Z", data: { id: issue.linearId } };
    expect((await send(create, SECRET)).status).toBe(200);
    expect((await send(update(issue.linearId, "2026-01-01T00:00:00.000Z", "retried"), SECRET)).status).toBe(200);
    expect((await issueRow(issue.id)).title).toBe("retried");
    // It still counts against an older removal, in case a restore arrives this way.
    const remove = { type: "Issue", action: "remove", createdAt: "2026-01-01T12:00:00.000Z", data: { id: issue.linearId } };
    expect((await send(remove, SECRET)).status).toBe(200);
    expect((await issueRow(issue.id)).hiddenAt).toBeNull();
  });

  async function seedIssue(identifier: string) {
    const id = randomUUID();
    await db.insert(issues).values({ id, companyId: signingCompany, identifier, title: "linked", status: "todo" });
    return id;
  }

  const storedLink = async (linearId: string) =>
    (await db.select().from(pluginState).where(eq(pluginState.stateKey, `linear:${linearId}`))).map((row) => row.valueJson);

  async function sendWithCorruptLink(linearId: string, identifier: string) {
    await db.insert(pluginState).values({ pluginId, scopeKind: "instance", stateKey: `linear:${linearId}`, valueJson: "undefined" });
    const event = update(linearId, "2026-01-01T00:00:00.000Z", "from Linear");
    expect((await send({ ...event, data: { ...event.data, identifier } }, SECRET)).status).toBe(200);
  }

  it("replaces a non-UUID link with the issue matched by identifier", async () => {
    const linearId = randomUUID();
    const id = await seedIssue("SIG-901");
    await sendWithCorruptLink(linearId, "SIG-901");
    expect((await issueRow(id)).title).toBe("from Linear");
    expect(await storedLink(linearId)).toEqual([id]);
  });

  it("prefers the link table over another issue holding Linear's identifier", async () => {
    const linearId = randomUUID();
    const mirror = await seedIssue("SIG-902");
    const unrelated = await seedIssue("SIG-903");
    await db.insert(linearIssueLinks).values({
      companyId: signingCompany, paperclipIssueId: mirror, linearIssueId: linearId, linearIdentifier: "SIG-903",
    });
    await sendWithCorruptLink(linearId, "SIG-903");
    expect((await issueRow(mirror)).title).toBe("from Linear");
    expect((await issueRow(unrelated)).title).toBe("linked");
    expect(await storedLink(linearId)).toEqual([mirror]);
  });

  it("creates nothing for an Issue create event: the plugin webhook owns creation", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    const before = (await db.select().from(issues)).length;
    const data = { id: issue.linearId, identifier: "LIN-999", number: 999, title: "from Linear" };
    expect((await send({ type: "Issue", action: "create", data }, SECRET)).status).toBe(200);
    expect((await db.select().from(issues)).length).toBe(before);

    const linearId = randomUUID();
    await seedIssue("SIG-904");
    const event = { type: "Issue", action: "create", data: { id: linearId, identifier: "SIG-904" } };
    expect((await send(event, SECRET)).status).toBe(200);
    expect(await storedLink(linearId)).toEqual([]);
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
    Response.json({ data: { webhooks: { nodes: [{ id: "w1", label: "Paperclip Sync (auto)", url: "", allPublicTeams: false, team: { id: "team" } }] } } });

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
      ({ id, label: "Paperclip Sync (auto)", url: "", allPublicTeams: false, team: { id: teamId } });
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
