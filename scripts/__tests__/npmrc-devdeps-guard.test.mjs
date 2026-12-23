import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function readRepoFile(relativePath) {
  return readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function workflowJobBody(workflow, jobName) {
  const jobStart = workflow.indexOf(`  ${jobName}:`);
  assert.notEqual(jobStart, -1, `pr.yml must define a ${jobName} job.`);

  const rest = workflow.slice(jobStart + 1);
  const nextJob = rest.search(/\n {2}[A-Za-z0-9_-]+:\n/);
  return nextJob === -1 ? workflow.slice(jobStart) : workflow.slice(jobStart, jobStart + 1 + nextJob);
}

/**
 * Extract the elements of a literal bash array assignment (`name=( a b c )`)
 * from a workflow `run:` block, in source order. Elements are unquoted and a
 * leading `$` is stripped, so `"$FOO_RESULT"` reads back as `FOO_RESULT`.
 * Returns null when the array is absent, letting callers emit a precise
 * failure rather than an opaque parse error.
 */
function parseBashArrayElements(body, arrayName) {
  const match = new RegExp(String.raw`\b${arrayName}=\(([^)]*)\)`).exec(body);
  if (match === null) return null;
  return match[1]
    .split(/\s+/)
    .filter((element) => element !== "")
    .map((element) => element.replace(/^"(.*)"$/, "$1").replace(/^\$/, ""));
}

/**
 * Parse .npmrc into key/value pairs, ignoring comments and blank lines, so a
 * setting that only appears inside an explanatory comment cannot satisfy these
 * assertions.
 */
function parseNpmrc(contents) {
  const settings = new Map();
  for (const rawLine of contents.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const separator = line.indexOf("=");
    if (separator === -1) continue;
    settings.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim());
  }
  return settings;
}

// BLO-19064. pnpm treats NODE_ENV=production as an implicit `--prod`: it skips
// every devDependency and still exits 0. The agent toolchain image inherits
// NODE_ENV=production from the paperclip-runtime base, so without this setting a
// plain `pnpm install` leaves no vitest/typescript/esbuild/tsx and no test,
// typecheck or build entrypoint can run.
test(".npmrc keeps devDependencies installable under NODE_ENV=production", () => {
  const settings = parseNpmrc(readRepoFile(".npmrc"));

  assert.equal(
    settings.get("production"),
    "false",
    ".npmrc must set `production=false`, otherwise NODE_ENV=production silently prunes every devDependency (BLO-19064).",
  );

  // `prod=false` looks equivalent and is not: pnpm 9.15.4 still prunes. Fail
  // loudly if someone "simplifies" the working key into the broken alias.
  assert.ok(
    !settings.has("prod") || settings.has("production"),
    "The `prod` alias does not override NODE_ENV in pnpm 9.x; keep the `production` key.",
  );
});

test("pr.yml guards the install against an ambient NODE_ENV=production", () => {
  const prWorkflow = readRepoFile(".github/workflows/pr.yml");

  assert.match(
    prWorkflow,
    /^ {2}worktree_install:$/m,
    "pr.yml must define a worktree_install job that exercises a from-scratch install.",
  );

  const jobBody = workflowJobBody(prWorkflow, "worktree_install");

  // The job is only a regression guard if it reproduces the broken environment.
  assert.match(
    jobBody,
    /env:\n\s+NODE_ENV: production/,
    "worktree_install must pin NODE_ENV: production so removing the .npmrc setting fails CI.",
  );

  assert.match(jobBody, /git worktree add --detach "\$RUNNER_TEMP\/\.\.\//);
  // BLO-65490: deleting the tree, here or via the runner's $RUNNER_TEMP cleanup,
  // can outlast timeout-minutes.
  assert.doesNotMatch(jobBody, /git worktree remove|(?:RUNNER_TEMP|runner\.temp \}\})\/worktree-install-check/);
  assert.match(jobBody, /pnpm install --frozen-lockfile/);

  // A worktree materializes files from git HEAD, so it would otherwise miss a
  // lockfile the policy job regenerated and fail on ERR_PNPM_OUTDATED_LOCKFILE.
  assert.match(jobBody, /cp pnpm-lock\.yaml/);

  for (const dependency of ["vitest", "typescript", "esbuild", "cross-env", "@playwright/test"]) {
    assert.ok(
      jobBody.includes(dependency),
      `worktree_install must assert the root devDependency ${dependency} was installed.`,
    );
  }

  assert.match(jobBody, /node_modules\/\.bin\/vitest/);
  assert.match(jobBody, /pnpm exec vitest --version/);

  const verifyBody = workflowJobBody(prWorkflow, "verify");
  assert.match(
    verifyBody,
    /needs:\s*\[[^\]]*\bworktree_install\b[^\]]*\]/,
    "The legacy required verify job must depend on worktree_install so the guard gates merges.",
  );
  assert.match(verifyBody, /WORKTREE_INSTALL_RESULT:\s*\${{\s*needs\.worktree_install\.result\s*}}/);
  // BLO-20867 replaced the flat `test "$X" = "success"` check with a lane
  // classifier so cancelled/skipped/failed lanes get distinct annotations, and
  // BLO-20789 then rewrote that classifier from an associative map to two
  // parallel indexed arrays for Bash 3 portability. The regression guard this
  // test cares about — a failed worktree_install actually fails the required
  // verify check — survives that rewrite only if worktree_install's *result*
  // is still what gets classified under worktree_install's *name*.
  //
  // The associative map paired name to result by construction. Parallel arrays
  // do not: dropping or reordering one element silently shifts every later
  // lane onto its neighbour's result, so a green build could mask a failed
  // install. Validate the pairing positionally rather than pattern-matching a
  // literal, so this guard keeps holding under a future refactor and fails on
  // the misalignment the array form newly makes possible.
  // BLO-28999 added a lane-classification step ahead of the aggregation step,
  // and it carries its own `lane_names`/`lane_results`/`case` block. Scope the
  // assertions below to the aggregation step — the one that IS the gate — so
  // they keep describing the script they were written for rather than
  // silently retargeting onto whichever step happens to appear first.
  // Capture the index and assert it before slicing: `indexOf` returns -1 when
  // the step name is absent, and `slice(-1)` then yields the last character of
  // the file — a truthy one-character string, so asserting on the slice can
  // never fail. The regression would still be caught by the `lane_names`
  // assertion below, but it would report a missing array rather than the
  // missing step this assertion exists to name.
  const aggregationStart = verifyBody.indexOf("- name: Fail if any split verify lane failed");
  assert.notEqual(
    aggregationStart,
    -1,
    "verify must retain the lane-outcome aggregation step.",
  );
  const aggregationBody = verifyBody.slice(aggregationStart);

  const laneNames = parseBashArrayElements(aggregationBody, "lane_names");
  const laneResults = parseBashArrayElements(aggregationBody, "lane_results");
  assert.ok(laneNames !== null, "verify must classify lanes via a lane_names array.");
  assert.ok(laneResults !== null, "verify must classify lanes via a lane_results array.");
  assert.equal(
    laneNames.length,
    laneResults.length,
    "lane_names and lane_results are paired by index; unequal lengths shift lanes onto the wrong result.",
  );

  assert.deepEqual(
    laneResults,
    laneNames.map((lane) => `${lane.toUpperCase()}_RESULT`),
    "Each lane_results entry must be the ${LANE}_RESULT env var of the lane_names entry at the same index.",
  );

  const worktreeInstallIndex = laneNames.indexOf("worktree_install");
  assert.notEqual(
    worktreeInstallIndex,
    -1,
    "verify's lane_names must include worktree_install so a failed install fails the required check.",
  );
  assert.equal(
    laneResults[worktreeInstallIndex],
    "WORKTREE_INSTALL_RESULT",
    "worktree_install must be classified against its own result, not a neighbouring lane's.",
  );

  // The arrays are only paired if the loop reads both at the same index.
  assert.match(
    aggregationBody,
    /for i in "\$\{!lane_names\[@\]\}";\s*do\s*\n\s*lane="\$\{lane_names\[\$i\]\}"\s*\n\s*case "\$\{lane_results\[\$i\]\}" in/,
    "verify must iterate lane_names and lane_results under a shared index so names and results stay paired.",
  );
  // BLO-28999 split the default branch: a lane the classifier proved was
  // killed mid-job by the runner pool goes to `infra_lanes` (different
  // wording), everything else still goes to `failed_lanes`. The guard's
  // intent is unchanged and is what matters here — an unrecognized result
  // must never fall through to silence — so assert BOTH destinations exist
  // and, crucially, that BOTH of them still gate `exit 1`. A killed lane is
  // explained differently; it is not excused.
  const defaultBranch = aggregationBody.match(/\*\)([\s\S]*?);;/)?.[1] ?? "";
  assert.match(
    defaultBranch,
    /failed_lanes\+=\("\$lane"\)/,
    "verify must still treat an unrecognized/failed lane result as a failure, not silently pass.",
  );
  assert.match(
    defaultBranch,
    /infra_lanes\+=\("\$lane"\)/,
    "verify must route a proven runner kill to infra_lanes so it is explained, not misattributed.",
  );
  assert.match(
    aggregationBody,
    /if \[ "\$\{#failed_lanes\[@\]\}" -gt 0 \];\s*then[\s\S]*?exit 1/,
    "verify must exit non-zero when any lane (including worktree_install) is in failed_lanes.",
  );
  assert.match(
    aggregationBody,
    /if \[ "\$\{#infra_lanes\[@\]\}" -gt 0 \];\s*then[\s\S]*?exit 1/,
    "verify must exit non-zero for an infrastructure kill too — this changes the explanation, not the gate.",
  );
});

// PEN-5032. `worktree_install` is the one lane that must NOT enable
// `actions/setup-node`'s pnpm cache. The cache runs its save in a post-step
// with no timeout input, so it cannot be bounded in place. On merge-queue head
// c9021a88 (PR #3105, run 40897060922) `Post Setup Node.js` hung ten minutes
// and took the job past its `timeout-minutes: 20`. GitHub scores a timeout
// kill as `cancelled`, `verify` fails closed on a cancelled lane, and the
// merge queue ejected a PR whose every substantive step -- including the
// BLO-19064 assertion this lane exists for -- had already passed.
//
// This lane's `NODE_ENV: production` pin is NOT part of that reasoning. The
// store it would save is dev-inclusive like every other lane's, because
// `.npmrc` sets `production=false` (asserted above) and the job's own `Assert
// the install is complete` step fails if that ever stops holding. There is no
// shared-cache-key hazard here.
//
// Asserting on the job body rather than the whole file is deliberate: the
// other lanes restore the store through .github/actions/restore-pnpm-store,
// which has no save step, and must keep doing so. (No lane sets `cache: pnpm`
// any more; scripts/__tests__/ci-cache-routing.test.mjs holds that.)
test("worktree_install does not enable setup-node's pnpm cache", () => {
  const prWorkflow = readRepoFile(".github/workflows/pr.yml");
  const jobBody = workflowJobBody(prWorkflow, "worktree_install");

  // Negative control: the anchor still exists, so this test cannot pass by
  // matching an empty or mis-sliced job body.
  assert.match(
    jobBody,
    /\n      - name: Setup Node\.js\n/,
    "worktree_install must still set Node up; this test asserts how, not whether.",
  );
  assert.match(
    jobBody,
    // Any ref: this asserts the block shape, not the major (a Dependabot bump must not fail it).
    /uses: actions\/setup-node@[^\s]+[^\n]*\n        with:\n          node-version: 24\n\n/,
    "worktree_install's setup-node block must end at node-version — no cache input.",
  );
  assert.doesNotMatch(
    jobBody,
    /^\s*cache: pnpm\s*$/m,
    "worktree_install must not enable the setup-node pnpm cache (PEN-5032): its post-step " +
      "save is unbounded and killed the job via timeout-minutes.",
  );

  // Positive control for the slicing AND for the scope of this rule: the other
  // lanes still restore the store, so a change that dropped the restore
  // repo-wide fails here rather than passing quietly. Count `uses:` lines with
  // the same line anchoring as above, so prose mentions of the action in
  // pr.yml's comments cannot inflate the total and hide the loss of a lane.
  const restoringLanes = (
    prWorkflow.match(/^\s*uses: \.\/\.github\/actions\/restore-pnpm-store\s*$/gm) ?? []
  ).length;
  assert.ok(
    restoringLanes >= 6,
    `pr.yml should still restore the pnpm store on the other lanes; found ${restoringLanes} ` +
      "restore steps, expected at least the 6 that exist alongside worktree_install.",
  );
});
