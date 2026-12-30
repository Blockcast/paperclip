/**
 * Mask credential headers in old plugin_webhook_deliveries rows, in small batches.
 * Same allowlist as the live write path (LOGGED_HEADERS). Prints counts only, never values.
 *
 *   DATABASE_URL=... npx tsx scripts/mask-webhook-delivery-headers.ts [--batch 2000] [--delete-older-than-days N]
 *
 * Re-runnable: it only touches rows that still hold an unmasked non-allowlisted value.
 * Payload is NOT rewritten: old rows can still hold the long-lived Slack legacy `token` in `payload`.
 * Rotate that token, or use --delete-older-than-days to drop old rows.
 */
import { createDb } from "../packages/db/src/index.js";
import { LOGGED_HEADERS } from "../server/src/middleware/http-log-policy.js";

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? null : Number(process.argv[i + 1]); };
const batch = arg("batch") ?? 2000;
const deleteDays = arg("delete-older-than-days");
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
if (deleteDays !== null && !(Number.isInteger(deleteDays) && deleteDays > 0)) throw new Error("--delete-older-than-days must be a positive integer");
const sql = createDb(url, 1).$client;
const allow = [...LOGGED_HEADERS];

const unmasked = (alias: string) => sql`exists (
  select 1 from jsonb_each(${sql.unsafe(alias)}.headers) e(k, v)
  where not (e.k = any(${allow}::text[])) and e.v <> '"[Redacted]"'::jsonb)`;

if (deleteDays) {
  let total = 0;
  for (;;) {
    const r = await sql`delete from plugin_webhook_deliveries where id in (
      select id from plugin_webhook_deliveries
      where created_at < now() - make_interval(days => ${deleteDays}) limit ${batch})`;
    total += r.count;
    if (r.count === 0) break;
  }
  console.log(`deleted ${total} rows`);
}

let total = 0;
for (;;) {
  const r = await sql`update plugin_webhook_deliveries d set headers = (
      select coalesce(jsonb_object_agg(e.k, case when e.k = any(${allow}::text[]) then e.v else '"[Redacted]"'::jsonb end), '{}'::jsonb)
      from jsonb_each(d.headers) e(k, v))
    where d.id in (select id from plugin_webhook_deliveries d2 where ${unmasked("d2")} limit ${batch})`;
  total += r.count;
  console.log(`masked ${total}`);
  if (r.count === 0) break;
}
const [{ n }] = await sql`select count(*)::int as n from plugin_webhook_deliveries d where ${unmasked("d")}`;
console.log(`rows still holding an unmasked non-allowlisted header value: ${n}`);
await sql.end();
