import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueThreadInteractions } from "@paperclipai/db";

// BLO-67760: the accepted plan cards voided by a standing rejection, or null while an approval stands.
// A rejection stands when it was resolved after, on a card created after, every accepted plan card.
export async function findStandingPlanRejection(db: Db, companyId: string, issueId: string) {
  const cards = await db
    .select({
      id: issueThreadInteractions.id,
      status: issueThreadInteractions.status,
      createdAt: issueThreadInteractions.createdAt,
      resolvedAt: issueThreadInteractions.resolvedAt,
    })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.companyId, companyId),
        eq(issueThreadInteractions.issueId, issueId),
        eq(issueThreadInteractions.kind, "request_confirmation"),
        inArray(issueThreadInteractions.status, ["accepted", "rejected"]),
        sql`${issueThreadInteractions.payload} -> 'target' ->> 'type' = 'issue_document'`,
        sql`${issueThreadInteractions.payload} -> 'target' ->> 'key' = 'plan'`,
        sql`${issueThreadInteractions.payload} -> 'target' ->> 'issueId' = ${issueId}`,
      ),
    );
  const accepted = cards.filter((card) => card.status === "accepted");
  const stands = cards.some(
    (rejected) =>
      rejected.status === "rejected" &&
      accepted.every(
        (card) =>
          rejected.createdAt > card.createdAt &&
          (rejected.resolvedAt ?? rejected.createdAt) > (card.resolvedAt ?? card.createdAt),
      ),
  );
  return stands ? new Set(accepted.map((card) => card.id)) : null;
}
