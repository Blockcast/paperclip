import type { Request } from "express";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { companies, companyMemberships, createDb, principalPermissionGrants } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { reconcileDexUser } from "../auth/oidc-rbac.js";
import { resolveCloudTenantActor } from "../middleware/auth.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("sign-in paths and existing memberships", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-suspended-signin-");
    db = createDb(tempDb.connectionString);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await tempDb?.cleanup();
  });

  const membershipOf = (userId: string) =>
    db
      .select()
      .from(companyMemberships)
      .where(and(eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, userId)))
      .then((rows) => rows[0]!);

  const setStatus = (userId: string, status: string) =>
    db
      .update(companyMemberships)
      .set({ status })
      .where(eq(companyMemberships.principalId, userId));

  const grantKeysOf = (userId: string) =>
    db
      .select()
      .from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, userId))
      .then((rows) => rows.map((row) => row.permissionKey));

  const dexConfig = async (issuePrefix: string) => ({
    providerId: "dex",
    blockcastCompanyId: await db
      .insert(companies)
      .values({ name: issuePrefix, issuePrefix })
      .returning()
      .then((rows) => rows[0]!.id),
    operatorGroupId: "operators",
    adminGroupId: null,
    adminApprovalType: "dex_admin_elevation",
    payloadSource: "dex_groups_claim",
  });

  it("operator-group reconciliation seeds grants on join and on reactivation", async () => {
    const config = await dexConfig("DEXSEED");
    await reconcileDexUser(db, "dex-new", ["operators"], config);
    expect(await grantKeysOf("dex-new")).toEqual(["tasks:assign"]);

    // What archiving a member leaves behind.
    await setStatus("dex-new", "archived");
    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.principalId, "dex-new"));

    await reconcileDexUser(db, "dex-new", ["operators"], config);

    expect((await membershipOf("dex-new")).status).toBe("active");
    expect(await grantKeysOf("dex-new")).toEqual(["tasks:assign"]);
  });

  it("operator-group reconciliation rolls the membership write back when seeding fails", async () => {
    const config = await dexConfig("DEXROLL");
    const signIn = () => reconcileDexUser(db, "dex-rollback", ["operators"], config);
    const breakGrants = () =>
      db.execute(sql`alter table principal_permission_grants add constraint reject_seed check (false) not valid`);
    const fixGrants = () => db.execute(sql`alter table principal_permission_grants drop constraint reject_seed`);

    onTestFinished(async () => {
      await db.execute(sql`alter table principal_permission_grants drop constraint if exists reject_seed`);
    });

    await breakGrants();
    await expect(signIn()).rejects.toThrow();
    expect(await membershipOf("dex-rollback")).toBeUndefined();
    await fixGrants();
    await signIn();

    await setStatus("dex-rollback", "archived");
    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.principalId, "dex-rollback"));
    await breakGrants();
    await expect(signIn()).rejects.toThrow();
    expect((await membershipOf("dex-rollback")).status).toBe("archived");
    await fixGrants();
    await signIn();
    expect(await grantKeysOf("dex-rollback")).toEqual(["tasks:assign"]);
  });

  it.each(["suspended", "pending"])("operator-group reconciliation keeps a %s member", async (status) => {
    const config = await dexConfig(`DEX${status.toUpperCase()}`);
    const userId = `dex-${status}`;
    await reconcileDexUser(db, userId, ["operators"], config);
    await setStatus(userId, status);
    const before = await membershipOf(userId);

    const result = await reconcileDexUser(db, userId, ["operators"], config);

    expect(result.addedMembership).toBe(false);
    expect(await membershipOf(userId)).toEqual(before);
  });

  it.each(["suspended", "pending"])("cloud tenant sign-in keeps a %s member", async (status) => {
    const userId = `cloud-${status}`;
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "test-server-token");
    const signIn = (role: string) => {
      const headers: Record<string, string> = {
        "x-paperclip-cloud-tenant-token": "test-server-token",
        "x-paperclip-cloud-user-id": userId,
        "x-paperclip-cloud-user-email": `${userId}@example.com`,
        "x-paperclip-cloud-stack-id": `stack-${status}`,
        "x-paperclip-cloud-stack-role": role,
      };
      return resolveCloudTenantActor(db, { header: (name: string) => headers[name] } as unknown as Request);
    };
    expect((await signIn("member"))!.companyIds).toHaveLength(1);
    await setStatus(userId, status);
    const before = await membershipOf(userId);
    const grantsBefore = await db.select().from(principalPermissionGrants);

    const actor = await signIn("owner");

    expect(actor).toMatchObject({ companyIds: [], memberships: [] });
    expect(await membershipOf(userId)).toEqual(before);
    expect(await db.select().from(principalPermissionGrants)).toEqual(grantsBefore);

    await setStatus(userId, "archived");
    expect((await signIn("member"))!.companyIds).toHaveLength(1);
  });
});
