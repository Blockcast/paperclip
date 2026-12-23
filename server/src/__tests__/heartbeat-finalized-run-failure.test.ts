import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, agentRuntimeState, agentTaskSessions, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { cleanupHeartbeatTestState } from "./helpers/cleanup-heartbeat-test-state.js";

const adapterExecute = vi.fn();

vi.doMock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ type: "process", execute: adapterExecute, testEnvironment: vi.fn() })),
  findActiveServerAdapter: vi.fn(() => null),
  listAdapterModelProfiles: vi.fn(() => []),
  runningProcesses: new Map(),
}));

const { heartbeatService } = await import("../services/heartbeat.js");

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("heartbeat bookkeeping follows the finalized run", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let heartbeat!: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-finalized-run-failure-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  });

  afterEach(async () => {
    await cleanupHeartbeatTestState(db, heartbeat);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedAgent(consecutiveAdapterFailedRuns: number) {
    const companyId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(agentRuntimeState).values({
      agentId,
      companyId,
      adapterType: "process",
      stateJson: { consecutiveAdapterFailedRuns },
    });
    return { agentId };
  }

  async function streak(agentId: string) {
    const [state] = await db.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, agentId));
    return (state?.stateJson as Record<string, unknown>)?.consecutiveAdapterFailedRuns;
  }

  it.each([
    // No code from the adapter: the server stores `adapter_failed`, which the breaker counts.
    { exitCode: 1, lastError: "Adapter failed", consecutiveAdapterFailedRuns: 3 },
    // Server override of a clean exit: EMPTY_RESULT is not a crashloop code.
    { exitCode: 0, lastError: "Agent exited successfully but produced no result", consecutiveAdapterFailedRuns: 0 },
  ])("adapter exit $exitCode with no error or code", async ({ exitCode, ...expected }) => {
    const { agentId } = await seedAgent(2);

    adapterExecute.mockResolvedValue({ exitCode, signal: null, timedOut: false, sessionId: "session-1" });

    const run = await heartbeat.invoke(agentId, "on_demand", { taskKey: "task-1" });

    await vi.waitFor(async () => {
      const [state] = await db.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, agentId));
      const [session] = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId));
      expect({
        lastRunId: session?.lastRunId,
        lastError: session?.lastError,
        consecutiveAdapterFailedRuns: (state?.stateJson as Record<string, unknown>)?.consecutiveAdapterFailedRuns,
      }).toEqual({ lastRunId: run!.id, ...expected });
    }, { timeout: 15_000 });
  }, 60_000);

  it("counts both attempts of a code-less gateway allocation fault and its retry", async () => {
    const { agentId } = await seedAgent(0);
    adapterExecute.mockResolvedValue({
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: 'API Error: 400 {"type":"error","code":"allocation_missing"}',
    });

    await heartbeat.invoke(agentId, "on_demand", { taskKey: "task-1" });
    await vi.waitFor(async () => expect(await streak(agentId)).toBe(1), { timeout: 15_000 });

    await vi.waitFor(async () => {
      await heartbeat.promoteDueScheduledRetries(new Date(Date.now() + 24 * 60 * 60 * 1000));
      await heartbeat.resumeQueuedRuns();
      expect(await streak(agentId)).toBe(2);
    }, { timeout: 30_000, interval: 500 });
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs.map((r) => r.errorCode).sort()).toEqual(["allocation_missing_standing", "provider_transient_upstream"]);
  }, 60_000);
});
