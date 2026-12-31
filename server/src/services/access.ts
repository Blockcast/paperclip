import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  companyMemberships,
  instanceUserRoles,
  issues,
  principalPermissionGrants,
} from "@paperclipai/db";
import type { PermissionKey, PrincipalType } from "@paperclipai/shared";
import { conflict, notFound } from "../errors.js";
import { assertAssignableAgent } from "./agent-assignability.js";
import {
  logActivity,
  logIssueMonitorClearedUndeliverable,
  type ActivityPublish,
  type LogActivityInput,
} from "./activity-log.js";
import { authorizationService, type AuthorizationActor, type AuthorizationResource } from "./authorization.js";
import {
  ensureHumanRoleDefaultGrants,
  removeLostHumanRoleDefaultGrants,
} from "./principal-access-compatibility.js";
import { grantsForHumanRole, normalizeHumanRole } from "./company-member-roles.js";
import { buildIssueMonitorEligibilityClear } from "./issue-execution-policy.js";
import { membershipColumns, principalGrantColumns } from "./access-columns.js";

type MembershipRow = typeof companyMemberships.$inferSelect;

// The two column lists live in `./access-columns.js` so that
// `services/authorization.ts` can import them without a cycle (this module
// imports `authorization.ts`). They are re-exported here because this is where
// callers — and `access-column-projections.test.ts` — have always found them.
// Read that module for why the lists are a decision rather than a convenience.
export { membershipColumns, principalGrantColumns } from "./access-columns.js";

type GrantInput = {
  permissionKey: PermissionKey;
  scope?: Record<string, unknown> | null;
};

type MemberArchiveInput = {
  reassignment?: {
    assigneeAgentId?: string | null;
    assigneeUserId?: string | null;
  } | null;
};

export function accessService(db: Db) {
  const authorization = authorizationService(db);

  async function isInstanceAdmin(
    userId: string | null | undefined,
    reader: Pick<Db, "select"> = db,
  ): Promise<boolean> {
    if (!userId) return false;
    const row = await reader
      .select({ id: instanceUserRoles.id })
      .from(instanceUserRoles)
      .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
      .then((rows) => rows[0] ?? null);
    return Boolean(row);
  }

  async function getMembership(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
  ): Promise<MembershipRow | null> {
    return db
      .select(membershipColumns)
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, principalType),
          eq(companyMemberships.principalId, principalId),
        ),
      )
      .then((rows) => rows[0] ?? null);
  }

  async function hasPermission(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
    permissionKey: PermissionKey,
  ): Promise<boolean> {
    return authorization.decidePrincipalGrant({
      companyId,
      principalType,
      principalId,
      permissionKey,
      action: permissionKey,
    }).then((decision) => decision.allowed);
  }

  async function canUser(
    companyId: string,
    userId: string | null | undefined,
    permissionKey: PermissionKey,
  ): Promise<boolean> {
    return authorization.decide({
      actor: { type: "board", userId },
      action: permissionKey,
      resource: { type: "company", companyId },
    }).then((decision) => decision.allowed);
  }

  async function decide(input: {
    actor: AuthorizationActor;
    action: Parameters<typeof authorization.decide>[0]["action"];
    resource: AuthorizationResource;
    scope?: Record<string, unknown> | null;
  }) {
    return authorization.decide(input);
  }

  async function listMembers(companyId: string) {
    return db
      .select(membershipColumns)
      .from(companyMemberships)
      .where(eq(companyMemberships.companyId, companyId))
      .orderBy(sql`${companyMemberships.createdAt} desc`);
  }

  async function getMemberById(companyId: string, memberId: string) {
    return db
      .select(membershipColumns)
      .from(companyMemberships)
      .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.id, memberId)))
      .then((rows) => rows[0] ?? null);
  }

  async function listActiveUserMemberships(companyId: string) {
    return db
      .select(membershipColumns)
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.status, "active"),
        ),
      )
      .orderBy(sql`${companyMemberships.createdAt} asc`);
  }

  // Call with the membership row locked: an archive deletes grants, so none may be written after it.
  function assertCanHoldGrants(status: string, grants: GrantInput[]) {
    if (status === "archived" && grants.length > 0) {
      throw conflict("Archived members cannot be granted permissions");
    }
  }

  // Serializes concurrent replacements of one principal's grants; otherwise both delete nothing and the second insert hits the unique index.
  async function lockPrincipalGrants(
    tx: Pick<typeof db, "execute">,
    companyId: string,
    principalType: string,
    principalId: string,
  ) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`paperclip:principal-grants:${companyId}:${principalType}:${principalId}`}, 0))`,
    );
  }

  async function setMemberPermissions(
    companyId: string,
    memberId: string,
    grants: GrantInput[],
    grantedByUserId: string | null,
  ) {
    return db.transaction(async (tx) => {
      const member = await tx
        .select(membershipColumns)
        .from(companyMemberships)
        .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.id, memberId)))
        .for("update")
        .then((rows) => rows[0] ?? null);
      if (!member) return null;
      assertCanHoldGrants(member.status, grants);

      await lockPrincipalGrants(tx, companyId, member.principalType, member.principalId);
      await tx
        .delete(principalPermissionGrants)
        .where(
          and(
            eq(principalPermissionGrants.companyId, companyId),
            eq(principalPermissionGrants.principalType, member.principalType),
            eq(principalPermissionGrants.principalId, member.principalId),
          ),
        );
      if (grants.length > 0) {
        await tx.insert(principalPermissionGrants).values(
          grants.map((grant) => ({
            companyId,
            principalType: member.principalType,
            principalId: member.principalId,
            permissionKey: grant.permissionKey,
            scope: grant.scope ?? null,
            grantedByUserId,
            createdAt: new Date(),
            updatedAt: new Date(),
          })),
        );
      }

      return member;
    });
  }

  async function updateMemberAndPermissions(
    companyId: string,
    memberId: string,
    data: {
      membershipRole?: string | null;
      status?: "pending" | "active" | "suspended";
      grants: GrantInput[];
    },
    grantedByUserId: string | null,
  ) {
    return db.transaction(async (tx) => {
      await tx.execute(sql`
        select ${companyMemberships.id}
        from ${companyMemberships}
        where ${companyMemberships.companyId} = ${companyId}
          and ${companyMemberships.principalType} = 'user'
          and ${companyMemberships.status} = 'active'
          and ${companyMemberships.membershipRole} = 'owner'
        for update
      `);

      const existing = await tx
        .select(membershipColumns)
        .from(companyMemberships)
        .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.id, memberId)))
        .for("update")
        .then((rows) => rows[0] ?? null);
      if (!existing) return null;

      const nextMembershipRole =
        data.membershipRole !== undefined ? data.membershipRole : existing.membershipRole;
      const nextStatus = data.status ?? existing.status;
      assertCanHoldGrants(nextStatus, data.grants);

      if (
        existing.principalType === "user" &&
        existing.status === "active" &&
        existing.membershipRole === "owner" &&
        (nextStatus !== "active" || nextMembershipRole !== "owner")
      ) {
        const activeOwnerCount = await tx
          .select({ id: companyMemberships.id })
          .from(companyMemberships)
          .where(
            and(
              eq(companyMemberships.companyId, companyId),
              eq(companyMemberships.principalType, "user"),
              eq(companyMemberships.status, "active"),
              eq(companyMemberships.membershipRole, "owner"),
            ),
          )
          .then((rows) => rows.length);
        if (activeOwnerCount <= 1) {
          throw conflict("Cannot remove the last active owner");
        }
      }

      const now = new Date();
      const updated = await tx
        .update(companyMemberships)
        .set({
          membershipRole: nextMembershipRole,
          status: nextStatus,
          updatedAt: now,
        })
        .where(eq(companyMemberships.id, existing.id))
        .returning(membershipColumns)
        .then((rows) => rows[0] ?? existing);

      await lockPrincipalGrants(tx, companyId, existing.principalType, existing.principalId);
      await tx
        .delete(principalPermissionGrants)
        .where(
          and(
            eq(principalPermissionGrants.companyId, companyId),
            eq(principalPermissionGrants.principalType, existing.principalType),
            eq(principalPermissionGrants.principalId, existing.principalId),
          ),
        );
      if (data.grants.length > 0) {
        await tx.insert(principalPermissionGrants).values(
          data.grants.map((grant) => ({
            companyId,
            principalType: existing.principalType,
            principalId: existing.principalId,
            permissionKey: grant.permissionKey,
            scope: grant.scope ?? null,
            grantedByUserId,
            createdAt: now,
            updatedAt: now,
          })),
        );
      }

      return updated;
    });
  }

  async function assertCanRemoveActiveOwner(
    companyId: string,
    principalType: PrincipalType,
    status: string,
    membershipRole: string | null,
    tx: Pick<Db, "select">,
  ) {
    if (
      principalType !== "user" ||
      status !== "active" ||
      membershipRole !== "owner"
    ) {
      return;
    }

    const activeOwnerCount = await tx
      .select({ id: companyMemberships.id })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.status, "active"),
          eq(companyMemberships.membershipRole, "owner"),
        ),
      )
      .then((rows) => rows.length);
    if (activeOwnerCount <= 1) {
      throw conflict("Cannot remove the last active owner");
    }
  }

  async function assertAssignableArchiveTarget(
    companyId: string,
    input: MemberArchiveInput["reassignment"],
    tx: Pick<Db, "select">,
  ) {
    if (!input?.assigneeAgentId && !input?.assigneeUserId) return;
    if (input.assigneeAgentId && input.assigneeUserId) {
      throw conflict("Choose either an agent or user reassignment target");
    }
    if (input.assigneeUserId) {
      const membership = await tx
        .select({ id: companyMemberships.id })
        .from(companyMemberships)
        .where(
          and(
            eq(companyMemberships.companyId, companyId),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, input.assigneeUserId),
            eq(companyMemberships.status, "active"),
          ),
        )
        .then((rows) => rows[0] ?? null);
      if (!membership) {
        throw conflict("Replacement user must be an active company member");
      }
      return;
    }

    await assertAssignableAgent(tx as Db, companyId, input.assigneeAgentId, { kind: "work" });
  }

  async function archiveMember(companyId: string, memberId: string, input: MemberArchiveInput = {}) {
    // PEN-6577: the monitor-clear activity rows below are logged on `tx`, so
    // their live events are withheld until this transaction commits. A throw
    // skips the drain entirely, which is the point: a rolled-back clear must
    // not have announced itself.
    const publishes: ActivityPublish[] = [];
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`
        select ${companyMemberships.id}
        from ${companyMemberships}
        where ${companyMemberships.companyId} = ${companyId}
          and ${companyMemberships.principalType} = 'user'
          and ${companyMemberships.status} = 'active'
          and ${companyMemberships.membershipRole} = 'owner'
        for update
      `);

      // Locked before any issue or grant write, the order company access takes, so the two cannot deadlock.
      const existing = await tx
        .select(membershipColumns)
        .from(companyMemberships)
        .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.id, memberId)))
        .for("update")
        .then((rows) => rows[0] ?? null);
      if (!existing) return null;
      if (existing.principalType !== "user") {
        throw conflict("Only human company members can be archived");
      }
      if (existing.status === "archived") {
        return { member: existing, reassignedIssueCount: 0 };
      }
      if (input.reassignment?.assigneeUserId === existing.principalId) {
        throw conflict("Replacement user cannot be the archived member");
      }

      await assertCanRemoveActiveOwner(
        companyId,
        existing.principalType,
        existing.status,
        existing.membershipRole,
        tx,
      );
      await assertAssignableArchiveTarget(companyId, input.reassignment, tx);

      const now = new Date();
      const assignmentPatch = {
        assigneeAgentId: input.reassignment?.assigneeAgentId ?? null,
        assigneeUserId: input.reassignment?.assigneeUserId ?? null,
        updatedAt: now,
      };
      const assignedOpenIssueWhere = and(
        eq(issues.companyId, companyId),
        eq(issues.assigneeUserId, existing.principalId),
        sql`${issues.status} not in ('done', 'cancelled')`,
      );
      const resetInProgress = await tx
        .update(issues)
        .set({
          ...assignmentPatch,
          status: "todo",
          startedAt: null,
          checkoutRunId: null,
          executionRunId: null,
          executionLockedAt: null,
        })
        .where(and(assignedOpenIssueWhere, eq(issues.status, "in_progress")))
        .returning();
      const reassigned = await tx
        .update(issues)
        .set(assignmentPatch)
        .where(and(assignedOpenIssueWhere, ne(issues.status, "in_progress")))
        .returning();

      for (const issue of [...resetInProgress, ...reassigned]) {
        const clear = buildIssueMonitorEligibilityClear(issue);
        if (!clear) continue;
        const cleared = await tx.update(issues).set({ ...clear.patch, updatedAt: new Date() }).where(and(
          eq(issues.id, issue.id),
          issue.monitorNextCheckAt
            ? eq(issues.monitorNextCheckAt, issue.monitorNextCheckAt)
            : sql`${issues.monitorNextCheckAt} is null`,
        )).returning({ id: issues.id });
        // PEN-6571: archiving a member clears every monitor its issues were
        // holding, which nulls their notes. Gated on the CAS matching so a
        // losing write is not reported as a clear.
        if (cleared.length === 0) continue;
        publishes.push(await logIssueMonitorClearedUndeliverable(tx as unknown as Db, {
          companyId: issue.companyId,
          issueId: issue.id,
          identifier: issue.identifier,
          status: issue.status,
          audit: clear.audit,
          source: "access.archive_member",
        }, { deferPublish: true }));
      }

      await tx
        .delete(principalPermissionGrants)
        .where(
          and(
            eq(principalPermissionGrants.companyId, companyId),
            eq(principalPermissionGrants.principalType, existing.principalType),
            eq(principalPermissionGrants.principalId, existing.principalId),
          ),
        );

      const archived = await tx
        .update(companyMemberships)
        .set({
          status: "archived",
          updatedAt: now,
        })
        .where(eq(companyMemberships.id, existing.id))
        .returning(membershipColumns)
        .then((rows) => rows[0] ?? existing);

      return {
        member: archived,
        reassignedIssueCount: resetInProgress.length + reassigned.length,
      };
    });
    for (const publish of publishes) await publish();
    return result;
  }

  async function promoteInstanceAdmin(userId: string) {
    return db.transaction(async (tx) => {
      // The rows company access locks, so its instance-admin check cannot miss this promotion.
      await tx
        .select({ id: companyMemberships.id })
        .from(companyMemberships)
        .where(and(eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, userId)))
        .orderBy(companyMemberships.id)
        .for("update");
      const existing = await tx
        .select()
        .from(instanceUserRoles)
        .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
        .then((rows) => rows[0] ?? null);
      if (existing) return existing;
      // A concurrent promote may win the unique index; DoNothing then returns no row, so read the winner's.
      const inserted = await tx
        .insert(instanceUserRoles)
        .values({
          userId,
          role: "instance_admin",
        })
        .onConflictDoNothing()
        .returning()
        .then((rows) => rows[0]);
      if (inserted) return inserted;
      return tx
        .select()
        .from(instanceUserRoles)
        .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
        .then((rows) => rows[0]!);
    });
  }

  async function demoteInstanceAdmin(userId: string) {
    return db
      .delete(instanceUserRoles)
      .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
      .returning()
      .then((rows) => rows[0] ?? null);
  }

  async function listUserCompanyAccess(userId: string) {
    return db
      .select(membershipColumns)
      .from(companyMemberships)
      .where(and(eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, userId)))
      .orderBy(sql`${companyMemberships.createdAt} desc`);
  }

  async function setUserCompanyAccess(
    userId: string,
    companyIds: string[],
    options: { actorUserId?: string | null } = {},
  ) {
    const target = new Set(companyIds);

    // PEN-6577: see `archiveMember` — logged on `tx`, published after commit.
    const publishes: ActivityPublish[] = [];
    await db.transaction(async (tx) => {
      // Locked so a concurrent archive cannot change a status between this read and the writes below.
      const existing = await tx
        .select(membershipColumns)
        .from(companyMemberships)
        .where(and(eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, userId)))
        .orderBy(companyMemberships.id)
        .for("update");
      const existingByCompany = new Map(existing.map((row) => [row.companyId, row]));
      // Only active access can be deselected; suspended and pending rows are left to member management.
      const toArchive = existing.filter((row) => !target.has(row.companyId) && row.status === "active");
      if (toArchive.length > 0 && options.actorUserId && options.actorUserId === userId) {
        throw conflict("You cannot remove yourself");
      }
      // Read on `tx`: after the row locks, and without taking a second pool connection.
      if (toArchive.length > 0 && (await isInstanceAdmin(userId, tx))) {
        throw conflict("Instance admins cannot be removed from company access");
      }
      const protectedArchives = toArchive.filter((row) => row.membershipRole === "owner" || row.membershipRole === "admin");
      if (protectedArchives.length > 0) {
        throw conflict("Owners and admins cannot be removed from company access");
      }
      const activeOwnerArchives = toArchive.filter(
        (row) => row.status === "active" && row.membershipRole === "owner",
      );
      if (activeOwnerArchives.length > 0) {
        const activeOwnerRows = await tx
          .select({ companyId: companyMemberships.companyId, id: companyMemberships.id })
          .from(companyMemberships)
          .where(
            and(
              eq(companyMemberships.principalType, "user"),
              eq(companyMemberships.status, "active"),
              eq(companyMemberships.membershipRole, "owner"),
              inArray(companyMemberships.companyId, activeOwnerArchives.map((row) => row.companyId)),
            ),
          );
        for (const row of activeOwnerArchives) {
          const remainingOwners =
            activeOwnerRows.filter((owner) => owner.companyId === row.companyId).length - 1;
          if (remainingOwners <= 0) {
            throw conflict("Cannot remove the last active owner");
          }
        }
      }
      const archivedCompanyIds = toArchive.map((row) => row.companyId);
      const assignedIssues = archivedCompanyIds.length > 0
        ? await tx
            .select()
            .from(issues)
            .where(
              and(
                eq(issues.assigneeUserId, userId),
                isNotNull(issues.monitorNextCheckAt),
                sql`${issues.status} not in ('done', 'cancelled')`,
                inArray(issues.companyId, archivedCompanyIds),
              ),
            )
        : [];
      for (const issue of assignedIssues) {
        const clear = buildIssueMonitorEligibilityClear(issue);
        if (!clear) continue;
        const cleared = await tx.update(issues).set({ ...clear.patch, updatedAt: new Date() }).where(and(
          eq(issues.id, issue.id),
          eq(issues.assigneeUserId, userId),
          issue.monitorNextCheckAt
            ? eq(issues.monitorNextCheckAt, issue.monitorNextCheckAt)
            : sql`${issues.monitorNextCheckAt} is null`,
        )).returning({ id: issues.id });
        // PEN-6571: as above — revoking a user's company access clears the
        // monitors on the issues they held, destroying the notes with them.
        if (cleared.length === 0) continue;
        publishes.push(await logIssueMonitorClearedUndeliverable(tx as unknown as Db, {
          companyId: issue.companyId,
          issueId: issue.id,
          identifier: issue.identifier,
          status: issue.status,
          audit: clear.audit,
          source: "access.set_user_company_access",
        }, { deferPublish: true }));
      }
      if (toArchive.length > 0) {
        await tx
          .update(companyMemberships)
          .set({ status: "archived", updatedAt: new Date() })
          .where(inArray(companyMemberships.id, toArchive.map((row) => row.id)));
        await tx
          .delete(principalPermissionGrants)
          .where(
            and(
              eq(principalPermissionGrants.principalType, "user"),
              eq(principalPermissionGrants.principalId, userId),
              inArray(principalPermissionGrants.companyId, toArchive.map((row) => row.companyId)),
            ),
          );
      }

      for (const companyId of target) {
        let existingMembership = existingByCompany.get(companyId);
        let membershipRole = existingMembership?.membershipRole ?? "operator";
        if (!existingMembership) {
          const inserted = await tx
            .insert(companyMemberships)
            .values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole })
            .onConflictDoNothing()
            .returning({ id: companyMemberships.id });
          if (inserted.length === 0) {
            // Another writer added it after the locked read: treat it as an existing row, not a new one.
            existingMembership = await tx
              .select(membershipColumns)
              .from(companyMemberships)
              .where(and(
                eq(companyMemberships.companyId, companyId),
                eq(companyMemberships.principalType, "user"),
                eq(companyMemberships.principalId, userId),
              ))
              .for("update")
              .then((rows) => rows[0]);
            membershipRole = existingMembership?.membershipRole ?? "operator";
          }
        }
        if (existingMembership?.status === "active") continue;
        if (existingMembership) {
          await tx
            .update(companyMemberships)
            .set({ status: "active", membershipRole, updatedAt: new Date() })
            .where(eq(companyMemberships.id, existingMembership.id));
        }
        // Restoring a suspended or pending member keeps the grants as they were narrowed.
        if (existingMembership && existingMembership.status !== "archived") continue;
        await ensureHumanRoleDefaultGrants(tx as unknown as Db, {
          companyId,
          principalId: userId,
          membershipRole,
          grantedByUserId: options.actorUserId ?? null,
        });
      }
    });
    for (const publish of publishes) await publish();

    return listUserCompanyAccess(userId);
  }

  async function ensureMembership(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
    membershipRole: string | null = "member",
    status: "pending" | "active" | "suspended" = "active",
  ) {
    const existing = await getMembership(companyId, principalType, principalId);
    if (existing) {
      if (existing.status !== status || existing.membershipRole !== membershipRole) {
        const updated = await db
          .update(companyMemberships)
          .set({ status, membershipRole, updatedAt: new Date() })
          // This upsert never changes a suspended user; the check is in the write so it cannot race.
          .where(
            and(
              eq(companyMemberships.id, existing.id),
              principalType === "user" ? ne(companyMemberships.status, "suspended") : undefined,
            ),
          )
          .returning(membershipColumns)
          .then((rows) => rows[0] ?? null);
        if (!updated) throw conflict("Member is suspended");
        return updated;
      }
      return existing;
    }

    return db
      .insert(companyMemberships)
      .values({
        companyId,
        principalType,
        principalId,
        status,
        membershipRole,
      })
      .returning(membershipColumns)
      .then((rows) => rows[0]);
  }

  async function setPrincipalGrants(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
    grants: GrantInput[],
    grantedByUserId: string | null,
  ) {
    await db.transaction(async (tx) => {
      if (grants.length > 0) {
        // Lock like setMemberPermissions so an archive cannot land between a caller's check and this write.
        const member = await tx
          .select({ status: companyMemberships.status })
          .from(companyMemberships)
          .where(
            and(
              eq(companyMemberships.companyId, companyId),
              eq(companyMemberships.principalType, principalType),
              eq(companyMemberships.principalId, principalId),
            ),
          )
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (member) assertCanHoldGrants(member.status, grants);
      }
      await lockPrincipalGrants(tx, companyId, principalType, principalId);
      await tx
        .delete(principalPermissionGrants)
        .where(
          and(
            eq(principalPermissionGrants.companyId, companyId),
            eq(principalPermissionGrants.principalType, principalType),
            eq(principalPermissionGrants.principalId, principalId),
          ),
        );
      if (grants.length === 0) return;
      await tx.insert(principalPermissionGrants).values(
        grants.map((grant) => ({
          companyId,
          principalType,
          principalId,
          permissionKey: grant.permissionKey,
          scope: grant.scope ?? null,
          grantedByUserId,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
      );
    });
  }

  async function copyActiveUserMemberships(sourceCompanyId: string, targetCompanyId: string) {
    const sourceMemberships = await listActiveUserMemberships(sourceCompanyId);
    for (const membership of sourceMemberships) {
      await ensureMembership(
        targetCompanyId,
        "user",
        membership.principalId,
        membership.membershipRole,
        "active",
      );
      await ensureHumanRoleDefaultGrants(db, {
        companyId: targetCompanyId,
        principalId: membership.principalId,
        membershipRole: membership.membershipRole,
        grantedByUserId: null,
      });
    }
    return sourceMemberships;
  }

  async function ensureRoleDefaultGrants(
    companyId: string,
    principalId: string,
    membershipRole: string | null | undefined,
    grantedByUserId: string | null,
  ) {
    return ensureHumanRoleDefaultGrants(db, {
      companyId,
      principalId,
      membershipRole,
      grantedByUserId,
    });
  }

  async function listPrincipalGrants(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
  ) {
    return db
      .select(principalGrantColumns)
      .from(principalPermissionGrants)
      .where(
        and(
          eq(principalPermissionGrants.companyId, companyId),
          eq(principalPermissionGrants.principalType, principalType),
          eq(principalPermissionGrants.principalId, principalId),
        ),
      )
      .orderBy(principalPermissionGrants.permissionKey);
  }

  async function updatePrincipalGrant(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
    input: GrantInput & { operation: "add" | "remove" },
    grantedByUserId: string | null,
    activity: LogActivityInput,
  ) {
    return db.transaction(async (tx) => {
      if (input.operation === "add" && principalType === "agent") {
        const activeMembership = await tx
          .select({ id: companyMemberships.id })
          .from(companyMemberships)
          .where(
            and(
              eq(companyMemberships.companyId, companyId),
              eq(companyMemberships.principalType, "agent"),
              eq(companyMemberships.principalId, principalId),
              eq(companyMemberships.status, "active"),
            ),
          )
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (!activeMembership) throw notFound("Active agent membership not found");
      }

      let changed = false;
      if (input.operation === "remove") {
        const removed = await tx
          .delete(principalPermissionGrants)
          .where(
            and(
              eq(principalPermissionGrants.companyId, companyId),
              eq(principalPermissionGrants.principalType, principalType),
              eq(principalPermissionGrants.principalId, principalId),
              eq(principalPermissionGrants.permissionKey, input.permissionKey),
            ),
          )
          .returning({ id: principalPermissionGrants.id });
        changed = removed.length > 0;
      } else {
        const added = await tx
          .insert(principalPermissionGrants)
          .values({
            companyId,
            principalType,
            principalId,
            permissionKey: input.permissionKey,
            scope: input.scope ?? null,
            grantedByUserId,
          })
          .onConflictDoNothing({
            target: [
              principalPermissionGrants.companyId,
              principalPermissionGrants.principalType,
              principalPermissionGrants.principalId,
              principalPermissionGrants.permissionKey,
            ],
          })
          .returning({ id: principalPermissionGrants.id });
        changed = added.length > 0;
      }

      await logActivity(tx as unknown as Db, {
        ...activity,
        details: {
          ...activity.details,
          changed,
        },
      });

      const grants = await tx
        .select(principalGrantColumns)
        .from(principalPermissionGrants)
        .where(
          and(
            eq(principalPermissionGrants.companyId, companyId),
            eq(principalPermissionGrants.principalType, principalType),
            eq(principalPermissionGrants.principalId, principalId),
          ),
        )
        .orderBy(principalPermissionGrants.permissionKey);
      return { changed, grants };
    });
  }

  async function setPrincipalPermission(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
    permissionKey: PermissionKey,
    enabled: boolean,
    grantedByUserId: string | null,
    scope: Record<string, unknown> | null = null,
  ) {
    if (!enabled) {
      await db
        .delete(principalPermissionGrants)
        .where(
          and(
            eq(principalPermissionGrants.companyId, companyId),
            eq(principalPermissionGrants.principalType, principalType),
            eq(principalPermissionGrants.principalId, principalId),
            eq(principalPermissionGrants.permissionKey, permissionKey),
          ),
        );
      return;
    }

    await ensureMembership(companyId, principalType, principalId, "member", "active");

    // Existence check only — this reads nothing but the id it updates by, so
    // it does not need (and should not inherit) the whole-row projection.
    const existing = await db
      .select({ id: principalPermissionGrants.id })
      .from(principalPermissionGrants)
      .where(
        and(
          eq(principalPermissionGrants.companyId, companyId),
          eq(principalPermissionGrants.principalType, principalType),
          eq(principalPermissionGrants.principalId, principalId),
          eq(principalPermissionGrants.permissionKey, permissionKey),
        ),
      )
      .then((rows) => rows[0] ?? null);

    if (existing) {
      await db
        .update(principalPermissionGrants)
        .set({
          scope,
          grantedByUserId,
          updatedAt: new Date(),
        })
        .where(eq(principalPermissionGrants.id, existing.id));
      return;
    }

    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType,
      principalId,
      permissionKey,
      scope,
      grantedByUserId,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  async function updateMember(
    companyId: string,
    memberId: string,
    data: {
      membershipRole?: string | null;
      status?: "pending" | "active" | "suspended";
    },
    grantedByUserId: string | null = null,
    // Runs inside the row lock before default grants are written; throwing rolls the update back.
    onRoleDefaultGrants?: (seed: { restored: boolean; permissionKeys: PermissionKey[] }) => void,
  ) {
    return db.transaction(async (tx) => {
      await tx.execute(sql`
        select ${companyMemberships.id}
        from ${companyMemberships}
        where ${companyMemberships.companyId} = ${companyId}
          and ${companyMemberships.principalType} = 'user'
          and ${companyMemberships.status} = 'active'
          and ${companyMemberships.membershipRole} = 'owner'
        for update
      `);

      const existing = await tx
        .select(membershipColumns)
        .from(companyMemberships)
        .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.id, memberId)))
        .for("update")
        .then((rows) => rows[0] ?? null);
      if (!existing) return null;

      const nextMembershipRole =
        data.membershipRole !== undefined ? data.membershipRole : existing.membershipRole;
      const nextStatus = data.status ?? existing.status;

      if (
        existing.principalType === "user" &&
        existing.status === "active" &&
        existing.membershipRole === "owner" &&
        (nextStatus !== "active" || nextMembershipRole !== "owner")
      ) {
        const activeOwnerCount = await tx
          .select({ id: companyMemberships.id })
          .from(companyMemberships)
          .where(
            and(
              eq(companyMemberships.companyId, companyId),
              eq(companyMemberships.principalType, "user"),
              eq(companyMemberships.status, "active"),
              eq(companyMemberships.membershipRole, "owner"),
            ),
          )
          .then((rows) => rows.length);
        if (activeOwnerCount <= 1) {
          throw conflict("Cannot remove the last active owner");
        }
      }

      if (existing.principalType === "user") {
        await removeLostHumanRoleDefaultGrants(tx, {
          companyId,
          principalId: existing.principalId,
          previousRole: existing.membershipRole,
          nextRole: nextMembershipRole,
        });
      }

      const updated = await tx
        .update(companyMemberships)
        .set({
          membershipRole: nextMembershipRole,
          status: nextStatus,
          updatedAt: new Date(),
        })
        .where(eq(companyMemberships.id, existing.id))
        .returning(membershipColumns)
        .then((rows) => rows[0] ?? existing);

      // Archiving deletes grants and a new role has its own defaults, so seed on either.
      // Roles are compared normalized because the member list reports a stored `member` as `operator`.
      const assignedNewRole =
        nextMembershipRole !== null &&
        (existing.membershipRole === null ||
          normalizeHumanRole(nextMembershipRole) !== normalizeHumanRole(existing.membershipRole));
      if (
        existing.principalType === "user" &&
        nextStatus !== "archived" &&
        (existing.status === "archived" || assignedNewRole)
      ) {
        onRoleDefaultGrants?.({
          restored: existing.status === "archived",
          permissionKeys: grantsForHumanRole(normalizeHumanRole(nextMembershipRole, "operator"))
            .map((grant) => grant.permissionKey),
        });
        await ensureHumanRoleDefaultGrants(tx as unknown as Db, {
          companyId,
          principalId: existing.principalId,
          membershipRole: nextMembershipRole,
          grantedByUserId,
        });
      }

      return updated;
    });
  }

  return {
    isInstanceAdmin,
    decide,
    canUser,
    hasPermission,
    getMembership,
    getMemberById,
    ensureMembership,
    listMembers,
    listActiveUserMemberships,
    copyActiveUserMemberships,
    ensureRoleDefaultGrants,
    archiveMember,
    setMemberPermissions,
    updateMemberAndPermissions,
    promoteInstanceAdmin,
    demoteInstanceAdmin,
    listUserCompanyAccess,
    setUserCompanyAccess,
    setPrincipalGrants,
    listPrincipalGrants,
    updatePrincipalGrant,
    setPrincipalPermission,
    updateMember,
  };
}
