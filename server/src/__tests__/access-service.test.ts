import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  createDb,
  instanceUserRoles,
  invites,
  issues,
  joinRequests,
  principalPermissionGrants,
} from "@paperclipai/db";
import type { DbTransaction } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { accessRoutes } from "../routes/access.js";
import { accessService } from "../services/access.js";
import { grantsForHumanRole } from "../services/company-member-roles.js";
import { backfillPrincipalAccessCompatibility } from "../services/principal-access-compatibility.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

async function createCompanyWithOwner(db: ReturnType<typeof createDb>) {
  const company = await db
    .insert(companies)
    .values({
      name: `Access Service ${randomUUID()}`,
      issuePrefix: `AS${randomUUID().slice(0, 6).toUpperCase()}`,
    })
    .returning()
    .then((rows) => rows[0]!);

  const owner = await db
    .insert(companyMemberships)
    .values({
      companyId: company.id,
      principalType: "user",
      principalId: `owner-${randomUUID()}`,
      status: "active",
      membershipRole: "owner",
    })
    .returning()
    .then((rows) => rows[0]!);

  return { company, owner };
}

describeEmbeddedPostgres("access service", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-access-service-");
    db = createDb(tempDb.connectionString);
  });

  afterEach(async () => {
    // PEN-6571: `archiveMember` and `setUserCompanyAccess` now record the
    // monitor clears they perform, so these cases write activity rows that
    // reference the company. Deleted first, ahead of `companies`, or the
    // company delete trips `activity_log_company_id_companies_id_fk`. The
    // suite passed before only because those paths wrote nothing at all,
    // which is the defect PEN-6571 is about.
    await db.delete(activityLog);
    await db.delete(joinRequests);
    await db.delete(invites);
    await db.delete(issues);
    await db.delete(principalPermissionGrants);
    await db.delete(instanceUserRoles);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("company access re-seeds role default grants when it restores a member", async () => {
    const { company, owner } = await createCompanyWithOwner(db);
    const { company: otherCompany } = await createCompanyWithOwner(db);
    const userId = `restored-${randomUUID()}`;
    const access = accessService(db);
    const grantCompanyIds = () =>
      db
        .select()
        .from(principalPermissionGrants)
        .where(eq(principalPermissionGrants.principalId, userId))
        .then((rows) => rows.map((row) => row.companyId).sort());

    await access.setUserCompanyAccess(userId, [company.id], { actorUserId: owner.principalId });
    await access.setUserCompanyAccess(userId, [], { actorUserId: owner.principalId });
    expect(await grantCompanyIds()).toEqual([]);

    await access.setUserCompanyAccess(userId, [company.id, otherCompany.id], { actorUserId: owner.principalId });

    expect(await grantCompanyIds()).toEqual([company.id, otherCompany.id].sort());
  });

  it.each(["suspended", "pending"])("company access restores a %s member without adding grants", async (status) => {
    const { company, owner } = await createCompanyWithOwner(db);
    const userId = `narrowed-${randomUUID()}`;
    await db
      .insert(companyMemberships)
      .values({ companyId: company.id, principalType: "user", principalId: userId, status, membershipRole: "admin" });

    await accessService(db).setUserCompanyAccess(userId, [company.id], { actorUserId: owner.principalId });

    expect(await db.select().from(principalPermissionGrants).where(eq(principalPermissionGrants.principalId, userId))).toEqual([]);
  });

  it("company access seeds grants when an archive commits while it restores a suspended member", async () => {
    const { company, owner } = await createCompanyWithOwner(db);
    const userId = `raced-${randomUUID()}`;
    const member = await db
      .insert(companyMemberships)
      .values({ companyId: company.id, principalType: "user", principalId: userId, status: "suspended", membershipRole: "admin" })
      .returning()
      .then((rows) => rows[0]!);

    let commitArchive!: () => void;
    const held = new Promise<void>((resolve) => (commitArchive = resolve));
    let markArchived!: () => void;
    const archived = new Promise<void>((resolve) => (markArchived = resolve));
    const archiving = db.transaction(async (tx) => {
      await tx.update(companyMemberships).set({ status: "archived" }).where(eq(companyMemberships.id, member.id));
      markArchived();
      await held;
    });
    await archived;

    const restoring = accessService(db).setUserCompanyAccess(userId, [company.id], { actorUserId: owner.principalId });
    await expect
      .poll(async () => {
        const rows = await db.execute(
          sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
        );
        return Array.from(rows).length;
      })
      .toBe(1);
    commitArchive();
    await Promise.all([archiving, restoring]);

    const grants = await db.select().from(principalPermissionGrants).where(eq(principalPermissionGrants.principalId, userId));
    expect(grants.map((grant) => grant.permissionKey).sort()).toEqual(
      grantsForHumanRole("admin").map((grant) => grant.permissionKey).sort(),
    );
  });

  it("archiving a member does not deadlock with a company-access write that holds the membership row", async () => {
    const { company } = await createCompanyWithOwner(db);
    const userId = `contended-${randomUUID()}`;
    const member = await db
      .insert(companyMemberships)
      .values({ companyId: company.id, principalType: "user", principalId: userId, status: "active", membershipRole: "operator" })
      .returning()
      .then((rows) => rows[0]!);
    await db
      .insert(principalPermissionGrants)
      .values({ companyId: company.id, principalType: "user", principalId: userId, permissionKey: "tasks:assign" });

    let writeGrants!: () => void;
    const held = new Promise<void>((resolve) => (writeGrants = resolve));
    let markLocked!: () => void;
    const locked = new Promise<void>((resolve) => (markLocked = resolve));
    // Takes the locks in company access's order: the membership row, then the grants.
    let holderPid = 0;
    const writing = db.transaction(async (tx) => {
      holderPid = await backendPid(tx);
      await tx.select().from(companyMemberships).where(eq(companyMemberships.id, member.id)).for("update");
      markLocked();
      await held;
      await tx.delete(principalPermissionGrants).where(eq(principalPermissionGrants.principalId, userId));
    });
    await locked;

    const archiving = accessService(db).archiveMember(company.id, member.id);
    await expect.poll(() => waitersOn(holderPid)).toBe(1);
    writeGrants();

    await expect(Promise.all([writing, archiving])).resolves.toBeDefined();
  });

  // Counts lock waits blocked by `holderPid`, so a lock wait from anywhere else cannot satisfy a poll.
  async function waitersOn(holderPid: number) {
    const rows = await db.execute(
      sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and ${holderPid} = any(pg_blocking_pids(pid))`,
    );
    return Array.from(rows).length;
  }

  const backendPid = async (tx: Pick<typeof db, "execute">) =>
    Number((Array.from(await tx.execute(sql`select pg_backend_pid() as pid`))[0] as { pid: number }).pid);

  // Starts `call` while `write` is uncommitted, and commits once the call is waiting on a lock or has finished.
  async function duringUncommitted<T>(
    write: (tx: DbTransaction) => Promise<unknown>,
    call: () => Promise<T>,
  ) {
    let pending!: Promise<T>;
    let finished = false;
    let waited = false;
    await db.transaction(async (tx) => {
      const holderPid = await backendPid(tx);
      await write(tx);
      pending = call();
      pending.then(() => (finished = true), () => (finished = true));
      await expect
        .poll(async () => finished || (await waitersOn(holderPid)) > 0, { timeout: 10_000 })
        .toBe(true);
      waited = !finished;
    });
    return { pending, waited };
  }

  async function createMember(companyId: string) {
    return db
      .insert(companyMemberships)
      .values({ companyId, principalType: "user", principalId: `member-${randomUUID()}`, status: "active", membershipRole: "operator" })
      .returning()
      .then((rows) => rows[0]!);
  }

  const archiveWrite = (memberId: string) => (tx: Pick<typeof db, "update">) =>
    tx.update(companyMemberships).set({ status: "archived" }).where(eq(companyMemberships.id, memberId));

  const lockMemberships = (tx: Pick<typeof db, "select">, userId: string) =>
    tx.select().from(companyMemberships).where(eq(companyMemberships.principalId, userId)).for("update");

  const readState = async (member: { id: string; principalId: string }) => ({
    status: (await db.select().from(companyMemberships).where(eq(companyMemberships.id, member.id)))[0]!.status,
    grants: await db
      .select()
      .from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, member.principalId)),
  });

  it("company access keeps a membership that another writer inserted first", async () => {
    const { company, owner } = await createCompanyWithOwner(db);
    const userId = `inserted-${randomUUID()}`;

    const { pending } = await duringUncommitted(
      (tx) =>
        tx
          .insert(companyMemberships)
          .values({ companyId: company.id, principalType: "user", principalId: userId, status: "active", membershipRole: "viewer" }),
      () => accessService(db).setUserCompanyAccess(userId, [company.id], { actorUserId: owner.principalId }),
    );

    expect(await pending).toMatchObject([{ companyId: company.id, status: "active", membershipRole: "viewer" }]);
  });

  it("company access does not add role defaults on top of a membership another writer inserted", async () => {
    const { company, owner } = await createCompanyWithOwner(db);
    const userId = `inserted-operator-${randomUUID()}`;

    const { pending } = await duringUncommitted(
      (tx) =>
        tx
          .insert(companyMemberships)
          .values({ companyId: company.id, principalType: "user", principalId: userId, status: "active", membershipRole: "operator" }),
      () => accessService(db).setUserCompanyAccess(userId, [company.id], { actorUserId: owner.principalId }),
    );

    await pending;
    // The other writer gave this operator no grants; the conflict path must not seed the defaults.
    expect(await db.select().from(principalPermissionGrants).where(eq(principalPermissionGrants.principalId, userId))).toEqual([]);
  });

  it("company access sees an instance-admin role committed while it waits for the membership rows", async () => {
    const { company, owner } = await createCompanyWithOwner(db);
    const member = await createMember(company.id);

    const { pending } = await duringUncommitted(
      async (tx) => {
        await lockMemberships(tx, member.principalId);
        await tx.insert(instanceUserRoles).values({ userId: member.principalId, role: "instance_admin" });
      },
      () => accessService(db).setUserCompanyAccess(member.principalId, [], { actorUserId: owner.principalId }),
    );

    await expect(pending).rejects.toThrow("Instance admins cannot be removed");
    expect((await readState(member)).status).toBe("active");
  });

  it("instance-admin promotion waits for a writer holding the user's membership rows", async () => {
    const { company } = await createCompanyWithOwner(db);
    const member = await createMember(company.id);

    const { pending, waited } = await duringUncommitted(
      (tx) => lockMemberships(tx, member.principalId),
      () => accessService(db).promoteInstanceAdmin(member.principalId),
    );

    expect(waited).toBe(true);
    expect(await pending).toMatchObject({ userId: member.principalId, role: "instance_admin" });
  });

  it.each([
    ["setUserCompanyAccess", (userId: string, actor: string) => accessService(db).setUserCompanyAccess(userId, [], { actorUserId: actor })],
    ["promoteInstanceAdmin", (userId: string) => accessService(db).promoteInstanceAdmin(userId)],
  ])("%s locks the user's memberships in id order, so a writer holding the first row cannot deadlock it", async (_name, call) => {
    const { company, owner } = await createCompanyWithOwner(db);
    const { company: other } = await createCompanyWithOwner(db);
    const userId = `ordered-${randomUUID()}`;
    const [low, high] = [randomUUID(), randomUUID()].sort();
    // Insert the larger id first, so an unordered scan would lock it before the smaller one.
    for (const [id, companyId] of [[high!, company.id], [low!, other.id]] as const) {
      await db.insert(companyMemberships).values({ id, companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "viewer" });
    }
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let holderPid = 0;
    let markLocked!: () => void;
    const locked = new Promise<void>((resolve) => (markLocked = resolve));
    const holder = db.transaction(async (tx) => {
      holderPid = await backendPid(tx);
      await tx.select().from(companyMemberships).where(eq(companyMemberships.id, low!)).for("update");
      markLocked();
      await held;
      await tx.select().from(companyMemberships).where(eq(companyMemberships.id, high!)).for("update");
    });
    await locked;
    const calling = call(userId, owner.principalId);
    await expect.poll(() => waitersOn(holderPid), { timeout: 10_000 }).toBe(1);
    release();
    await expect(Promise.all([holder, calling])).resolves.toBeDefined();
  });

  it.each([
    // The member listing omits archived members, so an accepted write still answers 404.
    { grants: [], expected: 404 },
    { grants: [{ permissionKey: "tasks:assign" }], expected: 409 },
  ])("role-and-grants leaves a concurrent archive in place ($expected)", async ({ grants, expected }) => {
    const { company } = await createCompanyWithOwner(db);
    const member = await createMember(company.id);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = { type: "board", source: "local_implicit", userId: "local-board" };
      next();
    });
    app.use(
      "/api",
      accessRoutes(db, {
        deploymentMode: "local_trusted",
        deploymentExposure: "private",
        bindHost: "127.0.0.1",
        allowedHostnames: [],
      }),
    );
    app.use(errorHandler);

    const { pending } = await duringUncommitted(archiveWrite(member.id), () =>
      request(app)
        .patch(`/api/companies/${company.id}/members/${member.id}/role-and-grants`)
        .send({ membershipRole: "admin", grants })
        .then((res) => res.status),
    );

    expect(await pending).toBe(expected);
    expect(await readState(member)).toEqual({ status: "archived", grants: [] });
  });

  it("a permissions update writes no grants for a member archived meanwhile", async () => {
    const { company, owner } = await createCompanyWithOwner(db);
    const member = await createMember(company.id);

    const { pending } = await duringUncommitted(archiveWrite(member.id), () =>
      accessService(db).setMemberPermissions(company.id, member.id, [{ permissionKey: "tasks:assign" }], owner.principalId),
    );

    await expect(pending).rejects.toThrow("Archived members cannot be granted permissions");
    expect(await readState(member)).toEqual({ status: "archived", grants: [] });
  });

  it("setPrincipalGrants writes no grants for a member archived meanwhile", async () => {
    const { company } = await createCompanyWithOwner(db);
    const member = await createMember(company.id);

    const { pending } = await duringUncommitted(archiveWrite(member.id), () =>
      accessService(db).setPrincipalGrants(company.id, "user", member.principalId, [{ permissionKey: "tasks:assign" }], null),
    );

    await expect(pending).rejects.toThrow("Archived members cannot be granted permissions");
    expect(await readState(member)).toEqual({ status: "archived", grants: [] });
  });

  it("company access removes a member using a single pool connection", async () => {
    const { company, owner } = await createCompanyWithOwner(db);
    const userId = `removed-${randomUUID()}`;
    await db
      .insert(companyMemberships)
      .values({ companyId: company.id, principalType: "user", principalId: userId, status: "active", membershipRole: "operator" });

    const memberships = await accessService(createDb(tempDb!.connectionString, 1))
      .setUserCompanyAccess(userId, [], { actorUserId: owner.principalId });

    expect(memberships.map((row) => row.status)).toEqual(["archived"]);
  });

  it("refuses manual join approval for a suspended member and leaves the membership as it was", async () => {
    const { company } = await createCompanyWithOwner(db);
    const userId = `suspended-${randomUUID()}`;
    const membership = await db
      .insert(companyMemberships)
      .values({
        companyId: company.id,
        principalType: "user",
        principalId: userId,
        status: "suspended",
        membershipRole: "viewer",
      })
      .returning()
      .then((rows) => rows[0]!);
    await db.insert(principalPermissionGrants).values({
      companyId: company.id,
      principalType: "user",
      principalId: userId,
      permissionKey: "environments:manage",
    });
    const invite = await db
      .insert(invites)
      .values({
        companyId: company.id,
        inviteType: "company_join",
        allowedJoinTypes: "human",
        tokenHash: randomUUID(),
        defaultsPayload: { human: { role: "owner" } },
        expiresAt: new Date(Date.now() + 60_000),
      })
      .returning()
      .then((rows) => rows[0]!);
    const joinRequest = await db
      .insert(joinRequests)
      .values({
        inviteId: invite.id,
        companyId: company.id,
        requestType: "human",
        requestIp: "127.0.0.1",
        requestingUserId: userId,
      })
      .returning()
      .then((rows) => rows[0]!);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = { type: "board", source: "local_implicit", userId: "local-board" };
      next();
    });
    app.use(
      "/api",
      accessRoutes(db, {
        deploymentMode: "local_trusted",
        deploymentExposure: "private",
        bindHost: "127.0.0.1",
        allowedHostnames: [],
      }),
    );
    app.use(errorHandler);

    const res = await request(app).post(`/api/companies/${company.id}/join-requests/${joinRequest.id}/approve`);

    expect(res.status).toBe(409);
    const after = await db.select().from(companyMemberships).where(eq(companyMemberships.id, membership.id));
    expect(after[0]).toMatchObject({ status: "suspended", membershipRole: "viewer" });
    const grants = await db
      .select()
      .from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, userId));
    expect(grants.map((grant) => grant.permissionKey)).toEqual(["environments:manage"]);
    const requests = await db.select().from(joinRequests).where(eq(joinRequests.id, joinRequest.id));
    expect(requests[0]!.status).toBe("pending_approval");
  });

  it("reject route read-time check answers 409 and leaves an already-approved join request unchanged (the UPDATE status guard for a concurrent approve is not exercised here)", async () => {
    const { company } = await createCompanyWithOwner(db);
    const invite = await db
      .insert(invites)
      .values({
        companyId: company.id,
        inviteType: "company_join",
        allowedJoinTypes: "human",
        tokenHash: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      })
      .returning()
      .then((rows) => rows[0]!);
    const joinRequest = await db
      .insert(joinRequests)
      .values({
        inviteId: invite.id,
        companyId: company.id,
        requestType: "human",
        requestIp: "127.0.0.1",
        requestingUserId: `user-${randomUUID()}`,
        status: "approved",
      })
      .returning()
      .then((rows) => rows[0]!);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = { type: "board", source: "local_implicit", userId: "local-board" };
      next();
    });
    app.use(
      "/api",
      accessRoutes(db, {
        deploymentMode: "local_trusted",
        deploymentExposure: "private",
        bindHost: "127.0.0.1",
        allowedHostnames: [],
      }),
    );
    app.use(errorHandler);

    const res = await request(app).post(`/api/companies/${company.id}/join-requests/${joinRequest.id}/reject`);

    expect(res.status).toBe(409);
    const after = await db.select().from(joinRequests).where(eq(joinRequests.id, joinRequest.id));
    expect(after[0]).toMatchObject({ status: "approved", rejectedAt: null, rejectedByUserId: null });
  });

  it("rejects combined access updates that would demote the last active owner", async () => {
    const { company, owner } = await createCompanyWithOwner(db);
    const access = accessService(db);

    await expect(
      access.updateMemberAndPermissions(
        company.id,
        owner.id,
        { membershipRole: "admin", grants: [] },
        "admin-user",
      ),
    ).rejects.toThrow("Cannot remove the last active owner");

    const unchanged = await db
      .select()
      .from(companyMemberships)
      .where(eq(companyMemberships.id, owner.id))
      .then((rows) => rows[0]!);
    expect(unchanged.membershipRole).toBe("owner");
  });

  it("rejects role-only updates that would suspend the last active owner", async () => {
    const { company, owner } = await createCompanyWithOwner(db);
    const access = accessService(db);

    await expect(
      access.updateMember(company.id, owner.id, { status: "suspended" }),
    ).rejects.toThrow("Cannot remove the last active owner");

    const unchanged = await db
      .select()
      .from(companyMemberships)
      .where(eq(companyMemberships.id, owner.id))
      .then((rows) => rows[0]!);
    expect(unchanged.status).toBe("active");
  });

  it("archives members, clears grants, and reassigns open issues without deleting history", async () => {
    const { company, owner } = await createCompanyWithOwner(db);
    const member = await db
      .insert(companyMemberships)
      .values({
        companyId: company.id,
        principalType: "user",
        principalId: `member-${randomUUID()}`,
        status: "active",
        membershipRole: "operator",
      })
      .returning()
      .then((rows) => rows[0]!);
    await db.insert(principalPermissionGrants).values({
      companyId: company.id,
      principalType: "user",
      principalId: member.principalId,
      permissionKey: "tasks:assign",
      grantedByUserId: owner.principalId,
    });
    const openIssue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        title: "Open assigned issue",
        status: "in_progress",
        assigneeUserId: member.principalId,
      })
      .returning()
      .then((rows) => rows[0]!);
    const doneIssue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        title: "Historical assigned issue",
        status: "done",
        assigneeUserId: member.principalId,
      })
      .returning()
      .then((rows) => rows[0]!);

    const access = accessService(db);
    const result = await access.archiveMember(company.id, member.id, {
      reassignment: { assigneeUserId: owner.principalId },
    });

    expect(result?.reassignedIssueCount).toBe(1);
    const archived = await db
      .select()
      .from(companyMemberships)
      .where(eq(companyMemberships.id, member.id))
      .then((rows) => rows[0]!);
    expect(archived.status).toBe("archived");

    const remainingGrants = await db
      .select()
      .from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, member.principalId));
    expect(remainingGrants).toHaveLength(0);

    const reassignedIssue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, openIssue.id))
      .then((rows) => rows[0]!);
    expect(reassignedIssue.assigneeUserId).toBe(owner.principalId);
    expect(reassignedIssue.status).toBe("todo");

    const historicalIssue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, doneIssue.id))
      .then((rows) => rows[0]!);
    expect(historicalIssue.assigneeUserId).toBe(member.principalId);
  });

  it("clears monitors when bulk company-access removal demotes a user-assigned issue", async () => {
    const { company, owner } = await createCompanyWithOwner(db);
    const member = await db
      .insert(companyMemberships)
      .values({
        companyId: company.id,
        principalType: "user",
        principalId: `member-${randomUUID()}`,
        status: "active",
        membershipRole: "operator",
      })
      .returning()
      .then((rows) => rows[0]!);
    const monitorAt = new Date("2026-08-31T17:00:00.000Z");
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        title: "Bulk access assigned issue",
        status: "in_progress",
        assigneeUserId: member.principalId,
        monitorNextCheckAt: monitorAt,
        executionPolicy: {
          monitor: { nextCheckAt: monitorAt.toISOString(), scheduledBy: "assignee" },
        },
      })
      .returning()
      .then((rows) => rows[0]!);

    await accessService(db).setUserCompanyAccess(member.principalId, [], {
      actorUserId: owner.principalId,
    });

    const reconciled = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);
    expect(reconciled.monitorNextCheckAt).toBeNull();
    expect((reconciled.executionState as { monitor?: { status?: string; clearReason?: string } }).monitor)
      .toMatchObject({ status: "cleared", clearReason: "invalid_assignee" });
  });

  it.each(["suspended", "pending"])("company access leaves a %s member it was not given", async (status) => {
    const { company, owner } = await createCompanyWithOwner(db);
    const { company: otherCompany } = await createCompanyWithOwner(db);
    const userId = `held-${randomUUID()}`;
    const membership = await db
      .insert(companyMemberships)
      .values({ companyId: company.id, principalType: "user", principalId: userId, status, membershipRole: "operator" })
      .returning()
      .then((rows) => rows[0]!);
    await db.insert(principalPermissionGrants).values({
      companyId: company.id,
      principalType: "user",
      principalId: userId,
      permissionKey: "tasks:assign",
    });

    await accessService(db).setUserCompanyAccess(userId, [otherCompany.id], { actorUserId: owner.principalId });

    const after = await db.select().from(companyMemberships).where(eq(companyMemberships.id, membership.id));
    expect(after[0]!.status).toBe(status);
    const grants = await db
      .select()
      .from(principalPermissionGrants)
      .where(and(eq(principalPermissionGrants.principalId, userId), eq(principalPermissionGrants.companyId, company.id)));
    expect(grants).toHaveLength(1);
  });

  it.each([
    { from: "archived", role: "admin", patch: { status: "active" as const }, expected: "admin" as const },
    { from: "archived", role: "operator", patch: { status: "suspended" as const }, expected: "operator" as const },
    { from: "suspended", role: "viewer", patch: { membershipRole: "admin" }, expected: "admin" as const },
    { from: "pending", role: "viewer", patch: { membershipRole: "operator" }, expected: "operator" as const },
  ])("member update on a $from member seeds $expected default grants", async ({ from, role, patch, expected }) => {
    const { company } = await createCompanyWithOwner(db);
    const userId = `updated-${randomUUID()}`;
    const membership = await db
      .insert(companyMemberships)
      .values({ companyId: company.id, principalType: "user", principalId: userId, status: from, membershipRole: role })
      .returning()
      .then((rows) => rows[0]!);

    await accessService(db).updateMember(company.id, membership.id, patch);

    const grants = await db
      .select()
      .from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, userId));
    expect(grants.map((grant) => grant.permissionKey).sort()).toEqual(
      grantsForHumanRole(expected).map((grant) => grant.permissionKey).sort(),
    );
  });

  it.each([
    { role: "viewer", patch: { membershipRole: null } },
    { role: "member", patch: { membershipRole: "operator", status: "active" as const } },
  ])("member update from $role to $patch.membershipRole adds no grants", async ({ role, patch }) => {
    const { company } = await createCompanyWithOwner(db);
    const userId = `unchanged-${randomUUID()}`;
    const membership = await db
      .insert(companyMemberships)
      .values({ companyId: company.id, principalType: "user", principalId: userId, status: "suspended", membershipRole: role })
      .returning()
      .then((rows) => rows[0]!);

    await accessService(db).updateMember(company.id, membership.id, patch);

    expect(await db.select().from(principalPermissionGrants).where(eq(principalPermissionGrants.principalId, userId))).toEqual([]);
  });

  it("member update waits for a concurrent archive instead of reviving the member", async () => {
    const { company } = await createCompanyWithOwner(db);
    const membership = await db
      .insert(companyMemberships)
      .values({
        companyId: company.id,
        principalType: "user",
        principalId: `racing-${randomUUID()}`,
        status: "active",
        membershipRole: "viewer",
      })
      .returning()
      .then((rows) => rows[0]!);

    let update: Promise<unknown> | undefined;
    await db.transaction(async (tx) => {
      await tx
        .update(companyMemberships)
        .set({ status: "archived" })
        .where(eq(companyMemberships.id, membership.id));
      update = accessService(db).updateMember(company.id, membership.id, { membershipRole: "operator" });
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    await update;

    const after = await db.select().from(companyMemberships).where(eq(companyMemberships.id, membership.id));
    expect(after[0]!.status).toBe("archived");
  });

  it("rejects instance-level company access removal for self and protected users", async () => {
    const { company, owner } = await createCompanyWithOwner(db);
    const access = accessService(db);

    await expect(
      access.setUserCompanyAccess(owner.principalId, [], { actorUserId: owner.principalId }),
    ).rejects.toThrow("You cannot remove yourself");

    const admin = await db
      .insert(companyMemberships)
      .values({
        companyId: company.id,
        principalType: "user",
        principalId: `admin-${randomUUID()}`,
        status: "active",
        membershipRole: "admin",
      })
      .returning()
      .then((rows) => rows[0]!);

    await expect(
      access.setUserCompanyAccess(admin.principalId, [], { actorUserId: owner.principalId }),
    ).rejects.toThrow("Owners and admins cannot be removed from company access");

    const operator = await db
      .insert(companyMemberships)
      .values({
        companyId: company.id,
        principalType: "user",
        principalId: `operator-${randomUUID()}`,
        status: "active",
        membershipRole: "operator",
      })
      .returning()
      .then((rows) => rows[0]!);
    await db.insert(instanceUserRoles).values({
      userId: operator.principalId,
      role: "instance_admin",
    });

    await expect(
      access.setUserCompanyAccess(operator.principalId, [], { actorUserId: owner.principalId }),
    ).rejects.toThrow("Instance admins cannot be removed from company access");
  });

  it("allows owner and admin role-default grants to manage environments", async () => {
    const { company, owner } = await createCompanyWithOwner(db);
    const access = accessService(db);
    const roles = ["admin", "operator", "viewer"] as const;
    const members = await db
      .insert(companyMemberships)
      .values(
        roles.map((role) => ({
          companyId: company.id,
          principalType: "user" as const,
          principalId: `${role}-${randomUUID()}`,
          status: "active" as const,
          membershipRole: role,
        })),
      )
      .returning();

    await access.setPrincipalGrants(
      company.id,
      "user",
      owner.principalId,
      grantsForHumanRole("owner"),
      owner.principalId,
    );
    for (const member of members) {
      await access.setPrincipalGrants(
        company.id,
        "user",
        member.principalId,
        grantsForHumanRole(member.membershipRole as "admin" | "operator" | "viewer"),
        owner.principalId,
      );
    }

    const admin = members.find((member) => member.membershipRole === "admin")!;
    const operator = members.find((member) => member.membershipRole === "operator")!;
    const viewer = members.find((member) => member.membershipRole === "viewer")!;

    await expect(access.canUser(company.id, owner.principalId, "environments:manage")).resolves.toBe(true);
    await expect(access.canUser(company.id, admin.principalId, "environments:manage")).resolves.toBe(true);
    await expect(access.canUser(company.id, operator.principalId, "environments:manage")).resolves.toBe(false);
    await expect(access.canUser(company.id, viewer.principalId, "environments:manage")).resolves.toBe(false);
  });

  it.each(["service", "route"] as const)(
    "removes the old role's default grants on demotion through the %s",
    async (path) => {
      const { company } = await createCompanyWithOwner(db);
      const access = accessService(db);
      const userId = `admin-${randomUUID()}`;
      const member = await access.ensureMembership(company.id, "user", userId, "admin", "active");
      await access.setPrincipalGrants(
        company.id,
        "user",
        userId,
        [
          ...grantsForHumanRole("admin").filter(
            (grant) => !["environments:manage", "agents:create"].includes(grant.permissionKey),
          ),
          { permissionKey: "environments:manage", scope: { environmentId: "env-1" } },
          // Authorization reads `{}` as unscoped, so demotion must remove it like NULL.
          { permissionKey: "agents:create", scope: {} },
          { permissionKey: "users:manage_permissions", scope: null },
        ],
        null,
      );

      if (path === "service") {
        await access.updateMember(company.id, member!.id, { membershipRole: "operator" });
      } else {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
          (req as any).actor = { type: "board", source: "local_implicit", userId: "local-board" };
          next();
        });
        app.use(
          "/api",
          accessRoutes(db, {
            deploymentMode: "local_trusted",
            deploymentExposure: "private",
            bindHost: "127.0.0.1",
            allowedHostnames: [],
          }),
        );
        app.use(errorHandler);
        const res = await request(app)
          .patch(`/api/companies/${company.id}/members/${member!.id}`)
          .send({ membershipRole: "operator" });
        expect(res.status).toBe(200);
      }

      // Kept: operator default, the scoped grant, and a grant no admin default covers.
      const grants = await access.listPrincipalGrants(company.id, "user", userId);
      expect(grants.map((grant) => grant.permissionKey).sort()).toEqual([
        "environments:manage",
        "tasks:assign",
        "users:manage_permissions",
      ]);
    },
  );

  it("backfills pre-upgrade human memberships with missing role grants without replacing custom grants", async () => {
    const { company, owner } = await createCompanyWithOwner(db);
    const scopedEnvironmentGrant = { environmentId: "env-1" };
    const humanRows = await db
      .insert(companyMemberships)
      .values([
        {
          companyId: company.id,
          principalType: "user",
          principalId: `admin-${randomUUID()}`,
          status: "active",
          membershipRole: "admin",
        },
        {
          companyId: company.id,
          principalType: "user",
          principalId: `operator-${randomUUID()}`,
          status: "active",
          membershipRole: "operator",
        },
        {
          companyId: company.id,
          principalType: "user",
          principalId: `viewer-${randomUUID()}`,
          status: "active",
          membershipRole: "viewer",
        },
        {
          companyId: company.id,
          principalType: "user",
          principalId: `legacy-${randomUUID()}`,
          status: "active",
          membershipRole: null,
        },
      ])
      .returning();
    const admin = humanRows[0]!;
    const operator = humanRows[1]!;
    const viewer = humanRows[2]!;
    const legacyMember = humanRows[3]!;

    await db.insert(principalPermissionGrants).values({
      companyId: company.id,
      principalType: "user",
      principalId: owner.principalId,
      permissionKey: "environments:manage",
      scope: scopedEnvironmentGrant,
      grantedByUserId: "custom-author",
    });

    const first = await backfillPrincipalAccessCompatibility(db);
    const second = await backfillPrincipalAccessCompatibility(db);

    expect(first.humanGrantsInserted).toBeGreaterThan(0);
    expect(second.humanGrantsInserted).toBe(0);
    await expect(accessService(db).canUser(company.id, admin.principalId, "environments:manage")).resolves.toBe(true);
    await expect(accessService(db).canUser(company.id, operator.principalId, "tasks:assign")).resolves.toBe(true);
    await expect(accessService(db).canUser(company.id, legacyMember.principalId, "tasks:assign")).resolves.toBe(true);
    await expect(accessService(db).canUser(company.id, viewer.principalId, "tasks:assign")).resolves.toBe(false);

    const ownerEnvironmentGrants = await db
      .select()
      .from(principalPermissionGrants)
      .where(
        and(
          eq(principalPermissionGrants.companyId, company.id),
          eq(principalPermissionGrants.principalId, owner.principalId),
          eq(principalPermissionGrants.permissionKey, "environments:manage"),
        ),
      );
    expect(ownerEnvironmentGrants).toHaveLength(1);
    expect(ownerEnvironmentGrants[0]?.scope).toEqual(scopedEnvironmentGrant);
    expect(ownerEnvironmentGrants[0]?.grantedByUserId).toBe("custom-author");
  });

  it("backfills non-terminal agents as active company members without reviving pending or terminated agents", async () => {
    const { company } = await createCompanyWithOwner(db);
    const agentRows = await db
      .insert(agents)
      .values([
        {
          companyId: company.id,
          name: `Idle ${randomUUID()}`,
          role: "engineer",
          status: "idle",
          adapterType: "process",
          adapterConfig: {},
          runtimeConfig: {},
        },
        {
          companyId: company.id,
          name: `Running ${randomUUID()}`,
          role: "engineer",
          status: "running",
          adapterType: "process",
          adapterConfig: {},
          runtimeConfig: {},
        },
        {
          companyId: company.id,
          name: `Pending ${randomUUID()}`,
          role: "engineer",
          status: "pending_approval",
          adapterType: "process",
          adapterConfig: {},
          runtimeConfig: {},
        },
        {
          companyId: company.id,
          name: `Terminated ${randomUUID()}`,
          role: "engineer",
          status: "terminated",
          adapterType: "process",
          adapterConfig: {},
          runtimeConfig: {},
        },
      ])
      .returning();
    const idleAgent = agentRows[0]!;
    const runningAgent = agentRows[1]!;
    const pendingAgent = agentRows[2]!;
    const terminatedAgent = agentRows[3]!;

    const first = await backfillPrincipalAccessCompatibility(db);
    const second = await backfillPrincipalAccessCompatibility(db);

    expect(first.agentMembershipsInserted).toBe(2);
    expect(second.agentMembershipsInserted).toBe(0);
    const memberships = await db
      .select()
      .from(companyMemberships)
      .where(eq(companyMemberships.principalType, "agent"));
    expect(memberships.map((membership) => membership.principalId).sort()).toEqual([
      idleAgent.id,
      runningAgent.id,
    ].sort());
    expect(memberships.every((membership) => membership.status === "active")).toBe(true);
    expect(memberships.every((membership) => membership.membershipRole === "member")).toBe(true);
    expect(memberships.some((membership) => membership.principalId === pendingAgent.id)).toBe(false);
    expect(memberships.some((membership) => membership.principalId === terminatedAgent.id)).toBe(false);
  });

  it("copies active user memberships with role-default grants for safe company imports", async () => {
    const source = await createCompanyWithOwner(db);
    const target = await createCompanyWithOwner(db);
    const admin = await db
      .insert(companyMemberships)
      .values({
        companyId: source.company.id,
        principalType: "user",
        principalId: `admin-${randomUUID()}`,
        status: "active",
        membershipRole: "admin",
      })
      .returning()
      .then((rows) => rows[0]!);

    const access = accessService(db);
    await access.copyActiveUserMemberships(source.company.id, target.company.id);

    const copiedOwnerGrants = await access.listPrincipalGrants(
      target.company.id,
      "user",
      source.owner.principalId,
    );
    const copiedAdminGrants = await access.listPrincipalGrants(
      target.company.id,
      "user",
      admin.principalId,
    );
    expect(copiedOwnerGrants.map((grant) => grant.permissionKey)).toEqual(
      grantsForHumanRole("owner").map((grant) => grant.permissionKey).sort(),
    );
    expect(copiedAdminGrants.map((grant) => grant.permissionKey)).toEqual(
      grantsForHumanRole("admin").map((grant) => grant.permissionKey).sort(),
    );
  });

  it("preserves explicit scoped environment grants when backfilling owner and admin defaults", async () => {
    const { company, owner } = await createCompanyWithOwner(db);
    const scopedGrant = { environmentId: "env-1" };
    await db.insert(principalPermissionGrants).values({
      companyId: company.id,
      principalType: "user",
      principalId: owner.principalId,
      permissionKey: "environments:manage",
      scope: scopedGrant,
      grantedByUserId: "custom-grant-author",
    });

    await db.execute(sql.raw(`
      INSERT INTO "principal_permission_grants" (
        "company_id",
        "principal_type",
        "principal_id",
        "permission_key",
        "scope",
        "granted_by_user_id",
        "created_at",
        "updated_at"
      )
      SELECT
        "company_id",
        'user',
        "principal_id",
        'environments:manage',
        NULL,
        NULL,
        now(),
        now()
      FROM "company_memberships"
      WHERE "principal_type" = 'user'
        AND "status" = 'active'
        AND "membership_role" IN ('owner', 'admin')
      ON CONFLICT (
        "company_id",
        "principal_type",
        "principal_id",
        "permission_key"
      ) DO NOTHING
    `));

    const grants = await db
      .select()
      .from(principalPermissionGrants)
      .where(
        and(
          eq(principalPermissionGrants.companyId, company.id),
          eq(principalPermissionGrants.principalId, owner.principalId),
          eq(principalPermissionGrants.permissionKey, "environments:manage"),
        ),
      );
    expect(grants).toHaveLength(1);
    expect(grants[0]?.scope).toEqual(scopedGrant);
    expect(grants[0]?.grantedByUserId).toBe("custom-grant-author");
  });
});
