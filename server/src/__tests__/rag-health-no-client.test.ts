import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
  });
});
