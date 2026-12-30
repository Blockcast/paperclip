import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import postgres from "postgres";
import { createBufferedTextFileWriter, runDatabaseBackup, runDatabaseRestore } from "./backup-lib.js";
import { ensurePostgresDatabase } from "./client.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const cleanups: Array<() => Promise<void> | void> = [];
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function createTempDatabase(): Promise<string> {
  const db = await startEmbeddedPostgresTestDatabase("paperclip-db-backup-");
  cleanups.push(db.cleanup);
  return db.connectionString;
}

async function createSiblingDatabase(connectionString: string, databaseName: string): Promise<string> {
  const adminUrl = new URL(connectionString);
  adminUrl.pathname = "/postgres";
  await ensurePostgresDatabase(adminUrl.toString(), databaseName);
  const targetUrl = new URL(connectionString);
  targetUrl.pathname = `/${databaseName}`;
  return targetUrl.toString();
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    await cleanup?.();
  }
}, 60_000);

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres backup tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// Once the pid is gone the parent has seen `exit`, so its pipe graces are armed.
function isReaped(pidFile: string): boolean {
  const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf8")) : 0;
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

describe("createBufferedTextFileWriter", () => {
  it("preserves line boundaries across buffered flushes", async () => {
    const tempDir = createTempDir("paperclip-buffered-writer-");
    const outputPath = path.join(tempDir, "backup.sql");
    const writer = createBufferedTextFileWriter(outputPath, 16);
    const lines = [
      "-- header",
      "BEGIN;",
      "",
      "INSERT INTO test VALUES (1);",
      "-- footer",
    ];

    for (const line of lines) {
      writer.emit(line);
    }

    await writer.close();

    expect(fs.readFileSync(outputPath, "utf8")).toBe(lines.join("\n"));
  });
});

async function withFakeBinary(envVar: string, script: string, run: (dir: string) => Promise<void>) {
  const dir = createTempDir("paperclip-db-fake-bin-");
  const fake = path.join(dir, "fake");
  fs.writeFileSync(fake, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const original = process.env[envVar];
  process.env[envVar] = fake;
  try {
    await run(dir);
  } finally {
    if (original === undefined) delete process.env[envVar];
    else process.env[envVar] = original;
  }
}

describe.skipIf(process.platform === "win32")("runDatabaseRestore", () => {
  it("rejects, rather than crashing, when a .gz backup cannot be read", async () => {
    await withFakeBinary("PAPERCLIP_PSQL_PATH", "cat >/dev/null", async (dir) => {
      const backupFile = path.join(dir, "missing.sql.gz");

      await expect(runDatabaseRestore({ connectionString: "postgres://unused", backupFile })).rejects.toThrow(
        "Failed to restore missing.sql.gz with psql: ENOENT",
      );
    });
  });

  it("stops psql before rejecting when the backup fails to read partway", async () => {
    await withFakeBinary("PAPERCLIP_PSQL_PATH", 'echo $$ > "$0.pid"\ncat >/dev/null\nexec sleep 30', async (dir) => {
      const backupFile = path.join(dir, "truncated.sql.gz");
      // Far larger than a pipe buffer, so psql is running and reading before the truncation is hit.
      fs.writeFileSync(backupFile, gzipSync(randomBytes(4 * 1024 * 1024)).subarray(0, -16));

      await expect(runDatabaseRestore({ connectionString: "postgres://unused", backupFile })).rejects.toThrow(
        "with psql: unexpected end of file",
      );
      const pid = Number(fs.readFileSync(path.join(dir, "fake.pid"), "utf8"));
      expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    });
  });

  it("kills psql before closing its stdin when the backup fails to read partway", async () => {
    await withFakeBinary("PAPERCLIP_PSQL_PATH", "exec cat >/dev/null", async (dir) => {
      const backupFile = path.join(dir, "truncated.sql.gz");
      fs.writeFileSync(backupFile, gzipSync(randomBytes(4 * 1024 * 1024)).subarray(0, -16));
      const stdinClosedAtKill: boolean[] = [];
      const kill = ChildProcess.prototype.kill;
      const spy = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (this: ChildProcess, signal) {
        stdinClosedAtKill.push(this.stdin!.destroyed);
        return kill.call(this, signal);
      });
      try {
        await expect(runDatabaseRestore({ connectionString: "postgres://unused", backupFile })).rejects.toThrow(
          "with psql: unexpected end of file",
        );
      } finally {
        spy.mockRestore();
      }
      expect(stdinClosedAtKill[0]).toBe(false);
    });
  });

  it.skipIf(process.platform !== "linux")("kills the psql that a non-exec wrapper started", async () => {
    const wrapper = `sh -c 'cat >/dev/null; : >"$1"' sh "$0.saw-eof"\n:`;
    await withFakeBinary("PAPERCLIP_PSQL_PATH", wrapper, async (dir) => {
      const backupFile = path.join(dir, "truncated.sql.gz");
      fs.writeFileSync(backupFile, gzipSync(randomBytes(4 * 1024 * 1024)).subarray(0, -16));
      await expect(runDatabaseRestore({ connectionString: "postgres://unused", backupFile })).rejects.toThrow(
        "with psql: unexpected end of file",
      );
      // A survivor keeps stderr open, so the rejection waits out the pipe grace and it has seen EOF by now.
      expect(fs.existsSync(path.join(dir, "fake.saw-eof"))).toBe(false);
    });
  });

  it.each([
    ["a server error", "ERROR:  no such relation"],
    ["psql's own error", "psql:<stdin>:2: error: invalid command"],
  ])("reports %s when notices that mention errors come first", async (_name, errorLine) => {
    const stderr = ["NOTICE:  retrying after error: timeout", "WARNING:  saw ERROR: earlier", errorLine]
      .map((line) => `echo '${line}' >&2`)
      .join("\n");
    await withFakeBinary("PAPERCLIP_PSQL_PATH", `cat >/dev/null\n${stderr}\nexit 3`, async (dir) => {
      const backupFile = path.join(dir, "notice.sql");
      fs.writeFileSync(backupFile, "SELECT 1;\n");

      await expect(runDatabaseRestore({ connectionString: "postgres://unused", backupFile })).rejects.toThrow(
        `with psql: ${errorLine}`,
      );
    });
  });

  it("reports psql's error when psql quits while the backup is still streaming in", async () => {
    const dir = createTempDir("paperclip-db-psql-quit-");
    const fakePsql = path.join(dir, "psql");
    // Closing stdin first makes the write fail before the exit is seen.
    fs.writeFileSync(fakePsql, "#!/bin/sh\nexec 0<&-\necho boom >&2\nsleep 0.3\nexit 3\n", { mode: 0o755 });
    const backupFile = path.join(dir, "large.sql");
    fs.writeFileSync(backupFile, "SELECT 1;\n".repeat(500_000));
    const originalPsqlPath = process.env.PAPERCLIP_PSQL_PATH;
    process.env.PAPERCLIP_PSQL_PATH = fakePsql;

    try {
      await expect(runDatabaseRestore({ connectionString: "postgres://unused", backupFile })).rejects.toThrow(
        "failed with exit code 3: boom",
      );
    } finally {
      if (originalPsqlPath === undefined) {
        delete process.env.PAPERCLIP_PSQL_PATH;
      } else {
        process.env.PAPERCLIP_PSQL_PATH = originalPsqlPath;
      }
    }
  });
});

describeEmbeddedPostgres("runDatabaseBackup", () => {
  it(
    "backs up and restores large table payloads without materializing one giant string",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const restoreConnectionString = await createSiblingDatabase(
        sourceConnectionString,
        "paperclip_restore_target",
      );
      const backupDir = createTempDir("paperclip-db-backup-output-");
      const sourceSql = postgres(sourceConnectionString, { max: 1, onnotice: () => {} });
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });

      try {
        await sourceSql.unsafe(`
          CREATE TYPE "public"."backup_test_state" AS ENUM ('pending', 'done');
        `);
        await sourceSql.unsafe(`
          CREATE TABLE "public"."backup_test_records" (
            "id" serial PRIMARY KEY,
            "title" text NOT NULL,
            "payload" text NOT NULL,
            "state" "public"."backup_test_state" NOT NULL,
            "metadata" jsonb,
            "created_at" timestamptz NOT NULL DEFAULT now()
          );
        `);

        const payload = "x".repeat(8192);
        for (let index = 0; index < 160; index += 1) {
          const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, index));
          await sourceSql`
            INSERT INTO "public"."backup_test_records" (
              "title",
              "payload",
              "state",
              "metadata",
              "created_at"
            )
            VALUES (
              ${`row-${index}`},
              ${payload},
              ${index % 2 === 0 ? "pending" : "done"}::"public"."backup_test_state",
              ${JSON.stringify({ index, even: index % 2 === 0 })}::jsonb,
              ${createdAt}
            )
          `;
        }

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          filenamePrefix: "paperclip-test",
          backupEngine: "javascript",
        });

        expect(result.backupFile).toMatch(/paperclip-test-.*\.sql\.gz$/);
        expect(result.sizeBytes).toBeGreaterThan(0);
        expect(fs.existsSync(result.backupFile)).toBe(true);

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile: result.backupFile,
        });

        const counts = await restoreSql.unsafe<{ count: number }[]>(`
          SELECT count(*)::int AS count
          FROM "public"."backup_test_records"
        `);
        expect(counts[0]?.count).toBe(160);

        const sampleRows = await restoreSql.unsafe<{
          title: string;
          payload: string;
          state: string;
          metadata: { index: number; even: boolean } | string;
        }[]>(`
          SELECT "title", "payload", "state"::text AS "state", "metadata"
          FROM "public"."backup_test_records"
          WHERE "title" IN ('row-0', 'row-159')
          ORDER BY "title"
        `);
        expect(sampleRows.map((row) => ({
          ...row,
          metadata: typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata,
        }))).toEqual([
          {
            title: "row-0",
            payload,
            state: "pending",
            metadata: { index: 0, even: true },
          },
          {
            title: "row-159",
            payload,
            state: "done",
            metadata: { index: 159, even: false },
          },
        ]);
      } finally {
        await sourceSql.end();
        await restoreSql.end();
      }
    },
    120_000,
  );

  it(
    "backs up and restores non-public database schemas and migration history",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const restoreConnectionString = await createSiblingDatabase(
        sourceConnectionString,
        "paperclip_full_logical_restore_target",
      );
      const backupDir = createTempDir("paperclip-db-full-logical-backup-");
      const sourceSql = postgres(sourceConnectionString, { max: 1, onnotice: () => {} });
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });

      try {
        await sourceSql.unsafe(`
          CREATE SCHEMA IF NOT EXISTS "drizzle";
          CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
            "id" serial PRIMARY KEY,
            "hash" text NOT NULL,
            "created_at" bigint
          );
          INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at")
          VALUES ('paperclip-migration-history', 1770000000000);
        `);
        await sourceSql.unsafe(`
          CREATE TABLE "public"."backup_parent_records" (
            "id" uuid PRIMARY KEY,
            "name" text NOT NULL
          );
          INSERT INTO "public"."backup_parent_records" ("id", "name")
          VALUES ('11111111-1111-4111-8111-111111111111', 'parent');
        `);
        await sourceSql.unsafe(`
          CREATE TABLE "public"."plugin_rows" (
            "id" serial PRIMARY KEY,
            "note" text NOT NULL
          );
          CREATE TABLE "public"."audit_rows" (
            "id" serial PRIMARY KEY,
            "secret_note" text
          );
          INSERT INTO "public"."plugin_rows" ("note")
          VALUES ('public-collision');
          INSERT INTO "public"."audit_rows" ("secret_note")
          VALUES ('public-secret');
        `);
        await sourceSql.unsafe(`
          CREATE SCHEMA "plugin_backup_scope";
          CREATE TYPE "plugin_backup_scope"."plugin_status" AS ENUM ('ready', 'done');
          CREATE TABLE "plugin_backup_scope"."plugin_rows" (
            "id" serial PRIMARY KEY,
            "parent_id" uuid NOT NULL REFERENCES "public"."backup_parent_records"("id") ON DELETE CASCADE,
            "status" "plugin_backup_scope"."plugin_status" NOT NULL,
            "note" text NOT NULL
          );
          CREATE TABLE "plugin_backup_scope"."audit_rows" (
            "id" serial PRIMARY KEY,
            "secret_note" text
          );
          CREATE UNIQUE INDEX "plugin_rows_note_uq" ON "plugin_backup_scope"."plugin_rows" ("note");
          INSERT INTO "plugin_backup_scope"."plugin_rows" ("parent_id", "status", "note")
            VALUES ('11111111-1111-4111-8111-111111111111', 'ready', 'first');
          INSERT INTO "plugin_backup_scope"."audit_rows" ("secret_note")
          VALUES ('plugin-secret');
        `);

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          filenamePrefix: "paperclip-full-logical-test",
          backupEngine: "javascript",
          excludeTables: ["plugin_rows"],
          nullifyColumns: {
            audit_rows: ["secret_note"],
          },
        });

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile: result.backupFile,
        });

        const migrationRows = await restoreSql.unsafe<{ hash: string }[]>(`
          SELECT "hash"
          FROM "drizzle"."__drizzle_migrations"
          WHERE "hash" = 'paperclip-migration-history'
        `);
        expect(migrationRows).toEqual([{ hash: "paperclip-migration-history" }]);

        const pluginRows = await restoreSql.unsafe<{ note: string; status: string; parent_name: string }[]>(`
          SELECT r."note", r."status"::text AS "status", p."name" AS "parent_name"
          FROM "plugin_backup_scope"."plugin_rows" r
          JOIN "public"."backup_parent_records" p ON p."id" = r."parent_id"
        `);
        expect(pluginRows).toEqual([{ note: "first", status: "ready", parent_name: "parent" }]);

        const publicCollisionRows = await restoreSql.unsafe<{ count: number }[]>(`
          SELECT count(*)::int AS count
          FROM "public"."plugin_rows"
        `);
        expect(publicCollisionRows[0]?.count).toBe(0);

        const publicAuditRows = await restoreSql.unsafe<{ secret_note: string | null }[]>(`
          SELECT "secret_note"
          FROM "public"."audit_rows"
        `);
        expect(publicAuditRows).toEqual([{ secret_note: null }]);

        const pluginAuditRows = await restoreSql.unsafe<{ secret_note: string | null }[]>(`
          SELECT "secret_note"
          FROM "plugin_backup_scope"."audit_rows"
        `);
        expect(pluginAuditRows).toEqual([{ secret_note: "plugin-secret" }]);

        await expect(
          restoreSql.unsafe(`
            INSERT INTO "plugin_backup_scope"."plugin_rows" ("parent_id", "status", "note")
            VALUES ('11111111-1111-4111-8111-111111111111', 'done', 'first')
          `),
        ).rejects.toThrow();
      } finally {
        await sourceSql.end();
        await restoreSql.end();
      }
    },
    120_000,
  );

  it(
    "preserves composite foreign key column order without duplicate referenced columns",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const restoreConnectionString = await createSiblingDatabase(
        sourceConnectionString,
        "paperclip_composite_fk_restore_target",
      );
      const backupDir = createTempDir("paperclip-db-composite-fk-backup-");
      const sourceSql = postgres(sourceConnectionString, { max: 1, onnotice: () => {} });
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });

      try {
        await sourceSql.unsafe(`
          CREATE SCHEMA "plugin_composite_fk";
          CREATE TABLE "plugin_composite_fk"."content_cases" (
            "id" uuid PRIMARY KEY,
            "company_id" uuid NOT NULL,
            "title" text NOT NULL,
            CONSTRAINT "content_cases_company_case_unique" UNIQUE ("company_id", "id")
          );
          CREATE TABLE "plugin_composite_fk"."content_case_signals" (
            "company_id" uuid NOT NULL,
            "case_id" uuid NOT NULL,
            "signal" text NOT NULL,
            "scopes" text[] NOT NULL,
            "warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
            CONSTRAINT "content_case_signals_company_case"
              FOREIGN KEY ("company_id", "case_id")
              REFERENCES "plugin_composite_fk"."content_cases" ("company_id", "id")
              ON DELETE CASCADE
          );
          INSERT INTO "plugin_composite_fk"."content_cases" ("company_id", "id", "title")
          VALUES (
            '11111111-1111-4111-8111-111111111111',
            '22222222-2222-4222-8222-222222222222',
            'case'
          );
          INSERT INTO "plugin_composite_fk"."content_case_signals" ("company_id", "case_id", "signal", "scopes", "warnings")
          VALUES (
            '11111111-1111-4111-8111-111111111111',
            '22222222-2222-4222-8222-222222222222',
            'signal',
            ARRAY['upstream_import:preview', 'scope with space', 'quoted "scope"', 'NULL', 'null'],
            jsonb_build_array('json warning', jsonb_build_object('code', 'quoted "value"'))
          );
        `);

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          filenamePrefix: "paperclip-composite-fk-test",
          backupEngine: "javascript",
        });

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile: result.backupFile,
        });

        const rows = await restoreSql.unsafe<{
          signal: string;
          title: string;
          scopes: string[];
          warnings: Array<string | { code: string }>;
        }[]>(`
          SELECT s."signal", c."title", s."scopes", s."warnings"
          FROM "plugin_composite_fk"."content_case_signals" s
          JOIN "plugin_composite_fk"."content_cases" c
            ON c."company_id" = s."company_id"
           AND c."id" = s."case_id"
        `);
        expect(rows).toEqual([
          {
            signal: "signal",
            title: "case",
            scopes: ["upstream_import:preview", "scope with space", 'quoted "scope"', "NULL", "null"],
            warnings: ["json warning", { code: 'quoted "value"' }],
          },
        ]);

        await expect(
          restoreSql.unsafe(`
            INSERT INTO "plugin_composite_fk"."content_case_signals" ("company_id", "case_id", "signal", "scopes")
            VALUES (
              '11111111-1111-4111-8111-111111111111',
              '33333333-3333-4333-8333-333333333333',
              'orphan',
              ARRAY[]::text[]
            )
          `),
        ).rejects.toThrow();
      } finally {
        await sourceSql.end();
        await restoreSql.end();
      }
    },
    120_000,
  );

  it(
    "restores fallback COPY data when child tables are dumped before parent tables",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const restoreConnectionString = await createSiblingDatabase(
        sourceConnectionString,
        "paperclip_copy_fk_restore_target",
      );
      const backupDir = createTempDir("paperclip-db-copy-fk-backup-");
      const sourceSql = postgres(sourceConnectionString, { max: 1, onnotice: () => {} });
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });
      const originalPgDumpPath = process.env.PAPERCLIP_PG_DUMP_PATH;
      process.env.PAPERCLIP_PG_DUMP_PATH = "/bin/false";

      try {
        await sourceSql.unsafe(`
          CREATE TABLE "public"."zzz_parent_records" (
            "id" uuid PRIMARY KEY,
            "name" text NOT NULL
          );
          CREATE TABLE "public"."aaa_child_records" (
            "id" uuid PRIMARY KEY,
            "parent_id" uuid NOT NULL REFERENCES "public"."zzz_parent_records"("id") ON DELETE CASCADE,
            "note" text NOT NULL
          );
          INSERT INTO "public"."zzz_parent_records" ("id", "name")
          VALUES ('11111111-1111-4111-8111-111111111111', 'parent');
          INSERT INTO "public"."aaa_child_records" ("id", "parent_id", "note")
          VALUES (
            '22222222-2222-4222-8222-222222222222',
            '11111111-1111-4111-8111-111111111111',
            'child emitted before parent'
          );
        `);

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          filenamePrefix: "paperclip-copy-fk-test",
          backupEngine: "auto",
        });

        const backupSql = gunzipSync(await fs.promises.readFile(result.backupFile)).toString("utf8");
        expect(backupSql.indexOf("-- Data for: public.aaa_child_records")).toBeGreaterThan(-1);
        expect(backupSql.indexOf("-- Data for: public.aaa_child_records")).toBeLessThan(
          backupSql.indexOf("-- Data for: public.zzz_parent_records"),
        );

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile: result.backupFile,
        });

        const rows = await restoreSql.unsafe<{ note: string; name: string }[]>(`
          SELECT child."note", parent."name"
          FROM "public"."aaa_child_records" child
          JOIN "public"."zzz_parent_records" parent ON parent."id" = child."parent_id"
        `);
        expect(rows).toEqual([{ note: "child emitted before parent", name: "parent" }]);
      } finally {
        if (originalPgDumpPath === undefined) {
          delete process.env.PAPERCLIP_PG_DUMP_PATH;
        } else {
          process.env.PAPERCLIP_PG_DUMP_PATH = originalPgDumpPath;
        }
        await sourceSql.end();
        await restoreSql.end();
      }
    },
    120_000,
  );

  it.skipIf(process.platform === "win32").each([
    // 66000 bytes of "€": the 64KiB tail cap lands inside one.
    ["cut to its tail", "i=0; while [ $i -lt 22 ]; do printf '€%.0s' $(seq 1000) >&2; i=$((i+1)); done"],
    ["split across chunks", "printf '\\342' >&2; sleep 0.2; printf '\\202\\254' >&2"],
    ["written after the process exits", "(sleep 0.3; printf '\\342\\202\\254' >&2) >/dev/null &"],
    // Outlives the test timeout unless the parent stops waiting for stderr.
    ["with a process left holding it", "printf '\\342\\202\\254' >&2; sleep 600 >/dev/null &"],
    ["with a process left holding stdout", "printf '\\342\\202\\254' >&2; sleep 600 2>/dev/null &"],
  ])(
    "keeps multibyte characters whole in pg_dump stderr %s",
    async (_name, emit) => {
      const connectionString = await createTempDatabase();
      const backupDir = createTempDir("paperclip-db-stderr-");
      const fakePgDump = path.join(backupDir, "pg_dump");
      await fs.promises.writeFile(fakePgDump, `#!/bin/sh\n${emit}\nexit 1\n`, { mode: 0o755 });
      const originalPgDumpPath = process.env.PAPERCLIP_PG_DUMP_PATH;
      process.env.PAPERCLIP_PG_DUMP_PATH = fakePgDump;

      try {
        const error = await runDatabaseBackup({
          connectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          backupEngine: "pg_dump",
        }).then(
          () => null,
          (err: Error) => err,
        );

        expect(error?.message.split("exit code 1: ")[1]).toMatch(/^€+$/);
      } finally {
        if (originalPgDumpPath === undefined) {
          delete process.env.PAPERCLIP_PG_DUMP_PATH;
        } else {
          process.env.PAPERCLIP_PG_DUMP_PATH = originalPgDumpPath;
        }
      }
    },
    120_000,
  );

  it.skipIf(process.platform === "win32")(
    "keeps pg_dump stderr still unread when the event loop stalls past the grace",
    async () => {
      const connectionString = await createTempDatabase();
      // `boom` is written only once the loop is stalled, so it cannot be read before the stall.
      const script = `echo $$ > "$0.pid"
(while [ -e "$0" ] && [ ! -e "$0.stalled" ]; do sleep 0.05; done; echo boom >&2) >/dev/null &
exit 1`;
      await withFakeBinary("PAPERCLIP_PG_DUMP_PATH", script, async (dir) => {
        const pidFile = path.join(dir, "fake.pid");
        const poll = setInterval(() => {
          if (!isReaped(pidFile)) return;
          clearInterval(poll);
          // Blocking from the check phase makes due timers run before the pipe is polled.
          setImmediate(() => {
            fs.writeFileSync(path.join(dir, "fake.stalled"), "");
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6_000);
          });
        }, 20);
        try {
          await expect(
            runDatabaseBackup({
              connectionString,
              backupDir: dir,
              retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
              backupEngine: "pg_dump",
            }),
          ).rejects.toThrow("exit code 1: boom");
        } finally {
          clearInterval(poll);
        }
      });
    },
    120_000,
  );

  it.skipIf(process.platform === "win32")(
    "fails a pg_dump that exits cleanly but leaves stdout open",
    async () => {
      const connectionString = await createTempDatabase();
      await withFakeBinary("PAPERCLIP_PG_DUMP_PATH", "echo partial\nsleep 90 2>/dev/null &", async (backupDir) => {
        await expect(
          runDatabaseBackup({
            connectionString,
            backupDir,
            retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
            backupEngine: "pg_dump",
          }),
        ).rejects.toThrow("output stayed open");
        expect(fs.readdirSync(backupDir).filter((name) => name.endsWith(".gz"))).toEqual([]);
      });
    },
    60_000,
  );

  it.skipIf(process.platform === "win32")(
    "fails a pg_dump whose leftover process never stops writing",
    async () => {
      const connectionString = await createTempDatabase();
      // Bounded, so a regression cannot leave it running.
      const script = "(i=0; while [ $i -lt 3000 ] && echo x; do i=$((i+1)); sleep 0.01; done) 2>/dev/null &";
      await withFakeBinary("PAPERCLIP_PG_DUMP_PATH", script, async (backupDir) => {
        // Only the tick interval is faked, so the 60 ticks do not take real seconds.
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        try {
          let outcome: string | undefined;
          const done = runDatabaseBackup({
            connectionString,
            backupDir,
            retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
            backupEngine: "pg_dump",
          }).then(
            () => (outcome = "resolved"),
            (error: Error) => (outcome = error.message),
          );
          for (let i = 0; i < 200 && outcome === undefined; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 50));
            await vi.advanceTimersByTimeAsync(1_000);
          }
          expect(outcome).toContain("output stayed open");
          await done;
        } finally {
          vi.useRealTimers();
        }
      });
    },
    60_000,
  );

  it.skipIf(process.platform === "win32").each([
    // Longer than the grace, yet it costs one tick: the drain counts ticks, not elapsed time.
    { when: "from the start", ticksBefore: 0, stallMs: 6_000 },
    // The late last tick runs before the pipe is polled, so only the setImmediate re-check keeps the output.
    { when: "across the last silent tick", ticksBefore: 4, stallMs: 0 },
  ])(
    "keeps pg_dump output still unread when the event loop stalls $when",
    async ({ ticksBefore, stallMs }) => {
      const connectionString = await createTempDatabase();
      // `tail` is written only once the loop is stalled, so it cannot be read before the stall.
      const script = `echo partial
echo $$ > "$0.pid"
(while [ -e "$0" ] && [ ! -e "$0.stalled" ]; do sleep 0.05; done; echo tail; touch "$0.written") 2>/dev/null &`;
      await withFakeBinary("PAPERCLIP_PG_DUMP_PATH", script, async (dir) => {
        // Only the drain interval is faked, so the test chooses which tick the stall lands on.
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        try {
          const backup = runDatabaseBackup({
            connectionString,
            backupDir: dir,
            retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
            backupEngine: "pg_dump",
          });
          backup.catch(() => {}); // Awaited below.
          for (let i = 0; i < 500 && !isReaped(path.join(dir, "fake.pid")); i += 1) await sleep(20);
          // Without this the drain may not be armed yet, and both cases would pass untested.
          expect(isReaped(path.join(dir, "fake.pid"))).toBe(true);
          // Lets `partial` be read first, as a later read would reset the silent ticks.
          await sleep(50);
          // One fake timer per tick, whatever the drain's period.
          for (let i = 0; i < ticksBefore; i += 1) vi.advanceTimersToNextTimer();

          // No await from here to the last tick, so the pipe is not polled in between.
          fs.writeFileSync(path.join(dir, "fake.stalled"), "");
          const stalledAt = Date.now();
          const written = path.join(dir, "fake.written");
          while (Date.now() - stalledAt < stallMs || (!fs.existsSync(written) && Date.now() - stalledAt < 30_000)) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
          }
          // The one late tick a stalled loop delivers.
          vi.advanceTimersToNextTimer();

          const { backupFile } = await backup;
          expect(gunzipSync(fs.readFileSync(backupFile)).toString()).toBe("partial\ntail\n");
        } finally {
          vi.useRealTimers();
        }
      });
    },
    60_000,
  );

  it.skipIf(process.platform === "win32")(
    "stops pg_dump when the backup file cannot be written",
    async () => {
      const connectionString = await createTempDatabase();
      await withFakeBinary("PAPERCLIP_PG_DUMP_PATH", "exec sleep 30", async (backupDir) => {
        const kill = vi.spyOn(ChildProcess.prototype, "kill");
        try {
          await expect(
            runDatabaseBackup({
              connectionString,
              backupDir,
              retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
              backupEngine: "pg_dump",
              // Long enough that `.sql` fits in a filename and `.sql.gz` does not.
              filenamePrefix: "x".repeat(234),
            }),
          ).rejects.toThrow("ENAMETOOLONG");
          expect(kill).toHaveBeenCalledWith("SIGKILL");
        } finally {
          kill.mockRestore();
        }
      });
    },
    60_000,
  );

  it.skipIf(process.platform !== "linux").each(["delivered", "ignored", "refused"])(
    "stops every pg_dump a waiting wrapper started when the backup file cannot be written (SIGSTOP %s)",
    async (stop) => {
      const connectionString = await createTempDatabase();
      // "ignored" has nine processes that cannot stop: waiting for each would be 900 ms, the limit is 500.
      const children = stop === "ignored" ? 8 : 2;
      const script = `pids=\nfor i in $(seq ${children}); do sleep 30 & pids="$pids $!"; done\necho $pids >"$0.pids"\nwait`;
      await withFakeBinary("PAPERCLIP_PG_DUMP_PATH", script, async (backupDir) => {
        const pidFile = path.join(backupDir, "fake.pids");
        const realKill = process.kill.bind(process);
        const signals: Array<string | number | undefined> = [];
        let spared: number | undefined;
        let firstStopAt: number | undefined;
        let stopToKillMs: number | undefined;
        const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
          // Hold the first stop until the wrapper has started its children, or there is nothing to leave behind.
          const deadline = Date.now() + 10_000;
          while (signals.length === 0 && Date.now() < deadline) {
            if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").endsWith("\n")) break;
          }
          signals.push(signal);
          if (signal === "SIGSTOP") firstStopAt ??= Date.now();
          if (signal === "SIGKILL") stopToKillMs ??= Date.now() - firstStopAt!;
          // "ignored": sent but never takes effect, like a thread in uninterruptible sleep.
          if (signal === "SIGSTOP" && stop === "ignored") return true;
          if (signal === "SIGSTOP" && stop === "refused") throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
          // Refuse the first kill: the other child must still get its own.
          if (signal === "SIGKILL" && spared === undefined) {
            spared = pid;
            throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
          }
          return realKill(pid, signal);
        });
        try {
          await expect(
            runDatabaseBackup({
              connectionString,
              backupDir,
              retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
              backupEngine: "pg_dump",
              filenamePrefix: "x".repeat(234),
            }),
          ).rejects.toThrow("ENAMETOOLONG");
          // The wrapper and both children are stopped before either child is killed.
          expect(signals).toEqual([...Array(children + 1).fill("SIGSTOP"), ...Array(children).fill("SIGKILL")]);
          // A stop that was sent is waited for; a refused one is not (three waits would be 300 ms).
          if (stop === "ignored") {
            expect(stopToKillMs).toBeGreaterThanOrEqual(500);
            expect(stopToKillMs).toBeLessThan(800);
          }
          if (stop === "refused") expect(stopToKillMs).toBeLessThan(250);
          const other = fs.readFileSync(pidFile, "utf8").trim().split(" ").map(Number).find((pid) => pid !== spared);
          await vi.waitFor(
            () => {
              // Gone, or a zombie waiting for init to reap it.
              const stat = `/proc/${other}/stat`;
              expect(!fs.existsSync(stat) || fs.readFileSync(stat, "utf8").includes(") Z ")).toBe(true);
            },
            { timeout: 5_000 },
          );
        } finally {
          spy.mockRestore();
          if (spared !== undefined) realKill(spared, "SIGKILL");
        }
      });
    },
    60_000,
  );

  it(
    "restores legacy public-only backups without migration history",
    async () => {
      const restoreConnectionString = await createTempDatabase();
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });
      const backupDir = createTempDir("paperclip-db-restore-manual-");
      const backupFile = path.join(backupDir, "manual.sql");

      try {
        await fs.promises.writeFile(
          backupFile,
          [
            "-- Paperclip database backup",
            "-- Created: 2026-04-06T00:00:00.000Z",
            "",
            "BEGIN;",
            "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900",
            "CREATE TABLE public.restore_stream_test (id integer primary key, payload text not null);",
            "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900",
            "INSERT INTO public.restore_stream_test (id, payload)",
            "VALUES (1, 'hello');",
            "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900",
            "COMMIT;",
            "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900",
          ].join("\n"),
          "utf8",
        );

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile,
        });

        const rows = await restoreSql.unsafe<{ payload: string }[]>(`
          SELECT payload
          FROM public.restore_stream_test
        `);
        expect(rows).toEqual([{ payload: "hello" }]);
      } finally {
        await restoreSql.end();
      }
    },
    120_000,
  );
});
