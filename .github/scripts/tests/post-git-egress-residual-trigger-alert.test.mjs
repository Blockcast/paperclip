// Coverage for `post-git-egress-residual-trigger-alert.mjs` — PEN-4988.
//
// The alert is the only part of this guard that reaches a human, so the property
// worth pinning is that exit 1 and exit 2 stay DISTINGUISHABLE. Collapsing them
// would report "a broad mount was rendered" when the truth is "nothing is watching
// for one" — a condition nobody has observed.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { renderReport } from "../../../scripts/check-git-egress-residual-triggers.mjs";

import { ALERT_TTL_MS, buildAlert, parseReasons } from "../post-git-egress-residual-trigger-alert.mjs";

const NOW = new Date("2026-10-29T12:00:00.000Z");
const REPORT = [
  "PEN-3183 §7.2 trigger 2 — agent Job rendered a broad data mount",
  "occurrences    = 3",
  "verdict        = fired",
  "reasons        = isolation_disabled, no_claim",
].join("\n");

const base = { detail: REPORT, runUrl: "https://run", repo: "Blockcast/paperclip", now: NOW };

test("exit 1 and exit 2 carry different alertnames", () => {
  assert.equal(buildAlert({ ...base, exitCode: "1" }).labels.alertname, "GitEgressResidualTriggerFired");
  assert.equal(
    buildAlert({ ...base, exitCode: "2" }).labels.alertname,
    "GitEgressResidualTriggerCheckUnreadable",
  );
});

test("anything that is not exactly '1' is treated as unreadable, never as fired", () => {
  // Fail-safe direction: a garbled exit code must not be able to raise the
  // stronger alarm, and must not be silently dropped either.
  for (const exitCode of ["", "0", "2", "nonsense", undefined]) {
    assert.notEqual(buildAlert({ ...base, exitCode }).labels.alertname, "GitEgressResidualTriggerFired");
  }
});

test("the fired alert carries the gate leg, which is the remedy selector", () => {
  const alert = buildAlert({ ...base, exitCode: "1" });
  assert.match(alert.annotations.description, /isolation_disabled, no_claim/);
  assert.match(alert.annotations.description, /ENDS THE RESIDUAL ACCEPTANCE EARLY/);
  assert.match(alert.annotations.summary, /trigger 2 FIRED/);
});

test("a report with no reasons line degrades to a pointer, not to a crash", () => {
  assert.equal(parseReasons("verdict = fired"), null);
  const alert = buildAlert({ ...base, detail: "verdict = fired", exitCode: "1" });
  assert.match(alert.annotations.description, /\(see the run log\)/);
});

test("the unreadable alert says it is NOT a clear verdict", () => {
  const alert = buildAlert({ ...base, exitCode: "2" });
  assert.match(alert.annotations.description, /NOT reporting that/);
  assert.match(alert.annotations.description, /FALSE CLEAR/);
});

test("labels are stable so Alertmanager deduplicates the hourly re-firing", () => {
  // A fired trigger re-fires every hour until someone acts; without stable
  // labels that is a new alert per run.
  const a = buildAlert({ ...base, exitCode: "1" });
  const b = buildAlert({ ...base, exitCode: "1", now: new Date(NOW.getTime() + 3_600_000) });
  assert.deepEqual(a.labels, b.labels);
  assert.equal(a.labels.severity, "critical");
  assert.equal(a.labels.service, "paperclip-git-egress-residual-trigger-check");
});

test("the alert expires, so a resolved trigger stops paging on its own", () => {
  const alert = buildAlert({ ...base, exitCode: "1" });
  assert.equal(new Date(alert.endsAt) - new Date(alert.startsAt), ALERT_TTL_MS);
  // TTL must exceed the hourly cadence or the alert gaps between runs.
  assert.ok(ALERT_TTL_MS > 60 * 60 * 1000);
});

/** Runs the workflow's own check step against a stand-in detector (null = none to load). */
function runCheckStep(detector) {
  const workflow = readFileSync(new URL("../../workflows/git-egress-residual-trigger-check.yml", import.meta.url), "utf8");
  const script = workflow.match(/id: check\n[\s\S]*?run: \|\n([\s\S]*?)\n\n/)[1];
  const dir = mkdtempSync(join(tmpdir(), "egress-check-"));
  try {
    mkdirSync(join(dir, "scripts"));
    if (detector !== null) writeFileSync(join(dir, "scripts/check-git-egress-residual-triggers.mjs"), detector);
    const output = join(dir, "output");
    execFileSync("bash", ["-e", "-c", script], {
      cwd: dir,
      env: { ...process.env, RUNNER_TEMP: dir, GITHUB_OUTPUT: output },
      stdio: "ignore",
    });
    const exitCode = /^exit_code=(.*)$/m.exec(readFileSync(output, "utf8"))[1];
    return { exitCode, detail: readFileSync(join(dir, "residual-trigger.txt"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a detector that throws or fails to load is unreadable, never fired", () => {
  for (const detector of ['throw new Error("boom");', 'await Promise.reject(new Error("boom"));', 'import "./missing.mjs";', "const =", null]) {
    const alert = buildAlert({ ...base, ...runCheckStep(detector) });
    assert.equal(alert.labels.alertname, "GitEgressResidualTriggerCheckUnreadable", String(detector));
  }
});

test("a printed fired verdict still pages as fired through the workflow step", () => {
  const report = renderReport({
    occurrences: [{ ts: "1", reason: "no_claim", jobName: "job", runId: "run" }],
    windowMinutes: 90,
    lokiUrl: "x",
  });
  const detector = `console.log(${JSON.stringify(report)}); process.exit(1);`;
  const alert = buildAlert({ ...base, ...runCheckStep(detector) });
  assert.equal(alert.labels.alertname, "GitEgressResidualTriggerFired");
});

// BLO-69464: a `file://${argv[1]}` main-guard skips main() for any path that
// URL-encodes (space, %), exiting 0 with no alert pushed. Unreachable
// Alertmanager makes a ran-main() observable: it must exit 1, not 0.
test("main() runs when the script path contains a space", () => {
  const dir = mkdtempSync(join(tmpdir(), "egress alert "));
  try {
    const script = join(dir, "post.mjs");
    writeFileSync(script, readFileSync(new URL("../post-git-egress-residual-trigger-alert.mjs", import.meta.url)));
    let status = 0;
    try {
      execFileSync(process.execPath, [script], {
        env: { ...process.env, ALERTMANAGER_URL: "http://127.0.0.1:1", EXIT_CODE: "1" },
        stdio: "pipe",
      });
    } catch (error) {
      status = error.status;
    }
    assert.equal(status, 1, "main() must run and fail delivery, not silently exit 0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("main() runs when the script is invoked through a symlink", () => {
  const dir = mkdtempSync(join(tmpdir(), "egress-link-"));
  try {
    const link = join(dir, "post.mjs");
    symlinkSync(fileURLToPath(new URL("../post-git-egress-residual-trigger-alert.mjs", import.meta.url)), link);
    let status = 0;
    try {
      execFileSync(process.execPath, [link], {
        env: { ...process.env, ALERTMANAGER_URL: "http://127.0.0.1:1", EXIT_CODE: "1" },
        stdio: "pipe",
      });
    } catch (error) {
      status = error.status;
    }
    assert.equal(status, 1, "main() must run via a symlink, not silently exit 0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an exit 0 without a printed clear verdict is unreadable", () => {
  for (const detector of ["", "process.exit(0);"]) {
    // Assert the step's code: the workflow skips the alert entirely on "0".
    assert.equal(runCheckStep(detector).exitCode, "2", JSON.stringify(detector));
  }
});

test("a printed clear verdict stays clear through the workflow step", () => {
  const report = renderReport({ occurrences: [], windowMinutes: 90, lokiUrl: "x" });
  assert.equal(runCheckStep(`console.log(${JSON.stringify(report)});`).exitCode, "0");
});
