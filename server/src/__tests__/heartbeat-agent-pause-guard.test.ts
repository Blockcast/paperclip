import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { cleanupHeartbeatTestState } from "./helpers/cleanup-heartbeat-test-state.js";
import { heartbeatService } from "../services/heartbeat.js";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "ok",
    resultJson: { ok: true } as Record<string, unknown>,
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../telemetry.ts", () => ({
  getTelemetryClient: () => ({ track: vi.fn() }),
}));

vi.mock("@paperclipai/shared/telemetry", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/shared/telemetry")>(
    "@paperclipai/shared/telemetry",
  );
  return {
    ...actual,
    trackAgentFirstHeartbeat: vi.fn(),
  };
});

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres finalize-cancelled tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("agent pause survives concurrent status writes (BLO-62189)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-pause-guard-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 120_000);

  afterEach(async () => {
    mockAdapterExecute.mockClear();
    await cleanupHeartbeatTestState(db, heartbeat, { errorLabel: "pause-guard cleanup", drainTimeoutMs: 30_000 });
  }, 120_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedPausedAgentWithClaimedRun() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Pause Co",
      issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "PausedCoder",
      role: "engineer",
      status: "paused",
      pauseReason: "manual",
      pausedAt: new Date(),
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "queued",
      invocationSource: "assignment",
      triggerDetail: "system",
      contextSnapshot: {},
    });
    return { agentId, runId };
  }

  it("executeRun setup does not flip a paused agent to running", async () => {
    const { agentId, runId } = await seedPausedAgentWithClaimedRun();
    await heartbeat.__test_executeRunForTesting(runId);

    const agent = await db.select().from(agents).where(eq(agents.id, agentId)).then((r) => r[0]);
    expect(agent.status).toBe("paused");
    const run = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((r) => r[0]);
    expect(run).toMatchObject({ status: "cancelled", errorCode: "agent_not_invokable" });
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  });

  it("finalizeAgentStatus leaves a paused agent paused", async () => {
    const { agentId } = await seedPausedAgentWithClaimedRun();
    const result = await heartbeat.finalizeAgentStatus(agentId, "succeeded");
    expect(result).toEqual({ kind: "superseded", reason: "agent_paused" });
    const agent = await db.select().from(agents).where(eq(agents.id, agentId)).then((r) => r[0]);
    expect(agent.status).toBe("paused");
  });
});
