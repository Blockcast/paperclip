import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import { getRunLogStore } from "../services/run-log-store.js";
import { cleanupHeartbeatTestState } from "./helpers/cleanup-heartbeat-test-state.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { waitForRunToFinish } from "./helpers/wait-for-run-to-finish.js";

const support = await getEmbeddedPostgresTestSupport();
const ADAPTER_TYPE = "run_log_replay";
// Bigger than this attempt's own output, and under the 64 KB past which a line is re-split.
const REPLAYED = `${"r".repeat(20_000)}\n`;

// BLO-66516: a reattached run keeps its log file, while the row's counters can lag it.
(support.supported ? describe : describe.skip)("heartbeat run log on reattach", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let home = "";
  const oldHome = process.env.PAPERCLIP_HOME;
  let midRunBytes = 0;

  beforeAll(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-reattach-home-"));
    process.env.PAPERCLIP_HOME = home;
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-run-log-reattach-");
    db = createDb(tempDb.connectionString);
    registerServerAdapter({
      type: ADAPTER_TYPE,
      execute: async (ctx) => {
        await ctx.onLog("stdout", REPLAYED);
        // Read mid-run: finalize overwrites the counter with the file size.
        const [running] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, ctx.runId));
        midRunBytes = running!.lastOutputBytes ?? 0;
        await ctx.onLog("stdout", "fresh\n");
        return { exitCode: 0, signal: null, timedOut: false, summary: "replayed", resultJson: { subtype: "success" } };
      },
      testEnvironment: async () => ({
        adapterType: ADAPTER_TYPE,
        status: "pass",
        checks: [],
        testedAt: new Date().toISOString(),
      }),
    });
  }, 120_000);

  afterAll(async () => {
    unregisterServerAdapter(ADAPTER_TYPE);
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
    await tempDb?.cleanup();
  });

  it.each([
    ["numbers past the kept file and does not publish replayed lines again", true],
    ["empties the file and publishes every line of a run that is not reattached", false],
  ])("%s", async (_, reattached) => {
    const heartbeat = heartbeatService(db);
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: reattached ? "REATT" : "FRESH",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Replayer",
      role: "engineer",
      status: "idle",
      adapterType: ADAPTER_TYPE,
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const store = getRunLogStore();
    const earlier = await store.begin({ companyId, agentId, runId });
    const earlierBytes = await store.append(earlier, {
      stream: "stdout",
      chunk: REPLAYED,
      ts: new Date().toISOString(),
      seq: 40,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: reattached ? "running" : "queued",
      invocationSource: "on_demand",
      contextSnapshot: {},
      lastOutputSeq: 1,
    });
    const live: Array<{ seq: number; chunk: string }> = [];
    const unsubscribe = subscribeCompanyLiveEvents(companyId, (event) => {
      if (event.type === "heartbeat.run.log") live.push(event.payload as { seq: number; chunk: string });
    });

    try {
      await heartbeat.__test_executeRunForTesting(runId, reattached ? { name: "agent-job", uid: "job-uid" } : undefined);
      const run = await waitForRunToFinish(heartbeat, runId, 60_000);
      expect([run?.status, run?.errorCode, run?.error]).toEqual(["succeeded", null, null]);

      const { content } = await store.read(earlier);
      const records = content.trim().split("\n").map((r) => JSON.parse(r) as { seq: number; chunk: string });
      expect(records.filter((r) => r.chunk === REPLAYED)).toHaveLength(1);
      // The live view keeps only a chunk's tail, so match on content rather than the whole line.
      expect(live.some((event) => event.chunk.includes("rrrr"))).toBe(!reattached);
      expect(records.some((r) => r.seq === 40)).toBe(reattached);
      if (!reattached) return;
      expect(records.slice(1).every((r) => r.seq > 40)).toBe(true);
      expect(live.find((event) => event.chunk === "fresh\n")?.seq).toBeGreaterThan(40);
      expect(midRunBytes).toBeGreaterThan(earlierBytes);
    } finally {
      unsubscribe();
      await cleanupHeartbeatTestState(db, heartbeat, { extraTruncateTables: ["environments"] });
    }
  }, 120_000);
});
