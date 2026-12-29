import { describe, expect, it } from "vitest";
import { resolveRoutineEnvForExecutionIssue } from "../services/routine-env-context.js";

const ROUTINE_ID = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "22222222-2222-4222-8222-222222222222";
const NONE = { routineId: null, env: null, responsibleUserId: null };

// Fake db: each select() consumes the next queued row-set; counts how many queries ran.
function fakeDb(...results: unknown[][]) {
  let calls = 0;
  const db = {
    select: () => {
      const rows = results[calls++] ?? [];
      const chain: any = { from: () => chain, where: () => chain, then: (f: (r: unknown[]) => unknown) => Promise.resolve(rows).then(f) };
      return chain;
    },
  };
  return { db: db as any, calls: () => calls };
}

const issue = (over: Record<string, string | null>) => ({
  id: "issue-1",
  originKind: "plugin:acme:operation",
  originId: ROUTINE_ID,
  originRunId: RUN_ID,
  ...over,
});

describe("resolveRoutineEnvForExecutionIssue (BLO-68653)", () => {
  it("returns null env without querying for a non-uuid originId", async () => {
    const { db, calls } = fakeDb();
    expect(await resolveRoutineEnvForExecutionIssue("c", issue({ originId: "not-a-uuid" }), db)).toEqual(NONE);
    expect(calls()).toBe(0);
  });

  it("returns null env without querying for a non-uuid originRunId", async () => {
    const { db, calls } = fakeDb();
    expect(await resolveRoutineEnvForExecutionIssue("c", issue({ originRunId: "nope" }), db)).toEqual(NONE);
    expect(calls()).toBe(0);
  });

  it("does not fall back to the bare routine for a plugin issue whose run is not linked to it", async () => {
    const { db, calls } = fakeDb([]); // linked-run lookup finds nothing
    expect(await resolveRoutineEnvForExecutionIssue("c", issue({}), db)).toEqual(NONE);
    expect(calls()).toBe(1); // routines table never read
  });

  it("does not fall back to the bare routine for a plugin issue with no originRunId", async () => {
    const { db, calls } = fakeDb();
    expect(await resolveRoutineEnvForExecutionIssue("c", issue({ originRunId: null }), db)).toEqual(NONE);
    expect(calls()).toBe(0);
  });

  it("resolves env for a plugin issue whose run links back to it", async () => {
    const { db } = fakeDb([{ routineRevisionId: null, responsibleUserId: "u1" }], [{ env: { A: "b" }, responsibleUserId: null }]);
    expect(await resolveRoutineEnvForExecutionIssue("c", issue({}), db)).toEqual({
      routineId: ROUTINE_ID,
      env: { A: "b" },
      responsibleUserId: "u1",
    });
  });

  it("keeps the routine_execution fallback to the routine row when there is no run", async () => {
    const { db } = fakeDb([{ env: { A: "b" }, responsibleUserId: null }]);
    const r = await resolveRoutineEnvForExecutionIssue("c", issue({ originKind: "routine_execution", originRunId: null }), db);
    expect(r.env).toEqual({ A: "b" });
  });
});
