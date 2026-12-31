// Coverage for `check-git-egress-residual-triggers.mjs` — PEN-4988, the standing
// detector for §7.2 trigger 2 of the PEN-3183 git-egress boundary decision.
//
// WHAT THESE TESTS ARE FOR, AND WHAT THEY CANNOT DO
// -------------------------------------------------
// This detector's whole failure mode is reporting CLEAR when it should report
// FIRED, and a clear verdict is indistinguishable from a broken query. So every
// test below pins the FIRED and UNREADABLE directions; a test that only proved
// the clear path would reproduce the exact trap it exists to catch.
//
// They exercise the pure core (`summariseEntries`, `renderReport`) against
// recorded Loki response shapes. The end-to-end leg — that the query actually
// matches the paperclip-api stream and that a match exits 1 — was proven live
// against Loki on 2026-10-29 with the needle swapped for one known present in
// that stream (23 occurrences, verdict=fired, exit 1). Re-prove that way if the
// stream labels ever change; this file cannot, since it has no Loki.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { readFileSync } from "node:fs";

import {
  ATTEMPT_TIMEOUT_MS,
  ATTEMPTS,
  CLEAR,
  DEFAULT_WINDOW_MINUTES,
  FIRED,
  LOKI_QUERY,
  RETRY_DELAY_MS,
  UNREADABLE,
  queryLoki,
  renderReport,
  summariseEntries,
} from "./check-git-egress-residual-triggers.mjs";

/** The shape Loki's query_range returns: streams, each with [ts, line] pairs. */
function stream(...lines) {
  return [{ values: lines.map((line, i) => [`${1793261925931878776n + BigInt(i)}`, line]) }];
}

const REAL_WARN = JSON.stringify({
  level: "warn",
  event: "claude_k8s.data_mount_broad_rw",
  msg: "data volume mounted broad rw; BLO-32734 subPath narrowing not applied",
  reason: "isolation_disabled",
  runId: "run-1",
  jobName: "ac-job-1",
  dataClaimName: "paperclip-data",
  selfPvcClaimName: "paperclip-data",
});

test("no streams is the only clear verdict", () => {
  assert.equal(summariseEntries([]).length, 0);
  assert.equal(summariseEntries(undefined).length, 0);
  const report = renderReport({ occurrences: [], windowMinutes: 90, lokiUrl: "http://loki" });
  assert.match(report, /verdict\s+= clear/);
  assert.doesNotMatch(report, /fired/);
});

test("a real server warn is counted and its reason leg extracted", () => {
  const [only] = summariseEntries(stream(REAL_WARN));
  assert.equal(only.reason, "isolation_disabled");
  assert.equal(only.jobName, "ac-job-1");
  assert.equal(only.runId, "run-1");
});

test("both gate legs survive the round trip", () => {
  // The leg is the remedy selector — `no_claim` is fixed differently from
  // `isolation_disabled` — so losing it degrades the page.
  for (const reason of ["isolation_disabled", "no_claim"]) {
    const line = JSON.stringify({ event: "claude_k8s.data_mount_broad_rw", reason, jobName: "j", runId: "r" });
    assert.equal(summariseEntries(stream(line))[0].reason, reason);
  }
});

test("an ANSI-wrapped warn still parses", () => {
  // Not hypothetical: every other line on this stream arrives colourised, and a
  // trailing colour reset is enough to break a naive JSON.parse.
  const wrapped = `\u001b[33mWARN\u001b[39m \u001b[90m${REAL_WARN}\u001b[39m`;
  assert.equal(summariseEntries(stream(wrapped))[0].reason, "isolation_disabled");
});

test("an UNPARSEABLE line still counts as an occurrence — fails toward FIRED", () => {
  // The load-bearing direction. If a log-format change made the line unreadable,
  // dropping it would turn a fired trigger into a silent clear; counting it
  // raises a page a human then disambiguates.
  const occurrences = summariseEntries(stream("data_mount_broad_rw but not json at all"));
  assert.equal(occurrences.length, 1);
  assert.equal(occurrences[0].reason, "(unparsed)");
  assert.match(renderReport({ occurrences, windowMinutes: 90, lokiUrl: "x" }), /verdict\s+= fired/);
});

test("occurrences across several streams are all counted", () => {
  const two = [...stream(REAL_WARN), ...stream(REAL_WARN, REAL_WARN)];
  assert.equal(summariseEntries(two).length, 3);
});

test("the report lists distinct reasons and truncates the per-line detail", () => {
  const many = Array.from({ length: 25 }, (_, i) =>
    JSON.stringify({ reason: i % 2 ? "no_claim" : "isolation_disabled", jobName: `j${i}`, runId: `r${i}` }),
  );
  const report = renderReport({ occurrences: summariseEntries(stream(...many)), windowMinutes: 90, lokiUrl: "x" });
  assert.match(report, /reasons\s+= isolation_disabled, no_claim/);
  assert.match(report, /occurrences\s+= 25/);
  assert.match(report, /and 5 more/);
  assert.doesNotMatch(report, /truncated/);
  const capped = summariseEntries(stream(...Array(1000).fill(REAL_WARN)));
  assert.doesNotMatch(report, /possibly incomplete/);
  const cappedReport = renderReport({ occurrences: capped, windowMinutes: 1440, lokiUrl: "x" });
  assert.match(cappedReport, /= 1000\+ \(truncated\)/);
  assert.match(cappedReport, /reasons\s+= isolation_disabled \(possibly incomplete: line limit reached\)/);
  assert.match(cappedReport, /oldest returned = /);
});

test("the newest render is listed even when an older stream comes first", () => {
  const at = (iso, jobName) => [`${Date.parse(iso)}000000`, JSON.stringify({ reason: "no_claim", jobName })];
  const older = { values: Array.from({ length: 25 }, (_, i) => at("2026-10-29T01:00:00.000Z", `old-${i}`)) };
  const newer = { values: [at("2026-10-29T09:00:00.000Z", "new-job")] };
  const report = renderReport({ occurrences: summariseEntries([older, newer]), windowMinutes: 1440, lokiUrl: "x" });
  assert.match(report, /newest\s+= 2026-10-29T09:00:00\.000Z/);
  assert.match(report, /oldest\s+= 2026-10-29T01:00:00\.000Z/);
  assert.match(report, /job=new-job/);
});

test("the Loki query is scoped to the server container, not the namespace", () => {
  // ns `paperclip` also carries every agent pod's own `claude` container. An
  // unscoped query lets agent output match this needle — an agent discussing the
  // event (as this very row does) would be reported as a render that never
  // happened.
  assert.match(LOKI_QUERY, /container="paperclip"/);
  assert.match(LOKI_QUERY, /namespace="paperclip"/);
  assert.match(LOKI_QUERY, /claude_k8s\.data_mount_broad_rw/);
});

test("the Loki needle matches the structured key, not the bare event name", () => {
  // `summariseEntries` counts an unparseable match as FIRED, so a bare-substring
  // needle makes any line that merely QUOTES the event name — an error echoing
  // issue text, a logged request body — a `critical` page. The producer is a
  // single `JSON.stringify({ level, event, ... })`, so the key form is what it
  // actually emits, with no interior spaces.
  assert.match(LOKI_QUERY, /`"event":"claude_k8s\.data_mount_broad_rw"`/);

  // The shape the producer emits must satisfy the needle...
  const needle = LOKI_QUERY.slice(LOKI_QUERY.indexOf("|=") + 2).trim().replaceAll("`", "");
  const emitted = JSON.stringify({
    level: "warn",
    event: "claude_k8s.data_mount_broad_rw",
    reason: "no_claim",
  });
  assert.ok(emitted.includes(needle), `${emitted} does not contain ${needle}`);

  // ...and prose that merely names the event must not.
  const prose = 'error: issue body mentions claude_k8s.data_mount_broad_rw here';
  assert.ok(!prose.includes(needle));
});

test("exit codes are distinct and UNREADABLE is not CLEAR", () => {
  // The workflow branches on these and the alert gives exit 1 and exit 2
  // different alertnames: one means "a broad mount was rendered", the other means
  // "nothing is currently watching for it".
  assert.equal(CLEAR, 0);
  assert.equal(FIRED, 1);
  assert.equal(UNREADABLE, 2);
  assert.notEqual(UNREADABLE, CLEAR);
});

test("the window covers the longest recorded cron gap, and the workflow does not narrow it", () => {
  // 712 minutes: the longest hourly-cron gap in check-scheduled-guard-liveness.mjs.
  assert.ok(DEFAULT_WINDOW_MINUTES > 712, `${DEFAULT_WINDOW_MINUTES} minutes leaves renders unread`);
  const workflow = fs.readFileSync(new URL("../.github/workflows/git-egress-residual-trigger-check.yml", import.meta.url), "utf8");
  // Only a manual dispatch may set it; on the schedule the input is empty.
  assert.deepEqual(
    workflow.match(/^\s*WINDOW_MINUTES:.*$/gm).map((line) => line.trim()),
    ["WINDOW_MINUTES: ${{ inputs.window_minutes }}"],
  );
});

test("a mistyped or over-long manual window fails before the check can page", () => {
  const workflow = fs.readFileSync(new URL("../.github/workflows/git-egress-residual-trigger-check.yml", import.meta.url), "utf8");
  const [step, script] = workflow.match(/- name: Validate the manual window\n[\s\S]*?run: \|\n([\s\S]*?)\n\n/) ?? [];
  assert.ok(step.includes("if: inputs.window_minutes != ''"));
  assert.ok(workflow.indexOf(step) < workflow.indexOf("id: check"), "must run before the check");
  const run = (value) => spawnSync("bash", ["-e", "-c", script], { env: { ...process.env, RAW_WINDOW: value } }).status;
  for (const good of ["1", "1440", "4320"]) assert.equal(run(good), 0, good);
  for (const bad of ["0", "48h", "-5", "1.5", " 60", "010", "4321", "43200", "99999999999999999999"]) {
    assert.equal(run(bad), 1, bad);
  }
});

const ok = { ok: true, json: async () => ({ status: "success" }) };

function scripted(...outcomes) {
  const calls = { count: 0 };
  const fetchImpl = async () => {
    const next = outcomes[Math.min(calls.count++, outcomes.length - 1)];
    if (next instanceof Error) throw next;
    return next;
  };
  return { calls, options: { fetchImpl, delayMs: 0 } };
}

const dropped = () => new TypeError("fetch failed", { cause: { code: "EAI_AGAIN" } });

test("a transient Loki failure is retried instead of reported unreadable", async () => {
  const { calls, options } = scripted(dropped(), { ok: false, status: 503 }, ok);
  assert.deepEqual(await queryLoki("http://loki", options), { status: "success" });
  assert.equal(calls.count, 3);
});

test("a persistent Loki failure still throws, naming the underlying cause", async () => {
  const { calls, options } = scripted(dropped());
  await assert.rejects(queryLoki("http://loki", options), /EAI_AGAIN/);
  assert.equal(calls.count, ATTEMPTS);
});

test("a rejected query is not retried", async () => {
  const { calls, options } = scripted({ ok: false, status: 400 });
  await assert.rejects(queryLoki("http://loki", options), /400/);
  assert.equal(calls.count, 1);
});

// BLO-50610: loki-deny (onprem-k8s) refuses arc-runners on loki:3100; only the loki-read route is admitted.
test("the default Loki URL is the loki-read route, never direct loki:3100", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("./check-git-egress-residual-triggers.mjs", import.meta.url), "utf8");
  assert.match(src, /DEFAULT_LOKI_URL = "http:\/\/loki-read\.monitoring\.svc\.cluster\.local:3100"/);
});

test("the job outlasts every retry, so an unreadable run still reaches the alert step", () => {
  const workflow = readFileSync(new URL("../.github/workflows/git-egress-residual-trigger-check.yml", import.meta.url), "utf8");
  const timeoutMs = Number(/timeout-minutes:\s*(\d+)/.exec(workflow)[1]) * 60_000;
  const worstCaseMs = ATTEMPTS * ATTEMPT_TIMEOUT_MS + (ATTEMPTS - 1) * RETRY_DELAY_MS;
  assert.ok(worstCaseMs > 20 * 60_000, "retries no longer ride out a 20-minute Loki backlog");
  assert.ok(timeoutMs - worstCaseMs >= 5 * 60_000, "no headroom for checkout and the alert push");
});

test("the check runs through a symlink or a relative path, and takes only a whole number of minutes", () => {
  const script = fileURLToPath(new URL("./check-git-egress-residual-triggers.mjs", import.meta.url));
  const dir = fs.mkdtempSync(path.join(tmpdir(), "residual-triggers-"));
  try {
    const link = path.join(dir, "check.mjs");
    fs.symlinkSync(script, link);
    for (const [entry, minutes] of [[link, "0"], [path.relative(dir, script), "0"], [script, "0.5"]]) {
      const env = { ...process.env, LOKI_URL: "not a url", WINDOW_MINUTES: minutes };
      const run = spawnSync(process.execPath, [entry], { cwd: dir, env, encoding: "utf8" });
      assert.equal(run.status, UNREADABLE, `${entry} ${minutes}: ${run.stderr}`);
      assert.match(run.stderr, /positive whole number/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
