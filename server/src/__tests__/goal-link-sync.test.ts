import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, goals, projectGoals } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { projectService } from "../services/projects.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("project goal link sync", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const [first, second, unlinkable] = [randomUUID(), randomUUID(), randomUUID()];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-goal-link-sync-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Links Co", issuePrefix: "LNK" });
    await db.insert(goals).values([first, second, unlinkable].map((id) => ({ id, companyId, title: id })));
    // Makes the link insert itself fail, past any validation of the goal ids.
    await db.execute(sql.raw(`
      create function refuse_goal_link() returns trigger language plpgsql as $$
      begin
        if new.goal_id = '${unlinkable}' then raise exception 'refused'; end if;
        return new;
      end $$;
      create trigger refuse_goal_link before insert on project_goals
        for each row execute function refuse_goal_link();
    `));
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function storedLinks(projectId: string) {
    const rows = await db.select().from(projectGoals).where(eq(projectGoals.projectId, projectId));
    return rows.map((row) => row.goalId).sort();
  }

  it("stores one link for a repeated goal id on create and update", async () => {
    const projects = projectService(db);

    const created = await projects.create(companyId, { name: "Created", goalIds: [first, first] });
    expect(await storedLinks(created.id)).toEqual([first]);

    // Uuids are case-insensitive, so this is a repeat too.
    await projects.update(created.id, { goalIds: [second, second.toUpperCase()] });
    expect(await storedLinks(created.id)).toEqual([second]);
  });

  it("keeps the existing links when writing the new ones fails", async () => {
    const projects = projectService(db);
    const created = await projects.create(companyId, { name: "Kept", goalIds: [first] });

    await expect(projects.update(created.id, { goalIds: [second, unlinkable] })).rejects.toThrow();

    expect(await storedLinks(created.id)).toEqual([first]);
  });
});
