import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, goals, issues, projectGoals, projects } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { issueService } from "../services/issues.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("issue goal references", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let own!: Awaited<ReturnType<typeof seedCompany>>;
  let other!: Awaited<ReturnType<typeof seedCompany>>;
  const createdByUserId = "board-user";

  async function seedCompany() {
    const companyId = randomUUID();
    const goalId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Goals Co",
      issuePrefix: `G${companyId.slice(0, 6).toUpperCase()}`,
    });
    await db.insert(goals).values({ id: goalId, companyId, title: `Goal of ${companyId}` });
    return { companyId, goalId };
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-goal-refs-");
    db = createDb(tempDb.connectionString);
    own = await seedCompany();
    other = await seedCompany();
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function app() {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      (req as any).actor = { type: "board", userId: "board-user", source: "local_implicit" };
      next();
    });
    server.use("/api", issueRoutes(db, {} as any));
    server.use(errorHandler);
    return server;
  }

  // Written directly, as an existing row.
  async function seedIssue(values: Partial<typeof issues.$inferInsert> = {}) {
    const id = randomUUID();
    await db.insert(issues).values({ id, companyId: own.companyId, title: id, ...values });
    return id;
  }

  async function seedProject(goalId: string) {
    const id = randomUUID();
    await db.insert(projects).values({ id, companyId: own.companyId, name: id, goalId });
    await db.insert(projectGoals).values({ projectId: id, goalId, companyId: own.companyId });
    return id;
  }

  const goalIdOf = (id: string) =>
    db.select({ goalId: issues.goalId }).from(issues).where(eq(issues.id, id)).then((rows) => rows[0]?.goalId);

  it("checks the goal reference on create and update", async () => {
    const svc = issueService(db);
    const refused = /Goal must belong to same company/;
    await expect(svc.create(own.companyId, { title: "refused", goalId: other.goalId, createdByUserId })).rejects.toThrow(refused);
    const issueId = await seedIssue();
    await expect(svc.update(issueId, { goalId: other.goalId })).rejects.toThrow(refused);
    expect(await goalIdOf(issueId)).toBeNull();
    const kept = await svc.create(own.companyId, { title: "kept", goalId: own.goalId, createdByUserId });
    expect(kept.goalId).toBe(own.goalId);
  });

  it("checks the goal reference on reads", async () => {
    const parentId = await seedIssue({ goalId: other.goalId });
    const childId = await seedIssue({ parentId });
    const inProject = await seedIssue({ projectId: await seedProject(other.goalId) });
    for (const id of [parentId, childId, inProject]) {
      for (const path of [`/api/issues/${id}`, `/api/issues/${id}/heartbeat-context`]) {
        const res = await request(app()).get(path);
        expect(res.status, path).toBe(200);
        expect(JSON.stringify(res.body), path).not.toContain(`Goal of ${other.companyId}`);
        expect((res.body.issue ?? res.body).goalId, path).toBeNull();
      }
    }
    const [ancestor] = await issueService(db).getAncestors(childId);
    expect(ancestor).toMatchObject({ id: parentId, goal: null });
  });

  it("checks the goal reference on follow-up writes", async () => {
    const svc = issueService(db);
    const projectId = await seedProject(other.goalId);
    const fromProject = await svc.create(own.companyId, { title: "from project", projectId, createdByUserId });
    expect(fromProject.goalId).toBeNull();

    const sourceId = await seedIssue({ goalId: other.goalId, status: "done" });
    const { issue: child } = await svc.createChild(sourceId, { title: "child", createdByUserId });
    expect(child.goalId).not.toBe(other.goalId);
    // Follow-ups also copy a source's goal without making it the parent.
    const followUp = await svc.create(own.companyId, { title: "follow-up", goalId: other.goalId, createdByUserId });
    expect(followUp.goalId).not.toBe(other.goalId);
    await svc.update(followUp.id, { goalId: other.goalId });
    expect(await goalIdOf(followUp.id)).not.toBe(other.goalId);
  });

  it("keeps a suitable goal when an update's id is dropped, and clears an unsuitable stored one", async () => {
    const svc = issueService(db);
    await seedIssue({ goalId: other.goalId });
    const good = await seedIssue({ goalId: own.goalId });
    await svc.update(good, { goalId: other.goalId });
    expect(await goalIdOf(good)).toBe(own.goalId);
    const bad = await seedIssue({ goalId: other.goalId });
    await svc.update(bad, { goalId: other.goalId });
    expect(await goalIdOf(bad)).not.toBe(other.goalId);
  });

  it("moves an issue off an unsuitable project goal with its project", async () => {
    const issueId = await seedIssue({ projectId: await seedProject(other.goalId), goalId: other.goalId });
    await issueService(db).update(issueId, { projectId: await seedProject(own.goalId) });
    expect(await goalIdOf(issueId)).toBe(own.goalId);
  });

  it("reads a linked goal when the project's own goal is unsuitable", async () => {
    const projectId = await seedProject(other.goalId);
    await db.insert(projectGoals).values({ projectId, goalId: own.goalId, companyId: own.companyId });
    const res = await request(app()).get(`/api/issues/${await seedIssue({ projectId })}`);
    expect(res.body.goal?.id).toBe(own.goalId);
  });
});
