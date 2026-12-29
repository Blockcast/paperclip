import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, companyMemberships, createDb, instanceUserRoles, principalPermissionGrants } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { reconcileDexUser } from "../auth/oidc-rbac.js";
import { accessService } from "../services/access.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const RACERS = 8;

describeEmbeddedPostgres("concurrent writers of the same row", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-insert-race-");
    db = createDb(tempDb.connectionString);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await tempDb?.cleanup();
  });

  const race = <T>(fn: () => Promise<T>) => Promise.all(Array.from({ length: RACERS }, fn));

  it("promoteInstanceAdmin returns the one row to every racer", async () => {
    const rows = await race(() => accessService(db).promoteInstanceAdmin("race-admin"));
    expect(new Set(rows.map((row) => row.id)).size).toBe(1);
    expect(await db.select().from(instanceUserRoles).where(eq(instanceUserRoles.userId, "race-admin"))).toHaveLength(1);
  });

  it("setPrincipalGrants applies every concurrent replacement without a unique-index failure", async () => {
    const [company] = await db.insert(companies).values({ name: "race-grants", issuePrefix: "RGRANT" }).returning();
    await race(() =>
      accessService(db).setPrincipalGrants(company!.id, "user", "race-user", [{ permissionKey: "tasks:assign" }], null),
    );
    const grants = await db
      .select()
      .from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, "race-user"));
    expect(grants.map((g) => g.permissionKey)).toEqual(["tasks:assign"]);
  });

  it("setMemberPermissions and updateMemberAndPermissions race without a unique-index failure", async () => {
    const [company] = await db.insert(companies).values({ name: "race-member", issuePrefix: "RMEM" }).returning();
    await db
      .insert(companyMemberships)
      .values({ companyId: company!.id, principalType: "user", principalId: "race-owner", status: "active", membershipRole: "owner" });
    const [member] = await db
      .insert(companyMemberships)
      .values({ companyId: company!.id, principalType: "user", principalId: "race-member", status: "active", membershipRole: "member" })
      .returning();
    const svc = accessService(db);
    const grants = [{ permissionKey: "tasks:assign" as const }];
    await Promise.all(
      Array.from({ length: RACERS }, (_, i) =>
        i % 2
          ? svc.setMemberPermissions(company!.id, member!.id, grants, null)
          : svc.updateMemberAndPermissions(company!.id, member!.id, { grants }, null),
      ),
    );
    const rows = await db
      .select()
      .from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, "race-member"));
    expect(rows.map((g) => g.permissionKey)).toEqual(["tasks:assign"]);
  });

  it("operator sign-in race creates one membership and no sign-in fails", async () => {
    const [company] = await db.insert(companies).values({ name: "race-dex", issuePrefix: "RDEX" }).returning();
    const config = {
      providerId: "dex",
      blockcastCompanyId: company!.id,
      operatorGroupId: "operators",
      adminGroupId: null,
      adminApprovalType: "dex_admin_elevation",
      payloadSource: "dex_groups_claim",
    };
    await race(() => reconcileDexUser(db, "race-dex-user", ["operators"], config));
    expect(
      await db.select().from(companyMemberships).where(eq(companyMemberships.principalId, "race-dex-user")),
    ).toHaveLength(1);
    const grants = await db
      .select()
      .from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, "race-dex-user"));
    expect(grants.map((g) => g.permissionKey)).toEqual(["tasks:assign"]);
  });
});
