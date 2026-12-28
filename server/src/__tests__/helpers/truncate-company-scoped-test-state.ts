import { sql } from "drizzle-orm";
import type { createDb } from "@paperclipai/db";
import { runWithTransientDbRetry } from "../../lib/db-retry.js";

type Db = ReturnType<typeof createDb>;

const TEST_DATABASE_CLEANUP_LOCK_KEY = "paperclip:test-database-cleanup";

export type TruncateCompanyScopedTestStateOptions = {
  /**
   * Tables to wipe alongside "companies". The companies cascade covers
   * every company-scoped table by FK. Singleton tables that aren't
   * company-scoped (e.g. "instance_settings") must be listed here.
   */
  extraTruncateTables?: readonly string[];
};

/**
 * Wipe all company-scoped state for a test: what `TRUNCATE TABLE "companies"
 * CASCADE` leaves behind, without its cost.
 *
 * Prefer this over a hand-ordered list of `db.delete(table)` calls. An ordered
 * delete list is only correct while nothing else is writing, and route tests
 * driven by supertest cannot guarantee that: `request(app)` resolves when the
 * response is *flushed*, not when the handler has settled, so a trailing
 * best-effort write can still be in flight when `afterEach` starts. When that
 * straggler lands between the child delete and the parent delete, the parent
 * delete fails:
 *
 *   delete from "heartbeat_runs" violates foreign key constraint
 *   "activity_log_run_id_heartbeat_runs_id_fk" on table "activity_log"
 *
 * `activity_log.run_id` and `heartbeat_run_events.run_id` are the only FKs to
 * `heartbeat_runs` declared without an `onDelete` action, which is why those two
 * constraints are the ones that surface (BLO-22231).
 *
 * This removes the failure mode structurally rather than retrying around it. It
 * takes an ACCESS EXCLUSIVE lock on every table in the cascade first, so a
 * concurrent straggler insert cannot interleave between a child and its parent:
 * it either commits before the locks are granted (and is wiped with everything
 * else) or blocks until the wipe commits and then fails its own FK check. The
 * writers on this path are best-effort and already swallow their errors (e.g.
 * `recordDeniedIssueWrite` in routes/issues.ts logs and continues), so the
 * second case is a warning rather than a test failure. Either way cleanup
 * itself cannot fail.
 *
 * Ordering was never the bug, so re-ordering was never the fix.
 *
 * Why not `TRUNCATE ... CASCADE` itself: it takes the same locks, but it also
 * gives all 157 tables of the cascade and their 784 indexes new files, and it
 * sends one NOTICE per table, which postgres.js prints. A test writes to a
 * handful of tables. One full CI run did this 2,249 times and printed 3.4
 * million log lines. On a busy host one call took 0.8 s of Postgres CPU, against
 * 0.01 s here.
 */
export async function truncateCompanyScopedTestState(
  db: Db,
  options: TruncateCompanyScopedTestStateOptions = {},
): Promise<void> {
  const { extraTruncateTables = [] } = options;
  const roots = ["companies", ...extraTruncateTables].map((t) => `'"${t}"'`).join(", ");
  await runWithTransientDbRetry(
    async () => {
      await db.transaction(async (tx) => {
        // Serializes destructive cleanup across Vitest processes that share a
        // database, so concurrent CASCADE lock walks can't deadlock.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${TEST_DATABASE_CLEANUP_LOCK_KEY}, 0))`,
        );
        await tx.execute(sql.raw(`
          DO $$
          DECLARE
            wiped regclass[];
            wiped_table regclass;
          BEGIN
            -- The tables TRUNCATE ... CASCADE would reach: the roots and,
            -- transitively, every table with a foreign key to one of them.
            WITH RECURSIVE reached(oid) AS (
              SELECT unnest(ARRAY[${roots}]::regclass[])::oid
              UNION
              SELECT fk.conrelid FROM pg_constraint fk JOIN reached ON fk.confrelid = reached.oid
              WHERE fk.contype = 'f'
            )
            SELECT array_agg(oid::regclass) INTO wiped FROM reached;
            EXECUTE 'LOCK TABLE ' || array_to_string(wiped, ', ') || ' IN ACCESS EXCLUSIVE MODE';
            -- No FK or row triggers, as under TRUNCATE: every referencing table is in the list.
            SET LOCAL session_replication_role = replica;
            FOREACH wiped_table IN ARRAY wiped LOOP
              IF pg_relation_size(wiped_table) > 0 THEN
                EXECUTE 'DELETE FROM ' || wiped_table;
              END IF;
            END LOOP;
          END
          $$`));
      });
    },
    {
      maxAttempts: 5,
      baseDelayMs: 50,
      jitterMs: 100,
    },
  );
}
