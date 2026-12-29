import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, goals, projectGoals, projects } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { projectService } from "../services/projects.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("project goal writes are atomic", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const [g1, g2, g3, unlinkable] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-project-goal-atomic-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Atomic Co", issuePrefix: "ATM" });
    await db.insert(goals).values([g1, g2, g3, unlinkable].map((id) => ({ id, companyId, title: id })));
    // Makes the link insert itself fail, past the company check of the goal ids.
    await db.execute(sql.raw(`
      create function refuse_goal_link() returns trigger language plpgsql as $$
      begin
        if new.goal_id = '${unlinkable}' then raise exception 'refused'; end if;
        return new;
      end $$;
      create trigger refuse_goal_link before insert on project_goals
        for each row execute function refuse_goal_link();
    `));
  }, 120_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("create whose link write fails leaves no project behind", async () => {
    await expect(
      projectService(db).create(companyId, { name: "Ghost", goalIds: [g1, unlinkable] }),
    ).rejects.toThrow();
    expect(await db.select().from(projects).where(eq(projects.name, "Ghost"))).toHaveLength(0);
  });

  it("update whose link write fails keeps goalId and links unchanged", async () => {
    const svc = projectService(db);
    const p = await svc.create(companyId, { name: "Stable", goalIds: [g1] });
    await expect(svc.update(p.id, { goalIds: [g2, unlinkable], name: "Renamed" })).rejects.toThrow();
    const [row] = await db.select().from(projects).where(eq(projects.id, p.id));
    expect(row.goalId).toBe(g1);
    expect(row.name).toBe("Stable");
    const links = await db.select().from(projectGoals).where(eq(projectGoals.projectId, p.id));
    expect(links.map((l) => l.goalId)).toEqual([g1]);
  });

  it("concurrent replacements leave exactly one caller's links, matching goalId", async () => {
    const svc = projectService(db);
    for (let i = 0; i < 10; i++) {
      const p = await svc.create(companyId, { name: `Race ${i}`, goalIds: [g1] });
      await Promise.all([svc.update(p.id, { goalIds: [g2] }), svc.update(p.id, { goalIds: [g3] })]);
      const [row] = await db.select().from(projects).where(eq(projects.id, p.id));
      const links = await db.select().from(projectGoals).where(eq(projectGoals.projectId, p.id));
      expect(links).toHaveLength(1);
      expect(links[0].goalId).toBe(row.goalId);
    }
  });
});
