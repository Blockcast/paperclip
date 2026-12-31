import { and, eq, ne } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, agentRuntimeState } from "@paperclipai/db";
import { EXTERNAL_LIFECYCLE_ADAPTER_TYPES } from "@paperclipai/shared/validators/agent";
import { logger } from "../middleware/logger.js";

const EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET = new Set<string>(EXTERNAL_LIFECYCLE_ADAPTER_TYPES);

/**
 * Cleanup owed after an agent's adapter type changed. Shared by `PATCH /agents/:id` and the
 * invite re-accept rewrite, so no path that moves an agent between adapters skips it.
 *
 * Sessions are not portable across adapters, so the runtime session is cleared. An in-flight run's
 * external-runtime reservation is not portable either: it keeps holding the agent's slot and stalls
 * every launch (BLO-28865). Cancel the reservation holders, keyed on the PREVIOUS adapter type.
 */
export async function cleanupAfterAdapterTypeChange(
  db: Db,
  heartbeat: { cancelExternalRuntimeReservationHoldersForAgent: (agentId: string, reason: string) => Promise<unknown> },
  callerInput: { agentId: string; from: string; to: string },
) {
  // The marker, not the caller's `from`, names the adapter whose cleanup is still owed: after a failed
  // A->B cancel the marker stays A, so a later B->C PATCH must clean up (and guard on) A, not B.
  const [marker] = await db
    .select({ adapterType: agentRuntimeState.adapterType })
    .from(agentRuntimeState)
    .where(eq(agentRuntimeState.agentId, callerInput.agentId));
  const input = { ...callerInput, from: marker?.adapterType ?? callerInput.from };
  await db
    .update(agentRuntimeState)
    .set({
      sessionId: null,
      stateJson: {},
      lastRunStatus: null,
      lastError: null,
      updatedAt: new Date(),
    })
    .where(eq(agentRuntimeState.agentId, input.agentId));

  // Either side counts: the marker can lag the agent's real adapter (e.g. a config-revision rollback skips this cleanup).
  if (EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET.has(input.from) || EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET.has(callerInput.from)) {
    try {
      await heartbeat.cancelExternalRuntimeReservationHoldersForAgent(
        input.agentId,
        input.from === input.to
          ? `Cancelled because the agent's adapter type was reverted to ${input.to} before an earlier cleanup finished`
          : `Cancelled because the agent's adapter type changed from ${input.from} to ${input.to}`,
      );
    } catch (error) {
      // Non-fatal, but leave the marker (adapterType) on `from` so cleanupIfAdapterTypeChangeOwed retries the cancel.
      logger.warn(
        { err: error, agentId: input.agentId, from: input.from, to: input.to },
        "adapter-type change: reservation-holder teardown failed",
      );
      // No runtime row (PATCH path never inserts one): the updates below would match nothing, so write the marker.
      const [owner] = await db.select({ companyId: agents.companyId }).from(agents).where(eq(agents.id, input.agentId));
      if (owner) {
        await db
          .insert(agentRuntimeState)
          .values({ agentId: input.agentId, companyId: owner.companyId, adapterType: callerInput.from })
          .onConflictDoNothing();
      }
      // The cancel was triggered by the caller's external `from` while the marker is not external: record that
      // type, or the retry would read the non-external marker, skip the cancel and strand the holder.
      if (!EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET.has(input.from)) {
        await db
          .update(agentRuntimeState)
          .set({ adapterType: callerInput.from, updatedAt: new Date() })
          .where(and(eq(agentRuntimeState.agentId, input.agentId), eq(agentRuntimeState.adapterType, input.from)));
      }
      return;
    }
  }

  // The marker moves last: it is what records that the cleanup above is no longer owed.
  const moved = await db
    .update(agentRuntimeState)
    .set({ adapterType: input.to, updatedAt: new Date() })
    // Guarded on `from`: a slow A->B cleanup must not overwrite a concurrent B->C change.
    .where(and(eq(agentRuntimeState.agentId, input.agentId), eq(agentRuntimeState.adapterType, input.from)))
    .returning({ agentId: agentRuntimeState.agentId });
  if (moved.length > 0) return;
  // Zero rows: a concurrent change moved the marker. If the agent is on `to` the marker must still end there
  // (this cleanup already ran), otherwise the other change owns it. Not atomic with the read; the next PATCH re-checks.
  const [agent] = await db.select({ adapterType: agents.adapterType }).from(agents).where(eq(agents.id, input.agentId));
  if (agent?.adapterType !== input.to) return;
  await db
    .update(agentRuntimeState)
    .set({ adapterType: input.to, updatedAt: new Date() })
    .where(and(eq(agentRuntimeState.agentId, input.agentId), ne(agentRuntimeState.adapterType, input.to)));
}

/**
 * Re-runs the cleanup when the stored runtime state still names another adapter than the agent has.
 * The cleanup runs after the agent update commits, so a failure in between leaves the new adapter type
 * with the old session; a retry then sees no type change. The runtime row's adapterType is the marker:
 * the cleanup is what moves it to `to`. `fromHint` covers an agent with no runtime row yet.
 */
export async function cleanupIfAdapterTypeChangeOwed(
  db: Db,
  heartbeat: Parameters<typeof cleanupAfterAdapterTypeChange>[1],
  input: { agentId: string; companyId: string; to: string; fromHint: string },
) {
  const [row] = await db
    .select({ adapterType: agentRuntimeState.adapterType })
    .from(agentRuntimeState)
    .where(eq(agentRuntimeState.agentId, input.agentId));
  const from = row?.adapterType ?? input.fromHint;
  if (from === input.to) return;
  // No runtime row: write the marker first, or a failed cleanup leaves nothing for the retry to see.
  if (!row) {
    await db
      .insert(agentRuntimeState)
      .values({ agentId: input.agentId, companyId: input.companyId, adapterType: from })
      .onConflictDoNothing();
  }
  await cleanupAfterAdapterTypeChange(db, heartbeat, { agentId: input.agentId, from, to: input.to });
}
