import type { Request } from "express";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, companyMemberships, createDb, principalPermissionGrants } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { reconcileDexUser } from "../auth/oidc-rbac.js";
import { resolveCloudTenantActor } from "../middleware/auth.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("sign-in paths and suspended memberships", () => {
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

  const suspend = (userId: string) =>
    db
      .update(companyMemberships)
      .set({ status: "suspended" })
      .where(eq(companyMemberships.principalId, userId));

  it("operator-group reconciliation leaves a suspended membership unchanged", async () => {
    const company = await db
      .insert(companies)
      .values({ name: "Dex Co", issuePrefix: "DEXCO" })
      .returning()
      .then((rows) => rows[0]!);
    const config = {
      providerId: "dex",
      blockcastCompanyId: company.id,
      operatorGroupId: "operators",
      adminGroupId: null,
      adminApprovalType: "dex_admin_elevation",
      payloadSource: "dex_groups_claim",
    };
    await reconcileDexUser(db, "dex-user", ["operators"], config);
    await suspend("dex-user");
    const before = await membershipOf("dex-user");

    const result = await reconcileDexUser(db, "dex-user", ["operators"], config);

    expect(result.addedMembership).toBe(false);
    expect(await membershipOf("dex-user")).toEqual(before);
  });

  it("cloud tenant sign-in leaves a suspended membership unchanged and grants no company", async () => {
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "test-server-token");
    const signIn = (role: string) => {
      const headers: Record<string, string> = {
        "x-paperclip-cloud-tenant-token": "test-server-token",
        "x-paperclip-cloud-user-id": "cloud-user",
        "x-paperclip-cloud-user-email": "cloud-user@example.com",
        "x-paperclip-cloud-stack-id": "stack-suspended",
        "x-paperclip-cloud-stack-role": role,
      };
      return resolveCloudTenantActor(db, { header: (name: string) => headers[name] } as unknown as Request);
    };
    expect((await signIn("member"))!.companyIds).toHaveLength(1);
    await suspend("cloud-user");
    const before = await membershipOf("cloud-user");
    const grantsBefore = await db.select().from(principalPermissionGrants);

    const actor = await signIn("owner");

    expect(actor).toMatchObject({ companyIds: [], memberships: [] });
    expect(await membershipOf("cloud-user")).toEqual(before);
    expect(await db.select().from(principalPermissionGrants)).toEqual(grantsBefore);

    await db
      .update(companyMemberships)
      .set({ status: "archived" })
      .where(eq(companyMemberships.principalId, "cloud-user"));
    expect((await signIn("member"))!.companyIds).toHaveLength(1);
  });
});
