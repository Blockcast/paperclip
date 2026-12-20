// Ally-gated heavy CI (R1) contract: design ally-gated-ci.md §2, §3.5, §4.2.
//
// Owner directive 2026-10-07 (~01:55Z): "also actively work to reduce and
// isolate CPU waste from CI. CI is suboptimal across the org as you saw in
// this conversation, with jobs running without new signal on each PR, or
// before ally approved resulting in CI runs that are unecessary."
//
// What must hold, and the failure each assertion guards:
//   I1  the hold decides WHEN heavy lanes run, never WHETHER: `verify` keeps
//       `always() && !cancelled()` and needs the hold and every heavy lane;
//   I2  no vacuous pass: the hold never skips (no job-level `if:`), a missing
//       or unreadable verdict holds, and `verify` fails while it holds;
//   I4  release decisions run from trusted default-branch code only: the two
//       jobs holding `actions: write` (the dispatcher's `unlock`, the sweep's
//       `ally_verdict_backstop`) check out the default branch with a
//       SHA-pinned actions/checkout, never name pull request content or move
//       the work tree, write nothing but `actions`, and dispatch at the
//       default branch;
//   I6  exactly once per head: only attempt 1 of the newest run is re-run.
// Plus two availability rules from Ally's review of 2365a502: a PR its own
// reviewer opened is not held while no signal can release it (BLO-34316 makes
// its B neutral and nothing publishes S yet), and the kill switch releases the
// heads it finds already held, not only future pushes. And one from its review
// of 51a85a1ac8: a fork head is not held either, because no release path acts
// on a head outside this repository.
// Node builtins only: `policy` runs this before any install.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ATTESTATION_LAG_GRACE_SECONDS,
  ATTESTATION_LAG_QUERY,
  attestationLagFindings,
  chooseRun,
  liveHeadRefusal,
  MAX_PR_PAGES,
  pullsForHead,
  rerunDecision,
  selectBackstopCandidates,
} from "../ally-verdict-ci.mjs";
import { decide, preconditionRefusal } from "../../.github/actions/verdict-dispatch/eligible.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => readFileSync(path.join(root, rel), "utf8");
const prYml = read(".github/workflows/pr.yml");
const dispatcherYml = read(".github/workflows/dispatch-ally-verdict-ci.yml");
const sweepYml = read(".github/workflows/review-gate-sweep.yml");
const collapse = (text) => String(text).trim().replace(/\s+/g, " ");

// Top-level jobs as raw text blocks, keyed by id.
function jobBlocks(workflow) {
  const body = workflow.slice(workflow.indexOf("\njobs:\n") + 7);
  const blocks = {};
  const re = /^ {2}([A-Za-z0-9_-]+):\n/gm;
  const marks = [...body.matchAll(re)];
  marks.forEach((m, i) => {
    blocks[m[1]] = body.slice(m.index, i + 1 < marks.length ? marks[i + 1].index : body.length);
  });
  return blocks;
}

function needsOf(block) {
  const inline = /^ {4}needs: \[([^\]]*)\]/m.exec(block);
  const multi = /^ {4}needs:\n\s*\[([^\]]*)\]/m.exec(block);
  const list = (inline ?? multi)?.[1] ?? "";
  return list.split(",").map((s) => s.trim()).filter(Boolean);
}

const runsOn = (block) => /^ {4}runs-on: (.+)$/m.exec(block)?.[1] ?? "";
const jobIf = (block) => /^ {4}if: (.+)$/m.exec(block)?.[1];

// The shell of a named step's `run: |` block, de-indented.
function stepScript(block, stepName) {
  const start = block.indexOf(`- name: ${stepName}\n`);
  assert.notEqual(start, -1, `step "${stepName}" not found`);
  const runAt = block.indexOf("run: |\n", start);
  const indent = block.slice(block.lastIndexOf("\n", runAt) + 1, runAt).length + 2;
  const lines = [];
  for (const line of block.slice(runAt + 7).split("\n")) {
    if (line !== "" && !line.startsWith(" ".repeat(indent))) break;
    lines.push(line.slice(indent));
  }
  return lines.join("\n");
}

// A job's steps as raw text, one entry per `- ` item at the steps indent.
function stepsOf(block) {
  const marker = "\n    steps:\n";
  const at = block.indexOf(marker);
  assert.notEqual(at, -1, "job has no `steps:`");
  return block
    .slice(at + marker.length)
    .split(/^ {6}- /m)
    .slice(1)
    .map((step) => `      - ${step}`);
}

const usesOf = (step) => /^(?: {6}- | {8})uses: ([^\s#]+)/m.exec(step)?.[1] ?? null;
const withValue = (step, key) => new RegExp(`^ {10}${key}: (.+)$`, "m").exec(step)?.[1]?.trim();

// Every line that can execute or configure something: comment lines and step
// names dropped, a backslash-newline continuation joined into one command.
const codeOf = (block) =>
  block
    .replace(/\\\r?\n/g, " ")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line) && !/^\s*(?:- )?name:/.test(line))
    .join("\n");

// A job's own `permissions:` map; null when it declares none.
function permissionsOf(block) {
  const at = block.search(/^ {4}permissions:[ \t]*$/m);
  if (at === -1) return null;
  const scopes = {};
  for (const line of block.slice(at).split("\n").slice(1)) {
    if (!line.startsWith("      ")) break;
    const text = line.trim();
    if (text.startsWith("#")) continue;
    const pair = /^([a-z-]+):\s*([a-z-]+)\s*(?:#.*)?$/.exec(text);
    assert.ok(pair, `unreadable permissions line ${JSON.stringify(line)}`);
    scopes[pair[1]] = pair[2];
  }
  return scopes;
}

// A step's GITHUB_OUTPUT, as the runner gives it: a real file, read back into
// `outputs` so what a step hands the next steps is assertable apart from what it
// prints. Never /dev/stdout: on Linux Node hands a child a socketpair for stdio,
// and reopening a socket by path fails with ENXIO (macOS's /dev/fd dups the
// descriptor instead, which is how that passed locally and failed in CI).
function withGithubOutput(run) {
  const dir = mkdtempSync(path.join(tmpdir(), "ally-verdict-gate-"));
  const file = path.join(dir, "github_output");
  const read = () => (existsSync(file) ? readFileSync(file, "utf8") : "");
  try {
    const result = run(file);
    if (typeof result?.then === "function") {
      return result.then((value) => ({ ...value, outputs: read() })).finally(() => rmSync(dir, { recursive: true, force: true }));
    }
    const value = { ...result, outputs: read() };
    rmSync(dir, { recursive: true, force: true });
    return value;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function runBash(script, env) {
  return withGithubOutput((file) =>
    spawnSync("bash", ["-c", script], {
      env: { PATH: process.env.PATH, ...env, GITHUB_OUTPUT: file },
      encoding: "utf8",
    }),
  );
}

const jobs = jobBlocks(prYml);
const HEAVY = [
  "typecheck_release_registry",
  "worktree_install",
  "opencode_responses_replay",
  "opencode_k8s_seed_cold_start",
  "general_tests",
  "build",
  "canary_dry_run",
  "e2e",
];
const LOCAL_ACTION = /uses: \.\/\.github\/actions\/verdict-dispatch\n/g;
const MERGE_QUEUE_OR_LIGHT = "${{ github.event_name == 'merge_group' && 'arc-merge-queue' || 'arc-paperclip-light' }}";

test("Tier 1 is exactly the jobs on a heavy pool, and every one of them needs the hold", () => {
  const heavyPool = /'(arc-paperclip-general|arc-paperclip-e2e|arc-default|default|arc-dind|arc-ciab|arc-multicast-integ)'/;
  const onHeavyPool = Object.entries(jobs)
    .filter(([, block]) => heavyPool.test(runsOn(block)))
    .map(([id]) => id)
    .sort();
  assert.deepEqual(onHeavyPool, [...HEAVY].sort(), "a job moved onto (or off) a Tier-1 pool: update HEAVY and its `needs:`");
  for (const id of HEAVY) assert.ok(needsOf(jobs[id]).includes("ally_verdict"), `${id} must need ally_verdict`);
});

test("Tier 0 stays per-push: policy, helm_chart and vendor_claude_k8s do not wait for Ally", () => {
  for (const id of ["policy", "helm_chart", "vendor_claude_k8s"]) {
    assert.ok(jobs[id], `${id} missing`);
    assert.ok(!needsOf(jobs[id]).includes("ally_verdict"), `${id} must stay per-push (design I8)`);
  }
});

test("verify needs the hold, and its `if:` is unchanged (never an attestation `if:`)", () => {
  assert.ok(needsOf(jobs.verify).includes("ally_verdict"));
  assert.equal(jobIf(jobs.verify), "${{ always() && !cancelled() }}");
});

test("the hold job never skips, keeps merge_group off arc-light, and evaluates the vendored predicate", () => {
  const block = jobs.ally_verdict;
  assert.ok(block, "pr.yml must define ally_verdict");
  assert.match(block, /^ {4}name: ally-verdict$/m);
  // BLO-22428: merge_group traffic must not queue behind the pull_request
  // backlog that saturates arc-light; same expression as `policy` and `verify`.
  assert.equal(runsOn(block), MERGE_QUEUE_OR_LIGHT);
  assert.equal(runsOn(jobs.policy), MERGE_QUEUE_OR_LIGHT, "policy's expression moved; keep the hold on the same one");
  assert.equal(jobIf(block), undefined, "a job-level `if:` would skip the hold, and a skipped need passes (I2)");
  assert.doesNotMatch(block, /continue-on-error/, "an evaluation error must hold the lanes, not pass");
  assert.equal([...block.matchAll(LOCAL_ACTION)].length, 1);
  assert.match(block, /sparse-checkout: \|\n {12}\.github\/actions\/verdict-dispatch\n {12}scripts\/pr-test-request\.mjs\n/);
  assert.match(block, /head-sha: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  assert.match(block, /bypass: \$\{\{ vars\.ALLY_GATED_CI_BYPASS \}\}/);
  assert.match(block, /PR_AUTHOR: \$\{\{ github\.event\.pull_request\.user\.login \}\}/);
  assert.match(block, /HOLD_SELF_AUTHORED: \$\{\{ vars\.ALLY_GATED_CI_HOLD_SELF_AUTHORED \}\}/);
  assert.match(block, /HEAD_REPO: \$\{\{ github\.event\.pull_request\.head\.repo\.full_name \}\}\n/);
  assert.match(block, /REPOSITORY: \$\{\{ github\.repository \}\}\n/);
  assert.match(block, /RUN_ATTEMPT: \$\{\{ github\.run_attempt \}\}/);
});

const MODE_STEP = "Decide whether this run waits for an Ally verdict";

test("mode step: merge_group and the bypass release at once; a pull_request is evaluated; anything else holds", () => {
  const script = stepScript(jobs.ally_verdict, MODE_STEP);
  const pr = { EVENT_NAME: "pull_request", PR_AUTHOR: "kkroo" };
  const cases = [
    [{ EVENT_NAME: "merge_group" }, 0, "evaluate=false"],
    [{ ...pr, BYPASS: "true" }, 0, "evaluate=false"],
    [{ ...pr, BYPASS: "TRUE" }, 0, "evaluate=false"],
    [{ ...pr, BYPASS: "" }, 0, "evaluate=true"],
    [{ ...pr, BYPASS: "false" }, 0, "evaluate=true"],
    [{ ...pr, BYPASS: "yes" }, 0, "evaluate=true"],
    [{ ...pr, BYPASS: " true" }, 0, "evaluate=true"],
    [{ EVENT_NAME: "push" }, 1, null],
  ];
  for (const [env, status, output] of cases) {
    const result = runBash(script, env);
    assert.equal(result.status, status, JSON.stringify(env) + result.stdout + result.stderr);
    // Exactly what the next steps read: one `evaluate=` line, or nothing when it holds outright.
    assert.equal(result.outputs, output === null ? "" : `${output}\n`, JSON.stringify(env) + result.stderr);
  }
});

// BLO-34316: the server withholds B's `clean` whenever the PR author shares the
// reviewer identity (githubSharesReviewerIdentity: the `allyblockcast` seat,
// `allyblockcast[bot]` or `app/allyblockcast`, compared lowercased), so B is
// never `success` on such a PR, and S (ci/ally-head-attested) has no producer
// yet. Holding those PRs would hold them for good.
const SELF_AUTHORED = ["allyblockcast[bot]", "allyblockcast", "app/allyblockcast", "AllyBlockcast[bot]", "ALLYBLOCKCAST"];
const NOT_SELF_AUTHORED = ["kkroo", "allyblockcast-bot", "xallyblockcast", "allyblockcast[bot]x", "app/allyblockcastx", "dependabot[bot]", ""];

test("mode step: a PR its own reviewer opened runs heavy CI per push until the owner opts it in", () => {
  const script = stepScript(jobs.ally_verdict, MODE_STEP);
  for (const author of SELF_AUTHORED) {
    for (const hold of ["", "false", "yes", " true"]) {
      const result = runBash(script, { EVENT_NAME: "pull_request", PR_AUTHOR: author, HOLD_SELF_AUTHORED: hold });
      assert.equal(result.status, 0, `${author}/${hold}: ${result.stdout}${result.stderr}`);
      assert.equal(result.outputs, "evaluate=false\n", `${author} with HOLD_SELF_AUTHORED=${JSON.stringify(hold)} must not be held`);
      assert.match(result.stdout, /::notice title=ally-verdict: self-authored PR::/);
    }
    for (const hold of ["true", "TRUE", "True"]) {
      const result = runBash(script, { EVENT_NAME: "pull_request", PR_AUTHOR: author, HOLD_SELF_AUTHORED: hold });
      assert.equal(result.outputs, "evaluate=true\n", `${author}: the owner opted self-authored PRs in`);
    }
  }
  for (const author of NOT_SELF_AUTHORED) {
    const result = runBash(script, { EVENT_NAME: "pull_request", PR_AUTHOR: author, HOLD_SELF_AUTHORED: "" });
    assert.equal(result.status, 0);
    assert.equal(result.outputs, "evaluate=true\n", `${JSON.stringify(author)} is not the reviewer identity: gated`);
  }
});

// Ally's review of 51a85a1ac8: the shared predicate refuses a head outside this
// repository, and both release paths skip one before deciding (pullsForHead,
// selectBackstopCandidates), so a held fork head would be held for good while
// its annotation promised an automatic release. Same shape as the self-authored
// case, same answer: not held.
test("mode step: a fork head is not held, because no release path acts on one", () => {
  const script = stepScript(jobs.ally_verdict, MODE_STEP);
  const base = { EVENT_NAME: "pull_request", PR_AUTHOR: "kkroo", REPOSITORY: "Blockcast/paperclip" };
  // A deleted fork reads as an empty head repository: still not this one.
  for (const headRepo of ["someone/paperclip", "paperclipai/paperclip", "Blockcast/paperclip-fork", ""]) {
    const result = runBash(script, { ...base, HEAD_REPO: headRepo });
    assert.equal(result.status, 0, `${headRepo}: ${result.stdout}${result.stderr}`);
    assert.equal(result.outputs, "evaluate=false\n", `${JSON.stringify(headRepo)} is not this repository: never held`);
    assert.match(result.stdout, /::notice title=ally-verdict: fork PR::/);
  }
  for (const headRepo of ["Blockcast/paperclip", "blockcast/PAPERCLIP"]) {
    const result = runBash(script, { ...base, HEAD_REPO: headRepo });
    assert.equal(result.outputs, "evaluate=true\n", `${headRepo} is this repository: gated`);
    assert.doesNotMatch(result.stdout, /fork PR/);
  }
  // The bypass and the merge queue still decide first.
  assert.equal(runBash(script, { ...base, HEAD_REPO: "someone/paperclip", BYPASS: "true" }).outputs, "evaluate=false\n");
  assert.doesNotMatch(runBash(script, { ...base, HEAD_REPO: "someone/paperclip", BYPASS: "true" }).stdout, /fork PR/);
});

test("the exempt identity is the reviewer the server withholds B for (BLO-34316)", () => {
  // If the server's default reviewer moves, the identity whose PRs can never
  // reach B `success` moves with it, and the mode step's case list must follow.
  assert.match(read("server/src/services/pr-comment-review-gate.ts"), /^const DEFAULT_PR_REVIEWER_BOT_LOGIN = "allyblockcast\[bot\]";$/m);
  const script = stepScript(jobs.ally_verdict, MODE_STEP);
  assert.match(script, /allyblockcast\|allyblockcast\\\[bot\\\]\|app\/allyblockcast\)/);
});

const HOLD_STEP = "Hold heavy lanes until Ally's verdict";

test("hold step: only eligible=true releases; not eligible, an error, or a missing output holds with the annotation", () => {
  const script = stepScript(jobs.ally_verdict, HOLD_STEP);
  const head = "a".repeat(40);
  assert.equal(runBash(script, { ELIGIBLE: "true", BASIS: "head-attested", HEAD_SHA: head, RUN_ATTEMPT: "1" }).status, 0);
  for (const env of [
    // B neutral and no S yet: the predicate answers not eligible (fail closed).
    { ELIGIBLE: "false", REASON: "no positive Ally signal: ci/ally-head-attested=absent" },
    { ELIGIBLE: "false", REASON: "error: GitHub API 502" },
    { ELIGIBLE: "" },
    { ELIGIBLE: "TRUE" },
  ]) {
    const result = runBash(script, { ...env, HEAD_SHA: head, RUN_ATTEMPT: "1" });
    assert.equal(result.status, 1, JSON.stringify(env));
    // The release is conditional on a clean verdict; the annotation says so
    // instead of promising a rerun unconditionally.
    assert.match(
      result.stdout,
      /::error title=awaiting-ally-verdict::Heavy CI waits for a clean Ally verdict at a{40} \(gate\/ally-comment-findings or ci\/ally-head-attested success\); it then reruns automatically\./,
    );
  }
});

test("hold step: a run re-run by hand no longer promises the automatic release", () => {
  const script = stepScript(jobs.ally_verdict, HOLD_STEP);
  for (const attempt of ["2", "3", ""]) {
    const result = runBash(script, { ELIGIBLE: "false", REASON: "x", HEAD_SHA: "a".repeat(40), RUN_ATTEMPT: attempt });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /::error title=awaiting-ally-verdict::/);
    assert.doesNotMatch(result.stdout, /reruns automatically/, `attempt ${JSON.stringify(attempt)}`);
    assert.match(result.stdout, /re-run its failed jobs by hand/);
  }
});

const laneEnv = (overrides) => ({
  INFRA_LANES: "",
  HELM_CHART_RESULT: "success",
  TYPECHECK_RELEASE_REGISTRY_RESULT: "success",
  GENERAL_TESTS_RESULT: "success",
  WORKTREE_INSTALL_RESULT: "success",
  OPENCODE_RESPONSES_REPLAY_RESULT: "success",
  OPENCODE_K8S_SEED_COLD_START_RESULT: "success",
  BUILD_RESULT: "success",
  VENDOR_CLAUDE_K8S_RESULT: "success",
  VENDOR_OPENCODE_K8S_RESULT: "success",
  // PEN-6245. This is the SECOND hand-maintained copy of the lane defaults —
  // pr-verify-lane-outcome.test.mjs has the other, and only that one asserts
  // itself against pr.yml's arrays. A lane added to the workflow without an
  // entry here leaves $X_RESULT empty, which the script's `case` scores as a
  // failure, so every scenario in this file reds at once (BLO-17980's shape).
  // `secret_scan` needs only `policy`, so it is NOT held by `ally_verdict` and
  // stays `success` in the `held` fixture below.
  SECRET_SCAN_RESULT: "success",
  ALLY_VERDICT_RESULT: "success",
  RUN_ATTEMPT: "1",
  ...overrides,
});
const held = {
  ALLY_VERDICT_RESULT: "failure",
  TYPECHECK_RELEASE_REGISTRY_RESULT: "skipped",
  GENERAL_TESTS_RESULT: "skipped",
  WORKTREE_INSTALL_RESULT: "skipped",
  OPENCODE_RESPONSES_REPLAY_RESULT: "skipped",
  OPENCODE_K8S_SEED_COLD_START_RESULT: "skipped",
  BUILD_RESULT: "skipped",
};
const VERIFY_STEP = "Fail if any split verify lane failed";

test("verify fails red (not skipped) while the hold holds, and says it is a schedule state", () => {
  const script = stepScript(jobs.verify, VERIFY_STEP);
  const result = runBash(script, laneEnv(held));
  assert.equal(result.status, 1);
  assert.match(result.stdout, /::error title=verify: awaiting-ally-verdict::/);
  assert.match(result.stdout, /deferred: typecheck_release_registry general_tests/);
  assert.match(result.stdout, /re-runs this run's failed jobs automatically/);
  assert.doesNotMatch(result.stdout, /title=verify: lane skipped/);
  for (const value of ["skipped", "cancelled", ""]) {
    assert.equal(runBash(script, laneEnv({ ...held, ALLY_VERDICT_RESULT: value })).status, 1, `ally_verdict=${value}`);
  }
  const helmToo = runBash(script, laneEnv({ ...held, HELM_CHART_RESULT: "failure" }));
  assert.equal(helmToo.status, 1);
  assert.match(helmToo.stdout, /title=verify: lane failure::.*helm_chart/, "a Tier-0 failure is still reported under the hold");
  assert.equal(runBash(script, laneEnv({})).status, 0, "released and all green passes");
  assert.match(jobs.verify, /RUN_ATTEMPT: \$\{\{ github\.run_attempt \}\}/);
});

test("verify under a hold on a hand re-run says to re-run by hand, not that it reruns automatically", () => {
  const script = stepScript(jobs.verify, VERIFY_STEP);
  const result = runBash(script, laneEnv({ ...held, RUN_ATTEMPT: "2" }));
  assert.equal(result.status, 1);
  assert.match(result.stdout, /::error title=verify: awaiting-ally-verdict::/);
  assert.doesNotMatch(result.stdout, /re-runs this run's failed jobs automatically/, "the release re-runs attempt 1 only");
  assert.match(result.stdout, /attempt 2, re-run by hand/);
  assert.match(result.stdout, /re-run its failed jobs by hand/);
});

test("the wording-only classifier is not spent on a held run", () => {
  const ifs = jobs.verify.match(/if: \$\{\{ contains\(needs\.\*\.result, 'failure'\)[^\n]*/g);
  assert.equal(ifs.length, 3);
  for (const line of ifs) assert.match(line, /&& needs\.ally_verdict\.result != 'failure' \}\}$/);
});

// --- trusted code only (I4), for both jobs that hold `actions: write` -----------

// Ported from Blockcast/review-gate-action 7e3259a (main; #25's merge commit) scripts/verify-consumer-wiring.mjs
// (PULL_CONTENT_REF, WORKTREE_GIT_VERB), which closed the same denylist gap
// there: a `git fetch refs/pull/N/head; git reset --hard FETCH_HEAD` step
// would run pull request code under `actions: write`.
const PULL_CONTENT_REF = /refs\/pull\/|\bFETCH_HEAD\b|refs\/verdict-dispatch\//;
const WORKTREE_GIT_VERB =
  /\bgit\b[^\n;&|]*?(?<![\w-])(?:checkout|switch|worktree|reset|restore|read-tree|pull|merge|cherry-pick|apply|am|rebase|stash|revert|clean)(?![\w-])|\bgh\s+pr\s+checkout\b/;
const PINNED = /^actions\/(checkout|setup-node)@[0-9a-f]{40}$/;
const DEFAULT_BRANCH = "${{ github.event.repository.default_branch }}";

const writeScopedJobs = () => [
  ["dispatch-ally-verdict-ci.yml unlock", jobBlocks(dispatcherYml).unlock, { localAction: true }],
  ["review-gate-sweep.yml ally_verdict_backstop", jobBlocks(sweepYml).ally_verdict_backstop, { localAction: false }],
];

function trustedCodeProblems(block, { localAction }) {
  const problems = [];
  const code = codeOf(block);
  if (PULL_CONTENT_REF.test(code)) problems.push("names pull request content (refs/pull/, FETCH_HEAD or refs/verdict-dispatch/)");
  if (WORKTREE_GIT_VERB.test(code)) problems.push("moves the work tree off the default branch (git checkout/reset/fetch-and-switch or gh pr checkout)");
  if (/carry-forward:/.test(code)) problems.push("enables carry-forward, which fetches the PR head into this checkout");
  const scopes = permissionsOf(block);
  if (scopes === null) {
    problems.push("declares no `permissions:`, so it inherits a wider token");
  } else {
    const writes = Object.entries(scopes).filter(([, level]) => !["read", "none"].includes(level));
    if (JSON.stringify(writes) !== JSON.stringify([["actions", "write"]])) {
      problems.push(`may write only \`actions\`; got ${JSON.stringify(writes)}`);
    }
  }
  let checkouts = 0;
  for (const step of stepsOf(block)) {
    const uses = usesOf(step);
    if (uses === null) continue;
    if (uses === "./.github/actions/verdict-dispatch" && localAction) continue;
    if (!PINNED.test(uses)) {
      problems.push(`uses ${uses}; only SHA-pinned actions/checkout and actions/setup-node${localAction ? " and the vendored predicate" : ""} are allowed`);
      continue;
    }
    if (uses.startsWith("actions/checkout@")) {
      checkouts += 1;
      if (withValue(step, "ref") !== DEFAULT_BRANCH) problems.push(`checks out ${withValue(step, "ref") ?? "the triggering ref"}, not ${DEFAULT_BRANCH}`);
      if (withValue(step, "repository") !== undefined) problems.push("checks out another repository");
      if (withValue(step, "persist-credentials") !== "false") problems.push("persists the write token into the checkout");
    }
  }
  if (checkouts !== 1) problems.push(`has ${checkouts} checkouts; exactly one, of the default branch`);
  return problems;
}

test("I4: both write-scoped jobs run default-branch code only and write nothing but actions", () => {
  for (const [label, block, options] of writeScopedJobs()) {
    assert.ok(block, `${label} missing`);
    assert.deepEqual(trustedCodeProblems(block, options), [], label);
  }
});

test("I4 guard: it rejects the shapes that would run pull request code under actions: write", () => {
  const [[, unlock], [, backstop]] = writeScopedJobs();
  const stepAt = (block, marker, text) => block.replace(marker, `${text}${marker}`);
  const setupNode = "      - name: Set up Node\n";
  const mutations = [
    [unlock, { localAction: true }, stepAt(unlock, setupNode, "      - name: fetch\n        run: git fetch origin refs/pull/7/head && git reset --hard FETCH_HEAD\n")],
    [unlock, { localAction: true }, stepAt(unlock, setupNode, "      - run: |\n          git -C . switch --detach \\\n            \"$SHA\"\n")],
    [unlock, { localAction: true }, unlock.replace(DEFAULT_BRANCH, "${{ github.event.check_run.head_sha }}")],
    [unlock, { localAction: true }, unlock.replace(/actions\/checkout@[0-9a-f]{40}/, "actions/checkout@v6")],
    [unlock, { localAction: true }, unlock.replace("persist-credentials: false", "persist-credentials: true")],
    [unlock, { localAction: true }, unlock.replace("      checks: read\n", "      checks: write\n")],
    [unlock, { localAction: true }, unlock.replace("bypass: ${{ vars.ALLY_GATED_CI_BYPASS }}", "bypass: ${{ vars.ALLY_GATED_CI_BYPASS }}\n          carry-forward: true")],
    [backstop, { localAction: false }, stepAt(backstop, setupNode, "      - name: pr\n        run: gh pr checkout 1\n")],
    [backstop, { localAction: false }, backstop.replace(/^ {4}permissions:\n(?: {6}.*\n)+/m, "")],
    [backstop, { localAction: false }, stepAt(backstop, setupNode, "      - uses: ./.github/actions/verdict-dispatch\n")],
    [backstop, { localAction: false }, backstop.replace(/\n {10}ref: [^\n]+/, "")],
  ];
  for (const [original, options, mutated] of mutations) {
    assert.notEqual(mutated, original, "mutation did not apply");
    assert.notDeepEqual(trustedCodeProblems(mutated, options), [], mutated);
  }
});

test("the backstop's workflow runs only on its schedule and by hand, never on a pull request event", () => {
  const on = sweepYml.slice(sweepYml.indexOf("\non:\n"), sweepYml.indexOf("\npermissions:"));
  assert.deepEqual([...on.matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]), ["schedule", "workflow_dispatch"]);
});

// --- dispatcher ---------------------------------------------------------------

const CANONICAL =
  "(github.event_name == 'check_run' && github.event.check_run.app.id == 3966421 && " +
  "github.event.check_run.conclusion == 'success' && (github.event.check_run.name == " +
  "'gate/ally-comment-findings' || github.event.check_run.name == 'ci/ally-head-attested')) || " +
  "(github.event_name == 'workflow_run' && github.event.workflow_run.event == 'pull_request' && " +
  "github.event.workflow_run.run_attempt == 1 && github.event.workflow_run.conclusion == 'failure') || " +
  "(github.event_name == 'workflow_dispatch')";

test("dispatcher: only the verdict, completed-run and manual arms, each a trusted default-branch trigger", () => {
  const on = dispatcherYml.slice(dispatcherYml.indexOf("\non:\n"), dispatcherYml.indexOf("\npermissions:"));
  assert.deepEqual([...on.matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]), ["issue_comment", "check_run", "workflow_run", "workflow_dispatch"]);
  assert.match(on, /check_run:\n {4}types: \[completed\]\n/);
  // BLO-45984: the release for a verdict that lands after a live run's hold failed.
  assert.match(on, /workflow_run:\n {4}workflows: \[PR\]\n {4}types: \[completed\]\n/);
  assert.match(on, /workflow_dispatch:\n {4}inputs:\n {6}pr_number:\n/);
  assert.doesNotMatch(dispatcherYml, /^ {2}(pull_request|pull_request_target|pull_request_review)\b/m);
});

test("dispatcher: canonical unlock and manual writer, arc-paperclip-light, default branch", () => {
  const dj = jobBlocks(dispatcherYml);
  assert.deepEqual(Object.keys(dj), ["manual_request", "unlock"]);
  const block = dj.unlock;
  const ifText = /^ {4}if: >-\n((?: {6}.*\n)+)/m.exec(block)?.[1];
  assert.equal(collapse(ifText), collapse(`always() && ( ${CANONICAL} || (github.event_name == 'issue_comment' && needs.manual_request.outputs.manual == 'true'))`));
  assert.equal(runsOn(block), "arc-paperclip-light");
  assert.match(block, /uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n {8}with:\n {10}ref: \$\{\{ github\.event\.repository\.default_branch \}\}\n/);
  assert.match(block, /concurrency:\n {6}group: ally-verdict-dispatch-\$\{\{[^\n]*\}\}\n {6}cancel-in-progress: false\n/);
  // One slot per PR across arms, so the completed-run and verdict arms serialise.
  assert.match(block, /group: ally-verdict-dispatch-\$\{\{ github\.event\.check_run\.pull_requests\[0\]\.number \|\| github\.event\.workflow_run\.pull_requests\[0\]\.number \|\|/);
  assert.match(block, /bypass: \$\{\{ vars\.ALLY_GATED_CI_BYPASS \}\}/);
  assert.match(block, /actions: write/);
});

// `inputs` is empty on the check_run (verdict) arm, so a pull number taken from
// it alone makes the predicate exit non-zero there and heavy CI never starts on
// a verdict (review-gate-action #25 made its checker reject that shape, at
// 7e3259a). The resolve step derives it per arm instead: from the check_run's
// head on the verdict arm, from the validated input on the manual arm.
test("dispatcher: the pull number comes from the resolve step on every arm, never from inputs alone", () => {
  const steps = stepsOf(jobBlocks(dispatcherYml).unlock);
  const isResolve = (step) => /^ {8}id: resolve$/m.test(step);
  const resolveStep = steps.find(isResolve);
  assert.ok(resolveStep, "the dispatcher must resolve the PR in its own step");
  assert.match(resolveStep, /run: node scripts\/ally-verdict-ci\.mjs resolve\n/);
  assert.match(resolveStep, /EVENT_NAME: \$\{\{ github\.event_name \}\}\n/);
  assert.match(resolveStep, /CHECK_HEAD_SHA: \$\{\{ github\.event\.check_run\.head_sha \|\| github\.event\.workflow_run\.head_sha \}\}\n/);
  assert.match(resolveStep, /INPUT_PR_NUMBER: \$\{\{ inputs\.pr_number \}\}\n/);
  const evaluate = steps.filter((step) => usesOf(step) === "./.github/actions/verdict-dispatch");
  assert.equal(evaluate.length, 1);
  assert.equal(withValue(evaluate[0], "pull-number"), "${{ steps.resolve.outputs.pr_number }}");
  assert.equal(withValue(evaluate[0], "head-sha"), "${{ steps.resolve.outputs.head_sha }}");
  const unlockStep = steps.find((step) => /run: node scripts\/ally-verdict-ci\.mjs unlock\n/.test(step));
  assert.ok(unlockStep);
  assert.match(unlockStep, /PR_NUMBER: \$\{\{ steps\.resolve\.outputs\.pr_number \}\}\n/);
  assert.match(unlockStep, /HEAD_SHA: \$\{\{ steps\.resolve\.outputs\.head_sha \}\}\n/);
  for (const step of steps.filter((s) => !isResolve(s))) {
    assert.doesNotMatch(codeOf(step), /\binputs\./, `only the resolve step may read inputs:\n${step}`);
  }
});

test("the hold and the release evaluate one predicate, byte-identical to the pinned upstream commit", () => {
  assert.equal([...prYml.matchAll(LOCAL_ACTION)].length, 1);
  assert.equal([...dispatcherYml.matchAll(LOCAL_ACTION)].length, 1);
  assert.doesNotMatch(prYml + dispatcherYml, /Blockcast\/review-gate-action\/verdict-dispatch@/, "private action: unresolvable from this public repo");
  // PROVENANCE.json: carry-forward stays off with this copy.
  assert.doesNotMatch(prYml + dispatcherYml, /carry-forward:/);
  const provenance = JSON.parse(read(".github/actions/verdict-dispatch/PROVENANCE.json"));
  assert.equal(provenance.source_repository, "Blockcast/review-gate-action");
  assert.match(provenance.source_commit, /^[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(provenance.files).sort(), ["action.yml", "eligible.mjs"]);
  for (const [name, { git_blob: blob }] of Object.entries(provenance.files)) {
    const bytes = readFileSync(path.join(root, ".github/actions/verdict-dispatch", name));
    const actual = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    assert.equal(actual, blob, `${name} drifted from ${provenance.source_commit}; re-vendor it, never hand-edit`);
  }
});

test("the vendored predicate fails closed on a missing S, and S never clears a blocking B", () => {
  const absent = { state: "absent", id: null };
  const sig = (state, id) => ({ state, id });
  // A PR the reviewer did not open, B neutral (not yet reviewed), no S: held.
  assert.equal(decide({ allyComplete: absent, commentFindings: sig("neutral", 1), headAttested: absent }).eligible, false);
  assert.equal(decide({ allyComplete: absent, commentFindings: absent, headAttested: absent }).eligible, false);
  assert.equal(decide({ allyComplete: absent, commentFindings: sig("neutral", 1), headAttested: sig("success", 2) }).basis, "head-attested");
  assert.equal(decide({ allyComplete: absent, commentFindings: sig("success", 1), headAttested: absent }).basis, "comment-findings-clean");
  assert.equal(decide({ allyComplete: absent, commentFindings: sig("failure", 1), headAttested: sig("success", 2) }).eligible, false);
  const pull = { number: 1, state: "open", draft: true, head: { sha: "d".repeat(40), repo: { full_name: "Blockcast/paperclip" } } };
  assert.match(preconditionRefusal(pull, { repository: "Blockcast/paperclip", headSha: "d".repeat(40) }), /draft/);
});

test("backstop: its own arc-paperclip-light job in the sweep, with its own write scope and the kill switch", () => {
  const block = jobBlocks(sweepYml).ally_verdict_backstop;
  assert.ok(block);
  assert.equal(runsOn(block), "arc-paperclip-light");
  assert.match(block, /permissions:\n(?: {6}.*\n)*? {6}actions: write\n/);
  assert.match(block, /run: node scripts\/ally-verdict-ci\.mjs backstop/);
  assert.match(block, /ALLY_GATED_CI_BYPASS: \$\{\{ vars\.ALLY_GATED_CI_BYPASS \}\}/, "the bypass must reach heads already held");
  // A key line, not prose: the backstop's own comment names the scope.
  assert.doesNotMatch(jobBlocks(sweepYml).sweep, /^ {6}actions: write$/m, "the status-free sweep keeps its narrower scope");
});

// --- pure decisions -------------------------------------------------------------

const H = "b".repeat(40);
const REPO = "Blockcast/paperclip";
const run = (over) => ({
  id: 10,
  event: "pull_request",
  head_sha: H,
  head_branch: "feat",
  head_repository: { full_name: REPO },
  status: "completed",
  run_attempt: 1,
  ...over,
});
const lock = (conclusion) => [{ name: "ally-verdict", conclusion }, { name: "verify", conclusion: "failure" }];

test("rerunDecision: exactly once, only attempt 1 of a completed run whose hold failed", () => {
  assert.equal(rerunDecision(run(), lock("failure")).rerun, true);
  assert.equal(rerunDecision(null, []).rerun, false);
  assert.equal(rerunDecision(run({ status: "in_progress" }), lock("failure")).rerun, false);
  assert.equal(rerunDecision(run({ status: "queued" }), lock("failure")).rerun, false);
  assert.equal(rerunDecision(run({ run_attempt: 2 }), lock("failure")).rerun, false, "I6: never a second automatic re-run");
  assert.match(rerunDecision(run(), lock("success")).reason, /covered/);
  for (const c of ["cancelled", "skipped", null]) assert.equal(rerunDecision(run(), lock(c)).rerun, false);
  assert.equal(rerunDecision(run(), []).rerun, false);
  assert.equal(rerunDecision(run(), [...lock("failure"), { name: "ally-verdict", conclusion: "failure" }]).rerun, false);
});

// BLO-45984: a live run is covered only while its hold has yet to read the
// verdict. Once `ally-verdict` concluded non-success the run cannot see it, so
// the decision must not claim cover; the workflow_run arm releases it.
test("rerunDecision: a live run is covered only while its hold is pending", () => {
  const pending = [{ name: "ally-verdict", status: "queued", conclusion: null }];
  for (const status of ["in_progress", "queued"]) {
    const live = rerunDecision(run({ status }), pending);
    assert.equal(live.rerun, false, "never a duplicate attempt while the hold can still read the verdict");
    assert.match(live.reason, /covered while live/);
    assert.match(rerunDecision(run({ status }), []).reason, /covered while live/);
    const frozen = rerunDecision(run({ status }), lock("failure"));
    assert.equal(frozen.rerun, false, "a live run cannot be re-run");
    assert.doesNotMatch(frozen.reason, /covered/);
    assert.match(frozen.reason, /deferred to the workflow_run arm/);
    assert.match(rerunDecision(run({ status }), lock("success")).reason, /covered while live/);
  }
});

test("chooseRun: newest pull_request run by id on this PR's branch at this head", () => {
  const runs = [run({ id: 5 }), run({ id: 9 }), run({ id: 12, head_branch: "other" }), run({ id: 13, event: "merge_group" }), run({ id: 14, head_sha: "c".repeat(40) }), run({ id: 15, head_repository: { full_name: "fork/paperclip" } })];
  assert.equal(chooseRun(runs, { headSha: H, headRef: "feat", repository: REPO }).id, 9);
  assert.equal(chooseRun([], { headSha: H, headRef: "feat", repository: REPO }), null);
});

test("liveHeadRefusal and pullsForHead: only open, same-repo PRs whose live head is the evaluated head", () => {
  const pull = { number: 7, state: "open", head: { sha: H, ref: "feat", repo: { full_name: REPO } }, base: { ref: "master" } };
  assert.equal(liveHeadRefusal(pull, { headSha: H, repository: REPO }), null);
  assert.match(liveHeadRefusal({ ...pull, head: { ...pull.head, sha: "c".repeat(40) } }, { headSha: H, repository: REPO }), /head moved/);
  assert.match(liveHeadRefusal({ ...pull, state: "closed" }, { headSha: H, repository: REPO }), /not open/);
  assert.match(liveHeadRefusal({ ...pull, head: { ...pull.head, repo: { full_name: "x/y" } } }, { headSha: H, repository: REPO }), /not in/);
  const other = { ...pull, number: 3 };
  const fork = { ...pull, number: 2, head: { ...pull.head, repo: { full_name: "x/paperclip" } } };
  const closed = { ...pull, number: 1, state: "closed" };
  const otherBase = { ...pull, number: 4, base: { ref: "release" } };
  assert.deepEqual(pullsForHead([pull, other, fork, closed, otherBase], { headSha: H, repository: REPO, baseRef: "master" }), [3, 7]);
});

const prNode = (over = {}, { ally = [], locks = [{ databaseId: 1, conclusion: "FAILURE" }], suite = {}, base = "master" } = {}) => ({
  number: 1,
  isDraft: false,
  baseRefName: base,
  headRefOid: H,
  headRepository: { nameWithOwner: REPO },
  commits: { nodes: [{ commit: { oid: H, ally: { nodes: [{ checkRuns: { nodes: ally } }] }, actions: { nodes: [{ workflowRun: { databaseId: 50, event: "pull_request", workflow: { name: "PR" } }, checkRuns: { nodes: locks }, ...suite }] } } }] },
  ...over,
});
const B = (id, conclusion) => ({ databaseId: id, name: "gate/ally-comment-findings", conclusion });
const S = (id, conclusion) => ({ databaseId: id, name: "ci/ally-head-attested", conclusion });
const repoNode = (...prs) => ({ defaultBranchRef: { name: "master" }, pullRequests: { nodes: prs } });

test("backstop pre-filter: a held attempt-1 head with B or S success; a missing S never admits", () => {
  const pick = (...prs) => selectBackstopCandidates(repoNode(...prs), REPO);
  assert.deepEqual(pick(prNode({}, { ally: [B(1, "SUCCESS")] })), [1]);
  assert.deepEqual(pick(prNode({}, { ally: [B(1, "NEUTRAL"), S(2, "SUCCESS")] })), [1]);
  assert.deepEqual(pick(prNode({}, { ally: [B(1, "NEUTRAL")] })), [], "B neutral and S absent: fail closed");
  assert.deepEqual(pick(prNode({}, { ally: [] })), []);
  assert.deepEqual(pick(prNode({}, { ally: [B(1, "SUCCESS"), B(2, "FAILURE")] })), [], "newest B blocks");
  assert.deepEqual(pick(prNode({}, { ally: [B(2, "SUCCESS"), B(1, "FAILURE")] })), [1], "newest by id, never any-success");
  assert.deepEqual(pick(prNode({}, { ally: [B(9, "FAILURE"), S(10, "SUCCESS")] })), [], "S never clears a blocking B");
  assert.deepEqual(pick(prNode({ isDraft: true }, { ally: [B(1, "SUCCESS")] })), []);
  assert.deepEqual(pick(prNode({ headRepository: { nameWithOwner: "x/paperclip" } }, { ally: [B(1, "SUCCESS")] })), []);
  assert.deepEqual(pick(prNode({ baseRefName: "release" }, { ally: [B(1, "SUCCESS")] })), []);
  assert.deepEqual(pick(prNode({ headRefOid: "c".repeat(40) }, { ally: [B(1, "SUCCESS")] })), []);
  const attempt2 = { locks: [{ databaseId: 1, conclusion: "FAILURE" }, { databaseId: 2, conclusion: "FAILURE" }] };
  assert.deepEqual(pick(prNode({}, { ally: [B(1, "SUCCESS")], ...attempt2 })), [], "attempt 2 needs a human");
  assert.deepEqual(pick(prNode({}, { ally: [B(1, "SUCCESS")], locks: [{ databaseId: 1, conclusion: "SUCCESS" }] })), []);
  assert.deepEqual(pick(prNode({}, { ally: [B(1, "SUCCESS")], suite: { workflowRun: { databaseId: 50, event: "pull_request", workflow: { name: "E2E" } } } })), []);
});

test("backstop pre-filter under ALLY_GATED_CI_BYPASS: every held attempt-1 head, whatever B and S say", () => {
  const pick = (...prs) => selectBackstopCandidates(repoNode(...prs), REPO, { bypass: true });
  // The predicate under bypass ignores the signals, so the pre-filter must too:
  // the heads held before the switch was thrown are exactly these.
  assert.deepEqual(pick(prNode({}, { ally: [B(1, "NEUTRAL")] })), [1], "self-attested B neutral, no S");
  assert.deepEqual(pick(prNode({}, { ally: [] })), [1], "no Ally signal at all");
  assert.deepEqual(pick(prNode({}, { ally: [B(1, "FAILURE")] })), [1], "pre-gating behaviour: heavy CI per push");
  // The preconditions still apply, as in the predicate.
  assert.deepEqual(pick(prNode({ isDraft: true })), []);
  assert.deepEqual(pick(prNode({ headRepository: { nameWithOwner: "x/paperclip" } })), []);
  assert.deepEqual(pick(prNode({ baseRefName: "release" })), []);
  assert.deepEqual(pick(prNode({ headRefOid: "c".repeat(40) })), []);
  // And only a held attempt 1, which is all the dispatcher re-runs.
  assert.deepEqual(pick(prNode({}, { locks: [{ databaseId: 1, conclusion: "SUCCESS" }] })), []);
  assert.deepEqual(pick(prNode({}, { locks: [{ databaseId: 1, conclusion: "FAILURE" }, { databaseId: 2, conclusion: "FAILURE" }] })), []);
  assert.deepEqual(selectBackstopCandidates(repoNode(prNode({}, { ally: [B(1, "NEUTRAL")] })), REPO, { bypass: false }), []);
});

// --- the scripts end to end, against a local fake of the GitHub API -------------

async function scriptAgainst(mode, routes, env) {
  const calls = [];
  const bodies = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      calls.push(`${req.method} ${req.url}`);
      bodies.push({ call: `${req.method} ${req.url}`, body: raw === "" ? null : JSON.parse(raw) });
      const route = routes.find(([method, re]) => method === req.method && re.test(req.url));
      const [status, body] = route ? route[2](calls) : [404, { message: "no route" }];
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body === null ? "" : JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const child = spawn(process.execPath, [path.join(root, "scripts/ally-verdict-ci.mjs"), mode], {
    env: {
      PATH: process.env.PATH,
      GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
      GITHUB_TOKEN: "t",
      GITHUB_REPOSITORY: REPO,
      ...env,
    },
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  const status = await new Promise((resolve) => child.on("close", resolve));
  server.close();
  return { status, stdout, calls, bodies };
}

const unlockAgainst = (routes, env) =>
  scriptAgainst("unlock", routes, { PR_NUMBER: "7", HEAD_SHA: H, ELIGIBLE: "true", BASIS: "comment-findings-clean", ...env });

const livePull = (sha = H) => ({ number: 7, state: "open", head: { sha, ref: "feat", repo: { full_name: REPO } }, base: { ref: "master" } });
const baseRoutes = (pulls) => [
  ["GET", /^\/repos\/Blockcast\/paperclip\/pulls\/7$/, (calls) => [200, pulls[Math.min(calls.filter((c) => c.endsWith("/pulls/7")).length, pulls.length) - 1]]],
  ["GET", /\/actions\/workflows\/pr\.yml\/runs\?head_sha=b{40}&event=pull_request/, () => [200, { workflow_runs: [run({ id: 77 })] }]],
  ["GET", /\/actions\/runs\/77\/jobs\?filter=latest/, () => [200, { jobs: lock("failure") }]],
  ["POST", /\/actions\/runs\/77\/rerun-failed-jobs$/, () => [201, null]],
];

test("unlock re-runs the held run's failed jobs once, after re-reading the head", async () => {
  const { status, stdout, calls } = await unlockAgainst(baseRoutes([livePull(), livePull()]), {});
  assert.equal(status, 0, stdout);
  assert.match(stdout, /UNLOCKED/);
  assert.deepEqual(calls.filter((c) => c.startsWith("POST")), ["POST /repos/Blockcast/paperclip/actions/runs/77/rerun-failed-jobs"]);
  assert.equal(calls.filter((c) => c.endsWith("/pulls/7")).length, 2, "the head is re-read immediately before the write");
});

test("unlock on a live run whose hold already failed defers instead of claiming cover, and writes nothing", async () => {
  const routes = baseRoutes([livePull()]).map(([m, re, fn]) =>
    String(re).includes("runs\\?head_sha") ? [m, re, () => [200, { workflow_runs: [run({ id: 77, status: "in_progress" })] }]] : [m, re, fn]);
  const { status, stdout, calls } = await unlockAgainst(routes, {});
  assert.equal(status, 0, stdout);
  assert.match(stdout, /SKIP, run 77 is in_progress but its 'ally-verdict' job already concluded failure/);
  assert.equal(calls.filter((c) => c.startsWith("POST")).length, 0);
});

test("unlock writes nothing when the head moves between the decision and the write", async () => {
  const { status, stdout, calls } = await unlockAgainst(baseRoutes([livePull(), livePull("c".repeat(40))]), {});
  assert.equal(status, 0, stdout);
  assert.match(stdout, /STOP before re-run, head moved/);
  assert.equal(calls.filter((c) => c.startsWith("POST")).length, 0);
});

test("unlock reads nothing and writes nothing when the head is not eligible (fail closed)", async () => {
  const { status, stdout, calls } = await unlockAgainst(baseRoutes([livePull()]), { ELIGIBLE: "false", REASON: "no positive Ally signal" });
  assert.equal(status, 0);
  assert.match(stdout, /not eligible, heavy lanes stay held/);
  assert.deepEqual(calls, []);
});

test("unlock fails loudly, without writing, when the API errors", async () => {
  const routes = baseRoutes([livePull()]).filter(([method]) => method === "GET").slice(0, 1);
  const { status, stdout, calls } = await unlockAgainst(routes, {});
  assert.equal(status, 1);
  assert.match(stdout, /::error title=ally-verdict unlock::GitHub API 404/);
  assert.equal(calls.filter((c) => c.startsWith("POST")).length, 0);
});

// GITHUB_OUTPUT is a real file, as in runBash: `outputs` is exactly what the
// evaluate and unlock steps read.
const resolveAgainst = (routes, env) =>
  withGithubOutput((file) => scriptAgainst("resolve", routes, { DEFAULT_BRANCH: "master", ...env, GITHUB_OUTPUT: file }));
const headPullsRoute = (pulls) => [["GET", new RegExp(`^/repos/Blockcast/paperclip/commits/${H}/pulls\\?per_page=100$`), () => [200, pulls]]];

test("resolve: the verdict arm names the PR from the check_run's head, never from an input", async () => {
  const fork = { ...livePull(), number: 3, head: { ...livePull().head, repo: { full_name: "x/paperclip" } } };
  // INPUT_PR_NUMBER is empty on this arm in production; a stray value must not win either.
  for (const input of ["", "9"]) {
    const { status, stdout, outputs, calls } = await resolveAgainst(headPullsRoute([fork, livePull()]), { EVENT_NAME: "check_run", CHECK_HEAD_SHA: H, INPUT_PR_NUMBER: input });
    assert.equal(status, 0, stdout);
    assert.equal(outputs, `pr_number=7\nhead_sha=${H}\n`, `input ${JSON.stringify(input)}`);
    assert.deepEqual(calls, [`GET /repos/Blockcast/paperclip/commits/${H}/pulls?per_page=100`]);
  }
  // No open same-repo PR at that head: empty outputs, so the later steps skip.
  const none = await resolveAgainst(headPullsRoute([fork]), { EVENT_NAME: "check_run", CHECK_HEAD_SHA: H, INPUT_PR_NUMBER: "" });
  assert.equal(none.status, 0, none.stdout);
  assert.equal(none.outputs, "pr_number=\nhead_sha=\n");
  assert.match(none.stdout, /nothing to unlock/);
});

test("resolve: the completed-run arm names the PR from the run's head, like the verdict arm", async () => {
  const { status, stdout, outputs } = await resolveAgainst(headPullsRoute([livePull()]), { EVENT_NAME: "workflow_run", CHECK_HEAD_SHA: H, INPUT_PR_NUMBER: "9" });
  assert.equal(status, 0, stdout);
  assert.equal(outputs, `pr_number=7\nhead_sha=${H}\n`);
});

test("resolve: the manual arm takes a validated PR number and reads its live head", async () => {
  const ok = await resolveAgainst(baseRoutes([livePull()]).slice(0, 1), { EVENT_NAME: "workflow_dispatch", INPUT_PR_NUMBER: "7", CHECK_HEAD_SHA: "" });
  assert.equal(ok.status, 0, ok.stdout);
  assert.equal(ok.outputs, `pr_number=7\nhead_sha=${H}\n`);
  assert.deepEqual(ok.calls, ["GET /repos/Blockcast/paperclip/pulls/7"]);
  for (const input of ["", "07", "7 ", "7;id", "-1"]) {
    const bad = await resolveAgainst([], { EVENT_NAME: "workflow_dispatch", INPUT_PR_NUMBER: input, CHECK_HEAD_SHA: "" });
    assert.equal(bad.status, 1, `input ${JSON.stringify(input)}`);
    assert.equal(bad.outputs, "", "a refused input writes no outputs");
    assert.match(bad.stdout, /::error title=ally-verdict resolve::pr_number is not a PR number/);
    assert.deepEqual(bad.calls, [], "an invalid input never reaches the API");
  }
});

// A default branch that is not `master`, so a hard-coded ref cannot pass.
const BACKSTOP_BASE = "trunk";
const backstopRoutes = (prs) => [
  [
    "POST",
    /^\/graphql$/,
    () => [200, { data: { repository: { defaultBranchRef: { name: BACKSTOP_BASE }, pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: prs } } } }],
  ],
  ["POST", /^\/repos\/Blockcast\/paperclip\/actions\/workflows\/dispatch-ally-verdict-ci\.yml\/dispatches$/, () => [204, null]],
];
const dispatchesIn = (bodies) =>
  bodies.filter(({ call }) => call === "POST /repos/Blockcast/paperclip/actions/workflows/dispatch-ally-verdict-ci.yml/dispatches").map(({ body }) => body);
const heldPr = (number, ally) => prNode({ number }, { ally, base: BACKSTOP_BASE });

test("backstop dispatches the manual arm at the default branch, once per held head, capped at 10", async () => {
  const prs = [heldPr(4, [B(1, "NEUTRAL")]), ...Array.from({ length: 12 }, (_, i) => heldPr(100 + i, [B(1, "SUCCESS")]))];
  const { status, stdout, bodies } = await scriptAgainst("backstop", backstopRoutes(prs), {});
  assert.equal(status, 0, stdout);
  const sent = dispatchesIn(bodies);
  assert.equal(sent.length, 10, "at most 10 per sweep");
  for (const body of sent) {
    assert.deepEqual(Object.keys(body).sort(), ["inputs", "ref"]);
    assert.equal(body.ref, BACKSTOP_BASE, "trusted code only: the dispatcher runs at the default branch (I4)");
    assert.match(body.inputs.pr_number, /^1(0\d|1[01])$/);
  }
  assert.deepEqual(sent.map((body) => body.inputs.pr_number), Array.from({ length: 10 }, (_, i) => String(100 + i)));
  assert.match(stdout, /2 over the cap wait for the next sweep/);
});

// Ally review of d39c46d0, Suggestion 1: the paged walk stops at its cap, and
// a reader cannot tell a quiet run from a truncated one. Both schedule-driven
// readers share the walk, so both must disclose it.
test("a paged walk that stopped at its cap says so, in both readers", async () => {
  const page = (hasNextPage, nodes = []) => [
    "POST",
    /^\/graphql$/,
    () => [200, { data: { repository: { defaultBranchRef: { name: BACKSTOP_BASE }, pullRequests: { pageInfo: { hasNextPage, endCursor: "c" }, nodes } } } }],
  ];
  for (const mode of ["backstop", "attestation-lag"]) {
    const more = await scriptAgainst(mode, [page(true), ...backstopRoutes([]).slice(1)], {});
    assert.equal(more.status, 0, more.stdout);
    assert.equal(
      more.calls.filter((c) => c.endsWith("/graphql")).length,
      MAX_PR_PAGES,
      `${mode}: the cap is still a cap -- disclosing it must not turn it into an unbounded walk`,
    );
    assert.match(more.stdout, /::warning title=[^:]*::Read only the \d+ most recently updated open PR/, mode);
    assert.match(more.stdout, /covered a PREFIX of the open PRs, not all/, mode);

    // The ordinary case stays silent: a complete walk must not cry truncation.
    const all = await scriptAgainst(mode, [page(false), ...backstopRoutes([]).slice(1)], {});
    assert.equal(all.status, 0, all.stdout);
    assert.equal(all.calls.filter((c) => c.endsWith("/graphql")).length, 1, mode);
    assert.doesNotMatch(all.stdout, /covered a PREFIX/, mode);
  }
});

test("backstop under the kill switch releases a head held before it was thrown; unset, it does not", async () => {
  const prs = [heldPr(4, [B(1, "NEUTRAL")]), prNode({ number: 5, isDraft: true }, { base: BACKSTOP_BASE })];
  const off = await scriptAgainst("backstop", backstopRoutes(prs), { ALLY_GATED_CI_BYPASS: "" });
  assert.equal(off.status, 0, off.stdout);
  assert.deepEqual(dispatchesIn(off.bodies), []);
  for (const value of ["true", "TRUE"]) {
    const on = await scriptAgainst("backstop", backstopRoutes(prs), { ALLY_GATED_CI_BYPASS: value });
    assert.equal(on.status, 0, on.stdout);
    assert.deepEqual(dispatchesIn(on.bodies), [{ ref: BACKSTOP_BASE, inputs: { pr_number: "4" } }]);
    assert.match(on.stdout, /ALLY_GATED_CI_BYPASS=true/);
  }
});


test("a human /test may retry a failed later attempt, while automatic release stays once per head", () => {
  const run = { id: 1, status: "completed", conclusion: "failure", run_attempt: 2 };
  assert.equal(rerunDecision(run, [], true).rerun, true);
  assert.equal(rerunDecision(run, [], false).rerun, false);
  assert.equal(rerunDecision({ ...run, conclusion: "success" }, [{name: "ally-verdict", conclusion: "success"}], true).rerun, false);
  assert.equal(rerunDecision({ ...run, status: "in_progress" }, [], true).rerun, false);
});
test("only the trusted manual job may write the CPU request status", () => {
  const manual = jobBlocks(dispatcherYml).manual_request;
  assert.match(manual, /github\.event\.comment\.user\.type == 'User'/);
  assert.match(manual, /statuses: write/);
  assert.doesNotMatch(manual, /actions: write|pull-requests: write/);
  assert.match(manual, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
  assert.match(manual, /run: node scripts\/pr-test-request\.mjs request/);
});

test('manual unlock validates the status-list producer rather than the combined status', async()=>{
  const permission={id:1,context:'ci/manual-test-request',state:'success',creator:{id:41898282,login:'github-actions[bot]',type:'Bot'}};
  for(const status of [permission,{...permission,creator:{...permission.creator,id:7}},{...permission,state:'pending'}]){
    const routes=[['GET',/\/commits\/b{40}\/statuses\?per_page=100$/,()=>[200,[status]]],...baseRoutes([livePull(),livePull()])];
    const result=await unlockAgainst(routes,{ELIGIBLE:'false',MANUAL:'true'});
    assert.equal(result.status,0,result.stdout);
    assert.equal(result.calls.filter(call=>call.startsWith('POST')).length,status===permission?1:0,result.stdout);
  }
});

// --- PEN-5538: the attestation-lag detector and the budget it reports --------
//
// Fixtures are the REAL timestamps from Blockcast/paperclip#3307's four
// consecutive heads on 2026-11-04 (the row's own measurement, re-read from the
// GraphQL API while building this). Three healthy, one stranded for 2h47m. A
// synthetic fixture would prove the function self-consistent; these prove it
// separates the population it was written for.
const LAG_REPO = "Blockcast/paperclip";
const lagHead = {
  healthy1: "d3db82258acb1ffc68757bc1f48b996052f9018b",
  healthy2: "5817adb4bfd03ad6543fdeac3bb71074ef3563bb",
  healthy3: "da511942694210e71e135877297a8f31ca8b7a63",
  stranded: "ea8ec047633906404fcf75e94a21b3670d872fd9",
};
// 2026-11-04T13:28:00Z: 2h46m36s after the stranded head's review, which is the
// moment the row was filed and the head abandoned.
const LAG_NOW = Date.parse("2026-11-04T13:28:00Z");

const attRun = (id, conclusion, completedAt, name = "ci/ally-head-attested") => ({
  databaseId: id,
  name,
  conclusion,
  completedAt,
});

// `locks` is the `ally-verdict` lock check-run list of the newest pr.yml
// pull_request run at the head -- the hold itself. `null` (the default) models
// a head where no lock was visible at all, which is NOT the same as a released
// one and must still be reported.
const lockSuite = (locks, over = {}) => ({
  workflowRun: { databaseId: 500, event: "pull_request", workflow: { name: "PR" }, ...(over.workflowRun ?? {}) },
  checkRuns: { nodes: locks },
});

function lagNode(prs) {
  return {
    defaultBranchRef: { name: "master" },
    pullRequests: {
      nodes: prs.map(({ number = 3307, head, reviews = [], runs = [], locks = null, suites = null, ...over }) => ({
        number,
        isDraft: false,
        headRefOid: head,
        baseRefName: "master",
        headRepository: { nameWithOwner: LAG_REPO },
        reviews: { nodes: reviews },
        commits: {
          nodes: [{
            commit: {
              oid: head,
              ally: { nodes: [{ checkRuns: { nodes: runs } }] },
              ...(suites !== null
                ? { actions: { nodes: suites } }
                : locks !== null
                  ? { actions: { nodes: [lockSuite(locks)] } }
                  : {}),
            },
          }],
        },
        ...over,
      })),
    },
  };
}
const allyReview = (head, submittedAt, over = {}) => ({
  submittedAt,
  commit: { oid: head },
  author: { login: "allyblockcast", __typename: "Bot", ...(over.author ?? {}) },
});
const findLag = (prs, over = {}) =>
  attestationLagFindings(lagNode(prs), LAG_REPO, { nowMs: LAG_NOW, ...over });

test("attestationLagFindings: the three healthy #3307 heads are silent, the stranded one is reported", () => {
  // Healthy: the post-review SUCCESS pair lands ~12s after the review.
  for (const [head, review, published] of [
    [lagHead.healthy1, "2026-11-04T00:54:51Z", "2026-11-04T00:55:03Z"],
    [lagHead.healthy2, "2026-11-04T02:28:23Z", "2026-11-04T02:28:35Z"],
    [lagHead.healthy3, "2026-11-04T05:43:42Z", "2026-11-04T05:43:54Z"],
  ]) {
    assert.deepEqual(
      findLag([
        {
          head,
          reviews: [allyReview(head, review)],
          runs: [attRun(1, "NEUTRAL", "2026-11-04T00:50:07Z"), attRun(2, "SUCCESS", published)],
        },
      ]),
      [],
      `${head.slice(0, 9)} published after its review and must not be reported`,
    );
  }

  // Stranded: only the push-time NEUTRAL pair, 3m54s BEFORE the review.
  const [finding, ...rest] = findLag([
    {
      head: lagHead.stranded,
      reviews: [allyReview(lagHead.stranded, "2026-11-04T10:41:24Z")],
      runs: [attRun(1, "NEUTRAL", "2026-11-04T10:37:23Z"), attRun(2, "NEUTRAL", "2026-11-04T10:37:30Z")],
    },
  ]);
  assert.equal(rest.length, 0);
  assert.equal(finding.number, 3307);
  assert.equal(finding.head, lagHead.stranded);
  assert.equal(finding.conclusion, "NEUTRAL");
  assert.equal(finding.publications, 2);
  // The row's own two figures, which are different quantities: the signature is
  // a constant, the severity is what climbs.
  assert.equal(finding.lagSeconds, 234, "+3m54s, the signature PEN-5538 measured");
  assert.equal(finding.strandedSeconds, 9996, "2h46m36s, the age that crosses the alarm");
});

test("attestationLagFindings: the signature is a constant, so only the severity may be thresholded", () => {
  const stranded = [
    {
      head: lagHead.stranded,
      reviews: [allyReview(lagHead.stranded, "2026-11-04T10:41:24Z")],
      runs: [attRun(1, "NEUTRAL", "2026-11-04T10:37:30Z")],
    },
  ];
  // One minute after the review the lag already reads its final 234s -- which
  // is why a threshold on it would have to sit under the healthy path's own
  // publication delay. `grace` reads the age instead and holds this quiet.
  assert.deepEqual(findLag(stranded, { nowMs: Date.parse("2026-11-04T10:42:24Z") }), []);
  const later = findLag(stranded, { nowMs: Date.parse("2026-11-04T11:41:24Z") });
  assert.equal(later[0].lagSeconds, 234, "unchanged an hour on");
  assert.equal(later[0].strandedSeconds, 3600, "the severity is what grew");
});

test("attestationLagFindings: a publication that concluded FAILURE is a verdict, not a strand", () => {
  // Live shape of #3383 on 2026-11-04: the pair DID land, 13s after the
  // review, and concluded blocking. Reporting this would make the detector
  // fire on every genuinely-rejected head -- and 2 of the 3 open PRs without a
  // SUCCESS attestation at the time of writing are this shape, not a strand.
  //
  // `nowMs` is hours past that review ON PURPOSE. An earlier revision of this
  // test reused the shared clock, which sits BEFORE 15:02Z, so the age test
  // excluded the fixture and the assertion passed without ever reaching the
  // ordering guard -- a surviving mutant. Keep `now` well past the review so
  // the ONLY thing that can exclude this head is publication-after-review.
  const after = Date.parse("2026-11-04T18:00:00Z");
  const pr = {
    number: 3383,
    head: lagHead.healthy1,
    reviews: [allyReview(lagHead.healthy1, "2026-11-04T15:02:47Z")],
    runs: [
      attRun(1, "NEUTRAL", "2026-11-04T15:03:00Z"),
      attRun(2, "FAILURE", "2026-11-04T15:03:00Z", "gate/ally-comment-findings"),
    ],
  };
  assert.deepEqual(findLag([pr], { nowMs: after }), []);
  // The age test genuinely does not exclude it: move the publication to BEFORE
  // the review and the same fixture at the same clock is reported.
  const reported = findLag(
    [{ ...pr, runs: [attRun(1, "NEUTRAL", "2026-11-04T15:02:34Z"), attRun(2, "FAILURE", "2026-11-04T15:02:34Z", "gate/ally-comment-findings")] }],
    { nowMs: after },
  );
  assert.equal(reported.length, 1, "control: only the ordering guard excluded the case above");
  assert.equal(reported[0].lagSeconds, 13);
});

test("attestationLagFindings: a positive signal on either check-run base clears the head", () => {
  const base = {
    head: lagHead.stranded,
    reviews: [allyReview(lagHead.stranded, "2026-11-04T10:41:24Z")],
  };
  const stale = attRun(1, "NEUTRAL", "2026-11-04T10:37:30Z");
  assert.equal(findLag([{ ...base, runs: [stale] }]).length, 1, "control: reported without a positive signal");
  for (const positive of [
    attRun(2, "SUCCESS", "2026-11-04T10:37:30Z"),
    attRun(2, "SUCCESS", "2026-11-04T10:37:30Z", "gate/ally-comment-findings"),
  ]) {
    assert.deepEqual(findLag([{ ...base, runs: [stale, positive] }]), [], `${positive.name} SUCCESS releases the hold`);
  }
});

test("attestationLagFindings: never published at all is the worst case, not a skip", () => {
  const [finding] = findLag([
    { head: lagHead.stranded, reviews: [allyReview(lagHead.stranded, "2026-11-04T10:41:24Z")], runs: [] },
  ]);
  assert.equal(finding.publishedAt, null);
  assert.equal(finding.lagSeconds, null, "no publication means no signature to measure");
  assert.equal(finding.conclusion, null);
  assert.equal(finding.publications, 0);
  assert.equal(finding.strandedSeconds, 9996, "severity still reads review -> now");
});

test("attestationLagFindings: only the Ally APP's review at the LIVE head counts", () => {
  const review = (over) => ({
    head: lagHead.stranded,
    reviews: [over],
    runs: [attRun(1, "NEUTRAL", "2026-11-04T10:37:30Z")],
  });
  const good = allyReview(lagHead.stranded, "2026-11-04T10:41:24Z");
  assert.equal(findLag([review(good)]).length, 1, "control");
  for (const [why, bad] of [
    // The same-named USER seat is a different principal and publishes no
    // attestation, so counting it would invent a strand on every head a
    // human-equivalent commented on.
    ["the User seat, not the App", { ...good, author: { login: "allyblockcast", __typename: "User" } }],
    ["an unrelated reviewer", { ...good, author: { login: "claude", __typename: "Bot" } }],
    // A review at a superseded head says nothing about this one.
    ["a review at an older head", { ...good, commit: { oid: lagHead.healthy1 } }],
  ]) {
    assert.deepEqual(findLag([review(bad)]), [], why);
  }
});

// The immutable surface. GitHub never rewrites a review BODY, so its
// `Reviewed head:` marker still names the tree Ally actually read, where
// `commit.oid` reports only where the review is pinned NOW.
const markerBody = (sha) => `## Ally — Consolidated PR Review\n\nReviewed head: \`${sha}\`\n\nNo blocking changes.\n`;

// PEN-5569. `review.commit.oid` is a MUTABLE anchor: GitHub re-anchors it
// FORWARD onto the new head when the branch moves, so it fails OPEN -- it does
// not reject a stale review, it accepts one that never saw this head. Measured
// on this repository 2026-11-13 over the 50 most-recently-updated open PRs: of
// the 65 Ally App reviews carrying `commit.oid === headRefOid`, 16 (24.6%, on
// #3725/#3727/#3728/#3730) carried a body marker naming a DIFFERENT head.
test("attestationLagFindings: a re-anchored review is not a review AT this head", () => {
  const base = { head: lagHead.stranded, runs: [attRun(1, "NEUTRAL", "2026-11-04T10:37:30Z")] };
  const pinned = allyReview(lagHead.stranded, "2026-11-04T10:41:24Z");

  assert.equal(
    findLag([{ ...base, reviews: [{ ...pinned, body: markerBody(lagHead.stranded) }] }]).length,
    1,
    "control: the marker agrees with the head, so the review is genuine",
  );
  // Identical `commit.oid`, and the body says it read a different tree.
  assert.deepEqual(
    findLag([{ ...base, reviews: [{ ...pinned, body: markerBody(lagHead.healthy1) }] }]),
    [],
    "a marker naming another head is not a review at this one",
  );
});

test("attestationLagFindings: a review with no marker falls back to commit.oid, never to silence", () => {
  // The same asymmetry the `lock` clause carries: a detector whose whole
  // purpose is to catch a LOST signal must not go quiet on absent evidence.
  // Requiring a marker outright would make a markerless Ally review invisible
  // and drop a genuinely stranded head out of the report. Marker coverage was
  // 160/160 on the sample above, so this is unreachable today -- it is here so
  // a future markerless review degrades to the old reading, not to nothing.
  const node = {
    head: lagHead.stranded,
    reviews: [allyReview(lagHead.stranded, "2026-11-04T10:41:24Z")],
    runs: [attRun(1, "NEUTRAL", "2026-11-04T10:37:30Z")],
  };
  assert.equal(findLag([node]).length, 1, "no body field at all");
  assert.equal(
    findLag([{ ...node, reviews: [{ ...node.reviews[0], body: "A review body carrying no marker." }] }]).length,
    1,
    "a body with no marker in it",
  );
});

test("attestationLagFindings: a genuine review beside re-anchored ones still dates the finding", () => {
  // The live shape on 2026-11-13: each of those four PRs carried FOUR
  // re-anchored reviews plus one genuine at-head review, and `newestEpoch`
  // already picked the genuine one. So this change moves no live finding. What
  // it removes is the compound case above -- the genuine review absent and only
  // a re-anchored one left to be mis-attributed, where the detector would have
  // named a review of a tree Ally never read as its reason.
  const reviews = [
    { ...allyReview(lagHead.stranded, "2026-11-04T09:00:00Z"), body: markerBody(lagHead.healthy1) },
    { ...allyReview(lagHead.stranded, "2026-11-04T10:41:24Z"), body: markerBody(lagHead.stranded) },
  ];
  const found = findLag([{ head: lagHead.stranded, reviews, runs: [attRun(1, "NEUTRAL", "2026-11-04T10:37:30Z")] }]);
  assert.equal(found.length, 1);
  assert.equal(found[0].reviewedAt, "2026-11-04T10:41:24.000Z", "dated from the genuine review, not the re-anchored one");
});

test("attestationLagFindings: the marker is read case-insensitively and survives several markers", () => {
  const base = { head: lagHead.stranded, runs: [attRun(1, "NEUTRAL", "2026-11-04T10:37:30Z")] };
  const pinned = allyReview(lagHead.stranded, "2026-11-04T10:41:24Z");
  const body = (s) => ({ ...base, reviews: [{ ...pinned, body: s }] });
  assert.equal(findLag([body(markerBody(lagHead.stranded.toUpperCase()))]).length, 1, "an upper-case marker");
  // A review quoting an earlier one carries two markers. Count it as read when
  // ANY names this head, erring toward REPORTING rather than silence.
  assert.equal(
    findLag([body(`${markerBody(lagHead.healthy1)}\n${markerBody(lagHead.stranded)}`)]).length,
    1,
    "several markers, one of which names this head",
  );
});

test("'/test' is still refused to every App seat, which is what makes the warning's second remedy load-bearing", () => {
  // The premise of the attestation-lag warning's App-seat remedy (PEN-5569).
  // If someone later makes `/test` reachable to the App, this fails and sends
  // them back to re-read that warning rather than leaving it overstated.
  const source = read("scripts/pr-test-request.mjs");
  assert.match(source, /type === 'User'/, "a Bot comment is refused");
  assert.match(source, /login !== 'allyblockcast'/, "the same-named User seat is refused too");
});

test("attestationLagFindings: drafts, forks, other bases and stale head reads are out of scope", () => {
  const live = {
    head: lagHead.stranded,
    reviews: [allyReview(lagHead.stranded, "2026-11-04T10:41:24Z")],
    runs: [attRun(1, "NEUTRAL", "2026-11-04T10:37:30Z")],
  };
  assert.equal(findLag([live]).length, 1, "control");
  for (const [why, over] of [
    ["a draft is not held", { isDraft: true }],
    ["another base branch", { baseRefName: "release" }],
    ["a fork head", { headRepository: { nameWithOwner: "fork/paperclip" } }],
  ]) {
    assert.deepEqual(findLag([{ ...live, ...over }]), [], why);
  }
  // The PR pushed while the page was being read: the commit node is the OLD
  // head. Reporting it would name a SHA that is no longer anyone's head.
  const stale = lagNode([live]);
  stale.pullRequests.nodes[0].headRefOid = lagHead.healthy2;
  assert.deepEqual(attestationLagFindings(stale, LAG_REPO, { nowMs: LAG_NOW }), [], "stale head read");
});

test("attestationLagFindings: worst stranded head sorts first", () => {
  const mk = (number, head, submittedAt) => ({
    number,
    head,
    reviews: [allyReview(head, submittedAt)],
    runs: [attRun(1, "NEUTRAL", "2026-11-04T00:00:00Z")],
  });
  assert.deepEqual(
    findLag([
      mk(3307, lagHead.stranded, "2026-11-04T10:41:24Z"),
      mk(3344, lagHead.healthy1, "2026-11-04T05:00:00Z"),
      mk(3383, lagHead.healthy2, "2026-11-04T12:00:00Z"),
    ]).map((f) => f.number),
    [3344, 3307, 3383],
  );
});

// Ally review of d39c46d0, Important finding: the detector's own remedy must be
// able to clear its own alarm. `/test` releases the hold through the commit
// STATUS plane and the App's check-runs never move, so before this the head
// stayed a finding -- an hourly exit 1 nobody could clear short of pushing or
// closing the PR.
test("attestationLagFindings: a stranded head whose hold has been RELEASED is not reported", () => {
  // The stranded shape itself, unchanged: still a finding while the hold holds.
  const stranded = {
    head: lagHead.stranded,
    reviews: [allyReview(lagHead.stranded, "2026-11-04T10:41:24Z")],
    runs: [attRun(1, "NEUTRAL", "2026-11-04T10:37:23Z"), attRun(2, "NEUTRAL", "2026-11-04T10:37:30Z")],
  };
  const held = findLag([{ ...stranded, locks: [{ databaseId: 1, conclusion: "FAILURE" }] }]);
  assert.equal(held.length, 1, "a hold that is still holding is still reported");
  assert.equal(held[0].lock, "FAILURE");
  assert.equal(held[0].strandedSeconds, 9996, "the severity is untouched by the new clause");

  // The `/test` recovery: the manual arm re-runs the failed jobs at any
  // attempt, so attempt 2's lock concludes SUCCESS while the attestation stays
  // NEUTRAL for good. Newest lock wins -- attempt 1's FAILURE is still in the
  // suite, which is exactly why this cannot be a `some(... === "FAILURE")`.
  assert.deepEqual(
    findLag([{
      ...stranded,
      locks: [{ databaseId: 1, conclusion: "FAILURE" }, { databaseId: 2, conclusion: "SUCCESS" }],
    }]),
    [],
    "released by /test: nothing is held, so there is nothing to act on",
  );
  // Out-of-order ids must not change the verdict: newest is by id, not position.
  assert.deepEqual(
    findLag([{
      ...stranded,
      locks: [{ databaseId: 2, conclusion: "SUCCESS" }, { databaseId: 1, conclusion: "FAILURE" }],
    }]),
    [],
  );
  // Only the NEWEST pr.yml run counts. A stale green run from an earlier push
  // of the same head must not mask the live hold.
  const live = findLag([{
    ...stranded,
    suites: [
      lockSuite([{ databaseId: 9, conclusion: "SUCCESS" }], { workflowRun: { databaseId: 100 } }),
      lockSuite([{ databaseId: 1, conclusion: "FAILURE" }], { workflowRun: { databaseId: 900 } }),
    ],
  }]);
  assert.equal(live.length, 1, "the newest run holds; an older green one is not a release");
  assert.equal(live[0].lock, "FAILURE");
});

test("attestationLagFindings: only an empty read past check retention is expired", () => {
  const finding = (ageSeconds, over = {}) => {
    const submittedAt = new Date(LAG_NOW - ageSeconds * 1000).toISOString();
    return findLag([{ head: lagHead.stranded, reviews: [allyReview(lagHead.stranded, submittedAt)], ...over }])[0];
  };
  const week = 7 * 24 * 3600;
  assert.equal(finding(week - 1).expired, false);
  assert.equal(finding(week).expired, true);
  // Anything still readable is evidence, so the head keeps alarming.
  assert.equal(finding(week, { runs: [attRun(1, "NEUTRAL", "2026-10-01T00:00:00Z")] }).expired, false);
  assert.equal(finding(week, { locks: [{ databaseId: 1, conclusion: "FAILURE" }] }).expired, false);
  const findingsRun = attRun(1, "NEUTRAL", "2026-10-01T00:00:00Z", "gate/ally-comment-findings");
  assert.equal(finding(week, { runs: [findingsRun] }).expired, false);
  assert.equal(finding(week, { locks: [{ databaseId: 1, conclusion: null }] }).expired, false);
  // Expired heads are the oldest, but must not crowd live strands out of the report.
  const aged = (number, ageSeconds) =>
    ({ number, head: lagHead.stranded, reviews: [allyReview(lagHead.stranded, new Date(LAG_NOW - ageSeconds * 1000).toISOString())] });
  assert.deepEqual(findLag([aged(1, week), aged(2, 7200)]).map((f) => f.number), [2, 1]);
});

// Ally review of d39c46d0, Suggestion 2: pr.yml exempts a self-authored PR from
// the hold unless ALLY_GATED_CI_HOLD_SELF_AUTHORED=true, and the detector used
// to report such a head as "held" when it was not. Reading the lock covers it
// without the detector having to mirror pr.yml's variables: on an exempt head
// the lock job exits green at its mode step. Same for the fork exemption and
// for ALLY_GATED_CI_BYPASS.
test("attestationLagFindings: a head pr.yml never held is never called held", () => {
  const exempt = {
    head: lagHead.stranded,
    reviews: [allyReview(lagHead.stranded, "2026-11-04T10:41:24Z")],
    runs: [attRun(1, "NEUTRAL", "2026-11-04T10:37:30Z")],
    // evaluate=false: every later step is skipped and the job concludes green.
    locks: [{ databaseId: 1, conclusion: "SUCCESS" }],
  };
  assert.deepEqual(findLag([exempt]), []);
});

// The asymmetry is deliberate and is the one thing that must not regress: a
// detector for a LOST signal may not go quiet on absent evidence.
test("attestationLagFindings: a lock it could not read is reported, not assumed released", () => {
  const base = {
    head: lagHead.stranded,
    reviews: [allyReview(lagHead.stranded, "2026-11-04T10:41:24Z")],
    runs: [attRun(1, "NEUTRAL", "2026-11-04T10:37:30Z")],
  };
  for (const [why, over] of [
    ["no Actions suite at all", {}],
    ["a suite carrying no lock check-run", { locks: [] }],
    ["a run of some other workflow", { suites: [{ workflowRun: { databaseId: 9, event: "pull_request", workflow: { name: "Nightly" } }, checkRuns: { nodes: [{ databaseId: 1, conclusion: "SUCCESS" }] } }] }],
    ["a lock still running", { locks: [{ databaseId: 1, conclusion: null }] }],
    ["a cancelled lock", { locks: [{ databaseId: 1, conclusion: "CANCELLED" }] }],
  ]) {
    const [finding, ...rest] = findLag([{ ...base, ...over }]);
    assert.equal(rest.length, 0, why);
    assert.ok(finding, `${why}: must still be reported`);
    assert.equal(finding.lock, over.locks?.[0]?.conclusion ?? null, `${why}: the hold's state rides on the finding`);
  }
});

test("attestation-lag: its own read-only job on the hourly sweep", () => {
  const block = jobBlocks(sweepYml).ally_attestation_lag;
  assert.ok(block, "the detector must be wired to a schedule, not left callable by hand");
  assert.equal(runsOn(block), "arc-paperclip-light");
  assert.match(block, /run: node scripts\/ally-verdict-ci\.mjs attestation-lag/);
  assert.match(block, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/, "trusted code only");
  // The whole point of a separate job: a detector that cannot write cannot
  // make the condition it watches worse. The backstop beside it holds
  // `actions: write`; this must not inherit it.
  for (const scope of ["actions: write", "pull-requests: write", "statuses: write", "checks: write"]) {
    assert.ok(!block.includes(scope), `the detector must not hold ${scope}`);
  }
  assert.match(block, /permissions:\n(?: {6}.*\n)*? {6}pull-requests: read\n/);
  // It rides the existing hourly cron rather than adding one.
  assert.match(sweepYml, /- cron: '9 \* \* \* \*'/);
});

test("attestation-lag mode: a `do-not-merge` head is reported but does not fail the run", async () => {
  const attestationLagOn = (labels) =>
    scriptAgainst(
      "attestation-lag",
      [["POST", /^\/graphql$/, () => [200, { data: { repository: lagNode([{
        head: lagHead.stranded,
        // The script reads the real clock, so this must stay inside check retention.
        reviews: [allyReview(lagHead.stranded, new Date(Date.now() - 2 * 3600_000).toISOString())],
        labels: { nodes: labels.map((name) => ({ name })) },
      }]) } }]]],
      {},
    );

  const held = await attestationLagOn(["do-not-merge"]);
  assert.equal(held.status, 0, held.stdout);
  assert.match(held.stdout, /::warning title=ally attestation lag::PR #3307.*; held by `do-not-merge`/);
  assert.match(held.stdout, /held by `do-not-merge`, so not alarming: #3307/);

  const unheld = await attestationLagOn(["dependencies"]);
  assert.equal(unheld.status, 1, unheld.stdout);
  assert.match(unheld.stdout, /::error title=ally attestation lag::1 head/);
  assert.doesNotMatch(unheld.stdout, /held by `do-not-merge`/);
  assert.match(ATTESTATION_LAG_QUERY, /labels\(first: 100\) \{ nodes \{ name \} \}/);
});

test("attestation-lag mode: a head older than check retention is reported but does not fail the run", async () => {
  const expiredRun = (labels) =>
    scriptAgainst(
      "attestation-lag",
      [["POST", /^\/graphql$/, () => [200, { data: { repository: lagNode([{
        head: lagHead.stranded,
        reviews: [allyReview(lagHead.stranded, new Date(Date.now() - 8 * 24 * 3600_000).toISOString())],
        labels: { nodes: labels.map((name) => ({ name })) },
      }]) } }]]],
      {},
    );
  const held = await expiredRun(["do-not-merge"]);
  assert.match(held.stdout, /::notice title=ally attestation lag::PR #3307.*Held by `do-not-merge`/);
  assert.doesNotMatch(held.stdout, /push a new head/);
  const result = await expiredRun([]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /::notice title=ally attestation lag::PR #3307.*past GitHub's check retention/);
  assert.match(result.stdout, /Older than check retention, so not alarming: #3307/);
  assert.doesNotMatch(result.stdout, /never published/);
  assert.doesNotMatch(result.stdout, /do-not-merge/);
});

test("the attestation-lag warning names a remedy the PR's own author can take", () => {
  // This is the ALARMING site: past ATTESTATION_LAG_ALARM_SECONDS it turns the
  // Actions tab red. It used to name `/test` and nothing else, and `/test` is
  // refused to every App seat -- the author of the great majority of PRs here.
  // A standing red with no reachable exit named earns exactly the alarm fatigue
  // it got. PEN-5569.
  const source = read("scripts/ally-verdict-ci.mjs");
  const start = source.indexOf("::warning title=ally attestation lag");
  assert.ok(start > 0, "the attestation-lag warning is still printed");
  const warning = source.slice(start, source.indexOf("    );", start));
  assert.match(warning, /requested_reviewers/, "names the native review request");
  assert.match(warning, /DELETE/, "a bare POST against an outstanding request emits no event");
  assert.match(warning, /literal first byte is \\`<!-- paperclip:review-request -->\\`/);
  assert.match(warning, /body includes \\`@ally\\`/);
  assert.ok(
    warning.indexOf("literal first byte") < warning.indexOf("DELETE then POST"),
    "the marker comment must precede the REST review request",
  );
  assert.match(warning, /REST review outcome on this repository is unmeasured/);
  assert.match(warning, /attempt 1/, "names the bound on the hand re-run");
  // Scope the re-fire to the USER array. Cycling a TEAM reviewer is asymmetric in the
  // direction that destroys state: the DELETE needs only that the team be requested, while the
  // re-ADD must additionally resolve the team to a node id, and that leg has been measured to
  // 422 -- which on a code-owner team strands the gate it was meant to re-fire.
  assert.match(warning, /never team_reviewers/, "cycling a code-owner TEAM must stay forbidden");
  assert.match(warning, /'\/test'/, "the human remedy is still named, because it is still correct for a human");
});


test("the attestation-lag query reads the two planes the detector compares", () => {
  // It must read reviews WITH their head, and the Ally check-runs WITH
  // timestamps -- `conclusion` alone cannot answer "which came first".
  assert.match(ATTESTATION_LAG_QUERY, /reviews\(last: 20\)/);
  assert.match(ATTESTATION_LAG_QUERY, /author \{ login __typename \}/, "the User seat must be distinguishable");
  assert.match(ATTESTATION_LAG_QUERY, /submittedAt/);
  // ...and the review BODY, which is the only immutable record of which head a
  // review actually read: GitHub re-anchors `commit.oid` forward (PEN-5569).
  assert.match(ATTESTATION_LAG_QUERY, /commit \{ oid \} body/);
  assert.match(ATTESTATION_LAG_QUERY, /startedAt completedAt/);
  assert.match(ATTESTATION_LAG_QUERY, /filterBy: \{appId: 3966421\}/);
  assert.match(ATTESTATION_LAG_QUERY, /states: OPEN/);
  // ...and the hold itself, on the Actions plane: without it the detector
  // cannot tell a head still held from one `/test` already released, and its
  // own remedy could never clear its own alarm.
  assert.match(ATTESTATION_LAG_QUERY, /actions: checkSuites\(first: 50, filterBy: \{appId: 15368\}\)/);
  assert.match(ATTESTATION_LAG_QUERY, /checkName: "ally-verdict"/);
  assert.match(ATTESTATION_LAG_QUERY, /workflowRun \{ databaseId event workflow \{ name \} \}/);
  // Read-only by construction: a detector must never mutate what it watches.
  assert.doesNotMatch(ATTESTATION_LAG_QUERY, /mutation/);
  assert.ok(ATTESTATION_LAG_GRACE_SECONDS > 60, "grace must clear the ~12s healthy publication delay with room");
});

// PEN-5538 Done-when 3. The chosen fix is §5.3 (report the spend), NOT §5.2
// (stop counting a no-signal attempt) -- so the disqualification itself must be
// UNCHANGED, and this is the negative case that proves it.
test("rerunDecision: a legitimate attempt 2 still disqualifies, and the refusal now names the way out", () => {
  const spent = run({ run_attempt: 2 });
  for (const [why, jobs] of [
    ["the hold failed again", lock("failure")],
    ["no jobs read at attempt 2", []],
    ["the hold passed", lock("success")],
  ]) {
    const decision = rerunDecision(spent, jobs);
    assert.equal(decision.rerun, false, `I6 holds: ${why}`);
    assert.equal(decision.spent, true, "the budget is reported as spent");
    assert.match(decision.reason, /attempt 1 and was spent there/);
    assert.match(decision.reason, /'\/test'/, "the recovery that still works is named");
  }
  // Attempt 1 is untouched by any of this: it neither reports a spend nor
  // refuses. Without this the test above would pass on a function that always
  // returned {rerun:false, spent:true}.
  const fresh = rerunDecision(run(), lock("failure"));
  assert.equal(fresh.rerun, true);
  assert.equal(fresh.spent, undefined);
  // And the trusted manual arm is still exempt at any attempt (it is checked
  // before the attempt test), which is what makes '/test' a real recovery.
  assert.equal(rerunDecision({ ...spent, conclusion: "failure" }, [], true).rerun, true);
});

test("the automatic unlock warns that it is spending the only one, and /test does not", async () => {
  const warned = await unlockAgainst(baseRoutes([livePull(), livePull()]), { ELIGIBLE: "true" });
  assert.equal(warned.status, 0, warned.stdout);
  assert.match(warned.stdout, /::warning title=ally-verdict unlock::/);
  assert.match(warned.stdout, /spends the ONLY automatic unlock/);
  assert.match(warned.stdout, /UNLOCKED/);
});
