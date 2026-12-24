import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentTaskSessions, companies, createDb, heartbeatRuns, issues, worktreeClaims } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { cleanupHeartbeatTestState } from "./helpers/cleanup-heartbeat-test-state.js";
import { heartbeatService } from "../services/heartbeat.js";
import { claimWorktreeForCollector, releaseWorktreeClaim } from "../services/worktree-claims.js";

const adapterExecute = vi.hoisted(() =>
  vi.fn(async (_input: unknown) => ({ exitCode: 0, signal: null, timedOut: false, summary: "done" })),
);

const allowPenstockGate = {
  checkAdapter: async () => ({ allow: true as const }),
  _resetForTesting: () => {},
};

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({
    type: "codex_local",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  findActiveServerAdapter: () => ({
    type: "codex_local",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  listAdapterModelProfiles: async () => [],
  runningProcesses: new Map(),
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("a resumed session and the worktree collector", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempRoots: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-worktree-claim-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db, { penstockAvailabilityGate: allowPenstockGate });
  }, 120_000);

  afterEach(async () => {
    await cleanupHeartbeatTestState(db, heartbeat, { extraTruncateTables: ["environments", "instance_settings"] });
    for (const root of tempRoots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  afterAll(async () => {
    await db.$client.end();
    await tempDb?.cleanup();
  });

  // The run has no project and no worktree row: only the session names the directory.
  it("waits for the collector before it enters the session's directory", async () => {
    const [companyId, agentId, issueId, priorRunId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const sessionDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-session-dir-"));
    tempRoots.push(sessionDir);
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Resumes a session",
      status: "in_progress",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      identifier: "PAP-65854",
    });
    await db.insert(heartbeatRuns).values({
      id: priorRunId,
      companyId,
      agentId,
      status: "succeeded",
      invocationSource: "automation",
      contextSnapshot: { issueId },
      sessionIdAfter: "session-1",
    });
    await db.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType: "codex_local",
      taskKey: issueId,
      sessionParamsJson: { sessionId: "session-1", cwd: sessionDir },
      sessionDisplayId: "session-1",
      lastRunId: priorRunId,
    });
    const claimId = await claimWorktreeForCollector(db, { companyId, worktreePath: sessionDir });
    expect(claimId).not.toBeNull();

    const run = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId, resumeFromRunId: priorRunId },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_commented" },
    });
    await vi.waitFor(async () => {
      const latest = await heartbeat.getRun(run!.id);
      expect(latest?.status).toBe("queued");
      expect(latest?.contextSnapshot).toHaveProperty("paperclipBranchClaimRetryAt");
    }, { timeout: 10_000 });
    expect(adapterExecute).not.toHaveBeenCalled();

    await releaseWorktreeClaim(db, claimId!);
    const deferred = await heartbeat.getRun(run!.id);
    await db.update(heartbeatRuns)
      .set({
        contextSnapshot: {
          ...(deferred!.contextSnapshot as Record<string, unknown>),
          paperclipBranchClaimRetryAt: new Date(0).toISOString(),
        },
      })
      .where(eq(heartbeatRuns.id, run!.id));
    await heartbeat.resumeQueuedRuns();

    await vi.waitFor(() => expect(adapterExecute).toHaveBeenCalled(), { timeout: 10_000 });
    expect(JSON.stringify(adapterExecute.mock.calls[0]?.[0])).toContain(sessionDir);
    // The run's own claim goes with it.
    await vi.waitFor(async () => {
      expect(await db.select().from(worktreeClaims)).toEqual([]);
    });
  }, 120_000);
});
