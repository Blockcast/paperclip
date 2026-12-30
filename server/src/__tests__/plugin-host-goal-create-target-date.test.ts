import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, createDb } from "@paperclipai/db";
import { buildHostServices } from "../services/plugin-host-services.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const eventBusStub = {
  forPlugin() {
    return { emit: vi.fn(), subscribe: vi.fn(), clear: vi.fn() };
  },
} as any;

describeEmbeddedPostgres("plugin host goals.create targetDate", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-goal-target-date-");
    db = createDb(tempDb.connectionString);
    const [company] = await db
      .insert(companies)
      .values({
        name: `Paperclip ${randomUUID()}`,
        issuePrefix: `P${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      })
      .returning();
    companyId = company!.id;
  }, 120_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("stores targetDate when supplied", async () => {
    const services = buildHostServices(db, "plugin-record-id", "paperclip-plugin-test", eventBusStub);
    try {
      const goal = await services.goals.create({ companyId, title: "g", targetDate: "2027-01-31" } as any);
      expect(goal.targetDate).toBe("2027-01-31");
    } finally {
      services.dispose();
    }
  });
});
