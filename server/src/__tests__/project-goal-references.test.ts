import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, goals, projectGoals, projects } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { goalRoutes } from "../routes/goals.js";
import { projectRoutes } from "../routes/projects.js";
import { buildHostServices } from "../services/plugin-host-services.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("project and goal references", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let own!: Awaited<ReturnType<typeof seedCompany>>;
  let other!: Awaited<ReturnType<typeof seedCompany>>;

  async function seedCompany() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const goalId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Refs Co",
      issuePrefix: `R${companyId.slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({ id: agentId, companyId, name: "Engineer", role: "engineer" });
    await db.insert(goals).values({ id: goalId, companyId, title: `Goal of ${companyId}` });
    return { companyId, agentId, goalId };
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-project-goal-refs-");
    db = createDb(tempDb.connectionString);
    own = await seedCompany();
    other = await seedCompany();
  }, 120_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function host() {
    const events = { forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }) } as any;
    return buildHostServices(db, "plugin-record-id", "paperclip.workspace", events);
  }

  function app() {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      (req as any).actor = { type: "board", userId: "board-user", source: "local_implicit" };
      next();
    });
    server.use("/api", projectRoutes(db), goalRoutes(db));
    server.use(errorHandler);
    return server;
  }

  async function seedProject() {
    const id = randomUUID();
    await db.insert(projects).values({ id, companyId: own.companyId, name: id });
    return id;
  }

  const foreignProjectRefs = () => [
    { goalIds: [own.goalId, other.goalId] },
    { goalId: other.goalId },
    { leadAgentId: other.agentId },
  ];

  it("checks project references on HTTP create and update", async () => {
    const projectId = await seedProject();
    const create = (refs: object) =>
      request(app()).post(`/api/companies/${own.companyId}/projects`).send({ name: "refused", ...refs });
    for (const refs of foreignProjectRefs()) {
      expect((await create(refs)).status, JSON.stringify(refs)).toBe(422);
      const updated = await request(app()).patch(`/api/projects/${projectId}`).send(refs);
      expect(updated.status, JSON.stringify(refs)).toBe(422);
    }
    // On create, `goalIds: []` still leaves `goalId` to be stored.
    expect((await create({ goalIds: [], goalId: other.goalId })).status).toBe(422);
    const rows = await db.select().from(projects).where(eq(projects.name, "refused"));
    expect(rows).toEqual([]);

    const ok = await request(app())
      .patch(`/api/projects/${projectId}`)
      .send({ goalIds: [own.goalId], leadAgentId: own.agentId });
    expect(ok.status).toBe(200);
    expect(ok.body.goalIds).toEqual([own.goalId]);
  });

  it("checks project references on plugin update", async () => {
    const projectId = await seedProject();
    const update = (patch: Record<string, unknown>) =>
      host().projects.update({ companyId: own.companyId, projectId, patch });
    await update({ goalIds: [own.goalId] });

    for (const refs of foreignProjectRefs()) {
      await expect(update(refs)).rejects.toThrow("must belong to same company");
    }
    const links = await db.select().from(projectGoals).where(eq(projectGoals.projectId, projectId));
    expect(links.map((link) => link.goalId)).toEqual([own.goalId]);
  });

  it("returns the expected goals on a project", async () => {
    const projectId = await seedProject();
    await db.insert(projectGoals).values(
      [own.goalId, other.goalId].map((goalId) => ({ projectId, goalId, companyId: own.companyId })),
    );
    const res = await request(app()).get(`/api/projects/${projectId}`);
    expect(res.body.goals.map((goal: { id: string }) => goal.id)).toEqual([own.goalId]);
  });

  it("archives a project from a plugin's string archivedAt", async () => {
    const projectId = await seedProject();
    const archivedAt = "2026-01-02T03:04:05.000Z";
    await host().projects.update({ companyId: own.companyId, projectId, patch: { archivedAt } });
    const [row] = await db.select().from(projects).where(eq(projects.id, projectId));
    expect(row!.archivedAt?.toISOString()).toBe(archivedAt);

    for (const bad of ["1", "yesterday", 1]) {
      await expect(
        host().projects.update({ companyId: own.companyId, projectId, patch: { archivedAt: bad } }),
      ).rejects.toThrow("Invalid");
    }
    await host().projects.update({ companyId: own.companyId, projectId, patch: { archivedAt: null } });
    const [restored] = await db.select().from(projects).where(eq(projects.id, projectId));
    expect(restored!.archivedAt).toBeNull();
  });

  it("refuses a plugin project update with a value HTTP PATCH rejects", async () => {
    const projectId = await seedProject();
    const update = (patch: Record<string, unknown>) =>
      host().projects.update({ companyId: own.companyId, projectId, patch });
    const stored = async () => (await db.select().from(projects).where(eq(projects.id, projectId)))[0];
    const before = await stored();

    for (const [field, value] of [["name", ""], ["status", "paused"], ["icon", "nope"]]) {
      await expect(update({ description: "not written", [field!]: value })).rejects.toThrow(`"${field}"`);
    }
    const executionWorkspacePolicy = { enabled: true, environmentId: randomUUID() };
    await expect(update({ executionWorkspacePolicy })).rejects.toThrow("Environment not found");
    expect(await stored()).toEqual(before);

    const accepted = { name: "renamed", status: "in_progress", icon: "rocket" };
    await update(accepted);
    expect(await stored()).toMatchObject(accepted);
  });

  it("checks goal references on plugin and HTTP create and update", async () => {
    const goalId = randomUUID();
    await db.insert(goals).values({ id: goalId, companyId: own.companyId, title: "child" });
    const services = host();

    for (const refs of [{ parentId: other.goalId }, { ownerAgentId: other.agentId }]) {
      await expect(
        services.goals.create({ companyId: own.companyId, title: "refused", ...refs }),
      ).rejects.toThrow("must belong to same company");
      await expect(
        services.goals.update({ companyId: own.companyId, goalId, patch: refs }),
      ).rejects.toThrow("must belong to same company");
      const created = await request(app())
        .post(`/api/companies/${own.companyId}/goals`)
        .send({ title: "refused", ...refs });
      expect(created.status).toBe(422);
      expect((await request(app()).patch(`/api/goals/${goalId}`).send(refs)).status).toBe(422);
    }
    expect(await db.select().from(goals).where(eq(goals.title, "refused"))).toEqual([]);

    const ok = await services.goals.update({
      companyId: own.companyId,
      goalId,
      patch: { parentId: own.goalId, ownerAgentId: own.agentId },
    });
    expect(ok.parentId).toBe(own.goalId);
  });
});
