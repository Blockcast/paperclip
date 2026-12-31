import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentRuntimeState } from "@paperclipai/db";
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
  input: { agentId: string; from: string; to: string },
) {
  await db
    .update(agentRuntimeState)
    .set({
      sessionId: null,
      stateJson: {},
      lastRunStatus: null,
      lastError: null,
      adapterType: input.to,
      updatedAt: new Date(),
    })
    .where(eq(agentRuntimeState.agentId, input.agentId));

  if (!EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET.has(input.from)) return;
  try {
    await heartbeat.cancelExternalRuntimeReservationHoldersForAgent(
      input.agentId,
      `Cancelled because the agent's adapter type changed from ${input.from} to ${input.to}`,
    );
  } catch (error) {
    // Non-fatal: the adapter change already committed; the reaper and alert expose stranded state.
    logger.warn(
      { err: error, agentId: input.agentId, from: input.from, to: input.to },
      "adapter-type change: reservation-holder teardown failed",
    );
  }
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
  input: { agentId: string; to: string; fromHint: string },
) {
  const [row] = await db
    .select({ adapterType: agentRuntimeState.adapterType })
    .from(agentRuntimeState)
    .where(eq(agentRuntimeState.agentId, input.agentId));
  const from = row?.adapterType ?? input.fromHint;
  if (from === input.to) return;
  await cleanupAfterAdapterTypeChange(db, heartbeat, { agentId: input.agentId, from, to: input.to });
}
