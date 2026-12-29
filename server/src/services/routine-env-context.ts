import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { routineRevisions, routineRuns, routines } from "@paperclipai/db";
import { isPluginOperationIssueOriginKind, isUuidLike, type RoutineRevisionSnapshotV1 } from "@paperclipai/shared";

export async function resolveRoutineEnvForExecutionIssue(
  companyId: string,
  issueContext: { id: string; originKind: string | null; originId: string | null; originRunId: string | null } | null,
  queryDb: Pick<Db, "select">,
) {
  if (
    !issueContext ||
    (issueContext.originKind !== "routine_execution" && !isPluginOperationIssueOriginKind(issueContext.originKind)) ||
    !issueContext.originId
  ) {
    return { routineId: null, env: null, responsibleUserId: null };
  }
  // origin ids are free text (plugin-written for plugin_operation); uuid columns would throw on non-uuid input.
  if (!isUuidLike(issueContext.originId) || (issueContext.originRunId && !isUuidLike(issueContext.originRunId))) {
    return { routineId: null, env: null, responsibleUserId: null };
  }
  const requireLinkedRun = issueContext.originKind !== "routine_execution";

  const routineRun = issueContext.originRunId
    ? await queryDb
        .select({
          routineRevisionId: routineRuns.routineRevisionId,
          responsibleUserId: routineRuns.responsibleUserId,
        })
        .from(routineRuns)
        .where(
          and(
            eq(routineRuns.id, issueContext.originRunId),
            eq(routineRuns.companyId, companyId),
            eq(routineRuns.routineId, issueContext.originId),
            ...(requireLinkedRun ? [eq(routineRuns.linkedIssueId, issueContext.id)] : []),
          ),
        )
        .then((rows) => rows[0] ?? null)
    : null;
  // Plugin-written originId must not grant another routine's env: only a run linked to this issue counts.
  if (requireLinkedRun && !routineRun) {
    return { routineId: null, env: null, responsibleUserId: null };
  }

  if (routineRun?.routineRevisionId) {
    const revision = await queryDb
      .select({
        snapshot: routineRevisions.snapshot,
        responsibleUserId: routineRevisions.responsibleUserId,
      })
      .from(routineRevisions)
      .where(
        and(
          eq(routineRevisions.id, routineRun.routineRevisionId),
          eq(routineRevisions.companyId, companyId),
          eq(routineRevisions.routineId, issueContext.originId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    const snapshot = revision?.snapshot as RoutineRevisionSnapshotV1 | undefined;
    if (snapshot?.version === 1) {
      return {
        routineId: issueContext.originId,
        env: snapshot.routine.env ?? null,
        responsibleUserId: revision?.responsibleUserId ?? snapshot.routine.responsibleUserId ?? null,
      };
    }
  }

  const routine = await queryDb
    .select({ env: routines.env, responsibleUserId: routines.responsibleUserId })
    .from(routines)
    .where(and(eq(routines.id, issueContext.originId), eq(routines.companyId, companyId)))
    .then((rows) => rows[0] ?? null);
  return {
    routineId: issueContext.originId,
    env: routine?.env ?? null,
    responsibleUserId: routineRun?.responsibleUserId ?? routine?.responsibleUserId ?? null,
  };
}
