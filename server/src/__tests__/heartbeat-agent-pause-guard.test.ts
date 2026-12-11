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
    `Skipping embedded Postgres pause-guard tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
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
    expect(run.status).toBe("cancelled"); // errorCode varies by which earlier gate cancels a paused agent's run
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  });

  it("finalizeAgentStatus does not overwrite a pause that lands after its read", async () => {
    const { agentId } = await seedPausedAgentWithClaimedRun();
    await db.update(agents).set({ status: "idle", pauseReason: null, pausedAt: null }).where(eq(agents.id, agentId));

    // Pause the agent right when finalize counts running runs: after its paused/terminated
    // read, before its UPDATE. Only the in-UPDATE status guard can stop the overwrite.
    let armed = true;
    const racingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "select") return Reflect.get(target, prop, receiver);
        return (...args: unknown[]) => {
          const builder = (target.select as (...a: unknown[]) => any)(...args);
          return new Proxy(builder, {
            get(b, p) {
              if (p !== "from") return Reflect.get(b, p);
              return (table: unknown) => {
                const q = b.from(table);
                if (table !== heartbeatRuns || !armed) return q;
                armed = false;
                const realThen = q.then.bind(q);
                q.then = (res: any, rej: any) =>
                  db
                    .update(agents)
                    .set({ status: "paused", pauseReason: "manual", pausedAt: new Date() })
                    .where(eq(agents.id, agentId))
                    .then(() => realThen(res, rej), rej);
                return q;
              };
            },
          });
        };
      },
    });
    const racing = heartbeatService(racingDb as typeof db);

    const result = await racing.finalizeAgentStatus(agentId, "succeeded");
    expect(armed).toBe(false);
    expect(result).toEqual({ kind: "superseded", reason: "agent_paused" });
    const agent = await db.select().from(agents).where(eq(agents.id, agentId)).then((r) => r[0]);
    expect(agent.status).toBe("paused");
  });
});
