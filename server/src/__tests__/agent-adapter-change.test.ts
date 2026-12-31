import { describe, expect, it, vi } from "vitest";
import { cleanupIfAdapterTypeChangeOwed } from "../services/agent-adapter-change.js";

function fakeDb(runtimeAdapterType: string | null) {
  const set = vi.fn(() => ({ where: vi.fn(async () => undefined) }));
  const db = {
    select: () => ({ from: () => ({ where: async () => (runtimeAdapterType ? [{ adapterType: runtimeAdapterType }] : []) }) }),
    update: () => ({ set }),
  };
  return { db: db as never, set };
}
const heartbeat = () => ({ cancelExternalRuntimeReservationHoldersForAgent: vi.fn(async () => undefined) });

describe("cleanupIfAdapterTypeChangeOwed", () => {
  it("reruns the cleanup when the stored runtime state still names the old adapter (retry after a failed cleanup)", async () => {
    const { db, set } = fakeDb("process");
    await cleanupIfAdapterTypeChangeOwed(db, heartbeat(), { agentId: "a", to: "openclaw_gateway", fromHint: "openclaw_gateway" });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null, adapterType: "openclaw_gateway" }));
  });

  it("does nothing when the stored runtime state already matches", async () => {
    const { db, set } = fakeDb("openclaw_gateway");
    await cleanupIfAdapterTypeChangeOwed(db, heartbeat(), { agentId: "a", to: "openclaw_gateway", fromHint: "process" });
    expect(set).not.toHaveBeenCalled();
  });

  it("falls back to the hint when the agent has no runtime row", async () => {
    const { db, set } = fakeDb(null);
    await cleanupIfAdapterTypeChangeOwed(db, heartbeat(), { agentId: "a", to: "openclaw_gateway", fromHint: "process" });
    expect(set).toHaveBeenCalled();
  });
});
