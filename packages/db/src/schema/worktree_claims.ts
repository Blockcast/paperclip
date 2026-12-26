import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { heartbeatRuns } from "./heartbeat_runs.js";

// Who is using a worktree directory, keyed on its real path. A run's claim is live
// while the run is `running` or has an unreleased external runtime reservation; a
// claim with no run is the collector's and is live until `expiresAt`.
export const worktreeClaims = pgTable(
  "worktree_claims",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    worktreePath: text("worktree_path").notNull(),
    heartbeatRunId: uuid("heartbeat_run_id").references(() => heartbeatRuns.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pathIdx: index("worktree_claims_company_path_idx").on(table.companyId, table.worktreePath),
    runIdx: index("worktree_claims_run_idx").on(table.heartbeatRunId),
  }),
);
