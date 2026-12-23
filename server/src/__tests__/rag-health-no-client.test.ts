import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { agents, companies, createDb, heartbeatRuns, pluginState, plugins } from "@paperclipai/db";
import { ragHealthBucketCache, refreshRagHealthBuckets } from "../routes/plugins.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("rag-health OAuth no-client skips", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-rag-health-");
    db = createDb(temp.connectionString);
  }, 60_000);

  afterAll(async () => {
    await temp?.cleanup();
  });

  it("counts only skipped no-client rows of the requested company, per agent", async () => {
    const [pluginId, companyId, otherCompanyId] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: "paperclip-plugin-gbrain",
      packageName: "paperclip-plugin-gbrain",
      version: "1.0.0",
      manifestJson: {} as never,
    });

    async function seedAgent(company: string) {
      const agentId = randomUUID();
      await db.insert(agents).values({ id: agentId, companyId: company, name: "a" });
      return agentId;
    }
    async function seedRow(company: string, agentId: string, status: string, note: string) {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId: company, agentId, startedAt: new Date() });
      await db.insert(pluginState).values({
        pluginId, scopeKind: "run", scopeId: runId, stateKey: "gbrain-context", valueJson: { status, note },
      });
    }

    for (const id of [companyId, otherCompanyId]) {
      await db.insert(companies).values({ id, name: id, issuePrefix: id.slice(0, 8) });
    }
    const agentId = await seedAgent(companyId);
    const otherAgentId = await seedAgent(otherCompanyId);
    const noClient = `traverse_graph failed: gbrain OAuth: no client configured for agentId ${agentId}`;
    await seedRow(companyId, agentId, "skipped", noClient);
    await seedRow(companyId, agentId, "skipped", noClient);
    await seedRow(companyId, agentId, "skipped", "no issue identifier on run");
    await seedRow(companyId, agentId, "error", noClient);
    await seedRow(otherCompanyId, otherAgentId, "skipped", noClient);

    await refreshRagHealthBuckets(db, companyId, 7, "no-client");

    expect(ragHealthBucketCache.get("no-client")?.oauthNoClientSkips).toEqual([{ agentId, count: 2 }]);

    // Third execute is the no-client count: a real Postgres error there must not cost the core buckets.
    const flaky = {
      transaction: (fn: (tx: unknown) => Promise<unknown>) =>
        db.transaction((tx) => {
          let executes = 0;
          const execute = tx.execute.bind(tx);
          tx.execute = ((query: Parameters<typeof execute>[0]) =>
            execute(++executes === 3 ? sql`select 1/0` : query)) as typeof tx.execute;
          return fn(tx);
        }),
    } as unknown as typeof db;
    await refreshRagHealthBuckets(flaky, companyId, 7, "no-client-fails");

    const failed = ragHealthBucketCache.get("no-client-fails");
    expect(failed?.result).toEqual([{ status: "error", count: 1 }, { status: "skipped", count: 3 }]);
    expect(failed?.oauthNoClientSkips).toBeUndefined();
    expect(failed?.failedAt).toBeGreaterThan(0);

    // The failure pauses this window: the healthy db is not queried again yet.
    await refreshRagHealthBuckets(db, companyId, 7, "no-client-fails");
    expect(ragHealthBucketCache.get("no-client-fails")).toBe(failed);
  });

  it("keeps the core buckets when the deadline passes during the no-client count", async () => {
    vi.useFakeTimers();
    try {
      const chain: any = { from: () => chain, innerJoin: () => chain, where: () => chain, groupBy: () => chain, orderBy: async () => [] };
      const execute = vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce([])
        .mockImplementation(() => new Promise<never>(() => {}));
      const hung = { transaction: (fn: (tx: unknown) => unknown) => fn({ execute, select: () => chain }) };
      const done = refreshRagHealthBuckets(hung as never, randomUUID(), 7, "no-client-hangs");

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      await done;

      const entry = ragHealthBucketCache.get("no-client-hangs");
      expect(entry?.ts).toBeGreaterThan(0);
      expect(entry?.failedAt).toBeGreaterThan(0);
      expect(entry?.oauthNoClientSkips).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
