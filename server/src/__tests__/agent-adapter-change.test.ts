import { describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { cleanupAfterAdapterTypeChange, cleanupIfAdapterTypeChangeOwed } from "../services/agent-adapter-change.js";

function fakeDb(runtimeAdapterType: string | null) {
  const wheres: unknown[] = [];
  const set = vi.fn(() => ({ where: vi.fn(async (w: unknown) => void wheres.push(w)) }));
  const values = vi.fn(() => ({ onConflictDoNothing: vi.fn(async () => undefined) }));
  const db = {
    insert: () => ({ values }),
    select: () => ({ from: () => ({ where: async () => (runtimeAdapterType ? [{ adapterType: runtimeAdapterType }] : []) }) }),
    update: () => ({ set }),
  };
  return { db: db as never, set, values, wheres };
}
const heartbeat = () => ({ cancelExternalRuntimeReservationHoldersForAgent: vi.fn(async () => undefined) });

describe("cleanupIfAdapterTypeChangeOwed", () => {
  it("reruns the cleanup when the stored runtime state still names the old adapter (retry after a failed cleanup)", async () => {
    const { db, set } = fakeDb("process");
    await cleanupIfAdapterTypeChangeOwed(db, heartbeat(), { agentId: "a", companyId: "c", to: "openclaw_gateway", fromHint: "openclaw_gateway" });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null }));
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ adapterType: "openclaw_gateway" }));
  });

  it("leaves the marker on the old adapter when the reservation-holder cancel fails, then advances it on retry", async () => {
    const { db, set } = fakeDb("claude_k8s");
    const cancel = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
    const input = { agentId: "a", companyId: "c", to: "process", fromHint: "claude_k8s" };
    await cleanupIfAdapterTypeChangeOwed(db, { cancelExternalRuntimeReservationHoldersForAgent: cancel }, input);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ adapterType: "process" }));
    await cleanupIfAdapterTypeChangeOwed(db, { cancelExternalRuntimeReservationHoldersForAgent: cancel }, input);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ adapterType: "process" }));
  });

  it("does nothing when the stored runtime state already matches", async () => {
    const { db, set } = fakeDb("openclaw_gateway");
    await cleanupIfAdapterTypeChangeOwed(db, heartbeat(), { agentId: "a", companyId: "c", to: "openclaw_gateway", fromHint: "process" });
    expect(set).not.toHaveBeenCalled();
  });

  it("falls back to the hint when the agent has no runtime row", async () => {
    const { db, set } = fakeDb(null);
    await cleanupIfAdapterTypeChangeOwed(db, heartbeat(), { agentId: "a", companyId: "c", to: "openclaw_gateway", fromHint: "process" });
    expect(set).toHaveBeenCalled();
  });

  it("writes the marker row before cleanup when there is no runtime row, so a retry after a failed cleanup still sees the change", async () => {
    const { db, values } = fakeDb(null);
    await cleanupIfAdapterTypeChangeOwed(db, heartbeat(), { agentId: "a", companyId: "c", to: "openclaw_gateway", fromHint: "process" });
    expect(values).toHaveBeenCalledWith({ agentId: "a", companyId: "c", adapterType: "process" });
  });

  it("guards the marker write on the old adapter, so a stale cleanup cannot overwrite a concurrent change", async () => {
    const { db, wheres } = fakeDb("claude_k8s");
    await cleanupIfAdapterTypeChangeOwed(db, heartbeat(), { agentId: "a", companyId: "c", to: "process", fromHint: "claude_k8s" });
    const marker = new PgDialect().sqlToQuery(wheres[wheres.length - 1] as never);
    expect(marker.params).toEqual(["a", "claude_k8s"]);
  });

  it("uses the stored marker, not the caller's from, so a PATCH after a failed cleanup still moves the marker", async () => {
    const { db, set, wheres } = fakeDb("claude_k8s");
    const cancel = vi.fn(async () => undefined);
    await cleanupAfterAdapterTypeChange(db, { cancelExternalRuntimeReservationHoldersForAgent: cancel }, { agentId: "a", from: "process", to: "http" });
    expect(cancel).toHaveBeenCalledWith("a", expect.stringContaining("from claude_k8s to http"));
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ adapterType: "http" }));
    const marker = new PgDialect().sqlToQuery(wheres[wheres.length - 1] as never);
    expect(marker.params).toEqual(["a", "claude_k8s"]);
  });

  it("still cancels reservation holders when the marker is non-external but the caller's from is external", async () => {
    const { db, set } = fakeDb("process");
    const cancel = vi.fn(async () => undefined);
    await cleanupAfterAdapterTypeChange(db, { cancelExternalRuntimeReservationHoldersForAgent: cancel }, { agentId: "a", from: "claude_k8s", to: "http" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ adapterType: "http" }));
  });
});
