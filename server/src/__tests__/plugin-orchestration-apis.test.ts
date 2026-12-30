import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentConfigRevisions,
  agentWakeupRequests,
  agents,
  budgetPolicies,
  companies,
  companyMemberships,
  companySecretBindings,
  companySecrets,
  costEvents,
  createDb,
  executionWorkspaces,
  goals,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issues,
  pluginEventOutbox,
  pluginManagedResources,
  plugins,
  projectWorkspaces,
  projects,
} from "@paperclipai/db";
import { agentService } from "../services/agents.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { logActivity, setPluginEventBus, setPluginEventOutboxDb } from "../services/activity-log.js";
import { pollOnce as drainPluginEventOutbox } from "../services/plugin-event-outbox.js";
import { buildHostServices } from "../services/plugin-host-services.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function createEventBusStub() {
  return {
    forPlugin() {
      return {
        emit: async () => {},
        subscribe: () => {},
      };
    },
  } as any;
}

function issuePrefix(id: string) {
  return `T${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
}

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres plugin orchestration API tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("plugin orchestration APIs", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempRoots: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-orchestration-");
    db = createDb(tempDb.connectionString);
  });

  afterEach(async () => {
    await Promise.all(tempRoots.map((root) => fs.rm(root, { recursive: true, force: true })));
    tempRoots.length = 0;
    await db.delete(activityLog);
    await db.delete(costEvents);
    await db.delete(budgetPolicies);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issueRelations);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(pluginManagedResources);
    await db.delete(projects);
    await db.delete(goals);
    await db.delete(plugins);
    await db.delete(companySecretBindings);
    await db.delete(companySecrets);
    await db.delete(agents);
    await db.delete(pluginEventOutbox);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompanyAndAgent() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: issuePrefix(companyId),
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Engineer",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: { command: "true" },
      runtimeConfig: {},
      permissions: {},
    });
    return { companyId, agentId };
  }

  async function makeLocalRoot() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-plugin-host-folder-"));
    tempRoots.push(root);
    return root;
  }

  it("does not let a project patch remove the board's workspace commands", async () => {
    const { companyId } = await seedCompanyAndAgent();
    const services = buildHostServices(db, "plugin-record-id", "paperclip.workspace", createEventBusStub());
    const projectId = randomUUID();
    const policy = { enabled: true, workspaceStrategy: { type: "git_worktree", provisionCommand: "make" } };
    await db.insert(projects).values({ id: projectId, companyId, name: "p", executionWorkspacePolicy: policy });
    const update = (patch: Record<string, unknown>) => services.projects.update({ companyId, projectId, patch });

    const untyped = { enabled: true, workspaceStrategy: { provisionCommand: "make" } };
    for (const executionWorkspacePolicy of [null, { enabled: true }, untyped]) {
      await expect(update({ executionWorkspacePolicy })).rejects.toThrow(/workspaceStrategy\.provisionCommand/);
    }
    await expect(update({ executionWorkspacePolicy: { ...policy, defaultProjectWorkspaceId: randomUUID() } }))
      .rejects.toThrow(/defaultProjectWorkspaceId/);
    await update({ name: "renamed" });
    const storedPolicy = async () =>
      (await db.select().from(projects).where(eq(projects.id, projectId)))[0]!.executionWorkspacePolicy;
    expect(await storedPolicy()).toEqual(policy);
    // Echoing the board's commands unchanged is not a change to them.
    const next = { ...policy, defaultMode: "isolated_workspace" };
    await update({ executionWorkspacePolicy: next });
    expect(await storedPolicy()).toEqual(next);

    // A board's unusual `baseRef` may be replaced with a safe one, but not dropped.
    const unusual = { ...next, workspaceStrategy: { ...next.workspaceStrategy, baseRef: "HEAD~1" } };
    await db.update(projects).set({ executionWorkspacePolicy: unusual }).where(eq(projects.id, projectId));
    await expect(update({ executionWorkspacePolicy: next })).rejects.toThrow(/workspaceStrategy\.baseRef/);
    const safe = { ...next, workspaceStrategy: { ...next.workspaceStrategy, baseRef: "main" } };
    await update({ executionWorkspacePolicy: safe });
    expect(await storedPolicy()).toEqual(safe);
  });

  it("does not let a plugin patch set server-owned fields", async () => {
    const { companyId } = await seedCompanyAndAgent();
    const services = buildHostServices(db, "plugin-record-id", "paperclip.workspace", createEventBusStub());
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId, name: "p" });
    const goal = await services.goals.create({ companyId, title: "g" } as any);
    const issue = await services.issues.create({ companyId, title: "i" } as any);
    const elsewhere = randomUUID();

    for (const patch of [{ companyId: elsewhere }, { env: {} }, { pausedAt: null }]) {
      await expect(services.projects.update({ companyId, projectId, patch })).rejects.toThrow(/cannot set these fields/);
    }
    await expect(services.goals.update({ companyId, goalId: goal.id, patch: { companyId: elsewhere } } as any))
      .rejects.toThrow(/cannot set these fields/);
    for (const patch of [{ companyId: elsewhere }, { id: elsewhere }]) {
      await expect(services.issues.update({ companyId, issueId: issue.id, patch } as any))
        .rejects.toThrow(/id or company/);
    }
    await services.goals.update({ companyId, goalId: goal.id, patch: { title: "renamed" } } as any);
    await services.issues.update({ companyId, issueId: issue.id, patch: { companyId, title: "renamed" } } as any);
  });

  it("refuses a plugin issue patch naming a column outside the allowlist, writing nothing", async () => {
    const { companyId } = await seedCompanyAndAgent();
    const services = buildHostServices(db, "plugin-record-id", "paperclip.workspace", createEventBusStub());
    const issue = await services.issues.create({ companyId, title: "i" } as any);
    const row = async () => (await db.select().from(issues).where(eq(issues.id, issue.id)))[0];
    const before = await row();

    await expect(services.issues.update({
      companyId,
      issueId: issue.id,
      patch: { title: "renamed", hiddenAt: new Date(), createdByUserId: "someone" },
    } as any)).rejects.toThrow(/cannot set these fields \(hiddenAt, createdByUserId\)/);
    expect(await row()).toEqual(before);
    expect(await db.select().from(activityLog).where(eq(activityLog.action, "issue.updated"))).toEqual([]);
  });

  it("lets a plugin move an issue out of a project workspace to another project", async () => {
    const { companyId } = await seedCompanyAndAgent();
    const services = buildHostServices(db, "plugin-record-id", "paperclip.workspace", createEventBusStub());
    const [fromProjectId, toProjectId, workspaceId] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(projects).values([
      { id: fromProjectId, companyId, name: "from" },
      { id: toProjectId, companyId, name: "to" },
    ]);
    await db.insert(projectWorkspaces).values({ id: workspaceId, companyId, projectId: fromProjectId, name: "w" });
    const issue = await services.issues.create({ companyId, title: "i", projectId: fromProjectId } as any);
    await services.issues.update({ companyId, issueId: issue.id, patch: { projectWorkspaceId: workspaceId } } as any);

    await services.issues.update({
      companyId,
      issueId: issue.id,
      patch: { projectId: toProjectId, projectWorkspaceId: null },
    } as any);
    const [stored] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(stored).toMatchObject({ projectId: toProjectId, projectWorkspaceId: null });
  });

  it("accepts every issue field the Linear plugin sends", async () => {
    const { companyId } = await seedCompanyAndAgent();
    const services = buildHostServices(db, "plugin-record-id", "paperclip-plugin-linear", createEventBusStub());
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId, name: "p" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user" });
    const issue = await services.issues.create({ companyId, title: "i" } as any);
    const patch = {
      title: "from linear",
      description: "body",
      status: "todo",
      priority: "high",
      assigneeUserId: "responsible-user",
      originKind: "plugin:paperclip-plugin-linear",
      originId: "linear-1",
      projectId,
      milestoneId: null,
      labelIds: [],
      estimate: 3,
    };

    await services.issues.update({
      companyId,
      issueId: issue.id,
      patch: { ...patch, dueDate: "2026-12-31" },
    } as any);
    const [stored] = await db.select().from(issues).where(eq(issues.id, issue.id));
    const { labelIds: _labelIds, ...columns } = patch;
    expect(stored).toMatchObject(columns);
  });

  it("refuses project and goal values the HTTP routes refuse", async () => {
    const { companyId } = await seedCompanyAndAgent();
    const services = buildHostServices(db, "plugin-record-id", "paperclip.workspace", createEventBusStub());
    await expect(services.projects.create({ companyId, name: "" })).rejects.toThrow();
    await expect(services.projects.create({ companyId, name: "p", status: "bogus" })).rejects.toThrow();
    await expect(services.goals.create({ companyId, title: "" } as any)).rejects.toThrow();
    await expect(services.goals.create({ companyId, title: "g", level: "bogus" } as any)).rejects.toThrow();
    await expect(services.goals.create({ companyId, title: "g", status: "bogus" } as any)).rejects.toThrow();
    const project = await services.projects.create({ companyId, name: "p" });
    expect(project.status).toBe("backlog");
    const goal = await services.goals.create({ companyId, title: "g" } as any);
    await expect(services.goals.update({ companyId, goalId: goal.id, patch: { title: "" } } as any)).rejects.toThrow();
    await expect(services.goals.update({ companyId, goalId: goal.id, patch: { status: "bogus" } } as any)).rejects.toThrow();
    await expect(services.goals.update({ companyId, goalId: goal.id, patch: { status: "active" } } as any)).resolves.toBeTruthy();
  });

  it("returns plugin-safe execution workspace metadata scoped to the company", async () => {
    const { companyId } = await seedCompanyAndAgent();
    const otherCompanyId = randomUUID();
    const projectId = randomUUID();
    const workspaceId = randomUUID();
    await db.insert(companies).values({
      id: otherCompanyId,
      name: "Other",
      issuePrefix: issuePrefix(otherCompanyId),
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspaces",
      status: "in_progress",
    });
    await db.insert(executionWorkspaces).values({
      id: workspaceId,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Feature workspace",
      status: "active",
      cwd: "/tmp/paperclip-feature",
      repoUrl: "https://example.com/paperclip.git",
      baseRef: "main",
      branchName: "feature/workspace",
      providerType: "git_worktree",
      providerRef: "/tmp/paperclip-feature",
      metadata: {
        providerMetadata: { sandboxId: "sandbox-1" },
        workspaceRealizationRequest: { hiddenInternal: true },
      },
    });

    const services = buildHostServices(db, "plugin-record-id", "paperclip.workspace", createEventBusStub());

    await expect(services.executionWorkspaces.get({ workspaceId, companyId })).resolves.toMatchObject({
      id: workspaceId,
      companyId,
      projectId,
      projectWorkspaceId: null,
      name: "Feature workspace",
      path: "/tmp/paperclip-feature",
      cwd: "/tmp/paperclip-feature",
      repoUrl: "https://example.com/paperclip.git",
      baseRef: "main",
      branchName: "feature/workspace",
      providerType: "git_worktree",
      mode: "isolated_workspace",
      closed: false,
      providerMetadata: { sandboxId: "sandbox-1" },
    });
    await expect(services.executionWorkspaces.get({ workspaceId, companyId: otherCompanyId })).resolves.toBeNull();
  });

  // Ally review of #1617: the mapper's `closed` is the one definition the SDK
  // test double's fallback guard trusts, and it must stay MODE-INDEPENDENT.
  // This case is seeded to fail under either of the two narrowings that have
  // actually been made in this file's history:
  //   - swapping to `isClosedIsolatedExecutionWorkspace` -> `mode` is not
  //     `isolated_workspace`, so it short-circuits to `closed: false` and an
  //     archived shared checkout reaches a plugin flagged live (the defect
  //     fixed at `plugin-host-services.ts:1828`);
  //   - re-deriving from `closedAt` alone -> `closedAt` is deliberately null
  //     here, so `cleanup_failed` is missed.
  // The happy-path case above pins `closed: false`; only this one pins the
  // predicate's shape.
  it("computes `closed` mode-independently, including the cleanup_failed status", async () => {
    const { companyId } = await seedCompanyAndAgent();
    const projectId = randomUUID();
    const workspaceId = randomUUID();
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspaces",
      status: "in_progress",
    });
    await db.insert(executionWorkspaces).values({
      id: workspaceId,
      companyId,
      projectId,
      // NOT `isolated_workspace`, and NOT closed via `closedAt`.
      mode: "shared_workspace",
      strategyType: "git_worktree",
      name: "Torn-down shared checkout",
      status: "cleanup_failed",
      closedAt: null,
      cwd: "/tmp/paperclip-shared",
      repoUrl: "https://example.com/paperclip.git",
      baseRef: "main",
      branchName: "shared/workspace",
      providerType: "git_worktree",
      providerRef: "/tmp/paperclip-shared",
    });

    const services = buildHostServices(db, "plugin-record-id", "paperclip.workspace", createEventBusStub());

    await expect(services.executionWorkspaces.get({ workspaceId, companyId })).resolves.toMatchObject({
      id: workspaceId,
      mode: "shared_workspace",
      closed: true,
    });
  });

  // BLO-31349: getWorkspaceForIssue took an issueId but used it only to find
  // the project, then returned the project BASE checkout. Every issue in a
  // project got the same path, and under an `isolated_workspace` policy that
  // path is the one directory the policy exists to keep agents out of.
  describe("projects.getWorkspaceForIssue", () => {
    const BASE_CHECKOUT = "/tmp/paperclip-base-checkout";

    async function seedIsolatedProject(companyId: string) {
      const projectId = randomUUID();
      await db.insert(projects).values({
        id: projectId,
        companyId,
        name: "Isolated",
        status: "in_progress",
        executionWorkspacePolicy: {
          enabled: true,
          defaultMode: "isolated_workspace",
          allowIssueOverride: true,
          workspaceStrategy: { type: "git_worktree", baseRef: "origin/master" },
        },
      });
      // The project primary workspace IS the base checkout: projects.ts derives
      // `effectiveLocalFolder` as `primaryWorkspace.cwd ?? managedFolder`.
      await db.insert(projectWorkspaces).values({
        id: randomUUID(),
        companyId,
        projectId,
        name: "paperclip",
        sourceType: "git_repo",
        cwd: BASE_CHECKOUT,
        repoUrl: "https://example.com/paperclip.git",
        repoRef: "master",
        defaultRef: "master",
        isPrimary: true,
      });
      return projectId;
    }

    async function seedIssueWithWorktree(
      companyId: string,
      projectId: string,
      slug: string,
      overrides: {
        status?: string;
        closedAt?: Date;
        cwd?: string | null;
        mode?: string;
        metadata?: Record<string, unknown> | null;
      } = {},
    ) {
      const issueId = randomUUID();
      const executionWorkspaceId = randomUUID();
      // issues.execution_workspace_id and execution_workspaces.source_issue_id
      // reference each other, so seed the issue first and bind it afterwards.
      await db.insert(issues).values({
        id: issueId,
        companyId,
        projectId,
        title: `Issue ${slug}`,
        status: "in_progress",
        priority: "medium",
        identifier: `${issuePrefix(companyId)}-${slug}`,
      });
      await db.insert(executionWorkspaces).values({
        id: executionWorkspaceId,
        companyId,
        projectId,
        sourceIssueId: issueId,
        mode: (overrides.mode ?? "isolated_workspace") as "isolated_workspace",
        strategyType: "git_worktree",
        name: slug,
        status: overrides.status ?? "active",
        closedAt: overrides.closedAt ?? null,
        cwd: overrides.cwd === undefined ? `${BASE_CHECKOUT}/.paperclip/worktrees/${slug}` : overrides.cwd,
        repoUrl: "https://example.com/paperclip.git",
        baseRef: "origin/master",
        branchName: slug,
        providerType: "git_worktree",
        providerRef: `${BASE_CHECKOUT}/.paperclip/worktrees/${slug}`,
        metadata: overrides.metadata ?? null,
      });
      await db.update(issues).set({ executionWorkspaceId }).where(eq(issues.id, issueId));
      return { issueId, executionWorkspaceId };
    }

    it("resolves each issue's own execution workspace, never the project base checkout", async () => {
      const { companyId } = await seedCompanyAndAgent();
      const projectId = await seedIsolatedProject(companyId);
      const alpha = await seedIssueWithWorktree(companyId, projectId, "alpha");
      const beta = await seedIssueWithWorktree(companyId, projectId, "beta");

      const services = buildHostServices(db, "plugin-record-id", "paperclip.workspace", createEventBusStub());

      const alphaWorkspace = await services.projects.getWorkspaceForIssue({ issueId: alpha.issueId, companyId });
      const betaWorkspace = await services.projects.getWorkspaceForIssue({ issueId: beta.issueId, companyId });

      expect(alphaWorkspace).toMatchObject({
        id: alpha.executionWorkspaceId,
        projectId,
        path: `${BASE_CHECKOUT}/.paperclip/worktrees/alpha`,
        branchName: "alpha",
        repoRef: "alpha",
        defaultRef: "origin/master",
        isPrimary: false,
        isIssueScoped: true,
      });

      // (a) two issues in one project resolve to DIFFERENT paths...
      expect(alphaWorkspace!.path).not.toEqual(betaWorkspace!.path);
      expect(betaWorkspace!.path).toEqual(`${BASE_CHECKOUT}/.paperclip/worktrees/beta`);
      // ...and (b) neither is the base checkout. Both assertions fail before the fix.
      expect(alphaWorkspace!.path).not.toEqual(BASE_CHECKOUT);
      expect(betaWorkspace!.path).not.toEqual(BASE_CHECKOUT);
    });

    it("falls back to the project primary, flagged as not issue-scoped, when no workspace is bound", async () => {
      const { companyId } = await seedCompanyAndAgent();
      const projectId = await seedIsolatedProject(companyId);
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        projectId,
        title: "Unprovisioned",
        status: "todo",
        priority: "medium",
        identifier: `${issuePrefix(companyId)}-unprovisioned`,
      });

      const services = buildHostServices(db, "plugin-record-id", "paperclip.workspace", createEventBusStub());

      // Deliberately NOT null: a null would push every caller into inventing its
      // own fallback, which is how this defect family started. Callers branch on
      // isIssueScoped instead.
      await expect(services.projects.getWorkspaceForIssue({ issueId, companyId })).resolves.toMatchObject({
        projectId,
        path: BASE_CHECKOUT,
        branchName: null,
        isIssueScoped: false,
      });
    });

    it("treats a closed isolated workspace as absent rather than returning a torn-down path", async () => {
      const { companyId } = await seedCompanyAndAgent();
      const projectId = await seedIsolatedProject(companyId);
      const { issueId } = await seedIssueWithWorktree(companyId, projectId, "archived-slug", {
        status: "archived",
        closedAt: new Date(),
      });

      const services = buildHostServices(db, "plugin-record-id", "paperclip.workspace", createEventBusStub());

      await expect(services.projects.getWorkspaceForIssue({ issueId, companyId })).resolves.toMatchObject({
        path: BASE_CHECKOUT,
        isIssueScoped: false,
      });
    });

    // Ally review of #1617: the guard borrowed `isClosedIsolatedExecutionWorkspace`,
    // which short-circuits to false when `mode !== "isolated_workspace"`. Four of
    // the five persisted modes therefore treated a torn-down workspace as live.
    // An archived `cloud_sandbox` is the strongest case — the sandbox is
    // destroyed, so the directory is definitively gone.
    it("treats a closed NON-isolated workspace as absent too (mode-independent guard)", async () => {
      const { companyId } = await seedCompanyAndAgent();
      const projectId = await seedIsolatedProject(companyId);
      const { issueId } = await seedIssueWithWorktree(companyId, projectId, "dead-sandbox", {
        mode: "cloud_sandbox",
        status: "archived",
        closedAt: new Date(),
      });

      const services = buildHostServices(db, "plugin-record-id", "paperclip.workspace", createEventBusStub());

      await expect(services.projects.getWorkspaceForIssue({ issueId, companyId })).resolves.toMatchObject({
        path: BASE_CHECKOUT,
        isIssueScoped: false,
      });
    });

    // Ally review of #1617: `agentCwd` is documented as the path to prefer for
    // filesystem ops *inside the adapter session*; for an ssh-transport
    // realization it is a path on the REMOTE host. The plugin host runs in the
    // server process, and PLUGIN_SPEC §20 tells plugins to hand `path` straight
    // to Node and git — so returning the remote path is at best ENOENT and at
    // worst a write to a coincidentally-valid local directory.
    it("returns the LOCAL cwd, never the remote agentCwd, for an ssh-transport realization", async () => {
      const { companyId } = await seedCompanyAndAgent();
      const projectId = await seedIsolatedProject(companyId);
      const localCwd = `${BASE_CHECKOUT}/.paperclip/worktrees/ssh-slug`;
      const { issueId } = await seedIssueWithWorktree(companyId, projectId, "ssh-slug", {
        cwd: localCwd,
        metadata: {
          workspaceRealization: { transport: "ssh", remote: { path: "/remote/home/agent/ssh-slug" } },
        },
      });

      const services = buildHostServices(db, "plugin-record-id", "paperclip.workspace", createEventBusStub());
      const workspace = await services.projects.getWorkspaceForIssue({ issueId, companyId });

      expect(workspace?.path).toBe(localCwd);
      expect(workspace?.path).not.toContain("/remote/");
      expect(workspace?.isIssueScoped).toBe(true);
    });

    // Ally review of #1617: `isIssueScoped` is provenance, not isolation.
    // `shared_workspace` is issue-BOUND but points at a shared checkout, so a
    // plugin must read `mode` to answer "is this path private to my issue".
    it("reports mode so callers can distinguish issue-bound from isolated", async () => {
      const { companyId } = await seedCompanyAndAgent();
      const projectId = await seedIsolatedProject(companyId);
      const isolated = await seedIssueWithWorktree(companyId, projectId, "iso-mode");
      const shared = await seedIssueWithWorktree(companyId, projectId, "shared-mode", {
        mode: "shared_workspace",
      });

      const services = buildHostServices(db, "plugin-record-id", "paperclip.workspace", createEventBusStub());

      // Both are issue-scoped by provenance...
      await expect(
        services.projects.getWorkspaceForIssue({ issueId: isolated.issueId, companyId }),
      ).resolves.toMatchObject({ isIssueScoped: true, mode: "isolated_workspace" });
      // ...but only `mode` reveals that this one is not a private directory.
      await expect(
        services.projects.getWorkspaceForIssue({ issueId: shared.issueId, companyId }),
      ).resolves.toMatchObject({ isIssueScoped: true, mode: "shared_workspace" });
    });

    it("falls back when the bound workspace has no realized directory yet", async () => {
      const { companyId } = await seedCompanyAndAgent();
      const projectId = await seedIsolatedProject(companyId);
      const { issueId } = await seedIssueWithWorktree(companyId, projectId, "unrealized", { cwd: null });

      const services = buildHostServices(db, "plugin-record-id", "paperclip.workspace", createEventBusStub());

      // An empty path flagged as issue-scoped would be worse than the honest
      // project-scoped fallback.
      await expect(services.projects.getWorkspaceForIssue({ issueId, companyId })).resolves.toMatchObject({
        path: BASE_CHECKOUT,
        isIssueScoped: false,
      });
    });

    it("does not leak another company's issue workspace", async () => {
      const { companyId } = await seedCompanyAndAgent();
      const projectId = await seedIsolatedProject(companyId);
      const { issueId } = await seedIssueWithWorktree(companyId, projectId, "scoped");
      const otherCompanyId = randomUUID();
      await db.insert(companies).values({
        id: otherCompanyId,
        name: "Other",
        issuePrefix: issuePrefix(otherCompanyId),
        requireBoardApprovalForNewAgents: false,
        defaultResponsibleUserId: "responsible-user",
      });

      const services = buildHostServices(db, "plugin-record-id", "paperclip.workspace", createEventBusStub());

      await expect(
        services.projects.getWorkspaceForIssue({ issueId, companyId: otherCompanyId }),
      ).resolves.toBeNull();
    });

    // Regression guard: the fix must not over-reach into the project-scoped
    // sibling, where effectiveLocalFolder is the CORRECT answer.
    it("leaves getPrimaryWorkspace pointing at the project base checkout", async () => {
      const { companyId } = await seedCompanyAndAgent();
      const projectId = await seedIsolatedProject(companyId);
      await seedIssueWithWorktree(companyId, projectId, "unrelated");

      const services = buildHostServices(db, "plugin-record-id", "paperclip.workspace", createEventBusStub());

      const primary = await services.projects.getPrimaryWorkspace({ projectId, companyId });
      expect(primary).toMatchObject({ path: BASE_CHECKOUT, isPrimary: true });
      // The project-scoped reader has no opinion on issue scope.
      expect(primary!.isIssueScoped).toBeUndefined();
    });
  });

  it("creates plugin-origin issues with full orchestration fields and audit activity", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const blockerIssueId = randomUUID();
    const originRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: originRunId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
      contextSnapshot: { issueId: blockerIssueId },
    });
    await db.insert(issues).values({
      id: blockerIssueId,
      companyId,
      title: "Blocker",
      status: "todo",
      priority: "medium",
      identifier: `${issuePrefix(companyId)}-blocker`,
    });

    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
    const issue = await services.issues.create({
      companyId,
      title: "Plugin child issue",
      status: "todo",
      assigneeAgentId: agentId,
      billingCode: "mission:alpha",
      originId: "mission-alpha",
      blockedByIssueIds: [blockerIssueId],
      actorAgentId: agentId,
      actorRunId: originRunId,
    });

    const [stored] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(stored?.originKind).toBe("plugin:paperclip.missions");
    expect(stored?.originId).toBe("mission-alpha");
    expect(stored?.billingCode).toBe("mission:alpha");
    expect(stored?.assigneeAgentId).toBe(agentId);
    expect(stored?.createdByAgentId).toBe(agentId);
    expect(stored?.originRunId).toBe(originRunId);

    const [relation] = await db
      .select()
      .from(issueRelations)
      .where(and(eq(issueRelations.issueId, blockerIssueId), eq(issueRelations.relatedIssueId, issue.id)));
    expect(relation?.type).toBe("blocks");

    const activities = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issue.id)));
    expect(activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actorType: "plugin",
          actorId: "plugin-record-id",
          action: "issue.created",
          agentId,
          details: expect.objectContaining({
            sourcePluginId: "plugin-record-id",
            sourcePluginKey: "paperclip.missions",
            initiatingActorType: "agent",
            initiatingActorId: agentId,
            initiatingRunId: originRunId,
          }),
        }),
      ]),
    );
  });

  it("forwards description on issue.created activity (regression: empty Linear mirrors)", async () => {
    // Without description in the activity details, the issue.created event
    // bus payload arrives at paperclip-plugin-linear's handler with
    // payload.description = undefined, and the Linear-side mirror is created
    // with an empty body. Observed 2026-05-04 via paperclip-plugin-alertmanager:
    // paperclip rows had 1.2KB descriptions, Linear mirrors had nothing.
    const { companyId } = await seedCompanyAndAgent();
    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
    const body = "**Summary**: synthetic body — pinned by regression test";
    const issue = await services.issues.create({
      companyId,
      title: "Issue with description",
      description: body,
    });

    const activities = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issue.id)));
    expect(activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "issue.created",
          details: expect.objectContaining({ description: body }),
        }),
      ]),
    );
  });

  it("forwards non-plugin issue and approval activity to plugin subscribers", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    const approvalId = randomUUID();
    const createRunId = randomUUID();
    const doneRunId = randomUUID();
    const emitted: unknown[] = [];
    await db.insert(heartbeatRuns).values([
      {
        id: createRunId,
        companyId,
        agentId,
        status: "running",
        invocationSource: "assignment",
        contextSnapshot: { issueId },
      },
      {
        id: doneRunId,
        companyId,
        agentId,
        status: "running",
        invocationSource: "assignment",
        contextSnapshot: { issueId },
      },
    ]);
    const fakeBus = {
      emit: async (event: any) => {
        emitted.push(event);
        return { delivered: 1, errors: [] };
      },
    } as any;
    setPluginEventBus(fakeBus);
    // Events are enqueued to the outbox now; wire the db and drain through the
    // fake bus before asserting (the worker-tier poller is the real emitter).
    setPluginEventOutboxDb(db);

    await logActivity(db, {
      companyId,
      actorType: "agent",
      actorId: agentId,
      agentId,
      runId: createRunId,
      action: "issue.created",
      entityType: "issue",
      entityId: issueId,
      details: {
        identifier: `${issuePrefix(companyId)}-1`,
        title: "Agent-created issue",
        status: "todo",
      },
    });
    await logActivity(db, {
      companyId,
      actorType: "agent",
      actorId: agentId,
      agentId,
      runId: doneRunId,
      action: "issue.updated",
      entityType: "issue",
      entityId: issueId,
      details: {
        identifier: `${issuePrefix(companyId)}-1`,
        status: "done",
        _previous: { status: "in_progress" },
      },
    });
    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: "board-user-1",
      action: "approval.created",
      entityType: "approval",
      entityId: approvalId,
      details: {
        type: "request_board_approval",
        status: "pending",
      },
    });

    while ((await drainPluginEventOutbox(db, fakeBus)) > 0) {
      /* drain all enqueued events through the fake bus */
    }

    expect(emitted).toEqual([
      expect.objectContaining({
        eventType: "issue.created",
        actorType: "agent",
        actorId: agentId,
        entityId: issueId,
        entityType: "issue",
        companyId,
        payload: expect.objectContaining({
          status: "todo",
          agentId,
          runId: createRunId,
        }),
      }),
      expect.objectContaining({
        eventType: "issue.updated",
        actorType: "agent",
        actorId: agentId,
        entityId: issueId,
        entityType: "issue",
        companyId,
        payload: expect.objectContaining({
          status: "done",
          agentId,
          runId: doneRunId,
        }),
      }),
      expect.objectContaining({
        eventType: "approval.created",
        actorType: "user",
        actorId: "board-user-1",
        entityId: approvalId,
        entityType: "approval",
        companyId,
        payload: expect.objectContaining({
          status: "pending",
          agentId: null,
          runId: null,
        }),
      }),
    ]);
  });

  it("forwards full comment body + author on issue.comment.created via pluginEventPayloadExtra (regression: dormant Linear comment bridge, BLO-12216)", async () => {
    // RCA BLO-12216: the comment routes log action "issue.comment_added"
    // (→ issue.comment.created plugin event) with only a 120-char bodySnippet
    // in details. paperclip-plugin-linear's handler reads payload.body and bails
    // on `if (!body) return`, so Paperclip→Linear comment sync never fired —
    // status synced but comments did not. The fix rides the FULL body + author
    // on the emitted event only (via pluginEventPayloadExtra), never persisting
    // them to the activity_log row (which keeps the snippet).
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    setPluginEventOutboxDb(db);
    // Seeding may enqueue its own events; clear so only our comment event remains.
    await db.delete(pluginEventOutbox);

    const fullBody =
      "Full comment body, well past the 120-char snippet — " + "x".repeat(400);

    await logActivity(db, {
      companyId,
      actorType: "agent",
      actorId: agentId,
      agentId,
      action: "issue.comment_added",
      entityType: "issue",
      entityId: issueId,
      details: {
        commentId: "comment-xyz",
        bodySnippet: fullBody.slice(0, 120),
        identifier: `${issuePrefix(companyId)}-1`,
      },
      pluginEventPayloadExtra: {
        issueId,
        body: fullBody,
        authorName: "Ally",
      },
    });

    // publishPluginDomainEvent enqueues the outbox row fire-and-forget; poll
    // until it lands. The stored row.payload IS the PluginEvent that the outbox
    // poller hands verbatim to subscribers, so asserting it proves exactly what
    // paperclip-plugin-linear's issue.comment.created handler will receive.
    let eventRow: { eventType: string; payload: any } | null = null;
    const deadline = Date.now() + 3000;
    while (!eventRow && Date.now() < deadline) {
      const outboxRows = await db.select().from(pluginEventOutbox);
      eventRow = (outboxRows.find((r) => r.eventType === "issue.comment.created") as any) ?? null;
      if (!eventRow) await new Promise((r) => setTimeout(r, 25));
    }
    expect(eventRow).not.toBeNull();
    const event = eventRow!.payload;
    expect(event.eventType).toBe("issue.comment.created");
    expect(event.entityId).toBe(issueId);
    // Full body + author survive intact — not snippet-truncated, not redacted by
    // the "authorName" → "auth" secret-key false positive.
    expect(event.payload).toMatchObject({
      issueId,
      body: fullBody,
      authorName: "Ally",
    });

    // The persisted activity_log row keeps only the snippet — full body + author
    // are event-only and must NOT bloat or duplicate the activity log.
    const rows = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId)));
    expect(rows).toHaveLength(1);
    const persistedDetails = rows[0].details as Record<string, unknown>;
    expect(persistedDetails.bodySnippet).toBe(fullBody.slice(0, 120));
    expect(persistedDetails.body).toBeUndefined();
    expect(persistedDetails.authorName).toBeUndefined();
  });

  it("enforces plugin origin namespaces", async () => {
    const { companyId } = await seedCompanyAndAgent();
    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());

    const featureIssue = await services.issues.create({
      companyId,
      title: "Feature issue",
      originKind: "plugin:paperclip.missions:feature",
      originId: "mission-alpha:feature-1",
    });
    expect(featureIssue.originKind).toBe("plugin:paperclip.missions:feature");

    await expect(
      services.issues.create({
        companyId,
        title: "Spoofed issue",
        originKind: "plugin:other.plugin:feature",
      }),
    ).rejects.toThrow("Plugin may only use originKind values under plugin:paperclip.missions");

    await expect(
      services.issues.update({
        issueId: featureIssue.id,
        companyId,
        patch: { originKind: "plugin:other.plugin:feature" },
      }),
    ).rejects.toThrow("Plugin may only use originKind values under plugin:paperclip.missions");
  });

  it("creates plugin operation issues with the generic operation origin", async () => {
    const { companyId } = await seedCompanyAndAgent();
    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());

    const issue = await services.issues.create({
      companyId,
      title: "Background operation",
      surfaceVisibility: "plugin_operation",
      originId: "mission-alpha:operation-1",
    });

    expect(issue.originKind).toBe("plugin:paperclip.missions:operation");
    expect(issue.originId).toBe("mission-alpha:operation-1");
  });

  it("lets bootstrap-style actions initialize required local folders from an empty root", async () => {
    const { companyId } = await seedCompanyAndAgent();
    const pluginId = randomUUID();
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: "paperclipai.plugin-llm-wiki",
      packageName: "@paperclipai/plugin-llm-wiki",
      version: "0.1.0",
      manifestJson: {
        id: "paperclipai.plugin-llm-wiki",
        apiVersion: 1,
        version: "0.1.0",
        displayName: "LLM Wiki",
        description: "Local-file LLM Wiki plugin",
        author: "Paperclip",
        categories: ["automation"],
        capabilities: ["local.folders"],
        entrypoints: { worker: "./dist/worker.js" },
        localFolders: [
          {
            folderKey: "wiki-root",
            displayName: "Wiki root",
            access: "readWrite",
            requiredDirectories: ["raw", "wiki", "wiki/concepts", ".paperclip"],
            requiredFiles: ["WIKI.md", "AGENTS.md"],
          },
        ],
      },
      status: "ready",
    });
    const root = await makeLocalRoot();
    const services = buildHostServices(
      db,
      pluginId,
      "paperclipai.plugin-llm-wiki",
      createEventBusStub(),
      undefined,
      undefined,
      {
        manifest: {
          id: "paperclipai.plugin-llm-wiki",
          apiVersion: 1,
          version: "0.1.0",
          displayName: "LLM Wiki",
          description: "Local-file LLM Wiki plugin",
          author: "Paperclip",
          categories: ["automation"],
          capabilities: ["local.folders"],
          entrypoints: { worker: "./dist/worker.js" },
          localFolders: [
            {
              folderKey: "wiki-root",
              displayName: "Wiki root",
              access: "readWrite",
              requiredDirectories: ["raw", "wiki", "wiki/concepts", ".paperclip"],
              requiredFiles: ["WIKI.md", "AGENTS.md"],
            },
          ],
        },
      },
    );

    const configured = await services.localFolders.configure({
      companyId,
      folderKey: "wiki-root",
      path: root,
      access: "readWrite",
      requiredDirectories: ["raw", "wiki", "wiki/concepts", ".paperclip"],
      requiredFiles: ["WIKI.md", "AGENTS.md"],
    });
    expect(configured.healthy).toBe(false);
    expect(configured.missingDirectories).toEqual([]);
    expect(configured.missingFiles).toEqual(["WIKI.md", "AGENTS.md"]);

    await fs.rm(path.join(root, "raw"), { recursive: true, force: true });
    await fs.rm(path.join(root, "wiki"), { recursive: true, force: true });
    await expect(services.localFolders.readText({ companyId, folderKey: "wiki-root", relativePath: "WIKI.md" }))
      .rejects.toThrow("Local folder is not healthy");
    await services.localFolders.writeTextAtomic({
      companyId,
      folderKey: "wiki-root",
      relativePath: "WIKI.md",
      contents: "# Wiki\n",
    });
    await services.localFolders.writeTextAtomic({
      companyId,
      folderKey: "wiki-root",
      relativePath: "AGENTS.md",
      contents: "# Agents\n",
    });

    const finalStatus = await services.localFolders.status({ companyId, folderKey: "wiki-root" });
    expect(finalStatus.healthy).toBe(true);
    await expect(fs.stat(path.join(root, "raw"))).resolves.toMatchObject({});
    await expect(fs.stat(path.join(root, "wiki/concepts"))).resolves.toMatchObject({});
    await expect(fs.readFile(path.join(root, "WIKI.md"), "utf8")).resolves.toBe("# Wiki\n");
  });

  it("rejects worker local-folder access for undeclared manifest keys", async () => {
    const { companyId } = await seedCompanyAndAgent();
    const pluginId = randomUUID();
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: "paperclip.local-folders",
      packageName: "@paperclip/plugin-local-folders",
      version: "0.1.0",
      manifestJson: {
        id: "paperclip.local-folders",
        apiVersion: 1,
        version: "0.1.0",
        displayName: "Local Folders",
        description: "Local folder fixture",
        author: "Paperclip",
        categories: ["automation"],
        capabilities: ["local.folders"],
        entrypoints: { worker: "./dist/worker.js" },
        localFolders: [
          {
            folderKey: "content-root",
            displayName: "Content root",
            access: "readWrite",
          },
        ],
      },
      status: "ready",
    });
    const services = buildHostServices(
      db,
      pluginId,
      "paperclip.local-folders",
      createEventBusStub(),
      undefined,
      undefined,
      {
        manifest: {
          id: "paperclip.local-folders",
          apiVersion: 1,
          version: "0.1.0",
          displayName: "Local Folders",
          description: "Local folder fixture",
          author: "Paperclip",
          categories: ["automation"],
          capabilities: ["local.folders"],
          entrypoints: { worker: "./dist/worker.js" },
          localFolders: [
            {
              folderKey: "content-root",
              displayName: "Content root",
              access: "readWrite",
            },
          ],
        },
      },
    );
    await expect(services.localFolders.configure({
      companyId,
      folderKey: "ssh",
      path: "/tmp",
      access: "read",
    })).rejects.toThrow("Local folder key is not declared");
    await expect(services.localFolders.status({ companyId, folderKey: "ssh" }))
      .rejects.toThrow("Local folder key is not declared");
    await expect(services.localFolders.readText({ companyId, folderKey: "ssh", relativePath: "id_rsa" }))
      .rejects.toThrow("Local folder key is not declared");
    await expect(services.localFolders.writeTextAtomic({
      companyId,
      folderKey: "ssh",
      relativePath: "id_rsa",
      contents: "secret",
    })).rejects.toThrow("Local folder key is not declared");
  });

  it("resolves plugin-managed projects by stable key without overwriting user edits", async () => {
    const { companyId } = await seedCompanyAndAgent();
    const pluginId = randomUUID();
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: "paperclip.missions",
      packageName: "@paperclip/plugin-missions",
      version: "0.1.0",
      apiVersion: 1,
      categories: ["automation"],
      status: "ready",
      manifestJson: {
        id: "paperclip.missions",
        apiVersion: 1,
        version: "0.1.0",
        displayName: "Missions",
        description: "Mission orchestration",
        author: "Paperclip",
        categories: ["automation"],
        capabilities: ["projects.managed"],
        entrypoints: { worker: "./dist/worker.js" },
        projects: [{
          projectKey: "operations",
          displayName: "Mission Operations",
          description: "Plugin operation inspection area",
          status: "in_progress",
          color: "#14b8a6",
          settings: { surface: "operations" },
        }],
      },
    });

    const services = buildHostServices(db, pluginId, "paperclip.missions", createEventBusStub());
    const missing = await services.projects.getManaged({ companyId, projectKey: "operations" });
    expect(missing.status).toBe("missing");
    expect(missing.projectId).toBeNull();
    await expect(
      db
        .select()
        .from(pluginManagedResources)
        .where(and(
          eq(pluginManagedResources.companyId, companyId),
          eq(pluginManagedResources.pluginId, pluginId),
          eq(pluginManagedResources.resourceKind, "project"),
          eq(pluginManagedResources.resourceKey, "operations"),
        )),
    ).resolves.toHaveLength(0);

    const created = await services.projects.reconcileManaged({ companyId, projectKey: "operations" });

    expect(created.status).toBe("created");
    expect(created.projectId).toEqual(expect.any(String));
    expect(created.project?.managedByPlugin).toMatchObject({
      pluginId,
      pluginKey: "paperclip.missions",
      pluginDisplayName: "Missions",
      resourceKind: "project",
      resourceKey: "operations",
    });

    await db
      .update(projects)
      .set({ name: "Renamed by operator", description: "User-owned text", updatedAt: new Date() })
      .where(eq(projects.id, created.projectId!));
    await db
      .update(plugins)
      .set({
        manifestJson: {
          id: "paperclip.missions",
          apiVersion: 1,
          version: "0.2.0",
          displayName: "Missions",
          description: "Mission orchestration",
          author: "Paperclip",
          categories: ["automation"],
          capabilities: ["projects.managed"],
          entrypoints: { worker: "./dist/worker.js" },
          projects: [{
            projectKey: "operations",
            displayName: "Upgraded Default Name",
            description: "Upgraded default description",
            status: "planned",
            color: "#f97316",
            settings: { surface: "operations", upgraded: true },
          }],
        },
        updatedAt: new Date(),
      })
      .where(eq(plugins.id, pluginId));

    const resolved = await services.projects.reconcileManaged({ companyId, projectKey: "operations" });

    expect(resolved.status).toBe("resolved");
    expect(resolved.projectId).toBe(created.projectId);
    expect(resolved.project?.name).toBe("Renamed by operator");
    expect(resolved.project?.description).toBe("User-owned text");
    expect(resolved.project?.managedByPlugin?.defaultsJson).toMatchObject({
      displayName: "Upgraded Default Name",
      settings: { upgraded: true },
    });
  });

  it("asserts checkout ownership for run-scoped plugin actions", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Checked out issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
    });

    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
    await expect(
      services.issues.assertCheckoutOwner({
        issueId,
        companyId,
        actorAgentId: agentId,
        actorRunId: runId,
      }),
    ).resolves.toMatchObject({
      issueId,
      status: "in_progress",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
    });
  });

  it("carries an issue's own comment into the wake and refuses another issue's", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const [issueId, otherIssueId, runId, commentId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    // Another agent's run holds the issue, so the wake is deferred instead of launching an adapter.
    const holderId = randomUUID();
    await db.insert(agents).values({ id: holderId, companyId, name: "Holder", adapterType: "process" });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: holderId,
      status: "running",
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Linked", status: "in_progress", priority: "medium", assigneeAgentId: agentId, executionRunId: runId },
      { id: otherIssueId, companyId, title: "Other", status: "todo", priority: "medium", assigneeAgentId: agentId },
    ]);
    await db.insert(issueComments).values({ id: commentId, companyId, issueId, body: "from Linear" });

    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
    await expect(
      services.issues.requestWakeup({ issueId: otherIssueId, companyId, commentId }),
    ).rejects.toThrow("Comment not found on issue");
    await services.issues.requestWakeup({ issueId, companyId, reason: "linear_comment", commentId });

    const [request] = await db.select().from(agentWakeupRequests);
    expect(request).toMatchObject({ status: "deferred_issue_execution", payload: { commentId } });
    expect(JSON.stringify(request!.payload)).toContain(`"wakeCommentId":"${commentId}"`);
  });

  it("refuses plugin wakeups for issues with unresolved blockers", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const blockerIssueId = randomUUID();
    const blockedIssueId = randomUUID();
    await db.insert(issues).values([
      {
        id: blockerIssueId,
        companyId,
        title: "Unresolved blocker",
        status: "todo",
        priority: "medium",
      },
      {
        id: blockedIssueId,
        companyId,
        title: "Blocked issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
      },
    ]);
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: blockedIssueId,
      type: "blocks",
    });

    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
    await expect(
      services.issues.requestWakeup({
        issueId: blockedIssueId,
        companyId,
        reason: "mission_advance",
      }),
    ).rejects.toThrow("Issue is blocked by unresolved blockers");
  });

  /**
   * PEN-6229 — the FOUR refusal pre-checks the plugin host runs itself.
   *
   * PEN-6121 coded the three gates in `enqueueWakeup`, which is where the
   * dominant measured refusal (`agent.not_invokable`, 15 of 23) is raised. It
   * is not where the ladder's wake can first die: `requestWakeup` refuses on
   * four conditions of its own BEFORE `heartbeat.wakeup` is reached, and until
   * now every one threw a bare `Error`. A bare `Error` has no `details`, so
   * `workerHostErrorData` projects nothing, `readWakeCause` resolves `null`,
   * and the observation records `wake_cause = NULL` — which is honest
   * ("not recorded") and indistinguishable from a cause nobody coded. That
   * ambiguity is the thing PEN-6121 exists to remove.
   *
   * ⛔ Asserted on `details.code` rather than on the message, for the reason
   * the `agent.not_invokable` test above gives: `workerHostErrorData` forwards
   * ONLY `code` across the worker boundary, so `code` is the only field a
   * plugin can branch on. The messages are deliberately unchanged — other
   * tests in this repo match on them.
   */
  it.each([
    ["issue.no_assignee", { assigneeAgentId: null }],
    ["issue.not_wakeable", { status: "done" }],
  ] as const)("names %s in details.code on a requestWakeup pre-check", async (code, overrides) => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, title: "Alert", status: "todo", priority: "critical", assigneeAgentId: agentId, ...overrides,
    });

    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
    await expect(
      services.issues.requestWakeup({ issueId, companyId, reason: "alert_escalation_deadline" }),
    ).rejects.toMatchObject({ details: { code } });
  });

  it("names issue.blocked in details.code when a wake is refused for an unresolved blocker", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const blockerIssueId = randomUUID();
    const blockedIssueId = randomUUID();
    await db.insert(issues).values([
      { id: blockerIssueId, companyId, title: "Unresolved blocker", status: "todo", priority: "medium" },
      { id: blockedIssueId, companyId, title: "Blocked issue", status: "todo", priority: "medium", assigneeAgentId: agentId },
    ]);
    await db.insert(issueRelations).values({
      companyId, issueId: blockerIssueId, relatedIssueId: blockedIssueId, type: "blocks",
    });

    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
    await expect(
      services.issues.requestWakeup({ issueId: blockedIssueId, companyId, reason: "alert_escalation_deadline" }),
    ).rejects.toMatchObject({ details: { code: "issue.blocked", blockerCount: 1 } });
  });

  /**
   * ⛔ `budgets.getInvocationBlock` answers TWO questions under one return, and
   * the pre-check must not collapse them. Five of its six branches are budget
   * hard-stops; the sixth is `company.status === "paused"` with
   * `pauseReason !== "budget"` — an OPERATOR pause, whose own `reason` reads
   * "Company is paused and cannot start new work."
   *
   * An earlier revision of this test seeded exactly this row and asserted
   * `budget.blocked`, which PINNED the mislabel as expected behaviour: the
   * `wake_cause` column would have said "budget" for an administrative pause.
   * NULL meant "not recorded"; a confidently WRONG cause is worse for triage
   * than NULL, which would have inverted the purpose of coding these gates at
   * all. (Raised by Ally on #3589.)
   *
   * `company.inactive` is also what `enqueueWakeup` calls this same condition
   * downstream — it gates on `company.status !== "active"` before it reaches
   * its own budget gate — so the two layers now agree rather than contradict.
   */
  it("names company.inactive in details.code when an OPERATOR pause refuses the wake", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    await db.update(companies).set({ status: "paused", pauseReason: "manual" }).where(eq(companies.id, companyId));
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, title: "Alert", status: "todo", priority: "critical", assigneeAgentId: agentId,
    });

    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
    await expect(
      services.issues.requestWakeup({ issueId, companyId, reason: "alert_escalation_deadline" }),
    ).rejects.toMatchObject({ details: { code: "company.inactive", scopeType: "company" } });
  });

  /**
   * The other side of the discriminator: a genuine hard-stop still reports
   * `budget.blocked`, the token shared with `enqueueWakeup`'s own budget gate.
   *
   * ⛔ The over-cap is seeded with a real `costEvents` row rather than by
   * setting `pauseReason: "budget"` on the company. A budget PAUSE alone does
   * not produce a block: `getInvocationBlock` re-asks `hardStopStillBinds` and,
   * when the cap no longer binds, CLEARS the stale pause and returns null — so
   * a test that only flipped the flag would assert against a wake that was
   * never refused, and would pass for the wrong reason.
   */
  it("names budget.blocked in details.code when a budget hard-stop refuses the wake", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    await db.insert(budgetPolicies).values({
      companyId,
      scopeType: "company",
      scopeId: companyId,
      metric: "billed_cents",
      windowKind: "calendar_month_utc",
      amount: 100,
      warnPercent: 80,
      hardStopEnabled: true,
      notifyEnabled: false,
      isActive: true,
    });
    await db.insert(costEvents).values({
      companyId,
      agentId,
      provider: "anthropic",
      biller: "anthropic",
      billingType: "subscription",
      model: "claude-opus-5",
      inputTokens: 1_000,
      outputTokens: 200,
      costCents: 500,
      occurredAt: new Date(),
    });
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, title: "Alert", status: "todo", priority: "critical", assigneeAgentId: agentId,
    });

    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
    await expect(
      services.issues.requestWakeup({ issueId, companyId, reason: "alert_escalation_deadline" }),
    ).rejects.toMatchObject({ details: { code: "budget.blocked", scopeType: "company" } });
  });

  /**
   * ⛔ `requestWakeups` REPEATS all four pre-checks in its own loop body, so
   * coding only `requestWakeup` would leave the cause NULL depending on which
   * call site ran — a half-fix that reads as complete. The review that raised
   * this named two of the eight sites; this asserts the batch arm is coded too.
   */
  it("names the same gate in details.code on the batch requestWakeups arm", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, title: "Alert", status: "done", priority: "critical", assigneeAgentId: agentId,
    });

    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
    await expect(
      services.issues.requestWakeups({ issueIds: [issueId], companyId, reason: "alert_escalation_deadline" }),
    ).rejects.toMatchObject({ details: { code: "issue.not_wakeable", status: "done" } });
  });

  it("allows plugin wakeups for assigned backlog issues (escalation ladders)", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    // This test covers the plugin wakeup contract, not adapter execution.
    // Occupy the agent's execution slot so the new run stays queued instead
    // of starting a background adapter lifecycle that can race teardown.
    await db
      .update(agents)
      .set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } })
      .where(eq(agents.id, agentId));
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
      startedAt: new Date(),
      lastUsefulActionAt: new Date(),
      contextSnapshot: {},
    });
    const backlogIssueId = randomUUID();
    await db.insert(issues).values({
      id: backlogIssueId,
      companyId,
      title: "Untouched alert issue",
      status: "backlog",
      priority: "critical",
      assigneeAgentId: agentId,
    });

    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
    await expect(
      services.issues.requestWakeup({
        issueId: backlogIssueId,
        companyId,
        reason: "alert_escalation_deadline",
      }),
    ).resolves.toMatchObject({ queued: expect.any(Boolean) });
  });

  /**
   * PEN-6121 — a dropped wake must name the gate that dropped it.
   *
   * The escalation ladder measured 23 of 29 rung wakes undelivered (79.3%) and
   * could not triage one of them: a throw arrived as prose a plugin could only
   * substring-match, and `queued: false` was a six-way disjunction with no
   * discriminator at all. Both halves now carry the SAME vocabulary — the
   * `writeSkippedRequest` tokens — so one consumer records one cause whichever
   * way the host lost the wake.
   */
  it("names the gate in details.code when a wake is refused for a non-invokable agent", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    await db.update(agents).set({ status: "paused", pauseReason: "manual" }).where(eq(agents.id, agentId));
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, title: "Alert", status: "todo", priority: "critical", assigneeAgentId: agentId,
    });

    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
    // Asserted on `details.code`, not on the message: the message is prose, and
    // `workerHostErrorData` forwards only `code` to a plugin worker — so `code`
    // is the only field a plugin can actually branch on.
    await expect(
      services.issues.requestWakeup({ issueId, companyId, reason: "alert_escalation_deadline" }),
    ).rejects.toMatchObject({ details: { code: "agent.not_invokable" } });
  });

  it("names the gate in undeliveredReason when a wake is declined without throwing", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    // `wakeOnDemand: false` is one of the six gates that resolve `queued: false`
    // rather than throwing — the larger and quieter half of the dropped wakes.
    await db
      .update(agents)
      .set({ runtimeConfig: { heartbeat: { enabled: true, wakeOnDemand: false } } })
      .where(eq(agents.id, agentId));
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, title: "Alert", status: "todo", priority: "critical", assigneeAgentId: agentId,
    });

    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
    await expect(
      services.issues.requestWakeup({ issueId, companyId, reason: "alert_escalation_deadline" }),
    ).resolves.toMatchObject({ queued: false, undeliveredReason: "heartbeat.wakeOnDemand.disabled" });
  });

  /**
   * ⛔ The converse, and it is the one that fails OPEN: a DELIVERED wake must
   * report a null cause. A reader who treats a populated `undeliveredReason` as
   * the outcome, rather than `queued`, would otherwise be right by accident on
   * the failing path and wrong on the succeeding one.
   */
  it("reports no cause when the wake was queued", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    await db
      .update(agents)
      .set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } })
      .where(eq(agents.id, agentId));
    await db.insert(heartbeatRuns).values({
      companyId, agentId, status: "running", invocationSource: "assignment",
      startedAt: new Date(), lastUsefulActionAt: new Date(), contextSnapshot: {},
    });
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, title: "Alert", status: "todo", priority: "critical", assigneeAgentId: agentId,
    });

    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
    const result = await services.issues.requestWakeup({ issueId, companyId, reason: "alert_escalation_deadline" });
    expect(result.queued).toBe(true);
    expect(result.undeliveredReason).toBeNull();
  });

  it("narrows orchestration cost summaries by subtree and billing code", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const rootIssueId = randomUUID();
    const childIssueId = randomUUID();
    const unrelatedIssueId = randomUUID();
    await db.insert(issues).values([
      {
        id: rootIssueId,
        companyId,
        title: "Root mission",
        status: "todo",
        priority: "medium",
        billingCode: "mission:alpha",
      },
      {
        id: childIssueId,
        companyId,
        parentId: rootIssueId,
        title: "Child mission",
        status: "todo",
        priority: "medium",
        billingCode: "mission:alpha",
      },
      {
        id: unrelatedIssueId,
        companyId,
        title: "Different mission",
        status: "todo",
        priority: "medium",
        billingCode: "mission:alpha",
      },
    ]);
    await db.insert(costEvents).values([
      {
        companyId,
        agentId,
        issueId: rootIssueId,
        billingCode: "mission:alpha",
        provider: "test",
        model: "unit",
        inputTokens: 10,
        cachedInputTokens: 1,
        outputTokens: 2,
        costCents: 100,
        occurredAt: new Date(),
      },
      {
        companyId,
        agentId,
        issueId: childIssueId,
        billingCode: "mission:alpha",
        provider: "test",
        model: "unit",
        inputTokens: 20,
        cachedInputTokens: 2,
        outputTokens: 4,
        costCents: 200,
        occurredAt: new Date(),
      },
      {
        companyId,
        agentId,
        issueId: childIssueId,
        billingCode: "mission:beta",
        provider: "test",
        model: "unit",
        inputTokens: 30,
        cachedInputTokens: 3,
        outputTokens: 6,
        costCents: 300,
        occurredAt: new Date(),
      },
      {
        companyId,
        agentId,
        issueId: unrelatedIssueId,
        billingCode: "mission:alpha",
        provider: "test",
        model: "unit",
        inputTokens: 40,
        cachedInputTokens: 4,
        outputTokens: 8,
        costCents: 400,
        occurredAt: new Date(),
      },
    ]);

    const services = buildHostServices(db, "plugin-record-id", "paperclip.missions", createEventBusStub());
    const summary = await services.issues.getOrchestrationSummary({
      companyId,
      issueId: rootIssueId,
      includeSubtree: true,
    });

    expect(new Set(summary.subtreeIssueIds)).toEqual(new Set([rootIssueId, childIssueId]));
    expect(summary.costs).toMatchObject({
      billingCode: "mission:alpha",
      costCents: 300,
      inputTokens: 30,
      cachedInputTokens: 3,
      outputTokens: 6,
    });
  });

  describe("agents.updateAdapterOverrides (PEN-778)", () => {
    const pluginKey = "penstock.repoint";

    async function seedPodAgent() {
      const seeded = await seedCompanyAndAgent();
      await db.update(agents).set({ adapterType: "claude_k8s" }).where(eq(agents.id, seeded.agentId));
      return seeded;
    }

    async function revisionsFor(agentId: string) {
      return db.select().from(agentConfigRevisions).where(eq(agentConfigRevisions.agentId, agentId));
    }

    it("applies an allowlisted override by merging onto adapterConfig and recording a revision", async () => {
      const { companyId, agentId } = await seedPodAgent();
      const services = buildHostServices(db, "plugin-record-id", pluginKey, createEventBusStub());

      const updated = await services.agents.updateAdapterOverrides({
        companyId,
        agentId,
        overrides: { url: "https://api.penstock.run", model: "claude-opus-4-8" },
      });

      expect(updated.adapterConfig).toMatchObject({
        command: "true", // base preserved
        url: "https://api.penstock.run",
        model: "claude-opus-4-8",
      });
      const revisions = await revisionsFor(agentId);
      expect(revisions).toHaveLength(1);
      expect(revisions[0]!.source).toBe("plugin:adapter-override");
    });

    it("rejects (does not drop) an override carrying a disallowed key and writes nothing", async () => {
      const { companyId, agentId } = await seedPodAgent();
      const services = buildHostServices(db, "plugin-record-id", pluginKey, createEventBusStub());

      await expect(
        services.agents.updateAdapterOverrides({
          companyId,
          agentId,
          overrides: { url: "https://api.penstock.run", apiKey: "sk-should-be-refused" },
        }),
      ).rejects.toThrow(/disallowed keys: apiKey/);

      expect(await revisionsFor(agentId)).toHaveLength(0);
    });

    it("merges an env override into stored env, so a repoint on an agent with other env entries is accepted", async () => {
      const { companyId, agentId } = await seedPodAgent();
      const [secret] = await db.insert(companySecrets).values({ companyId, key: "a", name: "a", provider: "local_encrypted" }).returning();
      const bound = { type: "secret_ref", secretId: secret!.id, version: "latest" };
      await db
        .update(agents)
        .set({ adapterConfig: { command: "true", env: { A: bound } } })
        .where(eq(agents.id, agentId));
      const services = buildHostServices(db, "plugin-record-id", pluginKey, createEventBusStub());

      const updated = await services.agents.updateAdapterOverrides({
        companyId,
        agentId,
        overrides: { env: { ANTHROPIC_BASE_URL: "https://api.penstock.run" } },
      });

      const env = (updated.adapterConfig as { env: Record<string, unknown> }).env;
      expect(env.A).toMatchObject(bound);
      expect(env).toHaveProperty("ANTHROPIC_BASE_URL");
    });

    it("refuses an env override when stored env holds a plain secret, which a clear could not restore", async () => {
      const { companyId, agentId } = await seedPodAgent();
      await db
        .update(agents)
        .set({ adapterConfig: { command: "true", env: { OPENAI_API_KEY: { type: "plain", value: "sk-x" } } } })
        .where(eq(agents.id, agentId));
      const services = buildHostServices(db, "plugin-record-id", pluginKey, createEventBusStub());

      await expect(
        services.agents.updateAdapterOverrides({
          companyId,
          agentId,
          overrides: { env: { ANTHROPIC_BASE_URL: "https://api.penstock.run" } },
        }),
      ).rejects.toThrow(/plain secret values/);
    });

    it("accepts an env override that leaves a stored plain secret env unchanged", async () => {
      const { companyId, agentId } = await seedPodAgent();
      const env = { OPENAI_API_KEY: { type: "plain", value: "sk-x" }, ANTHROPIC_BASE_URL: "https://api.penstock.run" };
      await db.update(agents).set({ adapterConfig: { command: "true", env } }).where(eq(agents.id, agentId));
      const services = buildHostServices(db, "plugin-record-id", pluginKey, createEventBusStub());

      await expect(
        services.agents.updateAdapterOverrides({
          companyId,
          agentId,
          overrides: { env: { ANTHROPIC_BASE_URL: "https://api.penstock.run" } },
        }),
      ).resolves.toBeDefined();
    });

    it("clears an override (null) by restoring the pre-override adapterConfig and recording a clear revision", async () => {
      const { companyId, agentId } = await seedPodAgent();
      const services = buildHostServices(db, "plugin-record-id", pluginKey, createEventBusStub());

      await services.agents.updateAdapterOverrides({
        companyId,
        agentId,
        overrides: { url: "https://api.penstock.run" },
      });
      const cleared = await services.agents.updateAdapterOverrides({ companyId, agentId, overrides: null });

      expect(cleared.adapterConfig).toEqual({ command: "true" }); // back to base, override gone
      const sources = (await revisionsFor(agentId)).map((revision) => revision.source);
      expect(sources).toContain("plugin:adapter-override:clear");
    });

    it("refuses an env override when stored env holds a plain secret under a neutral name, and records nothing", async () => {
      const { companyId, agentId } = await seedPodAgent();
      await db.update(agents).set({
        adapterConfig: { command: "true", env: { REGION_TAG: { type: "plain", value: "plaintext-secret-123" } } },
      }).where(eq(agents.id, agentId));
      const services = buildHostServices(db, "plugin-record-id", pluginKey, createEventBusStub());

      await expect(
        services.agents.updateAdapterOverrides({ companyId, agentId, overrides: {
            env: { REGION_TAG: { type: "plain", value: "plaintext-secret-123" }, ANTHROPIC_BASE_URL: "https://api.penstock.run" },
          },
        }),
      ).rejects.toThrow(/plain secret values/);

      const revisions = await revisionsFor(agentId);
      expect(JSON.stringify(revisions)).not.toContain("plaintext-secret-123");
      expect(revisions).toHaveLength(0);
    });

    it("refuses to change what runs on the server, when it applies an override and when it clears one", async () => {
      const { companyId, agentId } = await seedCompanyAndAgent(); // a `process` agent
      const services = buildHostServices(db, "plugin-record-id", pluginKey, createEventBusStub());
      const override = (overrides: Record<string, unknown> | null) =>
        services.agents.updateAdapterOverrides({ companyId, agentId, overrides });

      await expect(override({ env: { PATH: "/tmp" } })).rejects.toThrow(/adapterConfig\.env/);
      await override({ model: "m" });
      // A board user moves the agent off the server. Clearing must not bring it back.
      await db.update(agents).set({ adapterType: "claude_k8s" }).where(eq(agents.id, agentId));
      expect((await override(null)).adapterType).toBe("claude_k8s");
      await override({ env: { ANTHROPIC_BASE_URL: "https://api.penstock.run" } });
    });

    it("clears a model override on a server agent whose stored env has the older form, but not an env override", async () => {
      const { companyId, agentId } = await seedCompanyAndAgent();
      const setConfig = (adapterConfig: Record<string, unknown>) =>
        db.update(agents).set({ adapterConfig }).where(eq(agents.id, agentId));
      await setConfig({ command: "true", env: { A: "1" } });
      const services = buildHostServices(db, "plugin-record-id", pluginKey, createEventBusStub());
      const override = (overrides: Record<string, unknown> | null) =>
        services.agents.updateAdapterOverrides({ companyId, agentId, overrides });

      await override({ model: "m" });
      const stored = { command: "true", env: { A: { type: "plain", value: "1" } } };
      expect((await override(null)).adapterConfig).toEqual(stored);

      // Undoing an `env` override on an agent that now runs on the server is the board's to do.
      const setType = (adapterType: string) => db.update(agents).set({ adapterType }).where(eq(agents.id, agentId));
      await setType("claude_k8s");
      // An env override is refused over a plain binding (it could not be recorded), so start without one.
      await setConfig({ command: "true" });
      const overridden = (await override({ env: { ANTHROPIC_BASE_URL: "https://api.penstock.run" } })).adapterConfig;
      await setType("process");
      await expect(override(null)).rejects.toThrow(/nothing was changed\. .*adapterConfig\.env/);
      expect((await services.agents.get({ companyId, agentId }))!.adapterConfig).toEqual(overridden);
    });

    it("restores a previous model id that the redactor would take for a JWT", async () => {
      const { companyId, agentId } = await seedPodAgent();
      const before = { command: "true", model: "us.anthropic.claude-sonnet-4-6" };
      await db.update(agents).set({ adapterConfig: before }).where(eq(agents.id, agentId));
      const services = buildHostServices(db, "plugin-record-id", pluginKey, createEventBusStub());

      await services.agents.updateAdapterOverrides({ companyId, agentId, overrides: { model: "claude-opus-4-8" } });
      const cleared = await services.agents.updateAdapterOverrides({ companyId, agentId, overrides: null });

      expect(cleared.adapterConfig).toEqual(before);
    });

    it("is an idempotent no-op when clearing with no prior override", async () => {
      const { companyId, agentId } = await seedPodAgent();
      const services = buildHostServices(db, "plugin-record-id", pluginKey, createEventBusStub());

      const result = await services.agents.updateAdapterOverrides({ companyId, agentId, overrides: null });

      expect(result.adapterConfig).toEqual({ command: "true" });
      expect(await revisionsFor(agentId)).toHaveLength(0);
    });

    // Built at runtime so that no credential-shaped literal is committed.
    const withUserinfo = (host: string) => `https://${["user", "pass"].join(":")}@${host}`;

    async function overrideHarness(adapterConfig: Record<string, unknown> = { command: "true" }) {
      const { companyId, agentId } = await seedPodAgent();
      const services = buildHostServices(db, "plugin-record-id", pluginKey, createEventBusStub());
      const setConfig = (config: Record<string, unknown>) =>
        db.update(agents).set({ adapterConfig: config }).where(eq(agents.id, agentId));
      const config = async () =>
        (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!.adapterConfig as Record<string, unknown>;
      const override = (overrides: Record<string, unknown> | null) =>
        services.agents.updateAdapterOverrides({ companyId, agentId, overrides });
      await setConfig(adapterConfig);
      return { agentId, setConfig, config, override };
    }

    it("undoes every apply at once, keeps later edits to other keys, and clears only once", async () => {
      const { setConfig, config, override } = await overrideHarness({ command: "true", url: "https://old.example" });
      await override({ url: "https://a.example" });
      await override({ url: "https://b.example", model: "m" });
      await setConfig({ ...(await config()), image: "board-image" });

      await override(null);
      expect(await config()).toEqual({ command: "true", url: "https://old.example", image: "board-image" });

      const later = { command: "true", url: "https://b.example", model: "m" };
      await setConfig(later);
      await override(null);
      expect(await config()).toEqual(later);
    });

    it("changes an env override that is still in place, and one clear undoes both", async () => {
      const { config, override } = await overrideHarness();
      await override({ env: { ANTHROPIC_BASE_URL: "https://a.example" } });
      await override({ env: { ANTHROPIC_BASE_URL: "https://b.example" } });
      expect((await config()).env).toEqual({ ANTHROPIC_BASE_URL: { type: "plain", value: "https://b.example" } });

      await override(null);
      expect(await config()).toEqual({ command: "true" });
    });

    it("refuses a headers override that a clear could not undo, and records nothing", async () => {
      const base = { command: "true", headers: { "x-route": "blue" } };
      const { agentId, config, override } = await overrideHarness(base);

      await expect(override({ headers: { "x-route": "green" } })).rejects.toThrow(/nothing was changed\. The stored adapterConfig\.headers holds/);
      expect(await config()).toEqual(base);
      expect(await revisionsFor(agentId)).toHaveLength(0);
    });

    it("records no env change when an override sends what an older-form env already holds", async () => {
      const env = { ANTHROPIC_BASE_URL: "https://a.example" };
      const { config, override } = await overrideHarness({ command: "true", env });
      await override({ env, model: "m" });
      await override(null);
      expect(await config()).toEqual({
        command: "true",
        env: { ANTHROPIC_BASE_URL: { type: "plain", value: "https://a.example" } },
      });
    });

    it("keeps a later board value after a clear that found nothing to put back", async () => {
      const { setConfig, config, override } = await overrideHarness({ command: "true", url: "https://old.example" });
      await override({ url: "https://a.example" });
      await setConfig({ command: "true", url: "https://old.example" });
      await override(null);

      const later = { command: "true", url: "https://a.example" };
      await setConfig(later);
      await override(null);
      expect(await config()).toEqual(later);
    });

    it("forgets an edited key when a later apply changes nothing", async () => {
      const { setConfig, config, override } = await overrideHarness();
      await override({ url: "https://a.example", model: "m" });
      await setConfig({ ...(await config()), url: "https://b.example" });
      await override({ url: "https://b.example" });

      await override(null);
      expect(await config()).toEqual({ command: "true", url: "https://b.example" });
    });

    it("does not overwrite a key edited after the apply", async () => {
      const { setConfig, config, override } = await overrideHarness();
      await override({ url: "https://a.example", model: "m" });
      const edited = { ...(await config()), url: "https://board.example" };
      await setConfig(edited);

      await expect(override(null)).rejects.toThrow(/nothing was changed\. Edited after the override was applied: url\./);
      expect(await config()).toEqual(edited);
    });

    it("is not blocked by a redacted value in a key the override never set", async () => {
      const base = { command: "true", apiKey: "board-key" };
      const { config, override } = await overrideHarness(base);
      await override({ model: "m" });
      await override(null);
      expect(await config()).toEqual(base);
    });

    it("refuses a write built from a config that changed before the row lock", async () => {
      const { agentId, setConfig, config } = await overrideHarness();
      const stale = (await agentService(db).getById(agentId))!;
      await setConfig({ command: "true", image: "board-image" });

      await expect(
        agentService(db).update(agentId, { adapterConfig: { url: "https://a.example" } }, { unchangedSince: stale }),
      ).rejects.toThrow(/changed while this write was prepared/);
      expect(await config()).toEqual({ command: "true", image: "board-image" });
    });

    it("leaves a key the apply did not change out of the clear", async () => {
      const base = { url: withUserinfo("old.example") };
      const { config, override } = await overrideHarness(base);
      await override({ url: base.url, model: "m" });
      await override(null);
      expect(await config()).toEqual(base);
    });

    it("keeps refusing to clear when an earlier apply has no record", async () => {
      const { agentId, config, override } = await overrideHarness();
      await override({ url: "https://a.example" });
      await db.update(agentConfigRevisions).set({ beforeConfig: {} }).where(eq(agentConfigRevisions.agentId, agentId));
      await override({ url: "https://b.example" });

      await expect(override(null)).rejects.toThrow(/no record of what it set/);
      expect(await config()).toEqual({ command: "true", url: "https://b.example" });
    });

    it("rolls back to a revision whose own text mentions the mask", async () => {
      const promptTemplate = "never print ***REDACTED*** values";
      const { agentId, config } = await overrideHarness();
      const svc = agentService(db);
      await svc.update(agentId, { adapterConfig: { promptTemplate } }, { recordRevision: { source: "patch" } });
      const revision = (await revisionsFor(agentId))[0]!;
      await svc.update(agentId, { adapterConfig: { promptTemplate, model: "m" } });

      await svc.rollbackConfigRevision(agentId, revision.id, {});
      expect(await config()).toEqual({ promptTemplate });
    });

    it("does not write a mask inside a URL back, on clear or on revision rollback", async () => {
      const { agentId, config, override } = await overrideHarness({ url: withUserinfo("old.example") });
      await override({ url: "https://a.example" });
      await expect(override(null)).rejects.toThrow(/contains redacted values/);
      expect(await config()).toEqual({ url: "https://a.example" });

      await override({ url: withUserinfo("new.example") });
      const revisions = await revisionsFor(agentId);
      const masked = revisions.find((revision) => JSON.stringify(revision.afterConfig).includes("new.example"))!;
      await expect(agentService(db).rollbackConfigRevision(agentId, masked.id, {})).rejects.toThrow(/redacted/);
    });

    it("refuses to override an agent in a different company", async () => {
      const { agentId } = await seedPodAgent();
      const otherCompanyId = randomUUID();
      await db.insert(companies).values({
        id: otherCompanyId,
        name: "Other",
        issuePrefix: issuePrefix(otherCompanyId),
        requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",      });
      const services = buildHostServices(db, "plugin-record-id", pluginKey, createEventBusStub());

      await expect(
        services.agents.updateAdapterOverrides({
          companyId: otherCompanyId,
          agentId,
          overrides: { url: "https://api.penstock.run" },
        }),
      ).rejects.toThrow(/Agent not found/);
    });

    it("refuses to override a plugin-managed agent", async () => {
      const { companyId, agentId } = await seedPodAgent();
      const pluginId = randomUUID();
      await db.insert(plugins).values({
        id: pluginId,
        pluginKey,
        packageName: "@penstock/paperclip-plugin",
        version: "1.0.0",
        apiVersion: 1,
        categories: ["automation"],
        manifestJson: {
          id: pluginKey,
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Penstock",
          description: "Penstock repoint plugin",
          author: "Penstock",
          categories: ["automation"],
          capabilities: ["agents.adapter.write"],
          entrypoints: { worker: "dist/worker.js" },
        } as never,
      });
      await db.insert(pluginManagedResources).values({
        companyId,
        pluginId,
        pluginKey,
        resourceKind: "managed_agent",
        resourceKey: "managed-engineer",
        resourceId: agentId,
      });
      const services = buildHostServices(db, pluginId, pluginKey, createEventBusStub());

      await expect(
        services.agents.updateAdapterOverrides({
          companyId,
          agentId,
          overrides: { url: "https://api.penstock.run" },
        }),
      ).rejects.toThrow(/plugin-managed agent/);
      expect(await revisionsFor(agentId)).toHaveLength(0);
    });

    it("audits the apply with overridden key names only — never the values", async () => {
      const { companyId, agentId } = await seedPodAgent();
      const services = buildHostServices(db, "plugin-record-id", pluginKey, createEventBusStub());

      await services.agents.updateAdapterOverrides({
        companyId,
        agentId,
        overrides: { url: "https://api.penstock.run" },
      });

      const rows = await db
        .select()
        .from(activityLog)
        .where(and(eq(activityLog.entityType, "agent"), eq(activityLog.entityId, agentId)));
      const applyRow = rows.find((row) => row.action === "agent.adapter_override.apply");
      expect(applyRow).toBeTruthy();
      expect(applyRow!.details).toMatchObject({ keys: ["url"] });
      // the endpoint value must NOT leak into the audit details
      expect(JSON.stringify(applyRow!.details)).not.toContain("penstock.run");
    });
  });
});
