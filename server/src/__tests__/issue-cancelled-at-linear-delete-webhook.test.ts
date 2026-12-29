import { createHmac, randomUUID } from "node:crypto";
import request from "supertest";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  pluginConfig,
  plugins,
  pluginState,
} from "@paperclipai/db";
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
    await db.insert(issues).values({ id, companyId, title: "linked", ...values });
    await db.insert(pluginState).values({ pluginId, scopeKind: "instance", stateKey: `linear:${linearId}`, valueJson: id });
    return { id, linearId };
  }

  async function deliver(action: "update" | "remove", data: Record<string, unknown>, status = 200, createdAt?: string) {
    const app = express();
    registerBodyParsers(app);
    app.use("/api/auth/linear", linearAuthRoutes(db, {} as never));
    const body = JSON.stringify({ type: "Issue", action, data, createdAt, webhookTimestamp: Date.now() });

    const res = await request(app)
      .post("/api/auth/linear/webhook")
      .set("Content-Type", "application/json")
      .set("Linear-Signature", createHmac("sha256", secret).update(body).digest("hex"))
      .send(body);

    expect(res.status).toBe(status);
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

    await deliver("update", { id: linearId, state: { type: state } });

    const [issue] = await db.select().from(issues).where(eq(issues.id, id));
    expect(issue!.status).toBe(after);
    for (const [status, at] of [["done", issue!.completedAt], ["cancelled", issue!.cancelledAt]] as const) {
      if (after !== status) expect(at).toBeNull();
      else if (keeps) expect(at).toEqual(earlier);
      else expect(at!.getTime()).toBeGreaterThanOrEqual(startedAt);
    }
  });

  it("stops every run of a removed issue and cancels its deferred wakes", async () => {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Runner",
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const { id, linearId } = await seedLinked({ status: "in_progress" });
    const [running, queued] = [randomUUID(), randomUUID()];
    for (const [runId, status] of [[running, "running"], [queued, "queued"]] as const) {
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        status,
        invocationSource: "assignment",
        contextSnapshot: { issueId: id },
      });
    }
    await db.update(issues)
      .set({ assigneeAgentId: agentId, checkoutRunId: running, executionRunId: running, executionLockedAt: new Date() })
      .where(eq(issues.id, id));
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "comment",
      status: "deferred_issue_execution",
      payload: { issueId: id },
    });

    await deliver("remove", { id: linearId });

    const [issue] = await db.select().from(issues).where(eq(issues.id, id));
    expect(issue).toMatchObject({
      status: "cancelled",
      checkoutRunId: null,
      executionRunId: null,
      executionLockedAt: null,
    });
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs.map((run) => run.status)).toEqual(["cancelled", "cancelled"]);
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakes.map((wake) => wake.status)).toEqual(["cancelled"]);
  });

  it("releases a lock that a finished run still holds on a removed issue", async () => {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Finished",
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const runId = randomUUID();
    const { id, linearId } = await seedLinked({ status: "in_progress" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "succeeded", invocationSource: "assignment" });
    await db.update(issues)
      .set({ checkoutRunId: runId, executionRunId: runId, executionAgentNameKey: "finished", executionLockedAt: new Date() })
      .where(eq(issues.id, id));

    await deliver("remove", { id: linearId });

    const [issue] = await db.select().from(issues).where(eq(issues.id, id));
    expect(issue).toMatchObject({
      checkoutRunId: null,
      executionRunId: null,
      executionAgentNameKey: null,
      executionLockedAt: null,
    });
  });

  it("keeps the start time when a later delivery repeats the started state", async () => {
    const { id, linearId } = await seedLinked({ status: "todo" });

    await deliver("update", { id: linearId, state: { type: "started" } });
    await db.update(issues).set({ startedAt: earlier }).where(eq(issues.id, id));
    await deliver("update", { id: linearId, state: { type: "started" }, title: "edited" });

    const [issue] = await db.select().from(issues).where(eq(issues.id, id));
    expect(issue).toMatchObject({ title: "edited", startedAt: earlier });
  });

  it.each([
    { before: "done", restarts: true },
    { before: "todo", restarts: true },
    { before: "in_review", restarts: false },
    { before: "blocked", restarts: false },
  ])("restarts the start time of a $before issue only when it was reopened ($restarts)", async ({ before, restarts }) => {
    const { id, linearId } = await seedLinked({ status: before });
    await db.update(issues).set({ startedAt: earlier }).where(eq(issues.id, id));
    const deliveredAt = Date.now();

    await deliver("update", { id: linearId, state: { type: "started" } });

    const [issue] = await db.select().from(issues).where(eq(issues.id, id));
    if (restarts) expect(issue!.startedAt!.getTime()).toBeGreaterThanOrEqual(deliveredAt);
    else expect(issue!.startedAt).toEqual(earlier);
  });

  it.each([
    { action: "remove", holds: "context" },
    { action: "remove", holds: "executionRunId" },
    { action: "remove", holds: "checkoutRunId" },
    { action: "update", holds: "context" },
  ] as const)("fails the $action delivery when a $holds run cannot be stopped, so the retry stops it", async ({ action, holds }) => {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Stuck",
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const runId = randomUUID();
    const { id, linearId } = await seedLinked({ status: "in_progress" });
    // A lock holder can have been woken for another issue.
    const contextIssueId = holds === "context" ? id : (await seedLinked({ status: "in_progress" })).id;
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
      contextSnapshot: { issueId: contextIssueId },
    });
    if (holds !== "context") await db.update(issues).set({ [holds]: runId }).where(eq(issues.id, id));
    await db.execute(sql.raw(`
      create function refuse_cancel() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$;
      create trigger refuse_cancel before update of status on heartbeat_runs
        for each row when (old.id = '${runId}') execute function refuse_cancel();
    `));
    // Linear's retry repeats the event time, so the change's claim is already taken.
    const eventAt = new Date().toISOString();
    const data = { id: linearId, ...(action === "update" && { state: { type: "canceled" } }) };

    try {
      await deliver(action, data, 500, eventAt);
    } finally {
      await db.execute(sql.raw("drop trigger refuse_cancel on heartbeat_runs; drop function refuse_cancel();"));
    }
    // The surviving run can move the issue on before the retry arrives.
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, id));
    await deliver(action, data, 200, eventAt);

    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(run!.status).toBe("cancelled");
    const [issue] = await db.select().from(issues).where(eq(issues.id, id));
    expect(issue).toMatchObject({ checkoutRunId: null, executionRunId: null });
  });

  async function seedWork(status: string) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: `Closer ${agentId}`,
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const { id, linearId } = await seedLinked({ status });
    const [running, queued] = [randomUUID(), randomUUID()];
    for (const [runId, runStatus] of [[running, "running"], [queued, "queued"]] as const) {
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        status: runStatus,
        invocationSource: "assignment",
        contextSnapshot: { issueId: id },
      });
    }
    await db.update(issues)
      .set({ assigneeAgentId: agentId, checkoutRunId: running, executionRunId: running, executionLockedAt: new Date() })
      .where(eq(issues.id, id));
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "comment",
      status: "deferred_issue_execution",
      payload: { issueId: id },
    });
    const state = async () => {
      const [issue] = await db.select().from(issues).where(eq(issues.id, id));
      const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
      const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
      return {
        issue: issue!,
        running: runs.find((run) => run.id === running)!.status,
        queued: runs.find((run) => run.id === queued)!.status,
        wake: wake!.status,
        lock: running,
      };
    };
    return { linearId, state };
  }

  it("stops the runs, wakes and locks of an issue canceled by an update", async () => {
    const { linearId, state } = await seedWork("in_progress");

    await deliver("update", { id: linearId, state: { type: "canceled" } });

    const after = await state();
    expect(after).toMatchObject({ running: "cancelled", queued: "cancelled", wake: "cancelled" });
    expect(after.issue).toMatchObject({
      status: "cancelled",
      checkoutRunId: null,
      executionRunId: null,
      executionLockedAt: null,
    });
  });

  it("stops the newer run of a second cancel when Linear sends no event time", async () => {
    const { linearId, state } = await seedWork("in_progress");
    const cancel = { id: linearId, state: { type: "canceled" } };
    await deliver("update", cancel);
    const { issue } = await state();
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issue.id));
    const newer = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: newer,
      companyId,
      agentId: issue.assigneeAgentId!,
      status: "running",
      invocationSource: "assignment",
      contextSnapshot: { issueId: issue.id },
    });

    await deliver("update", { ...cancel, title: "canceled again" });

    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, newer));
    expect(run!.status).toBe("cancelled");
  });

  it("drops only the never-started runs of an issue completed by an update", async () => {
    const { linearId, state } = await seedWork("in_progress");

    await deliver("update", { id: linearId, state: { type: "completed" } });

    const after = await state();
    expect(after).toMatchObject({ running: "running", queued: "cancelled", wake: "deferred_issue_execution" });
    expect(after.issue).toMatchObject({ status: "done", executionRunId: after.lock });
  });

  it.each([
    { status: "done", type: "completed" },
    { status: "cancelled", type: "canceled" },
  ])("stops nothing when an update repeats the state of a $status issue", async ({ status, type }) => {
    const { linearId, state } = await seedWork(status);

    await deliver("update", { id: linearId, state: { type }, title: "edited" });

    expect(await state()).toMatchObject({ running: "running", queued: "queued", wake: "deferred_issue_execution" });
  });

  async function seedAgent() {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: `Extra ${agentId}`,
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return agentId;
  }

  async function failCancelOf(runId: string) {
    await db.execute(sql.raw(`
      create function refuse_cancel() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$;
      create trigger refuse_cancel before update of status on heartbeat_runs
        for each row when (old.id = '${runId}') execute function refuse_cancel();
    `));
    return () => db.execute(sql.raw("drop trigger refuse_cancel on heartbeat_runs; drop function refuse_cancel();"));
  }

  it("keeps the status when an edit to another field repeats a stale canceled state", async () => {
    const { linearId, state } = await seedWork("in_progress");

    await deliver("update", { id: linearId, state: { type: "canceled" }, title: "edited" }, 200, undefined);
    // Reopened in Paperclip; Linear never saw it, so its next edit still says canceled.
    const { issue } = await state();
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issue.id));
    const newer = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: newer, companyId, agentId: issue.assigneeAgentId!, status: "running",
      invocationSource: "assignment", contextSnapshot: { issueId: issue.id },
    });

    const app = express();
    registerBodyParsers(app);
    app.use("/api/auth/linear", linearAuthRoutes(db, {} as never));
    const body = JSON.stringify({
      type: "Issue", action: "update", data: { id: linearId, state: { type: "canceled" }, title: "retitled" },
      updatedFrom: { title: "edited" }, webhookTimestamp: Date.now(),
    });
    const res = await request(app).post("/api/auth/linear/webhook").set("Content-Type", "application/json")
      .set("Linear-Signature", createHmac("sha256", secret).update(body).digest("hex")).send(body);
    expect(res.status).toBe(200);

    const [after] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(after).toMatchObject({ status: "in_progress", title: "retitled" });
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, newer));
    expect(run!.status).toBe("running");
  });

  it("stops a run that a retry of a stopped run started", async () => {
    const agentId = await seedAgent();
    const { id, linearId } = await seedLinked({ status: "in_progress" });
    const [holder, retry] = [randomUUID(), randomUUID()];
    // The lock holder was woken for another issue, as the retry's follow-up can be.
    await db.insert(heartbeatRuns).values({ id: holder, companyId, agentId, status: "running", invocationSource: "assignment" });
    await db.insert(heartbeatRuns).values({
      id: retry, companyId, agentId, status: "running", invocationSource: "assignment", retryOfRunId: holder,
    });
    await db.update(issues).set({ checkoutRunId: holder }).where(eq(issues.id, id));

    await deliver("update", { id: linearId, state: { type: "canceled" } });

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs.map((run) => run.status)).toEqual(["cancelled", "cancelled"]);
  });

  it("repairs a run an earlier attempt cancelled but did not finish cleaning up", async () => {
    const agentId = await seedAgent();
    await db.update(agents).set({ status: "running" }).where(eq(agents.id, agentId));
    const { id, linearId } = await seedLinked({ status: "in_progress" });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, status: "cancelled", errorCode: "issue_cancelled",
      finishedAt: new Date(), invocationSource: "assignment", contextSnapshot: { issueId: id },
    });
    await db.update(issues).set({ checkoutRunId: runId, executionRunId: runId, assigneeAgentId: agentId }).where(eq(issues.id, id));
    await db.insert(pluginState).values({
      pluginId, scopeKind: "instance", namespace: "linear-webhook-delivery",
      stateKey: `stop:update:${linearId}:undefined`, valueJson: [runId],
    });

    await deliver("update", { id: linearId, state: { type: "canceled" }, title: "again" });

    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(agent!.status).not.toBe("running");
  });

  it("stops the runs of two closes that share a key when the first stop is still failing", async () => {
    const agentId = await seedAgent();
    const { id, linearId } = await seedLinked({ status: "in_progress" });
    const [first, second] = [randomUUID(), randomUUID()];
    const insertRun = (runId: string) => db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, status: "running", invocationSource: "assignment", contextSnapshot: { issueId: id },
    });
    await insertRun(first);
    const cancel = { id: linearId, state: { type: "canceled" } };
    const restore = await failCancelOf(first);
    try {
      await deliver("update", cancel, 500);
    } finally {
      await restore();
    }
    // Reopened, and a new run started, before Linear's next delivery.
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, id));
    await insertRun(second);

    await deliver("update", { ...cancel, title: "closed again" });

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs.map((run) => run.status)).toEqual(["cancelled", "cancelled"]);
  });
});
