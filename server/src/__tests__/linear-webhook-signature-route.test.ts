import { createHmac, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DrizzleQueryError, eq, sql } from "drizzle-orm";
import { activityLog, companies, createDb, issueComments, issues, labels, linearIssueLinks, pluginConfig, plugins, pluginState, projects } from "@paperclipai/db";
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

  it("does not reopen a removed issue with an older update", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    const remove = { type: "Issue", action: "remove", createdAt: "2026-01-02T00:00:00.000Z", data: { id: issue.linearId } };
    expect((await send(remove, SECRET)).status).toBe(200);
    const late = {
      ...update(issue.linearId, "2026-01-01T00:00:00.000Z", "older"),
      data: { id: issue.linearId, state: { type: "started" } },
      updatedFrom: { stateId: "old" },
    };
    expect((await send(late, SECRET)).status).toBe(200);
    expect((await issueRow(issue.id)).status).toBe("cancelled");
  });

  it("applies a retried removal after a newer update, and only once", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    const remove = { type: "Issue", action: "remove", createdAt: "2026-01-01T00:00:00.000Z", data: { id: issue.linearId } };
    expect((await send(update(issue.linearId, "2026-01-02T00:00:00.000Z", "newer"), SECRET)).status).toBe(200);
    expect((await send(remove, SECRET)).status).toBe(200);
    expect((await issueRow(issue.id)).status).toBe("cancelled");
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, issue.id));
    expect((await send(remove, SECRET, Date.now() + 1)).status).toBe(200);
    expect((await issueRow(issue.id)).status).toBe("todo");
  });

  const stateUpdate = (linearId: string, type: string, day: number) =>
    send({
      type: "Issue", action: "update", createdAt: `2026-02-0${day}T00:00:00.000Z`,
      data: { id: linearId, state: { type } }, updatedFrom: { stateId: "old" },
    }, SECRET);

  it("stamps startedAt only when the issue enters in_progress", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    await db.update(issues).set({ assigneeUserId: "user-1" }).where(eq(issues.id, issue.id));
    await stateUpdate(issue.linearId, "started", 1);
    expect((await issueRow(issue.id)).startedAt).not.toBeNull();
    const startedAt = new Date("2026-01-01T00:00:00.000Z");
    await db.update(issues).set({ startedAt }).where(eq(issues.id, issue.id));
    await stateUpdate(issue.linearId, "started", 2);
    expect((await issueRow(issue.id)).startedAt).toEqual(startedAt);
  });

  it("sets and clears the close times when Linear cancels and reopens", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    await stateUpdate(issue.linearId, "canceled", 1);
    expect((await issueRow(issue.id)).cancelledAt).not.toBeNull();
    await stateUpdate(issue.linearId, "unstarted", 2);
    expect(await issueRow(issue.id)).toMatchObject({ status: "todo", cancelledAt: null, completedAt: null });
  });

  it("does not move an unassigned issue to in_progress, but applies the rest of the update", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    const data = { id: issue.linearId, title: "from Linear", state: { type: "started" } };
    expect((await send({ type: "Issue", action: "update", data, updatedFrom: { stateId: "old" } }, SECRET)).status).toBe(200);
    expect(await issueRow(issue.id)).toMatchObject({ status: "todo", startedAt: null, title: "from Linear" });
  });

  it("stores Linear's due date as targetDate and clears it only when Linear says it changed", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    const due = (day: number, dueDate: string | null, updatedFrom?: object) =>
      send({
        type: "Issue", action: "update", createdAt: `2026-02-0${day}T00:00:00.000Z`,
        data: { id: issue.linearId, dueDate }, updatedFrom,
      }, SECRET);
    await due(1, "2026-03-01");
    expect((await issueRow(issue.id)).targetDate).toBe("2026-03-01");
    await due(2, null, { title: "old" });
    expect((await issueRow(issue.id)).targetDate).toBe("2026-03-01");
    await due(3, null, { dueDate: "2026-03-01" });
    expect((await issueRow(issue.id)).targetDate).toBeNull();
  });

  const edit = (linearId: string, day: number, state: object, updatedFrom: object = { title: "old" }) =>
    send({
      type: "Issue", action: "update", createdAt: `2026-03-0${day}T00:00:00.000Z`,
      data: { id: linearId, title: `day ${day}`, state }, updatedFrom,
    }, SECRET);
  const todo = { id: "state-todo", name: "Todo", type: "unstarted" };
  const done = { id: "state-done", name: "Done", type: "completed" };

  it.each(["in_review", "blocked"])("keeps %s through edits that do not change the Linear state", async (status) => {
    const issue = await seedLinkedIssue(signingCompany);
    await db.update(issues).set({ status }).where(eq(issues.id, issue.id));
    await edit(issue.linearId, 1, todo);
    await edit(issue.linearId, 2, todo);
    expect(await issueRow(issue.id)).toMatchObject({ status, title: "day 2" });
  });

  it.each([["In Review", "in_review"], ["Blocked", "blocked"]])("reads the Linear state name %s before its type", async (name, status) => {
    const issue = await seedLinkedIssue(signingCompany);
    await edit(issue.linearId, 1, { id: "state-x", name, type: "started" }, { stateId: "state-todo" });
    expect(await statusOf(issue.id)).toBe(status);
  });

  it("applies a state change that a newer edit overtook", async () => {
    const issue = await seedLinkedIssue(signingCompany);
    await edit(issue.linearId, 1, todo);
    // The day 2 change to Done is still being retried when the day 3 title edit arrives.
    await edit(issue.linearId, 3, done);
    expect(await statusOf(issue.id)).toBe("done");
    await edit(issue.linearId, 2, todo, { stateId: "state-done" });
    expect(await statusOf(issue.id)).toBe("done");
  });

  it.each([
    ["with a state already on record", true],
    ["on the first delivery", false],
  ])("retries a change skipped for want of an assignee, %s", async (_name, seen) => {
    const issue = await seedLinkedIssue(signingCompany);
    const started = { id: "state-doing", name: "In Progress", type: "started" };
    if (seen) await edit(issue.linearId, 1, todo);
    await edit(issue.linearId, 2, started, { stateId: "state-todo" });
    expect(await statusOf(issue.id)).toBe("todo");
    await db.update(issues).set({ assigneeUserId: "user-1" }).where(eq(issues.id, issue.id));
    await edit(issue.linearId, 3, started);
    expect(await statusOf(issue.id)).toBe("in_progress");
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
    Response.json({ data: { webhooks: { nodes: [{ id: "w1", label: "Paperclip Sync (auto)", url: "" }] } } });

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
