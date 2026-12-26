/**
 * BLO-66882: migration 0284's partial index must back the routine fire-gap
 * gauge's "oldest unfinished fire" probe. A routine with nothing unfinished has
 * no row to stop at, so without the index the probe reads every later run.
 *
 * The probe below mirrors the correlated subquery in
 * server/src/services/routine-fire-gap-metrics.ts BY HAND, including the
 * LITERAL statuses. The bound's resume term, which reads only routine_revisions,
 * is left out. Re-check that file when this one changes.
 */
import { afterEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const ROUTINE_ID = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => Promise<void>> = [];
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
}, 60_000);

describeEmbeddedPostgres("routine_runs unfinished partial index (migration 0284)", () => {
  it("answers the gauge's unfinished-fire probe from the index when nothing is unfinished", async () => {
    const database = await startEmbeddedPostgresTestDatabase("paperclip-routine-runs-unfinished-plan-");
    cleanups.push(database.cleanup);
    const sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    cleanups.push(async () => sql.end());

    // The worst case: years of runs, none of them unfinished.
    await sql.unsafe(`
      SET session_replication_role = replica;
      INSERT INTO routine_runs (company_id, routine_id, source, status, created_at, completed_at)
      SELECT '${COMPANY_ID}', '${ROUTINE_ID}', 'schedule',
             CASE WHEN g % 3 = 0 THEN 'completed' WHEN g % 3 = 1 THEN 'skipped' ELSE 'coalesced' END,
             now() - (g || ' hours')::interval,
             now() - (g || ' hours')::interval
      FROM generate_series(1, 30000) AS g;
      SET session_replication_role = origin;
      ANALYZE routine_runs;
    `);

    const plan = (await sql.unsafe<{ "QUERY PLAN": string }[]>(`
      EXPLAIN SELECT created_at FROM routine_runs
       WHERE company_id = '${COMPANY_ID}' AND routine_id = '${ROUTINE_ID}'
         AND status NOT IN ('skipped', 'coalesced', 'completed')
         AND created_at > coalesce(greatest((
           SELECT max(done.created_at) FROM (
             SELECT created_at FROM routine_runs
              WHERE routine_id = '${ROUTINE_ID}' AND status = 'completed'
              ORDER BY completed_at DESC
              LIMIT 10
           ) done
         ), (
           SELECT max(recent.created_at) FROM (
             SELECT created_at, source, status, failure_reason FROM routine_runs
              WHERE company_id = '${COMPANY_ID}' AND routine_id = '${ROUTINE_ID}'
              ORDER BY created_at DESC
              LIMIT 10
           ) recent
            WHERE recent.source = 'schedule' AND recent.status = 'skipped' AND recent.failure_reason = 'paused'
         )), '-infinity')
       ORDER BY created_at
       LIMIT 1
    `)).map((row) => row["QUERY PLAN"]).join("\n");

    expect(plan).toContain("routine_runs_routine_unfinished_idx");
    expect(plan).toContain("routine_runs_routine_completed_idx");
    expect(plan).not.toMatch(/Seq Scan on routine_runs/);
  }, 120_000);
});
