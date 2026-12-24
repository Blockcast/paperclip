import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// The repo declares its Vitest projects twice, in two files that no tooling
// reconciles:
//
//   1. vitest.config.ts        -- `projects`, as DIRECTORY paths.
//   2. scripts/run-vitest-stable.mjs -- `nonServerProjects`, as PACKAGE names.
//
// CI never runs (1). Both CI lanes go through (2): `--mode general` invokes
// `--project <name>` once per name in `nonServerProjects`, and `--mode
// serialized` only ever touches the server project. So a package listed in (1)
// but missing from (2) is never executed by CI, and its suite reports green
// because nothing ran it -- indistinguishable, from the outside, from a suite
// that passed.
//
// That is not hypothetical: packages/mcp-server sat in neither list and its
// suites never ran (BLO-20076), and six adapter packages sit in (1) but not (2)
// with 18 tests failing on master unnoticed (BLO-20172).
//
// This test fails when the two lists diverge.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = path.join(repoRoot, "scripts", "run-vitest-stable.mjs");
const vitestConfig = path.join(repoRoot, "vitest.config.ts");

// Packages that are in vitest.config.ts but deliberately NOT yet run by CI.
// Every entry needs a tracking issue; keep this empty unless a package has an
// explicit, temporary exception.
const KNOWN_UNCOVERED = new Map();

function readConfiguredProjectDirs() {
  const source = readFileSync(vitestConfig, "utf8");
  const block = /projects:\s*\[([\s\S]*?)\]/.exec(source);
  assert.ok(block, `could not locate the \`projects\` array in ${vitestConfig}`);
  const dirs = [...block[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  assert.ok(dirs.length > 0, "expected vitest.config.ts to declare at least one project");
  return dirs;
}

function packageNameFor(projectDir) {
  const manifest = path.join(repoRoot, projectDir, "package.json");
  return JSON.parse(readFileSync(manifest, "utf8")).name;
}

function driverProjects() {
  const result = spawnSync(process.execPath, [script, "--mode", "general", "--dry-run"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `dry run failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

// The serialized lane and the general-server group both run this project; it is
// never enumerated in nonServerProjects.
const SERVER_PROJECT = "@paperclipai/server";

test("every project in vitest.config.ts is actually executed by the CI driver", () => {
  const dryRun = driverProjects();
  const executed = new Set([...dryRun.nonServerProjects, SERVER_PROJECT]);

  const uncovered = readConfiguredProjectDirs()
    .map((dir) => ({ dir, name: packageNameFor(dir) }))
    .filter(({ name }) => !executed.has(name) && !KNOWN_UNCOVERED.has(name));

  assert.deepEqual(
    uncovered,
    [],
    `These packages are declared in vitest.config.ts but no CI lane runs them, so their ` +
      `tests silently never execute. Add each package name to \`nonServerProjects\` in ` +
      `scripts/run-vitest-stable.mjs, or record it in KNOWN_UNCOVERED with a tracking issue:\n` +
      uncovered.map(({ dir, name }) => `  - ${name} (${dir})`).join("\n"),
  );
});

test("packages/mcp-server is wired into both lists", () => {
  // Regression lock for BLO-20076. Asserted by name rather than left to the
  // generic sweep above so that a future edit to KNOWN_UNCOVERED cannot quietly
  // re-exempt the package this test was written for.
  const dirs = readConfiguredProjectDirs();
  assert.ok(
    dirs.includes("packages/mcp-server"),
    "packages/mcp-server must stay in the vitest.config.ts projects array",
  );
  assert.ok(
    driverProjects().nonServerProjects.includes("@paperclipai/mcp-server"),
    "@paperclipai/mcp-server must stay in nonServerProjects; without it CI runs nothing",
  );
  assert.ok(
    !KNOWN_UNCOVERED.has("@paperclipai/mcp-server"),
    "@paperclipai/mcp-server must not be added to KNOWN_UNCOVERED",
  );
});

test("KNOWN_UNCOVERED has no stale entries", () => {
  const dryRun = driverProjects();
  const configured = new Set(readConfiguredProjectDirs().map(packageNameFor));

  for (const [name, issue] of KNOWN_UNCOVERED) {
    assert.ok(
      configured.has(name),
      `${name} is exempted in KNOWN_UNCOVERED but is no longer in vitest.config.ts -- drop the entry (${issue})`,
    );
    assert.ok(
      !dryRun.nonServerProjects.includes(name),
      `${name} is now executed by CI -- remove it from KNOWN_UNCOVERED and close ${issue}`,
    );
  }
});

test("every driver project name resolves to a real workspace package", () => {
  const dryRun = driverProjects();
  const configured = new Set(readConfiguredProjectDirs().map(packageNameFor));

  // A typo'd or renamed entry in nonServerProjects makes `--project <name>`
  // match nothing. Vitest treats that as a hard error today, but only if the
  // lane happens to run -- assert it up front instead.
  const unknown = dryRun.nonServerProjects.filter((name) => !configured.has(name));
  assert.deepEqual(
    unknown,
    [],
    `nonServerProjects names no project declared in vitest.config.ts: ${unknown.join(", ")}`,
  );
});

// ---------------------------------------------------------------------------
// The sweep above reconciles two hand-maintained lists against each other. That
// closes the "declared in (1), missing from (2)" spelling of the bug -- but not
// the bug. A package in NEITHER list is invisible to it, because the sweep only
// ever iterates over vitest.config.ts. That is the exact shape BLO-20076 was
// filed for ("packages/mcp-server sat in neither list") and the exact shape
// that recurred: packages/mcp-gateway sat in neither list, so no CI lane ran a
// single one of the 4 suites / 106 tests it owns on this tree (circuit-breaker,
// server, session-keepalive, upstreams -- verified executing as of this commit).
//
// The k8s MCP secret scrubber's own suite is NOT among them: response-scrub.ts
// and its test land with #1449 and are not on master yet. Wiring the package
// here is precisely what makes that suite execute the moment it merges, rather
// than arriving into the same silence. Do not read this test as evidence the
// scrubber is currently covered -- it is not, and PEN-2491 stays open for the
// separate reason that pr.yml is `pull_request: branches: [master]`, so #1449
// itself still merges into its stack branch with no package tests run at all.
//
// So the authority for "does this package need to be executed?" cannot be
// either list. It has to be the filesystem: a package that owns test files is
// a package whose tests must run. This test walks the workspace and holds that
// line, which makes the invariant closed under adding a new package rather
// than closed under one remembered spelling.
// ---------------------------------------------------------------------------

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
  ".vite",
]);

const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;

// Packages whose tests DO run, just not through the Vitest project lane this
// file governs. Verified, not assumed -- see PEN-2491.
const EXECUTED_BY_ANOTHER_LANE = new Map([
  // Deliberately outside the pnpm workspace; pr.yml's `Vendored claude_k8s
  // adapter` job installs it and runs `npm test` on its own.
  ["paperclip-adapter-claude-k8s", "pr.yml :: vendor_claude_k8s"],
  // Same arrangement, added by PEN-3916 when this adapter was vendored in-tree.
  // EXECUTED_BY_ANOTHER_LANE, not UNEXECUTED_WITH_TESTS: the lane really does
  // install it and run `npm test` (674 tests), so this is a true statement
  // about where the suite runs, not debt parked on the ratchet.
  ["paperclip-adapter-opencode-k8s", "pr.yml :: vendor_opencode_k8s"],
  // The root package owns ~96 node:test files under scripts/, .github/scripts/
  // and deploy/helm/. Those run through the enumerated `node --test` steps in
  // pr.yml's policy job, not through Vitest. NOTE: this sweep does not verify
  // that enumeration is complete -- it only declines to claim the root package
  // is untested.
  ["paperclip", "pr.yml :: policy (node --test steps)"],
  // PEN-2506. The nine packages below are the two pnpm-workspace.yaml `!`
  // plugin exclusions -- `sandbox-providers/**` and
  // plugin-orchestration-smoke-example. They are NOT workspace members, so
  // root `pnpm install` never installs their deps and a root Vitest project
  // pointed at them cannot resolve those imports: the two-list fix that closed
  // BLO-20076 and PEN-2491 is structurally unavailable here, which is why they
  // were parked as debt rather than wired up.
  //
  // They stopped being debt on 2026-09-19. BLO-34222 added
  // .github/workflows/sandbox-provider-tests.yml, which discovers every
  // package under both roots (not an enumerated list) and runs each one's
  // `test` script after building the SDK they import. Verified executing, not
  // assumed: run 40229751677 reports "Ran 9 package(s); 0 failed", with
  // kubernetes at 18 test files and cloudflare/bridge-template at 4.
  //
  // They sat in UNEXECUTED_WITH_TESTS for the five weeks after that anyway,
  // because nothing reconciles this list against workflows other than pr.yml.
  // A false "no lane runs this" is not harmless: it is an open invitation to
  // build the lane that already exists, which is exactly what it cost before
  // this correction landed.
  ["@paperclipai/plugin-kubernetes", "sandbox-provider-tests.yml :: tests"],
  ["@paperclipai/plugin-cloudflare-sandbox", "sandbox-provider-tests.yml :: tests"],
  ["paperclip-cloudflare-sandbox-bridge-template", "sandbox-provider-tests.yml :: tests"],
  ["@paperclipai/plugin-daytona", "sandbox-provider-tests.yml :: tests"],
  ["@paperclipai/plugin-e2b", "sandbox-provider-tests.yml :: tests"],
  ["@paperclipai/plugin-exe-dev", "sandbox-provider-tests.yml :: tests"],
  ["@paperclipai/plugin-modal", "sandbox-provider-tests.yml :: tests"],
  ["@paperclipai/plugin-novita-sandbox", "sandbox-provider-tests.yml :: tests"],
  ["@paperclipai/plugin-orchestration-smoke-example", "sandbox-provider-tests.yml :: tests"],
]);

// Packages that own test files but that no CI lane executes. This list is a
// RATCHET, not an allowlist: it records pre-existing debt so that no NEW
// package can join the invisible set silently. Entries may be removed (by
// wiring the package up) but adding one is a deliberate, reviewable act and
// needs a tracking issue.
//
// PEN-2506 drained this list to EMPTY. The twelve that left were ordinary
// pnpm workspace members, so the two-list fix (vitest.config.ts +
// `nonServerProjects`) was available for each, and every one was run before
// being claimed -- through the root `--project` path the CI driver uses, not
// standalone. Eleven of them (53 test files / 640 tests) were confirmed in CI
// run 40696778970, `General tests (workspaces-b)`, by reading the package
// names out of the lane log. The twelfth, @paperclipai/plugin-llm-wiki
// (3 files / 101 tests), was verified locally through that same `--project`
// path; its first CI run is this change.
//
// The security-relevant ones among them were NOT the kubernetes set that row
// was filed about. They were paperclip-plugin-slack --
// signature-verification.test.ts (HMAC over the original bytes, stale
// timestamps, length mismatch, fail-closed on an unreadable secret) and
// interaction-tenant-scope.test.ts (BLO-21083: a delivery is never served
// under another company's token or signing secret) -- plus
// paperclip-plugin-gbrain's oauth-client-manager.test.ts. Those are
// inbound-request authentication and cross-tenant isolation controls, and
// nothing ran them.
//
// The nine workspace-EXCLUDED packages that used to sit here -- the sandbox
// providers and plugin-orchestration-smoke-example, including the
// @paperclipai/plugin-kubernetes set -- have moved to
// EXECUTED_BY_ANOTHER_LANE. They were never unexecuted debt after 2026-09-19,
// and this list said otherwise for five weeks. See the note there.
//
// The last entry to leave was @paperclipai/plugin-llm-wiki, and the reason
// recorded here for keeping it was WRONG in a way worth preserving. It read
// "there is no DOM, and neither jsdom nor happy-dom is declared". The second
// half was TRUE and the conclusion drawn from it was not:
// tests/wiki-route-sidebar-ui.spec.ts carries its own
// `// @vitest-environment jsdom` docblock, and jsdom resolves anyway -- as a
// phantom dependency, hoisted into node_modules/.pnpm/node_modules off
// `server`'s declaration -- so `document` was defined the whole time. That is
// PEN-4930, tracked separately in #3072: that PR declares jsdom on the two
// packages whose tests request it and adds a sweep to this file for any
// package that requests a non-node environment without declaring what
// provides it. Whether that has landed here is answered by those packages'
// package.json files and by whether that sweep is present below -- not by
// this note, which deliberately does not assert it, because the merge order
// of this branch and #3072 is not fixed and a note tracking it would be
// wrong half the time. The 16 failures were "TypeError: act is not a
// function" because React only exports `act` from
// cjs/react.development.js and react/index.js selects the production build
// when process.env.NODE_ENV === "production" -- which is ambient in an agent
// sandbox, but is NOT what CI does: runVitest in run-vitest-stable.mjs sets
// NODE_ENV: "test" for every child. The suite passes 101/101 under NODE_ENV
// of test, development, or unset. Pinned in the package's own vitest.config.ts
// so a direct `pnpm test` cannot inherit production and reproduce the ghost.
//
// The lesson for this file: an entry here is a claim about CI, so verify it
// the way CI runs it. A failure reproduced only in an agent shell is evidence
// about the shell.
//
// Keep this empty. A new entry is a [packageName, trackingIssue] pair -- the
// issue is not optional, and the sweep below prints it in the failure message:
//   const UNEXECUTED_WITH_TESTS = new Map([["@scope/pkg", "ABC-123"]]);
const UNEXECUTED_WITH_TESTS = new Map([]);

function collectWorkspace(dir, packageDirs, testFiles) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      collectWorkspace(path.join(dir, entry.name), packageDirs, testFiles);
    } else if (entry.isFile()) {
      if (entry.name === "package.json") packageDirs.add(dir);
      else if (TEST_FILE.test(entry.name)) testFiles.push(path.join(dir, entry.name));
    }
  }
}

// Attribute each test file to the nearest enclosing package.json, so a suite
// under packages/foo/test/unit/ counts for packages/foo and a nested template
// package counts for itself.
function packagesOwningTests() {
  const packageDirs = new Set();
  const testFiles = [];
  collectWorkspace(repoRoot, packageDirs, testFiles);

  const owners = new Set();
  for (const file of testFiles) {
    let dir = path.dirname(file);
    while (dir.startsWith(repoRoot)) {
      if (packageDirs.has(dir)) {
        owners.add(dir);
        break;
      }
      dir = path.dirname(dir);
    }
  }

  return [...owners]
    .map((dir) => {
      let name;
      try {
        name = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")).name;
      } catch {
        return null;
      }
      return name ? { name, dir: path.relative(repoRoot, dir) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name));
}

test("every workspace package that owns test files is executed by a CI lane", () => {
  const executed = new Set([...driverProjects().nonServerProjects, SERVER_PROJECT]);

  const invisible = packagesOwningTests().filter(
    ({ name }) =>
      !executed.has(name) &&
      !UNEXECUTED_WITH_TESTS.has(name) &&
      !EXECUTED_BY_ANOTHER_LANE.has(name),
  );

  assert.deepEqual(
    invisible,
    [],
    `These packages own test files but no CI lane runs them, so their suites report ` +
      `green because nothing executed them:\n` +
      invisible.map(({ name, dir }) => `  - ${name} (${dir})`).join("\n") +
      `\n\nWire each one into BOTH vitest.config.ts and \`nonServerProjects\` in ` +
      `scripts/run-vitest-stable.mjs. If it genuinely cannot run in CI yet, add it to ` +
      `UNEXECUTED_WITH_TESTS with a tracking issue -- but that is debt, not a fix.`,
  );
});

test("packages/mcp-gateway is wired into both lists", () => {
  // Regression lock for PEN-2491, mirroring the BLO-20076 lock above. The
  // gateway is the agent-facing k8s MCP proxy, and the incoming
  // response-scrub.test.ts (#1449) will test a secret-redaction control, so
  // "green but never executed" is a security signal failure here, not just a
  // coverage gap. This lock keeps the package wired so that suite runs on
  // arrival.
  assert.ok(
    readConfiguredProjectDirs().includes("packages/mcp-gateway"),
    "packages/mcp-gateway must stay in the vitest.config.ts projects array",
  );
  assert.ok(
    driverProjects().nonServerProjects.includes("@paperclipai/mcp-gateway"),
    "@paperclipai/mcp-gateway must stay in nonServerProjects; without it CI runs nothing",
  );
  assert.ok(
    !UNEXECUTED_WITH_TESTS.has("@paperclipai/mcp-gateway"),
    "@paperclipai/mcp-gateway must not be exempted in UNEXECUTED_WITH_TESTS",
  );
});

// Everything from a top-level `jobs:` key up to the next top-level key, or
// null when the file declares none. Bounded rather than "rest of file" so a
// workflow that puts another top-level key after `jobs:` cannot smuggle a
// match back in.
function jobsSectionOf(source) {
  const start = source.match(/^jobs:[ \t]*$/m);
  if (!start) return null;
  const rest = source.slice(start.index + start[0].length);
  const next = rest.match(/^[A-Za-z_][A-Za-z0-9_-]*:/m);
  return next ? rest.slice(0, next.index) : rest;
}

// A job key is interpolated into a RegExp below; YAML permits characters that
// are regex metacharacters, and an unescaped one would silently change what
// the guard accepts.
function escapeForRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("every EXECUTED_BY_ANOTHER_LANE claim names a job that exists", () => {
  // EXECUTED_BY_ANOTHER_LANE is the one list in this file that asserts
  // coverage rather than its absence, and nothing checked it. That asymmetry
  // is not academic: for five weeks UNEXECUTED_WITH_TESTS claimed nine
  // packages were run by no lane while sandbox-provider-tests.yml was running
  // all nine, because no test reconciles either list against a workflow other
  // than pr.yml. A wrong entry here is worse than a wrong entry there -- it
  // exempts a package from the sweep above, so a renamed or deleted job
  // silently stops running its tests and this file reports clean.
  //
  // This asserts the job KEY is declared in the workflow the entry names,
  // which is what makes the claim falsifiable at review time. It cannot prove
  // the job ran, or that it ran this package's tests -- only that the lane
  // being cited exists.
  const workflows = path.join(repoRoot, ".github", "workflows");

  for (const [name, lane] of EXECUTED_BY_ANOTHER_LANE) {
    const [file, job] = lane.split(" :: ");
    assert.ok(file && job, `${name}: lane must read "<workflow>.yml :: <job key>", got "${lane}"`);

    let source;
    try {
      source = readFileSync(path.join(workflows, file), "utf8");
    } catch {
      assert.fail(
        `${name} is exempted from the unexecuted-package sweep on the claim that ` +
          `${file} runs it, but .github/workflows/${file} does not exist.`,
      );
    }

    // Strip any parenthetical detail, e.g. "policy (node --test steps)".
    const jobKey = job.replace(/\s*\(.*$/, "").trim();

    // Scope the search to the `jobs:` block. Matching `^  <key>:$` against the
    // whole file also accepts any OTHER two-space-indented mapping key -- most
    // damagingly the trigger names under `on:`, so a claim of
    // "pr.yml :: pull_request" or ":: merge_group" would pass and exempt a
    // package from the sweep above on the strength of something that is not a
    // job at all. Verified against pr.yml, where `pull_request:` sits at
    // exactly two spaces (line 4).
    const jobsBlock = jobsSectionOf(source);
    assert.ok(
      jobsBlock !== null,
      `${name} cites ${file}, but that workflow has no top-level \`jobs:\` block.`,
    );
    assert.match(
      jobsBlock,
      new RegExp(`^  ${escapeForRegExp(jobKey)}:$`, "m"),
      `${name} is exempted from the unexecuted-package sweep on the claim that ` +
        `\`${jobKey}\` in ${file} runs it, but that workflow declares no such job. ` +
        `Either the job was renamed or removed -- in which case this package's tests ` +
        `are silently not running -- or the claim was never true.`,
    );
  }
});

test("UNEXECUTED_WITH_TESTS has no stale entries", () => {
  const executed = new Set([...driverProjects().nonServerProjects, SERVER_PROJECT]);
  const owning = new Set(packagesOwningTests().map(({ name }) => name));

  for (const [name, issue] of UNEXECUTED_WITH_TESTS) {
    assert.ok(
      owning.has(name),
      `${name} is exempted but no longer owns test files -- drop the entry (${issue})`,
    );
    assert.ok(
      !executed.has(name),
      `${name} is now executed by CI -- remove it from UNEXECUTED_WITH_TESTS and close ${issue}`,
    );
  }
});

// ---------------------------------------------------------------------------
// The sweeps above answer "does this package's suite run at all?". This one
// answers the next question: does it run with a timeout budget anyone chose?
//
// Under Vitest 4 `projects`, a root CLI `--testTimeout` reaches a project's
// resolved config but `--hookTimeout` does not. Measured on vitest 4.1.8
// against packages/db, which declares neither (BLO-37184, 2026-09-27):
//
//   --testTimeout=30000  -> a 7s test passes
//   --testTimeout=1000   -> "Test timed out in 1000ms."
//   (no flag)            -> "Test timed out in 5000ms."
//   --hookTimeout=60000  -> "Hook timed out in 10000ms."
//   --hookTimeout=2000   -> "Hook timed out in 10000ms."   <- tightening ignored too
//   (no flag)            -> "Hook timed out in 10000ms."
//
// run-vitest-stable.mjs passed both flags to every general-workspaces-b
// project for months, so the hook half was inert the whole time and the
// packages it appeared to cover looked handled while running on the bare 10s
// default. That is what made BLO-36739's alertmanager flake hard to diagnose,
// and it is why a flag that READS as protection is worse than no flag.
//
// A hook budget only binds from the package's own vitest.config.ts (verified:
// `hookTimeout: 30_000` there makes a 12s hook pass under `--project`). A
// package that boots a real or WASM Postgres without one is a merge-queue
// ejection waiting to happen -- BLO-37114 measured 6 of 12 `merge_group`
// failures as one package's `beforeEach` missing the 10s deadline, each
// ejection costing a full re-traverse of a ~64-deep queue.
//
// So: boot embedded Postgres in a test file, declare a budget. Both halves are
// required, not just the hook one, so this stays correct if the root
// `--testTimeout` is ever dropped as well.
// ---------------------------------------------------------------------------

const EMBEDDED_POSTGRES = /startEmbeddedPostgresTestDatabase|@electric-sql\/pglite|\bPGlite\b/;

function testFilesUnder(dir) {
  const packageDirs = new Set();
  const testFiles = [];
  collectWorkspace(dir, packageDirs, testFiles);
  return testFiles;
}

function bootsEmbeddedPostgres(projectDir) {
  return testFilesUnder(path.join(repoRoot, projectDir)).some((file) =>
    EMBEDDED_POSTGRES.test(readFileSync(file, "utf8")),
  );
}

function declaredTimeouts(projectDir) {
  let source;
  try {
    source = readFileSync(path.join(repoRoot, projectDir, "vitest.config.ts"), "utf8");
  } catch {
    return { testTimeout: false, hookTimeout: false, config: false };
  }
  // Strip `//` comments first, as the sibling guard in
  // run-vitest-stable-shard.test.mjs does. These configs carry long comments
  // that name both knobs, so a commented-out `// testTimeout: 5_000,` -- or
  // prose merely discussing one -- would otherwise register as declared. That
  // is a fail-open inside a test whose whole purpose is catching fail-open
  // protection.
  const code = source.replace(/^\s*\/\/.*$/gm, "");
  return {
    config: true,
    testTimeout: /\btestTimeout\s*:/.test(code),
    hookTimeout: /\bhookTimeout\s*:/.test(code),
  };
}

test("every project that boots embedded Postgres sets its own test/hook timeouts", () => {
  const offenders = readConfiguredProjectDirs()
    .filter(bootsEmbeddedPostgres)
    .map((dir) => ({ dir, ...declaredTimeouts(dir) }))
    .filter(({ testTimeout, hookTimeout }) => !testTimeout || !hookTimeout);

  assert.deepEqual(
    offenders,
    [],
    `These Vitest projects boot embedded Postgres but declare no timeout budget of their own, ` +
      `so they run on Vitest's 5s test / 10s hook defaults. A root CLI --hookTimeout cannot fix ` +
      `this -- it is inert under Vitest 4 \`projects\` (BLO-37184). Set both in the package's own ` +
      `vitest.config.ts, as server/vitest.config.ts does:\n` +
      offenders
        .map(
          ({ dir, config, testTimeout, hookTimeout }) =>
            `  - ${dir} (${config ? `missing ${[!testTimeout && "testTimeout", !hookTimeout && "hookTimeout"].filter(Boolean).join(" + ")}` : "no vitest.config.ts"})`,
        )
        .join("\n"),
  );
});

test("the embedded-Postgres detector is not vacuous", () => {
  // Positive control. Without it, a rename of `startEmbeddedPostgresTestDatabase`
  // or a move of the PGlite import would make the sweep above pass by matching
  // nothing at all -- the same fail-open shape the inert CLI flags had.
  //
  // Both alternation branches need an anchor, because they are matched by
  // disjoint sets of packages. `server` and `packages/db` match solely via
  // `startEmbeddedPostgresTestDatabase`; `paperclip-plugin-alertmanager` has
  // zero hits on that name and is found only by the PGlite branch. Asserting
  // the first two alone would leave the PGlite branch uncontrolled, so
  // alertmanager could silently drop out of the sweep -- and it is the package
  // responsible for most of the merge-queue ejections this guard exists for.
  const boots = readConfiguredProjectDirs().filter(bootsEmbeddedPostgres);
  assert.ok(
    boots.includes("server") &&
      boots.includes("packages/db") &&
      boots.includes("packages/plugins/paperclip-plugin-alertmanager"),
    `expected the detector to find server, packages/db and ` +
      `packages/plugins/paperclip-plugin-alertmanager (the latter pins the PGlite ` +
      `branch), got: ${boots.join(", ") || "(none)"}`,
  );
});

// ---------------------------------------------------------------------------
// PEN-4930: a test file may opt itself into a non-`node` Vitest environment
// with a `// @vitest-environment <name>` docblock, or a package may set
// `environment:` in its own vitest.config.ts. Either way Vitest then imports
// the package that implements that environment -- `jsdom` for jsdom. That
// import is satisfied by whatever is reachable from the package's
// node_modules, which under pnpm includes anything hoisted into
// node_modules/.pnpm/node_modules by some *other* importer.
//
// So a package can run its whole DOM suite green while declaring nothing. That
// is what @paperclipai/plugin-llm-wiki and @paperclipai/ui were doing: 215
// jsdom docblocks between them, and the only importer declaring `jsdom` was
// `server`. Two costs, and the second is the one that justifies a guard here:
//
//   1. Fragility. `server` dropping jsdom, or a second version arriving and
//      stopping the hoist, turns these lanes red with nothing in their own
//      diff to explain it -- and the lane names a package the author never
//      touched.
//   2. Audit fidelity. Per-package CVE audit and SBOM generation enumerate
//      DECLARED dependencies. A package that loads jsdom without declaring it
//      does not carry jsdom in its dependency set, so a jsdom advisory does
//      not attribute to it. jsdom is an HTML/CSS/URL parser with a non-trivial
//      advisory history; this repo already pins `jsdom>undici` in the root
//      package.json overrides, which is precisely the kind of remediation that
//      has to be able to find every package it applies to.
//
// Neither cost is an exploitable vulnerability -- the package is pinned and
// integrity-hashed in pnpm-lock.yaml, and the hoist introduces no substitution
// vector. This is Low-severity hygiene, and the reason it is mechanical rather
// than a one-time fix is that the one-time fix does not survive: the next
// plugin to add a DOM spec reintroduces it silently, exactly as these two did.
// The sweep is the whole point. Fixing the two packages without it would be
// closing the instance and leaving the class open.

const ENVIRONMENT_PROVIDERS = new Map([
  ["jsdom", "jsdom"],
  ["happy-dom", "happy-dom"],
  ["edge-runtime", "@edge-runtime/vm"],
]);

const ENVIRONMENT_DOCBLOCK = /^\s*\/\/\s*@vitest-environment\s+([\w-]+)/m;
const ENVIRONMENT_CONFIG = /\benvironment:\s*["']([\w-]+)["']/;

// Attribute every test file to its nearest enclosing package.json, the same
// way packagesOwningTests() does, but keep the files so each environment
// request can be reported against the package that has to declare it.
function environmentRequestsByPackage() {
  const packageDirs = new Set();
  const testFiles = [];
  collectWorkspace(repoRoot, packageDirs, testFiles);

  const requests = new Map();
  const record = (dir, environment, source) => {
    if (!dir || environment === "node") return;
    if (!requests.has(dir)) requests.set(dir, new Map());
    const perDir = requests.get(dir);
    if (!perDir.has(environment)) perDir.set(environment, path.relative(repoRoot, source));
  };
  const ownerOf = (file) => {
    let dir = path.dirname(file);
    while (dir.startsWith(repoRoot)) {
      if (packageDirs.has(dir)) return dir;
      dir = path.dirname(dir);
    }
    return null;
  };

  for (const file of testFiles) {
    const match = ENVIRONMENT_DOCBLOCK.exec(readFileSync(file, "utf8"));
    if (match) record(ownerOf(file), match[1], file);
  }

  // The second opt-in door: a package-level default in its own vitest.config.
  for (const dir of packageDirs) {
    for (const name of ["vitest.config.ts", "vitest.config.mts", "vitest.config.js"]) {
      const config = path.join(dir, name);
      let source;
      try {
        source = readFileSync(config, "utf8");
      } catch {
        continue;
      }
      const match = ENVIRONMENT_CONFIG.exec(source);
      if (match) record(dir, match[1], config);
    }
  }

  return requests;
}

function declaredDependencies(dir) {
  const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  return new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
  ]);
}

test("every package requesting a non-node Vitest environment declares the package providing it", () => {
  const offenders = [];
  const unknown = [];

  for (const [dir, environments] of environmentRequestsByPackage()) {
    const declared = declaredDependencies(dir);
    for (const [environment, source] of environments) {
      const provider = ENVIRONMENT_PROVIDERS.get(environment);
      if (!provider) {
        unknown.push({ environment, source });
        continue;
      }
      if (!declared.has(provider)) {
        offenders.push({ dir: path.relative(repoRoot, dir), environment, provider, source });
      }
    }
  }

  // Fail closed on an environment this map has never seen rather than waving
  // it through. A new environment is a deliberate act by someone who is right
  // here in this file's failure message; an unrecognised name silently scoring
  // as "fine" is the exact fail-open shape the sweep exists to remove.
  assert.deepEqual(
    unknown,
    [],
    `Unrecognised Vitest environment(s). Add the package that implements each one to ` +
      `ENVIRONMENT_PROVIDERS above so this sweep can check it is declared:\n` +
      unknown.map(({ environment, source }) => `  - "${environment}" requested by ${source}`).join("\n"),
  );

  assert.deepEqual(
    offenders,
    [],
    `These packages run tests in a non-node Vitest environment but do not declare the package ` +
      `that provides it. Today it resolves only because pnpm hoists some other importer's copy ` +
      `into node_modules/.pnpm/node_modules -- a phantom dependency, which breaks when that ` +
      `other importer changes and which hides the package from per-package CVE audit and SBOM ` +
      `output. Add it to the package's own devDependencies and regenerate pnpm-lock.yaml:\n` +
      offenders
        .map(
          ({ dir, environment, provider, source }) =>
            `  - ${dir} requests "${environment}" (${source}) but does not declare "${provider}"`,
        )
        .join("\n"),
  );
});

test("the Vitest-environment detector is not vacuous", () => {
  // Positive control, same reasoning as the embedded-Postgres one above. Both
  // regexes are load-bearing and neither is exercised by the assertion when
  // the repo is clean -- a passing sweep is equally consistent with "every
  // package declares its environment" and "the docblock regex matches
  // nothing". These packages are the repo's only jsdom consumers, so
  // naming them pins the docblock branch against a silent rename.
  const requests = environmentRequestsByPackage();
  const jsdomConsumers = [...requests]
    .filter(([, environments]) => environments.has("jsdom"))
    .map(([dir]) => path.relative(repoRoot, dir))
    .sort();

  assert.deepEqual(
    jsdomConsumers,
    ["packages/plugins/paperclip-plugin-linear", "packages/plugins/plugin-llm-wiki", "ui"],
    `expected the sweep to find the packages whose tests request jsdom; if a package ` +
      `legitimately gained or lost jsdom specs, update this control -- do not delete it`,
  );
});

// ---------------------------------------------------------------------------
// The sweep above asks "did anyone CHOOSE a budget?" -- a boolean. PEN-6254 is
// the next question, and a declared budget does not answer it: does the budget
// that actually binds the embedded-Postgres startup EXCEED it?
//
// #3530 was evicted from the merge queue on 2026-11-09 by
// `cost-events-company-issue-index-migration.test.ts` reporting "Test timed out
// in 60000ms" -- in a package that passes the sweep above, on a suite unchanged
// on master since 2026-10-20, at a head that had passed the same suite 19 h
// earlier. Nothing about the diff was involved.
//
// Two facts compose into that, and neither is visible from the config alone:
//
//   1. BLO-17026 measured embedded-Postgres startup at ~40 s on the contended
//      ARC pool, and server/vitest.config.ts records the remedy -- lift the
//      baseline AND "the tight per-test overrides in the embedded-postgres
//      suites are raised alongside this lift, since Vitest honors a per-test
//      timeout over the global".
//   2. WHICH budget carries that startup depends on WHERE the boot sits.
//      Counted 2026-11-09 over every body/hook that constructs one: server
//      boots in a HOOK 315 times against 41 bodies, so its 120 s `hookTimeout`
//      carries it; packages/db is the mirror image at 133 bodies against 2
//      hooks, so there it lands in `testTimeout`.
//
// packages/db had copied server's 60 s/120 s pair without copying server's
// SHAPE, and 63 per-test overrides then re-pinned the binding budget to 60 s
// one level below the config -- the same defeat PEN-6181 found in CI job
// budgets, where a step-level `timeout-minutes` undercut a guard that only read
// job-level ones. A guard that reads the config and stops is defeated by an
// override it never looks at.
//
// So this sweep resolves the EFFECTIVE budget of every booting test body --
// the per-test override where one exists, the project config otherwise -- and
// holds it to the floor `cli` already reached by measurement for exactly this
// shape ("embedded-postgres startup + reseed can take ~40s under load -- well
// past the previous 60s ceiling").
//
// This is NOT a hang detector and must not be re-tuned as one: pr.yml's job
// `timeout-minutes` is the hang detector (BLO-35615). A per-test budget's only
// job is to exceed the fixed setup cost inside it, so that a red here means the
// code is wrong rather than the pool is busy.
// ---------------------------------------------------------------------------

const EMBEDDED_POSTGRES_BODY_FLOOR_MS = 120_000;

// Deliberately narrower than EMBEDDED_POSTGRES above, which answers "does this
// file mention embedded Postgres at all?". Here the question is "does this body
// START one?", so it matches a CONSTRUCTION call only. An earlier draft of this
// guard reused the broad pattern and scored every helper taking a `pg: PGlite`
// PARAMETER as a booting one, which inflated one package from 7 booting bodies
// to 77 and would have raised budgets on tests that boot nothing -- the
// unjustified-raise this guard exists to make unnecessary.
const BOOTS_EMBEDDED_POSTGRES = /startEmbeddedPostgresTestDatabase\s*\(|new\s+PGlite\s*\(/;

function matchingParen(code, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < code.length; index += 1) {
    if (code[index] === "(") depth += 1;
    else if (code[index] === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Reading a hook's / a test's timeout ARGUMENT.
//
// THREE outcomes, and the third one is the whole point. `budgetArgument`
// returns a NUMBER for a budget it could evaluate, `null` when the call passes
// no budget at all (so it genuinely inherits the project config), and
// UNKNOWN_BUDGET when a budget IS passed in a spelling this scanner cannot
// evaluate.
//
// Collapsing that third case into `null` is what made all three floor sweeps
// below fail OPEN: `null` is scored as "inherits the project's 120s", i.e. a
// PASS, so the exact cap these guards exist to catch -- spelled
// `}, HOOK_TIMEOUT_MS)` or `}, { timeout: 30_000 })` rather than `}, 30_000)`
// -- walked straight through every one of them. The first draft read the
// budget with `/,(\s*)([0-9_]+)(\s*,?\s*)\)$/` over the last 40 characters of
// the call, which matches a numeric literal and nothing else (PEN-6772).
//
// UNKNOWN_BUDGET is a floor violation everywhere below. A budget the guard
// cannot read is not a budget the guard has cleared.
const UNKNOWN_BUDGET = "unknown";

/** How a budget reads in an offender message. */
function budgetLabel(budgetMs) {
  if (budgetMs === UNKNOWN_BUDGET) return "an unreadable budget";
  if (budgetMs === null) return "no budget";
  return `${budgetMs}ms`;
}

// Blank out `//` and `/* */` comments, leaving a string of the SAME LENGTH so
// any index taken on the result still addresses the original. String and
// template literals are respected, so a `//` inside a URL is not a comment --
// and, the direction that matters here, an apostrophe inside a comment is not
// a string.
//
// `clean` is false when the scan ends inside a string or an unterminated block
// comment. Every caller must treat that as unreadable rather than as a clean
// parse of what it managed to see: a half-parsed argument list is exactly the
// input that produced the fail-open below.
// Does a `/` at `index` open a REGEX literal rather than a division? The
// standard lexer heuristic: look back at the last non-whitespace character. A
// regex can only appear where a VALUE may start, so after an operator, an
// opening bracket, a comma or a statement end -- never after an identifier,
// a number, or a closing bracket, where `/` must be division.
//
// This matters because a regex can CONTAIN `//`. `pathname.replace(/^\\//, "")`
// is live in `packages/db/src/client.test.ts`, and reading its `\\//` as the
// start of a line comment blanks the rest of the line -- including the `)` --
// which unbalances the call and reports a correctly-budgeted body as
// unreadable. That is a FALSE ALARM, and this guard fails closed, so a false
// alarm reds the build for everyone. Measured: 3 such sites before this.
const VALUE_POSITION_PREFIX = /[(,=:[!&|?{};+\-*%<>~^]$|\b(?:return|typeof|instanceof|in|of|new|delete|void|case|do|else|yield|await)$/;

function opensRegexLiteral(source, index) {
  const before = source.slice(0, index).replace(/\s+$/, "");
  if (before === "") return true;
  return VALUE_POSITION_PREFIX.test(before);
}

// Consume a regex literal starting at `index` (the opening `/`). Returns the
// index of its closing `/`, or -1 if it does not terminate on this line -- in
// which case the `/` was almost certainly division after all, and the caller
// leaves it alone.
function endOfRegexLiteral(source, index) {
  let inClass = false;
  for (let i = index + 1; i < source.length; i += 1) {
    const char = source[i];
    if (char === "\\") {
      i += 1;
      continue;
    }
    if (char === "\n") return -1;
    if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) return i;
  }
  return -1;
}

function stripJsComments(source) {
  const out = source.split("");
  let quote = null;
  let index = 0;
  let blockOpen = false;
  for (; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    // Regex literals are skipped WHOLE, and before the comment test, because a
    // regex may contain `//` or `/*` that are not comments at all.
    if (char === "/" && source[index + 1] !== "/" && source[index + 1] !== "*") {
      if (opensRegexLiteral(source, index)) {
        const end = endOfRegexLiteral(source, index);
        if (end !== -1) {
          index = end;
          continue;
        }
      }
    }
    if (char === "/" && source[index + 1] === "/") {
      let end = source.indexOf("\n", index + 2);
      if (end === -1) end = source.length;
      for (let i = index; i < end; i += 1) out[i] = " ";
      index = end - 1;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      if (end === -1) {
        for (let i = index; i < source.length; i += 1) out[i] = " ";
        blockOpen = true;
        break;
      }
      for (let i = index; i < end + 2; i += 1) if (out[i] !== "\n") out[i] = " ";
      index = end + 1;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
  }
  return { text: out.join(""), clean: quote === null && !blockOpen };
}

// Split a call's argument list -- the text BETWEEN its parens -- on top-level
// commas. Brackets, string/template literals and COMMENTS are all tracked, so
// a comma inside a test title, an options object or a comment does not split
// an argument.
//
// Comments used to be excluded here, "the same bound `matchingParen` carries".
// That was a fail-open, and a live one: an apostrophe in a comment inside the
// callback (`// doesn't matter`) opened a pseudo-string that swallowed the
// comma before the budget, merging the callback and the budget into ONE
// argument. `isCallbackArgument` then matched it and the call read as "passes
// no budget", i.e. inherits the config, i.e. a PASS -- the exact shape this
// file exists to reject, reintroduced by the reader meant to close it
// (PEN-6772, found by Ally reviewing `30fe3a0`).
//
// Returns `clean: false` when the scan ends inside a string or bracket, so the
// caller can fail CLOSED instead of scoring a truncated parse.
function splitTopLevelArgs(args) {
  const stripped = stripJsComments(args);
  const parts = [];
  let depth = 0;
  let start = 0;
  let quote = null;
  for (let index = 0; index < stripped.text.length; index += 1) {
    const char = stripped.text[index];
    if (quote) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    // Regex literals are skipped here too, with the same helpers the stripper
    // uses. The two scanners MUST share one token model: comments are already
    // blanked by now, but a regex can contain an apostrophe
    // (`/...sql's definition/` is live in
    // `packages/db/src/concurrent-index-guard.test.ts`) and a scanner that
    // reads it as an opening quote swallows the rest of the argument list.
    if (char === "/" && opensRegexLiteral(stripped.text, index)) {
      const end = endOfRegexLiteral(stripped.text, index);
      if (end !== -1) {
        index = end;
        continue;
      }
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "(" || char === "[" || char === "{") depth += 1;
    else if (char === ")" || char === "]" || char === "}") depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(stripped.text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(stripped.text.slice(start));
  return { parts, clean: stripped.clean && quote === null && depth === 0 };
}

// Is this argument the hook/test CALLBACK rather than a budget? Anchored on
// purpose: a nested arrow (`computeTimeout(() => 1)`) is not a callback, and
// anything this cannot classify falls through to the unevaluable arm, which
// fails closed.
function isCallbackArgument(text) {
  if (/^(?:async\s+)?function\b/.test(text)) return true;
  if (!/=>/.test(text)) return false;
  return /^(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>/.test(text);
}

// A budget expression this scanner is willing to evaluate: a sum of products of
// numeric literals and file-local numeric constants. Deliberately narrow --
// anything else returns null and is then reported as UNKNOWN_BUDGET rather than
// guessed at. `+` and `*` are enough for every budget spelled in this repo
// (`SERVER_STARTUP_TIMEOUT_MS + 60_000`, `TEMP_DIR_CLEANUP_BULK_CEILING_MS * 24`)
// and both are associative, so no precedence handling is needed.
function resolveBudgetExpression(expression, constants) {
  let total = 0;
  for (const term of expression.split("+")) {
    let product = 1;
    for (const factor of term.split("*")) {
      const text = factor.trim();
      if (/^[0-9][0-9_]*$/.test(text)) {
        product *= Number(text.replace(/_/g, ""));
        continue;
      }
      if (constants.has(text)) {
        product *= constants.get(text);
        continue;
      }
      return null;
    }
    total += product;
  }
  return total;
}

// File-local `const NAME = <number>` declarations, so a budget spelled as a
// named constant is RESOLVED rather than merely rejected. Without this the
// fail-closed arm would red the one legitimate non-literal budget in the repo
// -- `cli/src/__tests__/company-import-export-e2e.test.ts`, which boots a
// server on `SERVER_STARTUP_TIMEOUT_MS + 60_000` = 360s, far above the floor --
// i.e. it would trade a fail-open for a false alarm. Two passes so a constant
// defined in terms of an earlier one resolves.
function numericConstantsInSource(source) {
  // Strip comments first, for the same reason as `declaredTimeouts`,
  // `configuredTestTimeout` and `configuredHookTimeout` above. Harvesting from
  // raw source lets a COMMENTED declaration register as a constant, and the
  // loop below keeps the FIRST binding for a name -- so a commented
  // `// const BUDGET_MS = 600_000` sitting above the real
  // `const BUDGET_MS = 30_000` masks the real one, and every body spelling its
  // budget as `BUDGET_MS` is then scored against a value that does not exist at
  // runtime. That is a fail-open in the resolver this guard added to CLOSE a
  // fail-open. Live trigger shape: `packages/db/src/client.test.ts` carries a
  // `const EMBEDDED_MIGRATION_TEST_TIMEOUT_MS = 60_000` inside the comment that
  // records why the argument was removed (PEN-6772).
  //
  // `stripJsComments` rather than a line-anchored regex, so a TRAILING comment
  // (`foo(); // const BUDGET_MS = 600_000`) is masked too, while a `//` inside
  // a string literal is not mistaken for one.
  const code = stripJsComments(source).text;
  const constants = new Map();
  for (let pass = 0; pass < 2; pass += 1) {
    const declarations = /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::\s*number\s*)?=\s*([^;\n]+)/g;
    let match;
    while ((match = declarations.exec(code))) {
      if (constants.has(match[1])) continue;
      const value = resolveBudgetExpression(match[2].replace(/;\s*$/, "").trim(), constants);
      if (value !== null) constants.set(match[1], value);
    }
  }
  return constants;
}

/**
 * Does one budget clear an absolute floor? Shared by both floor sweeps so the
 * two cannot drift apart on the UNKNOWN arm, and so that arm is reachable by a
 * test without going through the filesystem.
 */
function floorVerdict(budgetMs, { configuredMs, floorMs, overrideSource }) {
  if (budgetMs === UNKNOWN_BUDGET) {
    return { offends: true, effectiveMs: UNKNOWN_BUDGET, source: "unreadable" };
  }
  const effectiveMs = budgetMs ?? configuredMs;
  return {
    offends: effectiveMs < floorMs,
    effectiveMs,
    source: budgetMs === null ? "config" : overrideSource,
  };
}

/**
 * Does an explicit argument undercut the project's own config? `null` is no
 * argument at all, which inherits and is the fixed state. UNKNOWN cannot be
 * SHOWN to clear the config, so it is reported -- the same fail-closed rule.
 */
function overrideUndercutsConfig(budgetMs, configuredMs) {
  if (budgetMs === null) return false;
  if (budgetMs === UNKNOWN_BUDGET) return true;
  return budgetMs < configuredMs;
}

/**
 * The timeout argument of the call whose parens are `code[openIndex]` and
 * `code[closeIndex]`. See UNKNOWN_BUDGET above for the three outcomes.
 */
function budgetArgument(code, openIndex, closeIndex, constants) {
  const split = splitTopLevelArgs(code.slice(openIndex + 1, closeIndex));
  // An unreadable argument list is UNKNOWN, never `null`. `null` means "this
  // call passes no budget and therefore inherits the config" -- a PASS -- and
  // a parse that fell over has shown no such thing.
  if (!split.clean) return UNKNOWN_BUDGET;
  const args = split.parts.map((arg) => arg.trim());
  while (args.length > 0 && args[args.length - 1] === "") args.pop();
  if (args.length < 2) return null;
  const last = args[args.length - 1];
  if (isCallbackArgument(last)) return null;
  const resolved = resolveBudgetExpression(last, constants);
  return resolved === null ? UNKNOWN_BUDGET : resolved;
}

// File-local helpers whose own source reaches a boot. The suite that evicted
// #3530 calls `startDatabase(...)` -- a four-line wrapper -- not the helper
// directly, so a detector that only matches the direct call MISSES the exact
// test this guard exists for. That was measured, not imagined: the first draft
// scored that file clean. Three passes resolve a wrapper calling a wrapper.
function bootingHelperNames(code) {
  const names = new Set();
  for (let pass = 0; pass < 3; pass += 1) {
    const declarations =
      /(?:async\s+)?function\s+([A-Za-z0-9_$]+)|(?:const|let)\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?\(/g;
    let match;
    while ((match = declarations.exec(code))) {
      const name = match[1] ?? match[2];
      if (names.has(name)) continue;
      const open = code.indexOf("{", match.index);
      if (open === -1) continue;
      let depth = 0;
      let end = open;
      for (; end < code.length; end += 1) {
        if (code[end] === "{") depth += 1;
        else if (code[end] === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      const body = code.slice(match.index, end + 1);
      if (BOOTS_EMBEDDED_POSTGRES.test(body) || [...names].some((known) => callsHelper(body, known))) {
        names.add(name);
      }
    }
  }
  return names;
}

function callsHelper(code, name) {
  return new RegExp(`\\b${name}\\s*\\(`).test(code);
}

// Every `it`/`test` body in `code` that reaches a boot, with the per-test
// budget attached to it (null when it inherits the project config). Split from
// the file-reading wrapper below so the discrimination control can feed it a
// synthetic source -- a sweep that cannot be shown to REJECT is not a sweep.
function bootingTestBodiesInSource(code, label) {
  if (!BOOTS_EMBEDDED_POSTGRES.test(code)) return [];

  const helpers = bootingHelperNames(code);
  const reachesBoot = (body) =>
    BOOTS_EMBEDDED_POSTGRES.test(body) || [...helpers].some((name) => callsHelper(body, name));

  const constants = numericConstantsInSource(code);
  const bodies = [];
  const openers =
    /\b(?:it|test)(?:\.each\([\s\S]*?\))?(?:\.(?:only|skip|concurrent|sequential))?\s*\(/g;
  let match;
  while ((match = openers.exec(code))) {
    const open = openers.lastIndex - 1;
    const close = matchingParen(code, open);
    if (close === -1) continue;
    const body = code.slice(match.index, close + 1);
    if (reachesBoot(body)) {
      const title = /["'`](.+?)["'`]/.exec(body.slice(0, 300));
      bodies.push({
        file: label,
        line: code.slice(0, match.index).split("\n").length,
        budgetMs: budgetArgument(code, open, close, constants),
        title: title ? title[1] : "(untitled)",
      });
    }
    openers.lastIndex = close + 1;
  }
  return bodies;
}

function bootingTestBodies(file) {
  return bootingTestBodiesInSource(readFileSync(file, "utf8"), path.relative(repoRoot, file));
}

function configuredTestTimeout(projectDir) {
  let source;
  try {
    source = readFileSync(path.join(repoRoot, projectDir, "vitest.config.ts"), "utf8");
  } catch {
    return null;
  }
  // Same comment strip as declaredTimeouts above, and for the same reason:
  // these configs discuss `testTimeout` in prose at length.
  const code = source.replace(/^\s*\/\/.*$/gm, "");
  const declared = /\btestTimeout\s*:\s*([0-9_]+)/.exec(code);
  return declared ? Number(declared[1].replace(/_/g, "")) : null;
}

// Packages whose CONFIG-INHERITED booting bodies are known to sit under the
// floor and are deliberately not moved by PEN-6254. Per-test OVERRIDES are
// never excused here, in any package: an override is a local statement that
// this body needs something other than what its package chose, and one set
// below the floor on a booting body is the defect this guard exists for.
//
// Counted 2026-11-09. Both entries are real instances of the same shape, held
// back for want of evidence rather than because they are safe:
//
//   server -- 41 booting bodies against 315 booting HOOKS. The hooks are
//     covered by its 120s hookTimeout, and no server body appears in any
//     merge-queue timeout sample, so the measured failure PEN-6254 fixes is
//     not here. Raising this package's testTimeout touches the 6-shard,
//     110-minute lane that is the PR critical path, which is not a change to
//     make on a population with no observed failure.
//   paperclip-plugin-alertmanager -- 7 booting bodies. BLO-37114 measured this
//     package's ejections as HOOK timeouts (`beforeEach`), already fixed by
//     its 120s hookTimeout; its bodies construct PGlite (WASM), a different
//     and cheaper startup than the embedded cluster BLO-17026 timed at ~40s.
//     PEN-6759 2026-11-16: "already fixed by its 120s hookTimeout" was TRUE of
//     the bodies this entry is about and FALSE of the package's heaviest
//     hooks, because five `beforeAll`s passed an explicit `}, 30_000)` that
//     vitest honours over the config. Three of them crossed it on
//     `merge_group` run 43815231525 and ejected #3824. The overrides are gone
//     and the override sweep at the foot of this file now fails on the shape;
//     this entry stays scoped to the BODY arm, which is what it was written
//     for.
//
// PEN-6770 2026-11-16 AMENDS BOTH ENTRIES, not only the alertmanager one, and
// the amendment is why the booting-HOOK floor at the foot of this file exists
// beside PEN-6759's override sweep. Each entry above excuses its bodies by
// pointing at the package's 120s `hookTimeout` -- and that premise was false
// for 14 hooks across both packages, because a per-hook timeout ARGUMENT CAPS
// that config rather than raising it. The alertmanager entry is the sharp
// case: `description-notes.test.ts` booted on `beforeAll(fn, 30_000)` and
// ejected #3831 in exactly the hook this entry calls covered. The arguments
// are gone and the coverage is now ENFORCED by the booting-hook floor below
// rather than assumed here -- so read these two entries as resting on that
// sweep, and do not re-derive "the hooks are fine" from the config alone.
//
// WHAT WOULD SETTLE EITHER: a `Test timed out` in one of these bodies in a
// merge_group run, or a measurement of copyEmbeddedPostgresTemplate's per-suite
// cost on the contended pool. The template path (one migrated cluster per job,
// copied per suite) is why a later boot is cheaper than the first, and nobody
// has timed the copy -- so "these are fine" is unproven, not established.
const BOOTING_BODY_CONFIG_FLOOR_EXCEPTIONS = new Map([
  ["server", "PEN-6254: 41 bodies vs 315 hooks; no observed body timeout; lane is the PR critical path"],
  [
    "packages/plugins/paperclip-plugin-alertmanager",
    "PEN-6254: BLO-37114 ejections were hook timeouts, already covered; bodies are PGlite/WASM",
  ],
]);

// Effective budget = per-test override, else the project's configured
// testTimeout, else Vitest's bare 5s default.
function underBudgetedBootingBodies({ includeExcepted = false } = {}) {
  const offenders = [];
  for (const projectDir of readConfiguredProjectDirs()) {
    const configured = configuredTestTimeout(projectDir) ?? 5_000;
    const excepted = BOOTING_BODY_CONFIG_FLOOR_EXCEPTIONS.has(projectDir);
    for (const file of testFilesUnder(path.join(repoRoot, projectDir))) {
      for (const body of bootingTestBodies(file)) {
        // `unreadable` fails closed here: a budget this sweep cannot evaluate
        // is not a budget it has cleared, and scoring it as "inherits the
        // config" is the hole PEN-6772 found.
        const { offends, effectiveMs, source } = floorVerdict(body.budgetMs, {
          configuredMs: configured,
          floorMs: EMBEDDED_POSTGRES_BODY_FLOOR_MS,
          overrideSource: "per-test",
        });
        if (!offends) continue;
        // The exception covers the inherited arm only -- never `unreadable`.
        if (!includeExcepted && excepted && source === "config") continue;
        offenders.push({ ...body, projectDir, effectiveMs, source });
      }
    }
  }
  return offenders;
}

test("every test body that boots embedded Postgres budgets above the ARC startup cost", () => {
  const offenders = underBudgetedBootingBodies();

  assert.deepEqual(
    offenders.map(({ file, line, effectiveMs, source }) => `${file}:${line} ${budgetLabel(effectiveMs)} (${source})`),
    [],
    `These test bodies START an embedded Postgres inside a budget smaller than ` +
      `${EMBEDDED_POSTGRES_BODY_FLOOR_MS}ms, and BLO-17026 measured that startup at ~40s on the ` +
      `contended ARC pool. They do not fail on their own merits -- they fail when the pool is ` +
      `busy, and on merge_group that ejects the candidate and costs a full re-traverse of the ` +
      `queue (PEN-6254, #3530).\n` +
      `Raise the per-test budget, or move the boot into a hook so the project's hookTimeout ` +
      `carries it (server/vitest.config.ts is the worked example of the second).\n` +
      `A body listed as "unreadable" passes a budget this sweep cannot evaluate -- a named ` +
      `constant it cannot resolve, an expression other than a sum, or an options object. Spell ` +
      `it as a numeric literal, or as a sum of file-local numeric constants, so the floor can ` +
      `be checked at all (PEN-6772):\n` +
      offenders
        .map(({ file, line, title, effectiveMs, source }) => `  - ${file}:${line} ${budgetLabel(effectiveMs)} from ${source} -- ${title}`)
        .join("\n"),
  );
});

test("every booting-body floor exception is still needed", () => {
  // Self-retiring, same contract as UNEXECUTED_WITH_TESTS above. If a package
  // raises its testTimeout to the floor, or its last booting body goes away,
  // the exception becomes a permanent hole nobody is watching -- so the sweep
  // fails until the stale entry is deleted.
  const stillUnderFloor = new Set(
    underBudgetedBootingBodies({ includeExcepted: true })
      .filter(({ source }) => source === "config")
      .map(({ projectDir }) => projectDir),
  );
  const stale = [...BOOTING_BODY_CONFIG_FLOOR_EXCEPTIONS.keys()].filter(
    (dir) => !stillUnderFloor.has(dir),
  );

  assert.deepEqual(
    stale,
    [],
    `These packages no longer have config-inherited booting bodies under ` +
      `${EMBEDDED_POSTGRES_BODY_FLOOR_MS}ms, so their entries in ` +
      `BOOTING_BODY_CONFIG_FLOOR_EXCEPTIONS are dead text that would silently excuse a future ` +
      `regression. Delete them: ${stale.join(", ")}`,
  );
});

test("the booting-body detector sees through a file-local wrapper", () => {
  // Positive control, and it pins the specific miss that let PEN-6254 land.
  // `cost-events-company-issue-index-migration.test.ts` reaches the boot only
  // through its own `startDatabase()` wrapper; a detector matching the direct
  // helper call scores it clean, which is what the first draft of this guard
  // did. Without this assertion that regression is silent -- the sweep above
  // would pass by finding nothing, the same fail-open shape as the inert CLI
  // flags documented further up this file.
  const file = path.join(repoRoot, "packages/db/src/cost-events-company-issue-index-migration.test.ts");
  const bodies = bootingTestBodies(file);
  assert.ok(
    bodies.length >= 3,
    `expected the wrapper-reached bodies in ${path.relative(repoRoot, file)} to be detected, got ` +
      `${bodies.length}. If that suite was renamed or removed, re-point this control at another ` +
      `body that reaches its boot through a helper -- do not simply delete it.`,
  );
  assert.ok(
    bodies.every(
      ({ budgetMs }) =>
        budgetMs === null ||
        (budgetMs !== UNKNOWN_BUDGET && budgetMs >= EMBEDDED_POSTGRES_BODY_FLOOR_MS),
    ),
    `the control suite itself is under-budgeted: ${JSON.stringify(bodies)}`,
  );
});

test("the booting-body floor actually discriminates", () => {
  // A sweep is only as good as its ability to REJECT, and a floor nothing can
  // fail reads exactly like a clean repo. Feed it a body that boots inside a
  // 60s budget -- the precise shape that evicted #3530 -- and require a hit.
  const underBudgeted = bootingTestBodiesInSource(
    `it("boots inside too small a budget", async () => {
       const database = await startEmbeddedPostgresTestDatabase("probe-");
       expect(database).toBeTruthy();
     }, 60_000);`,
    "<synthetic>",
  );
  assert.equal(underBudgeted.length, 1, "the detector missed a direct boot in a test body");
  assert.equal(underBudgeted[0].budgetMs, 60_000);
  assert.ok(
    underBudgeted[0].budgetMs < EMBEDDED_POSTGRES_BODY_FLOOR_MS,
    "the floor no longer rejects the 60s budget that evicted #3530",
  );

  // And the wrapper arm, which is the one that actually failed in production.
  const viaWrapper = bootingTestBodiesInSource(
    `async function startDatabase(prefix) {
       return startEmbeddedPostgresTestDatabase(prefix);
     }
     it("boots through a wrapper", async () => {
       const { sql } = await startDatabase("probe-");
       expect(sql).toBeTruthy();
     }, 60_000);`,
    "<synthetic-wrapper>",
  );
  assert.equal(viaWrapper.length, 1, "the detector cannot see through a file-local wrapper");

  // Negative control: a body that merely RECEIVES a handle must not be scored
  // as booting, or this guard starts demanding budgets for setup that is not
  // there. This is the over-match that inflated one package 7 -> 77.
  const receivesOnly = bootingTestBodiesInSource(
    `let db;
     beforeEach(async () => { db = new PGlite(); });
     async function countRows(pg, table) { return pg.query(table); }
     it("uses an already-booted handle", async () => {
       expect(await countRows(db, "issues")).toBeTruthy();
     }, 20_000);`,
    "<synthetic-receives>",
  );
  assert.deepEqual(
    receivesOnly.map(({ title }) => title),
    [],
    "a body that only uses an existing handle was scored as booting one",
  );
});

// ---------------------------------------------------------------------------
// The sweep above answers "does a package that boots embedded Postgres declare
// a budget?". This one answers the question that guard's PREDICATE could not:
// does a package whose hooks do real I/O of ANY kind declare one?
//
// PEN-6455. `@paperclipai/adapter-utils` evicted #3583 from the merge queue on
// 2026-11-10 with `Hook timed out in 10000ms` in the file-level `afterAll` of
// github-git-egress-runtime.test.ts, which removes every git fixture repo the
// file created. Its fixtures are git repos, not Postgres, so EMBEDDED_POSTGRES
// matched it 0 times, the guard above never asked it for a budget, and it
// declared none -- the package had no vitest.config.ts at all. Every test in
// the file passed; only the teardown crossed the deadline, and the whole
// ~50 min `merge_group` run was discarded.
//
// The guard above encodes the hazard INSTANCE that prompted it (embedded
// Postgres) while its own comment states the general RULE: a package whose
// hooks do real work on a budget nobody declared is a merge-queue ejection
// waiting to happen. Git fixtures, process spawns and large recursive removals
// are the same hazard. So this predicate is the hazard SHAPE -- real I/O inside
// a hook -- rather than any one technology that happens to cause it. Widening
// the regex to name git too would just move the same narrow-predicate defect
// one notch out and wait for the next unlisted technology.
//
// This demands `hookTimeout` ONLY, where the Postgres guard demands both, and
// that asymmetry is deliberate. A root CLI `--testTimeout` demonstrably reaches
// a project's resolved config and `--hookTimeout` demonstrably does not
// (BLO-37184, re-measured first-hand on vitest 4.1.8 for PEN-6455:
// `--hookTimeout=60000` on a package with no config still reported "Hook timed
// out in 10000ms", while the same 12s hook PASSED once the package declared its
// own `hookTimeout: 60_000`). The hook knob is the one no flag can supply, so
// it is the only one this sweep can usefully demand -- and demanding only what
// is load-bearing is what keeps the offender list small enough to fix rather
// than silence.
// ---------------------------------------------------------------------------

// Both the sync and the `fs/promises` spellings of each call. Listing only the
// `*Sync` forms was the first draft of this very guard, and it missed five
// packages that use `await rm(...)` / `await mkdtemp(...)` -- i.e. it had
// reproduced, inside the fix, the exact narrow-predicate defect it exists to
// correct. Bounded single-file calls (`writeFile`, `readdir`) are deliberately
// NOT here: they appear in almost every hook, so including them would put every
// project on the list and turn this guard into an exemption file.
const HOOK_IO =
  /\b(?:execFileSync|execSync|spawnSync|execFile|exec|spawn|mkdtempSync|mkdtemp|rmSync|rm|cpSync|cp|startEmbeddedPostgresTestDatabase)\s*\(|\bnew\s+PGlite\s*\(/;

/**
 * Every hook in `code` whose body reaches real I/O, with the per-hook timeout
 * ARGUMENT attached to it (null when it inherits the project config).
 *
 * The budget is read here rather than in a second pass because the two
 * questions share one scan and must not be able to disagree about which hooks
 * exist: "does this package declare a hook budget at all?" (the sweep below
 * this one) and "does a hook then undercut the number it declared?" (the
 * override sweep further down).
 */
function realIoHooksInSource(code, label) {
  const constants = numericConstantsInSource(code);
  const hooks = [];
  const openers = /\b(?:beforeAll|afterAll|beforeEach|afterEach)\s*\(/g;
  let match;
  while ((match = openers.exec(code))) {
    const open = openers.lastIndex - 1;
    const close = matchingParen(code, open);
    if (close === -1) continue;
    const body = code.slice(match.index, close + 1);
    if (HOOK_IO.test(body)) {
      // Same reader the other two sweeps use, so the three cannot disagree
      // about what a given spelling means.
      hooks.push({
        file: label,
        line: code.slice(0, match.index).split("\n").length,
        hook: match[0].replace(/\s*\($/, ""),
        budgetMs: budgetArgument(code, open, close, constants),
      });
    }
  }
  return hooks;
}

/** The names of every hook in `code` whose body reaches real I/O. */
function hooksWithRealIo(code) {
  return realIoHooksInSource(code, "<inline>").map(({ hook }) => hook);
}

function projectsWithRealIoHooks() {
  return readConfiguredProjectDirs().filter((dir) =>
    testFilesUnder(path.join(repoRoot, dir)).some(
      (file) => hooksWithRealIo(readFileSync(file, "utf8")).length > 0,
    ),
  );
}

test("every project whose hooks do real I/O declares its own hookTimeout", () => {
  const offenders = projectsWithRealIoHooks()
    .map((dir) => ({ dir, ...declaredTimeouts(dir) }))
    .filter(({ hookTimeout }) => !hookTimeout);

  assert.deepEqual(
    offenders,
    [],
    `These Vitest projects run hooks that spawn processes, create temp trees or remove them ` +
      `recursively, but declare no hookTimeout of their own, so those hooks run on Vitest's bare ` +
      `10s default -- a budget nobody chose. A root CLI --hookTimeout cannot supply one; it is ` +
      `inert under Vitest 4 \`projects\` (BLO-37184). That is how PEN-6455 evicted #3583 from the ` +
      `merge queue. Set \`hookTimeout\` in the package's own vitest.config.ts:\n` +
      offenders
        .map(({ dir, config }) => `  - ${dir} (${config ? "config, no hookTimeout" : "no vitest.config.ts"})`)
        .join("\n"),
  );
});

test("the real-I/O hook detector is not vacuous", () => {
  // Positive control. Without it, a rename of the fs/child_process calls -- or
  // a change to how hook bodies are sliced -- would make the sweep above pass
  // by matching nothing at all, the same fail-open shape the inert CLI flags
  // had. The anchors deliberately span distinct branches of HOOK_IO:
  // adapter-utils is found via the git/temp-tree branch (it is the package
  // PEN-6455 was filed for), packages/db and server via embedded Postgres.
  const found = projectsWithRealIoHooks();
  for (const anchor of ["packages/adapter-utils", "packages/db", "server", "cli"]) {
    assert.ok(
      found.includes(anchor),
      `expected the real-I/O hook detector to find ${anchor}, got: ${found.join(", ") || "(none)"}`,
    );
  }
});

test("the real-I/O hook detector discriminates", () => {
  // A sweep that cannot be shown to REJECT is not a sweep. Must-accept:
  assert.deepEqual(
    hooksWithRealIo(`afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true }); });`),
    ["afterAll"],
    "a hook that removes trees recursively was not detected",
  );
  assert.deepEqual(
    hooksWithRealIo(`beforeEach(() => { execFileSync("git", ["init", tmp]); });`),
    ["beforeEach"],
    "a hook that spawns a process was not detected",
  );
  // The `fs/promises` spelling, which the first draft of this guard missed.
  assert.deepEqual(
    hooksWithRealIo(`afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });`),
    ["afterEach"],
    "the fs/promises removal spelling was not detected",
  );

  // Must-reject: a purely in-memory hook needs no budget, and widening the
  // predicate until it matches one of these would put every project on the
  // list and turn the fix into an exemption file.
  assert.deepEqual(
    hooksWithRealIo(`afterEach(() => { vi.restoreAllMocks(); state.clear(); });`),
    [],
    "an in-memory hook was scored as doing real I/O",
  );
  // I/O in a TEST body is a different hazard on a different knob -- the
  // booting-body floor above owns that one, and `--testTimeout` can reach it.
  assert.deepEqual(
    hooksWithRealIo(`it("removes the tree", () => { rmSync(dir, { recursive: true }); });`),
    [],
    "I/O in a test body was scored against the hook budget",
  );
});

// ---------------------------------------------------------------------------
// The two sweeps above both ask whether a budget was DECLARED. This one asks
// whether anything then undercut it from one level down.
//
// PEN-6759. `paperclip-plugin-alertmanager` declares `hookTimeout: 120_000`,
// chosen for this pool with a dated rationale in its own config (BLO-37114).
// Five `beforeAll`s nonetheless passed an explicit `}, 30_000)`, and vitest
// honours a per-hook argument over the config -- so the hooks that do the most
// work in that package ran on a QUARTER of the number the package chose, and
// no surface anywhere read the two together. On `merge_group` run 43815231525
// (2026-11-16) three of them crossed it: `Hook timed out in 30000ms`, 633
// tests passed, zero assertions failed, #3824 ejected from the master queue
// and a human enqueue act discarded.
//
// The control is in the same job and costs nothing: the PGlite suites in that
// package that INHERIT the 120s ran SLOWER and survived -- `attendance-read`
// measured p50 17.7s / max 47.7s across 15 merge_group jobs. Same runner, same
// fixture, same contention; the only difference was the override. So this is
// not a sizing question about one number, it is the defeat-from-below shape
// the booting-body sweep already names in its own comment ("a guard that reads
// the config and stops is defeated by an override it never looks at") and that
// PEN-6181 found in CI job budgets, where a step-level `timeout-minutes`
// undercut a guard reading only job-level ones. That sweep closed it for test
// BODIES. Hooks were the arm nobody had looked at.
//
// Deliberately NOT a floor. This demands no absolute number and takes no view
// on what any budget should be; it only requires that a local override not be
// TIGHTER than what the project declared for the environment it runs in.
// Raising the config raises every hook with it, which is the behaviour the
// config exists to have. An override at or above the config still passes --
// a hook may legitimately say it needs MORE than its neighbours.
// ---------------------------------------------------------------------------

// Vitest's own default when a project declares none. The sibling sweep above
// already demands a declared `hookTimeout` from every real-I/O project, so
// this fallback should be unreachable there; it is here so that an override
// cannot be scored against `undefined` and silently pass.
const VITEST_DEFAULT_HOOK_TIMEOUT_MS = 10_000;

function configuredHookTimeout(projectDir) {
  let source;
  try {
    source = readFileSync(path.join(repoRoot, projectDir, "vitest.config.ts"), "utf8");
  } catch {
    return null;
  }
  // Same comment strip, same reason, as configuredTestTimeout above: these
  // configs discuss their own budgets in prose at length, and this file's own
  // config comment now quotes the `}, 30_000)` shape that caused PEN-6759.
  const code = source.replace(/^\s*\/\/.*$/gm, "");
  const declared = /\bhookTimeout\s*:\s*([0-9_]+)/.exec(code);
  return declared ? Number(declared[1].replace(/_/g, "")) : null;
}

/** Every real-I/O hook whose explicit timeout argument is below its project's config. */
function hookOverridesUnderConfig() {
  const offenders = [];
  for (const projectDir of readConfiguredProjectDirs()) {
    const configured = configuredHookTimeout(projectDir) ?? VITEST_DEFAULT_HOOK_TIMEOUT_MS;
    for (const file of testFilesUnder(path.join(repoRoot, projectDir))) {
      const code = readFileSync(file, "utf8");
      if (!HOOK_IO.test(code)) continue;
      for (const found of realIoHooksInSource(code, path.relative(repoRoot, file))) {
        if (!overrideUndercutsConfig(found.budgetMs, configured)) continue;
        offenders.push({ ...found, projectDir, configured });
      }
    }
  }
  return offenders;
}

test("no hook doing real I/O overrides its project's hookTimeout downward", () => {
  const offenders = hookOverridesUnderConfig();

  assert.deepEqual(
    offenders.map(
      ({ file, line, hook, budgetMs, configured }) =>
        `${file}:${line} ${hook} ${budgetLabel(budgetMs)} < ${configured}ms`,
    ),
    [],
    `These hooks do real I/O and pass an explicit timeout argument SMALLER than the ` +
      `hookTimeout their own project declared, which vitest honours over the config. The ` +
      `package's budget was chosen for the contended ARC pool; an override below it puts the ` +
      `hook back on a number nobody chose for that environment, and on merge_group a hook ` +
      `timeout ejects the candidate and costs a full re-traverse of the queue (PEN-6759, ` +
      `#3824). Drop the argument so the project's hookTimeout carries the hook, or raise the ` +
      `project's config if the whole package needs more.\n` +
      `A hook listed with "an unreadable budget" passes an argument this sweep cannot evaluate, ` +
      `so it cannot be shown to sit above the config -- drop it, or spell it as a numeric ` +
      `literal or a sum of file-local numeric constants (PEN-6772):\n` +
      offenders
        .map(({ file, line, hook, budgetMs, configured, projectDir }) => `  - ${file}:${line} ${hook}(..., ${budgetLabel(budgetMs)}) under ${projectDir}'s ${configured}ms`)
        .join("\n"),
  );
});

test("the hook-override sweep discriminates", () => {
  // A sweep that cannot be shown to REJECT is not a sweep, and this one's
  // offender list is empty by design once the fix lands -- which is exactly
  // the state an inert detector also reports.
  const tighter = realIoHooksInSource(
    `beforeAll(async () => {
       db = new PGlite();
       await applyMigrations(db);
     }, 30_000);`,
    "<synthetic-tighter>",
  );
  assert.equal(tighter.length, 1, "the detector missed a booting beforeAll");
  assert.equal(tighter[0].budgetMs, 30_000, "the explicit hook argument was not read");
  assert.ok(tighter[0].budgetMs < 120_000, "the 30s override that ejected #3824 no longer reads as tighter");

  // Must-accept the exact shape PEN-6759 removed, including its line.
  assert.equal(tighter[0].hook, "beforeAll");

  // Must-reject 1: no argument at all is the fixed state, not an offence.
  const inherited = realIoHooksInSource(
    `beforeAll(async () => { db = new PGlite(); });`,
    "<synthetic-inherited>",
  );
  assert.equal(inherited.length, 1);
  assert.equal(inherited[0].budgetMs, null, "an inheriting hook was read as carrying an override");

  // Must-reject 2: an override ABOVE the config is a hook asking for more than
  // its neighbours, which this guard deliberately permits.
  const looser = realIoHooksInSource(
    `afterAll(async () => { await rm(tmp, { recursive: true }); }, 240_000);`,
    "<synthetic-looser>",
  );
  assert.equal(looser[0].budgetMs, 240_000);
  assert.ok(looser[0].budgetMs > 120_000, "a deliberately-raised hook budget would be flagged");

  // Must-reject 3: an in-memory hook carrying a tight argument is not this
  // guard's business -- widening to it would put every package on the list.
  const inMemory = realIoHooksInSource(
    `beforeEach(() => { vi.restoreAllMocks(); }, 1_000);`,
    "<synthetic-in-memory>",
  );
  assert.deepEqual(inMemory, [], "an in-memory hook was scored against the real-I/O override rule");
});

test("configuredHookTimeout reads the number, not the prose", () => {
  // The alertmanager config is the worked example and the regression anchor:
  // its comment block now QUOTES `}, 30_000)` and names 10s, 30s and 120s in
  // prose, so a reader that does not strip comments can pick the wrong one --
  // and picking a SMALLER one makes the sweep above pass on a real override.
  const dir = "packages/plugins/paperclip-plugin-alertmanager";
  assert.equal(
    configuredHookTimeout(dir),
    120_000,
    `expected ${dir} to read 120000ms. If that package's config changed, re-point this control ` +
      `at another config whose comments name several budgets -- do not simply delete it.`,
  );
});

test("the constant resolver reads the declaration, not the prose", () => {
  // Same failure as the test above, one layer in: `numericConstantsInSource`
  // harvests `const NAME = <number>` so a budget spelled as a named constant
  // RESOLVES instead of being rejected. Harvested from raw source, a COMMENTED
  // declaration registers too -- and because the loop keeps the FIRST binding
  // for a name, a commented one sitting ABOVE the real one wins. That launders
  // a sub-floor budget into a passing number, which is the exact fail-open
  // this resolver was added to close.
  const masked = numericConstantsInSource(
    `// const BUDGET_MS = 600_000 was the old budget, removed because it was too high.
     const BUDGET_MS = 30_000;`,
  );
  assert.equal(
    masked.get("BUDGET_MS"),
    30_000,
    "a commented-out declaration masked the real one -- the comment strip is gone",
  );

  // Must-pass arm: stripping comments must not stop a real declaration, or a
  // legitimate non-literal budget silently becomes UNKNOWN and the floor sweep
  // reds the repo instead of passing it.
  const live = numericConstantsInSource(
    `const STARTUP_MS = 300_000;
     const TOTAL_MS = STARTUP_MS + 60_000;`,
  );
  assert.equal(live.get("STARTUP_MS"), 300_000, "a real declaration stopped resolving");
  assert.equal(live.get("TOTAL_MS"), 360_000, "a constant defined from an earlier one stopped resolving");

  // And a declaration that exists ONLY in prose must not register at all.
  const proseOnly = numericConstantsInSource(`// const GHOST_MS = 600_000;`);
  assert.equal(proseOnly.has("GHOST_MS"), false, "a commented declaration registered as a constant");
});

// ---------------------------------------------------------------------------
// PEN-6770. The booting-HOOK floor.
//
// READ THIS FIRST IF YOU ARE ABOUT TO DELETE ONE OF THE TWO HOOK SWEEPS. The
// sweep immediately above (`hookOverridesUnderConfig`, PEN-6759) and this one
// were written about three hours apart by two seats who had each found the
// same ejection independently, and they look like duplicates. They are not,
// and NEITHER SUBSUMES THE OTHER:
//
//   RELATIVE (PEN-6759, above) -- population: hooks whose body text matches
//     HOOK_IO. Predicate: `budgetMs < configured`, i.e. an override that
//     undercuts whatever its own project happened to declare. A hook passing
//     NO argument can never be an offender there; nothing is "downward".
//   ABSOLUTE (this one) -- population: hooks that BOOT an embedded Postgres,
//     including through a file-local wrapper. Predicate:
//     `effectiveMs < EMBEDDED_POSTGRES_HOOK_FLOOR_MS`, against the ~40s
//     startup BLO-17026 measured on the contended ARC pool.
//
// Two holes this closes that a relative test structurally cannot: (1) a
// project declaring a SUB-FLOOR `hookTimeout` -- or none, where this falls
// back to Vitest's bare 10s -- whose booting hook passes no argument: it
// undercuts nothing, so it is invisible above and under-budgeted here;
// (2) a hook reaching its boot only through a file-local wrapper, which the
// relative sweep's direct-text `HOOK_IO.test(body)` does not match -- the
// exact miss PEN-6254 landed one sweep over. Conversely the relative sweep
// covers non-booting real-I/O hooks, which this one deliberately scopes out.
// Delete neither.
//
// The hole this was written for is the one that ejected #3831 from the merge
// queue on 2026-11-16, and it had survived three sweeps:
//
//   1. the declaration sweep asks "did this project CHOOSE budgets?" -- a
//      boolean, answered by the config alone;
//   2. the booting-BODY floor resolves an OVERRIDE against a floor, because
//      "a guard that reads the config and stops is defeated by an override it
//      never looks at" -- but it looks at `it`/`test` bodies only;
//   3. the real-I/O hook sweep asks the hook question, and asks it as a
//      DECLARATION again -- never compared to any budget at all.
//
// So nobody resolved an EFFECTIVE hook budget against a floor. #3831's head
// was comment-only and had nothing to do with it: the merge_group run died in
// `description-notes.test.ts`'s `beforeAll` with "Hook timed out in 30000ms"
// at zero failed tests, on a worker whose own header read `import 209.59s`.
// `paperclip-plugin-alertmanager/vitest.config.ts` declares
// `hookTimeout: 120_000` -- and `beforeAll(fn, 30_000)` wins over it.
//
// A per-hook timeout ARGUMENT CAPS the project's `hookTimeout`; it does not
// raise it. That is the whole defect, and the inline values are older than the
// config that they now undercut: `1357e3cd0` (2026-09-26) added `}, 30_000)`
// when the package had no vitest.config.ts at all, so against Vitest's bare 10s
// default it was a RAISE and it was right. `91e9f56c` (2026-09-28, BLO-37114)
// added the 120s config and left the arguments in place. From that commit the
// same literal was a cap, and three later suites copied the shape from the
// files that already carried it.
//
// Discriminated from the confound before this was written: CI passes
// `--testTimeout=30000` on this lane (scripts/run-vitest-stable.mjs,
// `arcWorkspaceVitestArgs`) -- the same number -- so the log string alone
// cannot attribute it. Two-arm probe on vitest 4.1.8, root `projects`, package
// `hookTimeout: 120_000`, 45s hook, run with `--testTimeout=30000`:
// `beforeAll(fn, 30_000)` FAILED with the exact CI string, `beforeAll(fn)`
// PASSED. The arms differ, so the flag does not reach hooks, the package config
// does, and the inline argument is the cap.
//
// This sweep is the hook-shaped twin of the booting-BODY floor above: same
// floor, same justification (BLO-17026 measured embedded-Postgres startup at
// ~40s on the contended ARC pool), same resolution rule -- the inline override
// where one exists, the project config otherwise.
//
// Like that one, it is NOT a hang detector and must not be re-tuned as one:
// pr.yml's job `timeout-minutes` is the hang detector (BLO-35615). Raising a
// hook budget cannot make a passing hook fail; it only lets a slow boot finish.
//
// SCOPE, stated because it is narrower than "hooks that do I/O": this resolves
// budgets for hooks that START an embedded Postgres, which is the population
// whose cost BLO-17026 actually measured. A TEARDOWN hook has no such
// measurement behind it, so it is deliberately left to the real-I/O hook
// sweep's declaration check rather than held to a floor nobody has justified.
// That is why `packages/db/src/pipelines-schema.test.ts` keeps its
// while its `beforeAll` gives its argument up.
// ---------------------------------------------------------------------------

// `configuredHookTimeout` is deliberately NOT redefined here: the override
// sweep above already defines it, and PEN-6759 and PEN-6770 had each written
// their own copy, byte-identical in code once the comments are stripped. Two
// top-level `function`s of one name in an ES module is a SyntaxError, not a
// shadow, so the duplicate was dropped at the rebase rather than renamed.

const EMBEDDED_POSTGRES_HOOK_FLOOR_MS = 120_000;

// Every hook in `code` that reaches a boot, with the per-hook budget attached
// (null when it inherits the project config). Split from the file-reading
// wrapper for the same reason as its body-shaped twin: the discrimination
// control feeds it a synthetic source, and a sweep that cannot be shown to
// REJECT is not a sweep.
function bootingHooksInSource(code, label) {
  if (!BOOTS_EMBEDDED_POSTGRES.test(code)) return [];

  // Resolved exactly as the body sweep resolves them. A hook that boots only
  // through a file-local wrapper is the miss that let PEN-6254 land one sweep
  // over, and re-deriving a weaker detector here would reintroduce it.
  const helpers = bootingHelperNames(code);
  const reachesBoot = (body) =>
    BOOTS_EMBEDDED_POSTGRES.test(body) || [...helpers].some((name) => callsHelper(body, name));

  const constants = numericConstantsInSource(code);
  const hooks = [];
  const openers = /\b(?:beforeAll|afterAll|beforeEach|afterEach)\s*\(/g;
  let match;
  while ((match = openers.exec(code))) {
    const open = openers.lastIndex - 1;
    const close = matchingParen(code, open);
    if (close === -1) continue;
    const body = code.slice(match.index, close + 1);
    openers.lastIndex = close + 1;
    if (!reachesBoot(body)) continue;
    hooks.push({
      file: label,
      line: code.slice(0, match.index).split("\n").length,
      hook: match[0].replace(/\s*\($/, ""),
      budgetMs: budgetArgument(code, open, close, constants),
    });
  }
  return hooks;
}

function bootingHooks(file) {
  return bootingHooksInSource(readFileSync(file, "utf8"), path.relative(repoRoot, file));
}

// Effective budget = per-hook override, else the project's configured
// hookTimeout, else Vitest's bare 10s default.
//
// There is deliberately NO exception table here. Every project that boots
// embedded Postgres in a hook already declares `hookTimeout: 120_000` (server,
// packages/db, cli, paperclip-plugin-alertmanager), so the config arm has no
// offenders to excuse, and an empty exception map is dead text that only ever
// grows a hole. The override arm is never excused in any package, for the
// reason the body sweep gives: an override is a local statement that this hook
// needs something other than what its package chose, and one set below the
// floor on a booting hook is the defect this guard exists for.
function underBudgetedBootingHooks() {
  const offenders = [];
  for (const projectDir of readConfiguredProjectDirs()) {
    const configured = configuredHookTimeout(projectDir) ?? 10_000;
    for (const file of testFilesUnder(path.join(repoRoot, projectDir))) {
      for (const hook of bootingHooks(file)) {
        // Same shared verdict as the body sweep, so the two cannot drift apart
        // on the `unreadable` arm (PEN-6772).
        const { offends, effectiveMs, source } = floorVerdict(hook.budgetMs, {
          configuredMs: configured,
          floorMs: EMBEDDED_POSTGRES_HOOK_FLOOR_MS,
          overrideSource: "per-hook",
        });
        if (!offends) continue;
        offenders.push({ ...hook, projectDir, effectiveMs, source });
      }
    }
  }
  return offenders;
}

test("every hook that boots embedded Postgres budgets above the ARC startup cost", () => {
  const offenders = underBudgetedBootingHooks();

  assert.deepEqual(
    offenders.map(({ file, line, hook, effectiveMs, source }) => `${file}:${line} ${hook} ${budgetLabel(effectiveMs)} (${source})`),
    [],
    `These HOOKS start an embedded Postgres inside a budget smaller than ` +
      `${EMBEDDED_POSTGRES_HOOK_FLOOR_MS}ms, and BLO-17026 measured that startup at ~40s on the ` +
      `contended ARC pool. They do not fail on their own merits -- they fail when the pool is ` +
      `busy, and on merge_group that ejects the candidate and costs a full re-traverse of the ` +
      `queue (PEN-6770, #3831).\n` +
      `A per-hook timeout ARGUMENT CAPS the project's hookTimeout rather than raising it, so a ` +
      `package can declare 120s, pass every other sweep in this file, and still boot on 30s. ` +
      `DROP the inline argument so the project's hookTimeout carries the boot -- do not raise the ` +
      `argument to match, which leaves the same cap one number later.\n` +
      `A hook listed as "unreadable" passes a budget this sweep cannot evaluate -- a named ` +
      `constant it cannot resolve, an expression other than a sum, or an options object -- so ` +
      `the floor cannot be checked at all. Drop it, or spell it as a numeric literal or a sum ` +
      `of file-local numeric constants (PEN-6772):\n` +
      offenders
        .map(({ file, line, hook, effectiveMs, source }) => `  - ${file}:${line} ${hook} ${budgetLabel(effectiveMs)} from ${source}`)
        .join("\n"),
  );
});

test("the booting-hook detector is not vacuous", () => {
  // Positive control. Without it, a rename of the boot helpers -- or a change
  // to how hook bodies are sliced -- would make the sweep above pass by
  // matching nothing at all, which is the same fail-open shape as the inert CLI
  // flags documented further up this file, and exactly how this hole survived
  // three sweeps. The anchors are the two boot spellings BOOTS_EMBEDDED_POSTGRES
  // knows: the embedded cluster (server) and PGlite (alertmanager).
  for (const anchor of ["server", "packages/plugins/paperclip-plugin-alertmanager"]) {
    const found = testFilesUnder(path.join(repoRoot, anchor)).flatMap((file) => bootingHooks(file));
    assert.ok(
      found.length > 0,
      `expected the booting-hook detector to find booting hooks under ${anchor}, got none`,
    );
  }
});

test("the booting-hook detector discriminates", () => {
  // Must-reject, and this is the assertion that pins the actual regression:
  // an inline argument BELOW the floor has to be reported even though the
  // project config is above it. Scoring this clean is the defect.
  const capped = bootingHooksInSource(
    `beforeAll(async () => {
       db = new PGlite();
       await applyMigrations(db);
     }, 30_000);`,
    "<synthetic-capped>",
  );
  assert.deepEqual(
    capped.map(({ hook, budgetMs }) => `${hook}:${budgetMs}`),
    ["beforeAll:30000"],
    "a hook whose inline argument caps the project hookTimeout was not detected",
  );

  // Must-accept as INHERITING: no argument means the project config carries
  // it, which is the shape the fix produces. Reporting a budget here would
  // make the sweep demand an inline argument -- the opposite of the fix.
  const inherits = bootingHooksInSource(
    `beforeAll(async () => {
       tempDb = await startEmbeddedPostgresTestDatabase("probe-");
     });`,
    "<synthetic-inherits>",
  );
  assert.deepEqual(
    inherits.map(({ hook, budgetMs }) => `${hook}:${budgetMs}`),
    ["beforeAll:null"],
    "a hook with no inline argument was not scored as inheriting the project config",
  );

  // Must see through a file-local wrapper, same miss the body sweep measured.
  const viaWrapper = bootingHooksInSource(
    `async function startDatabase(prefix) {
       return startEmbeddedPostgresTestDatabase(prefix);
     }
     beforeAll(async () => {
       tempDb = await startDatabase("probe-");
     }, 60_000);`,
    "<synthetic-hook-wrapper>",
  );
  assert.deepEqual(
    viaWrapper.map(({ hook, budgetMs }) => `${hook}:${budgetMs}`),
    ["beforeAll:60000"],
    "the booting-hook detector cannot see through a file-local wrapper",
  );

  // Must-reject: a hook that only USES an already-booted handle boots nothing,
  // and demanding a budget for it is the over-match that inflated one package
  // 7 -> 77 when the body sweep was first drafted.
  assert.deepEqual(
    bootingHooksInSource(
      `beforeEach(async () => { await db.query(truncateAll); }, 5_000);`,
      "<synthetic-receives>",
    ),
    [],
    "a hook that only uses an existing handle was scored as booting one",
  );

  // Must-reject: a boot in a TEST body is the booting-BODY floor's hazard, on a
  // different knob. Scoring it here would double-report it and would demand a
  // hook budget for something no hook runs.
  assert.deepEqual(
    bootingHooksInSource(
      `it("boots", async () => { const db = new PGlite(); expect(db).toBeTruthy(); }, 30_000);`,
      "<synthetic-body>",
    ),
    [],
    "a boot in a test body was scored against the hook budget",
  );
});

test("a non-literal budget is reported as UNKNOWN by all three detectors, not as inheriting", () => {
  // THE load-bearing control for PEN-6772, and the reason it is written as a
  // MUST-REPORT rather than a must-reject: a guard exercised only against
  // inputs it has to reject can be vacuous and still green. The three sweeps
  // in this file each resolved the project config and then read the per-call
  // override with a numeric-literal regex, so every other spelling scored
  // `null` = "inherits the project's 120s" = PASS. That is the exact cap these
  // guards exist to catch, walking through all three of them.
  //
  // Each spelling is asserted against ALL THREE detectors, because the defect
  // was copied into all three and fixing one carrier silently leaves the rest.
  const spellings = [
    ["a named constant", "HOOK_TIMEOUT_MS"],
    ["an expression", "SOME_BASE_MS - 1_000"],
    ["an options object", "{ timeout: 30_000 }"],
  ];

  for (const [description, budget] of spellings) {
    const hook = bootingHooksInSource(
      `beforeAll(async () => {
         tempDb = await startEmbeddedPostgresTestDatabase("probe-");
       }, ${budget});`,
      "<synthetic-booting-hook>",
    );
    assert.deepEqual(
      hook.map(({ hook: name, budgetMs }) => `${name}:${budgetMs}`),
      [`beforeAll:${UNKNOWN_BUDGET}`],
      `booting-hook detector scored ${description} as something other than UNKNOWN`,
    );

    const realIo = realIoHooksInSource(
      `beforeAll(async () => { db = new PGlite(); }, ${budget});`,
      "<synthetic-real-io-hook>",
    );
    assert.deepEqual(
      realIo.map(({ hook: name, budgetMs }) => `${name}:${budgetMs}`),
      [`beforeAll:${UNKNOWN_BUDGET}`],
      `real-I/O hook detector scored ${description} as something other than UNKNOWN`,
    );

    const body = bootingTestBodiesInSource(
      `it("boots", async () => {
         const database = await startEmbeddedPostgresTestDatabase("probe-");
         expect(database).toBeTruthy();
       }, ${budget});`,
      "<synthetic-booting-body>",
    );
    assert.deepEqual(
      body.map(({ budgetMs }) => String(budgetMs)),
      [UNKNOWN_BUDGET],
      `booting-body detector scored ${description} as something other than UNKNOWN`,
    );
  }
});

test("an apostrophe in a callback comment does not hide the budget from any detector", () => {
  // Regression, found by Ally reviewing `30fe3a0`. The argument splitter used
  // to treat every `'` as opening a string literal, comments included. A
  // comment inside the callback saying `doesn't` therefore opened a pseudo-
  // string that ran to the end of the call and SWALLOWED the comma before the
  // budget, so the callback and the budget arrived as ONE argument.
  // `isCallbackArgument` matched it and the call read as "passes no budget" --
  // which is scored as inheriting the project config, i.e. a PASS.
  //
  // It is the fail-open this whole file is about, reintroduced by the reader
  // written to close it, and it was a REGRESSION AGAINST BASE: the numeric
  // regex it replaced never looked at apostrophes at all.
  //
  // Asserted as a MUST-REPORT against all three detectors: the budget has to
  // read as the sub-floor 60_000 it literally is. `null` here is the bug.
  const comment = "// the prefix doesn't matter here";

  const hook = bootingHooksInSource(
    `beforeAll(async () => {
       ${comment}
       tempDb = await startEmbeddedPostgresTestDatabase("probe-");
     }, 60_000);`,
    "<synthetic-apostrophe-hook>",
  );
  assert.deepEqual(
    hook.map(({ hook: name, budgetMs }) => `${name}:${budgetMs}`),
    ["beforeAll:60000"],
    "booting-hook detector lost the budget to an apostrophe in a comment",
  );

  const realIo = realIoHooksInSource(
    `beforeAll(async () => {
       ${comment}
       db = new PGlite();
     }, 60_000);`,
    "<synthetic-apostrophe-real-io>",
  );
  assert.deepEqual(
    realIo.map(({ hook: name, budgetMs }) => `${name}:${budgetMs}`),
    ["beforeAll:60000"],
    "real-I/O hook detector lost the budget to an apostrophe in a comment",
  );

  const body = bootingTestBodiesInSource(
    `it("boots", async () => {
       ${comment}
       const database = await startEmbeddedPostgresTestDatabase("probe-");
       expect(database).toBeTruthy();
     }, 60_000);`,
    "<synthetic-apostrophe-body>",
  );
  assert.deepEqual(
    body.map(({ budgetMs }) => String(budgetMs)),
    ["60000"],
    "booting-body detector lost the budget to an apostrophe in a comment",
  );
  assert.ok(
    body[0].budgetMs < EMBEDDED_POSTGRES_BODY_FLOOR_MS,
    "the recovered budget no longer offends the floor -- this control proves nothing",
  );
});

test("an unreadable argument list fails CLOSED, not as inheriting", () => {
  // The second half of the same fix. When the splitter cannot finish -- an
  // unterminated string or an unbalanced bracket, whatever the cause -- the
  // honest answer is UNKNOWN. Returning `null` would mean "this call passes no
  // budget", a positive claim the parse never established, and UNKNOWN is a
  // floor violation everywhere while `null` is a pass.
  const truncated = bootingHooksInSource(
    `beforeAll(async () => {
       const prefix = "unterminated;
       tempDb = await startEmbeddedPostgresTestDatabase(prefix);
     }, 60_000);`,
    "<synthetic-unterminated>",
  );
  assert.deepEqual(
    truncated.map(({ budgetMs }) => String(budgetMs)),
    [UNKNOWN_BUDGET],
    "an unterminated string scored as inheriting the config instead of UNKNOWN",
  );

  // And a block comment that never closes, which the stripper reports the same
  // way rather than silently blanking the rest of the call.
  const openBlock = bootingHooksInSource(
    `beforeAll(async () => {
       /* never closed
       tempDb = await startEmbeddedPostgresTestDatabase("probe-");
     }, 60_000);`,
    "<synthetic-open-block>",
  );
  assert.deepEqual(
    openBlock.map(({ budgetMs }) => String(budgetMs)),
    [UNKNOWN_BUDGET],
    "an unterminated block comment scored as inheriting the config instead of UNKNOWN",
  );
});

test("an UNKNOWN budget is a floor violation, and resolving a budget is not a way to launder it", () => {
  // The companion half: reporting UNKNOWN buys nothing unless the sweeps ACT
  // on it. These are the predicates the three sweeps actually apply -- pulled
  // out so the fail-closed arm is reachable without the filesystem -- so an
  // edit that re-collapses UNKNOWN into the inherit arm fails right here.
  const floorArgs = {
    configuredMs: 120_000,
    floorMs: EMBEDDED_POSTGRES_HOOK_FLOOR_MS,
    overrideSource: "per-hook",
  };

  // MUST-REPORT: unreadable offends, and is labelled so the author is told why.
  const unreadable = floorVerdict(UNKNOWN_BUDGET, floorArgs);
  assert.equal(unreadable.offends, true, "an unreadable budget cleared the floor");
  assert.equal(unreadable.source, "unreadable");
  assert.equal(
    overrideUndercutsConfig(UNKNOWN_BUDGET, 120_000),
    true,
    "an unreadable override was treated as clearing its project config",
  );

  // MUST-ACCEPT, and this is what stops the rule above from being vacuous: a
  // sweep that reported everything would pass the assertions above and fail
  // these. No argument inherits; a readable argument at or above the floor is
  // fine; an argument above the config is a hook asking for MORE, which is
  // deliberately permitted.
  assert.equal(floorVerdict(null, floorArgs).offends, false, "an inheriting hook was reported");
  assert.equal(floorVerdict(null, floorArgs).source, "config");
  assert.equal(floorVerdict(240_000, floorArgs).offends, false, "a raised budget was reported");
  assert.equal(
    overrideUndercutsConfig(null, 120_000),
    false,
    "a hook with no argument was scored as an override",
  );
  assert.equal(
    overrideUndercutsConfig(240_000, 120_000),
    false,
    "a deliberately-raised override was reported as undercutting the config",
  );

  // MUST-REPORT: a readable argument below the floor is still an offence, and
  // is labelled as an override rather than as inherited.
  const capped = floorVerdict(30_000, floorArgs);
  assert.equal(capped.offends, true, "a 30s booting-hook budget cleared the floor");
  assert.equal(capped.source, "per-hook");
  assert.equal(overrideUndercutsConfig(30_000, 120_000), true);

  // MUST-REPORT: an inherited config BELOW the floor is an offence too -- the
  // arm the exception table covers, and the one `unreadable` must never reach.
  assert.equal(floorVerdict(null, { ...floorArgs, configuredMs: 60_000 }).offends, true);

  // Resolving a spelling must not become a way to LAUNDER it: a named constant
  // hiding a sub-floor number reads as that number, not as "inherits".
  const resolvedButTight = bootingHooksInSource(
    `const TIGHT_MS = 30_000;
     beforeAll(async () => {
       tempDb = await startEmbeddedPostgresTestDatabase("probe-");
     }, TIGHT_MS);`,
    "<synthetic-resolved-tight>",
  );
  assert.equal(resolvedButTight[0].budgetMs, 30_000, "a named constant was not resolved to its value");
  assert.equal(floorVerdict(resolvedButTight[0].budgetMs, floorArgs).offends, true);

  // And the arm that keeps fail-closed from becoming a false-alarm generator:
  // the two legitimate non-literal budgets in this repo both resolve.
  const sum = realIoHooksInSource(
    `const BASE_MS = 300_000;
     beforeAll(async () => { db = new PGlite(); }, BASE_MS + 60_000);`,
    "<synthetic-resolvable-sum>",
  );
  assert.equal(sum[0].budgetMs, 360_000, "a sum of file-local constants was not resolved");

  const product = realIoHooksInSource(
    `const STEP_MS = 10_000;
     const BUDGET_MS = STEP_MS * 24;
     beforeAll(async () => { db = new PGlite(); }, BUDGET_MS);`,
    "<synthetic-resolvable-product>",
  );
  assert.equal(product[0].budgetMs, 240_000, "a product of file-local constants was not resolved");
});

test("the budget reader tells a callback apart from a budget", () => {
  // The three outcomes have to be distinguishable on the shapes that actually
  // occur, or the fail-closed arm above becomes a false alarm generator: a
  // hook whose ONLY argument is its callback must read `null` (inherits), not
  // UNKNOWN. A test title containing a comma or a bracket must not split the
  // argument list and strand the budget either.
  const inherits = realIoHooksInSource(
    `beforeAll(async () => { db = new PGlite(); });`,
    "<synthetic-inherits>",
  );
  assert.equal(inherits[0].budgetMs, null, "a hook passing only a callback was read as carrying a budget");

  const namedCallback = realIoHooksInSource(
    `beforeAll(setUpDatabase);
     function setUpDatabase() { db = new PGlite(); }`,
    "<synthetic-named-callback>",
  );
  assert.equal(namedCallback.length, 0, "a hook whose body is elsewhere was scored on its own text");

  const awkwardTitle = bootingTestBodiesInSource(
    `it("boots, then {opens} a (handle)", async () => {
       const database = await startEmbeddedPostgresTestDatabase("probe-");
       expect(database).toBeTruthy();
     }, 60_000);`,
    "<synthetic-awkward-title>",
  );
  assert.equal(
    awkwardTitle[0].budgetMs,
    60_000,
    "a comma or bracket inside a test title stranded the budget argument",
  );

  const trailingComma = bootingTestBodiesInSource(
    `it(
       "boots",
       async () => {
         const database = await startEmbeddedPostgresTestDatabase("probe-");
         expect(database).toBeTruthy();
       },
       60_000,
     );`,
    "<synthetic-trailing-comma>",
  );
  assert.equal(
    trailingComma[0].budgetMs,
    60_000,
    "a multi-line call with a trailing comma stranded the budget argument",
  );
});
