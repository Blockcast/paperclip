import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { buildHostServices } from "../services/plugin-host-services.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

// Run ids whose cancelRun is forced to reject, to exercise the per-holder failure isolation.
const failCancelFor = new Set<string>();
vi.mock("../services/heartbeat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat.js")>();
  return {
    ...actual,
    heartbeatService: (...args: Parameters<typeof actual.heartbeatService>) => {
      const svc = actual.heartbeatService(...args);
      return {
        ...svc,
        cancelRun: (runId: string, ...rest: any[]) =>
          failCancelFor.has(runId) ? Promise.reject(new Error("cancel failed")) : (svc.cancelRun as any)(runId, ...rest),
      };
    },
  };
});

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

const eventBusStub = {
  forPlugin() {
    return { emit: vi.fn(), subscribe: vi.fn(), clear: vi.fn() };
  },
} as any;

// BLO-68126: a plugin that closes an issue (Linear's sync) writes through here, not through
// PATCH /api/issues/:id, and used to leave the issue's runs, wakes and locks alone.
describeDb("plugin host issues.update closing an issue", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-issue-close-");
    db = createDb(tempDb.connectionString);
    const [company] = await db.insert(companies).values({
      name: `Paperclip ${randomUUID()}`,
      issuePrefix: `P${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    }).returning();
    companyId = company!.id;
  }, 120_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedWork() {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId, companyId, name: `A ${agentId}`, role: "engineer", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: {},
    });
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "work", status: "in_progress", assigneeAgentId: agentId });
    const [running, queued] = [randomUUID(), randomUUID()];
    for (const [id, status] of [[running, "running"], [queued, "queued"]] as const) {
      await db.insert(heartbeatRuns).values({
        id, companyId, agentId, status, invocationSource: "assignment", contextSnapshot: { issueId },
      });
    }
    await db.update(issues)
      .set({ checkoutRunId: running, executionRunId: running, executionLockedAt: new Date() })
      .where(eq(issues.id, issueId));
    await db.insert(agentWakeupRequests).values({
      companyId, agentId, source: "comment", status: "deferred_issue_execution", payload: { issueId },
    });
    return { agentId, issueId, running, queued };
  }

  async function update(issueId: string, patch: Record<string, unknown>, actorRunId?: string) {
    const services = buildHostServices(db, "plugin-record-id", "paperclip-plugin-linear", eventBusStub);
    try {
      await services.issues.update({ companyId, issueId, patch: { ...patch, ...(actorRunId && { actorRunId }) } } as any);
    } finally {
      services.dispose();
    }
  }

  async function read(issueId: string, agentId: string) {
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    return { issue: issue!, runs: Object.fromEntries(runs.map((run) => [run.id, run.status])), wake: wake!.status };
  }

  it("stops the runs, wakes and locks of an issue a plugin cancels", async () => {
    const { agentId, issueId, running, queued } = await seedWork();

    await update(issueId, { status: "cancelled" });

    const after = await read(issueId, agentId);
    expect(after.runs).toEqual({ [running]: "cancelled", [queued]: "cancelled" });
    expect(after.wake).toBe("cancelled");
    expect(after.issue).toMatchObject({ checkoutRunId: null, executionRunId: null, executionLockedAt: null });
  });

  it("spares the run that makes the call", async () => {
    const { agentId, issueId, running, queued } = await seedWork();

    await update(issueId, { status: "cancelled" }, running);

    const after = await read(issueId, agentId);
    expect(after.runs).toEqual({ [running]: "running", [queued]: "cancelled" });
  });

  it("drops only the never-started runs of an issue a plugin completes", async () => {
    const { agentId, issueId, running, queued } = await seedWork();

    await update(issueId, { status: "done" });

    const after = await read(issueId, agentId);
    expect(after.runs).toEqual({ [running]: "running", [queued]: "cancelled" });
    expect(after.wake).toBe("deferred_issue_execution");
  });

  it("stops nothing when the status does not change", async () => {
    const { agentId, issueId, running, queued } = await seedWork();
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, issueId));

    await update(issueId, { status: "cancelled", title: "edited" });

    expect((await read(issueId, agentId)).runs).toEqual({ [running]: "running", [queued]: "queued" });
  });

  it("still cancels the other lock holder when one cancel fails", async () => {
    const { agentId, issueId, running } = await seedWork();
    const other = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: other, companyId, agentId, status: "running", invocationSource: "assignment", contextSnapshot: { issueId },
    });
    // checkout and execution locks held by different running runs; the first cancel rejects.
    await db.update(issues).set({ checkoutRunId: running, executionRunId: other }).where(eq(issues.id, issueId));
    failCancelFor.add(running);
    try {
      await update(issueId, { status: "cancelled" });
    } finally {
      failCancelFor.delete(running);
    }

    expect((await read(issueId, agentId)).runs[other]).toBe("cancelled");
  });
});
