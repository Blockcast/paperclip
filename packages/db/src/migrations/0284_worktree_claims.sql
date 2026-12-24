CREATE TABLE IF NOT EXISTS "worktree_claims" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL,
  "worktree_path" text NOT NULL,
  "heartbeat_run_id" uuid,
  "expires_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "worktree_claims_company_id_companies_id_fk"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE cascade,
  CONSTRAINT "worktree_claims_heartbeat_run_id_heartbeat_runs_id_fk"
    FOREIGN KEY ("heartbeat_run_id") REFERENCES "heartbeat_runs"("id") ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "worktree_claims_company_path_idx"
  ON "worktree_claims" USING btree ("company_id", "worktree_path");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "worktree_claims_run_idx"
  ON "worktree_claims" USING btree ("heartbeat_run_id");
