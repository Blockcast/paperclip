import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse as parseEnvContents } from "dotenv";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  executionWorkspaces,
  externalRuntimeReservations,
  heartbeatRuns,
  issueComments,
  issues,
  projectWorkspaces,
  projects,
  workspaceRuntimeServices,
  type Db,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { logger } from "../middleware/logger.js";
import {
  buildWorkspaceRuntimeDesiredStatePatch,
  buildWorkspaceTemplateData,
  cleanupExecutionWorkspaceArtifacts,
  ensureGitWorktreeBranchCoherent,
  relinkHuskGitWorktree,
  ensurePersistedExecutionWorkspaceAvailable,
  ensureServerWorkspaceLinksCurrent,
  ensureRuntimeServicesForRun,
  executeProcessForTests,
  GIT_INDEX_LOCK_STALE_MS,
  GitCommandFailedError,
  GitCommandTimeoutError,
  createGitLinkExclusivelyForTests,
  isBranchAlreadyRegisteredError,
  isInconclusiveGitFailureForTests,
  inspectManagedGitWorktreeBranch,
  isProcessGroupAliveForTests,
  listConfiguredRuntimeServiceEntries,
  normalizeAdapterManagedRuntimeServices,
  reconcilePersistedRuntimeServicesOnStartup,
  realizeExecutionWorkspace,
  releaseRuntimeServicesForRun,
  resetRuntimeServicesForTests,
  runGitForTests,
  resolveWorkspaceRuntimeReadinessTimeoutSec,
  resolveShell,
  sanitizeRuntimeServiceBaseEnv,
  setLockHolderScanForTests,
  setProcessGroupLivenessProbeForTests,
  setSubmoduleInspectSettingsForTests,
  resolveServerGitInvocation,
  setSubmoduleRepairTimeoutForTests,
  startRuntimeServicesForWorkspaceControl,
  stopRuntimeServicesForExecutionWorkspace,
  type RealizedExecutionWorkspace,
  type LockHolderScan,
  WorkspaceGitSubmoduleError,
  WorkspaceBaseRefUnresolvableError,
  WorkspaceRepoMismatchError,
} from "../services/workspace-runtime.ts";
import { getMetricsRegistry, WORKSPACE_BASE_REF_REFRESH_FAILURES_METRIC } from "../services/metrics.ts";
import {
  findAdoptableLocalService,
  isLocalServiceRegistryCwdCompatible,
  isLocalServiceProcessInWorkspace,
  readLocalServicePortOwner,
  writeLocalServiceRegistryRecord,
} from "../services/local-service-supervisor.ts";
import { resolvePaperclipConfigPath } from "../paths.ts";
import { executionWorkspaceService } from "../services/execution-workspaces.ts";
import type { WorkspaceOperation } from "@paperclipai/shared";
import { EXECUTION_WORKSPACE_BRANCH_TEMPLATE_KEYS } from "@paperclipai/shared";
import type { WorkspaceOperationRecorder } from "../services/workspace-operations.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

// Real `spawn` by default -- every existing test in this file (and
// `executeProcess` itself, imported from the same module graph) drives a real
// subprocess and must keep doing so. Only the BLO-20047 timeout-settle test
// below substitutes a fake, non-emitting child via `mockImplementationOnce`.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const execFileAsync = promisify(execFile);

// Every temp dir is registered here when created and removed when the file
// finishes, so test runs do not leave throwaway repos behind in $TMPDIR (BLO-44941).
const tempDirs = new Set<string>();
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}
// Why this hook has a budget at all, rather than riding the package-wide
// `hookTimeout` in server/vitest.config.ts: that 120_000 ms is sized for
// embedded-Postgres startup (BLO-17026), not for this teardown, and on
// 2026-11-13 the teardown crossed it on a merge-queue shard that reported
// every one of its 2290 tests passing -- the shard still went red, and on a
// queue ref that red is an eviction no agent seat can re-enqueue (PEN-3381).
//
// Nothing here asserts how long cleanup takes -- the hook's only job is to not
// leave throwaway repos behind in $TMPDIR (BLO-44941) -- so unlike a deadline
// that IS the claim under test, headroom weakens no detector here.
//
// The removals run concurrently, so what this budget has to cover is a BULK
// time and not count x per-dir. Measured on a 4-CPU cgroup against this file's
// own fixture shape, removing its whole set under the same `Promise.all`:
// 0.7 s ambient, 9.8 s at 32x CPU oversubscription. 240_000 ms is 24x that
// worst arm and 2x the deadline that was actually crossed.
//
// It is deliberately headroom and NOT a fit to the failure: no local arm comes
// within 12x of the observed overrun, which rules CPU contention out as the
// mechanism and leaves pathologically slow unlinks on a contended CI
// filesystem as the surviving hypothesis -- unreproduced here, and the same
// wall PEN-6455 hit from the other package. The budget is deliberately not
// derived from a count of registered dirs. That count is a property of an
// 11,000-line file's call graph -- nested fixture helpers, `it.each` tables --
// it runs well past 200 at this head, and pinning it would make every added
// test a chance at a deterministic red of exactly the kind this file is being
// fixed to stop producing. Workings: PEN-3381.
const TEMP_DIR_CLEANUP_BULK_CEILING_MS = 10_000;
const TEMP_DIR_CLEANUP_BUDGET_MS = TEMP_DIR_CLEANUP_BULK_CEILING_MS * 24;

afterAll(async () => {
  await Promise.all(Array.from(tempDirs, (dir) => fs.rm(dir, { recursive: true, force: true })));
}, TEMP_DIR_CLEANUP_BUDGET_MS);

// Captured before any test can prepend a `git` shim directory. See the PATH
// backstop in the global `afterEach`.
const BASELINE_PATH = process.env.PATH;

function stableStringifyForTest(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringifyForTest(entry)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec).sort().map((key) => `${JSON.stringify(key)}:${stableStringifyForTest(rec[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function workspaceBranchIncoherenceFingerprintForTest(input: {
  sourceIssueId: string | null;
  executionWorkspaceId: string | null;
  worktreePath: string;
  expectedBranch: string;
  actualBranch: string | null;
  cleanliness: "clean" | "dirty" | "unknown";
  expectedHeadSha: string | null;
  actualHeadSha: string | null;
}) {
  const digest = createHash("sha256")
    .update(stableStringifyForTest({
      version: 1,
      reason: "git_worktree_branch_incoherence",
      sourceIssueId: input.sourceIssueId,
      executionWorkspaceId: input.executionWorkspaceId,
      worktreePath: path.resolve(input.worktreePath),
      expectedBranch: input.expectedBranch,
      actualBranch: input.actualBranch,
      cleanliness: input.cleanliness,
      expectedHeadSha: input.expectedHeadSha,
      actualHeadSha: input.actualHeadSha,
    }))
    .digest("hex");
  return `workspace_incoherence:v1:sha256:${digest}`;
}

const leasedRunIds = new Set<string>();
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres workspace-runtime tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}
const provisionWorktreeScriptPath = new URL("../../../scripts/provision-worktree.sh", import.meta.url);

async function runGit(cwd: string, args: string[]) {
  await execFileAsync("git", args, { cwd });
}

async function readGit(cwd: string, args: string[]) {
  return (await execFileAsync("git", args, { cwd })).stdout.trim();
}

async function runPnpm(cwd: string, args: string[]) {
  await execFileAsync("pnpm", args, { cwd });
}

async function createTempRepo(defaultBranch = "main") {
  const repoRoot = await makeTempDir("paperclip-worktree-repo-");
  await runGit(repoRoot, ["init"]);
  // Make the repo hermetic: neutralize any global core.hooksPath (e.g. a
  // developer's Git LFS hooks). Otherwise `git worktree add`/`checkout` runs
  // the inherited global post-checkout hook, which shells out to git-lfs — and
  // the provision-sandbox tests run git under a minimal PATH that excludes
  // git-lfs, so the hook fails and the worktree add exits non-zero. Pointing
  // core.hooksPath at an empty in-repo dir disables all inherited hooks.
  await runGit(repoRoot, ["config", "core.hooksPath", path.join(repoRoot, ".git", "no-hooks")]);
  await runGit(repoRoot, ["config", "user.email", "paperclip@example.com"]);
  await runGit(repoRoot, ["config", "user.name", "Paperclip Test"]);
  await fs.writeFile(path.join(repoRoot, "README.md"), "hello\n", "utf8");
  await runGit(repoRoot, ["add", "README.md"]);
  await runGit(repoRoot, ["commit", "-m", "Initial commit"]);
  await runGit(repoRoot, ["checkout", "-B", defaultBranch]);
  return repoRoot;
}

async function createTempRepoWithSubmodule(options: { removeCheckout?: boolean } = {}) {
  const submodulePath = "vendor/codec";
  const submoduleRepo = await createTempRepo("main");
  await fs.writeFile(path.join(submoduleRepo, "codec.txt"), "codec fixture\n", "utf8");
  await runGit(submoduleRepo, ["add", "codec.txt"]);
  await runGit(submoduleRepo, ["commit", "-m", "Add codec fixture"]);

  const repoRoot = await createTempRepo("main");
  await runGit(repoRoot, ["config", "protocol.file.allow", "always"]);
  await runGit(repoRoot, ["-c", "protocol.file.allow=always", "submodule", "add", submoduleRepo, submodulePath]);
  await runGit(repoRoot, ["commit", "-m", "Add codec submodule"]);

  if (options.removeCheckout ?? true) {
    await fs.rm(path.join(repoRoot, submodulePath), { recursive: true, force: true });
  }

  return {
    repoRoot,
    submodulePath,
  };
}

async function expectPersistedBranchMismatchRejected(input: {
  repoRoot: string;
  worktreePath: string;
  expectedBranch: string;
  actualBranch: string;
  issueId: string;
  executionWorkspaceId: string;
  expectedAncestryVerdict: "diverged" | "unknown";
  expectedReason?: string;
  // For refusals whose reason embeds a path or a claimant list, so an exact
  // match is not stable across fixtures.
  expectedReasonContains?: string;
}) {
  let error: unknown = null;
  try {
    await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: input.repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: input.executionWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: input.worktreePath,
        providerRef: input.worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: input.expectedBranch,
      },
      issue: {
        id: input.issueId,
        identifier: "PAP-459",
        title: "Reject unsafe forward branch reconciliation",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      enableWorkspaceBranchReconcileForward: true,
    });
  } catch (err) {
    error = err;
  }

  expect(error).toMatchObject({
    code: "workspace_validation_failed",
    resultJson: {
      workspaceValidation: expect.objectContaining({
        reason: "git_worktree_branch_incoherence",
        sourceIssueId: input.issueId,
        executionWorkspaceId: input.executionWorkspaceId,
        expectedBranch: input.expectedBranch,
        actualBranch: input.actualBranch,
        provenance: expect.objectContaining({
          ancestryVerdict: input.expectedAncestryVerdict,
        }),
        safeRepair: expect.objectContaining({
          eligible: false,
          attempted: false,
          succeeded: false,
          ...(input.expectedReason ? { reason: input.expectedReason } : {}),
          ...(input.expectedReasonContains
            ? { reason: expect.stringContaining(input.expectedReasonContains) }
            : {}),
        }),
      }),
    },
  });
}

// Companion to `expectPersistedBranchMismatchRejected` for the clean/diverged
// shape (BLO-32628). The recorded branch is restored rather than adopted, so
// forward reconciliation stays fail-closed here: the assertions below prove the
// diverged branch was NOT adopted and its ref still points at the same commit.
async function expectPersistedBranchMismatchRepaired(input: {
  repoRoot: string;
  worktreePath: string;
  expectedBranch: string;
  actualBranch: string;
  issueId: string;
  executionWorkspaceId: string;
  expectedAncestryVerdict?: "diverged" | "unknown";
}) {
  const actualBranchShaBefore = await readGit(input.repoRoot, [
    "rev-parse",
    `refs/heads/${input.actualBranch}`,
  ]);

  const realized = await ensurePersistedExecutionWorkspaceAvailable({
    base: {
      baseCwd: input.repoRoot,
      source: "project_primary",
      projectId: "project-1",
      workspaceId: "workspace-1",
      repoUrl: null,
      repoRef: "HEAD",
    },
    workspace: {
      id: input.executionWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      cwd: input.worktreePath,
      providerRef: input.worktreePath,
      projectId: "project-1",
      projectWorkspaceId: "workspace-1",
      repoUrl: null,
      baseRef: "HEAD",
      branchName: input.expectedBranch,
    },
    issue: {
      id: input.issueId,
      identifier: "PAP-459",
      title: "Restore the recorded branch over a diverged sibling",
    },
    agent: {
      id: "agent-1",
      name: "Codex Coder",
      companyId: "company-1",
    },
    enableWorkspaceBranchReconcileForward: true,
  });

  // The recorded branch is restored, not replaced by the diverged branch.
  expect(realized?.branchName).toBe(input.expectedBranch);
  await expect(readGit(input.worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]))
    .resolves.toBe(input.expectedBranch);

  // The no-loss guarantee: the diverged commits are still reachable.
  await expect(readGit(input.repoRoot, ["rev-parse", `refs/heads/${input.actualBranch}`]))
    .resolves.toBe(actualBranchShaBefore);

  expect(realized?.warnings.join("\n")).toContain(input.actualBranch);
  return { realized, actualBranchShaBefore };
}

// BLO-32628: the ordinary stacked-work shape — a clean worktree on a named
// sibling branch that has genuinely diverged from the recorded branch. The
// divergence is real git history rather than a stubbed ancestry verdict, so the
// eligibility path under test runs the same `merge-base` checks production does;
// stubbing the verdict would let these pass while the real check still refused.
async function createCleanDivergedSiblingRepo(input: {
  expectedBranch: string;
  actualBranch: string;
  // Leave the recorded branch checked out in the main worktree, so the
  // held-elsewhere fact is true alongside whatever else the test is exercising.
  holdRecordedBranchInMainWorktree?: boolean;
}) {
  const repoRoot = await createTempRepo();
  const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", input.expectedBranch);

  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  await runGit(repoRoot, ["branch", input.expectedBranch]);
  await runGit(repoRoot, ["worktree", "add", "-b", input.actualBranch, worktreePath, "HEAD"]);

  await runGit(repoRoot, ["checkout", input.expectedBranch]);
  await fs.writeFile(path.join(repoRoot, "recorded.txt"), "recorded branch work\n", "utf8");
  await runGit(repoRoot, ["add", "recorded.txt"]);
  await runGit(repoRoot, ["commit", "-m", "Add recorded branch work"]);
  if (input.holdRecordedBranchInMainWorktree !== true) {
    await runGit(repoRoot, ["checkout", "main"]);
  }

  await fs.writeFile(path.join(worktreePath, "actual.txt"), "actual branch work\n", "utf8");
  await runGit(worktreePath, ["add", "actual.txt"]);
  await runGit(worktreePath, ["commit", "-m", "Add actual branch work"]);

  await expect(execFileAsync(
    "git",
    ["merge-base", "--is-ancestor", input.expectedBranch, input.actualBranch],
    { cwd: repoRoot },
  )).rejects.toMatchObject({ code: 1 });
  await expect(execFileAsync(
    "git",
    ["merge-base", "--is-ancestor", input.actualBranch, input.expectedBranch],
    { cwd: repoRoot },
  )).rejects.toMatchObject({ code: 1 });

  return { repoRoot, worktreePath };
}

type ClaimantRow = { id: string; identifier: string | null; status: string };
type LiveClaimantRow = ClaimantRow & { runId: string; runStatus: string };

interface ClaimantQueryChain {
  from: () => ClaimantQueryChain;
  // PEN-5493: the live-claimant query is the only one that joins, which is what
  // lets one stub serve both lookups without the caller naming them. The
  // condition is captured so a test can assert on the predicate itself rather
  // than only on the rows this stub was told to return.
  innerJoin: (table: unknown, condition: unknown) => ClaimantQueryChain;
  where: () => ClaimantQueryChain;
  orderBy: () => ClaimantQueryChain;
  limit: (count: number) => Promise<ClaimantRow[] | LiveClaimantRow[]>;
  then: (
    resolve: (rows: { companyId: string | null }[]) => unknown,
    reject?: (error: unknown) => unknown,
  ) => Promise<unknown>;
}

/**
 * Every column referenced anywhere inside a drizzle condition, by database
 * column name.
 *
 * PEN-5493 review follow-up: the liveness fix is a change to the JOIN
 * PREDICATE, and this stub resolves whatever rows it was handed regardless of
 * what the query asked for — so a rows-only test passes just as happily against
 * the lock-only predicate that the review showed to be incomplete. Walking the
 * condition is what actually distinguishes them, and there is no Postgres in
 * this suite to ask instead. Structural by necessity, so it asserts only that
 * the needed columns are *referenced*, which is the part that would silently
 * regress.
 */
function collectConditionColumnNames(node: unknown, acc: Set<string> = new Set()): Set<string> {
  if (node === null || typeof node !== "object") return acc;
  const candidate = node as { name?: unknown; columnType?: unknown; queryChunks?: unknown };
  if (typeof candidate.name === "string" && typeof candidate.columnType === "string") {
    acc.add(candidate.name);
    return acc;
  }
  if (Array.isArray(node)) {
    for (const child of node) collectConditionColumnNames(child, acc);
    return acc;
  }
  if (Array.isArray(candidate.queryChunks)) {
    for (const child of candidate.queryChunks) collectConditionColumnNames(child, acc);
  }
  return acc;
}

type LiveClaimantOutcome = { kind: "reject" } | { kind: "rows"; rows: LiveClaimantRow[] };

// Drizzle-shaped stub for the claimant lookup in
// `inspectGitWorktreeBranchIncoherence`. Only the database is faked; the git
// state in every caller below is real. A rejecting lookup cannot be produced
// against a live Postgres without breaking every other query in the path, and
// the fail-closed posture is precisely what needs proving.
//
// Both claimant queries are the only ones that call `.limit()`;
// `readIssueCompanyId` awaits the builder directly, so `then` resolves empty and
// branch contention short-circuits to null. That keeps the two claimant lookups
// the only database facts these tests depend on.
//
// `limit` honours its argument rather than returning the whole fixture. Postgres
// would, and a stub that ignores it makes the production limit unobservable:
// the saturation assertions below then pass whether or not the query reads the
// extra row it needs to tell "exactly N" from "at least N".
//
// PEN-5493: `live` defaults to an empty answer rather than being required,
// because "no peer is executing in this worktree" is the overwhelmingly common
// real state (73 of 74 shared worktrees measured) and making every caller spell
// it out would invite stubbing it as contended by habit.
function createClaimantLookupDb(
  outcome: { kind: "reject" } | { kind: "rows"; rows: ClaimantRow[] },
  /**
   * One outcome, or a SEQUENCE consumed one per live query (the last entry
   * repeats once exhausted).
   *
   * PEN-5493 review follow-up: the repair re-reads liveness immediately before
   * `git checkout`, so "quiescent at eligibility time, a peer by mutation time"
   * is a reachable state that a single fixed outcome cannot express — with one
   * outcome the first lookup already refuses and the re-read is never reached.
   */
  live: LiveClaimantOutcome | LiveClaimantOutcome[] = { kind: "rows", rows: [] },
  // Receives the live query's JOIN condition each time it is built, so a test
  // can assert the predicate and not just the rows.
  onLiveJoinCondition?: (condition: unknown) => void,
): Db {
  const liveSequence = Array.isArray(live) ? [...live] : null;
  const nextLive = (): LiveClaimantOutcome => {
    if (!liveSequence) return live as LiveClaimantOutcome;
    return liveSequence.length > 1 ? liveSequence.shift()! : liveSequence[0]!;
  };
  const makeChain = (isLive: boolean): ClaimantQueryChain => {
    let joined = false;
    const chain: ClaimantQueryChain = {
      from: () => chain,
      innerJoin: (_table: unknown, condition: unknown) => {
        joined = true;
        onLiveJoinCondition?.(condition);
        return chain;
      },
      where: () => chain,
      orderBy: () => chain,
      limit: (count: number) => {
        // `isLive` keys on the entry point rather than on `joined`: PEN-5493's
        // review follow-up moved the live query to `selectDistinctOn` (to dedupe
        // a claimant named by more than one live run), so the two lookups are
        // now distinguishable before any join is declared. `joined` is kept as a
        // cross-check that only the live query joins.
        const selected = isLive ? nextLive() : outcome;
        if (isLive !== joined) {
          return Promise.reject(new Error(
            `claimant lookup stub: expected ${isLive ? "the live query to join" : "the plain query not to join"}`,
          ));
        }
        return selected.kind === "reject"
          ? Promise.reject(new Error(isLive ? "live claimant lookup unavailable" : "claimant lookup unavailable"))
          : Promise.resolve(selected.rows.slice(0, count) as ClaimantRow[] | LiveClaimantRow[]);
      },
      then: (resolve, reject) => Promise.resolve([]).then(resolve, reject),
    };
    return chain;
  };
  // A fresh chain per entry point, so state from the live query cannot leak into
  // the plain claimant query that runs before it.
  return {
    select: () => makeChain(false),
    selectDistinctOn: () => makeChain(true),
  } as unknown as Db;
}

function claimantRow(identifier: string): ClaimantRow {
  return { id: randomUUID(), identifier, status: "in_progress" };
}

function liveClaimantRow(
  identifier: string,
  runStatus = "running",
  issueStatus?: string,
): LiveClaimantRow {
  const base = claimantRow(identifier);
  return {
    ...base,
    status: issueStatus ?? base.status,
    runId: randomUUID(),
    runStatus,
  };
}

// Drives the real eligibility computation and returns the thrown validation
// failure, whose `resultJson.workspaceValidation` is the evidence payload the
// stranded row would carry.
async function captureBranchCoherenceRefusal(input: {
  db: Db | null;
  repoRoot: string;
  worktreePath: string;
  expectedBranch: string;
  /**
   * PEN-5493: without a source issue the liveness lookup cannot tell this run's
   * own execution lock from a peer's, so eligibility falls back to the
   * claimant count. Set this to exercise that fallback.
   */
  withoutSourceIssue?: boolean;
}) {
  let error: unknown = null;
  try {
    await ensureGitWorktreeBranchCoherent({
      db: input.db,
      repoRoot: input.repoRoot,
      worktreePath: input.worktreePath,
      expectedBranchName: input.expectedBranch,
      sourceIssue: input.withoutSourceIssue ? null : {
        id: "issue-branch-coherence",
        identifier: "PAP-462",
        title: "Refuse an unprovable safe repair",
      },
      executionWorkspaceId: "execution-workspace-branch-coherence",
      enableWorkspaceBranchReconcileForward: true,
    });
  } catch (err) {
    error = err;
  }
  return error;
}

async function createClonedRepoWithRemote(defaultBranch = "master") {
  const sourceRepo = await createTempRepo(defaultBranch);
  const remoteDir = await makeTempDir("paperclip-worktree-remote-");
  const remotePath = path.join(remoteDir, "paperclip.git");
  await execFileAsync("git", ["clone", "--bare", sourceRepo, remotePath]);

  const cloneRoot = await makeTempDir("paperclip-worktree-clone-");
  const repoRoot = path.join(cloneRoot, "paperclip");
  await execFileAsync("git", ["clone", remotePath, repoRoot]);
  await runGit(repoRoot, ["config", "user.email", "paperclip@example.com"]);
  await runGit(repoRoot, ["config", "user.name", "Paperclip Test"]);
  return { sourceRepo, remotePath, repoRoot };
}

async function baseRefRefreshFailures(repoRoot: string) {
  const metric = await getMetricsRegistry().getSingleMetric(WORKSPACE_BASE_REF_REFRESH_FAILURES_METRIC)!.get();
  return metric.values.find((v) => v.labels.repo_root === repoRoot)?.value;
}

async function advanceRemoteMaster(sourceRepo: string, remotePath: string, fileName: string) {
  await fs.writeFile(path.join(sourceRepo, fileName), `${fileName}\n`, "utf8");
  await runGit(sourceRepo, ["add", fileName]);
  await runGit(sourceRepo, ["commit", "-m", `Add ${fileName}`]);
  await runGit(sourceRepo, ["push", remotePath, "master"]);
  return readGit(sourceRepo, ["rev-parse", "master"]);
}

function realizeWorktreeForTest(
  repoRoot: string,
  repoRef: string | null,
  db?: Db | null,
  claimBranch?: (branchName: string) => Promise<void>,
  worktreeParentDir?: string,
  claimWorktree?: (worktreePath: string) => Promise<void>,
) {
  return realizeExecutionWorkspace({
    db,
    claimBranch,
    claimWorktree,
    base: {
      baseCwd: repoRoot,
      source: "project_primary",
      projectId: "project-1",
      workspaceId: "workspace-1",
      repoUrl: null,
      repoRef,
    },
    config: {
      workspaceStrategy: {
        type: "git_worktree",
        branchTemplate: "{{issue.identifier}}-{{slug}}",
        worktreeParentDir,
      },
    },
    issue: {
      id: "issue-1",
      identifier: "PAP-447",
      title: "Add Worktree Support",
    },
    agent: {
      id: "agent-1",
      name: "Codex Coder",
      companyId: "company-1",
    },
  });
}

function buildWorkspace(cwd: string): RealizedExecutionWorkspace {
  return {
    baseCwd: cwd,
    source: "project_primary",
    projectId: "project-1",
    workspaceId: "workspace-1",
    repoUrl: null,
    repoRef: "HEAD",
    strategy: "project_primary",
    cwd,
    branchName: null,
    worktreePath: null,
    warnings: [],
    created: false,
  };
}

function createWorkspaceOperationRecorderDouble() {
  const operations: Array<{
    phase: string;
    command: string | null;
    cwd: string | null;
    metadata: Record<string, unknown> | null;
    result: {
      status?: string;
      exitCode?: number | null;
      stdout?: string | null;
      stderr?: string | null;
      system?: string | null;
      metadata?: Record<string, unknown> | null;
    };
  }> = [];
  let executionWorkspaceId: string | null = null;

  const recorder: WorkspaceOperationRecorder = {
    attachExecutionWorkspaceId: async (nextExecutionWorkspaceId) => {
      executionWorkspaceId = nextExecutionWorkspaceId;
    },
    recordOperation: async (input) => {
      const result = await input.run();
      operations.push({
        phase: input.phase,
        command: input.command ?? null,
        cwd: input.cwd ?? null,
        metadata: {
          ...(input.metadata ?? {}),
          ...(executionWorkspaceId ? { executionWorkspaceId } : {}),
        },
        result,
      });
      return {
        id: `op-${operations.length}`,
        companyId: "company-1",
        executionWorkspaceId,
        heartbeatRunId: "run-1",
        issueId: null,
        phase: input.phase,
        command: input.command ?? null,
        cwd: input.cwd ?? null,
        status: (result.status ?? "succeeded") as WorkspaceOperation["status"],
        exitCode: result.exitCode ?? null,
        logStore: "local_file",
        logRef: `op-${operations.length}.ndjson`,
        logBytes: 0,
        logSha256: null,
        logCompressed: false,
        stdoutExcerpt: result.stdout ?? null,
        stderrExcerpt: result.stderr ?? null,
        metadata: input.metadata ?? null,
        startedAt: new Date(),
        finishedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    },
  };

  return { recorder, operations };
}

afterEach(async () => {
  await Promise.all(
    Array.from(leasedRunIds).map(async (runId) => {
      await releaseRuntimeServicesForRun(runId);
      leasedRunIds.delete(runId);
    }),
  );
  // Backstop for the tests that set this locally. Those restore it in their own
  // `finally`, but a test that is itself killed by the suite timeout can run
  // that block late -- after a later test has already read the override -- so a
  // process-global left dirty here would leak a 1ms git budget into unrelated
  // cases. Clearing unconditionally is idempotent.
  setSubmoduleInspectSettingsForTests(null);
  setSubmoduleRepairTimeoutForTests(null);
  setProcessGroupLivenessProbeForTests(null);
  setLockHolderScanForTests(null);
  // Same backstop, for the `git` shim tests. They prepend a temp dir to PATH and
  // restore it in their own `finally`, so this is normally a no-op -- but a test
  // killed by the suite timeout runs that block late, and a leaked PATH whose
  // shim dir still exists makes every later `git submodule status --recursive`
  // in this file hang for the shim's full sleep. That would surface as an
  // unrelated timeout in a downstream test rather than as a failure here.
  if (BASELINE_PATH === undefined) delete process.env.PATH;
  else if (process.env.PATH !== BASELINE_PATH) process.env.PATH = BASELINE_PATH;
  // The shim tests also pin the server git past PATH; clear it the same way.
  delete process.env.PAPERCLIP_SERVER_GIT;
  delete process.env.PAPERCLIP_CONFIG;
  delete process.env.PAPERCLIP_HOME;
  delete process.env.PAPERCLIP_INSTANCE_ID;
  delete process.env.PAPERCLIP_WORKTREES_DIR;
  delete process.env.DATABASE_URL;
  await resetRuntimeServicesForTests();
});

describe("sanitizeRuntimeServiceBaseEnv", () => {
  it("removes inherited Paperclip and pnpm auth flags before spawning runtime services", () => {
    const sanitized = sanitizeRuntimeServiceBaseEnv({
      PATH: process.env.PATH,
      DATABASE_URL: "postgres://example.test/paperclip",
      PAPERCLIP_HOME: "/tmp/paperclip-home",
      PAPERCLIP_INSTANCE_ID: "runtime-instance",
      npm_config_tailscale_auth: "true",
      npm_config_authenticated_private: "true",
      HOST: "0.0.0.0",
    });

    expect(sanitized.PAPERCLIP_HOME).toBeUndefined();
    expect(sanitized.PAPERCLIP_INSTANCE_ID).toBeUndefined();
    expect(sanitized.DATABASE_URL).toBeUndefined();
    expect(sanitized.npm_config_tailscale_auth).toBeUndefined();
    expect(sanitized.npm_config_authenticated_private).toBeUndefined();
    expect(sanitized.HOST).toBe("0.0.0.0");
  });
});

describe("ensureServerWorkspaceLinksCurrent", () => {
  it("relinks stale server workspace dependencies inside the current repo root", async () => {
    const repoRoot = await makeTempDir("paperclip-runtime-links-");
    const staleRoot = await makeTempDir("paperclip-runtime-links-stale-");
    const serverNodeModulesScopeDir = path.join(repoRoot, "server", "node_modules", "@paperclipai");
    const expectedPackageDir = path.join(repoRoot, "packages", "db");
    const stalePackageDir = path.join(staleRoot, "db");

    await fs.mkdir(path.join(repoRoot, "server"), { recursive: true });
    await fs.mkdir(expectedPackageDir, { recursive: true });
    await fs.mkdir(stalePackageDir, { recursive: true });
    await fs.mkdir(serverNodeModulesScopeDir, { recursive: true });
    await fs.writeFile(path.join(repoRoot, ".git"), "gitdir: /tmp/paperclip-main/.git/worktrees/runtime-links\n", "utf8");
    await fs.writeFile(path.join(repoRoot, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n  - server\n", "utf8");
    await fs.writeFile(
      path.join(repoRoot, "server", "package.json"),
      JSON.stringify({
        name: "@paperclipai/server",
        dependencies: {
          "@paperclipai/db": "workspace:*",
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(expectedPackageDir, "package.json"),
      JSON.stringify({ name: "@paperclipai/db" }),
      "utf8",
    );
    await fs.writeFile(
      path.join(stalePackageDir, "package.json"),
      JSON.stringify({ name: "@paperclipai/db" }),
      "utf8",
    );
    await fs.symlink(stalePackageDir, path.join(serverNodeModulesScopeDir, "db"));

    await ensureServerWorkspaceLinksCurrent(path.join(repoRoot, "server"));
    expect(await fs.realpath(path.join(serverNodeModulesScopeDir, "db"))).toBe(await fs.realpath(expectedPackageDir));
  });

  it("skips relinking when server workspace dependencies already point at the repo", async () => {
    const repoRoot = await makeTempDir("paperclip-runtime-links-current-");
    const serverNodeModulesScopeDir = path.join(repoRoot, "server", "node_modules", "@paperclipai");
    const expectedPackageDir = path.join(repoRoot, "packages", "db");

    await fs.mkdir(path.join(repoRoot, "server"), { recursive: true });
    await fs.mkdir(expectedPackageDir, { recursive: true });
    await fs.mkdir(serverNodeModulesScopeDir, { recursive: true });
    await fs.writeFile(path.join(repoRoot, ".git"), "gitdir: /tmp/paperclip-main/.git/worktrees/runtime-links-current\n", "utf8");
    await fs.writeFile(path.join(repoRoot, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n  - server\n", "utf8");
    await fs.writeFile(
      path.join(repoRoot, "server", "package.json"),
      JSON.stringify({
        name: "@paperclipai/server",
        dependencies: {
          "@paperclipai/db": "workspace:*",
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(expectedPackageDir, "package.json"),
      JSON.stringify({ name: "@paperclipai/db" }),
      "utf8",
    );
    await fs.symlink(expectedPackageDir, path.join(serverNodeModulesScopeDir, "db"));

    await ensureServerWorkspaceLinksCurrent(path.join(repoRoot, "server"));
  });

  it("skips relinking outside linked git worktrees", async () => {
    const repoRoot = await makeTempDir("paperclip-runtime-links-non-worktree-");
    const staleRoot = await makeTempDir("paperclip-runtime-links-non-worktree-stale-");
    const serverNodeModulesScopeDir = path.join(repoRoot, "server", "node_modules", "@paperclipai");
    const expectedPackageDir = path.join(repoRoot, "packages", "db");
    const stalePackageDir = path.join(staleRoot, "db");

    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.mkdir(path.join(repoRoot, "server"), { recursive: true });
    await fs.mkdir(expectedPackageDir, { recursive: true });
    await fs.mkdir(stalePackageDir, { recursive: true });
    await fs.mkdir(serverNodeModulesScopeDir, { recursive: true });
    await fs.writeFile(path.join(repoRoot, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n  - server\n", "utf8");
    await fs.writeFile(
      path.join(repoRoot, "server", "package.json"),
      JSON.stringify({
        name: "@paperclipai/server",
        dependencies: {
          "@paperclipai/db": "workspace:*",
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(expectedPackageDir, "package.json"),
      JSON.stringify({ name: "@paperclipai/db" }),
      "utf8",
    );
    await fs.writeFile(
      path.join(stalePackageDir, "package.json"),
      JSON.stringify({ name: "@paperclipai/db" }),
      "utf8",
    );
    await fs.symlink(stalePackageDir, path.join(serverNodeModulesScopeDir, "db"));

    await ensureServerWorkspaceLinksCurrent(path.join(repoRoot, "server"));
    expect(await fs.realpath(path.join(serverNodeModulesScopeDir, "db"))).toBe(await fs.realpath(stalePackageDir));
  });
});

// Leaves the registration behind, locked, with its directory deleted.
async function createLockedMissingWorktree(lockReason: string, head: "zero" | "branch") {
  const repoRoot = await createTempRepo();
  const { cwd, branchName } = await realizeWorktreeForTest(repoRoot, "main");
  await runGit(repoRoot, ["worktree", "unlock", cwd]);
  await runGit(repoRoot, ["worktree", "lock", "--reason", lockReason.replace("{branch}", branchName!), cwd]);
  if (head === "zero") {
    const gitDir = await readGit(cwd, ["rev-parse", "--absolute-git-dir"]);
    await fs.writeFile(path.join(gitDir, "HEAD"), `${"0".repeat(40)}\n`, "utf8");
  }
  await fs.rm(cwd, { recursive: true, force: true });
  return { repoRoot, cwd, branchName: branchName! };
}

describe("realizeExecutionWorkspace", () => {
  it.each(["zero", "branch"] as const)(
    "replaces its own locked registration whose directory is gone, HEAD %s (BLO-67159)",
    async (head) => {
      const stale = await createLockedMissingWorktree("paperclip-owned branch={branch} workspace=- run=-", head);

      const workspace = await realizeWorktreeForTest(stale.repoRoot, "main");

      expect(await readGit(workspace.cwd, ["branch", "--show-current"])).toBe(stale.branchName);
    },
  );

  it("keeps a locked registration it does not own, though its directory is gone (BLO-67159)", async () => {
    const stale = await createLockedMissingWorktree("held by a person", "zero");

    await expect(realizeWorktreeForTest(stale.repoRoot, "main")).rejects.toThrow("locked worktree");

    expect(await readGit(stale.repoRoot, ["worktree", "list", "--porcelain"])).toContain("locked held by a person");
  });

  it("claims the branch before it removes a stale registration (BLO-67159)", async () => {
    const stale = await createLockedMissingWorktree("paperclip-owned branch={branch} workspace=- run=-", "zero");
    const claimBranch = vi.fn().mockRejectedValue(new Error("branch is claimed"));

    await expect(realizeWorktreeForTest(stale.repoRoot, "main", null, claimBranch)).rejects.toThrow("branch is claimed");

    expect(claimBranch).toHaveBeenCalledWith(stale.branchName);
    expect(await readGit(stale.repoRoot, ["worktree", "list", "--porcelain"])).toContain("locked paperclip-owned");
  });

  const MOVED_PARENT_DIR = ".paperclip/worktrees/moved";

  it("replaces its own locked, missing registration at another path (BLO-67456)", async () => {
    const stale = await createLockedMissingWorktree("paperclip-owned branch={branch} workspace=- run=-", "branch");

    const workspace = await realizeWorktreeForTest(stale.repoRoot, "main", null, undefined, MOVED_PARENT_DIR);

    expect(workspace.cwd).not.toBe(stale.cwd);
    expect(await readGit(workspace.cwd, ["branch", "--show-current"])).toBe(stale.branchName);
    expect(await readGit(stale.repoRoot, ["worktree", "list", "--porcelain"])).not.toContain(`worktree ${stale.cwd}\n`);
  });

  it.each(["held by a person", "unlocked", "outside the worktree directories"] as const)(
    "keeps a missing registration at another path: %s (BLO-67456)",
    async (kind) => {
      const ownLock = "paperclip-owned branch={branch} workspace=- run=-";
      const stale = await createLockedMissingWorktree(kind === "held by a person" ? kind : ownLock, "branch");
      if (kind === "unlocked") await runGit(stale.repoRoot, ["worktree", "unlock", stale.cwd]);
      let registered = stale.cwd;
      if (kind === "outside the worktree directories") {
        registered = path.join(await fs.realpath(await makeTempDir("paperclip-pod-local-")), "worktree");
        const gitdirFile = path.join(stale.repoRoot, ".git", "worktrees", path.basename(stale.cwd), "gitdir");
        await fs.writeFile(gitdirFile, `${registered}/.git\n`, "utf8");
      }

      await expect(realizeWorktreeForTest(stale.repoRoot, "main", null, undefined, MOVED_PARENT_DIR))
        .rejects.toThrow("is not reusable");

      expect(await readGit(stale.repoRoot, ["worktree", "list", "--porcelain"])).toContain(`worktree ${registered}\n`);
    },
  );

  it("claims a registration at another path before it removes it (BLO-67456)", async () => {
    const stale = await createLockedMissingWorktree("paperclip-owned branch={branch} workspace=- run=-", "branch");
    const claimWorktree = vi.fn(async (worktreePath: string) => {
      if (worktreePath === stale.cwd) throw new Error("worktree is claimed");
    });

    await expect(realizeWorktreeForTest(stale.repoRoot, "main", null, undefined, MOVED_PARENT_DIR, claimWorktree))
      .rejects.toThrow("worktree is claimed");

    expect(await readGit(stale.repoRoot, ["worktree", "list", "--porcelain"])).toContain(`worktree ${stale.cwd}\n`);
  });

  it("counts a failed base-ref fetch, so a silently stale base can page (BLO-64231)", async () => {
    const { repoRoot, remotePath } = await createClonedRepoWithRemote();
    await fs.rm(remotePath, { recursive: true, force: true });

    const workspace = await realizeWorktreeForTest(repoRoot, "origin/master");

    expect(workspace.warnings).toEqual([expect.stringContaining("Could not refresh base ref")]);
    expect(await baseRefRefreshFailures(await fs.realpath(repoRoot))).toBe(1);
  });

  // `uploadpack` runs once per fetch, so the lock appears and clears at exact points.
  it.each([
    { name: "clears on retry", script: 'if [ -e "$0.ran" ]; then rm -f "$LOCK"; else : > "$0.ran"; : > "$LOCK"; fi', counted: undefined },
    { name: "is left behind", script: ': > "$LOCK"', counted: 1 },
  ])("counts a ref-lock failure only when the lock $name (BLO-64231)", async ({ script, counted }) => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();
    const head = await advanceRemoteMaster(sourceRepo, remotePath, "advanced.txt");
    const lock = path.join(repoRoot, ".git", "refs", "remotes", "origin", "master.lock");
    await fs.mkdir(path.dirname(lock), { recursive: true });
    const uploadPack = path.join(await makeTempDir("paperclip-upload-pack-"), "upload-pack.sh");
    await fs.writeFile(uploadPack, `#!/bin/sh\nLOCK='${lock}'\n${script}\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
    // In the host's config, because the server refuses it in the repository's.
    const hostConfig = `${uploadPack}.gitconfig`;
    await runGit(repoRoot, ["config", "--file", hostConfig, "remote.origin.uploadpack", uploadPack]);

    vi.stubEnv("GIT_CONFIG_GLOBAL", hostConfig);
    const workspace = await realizeWorktreeForTest(repoRoot, "origin/master").finally(() => vi.unstubAllEnvs());

    expect(await baseRefRefreshFailures(await fs.realpath(repoRoot))).toBe(counted);
    expect(workspace.warnings).toEqual(counted ? [expect.stringContaining("cannot lock ref")] : []);
    if (!counted) expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(head);
  });

  it("does not count a base branch that the remote does not have (BLO-64231)", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    await runGit(repoRoot, ["branch", "local-only"]);

    await realizeWorktreeForTest(repoRoot, "local-only");

    expect(await baseRefRefreshFailures(await fs.realpath(repoRoot))).toBeUndefined();
  });

  it("counts a tracked base branch that was deleted or renamed upstream (BLO-64231)", async () => {
    const { repoRoot, remotePath } = await createClonedRepoWithRemote();
    await runGit(remotePath, ["update-ref", "-d", "refs/heads/master"]);

    await realizeWorktreeForTest(repoRoot, "origin/master");

    expect(await baseRefRefreshFailures(await fs.realpath(repoRoot))).toBe(1);
  });

  it("still counts a deleted base branch after a prune, via the local branch's upstream (BLO-64231)", async () => {
    const { repoRoot, remotePath } = await createClonedRepoWithRemote();
    await runGit(remotePath, ["update-ref", "-d", "refs/heads/master"]);
    await runGit(repoRoot, ["fetch", "--prune", "origin"]);

    await realizeWorktreeForTest(repoRoot, "master");

    expect(await baseRefRefreshFailures(await fs.realpath(repoRoot))).toBe(1);
  });

  it("counts a deleted default branch after a prune, though detection falls back to the local one (BLO-64231)", async () => {
    const { repoRoot, remotePath } = await createClonedRepoWithRemote();
    await runGit(remotePath, ["update-ref", "-d", "refs/heads/master"]);
    await runGit(repoRoot, ["fetch", "--prune", "origin"]);

    await realizeWorktreeForTest(repoRoot, null);

    expect(await baseRefRefreshFailures(await fs.realpath(repoRoot))).toBe(1);
  });

  function restoreRecordedBase(
    repoRoot: string,
    workspace: { cwd: string; branchName: string | null },
    recorded: {
      baseRef: string | null;
      repoRef?: string | null;
      strategyBaseRef?: string | null;
      metadata?: Record<string, unknown>;
      onBaseRefRedetected?: (baseRef: string, previousBaseRef: string | null) => Promise<unknown>;
    },
  ) {
    return ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "task_session",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: recorded.repoRef ?? null,
      },
      workspace: {
        id: "execution-workspace-1",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: workspace.cwd,
        providerRef: workspace.cwd,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: recorded.baseRef,
        branchName: workspace.branchName,
        metadata: recorded.metadata ?? null,
      },
      issue: { id: "issue-1", identifier: "PAP-447", title: "Add Worktree Support" },
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
      strategyBaseRef: recorded.strategyBaseRef,
      onBaseRefRedetected: recorded.onBaseRefRedetected,
    });
  }

  it.each([
    { remote: true, restores: "the sole remote branch" },
    { remote: false, restores: "a branch cut from the base ref" },
  ])("restores $restores, not a same-named tag, when the local branch is gone", async ({ remote }) => {
    const { repoRoot } = await createClonedRepoWithRemote("master");
    const base = await readGit(repoRoot, ["rev-parse", "HEAD"]);
    await runGit(repoRoot, ["checkout", "-b", "work"]);
    await runGit(repoRoot, ["commit", "--allow-empty", "-m", "Pushed work"]);
    const pushed = await readGit(repoRoot, ["rev-parse", "HEAD"]);
    if (remote) await runGit(repoRoot, ["push", "origin", "work"]);
    await runGit(repoRoot, ["checkout", "master"]);
    await runGit(repoRoot, ["commit", "--allow-empty", "-m", "Tagged"]);
    await runGit(repoRoot, ["tag", "work"]);
    await runGit(repoRoot, ["reset", "--hard", base]);
    await runGit(repoRoot, ["branch", "-D", "work"]);
    const cwd = path.join(repoRoot, ".paperclip", "worktrees", "work");

    await restoreRecordedBase(repoRoot, { cwd, branchName: "heads/work" }, { baseRef: "master" });

    await expect(readGit(cwd, ["symbolic-ref", "HEAD"])).resolves.toBe("refs/heads/work");
    await expect(readGit(cwd, ["rev-parse", "HEAD"])).resolves.toBe(remote ? pushed : base);
  });

  it("warns and counts when no default branch is left and the base falls back to HEAD (BLO-64339)", async () => {
    const { repoRoot, remotePath } = await createClonedRepoWithRemote("develop");
    // Leave no branch upstream: createTempRepo also keeps git's initial branch.
    for (const head of (await readGit(remotePath, ["for-each-ref", "--format=%(refname)", "refs/heads"])).split("\n")) {
      await runGit(remotePath, ["update-ref", "-d", head]);
    }
    await runGit(repoRoot, ["fetch", "--prune", "origin"]);

    const workspace = await realizeWorktreeForTest(repoRoot, null);

    expect(workspace.repoRef).toBe("HEAD");
    expect(workspace.warnings).toEqual([expect.stringContaining("Could not refresh base ref HEAD")]);
    expect(await baseRefRefreshFailures(await fs.realpath(repoRoot))).toBe(1);

    const restoreHeadBased = () => restoreRecordedBase(repoRoot, workspace, { baseRef: "HEAD" });

    // Reusing that workspace, which recorded `HEAD` as its base, is counted again (BLO-64470).
    await runGit(workspace.cwd, ["commit", "--allow-empty", "-m", "task work"]);
    const reused = await restoreHeadBased();
    expect(reused?.warnings).toEqual([expect.stringContaining("Could not refresh base ref HEAD")]);
    expect(await baseRefRefreshFailures(await fs.realpath(repoRoot))).toBe(2);

    // So is recreating it.
    await runGit(repoRoot, ["worktree", "remove", "-f", "-f", workspace.cwd]);
    await runGit(repoRoot, ["branch", "-D", workspace.branchName!]);
    const restored = await restoreHeadBased();

    expect(restored?.warnings).toContainEqual(expect.stringContaining("Could not refresh base ref HEAD"));
    expect(await baseRefRefreshFailures(await fs.realpath(repoRoot))).toBe(3);
  });

  it("does not count a HEAD base in a clone with no origin to refresh from (BLO-64339)", async () => {
    const repoRoot = await createTempRepo("trunk");
    await runGit(repoRoot, ["branch", "-D", "master", "main"]).catch(() => {});

    const workspace = await realizeWorktreeForTest(repoRoot, null);

    expect(workspace.repoRef).toBe("HEAD");
    expect(workspace.warnings).toEqual([]);
    expect(await baseRefRefreshFailures(await fs.realpath(repoRoot))).toBeUndefined();
  });

  it("does not warn a reused worktree with a recorded HEAD base about the clone's HEAD (BLO-64470)", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    const workspace = await realizeWorktreeForTest(repoRoot, null);
    await runGit(workspace.cwd, ["commit", "--allow-empty", "-m", "task work"]);
    const taskSha = await readGit(workspace.cwd, ["rev-parse", "HEAD"]);

    const reused = await restoreRecordedBase(repoRoot, workspace, { baseRef: "HEAD" });

    expect(reused?.repoRef).toBe("origin/master");
    expect(reused?.warnings).toEqual([]);
    expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(taskSha);
  });

  // `release` exists only as `origin/release`.
  it.each([
    [null, null, null, "origin/master", "origin/master", false],
    [null, null, "release", "origin/release", "origin/release", false],
    [null, null, "release", "origin/release", "origin/release", true],
    [null, null, "gone", "origin/master", "gone", false],
    [null, "master", "origin/release", "origin/master", "origin/master", false],
    [null, "release", null, "origin/release", "origin/release", false],
    [null, "gone", "origin/release", "origin/release", "origin/release", false],
    ["HEAD", "release", "origin/release", "origin/master", "origin/master", false],
    // What an earlier restore can leave recorded: a second restore must still work.
    ["gone", null, null, "origin/master", "gone", false],
    ["release", null, null, "origin/release", "origin/release", false],
    // A recorded ref that is gone takes the configured ones before the default branch.
    ["gone", "release", null, "origin/release", "gone", false],
    ["gone", null, "origin/release", "origin/release", "gone", false],
    ["origin/gone", "missing", "release", "origin/release", "origin/gone", false],
  ])("recreates a lost worktree with recorded base %s, strategy %s and repoRef %s from %s, recording %s, recorded SHA %s (BLO-64470)", async (
    baseRef,
    strategyBaseRef,
    repoRef,
    cutFromRef,
    recordedRef,
    hasRecordedSha,
  ) => {
    const { repoRoot } = await createClonedRepoWithRemote();
    const workspace = await realizeWorktreeForTest(repoRoot, null);
    await runGit(repoRoot, ["worktree", "remove", "-f", "-f", workspace.cwd]);
    await runGit(repoRoot, ["branch", "-D", workspace.branchName!]);
    await runGit(repoRoot, ["switch", "-c", "release"]);
    await runGit(repoRoot, ["commit", "--allow-empty", "-m", "release only"]);
    await runGit(repoRoot, ["push", "origin", "release"]);
    await runGit(repoRoot, ["switch", "master"]);
    await runGit(repoRoot, ["branch", "-D", "release"]);
    const onBaseRefRedetected = vi.fn(async () => undefined);

    const restored = await restoreRecordedBase(repoRoot, workspace, {
      baseRef,
      strategyBaseRef,
      repoRef,
      onBaseRefRedetected,
      metadata: hasRecordedSha ? { baseRefSnapshot: { resolvedSha: "0".repeat(40) } } : undefined,
    });

    const cutFrom = await readGit(workspace.cwd, ["rev-parse", "HEAD"]);
    expect(cutFrom).toBe(await readGit(repoRoot, ["rev-parse", cutFromRef]));
    expect(restored?.baseRefSha).toBe(cutFrom);
    expect(restored?.repoRef).toBe(recordedRef);
    // Stored before the add, so a later failure or the command route keeps the same value.
    if (baseRef === recordedRef) expect(onBaseRefRedetected).not.toHaveBeenCalled();
    else expect(onBaseRefRedetected).toHaveBeenCalledWith(recordedRef, baseRef);
    const gone = [baseRef, repoRef].find((ref) => ref?.endsWith("gone"));
    if (gone) {
      expect(restored?.warnings).toContainEqual(expect.stringContaining(`Base ref "${gone}" does not resolve`));
    }
  });

  it.each(["origin/release", "release"])("does not recreate a recorded %s from another base when its fetch fails", async (baseRef) => {
    const { repoRoot, remotePath } = await createClonedRepoWithRemote();
    const workspace = await realizeWorktreeForTest(repoRoot, null);
    await runGit(repoRoot, ["worktree", "remove", "-f", "-f", workspace.cwd]);
    await runGit(repoRoot, ["branch", "-D", workspace.branchName!]);
    await fs.rename(remotePath, `${remotePath}.offline`);
    const onBaseRefRedetected = vi.fn(async () => undefined);

    await expect(restoreRecordedBase(repoRoot, workspace, { baseRef, onBaseRefRedetected }))
      .rejects.toThrow(`from recorded base ref "${baseRef}"`);

    expect(onBaseRefRedetected).not.toHaveBeenCalled();
    await expect(fs.stat(workspace.cwd)).rejects.toThrow();
  });

  it.each(["provisioning", "recorder", "store"])("keeps a recreated HEAD base consistent when %s fails (BLO-64339)", async (failing) => {
    const { repoRoot } = await createClonedRepoWithRemote();
    const workspace = await realizeWorktreeForTest(repoRoot, null);
    await runGit(repoRoot, ["worktree", "remove", "-f", "-f", workspace.cwd]);
    await runGit(repoRoot, ["branch", "-D", workspace.branchName!]);
    const onBaseRefRedetected = vi.fn(async () => {
      if (failing === "store") throw new Error("store failed");
    });
    // Fails the operation record after git has already created the worktree.
    const recorder = {
      recordOperation: async ({ metadata, run }: { metadata?: { created?: boolean } | null; run: () => Promise<object> }) => {
        const result = await run();
        if (metadata?.created) throw new Error("recorder failed");
        return result;
      },
    } as unknown as WorkspaceOperationRecorder;

    let metadata: Record<string, unknown> | null = null;
    const onBaseShaChanged = vi.fn(async (baseRefSnapshot: { resolvedSha: string }) => {
      metadata = { baseRefSnapshot };
    });

    const ensure = (failure: { recorder: WorkspaceOperationRecorder | null; provisionCommand: string | null }) =>
      ensurePersistedExecutionWorkspaceAvailable({
        base: {
          baseCwd: repoRoot,
          source: "task_session",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: null,
        },
        workspace: {
          id: "execution-workspace-1",
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          cwd: workspace.cwd,
          providerRef: workspace.cwd,
          projectId: "project-1",
          projectWorkspaceId: "workspace-1",
          repoUrl: null,
          baseRef: "HEAD",
          branchName: workspace.branchName,
          metadata,
          config: { provisionCommand: failure.provisionCommand },
        },
        issue: { id: "issue-1", identifier: "PAP-447", title: "Add Worktree Support" },
        agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
        recorder: failure.recorder,
        onBaseRefRedetected,
        onBaseShaChanged,
      });

    await expect(
      ensure({ recorder: failing === "recorder" ? recorder : null, provisionCommand: "exit 1" }),
    ).rejects.toThrow();

    expect(onBaseRefRedetected).toHaveBeenCalledWith("origin/master", "HEAD");
    // A failed store must not leave a worktree behind: a retry would reuse it and never re-detect.
    if (failing === "store") return expect(fs.stat(workspace.cwd)).rejects.toThrow();
    // Stored before the throw: the retry reuses the worktree and reports the recorded SHA (BLO-64822).
    expect(onBaseShaChanged).toHaveBeenCalledWith({
      baseRef: "origin/master",
      resolvedSha: await readGit(workspace.cwd, ["rev-parse", "HEAD"]),
    });
    // The retry reuses the directory, so it has to lock it (BLO-64470).
    await ensure({ recorder: null, provisionCommand: null });
    expect(await readGit(repoRoot, ["worktree", "list", "--porcelain"])).toContain("locked ");
    expect(onBaseShaChanged).toHaveBeenCalledTimes(1);
  });

  // Moves the base ref after its SHA was read and before git takes it, as a concurrent fetch would.
  function fetchDuringWorktreeAdd(repoRoot: string, sha: () => Promise<string>) {
    return {
      recordOperation: async ({ metadata, run }: { metadata?: { created?: boolean } | null; run: () => Promise<object> }) => {
        if (metadata?.created) await runGit(repoRoot, ["update-ref", "refs/remotes/origin/master", await sha()]);
        return run();
      },
    } as unknown as WorkspaceOperationRecorder;
  }

  it.each(["created", "recreated"])("records the commit a %s branch starts at when the base ref moves (BLO-65274)", async (mode) => {
    const { sourceRepo, repoRoot } = await createClonedRepoWithRemote();
    const existing = mode === "recreated" ? await realizeWorktreeForTest(repoRoot, "origin/master") : null;
    if (existing) {
      await runGit(repoRoot, ["worktree", "remove", "-f", "-f", existing.cwd]);
      await runGit(repoRoot, ["branch", "-D", existing.branchName!]);
    }
    await fs.writeFile(path.join(sourceRepo, "moved.txt"), "moved\n", "utf8");
    await runGit(sourceRepo, ["add", "moved.txt"]);
    await runGit(sourceRepo, ["commit", "-m", "Move master"]);
    const moved = await readGit(sourceRepo, ["rev-parse", "HEAD"]);
    // Objects only, so the ref moves when the recorder says.
    await runGit(repoRoot, ["fetch", sourceRepo, "master"]);
    const recorder = fetchDuringWorktreeAdd(repoRoot, async () => moved);
    const onBaseShaChanged = vi.fn(async () => undefined);
    const base = {
      baseCwd: repoRoot,
      source: "project_primary" as const,
      projectId: "project-1",
      workspaceId: "workspace-1",
      repoUrl: null,
      repoRef: "origin/master",
    };
    const agent = { id: "agent-1", name: "Codex Coder", companyId: "company-1" };
    const issue = { id: "issue-1", identifier: "PAP-447", title: "Add Worktree Support" };

    const realized = existing
      ? await ensurePersistedExecutionWorkspaceAvailable({
          base,
          workspace: {
            id: "execution-workspace-1",
            mode: "isolated_workspace",
            strategyType: "git_worktree",
            cwd: existing.cwd,
            providerRef: existing.cwd,
            projectId: "project-1",
            projectWorkspaceId: "workspace-1",
            repoUrl: null,
            baseRef: "origin/master",
            branchName: existing.branchName,
          },
          issue,
          agent,
          recorder,
          onBaseShaChanged,
        })
      : await realizeExecutionWorkspace({
          base,
          config: { workspaceStrategy: { type: "git_worktree", branchTemplate: "{{issue.identifier}}-{{slug}}" } },
          issue,
          agent,
          recorder,
        });

    expect(await readGit(realized!.cwd, ["rev-parse", "HEAD"])).toBe(moved);
    expect(realized!.baseRefSha).toBe(moved);
    if (existing) expect(onBaseShaChanged).toHaveBeenLastCalledWith({ baseRef: "origin/master", resolvedSha: moved });
  });

  it("records the new base when an unstarted worktree is reset on reuse (BLO-65274)", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();
    const workspace = await realizeWorktreeForTest(repoRoot, "origin/master");
    const advanced = await advanceRemoteMaster(sourceRepo, remotePath, "advanced.txt");
    let recordedSha = workspace.baseRefSha;
    const onBaseShaChanged = vi.fn(async (snapshot: { resolvedSha: string }) => {
      recordedSha = snapshot.resolvedSha;
    });
    const restore = () => ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "task_session",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "origin/master",
      },
      workspace: {
        id: "execution-workspace-1",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: workspace.cwd,
        providerRef: workspace.cwd,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "origin/master",
        branchName: workspace.branchName,
        metadata: { baseRefSnapshot: { baseRef: "origin/master", resolvedSha: recordedSha } },
      },
      issue: { id: "issue-1", identifier: "PAP-447", title: "Add Worktree Support" },
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
      onBaseShaChanged,
    });

    // A failed reset records nothing.
    const indexLock = path.resolve(workspace.cwd, await readGit(workspace.cwd, ["rev-parse", "--git-path", "index.lock"]));
    await fs.writeFile(indexLock, "");
    await expect(restore()).rejects.toThrow("index.lock");
    expect(onBaseShaChanged).not.toHaveBeenCalled();
    await fs.rm(indexLock);

    // A failed store after the reset is retried by the next restore.
    onBaseShaChanged.mockRejectedValueOnce(new Error("store failed"));
    await expect(restore()).rejects.toThrow("store failed");

    await restore();

    expect(onBaseShaChanged).toHaveBeenLastCalledWith({ baseRef: "origin/master", resolvedSha: advanced });
    expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(advanced);
    // Already at the base: nothing to record.
    await restore();
    expect(onBaseShaChanged).toHaveBeenCalledTimes(2);
  });

  it("labels a clone reached through a symlink with its real path (BLO-64231)", async () => {
    const { repoRoot, remotePath } = await createClonedRepoWithRemote();
    const link = path.join(await makeTempDir("paperclip-worktree-link-"), "clone");
    await fs.symlink(repoRoot, link);
    await fs.rm(remotePath, { recursive: true, force: true });

    await realizeWorktreeForTest(link, "origin/master");

    expect(await baseRefRefreshFailures(await fs.realpath(repoRoot))).toBe(1);
  });

  it.each([null, "master"])("counts a failed fetch when a lost worktree is recreated with repoRef %s (BLO-64231)", async (repoRef) => {
    const { repoRoot, remotePath } = await createClonedRepoWithRemote();
    const workspace = await realizeWorktreeForTest(repoRoot, null);
    await runGit(repoRoot, ["worktree", "remove", "-f", "-f", workspace.cwd]);
    await runGit(repoRoot, ["branch", "-D", workspace.branchName!]);
    await fs.rm(remotePath, { recursive: true, force: true });

    await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "task_session",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef,
      },
      workspace: {
        id: "execution-workspace-1",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: workspace.cwd,
        providerRef: workspace.cwd,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: null,
        branchName: workspace.branchName,
      },
      issue: { id: "issue-1", identifier: "PAP-447", title: "Add Worktree Support" },
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    });

    expect(await baseRefRefreshFailures(await fs.realpath(repoRoot))).toBe(1);
  });

  it("labels a failed fetch from a linked worktree with its owner clone (BLO-64231)", async () => {
    const { repoRoot, remotePath } = await createClonedRepoWithRemote();
    const workspace = await realizeWorktreeForTest(repoRoot, "origin/master");
    await fs.rm(remotePath, { recursive: true, force: true });

    await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: workspace.cwd,
        source: "task_session",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "origin/master",
      },
      workspace: {
        id: "execution-workspace-1",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: workspace.cwd,
        providerRef: workspace.cwd,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "origin/master",
        branchName: workspace.branchName,
      },
      issue: { id: "issue-1", identifier: "PAP-447", title: "Add Worktree Support" },
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    });

    expect(await baseRefRefreshFailures(await fs.realpath(repoRoot))).toBe(1);
  });

  it("counts one outage once when the base ref is detected (BLO-64231)", async () => {
    const { repoRoot, remotePath } = await createClonedRepoWithRemote();
    await fs.rm(remotePath, { recursive: true, force: true });

    await realizeWorktreeForTest(repoRoot, "HEAD");

    expect(await baseRefRefreshFailures(await fs.realpath(repoRoot))).toBe(1);
  });

  it("defaults new git worktrees to freshly fetched origin/master", async () => {
    const sourceRepo = await createTempRepo("master");
    const remoteDir = await makeTempDir("paperclip-worktree-remote-");
    const remotePath = path.join(remoteDir, "paperclip.git");
    await execFileAsync("git", ["clone", "--bare", sourceRepo, remotePath]);

    const cloneRoot = await makeTempDir("paperclip-worktree-clone-");
    const repoRoot = path.join(cloneRoot, "paperclip");
    await execFileAsync("git", ["clone", remotePath, repoRoot]);
    await runGit(repoRoot, ["config", "user.email", "paperclip@example.com"]);
    await runGit(repoRoot, ["config", "user.name", "Paperclip Test"]);

    await fs.writeFile(path.join(sourceRepo, "auth-fix.txt"), "cookie fix\n", "utf8");
    await runGit(sourceRepo, ["add", "auth-fix.txt"]);
    await runGit(sourceRepo, ["commit", "-m", "Add auth fix"]);
    await runGit(sourceRepo, ["push", remotePath, "master"]);
    const expectedRemoteHead = await readGit(sourceRepo, ["rev-parse", "master"]);
    expect(await readGit(repoRoot, ["rev-parse", "origin/master"])).not.toBe(expectedRemoteHead);

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: null,
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(workspace.baseRefSha).toBe(expectedRemoteHead);
    expect(await readGit(repoRoot, ["rev-parse", "origin/master"])).toBe(expectedRemoteHead);
    expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(expectedRemoteHead);
  });

  it("creates and reuses a git worktree for an issue-scoped branch", async () => {
    const repoRoot = await createTempRepo();

    const first = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(first.strategy).toBe("git_worktree");
    expect(first.created).toBe(true);
    expect(first.branchName).toBe("PAP-447-add-worktree-support");
    expect(first.cwd).toContain(path.join(".paperclip", "worktrees"));
    await expect(fs.stat(path.join(first.cwd, ".git"))).resolves.toBeTruthy();

    const second = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(second.created).toBe(false);
    expect(second.cwd).toBe(first.cwd);
    expect(second.branchName).toBe(first.branchName);
  });

  it("warns when reusing a git worktree whose base ref has advanced", async () => {
    const repoRoot = await createTempRepo();

    const initial = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "main",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });
    expect(initial.baseRefSha).toMatch(/^[0-9a-f]{40}$/);

    await fs.writeFile(path.join(repoRoot, "server-auth-fix.txt"), "cookie fix\n", "utf8");
    await runGit(repoRoot, ["add", "server-auth-fix.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add auth runtime fix"]);

    const reused = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "main",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(reused.created).toBe(false);
    expect(reused.cwd).toBe(initial.cwd);
    expect(reused.warnings).toEqual([
      expect.stringContaining("is behind main by 1 commit"),
    ]);
  });

  // BLO-31281: write-time validation only guards NEW config, so the render-time
  // warning is the only thing that surfaces a template persisted BEFORE that
  // validation existed — i.e. the 36-worktree case this ticket was filed for.
  // Both return shapes are asserted separately: they compose their warning
  // lists at different call sites, so one test could pass while the other path
  // silently dropped the warning, which is the exact failure mode of the bug.
  it("warns on both the create and reuse paths when branchTemplate cannot render", async () => {
    const repoRoot = await createTempRepo();
    // The production value from the ticket: single braces are never substituted
    // AND `issueNumber` is not a known key, so this trips both problems.
    const realizeWithBadTemplate = () => realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "blo-{issueNumber}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    const created = await realizeWithBadTemplate();
    expect(created.created).toBe(true);
    expect(created.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("never substituted"),
    ]));

    // Warn, do NOT repair: the identifier prefix still lands, and the literal
    // token survives into the branch name exactly as observed in production.
    expect(created.branchName).toBe("PAP-447-blo-issueNumber");

    const reused = await realizeWithBadTemplate();
    expect(reused.created).toBe(false);
    expect(reused.cwd).toBe(created.cwd);
    expect(reused.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("never substituted"),
    ]));
  });

  it("adds no branchTemplate warning when the template renders cleanly", async () => {
    // Control for the test above: proves the warning is driven by the template
    // being unrenderable, not merely by having reached the worktree path.
    const repoRoot = await createTempRepo();
    const realized = await realizeWorktreeForTest(repoRoot, "HEAD");

    expect(realized.branchName).toBe("PAP-447-add-worktree-support");
    expect(
      realized.warnings.filter((warning) => warning.includes("branchTemplate")),
    ).toEqual([]);
  });

  it("stamps the agent git identity on the default project_primary strategy, which has no worktree funnel", async () => {
    // BLO-23894 gap found while finishing the change: `project_primary` is the
    // DEFAULT strategy (asString(rawStrategy.type, "project_primary")) and it
    // returns the base checkout directly, so it never reaches
    // provisionExecutionWorktree. Stamping only the git_worktree paths would have
    // left the most common configuration exhibiting the original defect.
    const repoRoot = await createTempRepo();
    await runGit(repoRoot, [
      "config", "--local", "user.email",
      "290875700+allyblockcast[bot]@users.noreply.github.com",
    ]);

    const realized = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {},
      issue: { id: "issue-1", identifier: "PAP-447", title: "Add Worktree Support" },
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    });

    expect(realized.strategy).toBe("project_primary");
    expect(realized.cwd).toBe(repoRoot);
    await expect(readGit(repoRoot, ["config", "--local", "--get", "user.email"]))
      .resolves.toBe("codex-coder@paperclip.blockcast.net");
    await expect(readGit(repoRoot, ["config", "--local", "--get", "user.name"]))
      .resolves.toBe("Codex Coder");
  });

  it("keeps linked-worktree config shared and relies on the run identity env", async () => {
    // Linked worktrees resolve `git config --local` through the common repo
    // config. The run-level GIT_* environment is therefore the authority for
    // attribution; provisioning must not rewrite the shared config.
    //
    // The repo is App-stamped first to model the real starting population: the
    // sweep found 11 checkouts carrying the shared App identity. `createTempRepo`
    // otherwise seeds `paperclip@example.com`, a developer-shaped address that
    // provisioning deliberately refuses to overwrite (see the companion test
    // below), so leaving the fixture as-is would assert the wrong policy.
    const repoRoot = await createTempRepo();
    await runGit(repoRoot, [
      "config", "--local", "user.email",
      "290875700+allyblockcast[bot]@users.noreply.github.com",
    ]);

    const created = await realizeWorktreeForTest(repoRoot, "HEAD");
    await expect(readGit(created.cwd, ["config", "--local", "--get", "user.email"]))
      .resolves.toBe("290875700+allyblockcast[bot]@users.noreply.github.com");
    await expect(readGit(created.cwd, ["config", "--local", "--get", "user.name"]))
      .resolves.toBe("Paperclip Test");
    expect(created.warnings).not.toEqual(
      expect.arrayContaining([expect.stringContaining("per-agent git author identity")]),
    );

    await runGit(created.cwd, [
      "config", "--local", "user.email",
      "290875700+allyblockcast[bot]@users.noreply.github.com",
    ]);

    const reusedWorktree = await realizeWorktreeForTest(repoRoot, "HEAD");
    expect(reusedWorktree.created).toBe(false);
    expect(reusedWorktree.cwd).toBe(created.cwd);
    await expect(readGit(reusedWorktree.cwd, ["config", "--local", "--get", "user.email"]))
      .resolves.toBe("290875700+allyblockcast[bot]@users.noreply.github.com");
  });

  it("leaves a developer's own git identity alone when realizing a worktree in their repo", async () => {
    // The counterweight to the test above, and the reason provisioning only
    // rewrites addresses paperclip owns (unset, either App form, or its own
    // @paperclip.blockcast.net namespace).
    //
    // `git config --local` inside a *linked worktree* does not write anything
    // worktree-private: it resolves through the gitdir pointer to the shared
    // config in the common dir, i.e. the parent repository's `.git/config`.
    // Stamping unconditionally would therefore rewrite `user.email` for the
    // whole repository the worktree was cut from -- for a self-hosted paperclip
    // pointed at a developer's checkout, that is a worse bug than the
    // misattribution being fixed.
    const repoRoot = await createTempRepo();

    const created = await realizeWorktreeForTest(repoRoot, "HEAD");

    // Untouched in the worktree and, equivalently, in the repo it shares config
    // with -- asserted separately because those being the same file is exactly
    // the hazard under test.
    await expect(readGit(created.cwd, ["config", "--local", "--get", "user.email"]))
      .resolves.toBe("paperclip@example.com");
    await expect(readGit(repoRoot, ["config", "--local", "--get", "user.email"]))
      .resolves.toBe("paperclip@example.com");
    // Skipping is a deliberate policy outcome, not a failure: no warning.
    expect(created.warnings).not.toEqual(
      expect.arrayContaining([expect.stringContaining("per-agent git author identity")]),
    );
  });

  it("bases a fresh worktree on origin/master even when local master has unpushed commits", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    const originHead = await readGit(repoRoot, ["rev-parse", "origin/master"]);

    await fs.writeFile(path.join(repoRoot, "unpushed.txt"), "local only\n", "utf8");
    await runGit(repoRoot, ["add", "unpushed.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Unpushed local work"]);
    const localHead = await readGit(repoRoot, ["rev-parse", "master"]);
    expect(localHead).not.toBe(originHead);

    const workspace = await realizeWorktreeForTest(repoRoot, null);

    expect(workspace.baseRefSha).toBe(originHead);
    expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(originHead);
  });

  it("maps a configured local branch base ref to origin/<branch> for fresh worktrees", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    const originHead = await readGit(repoRoot, ["rev-parse", "origin/master"]);

    await fs.writeFile(path.join(repoRoot, "unpushed.txt"), "local only\n", "utf8");
    await runGit(repoRoot, ["add", "unpushed.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Unpushed local work"]);
    const localHead = await readGit(repoRoot, ["rev-parse", "master"]);
    expect(localHead).not.toBe(originHead);

    const workspace = await realizeWorktreeForTest(repoRoot, "master");

    expect(workspace.repoRef).toBe("origin/master");
    expect(workspace.baseRefSha).toBe(originHead);
    expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(originHead);
  });

  describe("project-wide base ref vs a secondary workspace with a different default branch (BLO-48207)", () => {
    async function createClonedMainRepo() {
      const sourceRepo = await createTempRepo("main");
      // `git init` may have created master; the real hindsight repo has none.
      await execFileAsync("git", ["branch", "-D", "master"], { cwd: sourceRepo }).catch(() => undefined);
      const remotePath = path.join(await makeTempDir("paperclip-worktree-remote-"), "hindsight.git");
      await execFileAsync("git", ["clone", "--bare", sourceRepo, remotePath]);
      const repoRoot = path.join(await makeTempDir("paperclip-worktree-clone-"), "hindsight");
      await execFileAsync("git", ["clone", remotePath, repoRoot]);
      return repoRoot;
    }

    function realizeWithProjectBaseRef(repoRoot: string, workspaceRepoRef: string | null, identifier: string) {
      return realizeExecutionWorkspace({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-hindsight",
          repoUrl: null,
          repoRef: workspaceRepoRef,
        },
        config: {
          workspaceStrategy: { type: "git_worktree", baseRef: "origin/master" },
        },
        issue: { id: `issue-${identifier}`, identifier, title: "Hindsight soak" },
        agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
      });
    }

    it("bases each workspace's worktree on a ref that exists in its own repo", async () => {
      // Primary workspace: the project-wide origin/master resolves and is used.
      const { repoRoot: primaryRoot } = await createClonedRepoWithRemote();
      const primary = await realizeWithProjectBaseRef(primaryRoot, "master", "PAP-1");
      expect(primary.repoRef).toBe("origin/master");

      // Secondary workspace defaults to `main` and has no master branch at all.
      const secondaryRoot = await createClonedMainRepo();
      await expect(readGit(secondaryRoot, ["rev-parse", "--verify", "origin/master"])).rejects.toThrow();
      const originMain = await readGit(secondaryRoot, ["rev-parse", "origin/main"]);
      const secondary = await realizeWithProjectBaseRef(secondaryRoot, "main", "PAP-2");
      expect(secondary.repoRef).toBe("origin/main");
      expect(await readGit(secondary.cwd, ["rev-parse", "HEAD"])).toBe(originMain);
      expect(secondary.warnings).toEqual(
        expect.arrayContaining([expect.stringContaining('using the workspace ref "origin/main"')]),
      );
    });

    it("raises a typed, non-retryable error when no candidate base ref resolves", async () => {
      const secondaryRoot = await createClonedMainRepo();
      await expect(realizeWithProjectBaseRef(secondaryRoot, "develop", "PAP-3"))
        .rejects.toBeInstanceOf(WorkspaceBaseRefUnresolvableError);
    });
  });

  it("fast-forwards an unstarted reused worktree to the advanced origin/master", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();

    const initial = await realizeWorktreeForTest(repoRoot, null);
    const initialHead = await readGit(initial.cwd, ["rev-parse", "HEAD"]);

    const advancedHead = await advanceRemoteMaster(sourceRepo, remotePath, "auth-fix.txt");
    expect(advancedHead).not.toBe(initialHead);

    const reused = await realizeWorktreeForTest(repoRoot, null);

    expect(reused.created).toBe(false);
    expect(reused.cwd).toBe(initial.cwd);
    expect(await readGit(reused.cwd, ["rev-parse", "HEAD"])).toBe(advancedHead);
    expect(reused.baseRefSha).toBe(advancedHead);
    expect(reused.warnings).toEqual([]);
  });

  it("does not reset a reused worktree that already has task commits", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();

    const initial = await realizeWorktreeForTest(repoRoot, null);
    await fs.writeFile(path.join(initial.cwd, "task-work.txt"), "in progress\n", "utf8");
    await runGit(initial.cwd, ["add", "task-work.txt"]);
    await runGit(initial.cwd, ["commit", "-m", "Task work in progress"]);
    const taskHead = await readGit(initial.cwd, ["rev-parse", "HEAD"]);

    await advanceRemoteMaster(sourceRepo, remotePath, "auth-fix.txt");

    const reused = await realizeWorktreeForTest(repoRoot, null);

    expect(reused.created).toBe(false);
    expect(await readGit(reused.cwd, ["rev-parse", "HEAD"])).toBe(taskHead);
    expect(reused.warnings).toEqual([
      expect.stringContaining("is behind origin/master by 1 commit"),
    ]);
  });

  it("does not reset a reused worktree with untracked changes", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();

    const initial = await realizeWorktreeForTest(repoRoot, null);
    const initialHead = await readGit(initial.cwd, ["rev-parse", "HEAD"]);
    await fs.writeFile(path.join(initial.cwd, "scratch.txt"), "uncommitted scratch\n", "utf8");

    await advanceRemoteMaster(sourceRepo, remotePath, "auth-fix.txt");

    const reused = await realizeWorktreeForTest(repoRoot, null);

    expect(reused.created).toBe(false);
    expect(await readGit(reused.cwd, ["rev-parse", "HEAD"])).toBe(initialHead);
    await expect(fs.readFile(path.join(reused.cwd, "scratch.txt"), "utf8")).resolves.toBe(
      "uncommitted scratch\n",
    );
    expect(reused.warnings).toEqual([
      expect.stringContaining("is behind origin/master by 1 commit"),
    ]);
  });

  it("does not reset a reused worktree with untracked changes when status.showUntrackedFiles=no", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();

    const initial = await realizeWorktreeForTest(repoRoot, null);
    const initialHead = await readGit(initial.cwd, ["rev-parse", "HEAD"]);
    // Without `--untracked-files=all`, this config hides untracked files from
    // `git status --porcelain`, which would let the clean-tree guard pass and a
    // `reset --hard` destroy the scratch file below.
    await readGit(initial.cwd, ["config", "status.showUntrackedFiles", "no"]);
    await fs.writeFile(path.join(initial.cwd, "scratch.txt"), "uncommitted scratch\n", "utf8");

    await advanceRemoteMaster(sourceRepo, remotePath, "auth-fix.txt");

    const reused = await realizeWorktreeForTest(repoRoot, null);

    expect(reused.created).toBe(false);
    expect(await readGit(reused.cwd, ["rev-parse", "HEAD"])).toBe(initialHead);
    await expect(fs.readFile(path.join(reused.cwd, "scratch.txt"), "utf8")).resolves.toBe(
      "uncommitted scratch\n",
    );
    expect(reused.warnings).toEqual([
      expect.stringContaining("is behind origin/master by 1 commit"),
    ]);
  });

  it("rejects reusing an empty directory that only looks like a worktree because it sits inside the repo", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-447-add-worktree-support";
    const poisonedPath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(poisonedPath, { recursive: true });

    await expect(
      realizeExecutionWorkspace({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: "HEAD",
        },
        config: {
          workspaceStrategy: {
            type: "git_worktree",
            branchTemplate: "{{issue.identifier}}-{{slug}}",
          },
        },
        issue: {
          id: "issue-1",
          identifier: "PAP-447",
          title: "Add Worktree Support",
        },
        agent: {
          id: "agent-1",
          name: "Codex Coder",
          companyId: "company-1",
        },
      }),
    ).rejects.toThrow(/not a reusable git worktree \(path is not registered in `git worktree list`\)\./);
  });

  it("reuses the current linked worktree instead of nesting another worktree inside it", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-1355-worktree-reuse";
    const currentWorktree = path.join(repoRoot, ".paperclip", "worktrees", branchName);

    await fs.mkdir(path.dirname(currentWorktree), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, currentWorktree, "HEAD"], { cwd: repoRoot });

    const realized = await realizeExecutionWorkspace({
      base: {
        baseCwd: currentWorktree,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-1355",
        title: "worktree reuse",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    const expectedWorktreePath = await fs.realpath(currentWorktree);
    expect(realized.created).toBe(false);
    await expect(fs.realpath(realized.cwd)).resolves.toBe(expectedWorktreePath);
    await expect(fs.realpath(realized.worktreePath ?? "")).resolves.toBe(expectedWorktreePath);
  });

  it("repairs a clean linked worktree whose branch drifted from the expected issue branch", async () => {
    const repoRoot = await createTempRepo();
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    const initial = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await runGit(initial.cwd, ["checkout", "-b", "unexpected-branch"]);

    const repaired = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    expect(repaired.created).toBe(false);
    expect(repaired.cwd).toBe(initial.cwd);
    await expect(readGit(initial.cwd, ["branch", "--show-current"])).resolves.toBe("PAP-447-add-worktree-support");
    expect(operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          phase: "worktree_prepare",
          command: "git checkout PAP-447-add-worktree-support",
          metadata: expect.objectContaining({
            branchIncoherenceRepair: true,
            expectedBranchName: "PAP-447-add-worktree-support",
            actualBranchName: "unexpected-branch",
            sourceIssueId: "issue-1",
            fingerprint: expect.stringMatching(/^workspace_incoherence:v1:sha256:/),
          }),
        }),
      ]),
    );
  });

  it("creates worktrees only below the worktree directories, whatever config or a link says", async () => {
    const realize = async (repoRoot: string, strategy: Record<string, unknown>) =>
      realizeExecutionWorkspace({
        base: { baseCwd: repoRoot, source: "project_primary", projectId: "project-1", workspaceId: "workspace-1", repoUrl: null, repoRef: "HEAD" },
        config: { workspaceStrategy: { type: "git_worktree", ...strategy } },
        issue: { id: "issue-1", identifier: "PAP-1", title: "contained" },
        agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
      });
    const elsewhere = await makeTempDir("paperclip-elsewhere-");
    const instanceHome = await makeTempDir("paperclip-instance-");
    for (const worktreeParentDir of [elsewhere, "../sibling", ".git", "src", "."]) {
      const repoRoot = await createTempRepo();
      await expect(realize(repoRoot, { worktreeParentDir }), worktreeParentDir).rejects.toThrow("outside the worktree directories");
      expect(existsSync(path.resolve(repoRoot, "../sibling"))).toBe(false);
    }
    const byTemplate = await createTempRepo();
    await expect(realize(byTemplate, { branchTemplate: "a/../../../../{{issue.identifier}}" })).rejects.toThrow("outside the worktree directories");
    await expect(realize(byTemplate, { baseRef: "--detach" })).rejects.toThrow('Base ref "--detach"');

    // Links in the checkout are resolved.
    for (const [link, target] of [[".paperclip", elsewhere], [".paperclip/worktrees", elsewhere], [".paperclip/worktrees", path.join(elsewhere, "gone")]] as const) {
      const linked = await createTempRepo();
      await fs.mkdir(path.dirname(path.join(linked, link)), { recursive: true });
      await fs.symlink(target, path.join(linked, link));
      await expect(realize(linked, {}), `${link} -> ${target}`).rejects.toThrow("outside the worktree directories");
    }
    expect(await fs.readdir(elsewhere)).toEqual([]);

    // Another run creates the folder between two looks at it.
    const shared = await createTempRepo();
    const realpath = fs.realpath;
    const missed = vi.spyOn(fs, "realpath").mockImplementation((async (target: string) => {
      if (target !== path.join(shared, ".paperclip")) return realpath(target);
      missed.mockRestore();
      await fs.mkdir(target);
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }) as typeof fs.realpath);
    expect((await realize(shared, {})).created).toBe(true);

    // Recreating a recorded worktree whose directory is gone.
    const repoRoot = await createTempRepo();
    await expect(ensurePersistedExecutionWorkspaceAvailable({
      base: { baseCwd: repoRoot, source: "project_primary", projectId: "project-1", workspaceId: "workspace-1", repoUrl: null, repoRef: "HEAD" },
      workspace: {
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: path.join(elsewhere, "recorded"),
        providerRef: path.join(elsewhere, "recorded"),
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: "PAP-1-recorded",
      },
      issue: null,
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    })).rejects.toThrow("outside the worktree directories");
    expect(await fs.readdir(elsewhere)).toEqual([]);

    process.env.PAPERCLIP_HOME = instanceHome;
    process.env.PAPERCLIP_INSTANCE_ID = "test";
    const parent = path.join(instanceHome, "instances", "test", "worktrees", "project-1");
    for (const worktreeParentDir of [parent, ".paperclip/worktrees/nested"]) {
      const realized = await realize(await createTempRepo(), { worktreeParentDir });
      expect(realized.created).toBe(true);
      expect(realized.cwd).toContain(path.basename(worktreeParentDir));
    }
  }, 60_000);

  it("checks the location again just before git creates the worktree", async () => {
    const elsewhere = await makeTempDir("paperclip-elsewhere-");
    const repoRoot = await createTempRepo();
    const parent = path.join(repoRoot, ".paperclip", "worktrees");
    const swapAfterMkdir = async (create: () => Promise<unknown>) => {
      const mkdir = fs.mkdir;
      const spy = vi.spyOn(fs, "mkdir").mockImplementationOnce(async (...args) => {
        const made = await mkdir(...args);
        await fs.rm(parent, { recursive: true });
        await fs.symlink(elsewhere, parent);
        return made;
      });
      try {
        await expect(create()).rejects.toThrow("outside the worktree directories");
        expect(spy).toHaveBeenCalled();
        expect(await fs.readdir(elsewhere)).toEqual([]);
      } finally {
        spy.mockRestore();
        await fs.rm(parent);
      }
    };
    const base = { baseCwd: repoRoot, source: "project_primary" as const, projectId: "project-1", workspaceId: "workspace-1", repoUrl: null, repoRef: "HEAD" };
    const agent = { id: "agent-1", name: "Codex Coder", companyId: "company-1" };
    await swapAfterMkdir(() => realizeExecutionWorkspace({
      base,
      config: { workspaceStrategy: { type: "git_worktree" } },
      issue: { id: "issue-1", identifier: "PAP-1", title: "swapped" },
      agent,
    }));
    await swapAfterMkdir(() => ensurePersistedExecutionWorkspaceAvailable({
      base,
      workspace: {
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: path.join(parent, "PAP-1-recorded"),
        providerRef: path.join(parent, "PAP-1-recorded"),
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: "PAP-1-recorded",
      },
      issue: null,
      agent,
    }));
  }, 60_000);

  it("reuses an already checked out branch from git worktree metadata even when the target path differs", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-1355-worktree-reuse";
    const existingWorktree = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    await fs.mkdir(path.dirname(existingWorktree), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, existingWorktree, "HEAD"], { cwd: repoRoot });

    const realized = await realizeExecutionWorkspace({
      base: {
        baseCwd: existingWorktree,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          worktreeParentDir: ".paperclip/worktrees/other",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-1355",
        title: "worktree reuse",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    const expectedWorktreePath = await fs.realpath(existingWorktree);
    expect(realized.created).toBe(false);
    await expect(fs.realpath(realized.cwd)).resolves.toBe(expectedWorktreePath);
    expect(operations).toHaveLength(1);
    expect(operations[0]?.phase).toBe("worktree_prepare");
    expect(operations[0]?.command).toBeNull();
    expect(operations[0]?.metadata).toMatchObject({
      branchName,
      created: false,
      reused: true,
      worktreePath: expectedWorktreePath,
    });
  });

  it("slugifies unsafe issue titles for branch names and worktree folders", async () => {
    const repoRoot = await createTempRepo();

    const realized = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-unsafe",
        identifier: "PAP-991",
        title: "there should be a setting for the allowance of thumbs up / thumbs down data; `rm -rf`",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(realized.branchName).toBe(
      "PAP-991-there-should-be-a-setting-for-the-allowance-of-thumbs-up-thumbs-down-data-rm-rf",
    );
    expect(realized.branchName?.includes("/")).toBe(false);
    expect(path.basename(realized.cwd)).toBe(realized.branchName);
  });

  it("preserves intentional slashes and dots from the branch template", async () => {
    const repoRoot = await createTempRepo();

    const realized = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "release/{{issue.identifier}}.{{slug}}",
        },
      },
      issue: {
        id: "issue-template-safe",
        identifier: "PAP-992",
        title: "Hotfix / April.1",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(realized.branchName).toBe("release/PAP-992.hotfix-april-1");
    expect(path.basename(realized.cwd)).toBe("PAP-992.hotfix-april-1");
  });

  it("runs a configured provision command inside the derived worktree", async () => {
    const repoRoot = await createTempRepo();
    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "scripts", "provision.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "printf '%s\\n' \"$PAPERCLIP_WORKSPACE_BRANCH\" > .paperclip-provision-branch",
        "printf '%s\\n' \"$PAPERCLIP_WORKSPACE_BASE_CWD\" > .paperclip-provision-base",
        "printf '%s\\n' \"$PAPERCLIP_WORKSPACE_CREATED\" > .paperclip-provision-created",
      ].join("\n"),
      "utf8",
    );
    await runGit(repoRoot, ["add", "scripts/provision.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add worktree provision script"]);

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/provision.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-448",
        title: "Run provision command",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await expect(fs.readFile(path.join(workspace.cwd, ".paperclip-provision-branch"), "utf8")).resolves.toBe(
      "PAP-448-run-provision-command\n",
    );
    await expect(fs.readFile(path.join(workspace.cwd, ".paperclip-provision-base"), "utf8")).resolves.toBe(
      `${repoRoot}\n`,
    );
    await expect(fs.readFile(path.join(workspace.cwd, ".paperclip-provision-created"), "utf8")).resolves.toBe(
      "true\n",
    );

    const reused = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/provision.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-448",
        title: "Run provision command",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await expect(fs.readFile(path.join(reused.cwd, ".paperclip-provision-created"), "utf8")).resolves.toBe("false\n");
  });

  it("uses the latest repo-managed provision script when reusing an existing worktree", async () => {
    const repoRoot = await createTempRepo();
    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "scripts", "provision.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "printf 'v1\\n' > .paperclip-provision-version",
      ].join("\n"),
      "utf8",
    );
    await runGit(repoRoot, ["add", "scripts/provision.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add initial provision script"]);

    const initial = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/provision.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-449",
        title: "Reuse latest provision script",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await expect(fs.readFile(path.join(initial.cwd, ".paperclip-provision-version"), "utf8")).resolves.toBe("v1\n");

    await fs.writeFile(
      path.join(repoRoot, "scripts", "provision.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "printf 'v2\\n' > .paperclip-provision-version",
      ].join("\n"),
      "utf8",
    );
    await runGit(repoRoot, ["add", "scripts/provision.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Update provision script"]);

    await expect(fs.readFile(path.join(initial.cwd, "scripts", "provision.sh"), "utf8")).resolves.toContain("v1");

    const reused = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/provision.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-449",
        title: "Reuse latest provision script",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await expect(fs.readFile(path.join(reused.cwd, ".paperclip-provision-version"), "utf8")).resolves.toBe("v2\n");
  }, 120_000);

  it("writes an isolated repo-local Paperclip config and worktree branding when provisioning", async () => {
    const repoRoot = await createTempRepo();
    const previousCwd = process.cwd();
    const previousPath = process.env.PATH;
    const paperclipHome = await makeTempDir("paperclip-worktree-home-");
    const isolatedWorktreeHome = await makeTempDir("paperclip-worktrees-");
    const isolatedBin = await makeTempDir("paperclip-worktree-bin-");
    const instanceId = "worktree-base";
    const sharedConfigDir = path.join(paperclipHome, "instances", instanceId);
    const sharedConfigPath = path.join(sharedConfigDir, "config.json");
    const sharedEnvPath = path.join(sharedConfigDir, ".env");

    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = instanceId;
    process.env.PAPERCLIP_WORKTREES_DIR = isolatedWorktreeHome;
    // Keep this server-side fixture on provision-worktree.sh's config writer path;
    // CLI/database seeding is covered by the CLI worktree tests.
    await fs.symlink(process.execPath, path.join(isolatedBin, "node"));
    process.env.PATH = `${isolatedBin}${path.delimiter}/usr/bin${path.delimiter}/bin`;

    await fs.mkdir(sharedConfigDir, { recursive: true });
    await fs.writeFile(
      sharedConfigPath,
      JSON.stringify(
        {
          $meta: {
            version: 1,
            updatedAt: "2026-03-26T00:00:00.000Z",
            source: "doctor",
          },
          database: {
            mode: "embedded-postgres",
            embeddedPostgresDataDir: path.join(sharedConfigDir, "db"),
            embeddedPostgresPort: 54329,
            backup: {
              enabled: true,
              intervalMinutes: 60,
              retentionDays: 30,
              dir: path.join(sharedConfigDir, "backups"),
            },
          },
          logging: {
            mode: "file",
            logDir: path.join(sharedConfigDir, "logs"),
          },
          server: {
            deploymentMode: "local_trusted",
            exposure: "private",
            host: "127.0.0.1",
            port: 3100,
            allowedHostnames: [],
            serveUi: true,
          },
          auth: {
            baseUrlMode: "auto",
            disableSignUp: false,
          },
          storage: {
            provider: "local_disk",
            localDisk: {
              baseDir: path.join(sharedConfigDir, "storage"),
            },
            s3: {
              bucket: "paperclip",
              region: "us-east-1",
              prefix: "",
              forcePathStyle: false,
            },
          },
          secrets: {
            provider: "local_encrypted",
            strictMode: false,
            localEncrypted: {
              keyFilePath: path.join(sharedConfigDir, "master.key"),
            },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    await fs.writeFile(sharedEnvPath, 'DATABASE_URL="postgres://worktree:test@db.example.com:6543/paperclip"\n', "utf8");

    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.copyFile(
      fileURLToPath(new URL("../../../scripts/provision-worktree.sh", import.meta.url)),
      path.join(repoRoot, "scripts", "provision-worktree.sh"),
    );
    await runGit(repoRoot, ["add", "scripts/provision-worktree.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add worktree provision script"]);

    try {
      const workspaceInput = {
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: "HEAD",
        },
        config: {
          workspaceStrategy: {
            type: "git_worktree",
            branchTemplate: "{{issue.identifier}}-{{slug}}",
            provisionCommand: "bash ./scripts/provision-worktree.sh",
          },
        },
        issue: {
          id: "issue-1",
          identifier: "PAP-885",
          title: "Show worktree banner",
        },
        agent: {
          id: "agent-1",
          name: "Codex Coder",
          companyId: "company-1",
        },
      } satisfies Parameters<typeof realizeExecutionWorkspace>[0];
      const workspace = await realizeExecutionWorkspace(workspaceInput);

      const configPath = path.join(workspace.cwd, ".paperclip", "config.json");
      const envPath = path.join(workspace.cwd, ".paperclip", ".env");
      const envContents = await fs.readFile(envPath, "utf8");
      const configContents = JSON.parse(await fs.readFile(configPath, "utf8"));
      const configStats = await fs.lstat(configPath);
      const expectedInstanceId = "pap-885-show-worktree-banner";
      const expectedInstanceRoot = path.join(
        isolatedWorktreeHome,
        "instances",
        expectedInstanceId,
      );

      expect(configStats.isSymbolicLink()).toBe(false);
      expect(configContents.database.embeddedPostgresDataDir).toBe(path.join(expectedInstanceRoot, "db"));
      expect(configContents.database.embeddedPostgresDataDir).not.toBe(path.join(sharedConfigDir, "db"));
      expect(configContents.server.port).not.toBe(3100);
      expect(configContents.secrets.localEncrypted.keyFilePath).toBe(
        path.join(expectedInstanceRoot, "secrets", "master.key"),
      );
      expect(envContents).not.toContain("DATABASE_URL=");
      const envVars = parseEnvContents(envContents);
      expect(envVars.PAPERCLIP_HOME).toBe(isolatedWorktreeHome);
      expect(envVars.PAPERCLIP_INSTANCE_ID).toBe(expectedInstanceId);
      expect(await fs.realpath(envVars.PAPERCLIP_CONFIG!)).toBe(await fs.realpath(configPath));
      expect(envVars.PAPERCLIP_IN_WORKTREE).toBe("true");
      expect(envVars.PAPERCLIP_WORKTREE_NAME).toBe("PAP-885-show-worktree-banner");

      process.chdir(workspace.cwd);
      expect(resolvePaperclipConfigPath()).toBe(configPath);

      const preservedPort = 39999;
      await fs.writeFile(
        configPath,
        JSON.stringify(
          {
            ...configContents,
            server: {
              ...configContents.server,
              port: preservedPort,
            },
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      await fs.writeFile(envPath, `${envContents}PAPERCLIP_WORKTREE_COLOR="#112233"\n`, "utf8");

      const reusedWorkspace = await realizeExecutionWorkspace(workspaceInput);
      const reusedConfigContents = JSON.parse(await fs.readFile(configPath, "utf8"));
      const reusedEnvContents = await fs.readFile(envPath, "utf8");

      expect(reusedWorkspace.cwd).toBe(workspace.cwd);
      expect(reusedWorkspace.created).toBe(false);
      expect(reusedConfigContents.server.port).toBe(preservedPort);
      expect(reusedConfigContents.database.embeddedPostgresDataDir).toBe(path.join(expectedInstanceRoot, "db"));
      expect(reusedEnvContents).toContain('PAPERCLIP_WORKTREE_COLOR="#112233"');
    } finally {
      process.chdir(previousCwd);
      if (previousPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = previousPath;
      }
    }
  }, 120_000);

  it(
    "provisions worktree-local pnpm node_modules instead of reusing base-repo links",
    async () => {
    const repoRoot = await createTempRepo();
    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.mkdir(path.join(repoRoot, "packages", "shared"), { recursive: true });
    await fs.mkdir(path.join(repoRoot, "server"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "package.json"),
      JSON.stringify(
        {
          name: "workspace-root",
          private: true,
          packageManager: "pnpm@9.15.4",
        },
        null,
        2,
      ),
      "utf8",
    );
    await fs.writeFile(
      path.join(repoRoot, "pnpm-workspace.yaml"),
      ["packages:", "  - packages/*", "  - server", ""].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(repoRoot, "packages", "shared", "package.json"),
      JSON.stringify(
        {
          name: "@repo/shared",
          version: "1.0.0",
          private: true,
          type: "module",
          exports: "./index.js",
        },
        null,
        2,
      ),
      "utf8",
    );
    await fs.writeFile(path.join(repoRoot, "packages", "shared", "index.js"), "export const value = 'shared';\n", "utf8");
    await fs.writeFile(
      path.join(repoRoot, "server", "package.json"),
      JSON.stringify(
        {
          name: "server",
          private: true,
          type: "module",
          dependencies: {
            "@repo/shared": "workspace:*",
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    await fs.writeFile(path.join(repoRoot, "server", "index.js"), "export {};\n", "utf8");
    await fs.copyFile(provisionWorktreeScriptPath, path.join(repoRoot, "scripts", "provision-worktree.sh"));
    await fs.chmod(path.join(repoRoot, "scripts", "provision-worktree.sh"), 0o755);
    await runPnpm(repoRoot, ["install"]);
    await runGit(repoRoot, ["add", "."]);
    await runGit(repoRoot, ["commit", "-m", "Add pnpm workspace fixture"]);

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/provision-worktree.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-551",
        title: "Provision local workspace dependencies",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect((await fs.lstat(path.join(workspace.cwd, "node_modules"))).isSymbolicLink()).toBe(false);
    expect((await fs.lstat(path.join(workspace.cwd, "server", "node_modules"))).isSymbolicLink()).toBe(false);
    await expect(fs.realpath(path.join(workspace.cwd, "server", "node_modules", "@repo", "shared"))).resolves.toBe(
      await fs.realpath(path.join(workspace.cwd, "packages", "shared")),
    );
    await expect(fs.realpath(path.join(repoRoot, "server", "node_modules", "@repo", "shared"))).resolves.toBe(
      await fs.realpath(path.join(repoRoot, "packages", "shared")),
    );
    },
    120_000,
  );

  it("provisions successfully when install is needed but there are no symlinked node_modules to move", async () => {
    const repoRoot = await createTempRepo();
    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "package.json"),
      JSON.stringify(
        {
          name: "workspace-root",
          private: true,
          packageManager: "pnpm@9.15.4",
        },
        null,
        2,
      ),
      "utf8",
    );
    await fs.writeFile(
      path.join(repoRoot, "pnpm-lock.yaml"),
      [
        "lockfileVersion: '9.0'",
        "",
        "settings:",
        "  autoInstallPeers: true",
        "  excludeLinksFromLockfile: false",
        "",
        "importers:",
        "  .: {}",
        "",
      ].join("\n"),
      "utf8",
    );
    await fs.copyFile(provisionWorktreeScriptPath, path.join(repoRoot, "scripts", "provision-worktree.sh"));
    await fs.chmod(path.join(repoRoot, "scripts", "provision-worktree.sh"), 0o755);

    await fs.mkdir(path.join(repoRoot, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(repoRoot, "node_modules", ".keep"), "", "utf8");

    await runGit(repoRoot, ["add", "package.json", "pnpm-lock.yaml", "scripts/provision-worktree.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add minimal provision fixture"]);

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/provision-worktree.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-552",
        title: "Install without moved symlinks",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await expect(fs.readFile(path.join(workspace.cwd, ".paperclip", "config.json"), "utf8")).resolves.toContain(
      "\"database\"",
    );
  }, 120_000);

  it("reinstalls worktree-local pnpm dependencies when package metadata changes", async () => {
    const tempRoot = await makeTempDir("paperclip-worktree-stale-deps-");
    const baseRoot = path.join(tempRoot, "base");
    const worktreeRoot = path.join(tempRoot, "worktree");
    const fakeBin = path.join(tempRoot, "bin");
    const fakePnpmPath = path.join(fakeBin, "pnpm");
    const scriptPath = path.join(worktreeRoot, "provision-worktree.sh");
    const installLogPath = path.join(tempRoot, "install.log");

    try {
      await fs.mkdir(path.join(baseRoot, "node_modules"), { recursive: true });
      await fs.mkdir(path.join(worktreeRoot, "node_modules"), { recursive: true });
      await fs.mkdir(path.join(worktreeRoot, "ui"), { recursive: true });
      await fs.mkdir(fakeBin, { recursive: true });
      await fs.copyFile(provisionWorktreeScriptPath, scriptPath);
      await fs.chmod(scriptPath, 0o755);
      await fs.writeFile(
        path.join(worktreeRoot, "package.json"),
        JSON.stringify(
          {
            name: "workspace-root",
            private: true,
            packageManager: "pnpm@9.15.4",
          },
          null,
          2,
        ),
        "utf8",
      );
      await fs.writeFile(
        path.join(worktreeRoot, "pnpm-lock.yaml"),
        ["lockfileVersion: '9.0'", "", "importers:", "  .: {}", ""].join("\n"),
        "utf8",
      );
      await fs.writeFile(
        path.join(worktreeRoot, "ui", "package.json"),
        JSON.stringify({ name: "ui", private: true, dependencies: {} }, null, 2),
        "utf8",
      );
      await fs.writeFile(
        fakePnpmPath,
        [
          "#!/bin/sh",
          "if [ \"$1\" = \"paperclipai\" ] && [ \"$2\" = \"--help\" ]; then",
          "  exit 1",
          "fi",
          "if [ \"$1\" = \"install\" ] && [ \"$2\" = \"--prod=false\" ] && [ \"$3\" = \"--frozen-lockfile\" ]; then",
          "  mkdir -p \"$PWD/node_modules\"",
          `  echo "install:$*" >> ${JSON.stringify(installLogPath)}`,
          "  exit 0",
          "fi",
          "exit 1",
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(fakePnpmPath, 0o755);

      const runScript = () => execFileAsync(scriptPath, [], {
        cwd: worktreeRoot,
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          PAPERCLIP_WORKSPACE_BASE_CWD: baseRoot,
          PAPERCLIP_WORKSPACE_CWD: worktreeRoot,
        },
      });

      await runScript();
      await runScript();
      await expect(fs.readFile(installLogPath, "utf8")).resolves.toBe(
        "install:install --prod=false --frozen-lockfile\n",
      );

      await fs.writeFile(
        path.join(worktreeRoot, "ui", "package.json"),
        JSON.stringify(
          { name: "ui", private: true, dependencies: { "@xterm/addon-fit": "^0.11.0" } },
          null,
          2,
        ),
        "utf8",
      );

      await runScript();
      await expect(fs.readFile(installLogPath, "utf8")).resolves.toBe(
        "install:install --prod=false --frozen-lockfile\ninstall:install --prod=false --frozen-lockfile\n",
      );
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("fails instead of writing an unseeded fallback config when worktree init errors after CLI detection succeeds", async () => {
    const tempRoot = await makeTempDir("paperclip-worktree-provision-fail-");
    const baseRoot = path.join(tempRoot, "base");
    const worktreeRoot = path.join(tempRoot, "worktree");
    const fakeBin = path.join(tempRoot, "bin");
    const fakePnpmPath = path.join(fakeBin, "pnpm");
    const scriptPath = path.join(worktreeRoot, "provision-worktree.sh");

    try {
      await fs.mkdir(baseRoot, { recursive: true });
      await fs.mkdir(worktreeRoot, { recursive: true });
      await fs.mkdir(fakeBin, { recursive: true });
      await fs.copyFile(provisionWorktreeScriptPath, scriptPath);
      await fs.chmod(scriptPath, 0o755);
      await fs.writeFile(
        fakePnpmPath,
        [
          "#!/bin/sh",
          "if [ \"$1\" = \"paperclipai\" ] && [ \"$2\" = \"--help\" ]; then",
          "  exit 0",
          "fi",
          "if [ \"$1\" = \"paperclipai\" ] && [ \"$2\" = \"worktree\" ] && [ \"$3\" = \"init\" ]; then",
          "  echo \"simulated init failure\" >&2",
          "  exit 42",
          "fi",
          "exit 0",
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(fakePnpmPath, 0o755);

      let caught: Error | null = null;
      try {
        await execFileAsync(scriptPath, [], {
          cwd: worktreeRoot,
          env: {
            ...process.env,
            PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
            PAPERCLIP_WORKSPACE_BASE_CWD: baseRoot,
            PAPERCLIP_WORKSPACE_CWD: worktreeRoot,
          },
        });
      } catch (error) {
        caught = error as Error;
      }

      expect(caught).toBeTruthy();
      expect(String(caught)).toContain("simulated init failure");
      await expect(fs.stat(path.join(worktreeRoot, ".paperclip", "config.json"))).rejects.toThrow();
      await expect(fs.stat(path.join(worktreeRoot, ".paperclip", ".env"))).rejects.toThrow();
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("regenerates stale worktree config that points at another host", async () => {
    const tempRoot = await makeTempDir("paperclip-worktree-stale-config-");
    const baseRoot = path.join(tempRoot, "base");
    const worktreeRoot = path.join(tempRoot, "worktree");
    const fakeBin = path.join(tempRoot, "bin");
    const fakePnpmPath = path.join(fakeBin, "pnpm");
    const scriptPath = path.join(worktreeRoot, "provision-worktree.sh");
    const paperclipDir = path.join(worktreeRoot, ".paperclip");

    try {
      await fs.mkdir(baseRoot, { recursive: true });
      await fs.mkdir(paperclipDir, { recursive: true });
      await fs.mkdir(fakeBin, { recursive: true });
      await fs.copyFile(provisionWorktreeScriptPath, scriptPath);
      await fs.chmod(scriptPath, 0o755);
      await fs.writeFile(
        path.join(paperclipDir, "config.json"),
        JSON.stringify({
          database: {
            mode: "embedded-postgres",
            embeddedPostgresDataDir: "/Users/example/.paperclip-worktrees/instances/stale/db",
          },
          logging: {
            mode: "file",
            logDir: "/Users/example/.paperclip-worktrees/instances/stale/logs",
          },
          storage: {
            provider: "local_disk",
            localDisk: {
              baseDir: "/Users/example/.paperclip-worktrees/instances/stale/data/storage",
            },
          },
          secrets: {
            provider: "local_encrypted",
            localEncrypted: {
              keyFilePath: "/Users/example/.paperclip-worktrees/instances/stale/secrets/master.key",
            },
          },
        }),
        "utf8",
      );
      await fs.writeFile(
        path.join(paperclipDir, ".env"),
        [
          "PAPERCLIP_HOME=/Users/example/.paperclip-worktrees",
          "PAPERCLIP_INSTANCE_ID=stale",
          `PAPERCLIP_CONFIG=/Users/example/paperclip/${path.basename(worktreeRoot)}/.paperclip/config.json`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.writeFile(
        fakePnpmPath,
        [
          "#!/bin/sh",
          "if [ \"$1\" = \"paperclipai\" ] && [ \"$2\" = \"--help\" ]; then",
          "  exit 0",
          "fi",
          "if [ \"$1\" = \"paperclipai\" ] && [ \"$2\" = \"worktree\" ] && [ \"$3\" = \"init\" ]; then",
          "  mkdir -p \"$PWD/.paperclip\"",
          "  printf '%s\\n' '{\"database\":{\"embeddedPostgresDataDir\":\"'$PWD'/.paperclip/runtime/db\"}}' > \"$PWD/.paperclip/config.json\"",
          "  printf '%s\\n' \"PAPERCLIP_HOME=$PWD/.paperclip/runtime\" \"PAPERCLIP_INSTANCE_ID=healthy\" \"PAPERCLIP_CONFIG=$PWD/.paperclip/config.json\" > \"$PWD/.paperclip/.env\"",
          "  exit 0",
          "fi",
          "exit 0",
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(fakePnpmPath, 0o755);

      const result = await execFileAsync(scriptPath, [], {
        cwd: worktreeRoot,
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          PAPERCLIP_WORKSPACE_BASE_CWD: baseRoot,
          PAPERCLIP_WORKSPACE_CWD: worktreeRoot,
        },
      });

      expect(result.stderr).toContain("Existing isolated Paperclip worktree config is stale for this host; regenerating.");
      await expect(fs.readFile(path.join(paperclipDir, ".env"), "utf8")).resolves.toContain(
        `PAPERCLIP_CONFIG=${worktreeRoot}/.paperclip/config.json`,
      );
      await expect(fs.readFile(path.join(paperclipDir, "config.json"), "utf8")).resolves.toContain(worktreeRoot);
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("retries worktree-local pnpm install without a frozen lockfile when the lockfile is outdated", async () => {
    const tempRoot = await makeTempDir("paperclip-worktree-outdated-lockfile-");
    const baseRoot = path.join(tempRoot, "base");
    const worktreeRoot = path.join(tempRoot, "worktree");
    const fakeBin = path.join(tempRoot, "bin");
    const fakePnpmPath = path.join(fakeBin, "pnpm");
    const scriptPath = path.join(worktreeRoot, "provision-worktree.sh");

    try {
      await fs.mkdir(path.join(baseRoot, "node_modules"), { recursive: true });
      await fs.mkdir(worktreeRoot, { recursive: true });
      await fs.mkdir(fakeBin, { recursive: true });
      await fs.copyFile(provisionWorktreeScriptPath, scriptPath);
      await fs.chmod(scriptPath, 0o755);
      await fs.writeFile(
        path.join(worktreeRoot, "package.json"),
        JSON.stringify(
          {
            name: "workspace-root",
            private: true,
            packageManager: "pnpm@9.15.4",
          },
          null,
          2,
        ),
        "utf8",
      );
      await fs.writeFile(
        path.join(worktreeRoot, "pnpm-lock.yaml"),
        ["lockfileVersion: '9.0'", "", "importers:", "  .: {}", ""].join("\n"),
        "utf8",
      );
      await fs.writeFile(
        fakePnpmPath,
        [
          "#!/bin/sh",
          "if [ \"$1\" = \"paperclipai\" ] && [ \"$2\" = \"--help\" ]; then",
          "  exit 1",
          "fi",
          "if [ \"$1\" = \"install\" ] && [ \"$2\" = \"--prod=false\" ] && [ \"$3\" = \"--frozen-lockfile\" ]; then",
          "  echo \"ERR_PNPM_OUTDATED_LOCKFILE\" >&2",
          "  exit 1",
          "fi",
          "if [ \"$1\" = \"install\" ] && [ \"$2\" = \"--prod=false\" ] && [ \"$3\" = \"--no-frozen-lockfile\" ]; then",
          "  mkdir -p \"$PWD/node_modules\"",
          "  : > \"$PWD/node_modules/.retry-success\"",
          "  exit 0",
          "fi",
          "exit 0",
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(fakePnpmPath, 0o755);

      const result = await execFileAsync(scriptPath, [], {
        cwd: worktreeRoot,
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          PAPERCLIP_WORKSPACE_BASE_CWD: baseRoot,
          PAPERCLIP_WORKSPACE_CWD: worktreeRoot,
        },
      });

      expect(result.stderr).toContain("retrying install without --frozen-lockfile");
      await expect(fs.readFile(path.join(worktreeRoot, "node_modules", ".retry-success"), "utf8")).resolves.toBe("");
      await expect(fs.readFile(path.join(worktreeRoot, ".paperclip", "config.json"), "utf8")).resolves.toContain(
        "\"database\"",
      );
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("records worktree setup and provision operations when a recorder is provided", async () => {
    const repoRoot = await createTempRepo();
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "scripts", "provision.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "printf 'provisioned\\n'",
      ].join("\n"),
      "utf8",
    );
    await runGit(repoRoot, ["add", "scripts/provision.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add recorder provision script"]);

    await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/provision.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-540",
        title: "Record workspace operations",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    expect(operations.map((operation) => operation.phase)).toEqual([
      "worktree_prepare",
      "workspace_provision",
    ]);
    expect(operations[0]?.command).toContain("git worktree add");
    expect(operations[0]?.metadata).toMatchObject({
      branchName: "PAP-540-record-workspace-operations",
      created: true,
    });
    expect(operations[1]?.command).toBe("bash ./scripts/provision.sh");
  });

  it("truncates oversized provision command output before storing it in memory", async () => {
    const repoRoot = await createTempRepo();
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "scripts", "noisy.js"),
      'process.stdout.write("x".repeat(400000));\n',
      "utf8",
    );
    await runGit(repoRoot, ["add", "scripts/noisy.js"]);
    await runGit(repoRoot, ["commit", "-m", "Add noisy provision script"]);

    await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "node ./scripts/noisy.js",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-1142",
        title: "Limit noisy provision output",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    const provisionOperation = operations.find((operation) => operation.phase === "workspace_provision");
    expect(provisionOperation?.result.metadata).toMatchObject({
      stdoutTruncated: true,
      stderrTruncated: false,
    });
    expect(provisionOperation?.result.stdout).toContain("[output truncated to last");
    expect(provisionOperation?.result.stdout?.length ?? 0).toBeLessThan(300000);
  }, 120_000);

  it("reuses an existing branch without resetting it when recreating a missing worktree", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-450-recreate-missing-worktree";

    await runGit(repoRoot, ["checkout", "-b", branchName]);
    await fs.writeFile(path.join(repoRoot, "feature.txt"), "preserve me\n", "utf8");
    await runGit(repoRoot, ["add", "feature.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add preserved feature"]);
    const expectedHead = (await execFileAsync("git", ["rev-parse", branchName], { cwd: repoRoot })).stdout.trim();
    await runGit(repoRoot, ["checkout", "main"]);

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-450",
        title: "Recreate missing worktree",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(workspace.branchName).toBe(branchName);
    await expect(fs.readFile(path.join(workspace.cwd, "feature.txt"), "utf8")).resolves.toBe("preserve me\n");
    const actualHead = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: workspace.cwd })).stdout.trim();
    expect(actualHead).toBe(expectedHead);
  });

  it("reattaches a missing persisted git worktree before manual control starts it", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-451-restore-persisted-worktree";
    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "scripts", "restore.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "printf '%s\\n' \"$PAPERCLIP_WORKSPACE_BRANCH\" > .paperclip-restored-branch",
      ].join("\n"),
      "utf8",
    );
    await fs.chmod(path.join(repoRoot, "scripts", "restore.sh"), 0o755);
    await runGit(repoRoot, ["add", "scripts/restore.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add restore script"]);

    await runGit(repoRoot, ["checkout", "-b", branchName]);
    await fs.writeFile(path.join(repoRoot, "feature.txt"), "persisted\n", "utf8");
    await runGit(repoRoot, ["add", "feature.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add persisted feature"]);
    const expectedHead = (await execFileAsync("git", ["rev-parse", branchName], { cwd: repoRoot })).stdout.trim();
    await runGit(repoRoot, ["checkout", "main"]);

    const initial = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/restore.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-451",
        title: "Restore persisted worktree",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await fs.rm(initial.cwd, { recursive: true, force: true });

    const restored = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: initial.cwd,
        providerRef: initial.worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        // A record stored before BLO-67259 restores the plain branch.
        branchName: `heads/${branchName}`,
        config: {
          provisionCommand: "bash ./scripts/restore.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-451",
        title: "Restore persisted worktree",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(restored).not.toBeNull();
    expect(restored?.cwd).toBe(initial.cwd);
    await expect(fs.readFile(path.join(initial.cwd, "feature.txt"), "utf8")).resolves.toBe("persisted\n");
    await expect(fs.readFile(path.join(initial.cwd, ".paperclip-restored-branch"), "utf8")).resolves.toBe(`${branchName}\n`);
    const actualHead = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: initial.cwd })).stdout.trim();
    expect(actualHead).toBe(expectedHead);
  }, 120_000);

  it("repairs a clean persisted git worktree branch mismatch when both branches point at the same commit", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-454-repair-clean-branch-mismatch";
    const actualBranch = "PAP-454-publish-head";
    const realWorktreeRoot = path.join(repoRoot, ".paperclip", "real-worktrees");
    const symlinkedWorktreeRoot = path.join(repoRoot, ".paperclip", "worktrees");
    const realWorktreePath = path.join(realWorktreeRoot, expectedBranch);
    const worktreePath = path.join(symlinkedWorktreeRoot, expectedBranch);
    await fs.mkdir(realWorktreeRoot, { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, realWorktreePath, "HEAD"]);
    await fs.symlink(realWorktreeRoot, symlinkedWorktreeRoot, "dir");
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    const restored = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: "execution-workspace-1",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: expectedBranch,
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-454",
        title: "Repair clean branch mismatch",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    expect(restored?.cwd).toBe(worktreePath);
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    expect(operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          phase: "worktree_prepare",
          command: "git checkout PAP-454-repair-clean-branch-mismatch",
          metadata: expect.objectContaining({
            branchIncoherenceRepair: true,
            expectedBranchName: expectedBranch,
            actualBranchName: actualBranch,
            sourceIssueId: "issue-1",
            executionWorkspaceId: "execution-workspace-1",
            fingerprint: expect.stringMatching(/^workspace_incoherence:v1:sha256:/),
          }),
        }),
      ]),
    );
  }, 15_000);

  it("reattaches a clean forward detached HEAD to the recorded persisted git worktree branch", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-454-reattach-detached-head";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", branchName]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, branchName]);
    await runGit(worktreePath, ["checkout", "--detach"]);
    await fs.writeFile(path.join(worktreePath, "detached.txt"), "detached work\n", "utf8");
    await runGit(worktreePath, ["add", "detached.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add detached work"]);
    const detachedHead = await readGit(worktreePath, ["rev-parse", "HEAD"]);
    // A same-named tag must not make the reattached branch read back as `heads/<name>`.
    await runGit(repoRoot, ["tag", branchName, `refs/heads/${branchName}`]);

    const restored = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: "execution-workspace-detached",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName,
      },
      issue: {
        id: "issue-detached",
        identifier: "PAP-454",
        title: "Repair detached branch mismatch",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(restored?.branchName).toBe(branchName);
    expect(restored?.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("moved the recorded branch to that HEAD"),
    ]));
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(branchName);
    await expect(readGit(worktreePath, ["rev-parse", "HEAD"])).resolves.toBe(detachedHead);
  }, 15_000);

  it("rejects dirty persisted git worktree branch incoherence with bounded recovery evidence", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-455-reject-dirty-branch-mismatch";
    const actualBranch = "PAP-455-publish-head";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, "HEAD"]);
    await fs.writeFile(path.join(worktreePath, "untracked.txt"), "not safe to switch\n", "utf8");

    await expect(ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: "execution-workspace-2",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: expectedBranch,
      },
      issue: {
        id: "issue-2",
        identifier: "PAP-455",
        title: "Reject dirty branch mismatch",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      enableWorkspaceDirtyQuarantineRepair: false,
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason: "git_worktree_branch_incoherence",
          fingerprint: expect.stringMatching(/^workspace_incoherence:v1:sha256:/),
          sourceIssueId: "issue-2",
          sourceIdentifier: "PAP-455",
          executionWorkspaceId: "execution-workspace-2",
          expectedBranch,
          actualBranch,
          cleanliness: "dirty",
          dirtyPathSample: ["untracked.txt"],
          provenance: expect.objectContaining({
            expectedBranchExists: true,
            actualBranchExists: true,
            sameHead: true,
            ancestryVerdict: "ancestor",
            plainLanguageReason: expect.stringContaining("same commit"),
          }),
          safeRepair: expect.objectContaining({
            eligible: false,
            attempted: false,
            succeeded: false,
            reason: "worktree is not clean",
          }),
        }),
      },
    });
  }, 15_000);

  it("routes non-reusable persisted git worktrees through workspace validation recovery", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-455-not-registered-worktree";
    const detachedWorktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);
    await fs.mkdir(path.dirname(detachedWorktreePath), { recursive: true });
    await execFileAsync("git", ["clone", repoRoot, detachedWorktreePath]);
    await runGit(detachedWorktreePath, ["checkout", "-B", expectedBranch]);

    await expect(ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: "execution-workspace-not-registered",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: detachedWorktreePath,
        providerRef: detachedWorktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: expectedBranch,
      },
      issue: {
        id: "issue-not-registered",
        identifier: "PAP-455",
        title: "Reject unregistered persisted worktree",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: {
          reason: "git_worktree_not_reusable",
          reasonCode: "not_registered",
          worktreePath: detachedWorktreePath,
          executionWorkspaceId: "execution-workspace-not-registered",
        },
      },
    });
  }, 15_000);

  it("adopts an existing persisted git worktree when the checked-out branch is forward of the recorded branch", async () => {
    const repoRoot = await createTempRepo();

    const initial = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-456",
        title: "Keep persisted branch coherent",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    const actualBranch = "PAP-456-push-pr-head";
    await runGit(initial.cwd, ["checkout", "-b", actualBranch]);
    await fs.writeFile(path.join(initial.cwd, "publish.txt"), "publish\n", "utf8");
    await runGit(initial.cwd, ["add", "publish.txt"]);
    await runGit(initial.cwd, ["commit", "-m", "Add publish branch work"]);

    if (!initial.branchName) throw new Error("expected realized worktree branch name");
    const restored = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: "execution-workspace-3",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: initial.cwd,
        providerRef: initial.worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: initial.branchName,
      },
      issue: {
        id: "issue-3",
        identifier: "PAP-456",
        title: "Keep persisted branch coherent",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(restored?.branchName).toBe(actualBranch);
    expect(restored?.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("adopted it for subsequent runs"),
    ]));
    await expect(readGit(initial.cwd, ["branch", "--show-current"])).resolves.toBe(actualBranch);
  }, 15_000);

  it("re-stamps the agent git identity when a persisted project_primary workspace is reused", async () => {
    // Companion to the git_worktree case below: the `strategy !== "git_worktree"`
    // branch of ensurePersistedExecutionWorkspaceAvailable returns the recorded
    // cwd straight to the run without touching the worktree funnel, so it needs
    // its own stamp (BLO-23894).
    const repoRoot = await createTempRepo();
    await runGit(repoRoot, [
      "config", "--local", "user.email",
      "allyblockcast[bot]@users.noreply.github.com",
    ]);

    const restored = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: "execution-workspace-primary-identity",
        mode: "isolated_workspace",
        strategyType: "project_primary",
        cwd: repoRoot,
        providerRef: null,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: null,
      },
      issue: { id: "issue-1", identifier: "PAP-447", title: "Add Worktree Support" },
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    });

    expect(restored?.cwd).toBe(repoRoot);
    await expect(readGit(repoRoot, ["config", "--local", "--get", "user.email"]))
      .resolves.toBe("codex-coder@paperclip.blockcast.net");
  }, 15_000);

  it("does not rewrite shared config when a persisted linked worktree is reused without a provision command", async () => {
    // BLO-23894: this reuse branch used to run provisioning only when a
    // provisionCommand was configured, so the overwhelmingly common
    // no-provision-command workspace was never stamped at all.
    const repoRoot = await createTempRepo();
    const initial = await realizeWorktreeForTest(repoRoot, "HEAD");
    if (!initial.branchName) throw new Error("expected realized worktree branch name");

    await runGit(initial.cwd, [
      "config", "--local", "user.email",
      "allyblockcast[bot]@users.noreply.github.com",
    ]);
    await runGit(initial.cwd, ["config", "--local", "user.name", "allyblockcast[bot]"]);

    const restored = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: "execution-workspace-identity",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: initial.cwd,
        providerRef: initial.worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: initial.branchName,
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(restored?.cwd).toBe(initial.cwd);
    await expect(readGit(initial.cwd, ["config", "--local", "--get", "user.email"]))
      .resolves.toBe("allyblockcast[bot]@users.noreply.github.com");
    await expect(readGit(initial.cwd, ["config", "--local", "--get", "user.name"]))
      .resolves.toBe("allyblockcast[bot]");
  }, 15_000);

  it("restores the recorded branch when a clean worktree sits on a diverged named sibling branch", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-457-recorded-work";
    const actualBranch = "PAP-457-sibling-work";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, "HEAD"]);

    await runGit(repoRoot, ["checkout", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "recorded.txt"), "recorded branch work\n", "utf8");
    await runGit(repoRoot, ["add", "recorded.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add recorded branch work"]);
    // Release the recorded branch from the main checkout: git refuses to check
    // out a branch held by another worktree, and in production the main
    // checkout sits on master while the task branch lives in the worktree.
    await runGit(repoRoot, ["checkout", "main"]);

    await fs.writeFile(path.join(worktreePath, "actual.txt"), "actual branch work\n", "utf8");
    await runGit(worktreePath, ["add", "actual.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add actual branch work"]);

    // Guard the fixture: the divergence must be genuine, not an artefact of a
    // stubbed ancestry verdict. Neither branch may contain the other.
    await expect(execFileAsync("git", ["merge-base", "--is-ancestor", expectedBranch, actualBranch], { cwd: repoRoot }))
      .rejects.toMatchObject({ code: 1 });
    await expect(execFileAsync("git", ["merge-base", "--is-ancestor", actualBranch, expectedBranch], { cwd: repoRoot }))
      .rejects.toMatchObject({ code: 1 });

    // Read the sibling tip BEFORE the repair. The no-loss guarantee is that this
    // exact commit still resolves afterwards, so it has to be captured here —
    // comparing the ref to itself after the fact would assert nothing.
    const actualHeadBefore = await readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]);

    const { realized } = await expectPersistedBranchMismatchRepaired({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      issueId: "issue-diverged",
      executionWorkspaceId: "execution-workspace-diverged",
    });

    // The sibling's commit is still on its own branch, and the file it added is
    // gone from the restored worktree — proof the checkout really moved HEAD.
    await expect(readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]))
      .resolves.toBe(actualHeadBefore);
    await expect(readGit(repoRoot, ["log", "-1", "--format=%s", actualBranch]))
      .resolves.toBe("Add actual branch work");
    expect(existsSync(path.join(worktreePath, "actual.txt"))).toBe(false);
    expect(existsSync(path.join(worktreePath, "recorded.txt"))).toBe(true);
    expect(realized?.warnings.join("\n")).toContain("can be checked out again");
  }, 15_000);

  it("keeps a diverged worktree ineligible when the recorded branch is checked out in another worktree", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-457-held-recorded";
    const actualBranch = "PAP-457-held-sibling";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, "HEAD"]);

    // The main checkout keeps the recorded branch, so `git checkout` inside the
    // linked worktree cannot succeed. Eligibility must say so up front rather
    // than promising a repair that git will refuse.
    await runGit(repoRoot, ["checkout", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "recorded.txt"), "recorded branch work\n", "utf8");
    await runGit(repoRoot, ["add", "recorded.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add recorded branch work"]);

    await fs.writeFile(path.join(worktreePath, "actual.txt"), "actual branch work\n", "utf8");
    await runGit(worktreePath, ["add", "actual.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add actual branch work"]);

    await expectPersistedBranchMismatchRejected({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      issueId: "issue-held-elsewhere",
      executionWorkspaceId: "execution-workspace-held-elsewhere",
      expectedAncestryVerdict: "diverged",
      // Name this refusal specifically. Asserting only `eligible: false` would
      // also hold for the pre-fix "expected branch and current HEAD differ"
      // fall-through, so the assertion would not distinguish this guard from
      // the gap it was added to close.
      expectedReasonContains: "recorded branch is already checked out in another worktree at ",
    });

    // Nothing moved: both worktrees keep the branch they had.
    await expect(readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]))
      .resolves.toBe(actualBranch);
    await expect(readGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]))
      .resolves.toBe(expectedBranch);
  }, 15_000);

  it("keeps a clean detached worktree HEAD ineligible when it diverged from the recorded branch", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-457-detached-recorded";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "--detach", worktreePath, "HEAD"]);

    // Move the recorded branch forward so the detached HEAD is not an ancestor.
    await runGit(repoRoot, ["checkout", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "recorded.txt"), "recorded branch work\n", "utf8");
    await runGit(repoRoot, ["add", "recorded.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add recorded branch work"]);
    // Release the recorded branch so the git-level "already checked out
    // elsewhere" refusal cannot fire: the detached-HEAD refusal must be the only
    // thing keeping this ineligible, or the test proves nothing about ancestry.
    await runGit(repoRoot, ["checkout", "main"]);

    // Commit on the detached HEAD: no ref keeps these commits reachable, which
    // is exactly why ancestry stays load-bearing for this shape.
    await fs.writeFile(path.join(worktreePath, "detached.txt"), "detached work\n", "utf8");
    await runGit(worktreePath, ["add", "detached.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add detached work"]);

    let error: unknown = null;
    try {
      await ensurePersistedExecutionWorkspaceAvailable({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: "HEAD",
        },
        workspace: {
          id: "execution-workspace-detached-diverged",
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          cwd: worktreePath,
          providerRef: worktreePath,
          projectId: "project-1",
          projectWorkspaceId: "workspace-1",
          repoUrl: null,
          baseRef: "HEAD",
          branchName: expectedBranch,
        },
        issue: {
          id: "issue-detached-diverged",
          identifier: "PAP-457",
          title: "Keep detached diverged HEAD fail-closed",
        },
        agent: {
          id: "agent-1",
          name: "Codex Coder",
          companyId: "company-1",
        },
        enableWorkspaceBranchReconcileForward: true,
      });
    } catch (err) {
      error = err;
    }

    expect(error).toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason: "git_worktree_branch_incoherence",
          actualBranch: null,
          cleanliness: "clean",
          provenance: expect.objectContaining({
            expectedBranchExists: true,
            actualBranchExists: null,
            ancestryVerdict: "diverged",
          }),
          safeRepair: expect.objectContaining({
            eligible: false,
            attempted: false,
            succeeded: false,
            reason: "detached worktree HEAD is not provably forward of the recorded branch",
          }),
        }),
      },
    });
  }, 15_000);

  it("keeps a dirty worktree on a diverged named sibling branch ineligible for safe repair", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-457-dirty-recorded";
    const actualBranch = "PAP-457-dirty-sibling";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, "HEAD"]);

    await runGit(repoRoot, ["checkout", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "recorded.txt"), "recorded branch work\n", "utf8");
    await runGit(repoRoot, ["add", "recorded.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add recorded branch work"]);
    // Release the recorded branch so the git-level "already checked out
    // elsewhere" refusal cannot fire. Without this the worktree would be
    // ineligible for two independent reasons and the test could not show that
    // the cleanliness guard is the one doing the work.
    await runGit(repoRoot, ["checkout", "main"]);

    await fs.writeFile(path.join(worktreePath, "actual.txt"), "actual branch work\n", "utf8");
    await runGit(worktreePath, ["add", "actual.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add actual branch work"]);

    // Uncommitted work is the one thing a checkout could destroy.
    await fs.writeFile(path.join(worktreePath, "uncommitted.txt"), "not safe to switch\n", "utf8");

    await expectPersistedBranchMismatchRejected({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      issueId: "issue-dirty-diverged",
      executionWorkspaceId: "execution-workspace-dirty-diverged",
      expectedAncestryVerdict: "diverged",
      expectedReason: "worktree is not clean",
    });

    // The dirty file survives the refusal.
    expect(existsSync(path.join(worktreePath, "uncommitted.txt"))).toBe(true);
  }, 15_000);

  // BLO-32628: `git bisect start` is the one interrupted operation that reads
  // clean AND stays on a named branch, so neither `cleanliness` nor
  // `actualBranchExists` screens it out — every conjunct of the new eligibility
  // branch holds. The checkout would succeed and orphan nothing, so this is not
  // a no-loss problem; it would leave live bisect state pointing at a branch the
  // worktree is no longer on, for the next run to inherit silently.
  it("restores a recorded branch whose name a tag shares", async () => {
    const expectedBranch = "PAP-463-tag-recorded";
    const actualBranch = "PAP-463-tag-sibling";
    const { repoRoot, worktreePath } = await createCleanDivergedSiblingRepo({ expectedBranch, actualBranch });
    await runGit(repoRoot, ["tag", expectedBranch, `refs/heads/${expectedBranch}`]);

    const realized = await ensureGitWorktreeBranchCoherent({
      db: null,
      repoRoot,
      worktreePath,
      expectedBranchName: expectedBranch,
      sourceIssue: null,
      executionWorkspaceId: null,
      heartbeatRunId: null,
      enableWorkspaceBranchReconcileForward: true,
    });

    expect(realized.branchName).toBe(expectedBranch);
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
  }, 20_000);

  it("reads a stored heads/<name> record as <name> unless a heads/<name> branch exists", async () => {
    const expectedBranch = "PAP-463-stored-recorded";
    const actualBranch = "PAP-463-stored-sibling";
    const { repoRoot, worktreePath } = await createCleanDivergedSiblingRepo({ expectedBranch, actualBranch });
    await runGit(worktreePath, ["checkout", expectedBranch]);
    const stored = `heads/${expectedBranch}`;

    await expect(inspectManagedGitWorktreeBranch({ worktreePath, expectedBranchName: stored }))
      .resolves.toMatchObject({ valid: true, expectedBranchName: expectedBranch });
    await expect(ensureGitWorktreeBranchCoherent({
      db: null,
      repoRoot,
      worktreePath,
      expectedBranchName: stored,
      sourceIssue: null,
      executionWorkspaceId: null,
      heartbeatRunId: null,
    })).resolves.toMatchObject({ branchName: expectedBranch, warnings: [] });

    await runGit(repoRoot, ["branch", stored, expectedBranch]);
    await expect(inspectManagedGitWorktreeBranch({ worktreePath, expectedBranchName: stored }))
      .resolves.toMatchObject({ valid: false, reasonCode: "branch_mismatch", expectedBranchName: stored });
  }, 20_000);

  it("does not read a failed ref lookup for a stored heads/<name> record as an absent branch", async () => {
    const expectedBranch = "PAP-463-lookup-failed-recorded";
    const { repoRoot, worktreePath } = await createCleanDivergedSiblingRepo({
      expectedBranch,
      actualBranch: "PAP-463-lookup-failed-sibling",
    });
    await runGit(worktreePath, ["checkout", expectedBranch]);
    // Dirty with quarantine repair on: the state in which a swallowed failure created `heads/<name>`.
    await fs.writeFile(path.join(worktreePath, "dirty.txt"), "dirty\n", "utf8");
    const stored = `heads/${expectedBranch}`;
    const realGit = (await resolveServerGitInvocation([], repoRoot)).command;
    const shimPath = path.join(await makeTempDir("paperclip-ref-lookup-shim-"), "git");
    await fs.writeFile(
      shimPath,
      [
        "#!/bin/sh",
        `case "$*" in *for-each-ref*) echo "fatal: ref lookup failed" >&2; exit 128 ;; esac`,
        `exec ${JSON.stringify(realGit)} "$@"`,
        "",
      ].join("\n"),
      "utf8",
    );
    await fs.chmod(shimPath, 0o755);
    process.env.PAPERCLIP_SERVER_GIT = shimPath;

    await expect(ensureGitWorktreeBranchCoherent({
      db: null,
      repoRoot,
      worktreePath,
      expectedBranchName: stored,
      sourceIssue: null,
      executionWorkspaceId: null,
      heartbeatRunId: null,
      enableWorkspaceDirtyQuarantineRepair: true,
    })).rejects.toThrow("fatal: ref lookup failed");
    await expect(inspectManagedGitWorktreeBranch({ worktreePath, expectedBranchName: stored }))
      .rejects.toThrow("fatal: ref lookup failed");
    await expect(inspectManagedGitWorktreeBranch({ worktreePath, expectedBranchName: stored, rethrowListStall: false }))
      .resolves.toMatchObject({ valid: false, reasonCode: "branch_lookup_failed", expectedBranchName: stored });
    await expect(readGit(repoRoot, ["branch", "--list", stored])).resolves.toBe("");
  }, 20_000);

  it("keeps a clean diverged worktree ineligible while a git bisect is in progress", async () => {
    const expectedBranch = "PAP-463-bisect-recorded";
    const actualBranch = "PAP-463-bisect-sibling";
    const { repoRoot, worktreePath } = await createCleanDivergedSiblingRepo({
      expectedBranch,
      actualBranch,
    });

    // Start a bisect and mark nothing, which is the state that reads clean.
    await runGit(worktreePath, ["bisect", "start"]);

    // Guard the fixture: without all three of these the test would be proving
    // something other than the conjunct it was added for.
    expect(existsSync(path.join(repoRoot, ".git", "worktrees", expectedBranch, "BISECT_LOG")))
      .toBe(true);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"]))
      .resolves.toBe("");
    await expect(readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]))
      .resolves.toBe(actualBranch);

    await expectPersistedBranchMismatchRejected({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      issueId: "issue-bisect-diverged",
      executionWorkspaceId: "execution-workspace-bisect-diverged",
      expectedAncestryVerdict: "diverged",
      expectedReason: "a git bisect is in progress in this worktree",
    });

    // The worktree keeps both its branch and its bisect state.
    await expect(readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]))
      .resolves.toBe(actualBranch);
    expect(existsSync(path.join(repoRoot, ".git", "worktrees", expectedBranch, "BISECT_LOG")))
      .toBe(true);
  }, 20_000);

  // BLO-32628: the claimant lookup used to swallow query errors and return `[]`,
  // so `workspaceIsContended` computed `(0 > 1) === false` and the contention
  // conjunct PASSED — a database error enabled exactly the repair the guard
  // exists to prevent. `cleanliness` forty lines up resolves to "unknown" when
  // `git status` fails and then refuses; this now takes the same posture.
  it("refuses safe repair on a clean diverged worktree when the claimant lookup fails", async () => {
    const expectedBranch = "PAP-464-lookup-recorded";
    const actualBranch = "PAP-464-lookup-sibling";
    const { repoRoot, worktreePath } = await createCleanDivergedSiblingRepo({
      expectedBranch,
      actualBranch,
    });
    const actualHeadBefore = await readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]);

    const error = await captureBranchCoherenceRefusal({
      db: createClaimantLookupDb({ kind: "reject" }),
      repoRoot,
      worktreePath,
      expectedBranch,
    });

    expect(error).toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          cleanliness: "clean",
          workspaceClaimantLookup: "failed",
          workspaceClaimants: null,
          safeRepair: expect.objectContaining({
            eligible: false,
            attempted: false,
            succeeded: false,
            reason: "execution workspace claimant lookup failed, so contention could not be ruled out",
          }),
        }),
      },
    });
    // Nothing moved, so the refusal is a refusal and not a failed attempt.
    await expect(readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]))
      .resolves.toBe(actualBranch);
    await expect(readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]))
      .resolves.toBe(actualHeadBefore);

    // The control that makes the assertion load-bearing: the SAME git state with
    // a lookup that answers instead of failing repairs successfully. So the
    // lookup outcome is the only thing refusing above — not the git state.
    await expect(captureBranchCoherenceRefusal({
      db: createClaimantLookupDb({ kind: "rows", rows: [claimantRow("PAP-464")] }),
      repoRoot,
      worktreePath,
      expectedBranch,
    })).resolves.toBeNull();
    await expect(readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]))
      .resolves.toBe(expectedBranch);
    await expect(readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]))
      .resolves.toBe(actualHeadBefore);
  }, 20_000);

  // PEN-5493. The defect this closes: eligibility refused on a COUNT of rows
  // referencing the workspace, never on whether any of them was using it. A
  // count of non-terminal claimants only grows, so a worktree that reached two
  // claimants was ineligible for auto-repair PERMANENTLY — no quiescence and no
  // passage of time could make it repairable, which is what converted a routine
  // recoverable divergence into a human escalation. Measured on this company at
  // filing: 353 of 581 non-terminal rows (60.8%) sat on such a worktree across
  // 74 shared worktrees, and exactly ONE of those worktrees had a peer holding a
  // live execution lock.
  //
  // The git state here is byte-identical to the refusing case below; only the
  // liveness answer differs. That is the whole claim.
  it("repairs a clean diverged worktree with many claimants when none is live", async () => {
    const expectedBranch = "PAP-5493-idle-recorded";
    const actualBranch = "PAP-5493-idle-sibling";
    const { repoRoot, worktreePath } = await createCleanDivergedSiblingRepo({
      expectedBranch,
      actualBranch,
    });
    const actualHeadBefore = await readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]);

    await expect(captureBranchCoherenceRefusal({
      db: createClaimantLookupDb({
        kind: "rows",
        // Eight claimants — the shape that bit PEN-5478, and only the 7th worst
        // worktree in the measured census. Under the old predicate this was an
        // unconditional refusal.
        rows: Array.from({ length: 8 }, (_unused, index) => claimantRow(`PAP-55${index}`)),
      }),
      repoRoot,
      worktreePath,
      expectedBranch,
    })).resolves.toBeNull();

    await expect(readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]))
      .resolves.toBe(expectedBranch);
    // The sibling branch still names its commits, which is why restoring the
    // recorded branch cannot orphan the work that was checked out.
    await expect(readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]))
      .resolves.toBe(actualHeadBefore);
  }, 20_000);

  // PEN-5493: the other half of the pair. Same claimant count, same git state —
  // one peer holding a live execution lock — and the repair must refuse, naming
  // the holder and its run so the refusal is actionable rather than a count.
  it("refuses a clean diverged worktree when another claimant holds a live execution lock", async () => {
    const expectedBranch = "PAP-5494-live-recorded";
    const actualBranch = "PAP-5494-live-sibling";
    const { repoRoot, worktreePath } = await createCleanDivergedSiblingRepo({
      expectedBranch,
      actualBranch,
    });
    const actualHeadBefore = await readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]);
    const holder = liveClaimantRow("PAP-5495");

    const error = await captureBranchCoherenceRefusal({
      db: createClaimantLookupDb(
        {
          kind: "rows",
          rows: Array.from({ length: 8 }, (_unused, index) => claimantRow(`PAP-55${index}`)),
        },
        { kind: "rows", rows: [holder] },
      ),
      repoRoot,
      worktreePath,
      expectedBranch,
    });

    expect(error).toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          cleanliness: "clean",
          workspaceLiveClaimantLookup: "ok",
          safeRepair: expect.objectContaining({
            eligible: false,
            attempted: false,
            succeeded: false,
          }),
        }),
      },
    });
    const validation = (error as {
      resultJson: {
        workspaceValidation: {
          workspaceLiveClaimants: { issueIdentifier: string; runId: string }[];
          safeRepair: { reason: string };
        };
      };
    }).resultJson.workspaceValidation;
    expect(validation.workspaceLiveClaimants).toHaveLength(1);
    // The holder is nameable from the message alone — a bare count is what
    // PEN-5493 replaced, and a bare issue id would leave a reader unable to tell
    // which run to wait on.
    expect(validation.safeRepair.reason).toContain("PAP-5495");
    expect(validation.safeRepair.reason).toContain(holder.runId);
    expect(validation.safeRepair.reason).toContain("running");
    // Nothing moved, so the refusal is a refusal and not a failed attempt.
    await expect(readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]))
      .resolves.toBe(actualBranch);
    await expect(readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]))
      .resolves.toBe(actualHeadBefore);
  }, 20_000);

  // PEN-5493, raised in review on #3380. The first cut of this guard read
  // liveness off the issue execution lock alone, and the lock does not answer
  // the question the guard asks. `claimQueuedRun` requires it only when
  // `!allowsIssueInteractionWake(ctx) && !isNonOwnershipRetryLineage(ctx)`, and
  // writes it only for an `in_progress`/`in_review` row claimed by its assignee
  // or current participant — so an interaction wake carrying a comment id runs
  // on a `blocked` row with both lock columns null, and still realizes this
  // worktree. Reading locks alone reports an idle worktree while that peer is
  // committing in it, and `git checkout` would then move the branch underneath
  // it. The master predicate this replaced (`claimants > 1`) happened to refuse
  // this case, so losing it would have been a regression, not a known gap.
  it("refuses a clean diverged worktree when a peer runs in it without holding the execution lock", async () => {
    const expectedBranch = "PAP-5496-lockfree-recorded";
    const actualBranch = "PAP-5496-lockfree-sibling";
    const { repoRoot, worktreePath } = await createCleanDivergedSiblingRepo({
      expectedBranch,
      actualBranch,
    });
    const actualHeadBefore = await readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]);
    // A `blocked` claimant with a `running` run: reachable only through the
    // context-issue arm, because a blocked row cannot hold the lock at all.
    const interactionWakePeer = liveClaimantRow("PAP-5497", "running", "blocked");

    const error = await captureBranchCoherenceRefusal({
      db: createClaimantLookupDb(
        {
          kind: "rows",
          rows: Array.from({ length: 3 }, (_unused, index) => claimantRow(`PAP-56${index}`)),
        },
        { kind: "rows", rows: [interactionWakePeer] },
      ),
      repoRoot,
      worktreePath,
      expectedBranch,
    });

    expect(error).toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          cleanliness: "clean",
          workspaceLiveClaimantLookup: "ok",
          safeRepair: expect.objectContaining({ eligible: false, attempted: false, succeeded: false }),
        }),
      },
    });
    const validation = (error as {
      resultJson: {
        workspaceValidation: {
          workspaceLiveClaimants: { issueIdentifier: string; status: string }[];
          safeRepair: { reason: string };
        };
      };
    }).resultJson.workspaceValidation;
    expect(validation.workspaceLiveClaimants).toHaveLength(1);
    expect(validation.workspaceLiveClaimants[0]).toMatchObject({ status: "blocked" });
    expect(validation.safeRepair.reason).toContain("PAP-5497");
    expect(validation.safeRepair.reason).toContain(interactionWakePeer.runId);
    // Nothing moved: the peer's worktree is still on the peer's branch.
    await expect(readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]))
      .resolves.toBe(actualBranch);
    await expect(readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]))
      .resolves.toBe(actualHeadBefore);
  }, 20_000);

  // The test above proves the REFUSAL fires for a lock-free peer, but it proves
  // it against a stub that hands back whatever rows it was given — so it passes
  // just as happily against the lock-only predicate the review rejected. This
  // one asserts the predicate itself: a peer like that is only ever found if the
  // join also matches runs that merely NAME the claimant as their context issue.
  it("matches live runs by context issue as well as by execution lock", async () => {
    const expectedBranch = "PAP-5503-predicate-recorded";
    const actualBranch = "PAP-5503-predicate-sibling";
    const { repoRoot, worktreePath } = await createCleanDivergedSiblingRepo({
      expectedBranch,
      actualBranch,
    });
    const joinConditions: unknown[] = [];

    await captureBranchCoherenceRefusal({
      db: createClaimantLookupDb(
        { kind: "rows", rows: [claimantRow("PAP-5499"), claimantRow("PAP-5500")] },
        { kind: "rows", rows: [liveClaimantRow("PAP-5499")] },
        (condition) => joinConditions.push(condition),
      ),
      repoRoot,
      worktreePath,
      expectedBranch,
    });

    expect(joinConditions.length).toBeGreaterThan(0);
    const columns = collectConditionColumnNames(joinConditions[0]);
    // The lock arms — the predicate `POST /issues/:id/checkout` 409s on.
    expect(columns).toContain("execution_run_id");
    expect(columns).toContain("checkout_run_id");
    // The arm the review added: the generated stored mirror of
    // `context_snapshot ->> 'issueId'`, which is how the platform ties a run to
    // an issue when no lock was ever taken.
    expect(columns).toContain("context_issue_id");
    // Still bounded to non-terminal runs, or every historical run would hold.
    expect(columns).toContain("status");
  }, 20_000);

  // PEN-5493, raised in review on #3380 (Q5). Narrowing the test from a claimant
  // COUNT to a liveness one makes the `git checkout` arm reachable for a shared
  // worktree at all — on master `claimants > 1` refused before it, so a peer
  // claiming between the sample and the mutation was unreachable. It is now
  // reachable for every shared worktree quiescent at sample time, and `git
  // checkout` is not a safe loser: it carries non-conflicting uncommitted edits
  // across branches rather than refusing. So liveness is re-read immediately
  // before the mutation. This drives exactly that interleaving — quiescent when
  // eligibility was decided, a live peer by the time the branch would move.
  it("refuses at the last moment when a peer claims the worktree between eligibility and checkout", async () => {
    const expectedBranch = "PAP-5501-race-recorded";
    const actualBranch = "PAP-5501-race-sibling";
    const { repoRoot, worktreePath } = await createCleanDivergedSiblingRepo({
      expectedBranch,
      actualBranch,
    });
    const actualHeadBefore = await readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]);
    const latecomer = liveClaimantRow("PAP-5502");

    const error = await captureBranchCoherenceRefusal({
      db: createClaimantLookupDb(
        {
          kind: "rows",
          rows: Array.from({ length: 4 }, (_unused, index) => claimantRow(`PAP-57${index}`)),
        },
        // Quiescent when eligibility was computed; a live peer by the re-read.
        [{ kind: "rows", rows: [] }, { kind: "rows", rows: [latecomer] }],
      ),
      repoRoot,
      worktreePath,
      expectedBranch,
    });

    const validation = (error as {
      resultJson: {
        workspaceValidation: {
          safeRepair: { eligible: boolean; attempted: boolean; succeeded: boolean; reason: string };
        };
      };
    }).resultJson.workspaceValidation;
    // Eligible AND attempted — this is not the eligibility refusal. Reading it
    // as one would hide the race the re-read exists to catch.
    expect(validation.safeRepair).toMatchObject({
      eligible: true,
      attempted: true,
      succeeded: false,
    });
    expect(validation.safeRepair.reason).toContain("PAP-5502");
    expect(validation.safeRepair.reason).toContain(latecomer.runId);
    // The branch did not move, so the latecomer's worktree is untouched.
    await expect(readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]))
      .resolves.toBe(actualBranch);
    await expect(readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]))
      .resolves.toBe(actualHeadBefore);
  }, 20_000);

  // PEN-5493: the liveness lookup takes the same fail-closed posture as the
  // claimant lookup it narrows (BLO-32628) and for the same reason — database
  // stress co-occurs with the workspace thrash that produces contention, so a
  // liveness test that evaporates under load is not a liveness test. Without
  // this, a query error would read as "nobody is live" and ENABLE the repair the
  // guard exists to withhold, which is strictly worse than the count it replaced.
  it("refuses safe repair when the live-claimant lookup fails", async () => {
    const expectedBranch = "PAP-5496-livefail-recorded";
    const actualBranch = "PAP-5496-livefail-sibling";
    const { repoRoot, worktreePath } = await createCleanDivergedSiblingRepo({
      expectedBranch,
      actualBranch,
    });
    const actualHeadBefore = await readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]);

    const error = await captureBranchCoherenceRefusal({
      db: createClaimantLookupDb(
        { kind: "rows", rows: [claimantRow("PAP-5497")] },
        { kind: "reject" },
      ),
      repoRoot,
      worktreePath,
      expectedBranch,
    });

    expect(error).toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          workspaceClaimantLookup: "ok",
          workspaceLiveClaimantLookup: "failed",
          workspaceLiveClaimants: null,
          safeRepair: expect.objectContaining({
            eligible: false,
            reason: "execution workspace live-claimant lookup failed, so contention could not be ruled out",
          }),
        }),
      },
    });
    await expect(readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]))
      .resolves.toBe(actualBranch);
    await expect(readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]))
      .resolves.toBe(actualHeadBefore);
  }, 20_000);

  // PEN-5493: a null source issue means the liveness query cannot exclude THIS
  // run's own execution lock, and in this path our own lock is always held — so
  // "no other live claimant" is unprovable rather than true. Eligibility falls
  // back to the pre-PEN-5493 claimant count there, so this case behaves exactly
  // as master did.
  //
  // That fallback is per-case, and the change as a whole is NOT strictly more
  // permissive — an earlier draft of this file claimed it was, and the review
  // on #3380 showed otherwise. Two cases refuse where master allowed: a source
  // issue not itself bound to the workspace gives `claimants = 1` (master
  // eligible) against one live peer (refused now), and the pre-checkout
  // re-read refuses a peer that arrives after eligibility was decided. Both
  // move in the safe direction, which is the point — but "never newly refuses"
  // was the wrong summary of it.
  it("falls back to the claimant count when there is no source issue to exclude", async () => {
    const expectedBranch = "PAP-5498-nosource-recorded";
    const actualBranch = "PAP-5498-nosource-sibling";
    const { repoRoot, worktreePath } = await createCleanDivergedSiblingRepo({
      expectedBranch,
      actualBranch,
    });

    const error = await captureBranchCoherenceRefusal({
      db: createClaimantLookupDb({
        kind: "rows",
        rows: [claimantRow("PAP-5499"), claimantRow("PAP-5500")],
      }),
      repoRoot,
      worktreePath,
      expectedBranch,
      withoutSourceIssue: true,
    });

    expect(error).toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          workspaceLiveClaimantLookup: "not-computable",
          workspaceLiveClaimants: null,
          safeRepair: expect.objectContaining({
            eligible: false,
            reason: expect.stringContaining("claimed by 2 non-terminal issues"),
          }),
        }),
      },
    });
  }, 20_000);

  // BLO-32628, retargeted by PEN-5493: both claimant queries take one row past
  // their sample limit so a saturated result reads as "at least N" rather than
  // rendering the cap as an exact count. A refusal message that looks precise
  // and is wrong at scale is the same diagnosability defect as omitting the
  // fact altogether. The refusing list is now the live one, so the lower-bound
  // assertion follows it there; the diagnostic claimant list is capped too.
  it("reports a saturated claimant sample as a lower bound rather than an exact count", async () => {
    const expectedBranch = "PAP-465-saturated-recorded";
    const actualBranch = "PAP-465-saturated-sibling";
    const { repoRoot, worktreePath } = await createCleanDivergedSiblingRepo({
      expectedBranch,
      actualBranch,
    });

    const error = await captureBranchCoherenceRefusal({
      db: createClaimantLookupDb(
        {
          kind: "rows",
          // One more than the sample limit, which is what the extra selected row
          // detects. Twelve would read identically, and that is the point.
          rows: Array.from({ length: 11 }, (_unused, index) => claimantRow(`PAP-5${index}`)),
        },
        {
          kind: "rows",
          rows: Array.from({ length: 11 }, (_unused, index) => liveClaimantRow(`PAP-5${index}`)),
        },
      ),
      repoRoot,
      worktreePath,
      expectedBranch,
    });

    expect(error).toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          workspaceClaimantLookup: "ok",
          workspaceLiveClaimantLookup: "ok",
          safeRepair: expect.objectContaining({
            eligible: false,
            reason: expect.stringContaining("in use by at least 10 other non-terminal issues"),
          }),
        }),
      },
    });
    // Both samples are capped even though each query read one row past the cap.
    const validation = (error as {
      resultJson: {
        workspaceValidation: { workspaceClaimants: unknown[]; workspaceLiveClaimants: unknown[] };
      };
    }).resultJson.workspaceValidation;
    expect(validation.workspaceClaimants).toHaveLength(10);
    expect(validation.workspaceLiveClaimants).toHaveLength(10);
  }, 20_000);

  // BLO-32628 / AC 4: eligibility checks several independent facts but only the
  // first failing one reaches `safeRepair.reason`. Here contention and
  // held-elsewhere are BOTH true and contention wins, so before
  // `expectedBranchWorktreePath` was recorded unconditionally the held-elsewhere
  // fact was absent from the payload entirely and that combination was not
  // diagnosable from the evidence alone.
  it("records the worktree holding the recorded branch even when contention refuses first", async () => {
    const expectedBranch = "PAP-466-both-recorded";
    const actualBranch = "PAP-466-both-sibling";
    const { repoRoot, worktreePath } = await createCleanDivergedSiblingRepo({
      expectedBranch,
      actualBranch,
      holdRecordedBranchInMainWorktree: true,
    });

    const error = await captureBranchCoherenceRefusal({
      db: createClaimantLookupDb(
        {
          kind: "rows",
          rows: [claimantRow("PAP-466"), claimantRow("PAP-467")],
        },
        { kind: "rows", rows: [liveClaimantRow("PAP-467")] },
      ),
      repoRoot,
      worktreePath,
      expectedBranch,
    });

    expect(error).toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          // Contention wins the ordering...
          safeRepair: expect.objectContaining({
            eligible: false,
            reason: expect.stringContaining("in use by 1 other non-terminal issue"),
          }),
          // ...and the losing precondition is still on the payload.
          expectedBranchWorktreePath: expect.any(String),
        }),
      },
    });

    // The recorded path really is the main checkout holding the branch. Compare
    // through realpath: the payload keeps git's own path and the fixture root
    // can reach the same directory through a symlinked temp dir.
    const heldPath = (error as {
      resultJson: { workspaceValidation: { expectedBranchWorktreePath: string } };
    }).resultJson.workspaceValidation.expectedBranchWorktreePath;
    expect(await fs.realpath(heldPath)).toBe(await fs.realpath(repoRoot));
  }, 20_000);

  it("classifies persisted git worktree branch incoherence as unknown when the recorded branch was deleted", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-458-deleted-recorded-branch";
    const actualBranch = "PAP-458-actual-work";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, "HEAD"]);
    await runGit(repoRoot, ["branch", "-D", expectedBranch]);

    let error: unknown = null;
    try {
      await ensurePersistedExecutionWorkspaceAvailable({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: "HEAD",
        },
        workspace: {
          id: "execution-workspace-deleted-branch",
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          cwd: worktreePath,
          providerRef: worktreePath,
          projectId: "project-1",
          projectWorkspaceId: "workspace-1",
          repoUrl: null,
          baseRef: "HEAD",
          branchName: expectedBranch,
        },
        issue: {
          id: "issue-deleted-branch",
          identifier: "PAP-458",
          title: "Classify deleted branch ancestry",
        },
        agent: {
          id: "agent-1",
          name: "Codex Coder",
          companyId: "company-1",
        },
        enableWorkspaceBranchReconcileForward: true,
      });
    } catch (err) {
      error = err;
    }

    expect(error).toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason: "git_worktree_branch_incoherence",
          sourceIssueId: "issue-deleted-branch",
          sourceIdentifier: "PAP-458",
          executionWorkspaceId: "execution-workspace-deleted-branch",
          expectedBranch,
          actualBranch,
          cleanliness: "clean",
          provenance: expect.objectContaining({
            expectedBranchExists: false,
            actualBranchExists: true,
            expectedHeadSha: null,
            sameHead: false,
            ancestryVerdict: "unknown",
            plainLanguageReason: expect.stringContaining("missing a resolvable HEAD commit"),
          }),
          safeRepair: expect.objectContaining({
            eligible: false,
            attempted: false,
            succeeded: false,
            reason: "expected branch does not exist",
          }),
        }),
      },
    });
  }, 15_000);

  it("restores the recorded branch instead of adopting same-content rewritten history", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-459-recorded-content";
    const actualBranch = "PAP-459-rewritten-content";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await runGit(repoRoot, ["checkout", "-b", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "same-content.txt"), "same content\n", "utf8");
    await runGit(repoRoot, ["add", "same-content.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add content on recorded branch"]);
    await runGit(repoRoot, ["checkout", "main"]);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, "main"]);
    await fs.writeFile(path.join(worktreePath, "same-content.txt"), "same content\n", "utf8");
    await runGit(worktreePath, ["add", "same-content.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add content on rewritten branch"]);

    await expectPersistedBranchMismatchRepaired({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      issueId: "issue-rewritten-history",
      executionWorkspaceId: "execution-workspace-rewritten-history",
    });
  }, 15_000);

  it("restores the recorded branch instead of adopting an unrelated task branch", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-459-recorded-task";
    const actualBranch = "PAP-999-unrelated-task";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await runGit(repoRoot, ["checkout", "-b", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "recorded-task.txt"), "recorded task work\n", "utf8");
    await runGit(repoRoot, ["add", "recorded-task.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add recorded task work"]);
    await runGit(repoRoot, ["checkout", "main"]);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, "main"]);
    await fs.writeFile(path.join(worktreePath, "unrelated-task.txt"), "unrelated task work\n", "utf8");
    await runGit(worktreePath, ["add", "unrelated-task.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add unrelated task work"]);

    await expectPersistedBranchMismatchRepaired({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      issueId: "issue-unrelated-task",
      executionWorkspaceId: "execution-workspace-unrelated-task",
    });
  }, 15_000);

  it("restores the recorded branch instead of adopting a live branch that is behind it", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-459-recorded-ahead";
    const actualBranch = "PAP-459-live-behind";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, expectedBranch]);

    await runGit(repoRoot, ["checkout", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "recorded-ahead.txt"), "recorded branch moved ahead\n", "utf8");
    await runGit(repoRoot, ["add", "recorded-ahead.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Move recorded branch ahead"]);
    await runGit(repoRoot, ["checkout", "main"]);

    await expectPersistedBranchMismatchRepaired({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      issueId: "issue-live-behind",
      executionWorkspaceId: "execution-workspace-live-behind",
    });
  }, 15_000);

  it("does not reuse a missing persisted local filesystem workspace", async () => {
    const baseCwd = await makeTempDir("paperclip-workspace-base-");
    const missingCwd = path.join(baseCwd, "missing-workspace");

    const restored = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: null,
        repoUrl: null,
        repoRef: null,
      },
      workspace: {
        mode: "shared_workspace",
        strategyType: "project_primary",
        cwd: missingCwd,
        providerRef: null,
        projectId: "project-1",
        projectWorkspaceId: null,
        repoUrl: null,
        baseRef: null,
        branchName: null,
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-453",
        title: "Missing local workspace",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(restored).toBeNull();
  });

  it("reprovisions an existing persisted git worktree before manual control starts it", async () => {
    const repoRoot = await createTempRepo();
    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "scripts", "restore.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "printf 'reprovisioned\\n' > .paperclip-restored-state",
      ].join("\n"),
      "utf8",
    );
    await fs.chmod(path.join(repoRoot, "scripts", "restore.sh"), 0o755);
    await runGit(repoRoot, ["add", "scripts/restore.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add reprovision script"]);

    const initial = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/restore.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-452",
        title: "Reprovision persisted worktree",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await fs.rm(path.join(initial.cwd, ".paperclip-restored-state"), { force: true });

    await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: initial.cwd,
        providerRef: initial.worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: initial.branchName,
        config: {
          provisionCommand: "bash ./scripts/restore.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-452",
        title: "Reprovision persisted worktree",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await expect(fs.readFile(path.join(initial.cwd, ".paperclip-restored-state"), "utf8")).resolves.toBe("reprovisioned\n");
  }, 120_000);

  it("rebinds a stale shared project_primary cwd to the managed checkout when the persisted cwd is not a git repo", async () => {
    const paperclipHome = await makeTempDir("paperclip-rebind-home-");
    const previousHome = process.env.PAPERCLIP_HOME;
    const previousInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "default";
    try {
      const companyId = "company-rebind-1";
      const projectId = "project-rebind-1";
      const repoUrl = "https://example.test/Blockcast/paperclip.git";

      const managedCwd = path.resolve(
        paperclipHome,
        "instances",
        "default",
        "projects",
        companyId,
        projectId,
        "paperclip",
      );
      await fs.mkdir(managedCwd, { recursive: true });
      await runGit(managedCwd, ["init"]);
      await runGit(managedCwd, ["remote", "add", "origin", repoUrl]);
      await runGit(managedCwd, ["config", "user.email", "paperclip@example.com"]);
      await runGit(managedCwd, ["config", "user.name", "Paperclip Test"]);
      await fs.writeFile(path.join(managedCwd, "README.md"), "managed\n", "utf8");
      await runGit(managedCwd, ["add", "README.md"]);
      await runGit(managedCwd, ["commit", "-m", "managed checkout"]);

      const staleCwd = path.resolve(
        paperclipHome,
        "instances",
        "default",
        "projects",
        companyId,
        projectId,
        "_default",
      );
      await fs.mkdir(staleCwd, { recursive: true });

      const realized = await ensurePersistedExecutionWorkspaceAvailable({
        base: {
          baseCwd: managedCwd,
          source: "project_primary",
          projectId,
          workspaceId: "workspace-rebind-1",
          repoUrl,
          repoRef: "master",
        },
        workspace: {
          mode: "shared_workspace",
          strategyType: "project_primary",
          cwd: staleCwd,
          providerRef: null,
          projectId,
          projectWorkspaceId: "workspace-rebind-1",
          repoUrl,
          baseRef: "master",
          branchName: null,
        },
        issue: {
          id: "issue-rebind-1",
          identifier: "PAP-REBIND-1",
          title: "Stale shared workspace cwd",
        },
        agent: {
          id: "agent-rebind-1",
          name: "Codex Coder",
          companyId,
        },
      });

      expect(realized).not.toBeNull();
      expect(realized?.cwd).toBe(managedCwd);
      expect(realized?.strategy).toBe("project_primary");
      expect(realized?.source).toBe("project_primary");
      expect(realized?.warnings.some((w) => w.includes("Rebound stale shared workspace cwd"))).toBe(true);
    } finally {
      if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousHome;
      if (previousInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
      else process.env.PAPERCLIP_INSTANCE_ID = previousInstanceId;
      await fs.rm(paperclipHome, { recursive: true, force: true });
    }
  }, 120_000);

  it("leaves a shared project_primary cwd alone when it already contains the expected git checkout", async () => {
    const repoRoot = await createTempRepo();
    const realized = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-rebind-noop",
        workspaceId: "workspace-rebind-noop",
        repoUrl: "https://example.test/Blockcast/paperclip.git",
        repoRef: "master",
      },
      workspace: {
        mode: "shared_workspace",
        strategyType: "project_primary",
        cwd: repoRoot,
        providerRef: null,
        projectId: "project-rebind-noop",
        projectWorkspaceId: "workspace-rebind-noop",
        repoUrl: "https://example.test/Blockcast/paperclip.git",
        baseRef: "master",
        branchName: null,
      },
      issue: null,
      agent: {
        id: "agent-rebind-noop",
        name: "Codex Coder",
        companyId: "company-rebind-noop",
      },
    });

    expect(realized?.cwd).toBe(repoRoot);
    expect(realized?.warnings).toEqual([]);
  });

  it("keeps the checkout it has when the server's git refuses the managed checkout", async () => {
    const repoUrl = "https://example.test/Blockcast/paperclip.git";
    const paperclipHome = await makeTempDir("paperclip-managed-refused-home-");
    vi.stubEnv("PAPERCLIP_HOME", paperclipHome);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
    try {
      const managedCwd = path.resolve(paperclipHome, "instances", "default", "projects", "company-refused", "project-refused", "paperclip");
      await fs.mkdir(managedCwd, { recursive: true });
      await runGit(managedCwd, ["init"]);
      await runGit(managedCwd, ["remote", "add", "origin", repoUrl]);
      await runGit(managedCwd, ["config", "filter.a=b.clean", "cat"]);
      const notUsed = `Managed checkout "${managedCwd}" was not used: git: refusing to use this repository: its config sets "filter.a=b.clean"`;
      const repoRoot = await createTempRepo();
      await runGit(repoRoot, ["remote", "add", "origin", repoUrl]);
      const agent = { id: "agent-refused", name: "Codex Coder", companyId: "company-refused" };
      const base = {
        baseCwd: repoRoot,
        source: "project_primary" as const,
        projectId: "project-refused",
        workspaceId: "workspace-refused",
        repoUrl,
        repoRef: "master",
      };
      const persisted = (cwd: string) =>
        ensurePersistedExecutionWorkspaceAvailable({
          base,
          workspace: {
            mode: "shared_workspace",
            strategyType: "project_primary",
            cwd,
            providerRef: null,
            projectId: "project-refused",
            projectWorkspaceId: "workspace-refused",
            repoUrl,
            baseRef: "master",
            branchName: null,
          },
          issue: null,
          agent,
        });
      const fresh = () => realizeExecutionWorkspace({ base, config: {}, issue: null, agent });

      for (const realized of [await persisted(repoRoot), await fresh()]) {
        expect(realized?.cwd).toBe(repoRoot);
        expect(realized?.warnings).toEqual([expect.stringContaining(notUsed)]);
      }

      // Neither can be used, so the error names both reasons.
      await expect(persisted(await makeTempDir("paperclip-no-checkout-"))).rejects.toMatchObject({
        name: "WorkspaceRepoMismatchError",
        message: expect.stringMatching(/found no git repository in .* was not used: git: refusing/),
      });
      await runGit(repoRoot, ["remote", "set-url", "origin", "https://example.test/Blockcast/other.git"]);
      for (const attempt of [() => persisted(repoRoot), fresh]) {
        await expect(attempt()).rejects.toMatchObject({
          name: "WorkspaceRepoMismatchError",
          message: expect.stringMatching(/ is checked out from .* was not used: git: refusing/),
        });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it("rebinds a reused shared project_primary cwd when its git origin is wrong and the managed checkout is verified", async () => {
    const repoRoot = await createTempRepo();
    await runGit(repoRoot, ["remote", "add", "origin", "https://example.test/Blockcast/Network-Operator-Portal.git"]);
    const paperclipHome = await makeTempDir("paperclip-rebind-existing-home-");
    const previousHome = process.env.PAPERCLIP_HOME;
    const previousInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "default";
    const managedCwd = path.resolve(paperclipHome, "instances", "default", "projects", "company-repo-mismatch", "project-repo-mismatch", "paperclip");
    await fs.mkdir(path.dirname(managedCwd), { recursive: true });
    const managedFixture = await createTempRepoWithSubmodule();
    await fs.rename(managedFixture.repoRoot, managedCwd);
    // The rebind only accepts an origin-verified managed checkout, so the
    // fixture needs the expected remote or findVerified...Checkout returns null.
    await runGit(managedCwd, ["remote", "add", "origin", "https://example.test/Blockcast/paperclip.git"]);

    const previousGitAllowProtocol = process.env.GIT_ALLOW_PROTOCOL;
    try {
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      process.env.GIT_ALLOW_PROTOCOL = "file";
      const realized = await ensurePersistedExecutionWorkspaceAvailable({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-repo-mismatch",
          workspaceId: "workspace-repo-mismatch",
          repoUrl: "https://example.test/Blockcast/paperclip.git",
          repoRef: "master",
        },
        workspace: {
          mode: "shared_workspace",
          strategyType: "project_primary",
          cwd: repoRoot,
          providerRef: null,
          projectId: "project-repo-mismatch",
          projectWorkspaceId: "workspace-repo-mismatch",
          repoUrl: "https://example.test/Blockcast/paperclip.git",
          baseRef: "master",
          branchName: null,
        },
        issue: {
          id: "issue-repo-mismatch",
          identifier: "PAP-REPO-MISMATCH",
          title: "Wrong repo workspace",
        },
        agent: {
          id: "agent-repo-mismatch",
          name: "Codex Coder",
          companyId: "company-repo-mismatch",
        },
        recorder,
      });
      expect(realized?.cwd).toBe(managedCwd);
      expect(realized?.warnings.some((warning) => warning.includes(repoRoot) && warning.includes(managedCwd))).toBe(true);
      expect(realized?.warnings).toContain(`Initialized git submodules before starting: ${managedFixture.submodulePath}`);
      expect(operations.some((operation) => operation.metadata?.action === "repair_uninitialized_submodules")).toBe(true);
    } finally {
      if (previousGitAllowProtocol === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
      else process.env.GIT_ALLOW_PROTOCOL = previousGitAllowProtocol;
      if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousHome;
      if (previousInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
      else process.env.PAPERCLIP_INSTANCE_ID = previousInstanceId;
      await fs.rm(paperclipHome, { recursive: true, force: true });
    }
  });

  it("rebinds a freshly realized project_primary cwd to a verified managed checkout", async () => {
    const repoRoot = await createTempRepo();
    await runGit(repoRoot, ["remote", "add", "origin", "https://example.test/Blockcast/Network-Operator-Portal.git"]);
    const paperclipHome = await makeTempDir("paperclip-rebind-fresh-home-");
    const previousHome = process.env.PAPERCLIP_HOME;
    const previousInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "default";
    const managedCwd = path.resolve(paperclipHome, "instances", "default", "projects", "company-fresh-repo-mismatch", "project-fresh-repo-mismatch", "paperclip");
    await fs.mkdir(path.dirname(managedCwd), { recursive: true });
    const managedFixture = await createTempRepoWithSubmodule();
    await fs.rename(managedFixture.repoRoot, managedCwd);
    // The rebind only accepts an origin-verified managed checkout, so the
    // fixture needs the expected remote or findVerified...Checkout returns null.
    await runGit(managedCwd, ["remote", "add", "origin", "https://example.test/Blockcast/paperclip.git"]);

    const previousGitAllowProtocol = process.env.GIT_ALLOW_PROTOCOL;
    try {
      process.env.GIT_ALLOW_PROTOCOL = "file";
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      const realized = await realizeExecutionWorkspace({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-fresh-repo-mismatch",
          workspaceId: "workspace-fresh-repo-mismatch",
          repoUrl: "https://example.test/Blockcast/paperclip.git",
          repoRef: "master",
        },
        config: {},
        issue: {
          id: "issue-fresh-repo-mismatch",
          identifier: "PAP-FRESH-REPO-MISMATCH",
          title: "Wrong fresh repo workspace",
        },
        agent: {
          id: "agent-fresh-repo-mismatch",
          name: "Codex Coder",
          companyId: "company-fresh-repo-mismatch",
        },
        recorder,
      });
      expect(realized.cwd).toBe(managedCwd);
      expect(realized.warnings.some((warning) => warning.includes(repoRoot) && warning.includes(managedCwd))).toBe(true);
      expect(realized.warnings).toContain(`Initialized git submodules before starting: ${managedFixture.submodulePath}`);
      expect(operations.some((operation) => operation.metadata?.action === "repair_uninitialized_submodules")).toBe(true);
    } finally {
      if (previousGitAllowProtocol === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
      else process.env.GIT_ALLOW_PROTOCOL = previousGitAllowProtocol;
      if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousHome;
      if (previousInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
      else process.env.PAPERCLIP_INSTANCE_ID = previousInstanceId;
      await fs.rm(paperclipHome, { recursive: true, force: true });
    }
  });

  it("rejects a reused shared project_primary cwd when the managed checkout has the wrong origin", async () => {
    const repoRoot = await createTempRepo();
    await runGit(repoRoot, ["remote", "add", "origin", "https://example.test/Blockcast/Network-Operator-Portal.git"]);
    const paperclipHome = await makeTempDir("paperclip-rebind-wrong-managed-home-");
    const previousHome = process.env.PAPERCLIP_HOME;
    const previousInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "default";
    const managedCwd = path.resolve(
      paperclipHome,
      "instances",
      "default",
      "projects",
      "company-wrong-managed-repo",
      "project-wrong-managed-repo",
      "paperclip",
    );
    await fs.mkdir(managedCwd, { recursive: true });
    await runGit(managedCwd, ["init"]);
    await runGit(managedCwd, ["remote", "add", "origin", "https://example.test/Blockcast/trafficcontrol.git"]);

    try {
      await expect(ensurePersistedExecutionWorkspaceAvailable({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-wrong-managed-repo",
          workspaceId: "workspace-wrong-managed-repo",
          repoUrl: "https://example.test/Blockcast/paperclip.git",
          repoRef: "master",
        },
        workspace: {
          mode: "shared_workspace",
          strategyType: "project_primary",
          cwd: repoRoot,
          providerRef: null,
          projectId: "project-wrong-managed-repo",
          projectWorkspaceId: "workspace-wrong-managed-repo",
          repoUrl: "https://example.test/Blockcast/paperclip.git",
          baseRef: "master",
          branchName: null,
        },
        issue: {
          id: "issue-wrong-managed-repo",
          identifier: "PAP-WRONG-MANAGED-REPO",
          title: "Wrong managed repo workspace",
        },
        agent: {
          id: "agent-wrong-managed-repo",
          name: "Codex Coder",
          companyId: "company-wrong-managed-repo",
        },
      })).rejects.toMatchObject({
        code: "workspace_repo_mismatch",
        name: WorkspaceRepoMismatchError.name,
      });
    } finally {
      if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousHome;
      if (previousInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
      else process.env.PAPERCLIP_INSTANCE_ID = previousInstanceId;
      await fs.rm(paperclipHome, { recursive: true, force: true });
    }
  });

  it("rejects a freshly realized project_primary cwd when no verified managed checkout exists", async () => {
    const repoRoot = await createTempRepo();
    await runGit(repoRoot, ["remote", "add", "origin", "https://example.test/Blockcast/Network-Operator-Portal.git"]);

    await expect(realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-fresh-repo-mismatch-no-managed",
        workspaceId: "workspace-fresh-repo-mismatch-no-managed",
        repoUrl: "https://example.test/Blockcast/paperclip.git",
        repoRef: "master",
      },
      config: {},
      issue: {
        id: "issue-fresh-repo-mismatch-no-managed",
        identifier: "PAP-FRESH-REPO-MISMATCH-NO-MANAGED",
        title: "Wrong fresh repo workspace without managed checkout",
      },
      agent: {
        id: "agent-fresh-repo-mismatch-no-managed",
        name: "Codex Coder",
        companyId: "company-fresh-repo-mismatch-no-managed",
      },
    })).rejects.toMatchObject({
      code: "workspace_repo_mismatch",
      name: WorkspaceRepoMismatchError.name,
    });
  });

  // BLO-31487: these submodule-inspection cases share one git-shim fixture, but
  // they used to sit here as a bare run of sibling `it()`s. Membership was
  // therefore carried by prose -- `-t submodule` selected them only because each
  // title happened to contain the word -- so a rename silently dropped a case,
  // and the count guard stayed green anyway because a submodule-titled test
  // outside the cluster made up the difference. The block name carries membership
  // now: `-t "submodule inspection"` selects exactly these, whatever the
  // individual cases are called.
  //
  // "repairs worktree submodules before running provision commands" is
  // deliberately left outside: it exercises provision-command ordering, not the
  // inspection path, and shares none of this fixture.
  describe("submodule inspection", () => {
    // Budget rationale for this whole block (BLO-22985).
    //
    // The stall cases drive a `git` shim that records its invocation in a
    // counter file and *then* blocks on `sleep 30`. The probe times out and
    // SIGKILLs the process group, so every counted invocation is racing its own
    // kill: if a loaded host has not scheduled the shim as far as the counter
    // write within `timeoutMs`, the call happens but is never recorded and the
    // count assertion is short by one. At `timeoutMs: 300` that window is a few
    // process spawns wide, and merge-queue CI closed it -- run 34841655169
    // ejected an innocent PR on `expected '2' to be '3'` at the salvaged-stall
    // case. `2_000` gives the shim ~6.7x more room while leaving the probe 15x
    // clear of the 30s stall, so the timeout being tested still fires decisively
    // rather than racing the stall it is supposed to outlive.
    //
    // The stall cases carry `120_000`, matching the sibling repair case below.
    // Vitest honors a per-test timeout over the global in both directions (see
    // `server/vitest.config.ts`), so the 60_000 global is a default, not a
    // ceiling. Measured unloaded on a 64-core host, the slowest of these is the
    // salvaged-stall case at ~7.2s -- of which ~6s is the three 2_000ms probe
    // timeouts and only ~1.2s is real `git` work -- so 120_000 is ~16x clear
    // unloaded, and still ~5.8x clear of the 20.8s that case took under
    // merge-queue contention. A cap is a runtime bound, not the invariant:
    // every case here fails on its assertions when the behaviour regresses --
    // a fail-open override degrades a healthy checkout immediately, long before
    // any cap -- so a generous cap removes flake without removing coverage.
    //
    // The cases that do not touch the probe knobs run in under ~1.1s and carry
    // no explicit cap at all: the global already gives them ~55x.
    it("repairs a de-initialized submodule whose gitdir still points at its old remote", async () => {
      const oldRemote = await createTempRepo("main");
      const newRemote = await makeTempDir("paperclip-submodule-moved-");
      await runGit(newRemote, ["clone", "-q", oldRemote, "."]);
      await runGit(newRemote, ["config", "user.email", "paperclip@example.com"]);
      await runGit(newRemote, ["config", "user.name", "Paperclip Test"]);
      await fs.writeFile(path.join(newRemote, "codec.txt"), "codec fixture\n", "utf8");
      await runGit(newRemote, ["add", "codec.txt"]);
      await runGit(newRemote, ["commit", "-m", "Commit the old remote does not have"]);
      const pin = await readGit(newRemote, ["rev-parse", "HEAD"]);

      // Built without `git submodule`, which the agent git wrapper refuses.
      const repoRoot = await createTempRepo("main");
      await fs.mkdir(path.join(repoRoot, ".git", "modules", "vendor"), { recursive: true });
      await runGit(repoRoot, ["clone", "-q", `--separate-git-dir=.git/modules/vendor/codec`, oldRemote, "vendor/codec"]);
      await fs.rm(path.join(repoRoot, "vendor/codec/.git"));
      await fs.rm(path.join(repoRoot, "vendor/codec/README.md"));
      await fs.writeFile(
        path.join(repoRoot, ".gitmodules"),
        // git ignores the `..` section; the repair must too instead of failing on it.
        `[submodule ".."]\n\tpath = vendor/codec\n\turl = ${newRemote}\n` +
          `[submodule "vendor/codec"]\n\tpath = vendor/codec\n\turl = ${newRemote}\n`,
        "utf8",
      );
      await runGit(repoRoot, ["config", "submodule.vendor/codec.url", oldRemote]);
      await runGit(repoRoot, ["add", ".gitmodules"]);
      await runGit(repoRoot, ["update-index", "--add", "--cacheinfo", `160000,${pin},vendor/codec`]);
      await runGit(repoRoot, ["commit", "-m", "Pin a commit that only the new remote has"]);

      const previousGitAllowProtocol = process.env.GIT_ALLOW_PROTOCOL;
      process.env.GIT_ALLOW_PROTOCOL = "file";
      try {
        await realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-moved",
            workspaceId: "workspace-submodule-moved",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: { id: "issue-submodule-moved", identifier: "PAP-SUBMODULE-MOVED", title: "Moved submodule" },
          agent: { id: "agent-submodule-moved", name: "Codex Coder", companyId: "company-submodule-moved" },
        });
      } finally {
        if (previousGitAllowProtocol === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
        else process.env.GIT_ALLOW_PROTOCOL = previousGitAllowProtocol;
      }

      await expect(fs.readFile(path.join(repoRoot, "vendor/codec/codec.txt"), "utf8")).resolves.toBe("codec fixture\n");
    }, 120_000);

    it("repairs a nested submodule whose gitdir still points at its old remote under a de-initialized parent", async () => {
      const oldInner = await createTempRepo("main");
      const newInner = await makeTempDir("paperclip-submodule-nested-moved-");
      await runGit(newInner, ["clone", "-q", oldInner, "."]);
      await runGit(newInner, ["config", "user.email", "paperclip@example.com"]);
      await runGit(newInner, ["config", "user.name", "Paperclip Test"]);
      await fs.writeFile(path.join(newInner, "inner.txt"), "inner fixture\n", "utf8");
      await runGit(newInner, ["add", "inner.txt"]);
      await runGit(newInner, ["commit", "-m", "Commit the old remote does not have"]);

      const zlibRepo = await createTempRepo("main");
      await fs.writeFile(path.join(zlibRepo, "zlib.txt"), "zlib fixture\n", "utf8");
      await runGit(zlibRepo, ["add", "zlib.txt"]);
      await runGit(zlibRepo, ["commit", "-m", "Add zlib"]);
      const zlibPin = await readGit(zlibRepo, ["rev-parse", "HEAD"]);

      const codecRepo = await createTempRepo("main");
      const commitInnerPin = async (url: string, pin: string) => {
        await fs.writeFile(
          path.join(codecRepo, ".gitmodules"),
          `[submodule "inner"]\n\tpath = inner\n\turl = ${url}\n` +
            `[submodule "zz"]\n\tpath = zz\n\turl = ${zlibRepo}\n`,
          "utf8",
        );
        await runGit(codecRepo, ["add", ".gitmodules"]);
        await runGit(codecRepo, ["update-index", "--add", "--cacheinfo", `160000,${zlibPin},zz`]);
        await runGit(codecRepo, ["update-index", "--add", "--cacheinfo", `160000,${pin},inner`]);
        await runGit(codecRepo, ["commit", "-m", "Pin inner"]);
        return readGit(codecRepo, ["rev-parse", "HEAD"]);
      };
      await commitInnerPin(oldInner, await readGit(oldInner, ["rev-parse", "HEAD"]));
      const codecPin = await commitInnerPin(newInner, await readGit(newInner, ["rev-parse", "HEAD"]));

      // Gitdirs left behind by an earlier checkout, built without `git submodule`.
      const repoRoot = await createTempRepo("main");
      const scratch = await makeTempDir("paperclip-submodule-nested-scratch-");
      await fs.mkdir(path.join(repoRoot, ".git/modules/vendor"), { recursive: true });
      // Two parents with the same problem: repairing one must not look like no progress.
      for (const parent of ["codec", "second"]) {
        const gitDir = path.join(repoRoot, ".git/modules/vendor", parent);
        await runGit(scratch, ["clone", "-q", `--separate-git-dir=${gitDir}`, codecRepo, parent]);
        await runGit(scratch, ["--git-dir", gitDir, "config", "submodule.inner.url", oldInner]);
        await fs.mkdir(path.join(gitDir, "modules"));
        await runGit(scratch, ["clone", "-q", `--separate-git-dir=${gitDir}/modules/inner`, oldInner, `${parent}-inner`]);
      }

      // A sibling that sorts after codec: cloned by the failing update, but not checked out by it.
      // Checked out but inactive, so git reports it missing too. Its edit must survive.
      await runGit(repoRoot, ["clone", "-q", `--separate-git-dir=.git/modules/vendor/alpha`, zlibRepo, "vendor/alpha"]);
      await fs.writeFile(path.join(repoRoot, "vendor/alpha/zlib.txt"), "uncommitted work\n", "utf8");

      await fs.writeFile(
        path.join(repoRoot, ".gitmodules"),
        `[submodule "vendor/alpha"]\n\tpath = vendor/alpha\n\turl = ${zlibRepo}\n` +
          `[submodule "vendor/codec"]\n\tpath = vendor/codec\n\turl = ${codecRepo}\n` +
          `[submodule "vendor/second"]\n\tpath = vendor/second\n\turl = ${codecRepo}\n` +
          `[submodule "vendor/zlib"]\n\tpath = vendor/zlib\n\turl = ${zlibRepo}\n`,
        "utf8",
      );
      await runGit(repoRoot, ["config", "submodule.vendor/codec.url", codecRepo]);
      await runGit(repoRoot, ["config", "submodule.vendor/second.url", codecRepo]);
      await runGit(repoRoot, ["config", "submodule.vendor/zlib.url", zlibRepo]);
      await runGit(repoRoot, ["add", ".gitmodules"]);
      await runGit(repoRoot, ["update-index", "--add", "--cacheinfo", `160000,${codecPin},vendor/codec`]);
      await runGit(repoRoot, ["update-index", "--add", "--cacheinfo", `160000,${codecPin},vendor/second`]);
      await runGit(repoRoot, ["update-index", "--add", "--cacheinfo", `160000,${zlibPin},vendor/zlib`]);
      await runGit(repoRoot, ["update-index", "--add", "--cacheinfo", `160000,${zlibPin},vendor/alpha`]);
      await runGit(repoRoot, ["commit", "-m", "Pin codec and zlib"]);

      const previousGitAllowProtocol = process.env.GIT_ALLOW_PROTOCOL;
      process.env.GIT_ALLOW_PROTOCOL = "file";
      try {
        await realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-nested-moved",
            workspaceId: "workspace-submodule-nested-moved",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: { id: "issue-submodule-nested-moved", identifier: "PAP-SUBMODULE-NESTED", title: "Nested moved submodule" },
          agent: { id: "agent-submodule-nested-moved", name: "Codex Coder", companyId: "company-submodule-nested-moved" },
        });
      } finally {
        if (previousGitAllowProtocol === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
        else process.env.GIT_ALLOW_PROTOCOL = previousGitAllowProtocol;
      }

      for (const parent of ["codec", "second"]) {
        await expect(fs.readFile(path.join(repoRoot, "vendor", parent, "inner/inner.txt"), "utf8")).resolves.toBe("inner fixture\n");
      }
      await expect(fs.readFile(path.join(repoRoot, "vendor/zlib/zlib.txt"), "utf8")).resolves.toBe("zlib fixture\n");
      await expect(fs.readFile(path.join(repoRoot, "vendor/codec/zz/zlib.txt"), "utf8")).resolves.toBe("zlib fixture\n");
      await expect(fs.readFile(path.join(repoRoot, "vendor/alpha/zlib.txt"), "utf8")).resolves.toBe("uncommitted work\n");
    }, 120_000);

    it("checks out submodules an earlier failed repair cloned but left empty", async () => {
      const codecRepo = await createTempRepo("main");
      // A pin the codec remote does not have yet, so the first repair fails on it.
      const newerCodec = await makeTempDir("paperclip-submodule-leftover-newer-");
      await runGit(newerCodec, ["clone", "-q", codecRepo, "."]);
      await runGit(newerCodec, ["config", "user.email", "paperclip@example.com"]);
      await runGit(newerCodec, ["config", "user.name", "Paperclip Test"]);
      await fs.writeFile(path.join(newerCodec, "codec.txt"), "codec fixture\n", "utf8");
      await runGit(newerCodec, ["add", "codec.txt"]);
      await runGit(newerCodec, ["commit", "-m", "Add codec"]);
      const codecPin = await readGit(newerCodec, ["rev-parse", "HEAD"]);

      const zlibRepo = await createTempRepo("main");
      await fs.writeFile(path.join(zlibRepo, "zlib.txt"), "zlib fixture\n", "utf8");
      await runGit(zlibRepo, ["add", "zlib.txt"]);
      await runGit(zlibRepo, ["commit", "-m", "Add zlib"]);
      const zlibPin = await readGit(zlibRepo, ["rev-parse", "HEAD"]);

      const repoRoot = await createTempRepo("main");
      await fs.writeFile(
        path.join(repoRoot, ".gitmodules"),
        `[submodule "vendor/codec"]\n\tpath = vendor/codec\n\turl = ${codecRepo}\n` +
          `[submodule "vendor/zlib"]\n\tpath = vendor/zlib\n\turl = ${zlibRepo}\n`,
        "utf8",
      );
      await runGit(repoRoot, ["add", ".gitmodules"]);
      await runGit(repoRoot, ["update-index", "--add", "--cacheinfo", `160000,${codecPin},vendor/codec`]);
      await runGit(repoRoot, ["update-index", "--add", "--cacheinfo", `160000,${zlibPin},vendor/zlib`]);
      await runGit(repoRoot, ["commit", "-m", "Pin codec and zlib"]);

      const realize = () =>
        realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-leftover",
            workspaceId: "workspace-submodule-leftover",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: { id: "issue-submodule-leftover", identifier: "PAP-SUBMODULE-LEFTOVER", title: "Leftover clones" },
          agent: { id: "agent-submodule-leftover", name: "Codex Coder", companyId: "company-submodule-leftover" },
        });
      const read = (file: string) => fs.readFile(path.join(repoRoot, file), "utf8");

      // End the first repair before its retry, as a timeout or server restart would.
      const realGit = (await resolveServerGitInvocation([], repoRoot)).command;
      const shimPath = path.join(await makeTempDir("paperclip-submodule-leftover-shim-"), "git");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `case "$*" in`,
          `  *"submodule update"*) touch "$0.updated" ;;`,
          `  *"submodule sync"*)`,
          `    if [ -e "$0.updated" ] && [ ! -e "$0.interrupted" ]; then`,
          `      touch "$0.interrupted"`,
          `      echo "fatal: interrupted" >&2`,
          "      exit 128",
          "    fi",
          "    ;;",
          "esac",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      process.env.PAPERCLIP_SERVER_GIT = shimPath;

      const previousGitAllowProtocol = process.env.GIT_ALLOW_PROTOCOL;
      process.env.GIT_ALLOW_PROTOCOL = "file";
      try {
        await expect(realize()).rejects.toThrow("fatal: interrupted");
        await expect(fs.readdir(path.join(repoRoot, "vendor/zlib"))).resolves.toEqual([".git"]);

        await runGit(codecRepo, ["fetch", "-q", newerCodec, "main:newer"]);
        await realize();
        await expect(read("vendor/codec/codec.txt")).resolves.toBe("codec fixture\n");
        await expect(read("vendor/zlib/zlib.txt")).resolves.toBe("zlib fixture\n");

        // Emptied after a checkout: someone's uncommitted deletion, not a leftover.
        await fs.rm(path.join(repoRoot, "vendor/zlib/zlib.txt"));
        await fs.rm(path.join(repoRoot, "vendor/zlib/README.md"));
        await realize();
        await expect(fs.readdir(path.join(repoRoot, "vendor/zlib"))).resolves.toEqual([".git"]);
      } finally {
        if (previousGitAllowProtocol === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
        else process.env.GIT_ALLOW_PROTOCOL = previousGitAllowProtocol;
      }
    }, 120_000);

    it("fails instead of passing a file a checkout wrote only part of", async () => {
      const zlib = await zlibFixture();
      const content = "a".repeat(64 * 1024);
      await fs.writeFile(path.join(zlib.repo, "big.txt"), content, "utf8");
      await runGit(zlib.repo, ["add", "big.txt"]);
      await runGit(zlib.repo, ["commit", "-m", "Add big file"]);
      const pin = await readGit(zlib.repo, ["rev-parse", "HEAD"]);
      const repoRoot = await superprojectPinning({ "vendor/zlib": { repo: zlib.repo, pin } });
      // A file-size limit on the first update stands in for a full disk.
      const shimPath = path.join(await makeTempDir("paperclip-submodule-short-write-shim-"), "git");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `case "$*" in`,
          `  *"submodule update"*)`,
          `    if [ ! -e "$0.limited" ]; then touch "$0.limited"; trap '' XFSZ; ulimit -f 32; fi ;;`,
          "esac",
          `exec ${JSON.stringify((await resolveServerGitInvocation([], process.cwd())).command)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      process.env.PAPERCLIP_SERVER_GIT = shimPath;
      const big = path.join(repoRoot, "vendor/zlib/big.txt");

      await expect(realizeSubmodules(repoRoot)).rejects.toThrow("big.txt");
      await expect(realizeSubmodules(repoRoot)).rejects.toThrow("big.txt");

      await fs.rm(big);
      await realizeSubmodules(repoRoot);
      await expect(fs.readFile(big, "utf8")).resolves.toBe(content);
    }, 120_000);

    it("keeps an edit another run made in a submodule between two repair attempts", async () => {
      const zlibRepo = await createTempRepo("main");
      await fs.writeFile(path.join(zlibRepo, "zlib.txt"), "zlib fixture\n", "utf8");
      await runGit(zlibRepo, ["add", "zlib.txt"]);
      await runGit(zlibRepo, ["commit", "-m", "Add zlib"]);
      const pin = await readGit(zlibRepo, ["rev-parse", "HEAD"]);

      const repoRoot = await createTempRepo("main");
      await fs.writeFile(
        path.join(repoRoot, ".gitmodules"),
        `[submodule "vendor/zlib"]\n\tpath = vendor/zlib\n\turl = ${zlibRepo}\n`,
        "utf8",
      );
      await runGit(repoRoot, ["add", ".gitmodules"]);
      await runGit(repoRoot, ["update-index", "--add", "--cacheinfo", `160000,${pin},vendor/zlib`]);
      await runGit(repoRoot, ["commit", "-m", "Pin zlib"]);

      // The binary the server itself would run, so the shim forwards past the PATH wrapper.
      const realGit = (await resolveServerGitInvocation([], repoRoot)).command;
      const shimPath = path.join(await makeTempDir("paperclip-submodule-concurrent-shim-"), "git");
      const gitDir = path.join(repoRoot, ".git/modules/vendor/zlib");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `case "$*" in`,
          `  *"submodule update"*)`,
          `    if [ ! -e "$0.failed" ]; then`,
          `      touch "$0.failed"`,
          `      mkdir -p ${JSON.stringify(path.dirname(gitDir))}`,
          `      ${JSON.stringify(realGit)} clone -q --separate-git-dir=${JSON.stringify(gitDir)} ${JSON.stringify(zlibRepo)} vendor/zlib`,
          `      echo "uncommitted work" > vendor/zlib/zlib.txt`,
          `      echo "fatal: transient" >&2`,
          "      exit 128",
          "    fi",
          "    ;;",
          "esac",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      process.env.PAPERCLIP_SERVER_GIT = shimPath;

      const previousGitAllowProtocol = process.env.GIT_ALLOW_PROTOCOL;
      process.env.GIT_ALLOW_PROTOCOL = "file";
      try {
        await realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-concurrent",
            workspaceId: "workspace-submodule-concurrent",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: { id: "issue-submodule-concurrent", identifier: "PAP-SUBMODULE-CONCURRENT", title: "Concurrent edit" },
          agent: { id: "agent-submodule-concurrent", name: "Codex Coder", companyId: "company-submodule-concurrent" },
        });
      } finally {
        if (previousGitAllowProtocol === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
        else process.env.GIT_ALLOW_PROTOCOL = previousGitAllowProtocol;
      }

      await expect(fs.readFile(path.join(repoRoot, "vendor/zlib/zlib.txt"), "utf8")).resolves.toBe("uncommitted work\n");
    }, 120_000);

    async function superprojectPinning(submodules: Record<string, { repo: string; pin: string }>) {
      const repoRoot = await createTempRepo("main");
      await fs.writeFile(
        path.join(repoRoot, ".gitmodules"),
        Object.entries(submodules)
          .map(([name, { repo }]) => `[submodule "${name}"]\n\tpath = ${name}\n\turl = ${repo}\n`)
          .join(""),
        "utf8",
      );
      await runGit(repoRoot, ["add", ".gitmodules"]);
      for (const [name, { pin }] of Object.entries(submodules)) {
        await runGit(repoRoot, ["update-index", "--add", "--cacheinfo", `160000,${pin},${name}`]);
      }
      await runGit(repoRoot, ["commit", "-m", "Pin submodules"]);
      await fs.mkdir(path.join(repoRoot, ".git/modules/vendor"), { recursive: true });
      return repoRoot;
    }

    async function zlibFixture() {
      const repo = await createTempRepo("main");
      await fs.writeFile(path.join(repo, "zlib.txt"), "zlib fixture\n", "utf8");
      await runGit(repo, ["add", "zlib.txt"]);
      await runGit(repo, ["commit", "-m", "Add zlib"]);
      return { repo, pin: await readGit(repo, ["rev-parse", "HEAD"]) };
    }

    async function realizeSubmodules(repoRoot: string, recorder?: WorkspaceOperationRecorder) {
      const previousGitAllowProtocol = process.env.GIT_ALLOW_PROTOCOL;
      process.env.GIT_ALLOW_PROTOCOL = "file";
      try {
        return await realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-restore",
            workspaceId: "workspace-submodule-restore",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: { id: "issue-submodule-restore", identifier: "PAP-SUBMODULE-RESTORE", title: "Restore submodules" },
          agent: { id: "agent-submodule-restore", name: "Codex Coder", companyId: "company-submodule-restore" },
          recorder,
        });
      } finally {
        if (previousGitAllowProtocol === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
        else process.env.GIT_ALLOW_PROTOCOL = previousGitAllowProtocol;
      }
    }

    // zlib.txt sorts after trigger.bin, whose smudge filter runs `smudge`, so a checkout that fails
    // there has written some files and not others.
    async function partialCheckoutFixture(smudge: string) {
      const zlib = await zlibFixture();
      await fs.mkdir(path.join(zlib.repo, "zz"));
      await fs.writeFile(path.join(zlib.repo, "zz/last.txt"), "last\n", "utf8");
      await fs.writeFile(path.join(zlib.repo, "trigger.bin"), "trigger\n", "utf8");
      await fs.writeFile(path.join(zlib.repo, ".gitattributes"), "trigger.bin filter=paperclip-test\n", "utf8");
      await runGit(zlib.repo, ["add", "-A"]);
      await runGit(zlib.repo, ["commit", "-m", "Add filtered file"]);
      const pin = await readGit(zlib.repo, ["rev-parse", "HEAD"]);
      // The pin is behind the branch tip, so the clone's HEAD is not the commit being checked out.
      for (const file of ["README.md", "zlib.txt", "zz/last.txt"]) {
        await fs.writeFile(path.join(zlib.repo, file), "newer\n", "utf8");
      }
      await runGit(zlib.repo, ["commit", "-am", "Move on"]);
      const repoRoot = await superprojectPinning({ "vendor/zlib": { repo: zlib.repo, pin } });

      const once = path.join(await makeTempDir("paperclip-submodule-partial-filter-"), "ran");
      const script = `${once}.sh`;
      await fs.writeFile(script, `[ -e "${once}" ] || { : > "${once}"; ${smudge}; }\nexec cat\n`, "utf8");
      vi.stubEnv("GIT_CONFIG_COUNT", "3");
      Object.entries({ smudge: `sh ${script}`, clean: "cat", required: "true" }).forEach(([key, value], index) => {
        vi.stubEnv(`GIT_CONFIG_KEY_${index}`, `filter.paperclip-test.${key}`);
        vi.stubEnv(`GIT_CONFIG_VALUE_${index}`, value);
      });
      return { repoRoot, read: (file: string) => fs.readFile(path.join(repoRoot, "vendor/zlib", file), "utf8") };
    }

    it("restores the files a submodule checkout never wrote before it died", async () => {
      // A required filter failing is fatal to git: no index is written at all.
      const { repoRoot, read } = await partialCheckoutFixture("exit 1");
      try {
        await realizeSubmodules(repoRoot);
        await expect(read("zlib.txt")).resolves.toBe("zlib fixture\n");
        await expect(read("zz/last.txt")).resolves.toBe("last\n");
        await expect(read("trigger.bin")).resolves.toBe("trigger\n");
      } finally {
        vi.unstubAllEnvs();
      }
    }, 120_000);

    // Root writes into a read-only directory, so the failure cannot be staged.
    it.skipIf(process.getuid?.() === 0)("fails every run until the files a checkout could not write are restored", async () => {
      // A write error is not fatal: git writes the index, exits non-zero and skips the file next time.
      const { repoRoot, read } = await partialCheckoutFixture("mkdir zz && chmod 500 zz");
      const locked = path.join(repoRoot, "vendor/zlib/zz");
      try {
        await expect(realizeSubmodules(repoRoot)).rejects.toThrow("zz/last.txt");
        // The submodule now reads as healthy; the next run must not take that at its word.
        await expect(realizeSubmodules(repoRoot)).rejects.toThrow("zz/last.txt");

        await fs.chmod(locked, 0o755);
        await fs.rm(path.join(repoRoot, "vendor/zlib/zlib.txt"));
        await realizeSubmodules(repoRoot);
        await expect(read("zz/last.txt")).resolves.toBe("last\n");
        // Written by git and deleted by someone since: left alone.
        await expect(read("zlib.txt")).rejects.toThrow("ENOENT");
      } finally {
        await fs.chmod(locked, 0o755).catch(() => {});
        vi.unstubAllEnvs();
      }
    }, 120_000);

    it("keeps edited files in a populated submodule that has no index", async () => {
      const zlib = await zlibFixture();
      await fs.writeFile(path.join(zlib.repo, "absent.txt"), "absent\n", "utf8");
      await runGit(zlib.repo, ["add", "absent.txt"]);
      await runGit(zlib.repo, ["commit", "-m", "Add absent"]);
      zlib.pin = await readGit(zlib.repo, ["rev-parse", "HEAD"]);
      const repoRoot = await superprojectPinning({ "vendor/zlib": zlib });
      await runGit(repoRoot, ["clone", "-q", "--no-checkout", "--separate-git-dir=.git/modules/vendor/zlib", zlib.repo, "vendor/zlib"]);
      const submodule = path.join(repoRoot, "vendor/zlib");
      await fs.writeFile(path.join(submodule, "README.md"), "my notes\n", "utf8");
      await fs.writeFile(path.join(submodule, "zlib.txt"), "edited by hand\n", "utf8");

      await expect(realizeSubmodules(repoRoot)).rejects.toThrow("partly written files: README.md, zlib.txt");

      await expect(fs.readFile(path.join(submodule, "README.md"), "utf8")).resolves.toBe("my notes\n");
      await expect(fs.readFile(path.join(submodule, "zlib.txt"), "utf8")).resolves.toBe("edited by hand\n");
      await expect(fs.readFile(path.join(submodule, "absent.txt"), "utf8")).resolves.toBe("absent\n");
    }, 120_000);

    it("keeps the sparse checkout of a submodule that has no index", async () => {
      const zlib = await zlibFixture();
      const repoRoot = await superprojectPinning({ "vendor/zlib": zlib });
      await runGit(repoRoot, ["clone", "-q", "--no-checkout", "--separate-git-dir=.git/modules/vendor/zlib", zlib.repo, "vendor/zlib"]);
      const submodule = path.join(repoRoot, "vendor/zlib");
      await runGit(submodule, ["config", "core.sparseCheckout", "true"]);
      await fs.writeFile(path.join(repoRoot, ".git/modules/vendor/zlib/info/sparse-checkout"), "/zlib.txt\n", "utf8");
      // A file already there, or the empty directory is checked out by `checkout -f` instead.
      await fs.writeFile(path.join(submodule, "zlib.txt"), "zlib fixture\n", "utf8");

      // The first reapply fails, after the index is built: a later pass must still apply it.
      const shimPath = path.join(await makeTempDir("paperclip-submodule-sparse-shim-"), "git");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `case "$*" in`,
          `  *"sparse-checkout reapply"*)`,
          `    if [ ! -e "$0.failed" ]; then touch "$0.failed"; echo "fatal: interrupted" >&2; exit 128; fi ;;`,
          "esac",
          `exec ${JSON.stringify((await resolveServerGitInvocation([], process.cwd())).command)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      process.env.PAPERCLIP_SERVER_GIT = shimPath;
      try {
        await realizeSubmodules(repoRoot);
        await expect(fs.stat(`${shimPath}.failed`)).resolves.toBeDefined();
      } finally {
        vi.unstubAllEnvs();
      }

      await expect(fs.readFile(path.join(submodule, "zlib.txt"), "utf8")).resolves.toBe("zlib fixture\n");
      await expect(fs.stat(path.join(submodule, "README.md"))).rejects.toThrow("ENOENT");
    }, 120_000);

    it("does not fail a healthy workspace when the repair marker cannot be looked up", async () => {
      const { repoRoot } = await createTempRepoWithSubmodule({ removeCheckout: false });
      const shimPath = path.join(await makeTempDir("paperclip-submodule-marker-shim-"), "git");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `case "$*" in *paperclip-submodule-repair*) echo "fatal: interrupted" >&2; exit 128 ;; esac`,
          `exec ${JSON.stringify((await resolveServerGitInvocation([], process.cwd())).command)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      process.env.PAPERCLIP_SERVER_GIT = shimPath;
      try {
        await expect(realizeSubmodules(repoRoot)).resolves.toMatchObject({
          warnings: [expect.stringContaining("could not check for an unfinished submodule repair")],
        });
      } finally {
        vi.unstubAllEnvs();
      }
    }, 120_000);

    it("does not fail a populated submodule with a stale index lock and nothing to repair", async () => {
      const zlib = await zlibFixture();
      const repoRoot = await superprojectPinning({ "vendor/zlib": zlib });
      await realizeSubmodules(repoRoot);
      // A changed mtime gives the refresh something to write, which the lock refuses.
      await fs.utimes(path.join(repoRoot, "vendor/zlib/zlib.txt"), new Date(0), new Date(0));
      await fs.writeFile(path.join(repoRoot, ".git/modules/vendor/zlib/index.lock"), "held\n", "utf8");
      const marker = path.join(repoRoot, ".git/paperclip-submodule-repair");
      await fs.writeFile(marker, "vendor/zlib", "utf8");

      await realizeSubmodules(repoRoot);

      await expect(fs.stat(marker)).rejects.toThrow("ENOENT");
    }, 120_000);

    it("restores and reports the other submodules when one holds partly written files", async () => {
      const zlib = await zlibFixture();
      const repoRoot = await superprojectPinning({ "vendor/a": zlib, "vendor/b": zlib });
      for (const name of ["a", "b"]) {
        await runGit(repoRoot, ["clone", "-q", "--no-checkout", `--separate-git-dir=.git/modules/vendor/${name}`, zlib.repo, `vendor/${name}`]);
        await fs.writeFile(path.join(repoRoot, "vendor", name, "zlib.txt"), "edited by hand\n", "utf8");
      }

      await expect(realizeSubmodules(repoRoot)).rejects.toThrow(
        /Submodule vendor\/a may hold partly written files: zlib\.txt\. Submodule vendor\/b may hold partly written files: zlib\.txt/,
      );
      await expect(fs.stat(path.join(repoRoot, "vendor/b/README.md"))).resolves.toBeDefined();
    }, 120_000);

    it("keeps a ref to commits on a detached HEAD that a repair moves off", async () => {
      const zlib = await zlibFixture();
      const repoRoot = await superprojectPinning({ "vendor/a": zlib, "vendor/b": zlib, "vendor/c": zlib });
      await realizeSubmodules(repoRoot);
      const commits: string[] = [];
      for (const name of ["a", "b", "c"]) {
        const submodule = path.join(repoRoot, "vendor", name);
        const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
        await runGit(submodule, [...identity, "commit", "-q", "--allow-empty", "-m", `local ${name}`]);
        commits.push(await readGit(submodule, ["rev-parse", "HEAD"]));
      }
      // `a` is moved by `submodule update`, `b` by the rebuild of its missing index, and `c`, whose
      // checkout is gone, by `update --init` reconnecting its gitdir.
      await fs.rm(path.join(repoRoot, ".git/modules/vendor/b/index"));
      await fs.rm(path.join(repoRoot, "vendor/c"), { recursive: true });
      await fs.writeFile(path.join(repoRoot, ".git/paperclip-submodule-repair"), "vendor/a\0vendor/b", "utf8");
      // After a rename, `a`'s checkout still uses the gitdir named for the old one.
      await runGit(repoRoot, ["config", "-f", ".gitmodules", "--rename-section", "submodule.vendor/a", "submodule.renamed"]);

      await realizeSubmodules(repoRoot);

      for (const [index, name] of ["a", "b", "c"].entries()) {
        const submodule = path.join(repoRoot, "vendor", name);
        await expect(readGit(submodule, ["rev-parse", "HEAD"])).resolves.toBe(zlib.pin);
        await expect(
          readGit(submodule, ["for-each-ref", "--format=%(refname)", "--contains", commits[index]!]),
        ).resolves.toBe(`refs/paperclip/repair-saved/${commits[index]}`);
      }
    }, 120_000);

    // A submodule whose checkout holds a commit only its detached HEAD knows, listed for repair.
    async function detachedCommitToRepair() {
      const zlib = await zlibFixture();
      const repoRoot = await superprojectPinning({ "vendor/a": zlib });
      await realizeSubmodules(repoRoot);
      const submodule = path.join(repoRoot, "vendor/a");
      const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
      await runGit(submodule, [...identity, "commit", "-q", "--allow-empty", "-m", "local"]);
      const commit = await readGit(submodule, ["rev-parse", "HEAD"]);
      const gitDir = path.join(repoRoot, ".git/modules/vendor/a");
      await fs.writeFile(path.join(repoRoot, ".git/paperclip-submodule-repair"), "vendor/a", "utf8");
      return { repoRoot, submodule, gitDir, commit };
    }

    const savedRefs = (submodule: string, commit: string) =>
      readGit(submodule, ["for-each-ref", "--format=%(refname)", "--contains", commit]);

    it("repairs past a damaged gitdir that the repair cannot move", async () => {
      const { repoRoot, submodule, commit } = await detachedCommitToRepair();
      const removed = path.join(repoRoot, ".git/modules/removed");
      await fs.mkdir(removed);
      await fs.writeFile(path.join(removed, "HEAD"), `${commit}\n`, "utf8");
      await fs.writeFile(path.join(removed, "config"), "[broken", "utf8");

      await realizeSubmodules(repoRoot);

      await expect(savedRefs(submodule, commit)).resolves.toBe(`refs/paperclip/repair-saved/${commit}`);
    }, 120_000);

    it("stops the repair when a gitdir it can move cannot be read", async () => {
      const { repoRoot, submodule, gitDir, commit } = await detachedCommitToRepair();
      await fs.symlink("modules", path.join(gitDir, "modules"));

      await expect(realizeSubmodules(repoRoot)).rejects.toThrow("ELOOP");
      await expect(readGit(submodule, ["rev-parse", "HEAD"])).resolves.toBe(commit);
    }, 120_000);

    it.each(["files", "reftable"])("waits for another repair to release the saved ref (%s)", async (format) => {
      vi.stubEnv("GIT_DEFAULT_REF_FORMAT", format);
      const { repoRoot, submodule, gitDir, commit } = await detachedCommitToRepair();
      const lockPath = path.join(
        gitDir,
        format === "files" ? `refs/paperclip/repair-saved/${commit}.lock` : "reftable/tables.list.lock",
      );
      const lock = JSON.stringify(lockPath);
      const shimPath = path.join(await makeTempDir("paperclip-submodule-lock-shim-"), "git");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `case "$*" in *update-ref*) mkdir -p ${JSON.stringify(path.dirname(lockPath))}; : > ${lock}; (sleep 1; rm -f ${lock}) >/dev/null 2>&1 & ;; esac`,
          `exec ${JSON.stringify((await resolveServerGitInvocation([], process.cwd())).command)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      process.env.PAPERCLIP_SERVER_GIT = shimPath;
      try {
        await realizeSubmodules(repoRoot);
      } finally {
        vi.unstubAllEnvs();
      }

      await expect(savedRefs(submodule, commit)).resolves.toBe(`refs/paperclip/repair-saved/${commit}`);
    }, 120_000);

    it("keeps a detached commit of a reftable submodule", async () => {
      vi.stubEnv("GIT_DEFAULT_REF_FORMAT", "reftable");
      try {
        const { repoRoot, submodule, gitDir, commit } = await detachedCommitToRepair();
        await expect(fs.readFile(path.join(gitDir, "HEAD"), "utf8")).resolves.toBe("ref: refs/heads/.invalid\n");

        await realizeSubmodules(repoRoot);

        await expect(savedRefs(submodule, commit)).resolves.toBe(`refs/paperclip/repair-saved/${commit}`);
      } finally {
        vi.unstubAllEnvs();
      }
    }, 120_000);

    it("stops the repair when a reftable HEAD cannot be read", async () => {
      vi.stubEnv("GIT_DEFAULT_REF_FORMAT", "reftable");
      try {
        const { repoRoot, submodule, gitDir, commit } = await detachedCommitToRepair();
        const tables = path.join(gitDir, "reftable/tables.list");
        const shimDir = await makeTempDir("paperclip-submodule-reftable-shim-");
        const shimPath = path.join(shimDir, "git");
        const real = JSON.stringify((await resolveServerGitInvocation([], process.cwd())).command);
        const aside = JSON.stringify(path.join(shimDir, "tables.list"));
        // A transient fault: the table list is unreadable for the first HEAD lookup only.
        await fs.writeFile(
          shimPath,
          [
            "#!/bin/sh",
            `case "$*" in *--work-tree=.*HEAD*) if [ ! -e ${aside} ]; then cp ${JSON.stringify(tables)} ${aside}; echo broken > ${JSON.stringify(tables)}; ${real} "$@"; rc=$?; cp ${aside} ${JSON.stringify(tables)}; exit $rc; fi ;; esac`,
            `exec ${real} "$@"`,
            "",
          ].join("\n"),
          "utf8",
        );
        await fs.chmod(shimPath, 0o755);
        process.env.PAPERCLIP_SERVER_GIT = shimPath;

        await expect(realizeSubmodules(repoRoot)).rejects.toThrow("No such ref: HEAD");
        vi.unstubAllEnvs();
        await expect(readGit(submodule, ["rev-parse", "HEAD"])).resolves.toBe(commit);
      } finally {
        vi.unstubAllEnvs();
      }
    }, 120_000);

    it("leaves the repair marker of another run that recorded the same list", async () => {
      const zlib = await zlibFixture();
      const repoRoot = await superprojectPinning({ "vendor/zlib": zlib });
      const marker = path.join(repoRoot, ".git/paperclip-submodule-repair");
      const shimPath = path.join(await makeTempDir("paperclip-submodule-owner-shim-"), "git");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `case "$*" in *"submodule update"*) printf vendor/zlib > ${JSON.stringify(marker)} ;; esac`,
          `exec ${JSON.stringify((await resolveServerGitInvocation([], process.cwd())).command)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      process.env.PAPERCLIP_SERVER_GIT = shimPath;
      try {
        await realizeSubmodules(repoRoot);
      } finally {
        vi.unstubAllEnvs();
      }

      await expect(fs.readFile(marker, "utf8")).resolves.toBe("vendor/zlib");
    }, 120_000);

    it("keeps a detached commit of a submodule that has its own .git directory", async () => {
      const zlib = await zlibFixture();
      const repoRoot = await superprojectPinning({ "vendor/a": zlib });
      const submodule = path.join(repoRoot, "vendor/a");
      await runGit(repoRoot, ["clone", "-q", zlib.repo, "vendor/a"]);
      await runGit(submodule, ["checkout", "-q", "--detach", zlib.pin]);
      const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
      await runGit(submodule, [...identity, "commit", "-q", "--allow-empty", "-m", "local"]);
      const commit = await readGit(submodule, ["rev-parse", "HEAD"]);
      await fs.writeFile(path.join(repoRoot, ".git/paperclip-submodule-repair"), "vendor/a", "utf8");

      await realizeSubmodules(repoRoot).catch(() => undefined);

      await expect(savedRefs(submodule, commit)).resolves.toBe(`refs/paperclip/repair-saved/${commit}`);
    }, 120_000);

    it("leaves a repair marker that another run rewrote while this one was repairing", async () => {
      const zlib = await zlibFixture();
      const repoRoot = await superprojectPinning({ "vendor/zlib": zlib });
      const marker = path.join(repoRoot, ".git/paperclip-submodule-repair");
      const shimPath = path.join(await makeTempDir("paperclip-submodule-owner-shim-"), "git");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `case "$*" in *"submodule update"*) printf other/path > ${JSON.stringify(marker)} ;; esac`,
          `exec ${JSON.stringify((await resolveServerGitInvocation([], process.cwd())).command)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      process.env.PAPERCLIP_SERVER_GIT = shimPath;
      try {
        await realizeSubmodules(repoRoot);
      } finally {
        vi.unstubAllEnvs();
      }

      await expect(fs.readFile(marker, "utf8")).resolves.toBe("other/path");
    }, 120_000);

    it("reports a marker that cannot be read as a submodule failure when one is uninitialized", async () => {
      const { repoRoot } = await createTempRepoWithSubmodule({ removeCheckout: true });
      await fs.mkdir(path.join(repoRoot, ".git/paperclip-submodule-repair"));

      await expect(realizeSubmodules(repoRoot)).rejects.toThrow(
        /uninitialized or partly restored git submodules, and Paperclip could not check/,
      );
    }, 120_000);

    it("warns when the repair marker cannot be read", async () => {
      const { repoRoot } = await createTempRepoWithSubmodule({ removeCheckout: false });
      await fs.mkdir(path.join(repoRoot, ".git/paperclip-submodule-repair"));

      const { recorder, operations } = createWorkspaceOperationRecorderDouble();

      const { warnings } = await realizeSubmodules(repoRoot, recorder);

      expect(warnings).toEqual([expect.stringContaining("could not check for an unfinished submodule repair")]);
      const degraded = operations.find((op) => op.metadata?.action === "submodule_inspection_degraded");
      expect(degraded?.metadata?.cause).toBe("marker_unreadable");
      expect(degraded?.result.system).toBe(`${warnings[0]}\n`);
      // The status probe ran; the row must not claim it was the skipped command.
      expect(degraded?.command).toBeNull();
      expect(degraded?.metadata?.timeoutMs).toBeUndefined();
    }, 120_000);

    it("says the repair check was skipped when the probe stalls and the marker cannot be read", async () => {
      const { repoRoot } = await createTempRepoWithSubmodule({ removeCheckout: false });
      await fs.mkdir(path.join(repoRoot, ".git/paperclip-submodule-repair"));
      const shimPath = path.join(await makeTempDir("paperclip-submodule-stall-shim-"), "git");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `case "$*" in "submodule status --recursive") exec sleep 30 ;; esac`,
          `exec ${JSON.stringify((await resolveServerGitInvocation([], process.cwd())).command)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      vi.stubEnv("PAPERCLIP_SERVER_GIT", shimPath);
      setSubmoduleInspectSettingsForTests({ timeoutMs: 2_000, attempts: 1, retryDelayMs: 1 });
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      try {
        const { warnings } = await realizeSubmodules(repoRoot, recorder);

        expect(warnings).toEqual([expect.stringContaining("could not check for an unfinished submodule repair")]);
        const degraded = operations.find((op) => op.metadata?.action === "submodule_inspection_degraded");
        expect(degraded?.metadata?.reason).toContain("could not check for an unfinished submodule repair");
      } finally {
        setSubmoduleInspectSettingsForTests(null);
        vi.unstubAllEnvs();
      }
    }, 120_000);

    // With `update = merge`, a HEAD that already contains the pin makes `submodule update` do nothing,
    // so a half-built index would be reported as repaired.
    it("finishes a missing index that an earlier pass could not finish", async () => {
      const { repoRoot, read } = await partialCheckoutFixture("exit 1");
      await runGit(repoRoot, ["config", "submodule.vendor/zlib.update", "merge"]);
      const shimPath = path.join(await makeTempDir("paperclip-submodule-update-ref-shim-"), "git");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `case "$*" in`,
          `  *"update-ref --no-deref HEAD"*)`,
          `    if [ ! -e "$0.failed" ]; then touch "$0.failed"; echo "fatal: interrupted" >&2; exit 128; fi ;;`,
          "esac",
          `exec ${JSON.stringify((await resolveServerGitInvocation([], process.cwd())).command)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      process.env.PAPERCLIP_SERVER_GIT = shimPath;
      try {
        await realizeSubmodules(repoRoot);
        await expect(read("zlib.txt")).resolves.toBe("zlib fixture\n");
        await expect(read("zz/last.txt")).resolves.toBe("last\n");
      } finally {
        vi.unstubAllEnvs();
      }
    }, 120_000);

    it("leaves staged, unmerged and intent-to-add entries of a submodule alone", async () => {
      const zlib = await zlibFixture();
      await fs.writeFile(path.join(zlib.repo, "gone.txt"), "gone\n", "utf8");
      await runGit(zlib.repo, ["add", "gone.txt"]);
      await runGit(zlib.repo, ["commit", "-m", "Add gone"]);
      const pin = await readGit(zlib.repo, ["rev-parse", "HEAD"]);
      for (const side of ["base", "theirs"]) {
        await runGit(zlib.repo, ["checkout", "-q", "-B", side, pin]);
        await fs.writeFile(path.join(zlib.repo, "gone.txt"), `${side}\n`, "utf8");
        await runGit(zlib.repo, ["commit", "-am", side]);
      }
      await runGit(zlib.repo, ["checkout", "-q", "main"]);
      const repoRoot = await superprojectPinning({ "vendor/zlib": { repo: zlib.repo, pin } });
      await runGit(repoRoot, ["clone", "-q", "--separate-git-dir=.git/modules/vendor/zlib", zlib.repo, "vendor/zlib"]);
      const submodule = path.join(repoRoot, "vendor/zlib");
      const file = (name: string) => path.join(submodule, name);
      // Unmerged, then deleted.
      await runGit(submodule, ["read-tree", "-m", "origin/base", "HEAD", "origin/theirs"]);
      await fs.rm(file("gone.txt"));
      // Staged, then edited again.
      await fs.writeFile(file("zlib.txt"), "staged\n", "utf8");
      await runGit(submodule, ["add", "zlib.txt"]);
      await fs.writeFile(file("zlib.txt"), "staged, then more\n", "utf8");
      await fs.writeFile(file("new.txt"), "intent\n", "utf8");
      await runGit(submodule, ["add", "-N", "new.txt"]);

      await realizeSubmodules(repoRoot);

      await expect(fs.readFile(file("zlib.txt"), "utf8")).resolves.toBe("staged, then more\n");
      await expect(fs.readFile(file("new.txt"), "utf8")).resolves.toBe("intent\n");
      await expect(fs.stat(file("gone.txt"))).rejects.toThrow("ENOENT");
    }, 120_000);

    it("restores under a hand-cloned parent and keeps a staged deletion", async () => {
      const zlib = await zlibFixture();
      const codec = await createTempRepo("main");
      await fs.writeFile(path.join(codec, ".gitmodules"), `[submodule "zz"]\n\tpath = zz\n\turl = ${zlib.repo}\n`, "utf8");
      await runGit(codec, ["add", ".gitmodules"]);
      await runGit(codec, ["update-index", "--add", "--cacheinfo", `160000,${zlib.pin},zz`]);
      await runGit(codec, ["commit", "-m", "Pin zz"]);
      const repoRoot = await superprojectPinning({
        "vendor/alpha": zlib,
        "vendor/codec": { repo: codec, pin: await readGit(codec, ["rev-parse", "HEAD"]) },
      });

      // Cloned by hand, so `.git` is a directory; its nested submodule was never checked out.
      await runGit(repoRoot, ["clone", "-q", codec, "vendor/codec"]);
      const codecDir = path.join(repoRoot, "vendor/codec");
      await fs.mkdir(path.join(codecDir, ".git/modules"), { recursive: true });
      await runGit(codecDir, ["clone", "-q", "--no-checkout", "--separate-git-dir=.git/modules/zz", zlib.repo, "zz"]);
      // Checked out but inactive, with everything staged for deletion.
      await runGit(repoRoot, ["clone", "-q", "--separate-git-dir=.git/modules/vendor/alpha", zlib.repo, "vendor/alpha"]);
      await runGit(path.join(repoRoot, "vendor/alpha"), ["rm", "-r", "-q", "."]);

      await realizeSubmodules(repoRoot);

      await expect(fs.readFile(path.join(codecDir, "zz/zlib.txt"), "utf8")).resolves.toBe("zlib fixture\n");
      await expect(fs.readdir(path.join(repoRoot, "vendor/alpha"))).resolves.toEqual([".git"]);
    }, 120_000);

    it("keeps a staged submodule pointer that diff config would hide", async () => {
      const zlib = await zlibFixture();
      const codec = await createTempRepo("main");
      await fs.writeFile(path.join(codec, ".gitmodules"), `[submodule "zz"]\n\tpath = zz\n\turl = ${zlib.repo}\n`, "utf8");
      await runGit(codec, ["add", ".gitmodules"]);
      await runGit(codec, ["update-index", "--add", "--cacheinfo", `160000,${zlib.pin},zz`]);
      await runGit(codec, ["commit", "-m", "Pin zz"]);
      await runGit(zlib.repo, ["commit", "--allow-empty", "-m", "Next zlib"]);
      const next = await readGit(zlib.repo, ["rev-parse", "HEAD"]);
      const repoRoot = await superprojectPinning({
        "vendor/codec": { repo: codec, pin: await readGit(codec, ["rev-parse", "HEAD"]) },
      });

      // Inactive, holding only `.git`, with a new pointer for `zz` staged.
      await runGit(repoRoot, ["clone", "-q", "--no-checkout", "--separate-git-dir=.git/modules/vendor/codec", codec, "vendor/codec"]);
      const codecDir = path.join(repoRoot, "vendor/codec");
      await runGit(codecDir, ["read-tree", "HEAD"]);
      await runGit(codecDir, ["update-index", "--cacheinfo", `160000,${next},zz`]);
      await runGit(codecDir, ["config", "diff.ignoreSubmodules", "all"]);

      await realizeSubmodules(repoRoot).catch(() => {});

      await expect(readGit(codecDir, ["ls-files", "--stage", "zz"])).resolves.toContain(next);
    }, 120_000);

    it("still updates when a checkout fails before the update, then checks out", async () => {
      const zlib = await zlibFixture();
      const repoRoot = await superprojectPinning({ "vendor/zlib": zlib });
      await runGit(repoRoot, ["clone", "-q", "--no-checkout", "--separate-git-dir=.git/modules/vendor/zlib", zlib.repo, "vendor/zlib"]);

      const realGit = (await resolveServerGitInvocation([], repoRoot)).command;
      const shimPath = path.join(await makeTempDir("paperclip-submodule-checkout-shim-"), "git");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `case "$*" in`,
          `  *"submodule update"*) touch "$0.updated" ;;`,
          `  *"checkout -f"*)`,
          `    if [ ! -e "$0.updated" ]; then echo "fatal: not yet" >&2; exit 128; fi`,
          "    ;;",
          "esac",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      process.env.PAPERCLIP_SERVER_GIT = shimPath;

      await realizeSubmodules(repoRoot);

      await expect(fs.readFile(path.join(repoRoot, "vendor/zlib/zlib.txt"), "utf8")).resolves.toBe("zlib fixture\n");
    }, 120_000);

    it("fails when a checkout cannot write the submodule's files", async () => {
      const zlib = await zlibFixture();
      const repoRoot = await superprojectPinning({ "vendor/zlib": zlib });
      await runGit(repoRoot, ["clone", "-q", "--no-checkout", "--separate-git-dir=.git/modules/vendor/zlib", zlib.repo, "vendor/zlib"]);
      const submodule = path.join(repoRoot, "vendor/zlib");
      await fs.chmod(submodule, 0o555);

      try {
        await expect(realizeSubmodules(repoRoot)).rejects.toThrow("unable to create file zlib.txt");
      } finally {
        await fs.chmod(submodule, 0o755);
      }
    }, 120_000);

    it("never checks out through a .git file whose worktree is elsewhere", async () => {
      const zlib = await zlibFixture();
      const repoRoot = await superprojectPinning({ "vendor/zlib": zlib });
      await runGit(repoRoot, ["clone", "-q", "--no-checkout", "--separate-git-dir=.git/modules/vendor/zlib", zlib.repo, "vendor/zlib"]);
      const elsewhere = await makeTempDir("paperclip-submodule-elsewhere-");
      await fs.writeFile(path.join(elsewhere, "zlib.txt"), "keep\n", "utf8");
      await runGit(repoRoot, ["config", "--file", ".git/modules/vendor/zlib/config", "core.worktree", elsewhere]);

      // `submodule update` may rewrite core.worktree, so the run itself can succeed.
      await realizeSubmodules(repoRoot).catch(() => {});

      await expect(fs.readFile(path.join(elsewhere, "zlib.txt"), "utf8")).resolves.toBe("keep\n");
    }, 120_000);

    it("fails on a never-checked-out clone whose gitdir is outside modules/", async () => {
      const zlib = await zlibFixture();
      const repoRoot = await superprojectPinning({ "vendor/zlib": zlib });
      const gitDir = path.join(await makeTempDir("paperclip-submodule-gitdir-"), "zlib.git");
      await runGit(repoRoot, ["clone", "-q", "--no-checkout", `--separate-git-dir=${gitDir}`, zlib.repo, "vendor/zlib"]);

      await expect(realizeSubmodules(repoRoot)).rejects.toThrow("pointing outside its checkout");
    }, 120_000);

    it("leaves the superproject alone when a submodule has a broken .git directory", async () => {
      const repoRoot = await createTempRepo("main");
      await fs.writeFile(path.join(repoRoot, ".gitmodules"), `[submodule "vendor/codec"]\n\tpath = vendor/codec\n\turl = ${repoRoot}\n`, "utf8");
      const pin = await readGit(repoRoot, ["rev-parse", "HEAD"]);
      await runGit(repoRoot, ["add", ".gitmodules"]);
      await runGit(repoRoot, ["update-index", "--add", "--cacheinfo", `160000,${pin},vendor/codec`]);
      await runGit(repoRoot, ["commit", "-m", "Pin a submodule"]);
      await fs.mkdir(path.join(repoRoot, "vendor/codec/.git"), { recursive: true });
      await fs.writeFile(path.join(repoRoot, "README.md"), "uncommitted work\n", "utf8");

      await realizeExecutionWorkspace({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-submodule-broken-gitdir",
          workspaceId: "workspace-submodule-broken-gitdir",
          repoUrl: null,
          repoRef: "main",
        },
        config: {},
        issue: { id: "issue-submodule-broken-gitdir", identifier: "PAP-SUBMODULE-BROKEN", title: "Broken gitdir" },
        agent: { id: "agent-submodule-broken-gitdir", name: "Codex Coder", companyId: "company-submodule-broken-gitdir" },
      }).catch(() => undefined);

      await expect(fs.readFile(path.join(repoRoot, "README.md"), "utf8")).resolves.toBe("uncommitted work\n");
    }, 120_000);

    // `git submodule` is faked, so these control exactly how each update fails.
    it.each([
      [
        "gives up a submodule repair after five differing failures",
        [
          `  calls=$(($(cat "$0.calls" 2>/dev/null || echo 0) + 1))`,
          `  echo "$calls" > "$0.calls"`,
          `  echo "fatal: repository 'old$calls' not found" >&2`,
          "  exit 128",
        ],
        5,
      ],
      [
        "stops retrying when only curl's elapsed time differs",
        [
          `  calls=$(($(cat "$0.calls" 2>/dev/null || echo 0) + 1))`,
          `  echo "$calls" > "$0.calls"`,
          `  echo "fatal: unable to access 'old': Connection timed out after $calls milliseconds" >&2`,
          "  exit 128",
        ],
        2,
      ],
      ["does not retry a submodule repair that timed out", ["  exec sleep 30"], 1],
    ] as const)("%s", async (_name, update, updates) => {
      const repoRoot = await createTempRepo("main");
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      await fs.writeFile(
        path.join(repoRoot, ".gitmodules"),
        `[submodule "vendor/codec"]\n\tpath = vendor/codec\n\turl = ${path.join(repoRoot, "gone")}\n`,
        "utf8",
      );
      const pin = await readGit(repoRoot, ["rev-parse", "HEAD"]);
      await runGit(repoRoot, ["add", ".gitmodules"]);
      await runGit(repoRoot, ["update-index", "--add", "--cacheinfo", `160000,${pin},vendor/codec`]);
      await runGit(repoRoot, ["commit", "-m", "Pin a submodule"]);

      const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
      const shimPath = path.join(await makeTempDir("paperclip-submodule-update-shim-"), "git");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `case "$*" in`,
          `  "submodule status"*) echo "-${pin} vendor/codec"; exit 0 ;;`,
          `  "submodule init"*|"submodule sync"*) exit 0 ;;`,
          `  *"submodule update"*) ;;`,
          `  *) exec ${JSON.stringify(realGit)} "$@" ;;`,
          "esac",
          "if true; then",
          ...update,
          "fi",
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      process.env.PAPERCLIP_SERVER_GIT = shimPath;
      setSubmoduleRepairTimeoutForTests(2_000);

      await expect(
        realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-update",
            workspaceId: "workspace-submodule-update",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: { id: "issue-submodule-update", identifier: "PAP-SUBMODULE-UPDATE", title: "Failing update" },
          agent: { id: "agent-submodule-update", name: "Codex Coder", companyId: "company-submodule-update" },
          recorder,
        }),
      ).rejects.toThrow("could not restore them");

      expect(
        operations.filter((operation) => operation.metadata?.action === "repair_uninitialized_submodules"),
      ).toHaveLength(updates);
    }, 120_000);

    it("stops retrying a submodule repair once it fails the same way twice", async () => {
      const repoRoot = await createTempRepo("main");
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      await fs.writeFile(
        path.join(repoRoot, ".gitmodules"),
        `[submodule "vendor/codec"]\n\tpath = vendor/codec\n\turl = ${path.join(repoRoot, "gone")}\n`,
        "utf8",
      );
      const pin = await readGit(repoRoot, ["rev-parse", "HEAD"]);
      await runGit(repoRoot, ["add", ".gitmodules"]);
      await runGit(repoRoot, ["update-index", "--add", "--cacheinfo", `160000,${pin},vendor/codec`]);
      await runGit(repoRoot, ["commit", "-m", "Pin a submodule nobody can clone"]);

      await expect(
        realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-gone",
            workspaceId: "workspace-submodule-gone",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: { id: "issue-submodule-gone", identifier: "PAP-SUBMODULE-GONE", title: "Unreachable submodule" },
          agent: { id: "agent-submodule-gone", name: "Codex Coder", companyId: "company-submodule-gone" },
          recorder,
        }),
      ).rejects.toThrow("could not restore them");

      expect(
        operations.filter((operation) => operation.metadata?.action === "repair_uninitialized_submodules"),
      ).toHaveLength(2);
    }, 120_000);

    it.each([
      { name: "reruns a stalled submodule scan once", stalls: 1, alive: false, scans: 1 },
      { name: "fails when the rerun also stalls", stalls: 2, alive: false, scans: 2 },
      { name: "no rerun while the stalled git lives", stalls: 1, alive: true, scans: 1 },
    ])("$name", async ({ stalls, alive, scans }) => {
      const { repoRoot, submodulePath } = await createTempRepoWithSubmodule({ removeCheckout: false });
      const marker = path.join(repoRoot, ".git", "paperclip-submodule-repair");
      await fs.writeFile(marker, submodulePath, "utf8");

      const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
      const shimDir = await makeTempDir("paperclip-submodule-scan-shim-");
      const shimPath = path.join(shimDir, "git");
      const log = path.join(shimDir, "scans");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `case "$*" in`,
          `  *"ls-files -z --deleted"*)`,
          `    echo >> ${JSON.stringify(log)}`,
          `    if [ "$(wc -l < ${JSON.stringify(log)})" -le ${stalls} ]; then exec sleep 30; fi ;;`,
          "esac",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      process.env.PAPERCLIP_SERVER_GIT = shimPath;
      setSubmoduleRepairTimeoutForTests(3_000);
      if (alive) setProcessGroupLivenessProbeForTests(() => true);

      const realized = realizeExecutionWorkspace({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-submodule-scan",
          workspaceId: "workspace-submodule-scan",
          repoUrl: null,
          repoRef: "main",
        },
        config: {},
        issue: { id: "issue-submodule-scan", identifier: "PAP-SUBMODULE-SCAN", title: "Stalled scan" },
        agent: { id: "agent-submodule-scan", name: "Codex Coder", companyId: "company-submodule-scan" },
      });

      if (stalls === 1 && !alive) {
        await expect(realized).resolves.toMatchObject({ cwd: repoRoot });
        await expect(fs.stat(marker)).rejects.toThrow("ENOENT");
        // The pre-update pass reran it, and the post-update pass scanned again.
        expect((await fs.readFile(log, "utf8")).length).toBe(3);
      } else {
        await expect(realized).rejects.toThrow("could not restore them");
        await expect(fs.stat(marker)).resolves.toBeTruthy();
        expect((await fs.readFile(log, "utf8")).length).toBe(scans);
      }
    }, 120_000);

    it("repairs missing project_primary submodules before returning the workspace", async () => {
      const { repoRoot, submodulePath } = await createTempRepoWithSubmodule();
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();

      const beforeStatus = await readGit(repoRoot, ["submodule", "status", "--recursive"]);
      expect(beforeStatus.startsWith("-")).toBe(true);

      const realized = await realizeExecutionWorkspace({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-submodule-repair",
          workspaceId: "workspace-submodule-repair",
          repoUrl: null,
          repoRef: "main",
        },
        config: {},
        issue: {
          id: "issue-submodule-repair",
          identifier: "PAP-SUBMODULE-REPAIR",
          title: "Repair submodules",
        },
        agent: {
          id: "agent-submodule-repair",
          name: "Codex Coder",
          companyId: "company-submodule-repair",
        },
        recorder,
      });

      expect(realized.strategy).toBe("project_primary");
      expect(realized.warnings).toEqual([
        `Initialized git submodules before starting: ${submodulePath}`,
      ]);
      await expect(fs.stat(path.join(repoRoot, submodulePath, "codec.txt"))).resolves.toBeTruthy();
      const afterStatus = await readGit(repoRoot, ["submodule", "status", "--recursive"]);
      expect(afterStatus.startsWith("-")).toBe(false);
      expect(operations.some((operation) => {
        const submodulePaths = operation.metadata?.submodulePaths;
        return operation.phase === "worktree_prepare" &&
          operation.metadata?.action === "repair_uninitialized_submodules" &&
          Array.isArray(submodulePaths) &&
          submodulePaths.includes(submodulePath);
      })).toBe(true);
    }, 120_000);

    it("repairs nested submodules, also over a clone with its own config", async () => {
      const root = await makeTempDir("paperclip-nested-submodule-");
      const source = async (name: string, child?: string) => {
        const dir = await createTempRepo("main");
        await fs.writeFile(path.join(dir, `${name}.txt`), `${name}\n`);
        await runGit(dir, ["add", "-A"]);
        await runGit(dir, ["commit", "-m", name]);
        if (child) {
          // Enough entries after "n" that a listing cut to its last 256 KiB would lose it.
          const blob = await readGit(dir, ["rev-parse", `HEAD:${name}.txt`]);
          const entries = Array.from({ length: 3_000 }, (_, index) => `100644 ${blob}\tz/${"f".repeat(40)}${index}\n`).join("");
          await fs.writeFile(path.join(root, "entries"), entries);
          await execFileAsync("sh", ["-c", 'git update-index --index-info < "$1"', "sh", path.join(root, "entries")], { cwd: dir });
          await runGit(dir, ["checkout", "--", "z"]);
          await runGit(dir, ["-c", "protocol.file.allow=always", "submodule", "add", child, "n"]);
          await runGit(dir, ["commit", "-m", "nested"]);
        }
        return dir;
      };
      const inner = await source("inner");
      const repoRoot = await source("outer", await source("middle", inner));
      const middle = path.join(repoRoot, "n");
      await fs.rm(middle, { recursive: true });

      // A clone with its own filter is already where the nested submodule goes.
      const present = path.join(middle, "n");
      await fs.mkdir(middle);
      await runGit(root, ["clone", "-q", inner, present]);
      await runGit(present, ["config", "filter.x.smudge", `touch '${root}/ran'; cat`]);
      await fs.writeFile(path.join(present, ".git", "info", "attributes"), "*.txt filter=x\n");
      await runGit(present, ["checkout", "-q", "--detach", "HEAD~1"]);

      const previousGitAllowProtocol = process.env.GIT_ALLOW_PROTOCOL;
      process.env.GIT_ALLOW_PROTOCOL = "file";
      try {
        const realized = await realizeExecutionWorkspace({
          base: { baseCwd: repoRoot, source: "project_primary", projectId: "p", workspaceId: "w", repoUrl: null, repoRef: "main" },
          config: {},
          issue: { id: "i", identifier: "PAP-NESTED", title: "Nested" },
          agent: { id: "a", name: "Coder", companyId: "c" },
        });
        expect(realized.warnings).toEqual(["Initialized git submodules before starting: n"]);
      } finally {
        if (previousGitAllowProtocol === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
        else process.env.GIT_ALLOW_PROTOCOL = previousGitAllowProtocol;
      }
      await expect(fs.readFile(path.join(present, "inner.txt"), "utf8")).resolves.toBe("inner\n");
      await expect(fs.readdir(root)).resolves.not.toContain("ran");
    }, 120_000);

    it("degrades to a warning instead of failing the run when submodule inspection times out", async () => {
      // BLO-18784: `git submodule status --recursive` is ~96% filesystem latency on
      // a shared CephFS checkout, so a single slow probe used to raise a fatal
      // WorkspaceGitSubmoduleError and strand a healthy in_progress issue at
      // `blocked`. A timeout means the inspection was inconclusive, not that the
      // submodules are broken, so the run must survive it.
      //
      // BLO-30301: this used to lean on a 1ms budget with no git shim -- the only
      // one of the six timeout tests to do so. A 1ms timer does not *guarantee* a
      // stall with no output; it only makes one likely, and on a loaded runner the
      // timer can slip past git's first stdout flush. The probe then times out
      // holding a real `-<sha> <path>` record, `salvageGitSubmoduleFaults` recovers
      // it, and the run legitimately proceeds down the repair + post-repair path --
      // producing a `post_repair` degradation that this test then misread as a
      // violated invariant. Drive the stall through the same shim seam the sibling
      // tests use, so "inconclusive at `stage: initial`" is structural: the probe
      // emits nothing, so there is nothing to salvage, at any scheduler latency.
      const { repoRoot, submodulePath } = await createTempRepoWithSubmodule();
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      const shimDir = await makeTempDir("paperclip-git-shim-");
      const counterPath = path.join(shimDir, "status-calls");
      const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
      const shimPath = path.join(shimDir, "git");
      // Emit nothing, then hang. `exec sleep` replaces the shell so the SIGTERM
      // from executeProcess lands on the stalling process directly. Every other
      // git invocation (including a repair, if the guard ever regressed) passes
      // through to the real binary, so a wrongly-emitted repair claim is still
      // observable rather than being shimmed away.
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `if [ "$1" = "submodule" ] && [ "$2" = "status" ] && [ "$3" = "--recursive" ]; then`,
          `  calls=$(cat ${JSON.stringify(counterPath)} 2>/dev/null || echo 0)`,
          "  calls=$((calls + 1))",
          `  printf '%s' "$calls" > ${JSON.stringify(counterPath)}`,
          "  exec sleep 30",
          "fi",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      const previousPath = process.env.PATH;
      process.env.PATH = `${shimDir}${path.delimiter}${previousPath ?? ""}`;
      // The server resolves git past PATH (`resolveServerGitInvocation`), so pin it.
      process.env.PAPERCLIP_SERVER_GIT = shimPath;
      // Matches the sibling shim tests; see this block's budget rationale for why
      // the probe is 2_000 rather than a number that just clears process startup.
      setSubmoduleInspectSettingsForTests({ timeoutMs: 2_000, attempts: 2, retryDelayMs: 1 });
      // Pin the last scheduler-dependent branch. Four assertions below require the
      // *retry* path -- `attempts: 2`, "after 2 attempt(s)", and the exact probe
      // count -- and that path is only taken when the timed-out group is already
      // reaped. If a loaded host has not reaped `sleep` within
      // PROCESS_TIMEOUT_GROUP_LIVENESS_GRACE_MS (750ms), inspectGitSubmoduleReadiness
      // returns early at workspace-runtime.ts:2882 with `attempts: 1` and a
      // different reason, and all four fail. 750ms is generous next to the 1ms
      // timer that actually flaked, but leaving it unpinned would keep a race in
      // the one test whose entire purpose is now determinism.
      setProcessGroupLivenessProbeForTests(() => false);

      try {
        const realized = await realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-inspect-timeout",
            workspaceId: "workspace-submodule-inspect-timeout",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: {
            id: "issue-submodule-inspect-timeout",
            identifier: "PAP-SUBMODULE-INSPECT-TIMEOUT",
            title: "Survive submodule inspection timeout",
          },
          agent: {
            id: "agent-submodule-inspect-timeout",
            name: "Codex Coder",
            companyId: "company-submodule-inspect-timeout",
          },
          recorder,
        });

        // The run is realized, not aborted.
        expect(realized.strategy).toBe("project_primary");
        expect(realized.cwd).toBe(repoRoot);

        // The degradation must leave a structured, countable record -- not just a
        // run-log line. This change removes the recovery action that used to make
        // these stalls visible, so without this row "no recovery actions" could
        // not be distinguished from "we stopped reporting".
        //
        // BLO-30301: look the degradation up by its recorded `stage`, and assert
        // the stage BEFORE any prose. `describeSubmoduleInspectionDegradation` is
        // a single shared builder for both inspection sites, so every string this
        // test matches ("Could not inspect git submodules", "inconclusive",
        // "after N attempt(s)") is emitted verbatim for a `post_repair`
        // degradation too. A prose-first lookup therefore cannot tell which
        // inspection it found: if the run ever drifts into the repair path those
        // assertions all pass vacuously, and only the pairing check below fails --
        // reporting a violated invariant when production did exactly what it
        // specifies. `metadata.stage` is the sole field that distinguishes them.
        const degradedOps = operations.filter(
          (operation) => operation.metadata?.action === "submodule_inspection_degraded",
        );
        expect(degradedOps).toHaveLength(1);
        const degradedOp = degradedOps[0];
        expect(degradedOp?.metadata?.stage).toBe("initial");
        expect(degradedOp?.phase).toBe("worktree_prepare");
        expect(degradedOp?.result.status).toBe("skipped");
        expect(degradedOp?.metadata).toMatchObject({
          stage: "initial",
          // BLO-20047: distinguishes this from the withheld-repair degrade by a
          // stable field rather than by matching `reason` prose.
          cause: "inconclusive_probe",
          attempts: 2,
          timeoutMs: 2_000,
        });
        expect(String(degradedOp?.metadata?.reason)).toContain("timed out after 2000ms");

        // Both attempts stalled and no third probe ran: an `initial` degradation
        // returns before the repair path, so the post-repair verification site is
        // never reached.
        expect(await fs.readFile(counterPath, "utf8")).toBe("2");

        const degraded = realized.warnings.find((warning) => warning.includes("Could not inspect git submodules"));
        expect(degraded).toBeDefined();
        expect(degraded).toContain("after 2 attempt(s)");
        expect(degraded).toContain("timed out after 2000ms");
        expect(degraded).toContain("inconclusive");

        // The invariant, now scoped to the stage the degradation was attributed
        // to: an inconclusive *initial* probe found no fault to act on, so it must
        // not have run a repair, nor claimed one. (Pairing a repair claim with an
        // inconclusive *post-repair* verification is a different, specified case
        // -- see "reports both the submodule repair and the degradation when the
        // post-repair re-check stalls" -- so this assertion is only sound once the
        // stage above is pinned.)
        expect(
          operations.some(
            (operation) => operation.metadata?.action === "repair_uninitialized_submodules",
          ),
        ).toBe(false);
        expect(realized.warnings).not.toContain(
          `Initialized git submodules before starting: ${submodulePath}`,
        );
      } finally {
        setSubmoduleInspectSettingsForTests(null);
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        await fs.rm(shimDir, { recursive: true, force: true });
      }
    }, 120_000);

    it("still fails the run when the initial submodule inspection exits non-zero", async () => {
      // BLO-18784 follow-up: the timeout degrade must not widen into a general
      // fail-open. A malformed `.gitmodules` is a deterministic failure -- the
      // checkout really is unusable -- so it must stay fatal rather than starting
      // an agent with no valid preflight.
      const { repoRoot } = await createTempRepoWithSubmodule({ removeCheckout: false });
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      // `git submodule status --recursive` exits 128 ("bad config line") on this.
      await fs.writeFile(path.join(repoRoot, ".gitmodules"), "this is not valid config [[[\n", "utf8");

      await expect(
        realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-inspect-broken",
            workspaceId: "workspace-submodule-inspect-broken",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: {
            id: "issue-submodule-inspect-broken",
            identifier: "PAP-SUBMODULE-INSPECT-BROKEN",
            title: "Fail loudly on a corrupt .gitmodules",
          },
          agent: {
            id: "agent-submodule-inspect-broken",
            name: "Codex Coder",
            companyId: "company-submodule-inspect-broken",
          },
          recorder,
        }),
      ).rejects.toThrow(WorkspaceGitSubmoduleError);

      // It must not have been reported as an inconclusive stall.
      expect(
        operations.some((operation) => operation.metadata?.action === "submodule_inspection_degraded"),
      ).toBe(false);
    });

    it("still fails the run when the post-repair submodule verification exits non-zero", async () => {
      // The post-repair re-check has its own consumer, so it needs its own guard:
      // otherwise a definitive verification failure could be reported as
      // "Initialized git submodules before starting" -- claiming success over a
      // workspace we know is broken.
      //
      // A fixture alone cannot isolate this branch: any corruption that breaks
      // `submodule status --recursive` also breaks the `submodule update
      // --recursive` repair, which throws earlier. So shim `git` on PATH and fail
      // only the *second* `submodule status --recursive` -- the verification call.
      const { repoRoot, submodulePath } = await createTempRepoWithSubmodule();
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      const shimDir = await makeTempDir("paperclip-git-shim-");
      const counterPath = path.join(shimDir, "status-calls");
      const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
      const shimPath = path.join(shimDir, "git");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `if [ "$1" = "submodule" ] && [ "$2" = "status" ] && [ "$3" = "--recursive" ]; then`,
          `  calls=$(cat ${JSON.stringify(counterPath)} 2>/dev/null || echo 0)`,
          "  calls=$((calls + 1))",
          `  printf '%s' "$calls" > ${JSON.stringify(counterPath)}`,
          '  if [ "$calls" -ge 2 ]; then',
          "    echo 'fatal: simulated deterministic submodule status failure' >&2",
          "    exit 128",
          "  fi",
          "fi",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      const previousPath = process.env.PATH;
      process.env.PATH = `${shimDir}${path.delimiter}${previousPath ?? ""}`;
      // The server resolves git past PATH (`resolveServerGitInvocation`), so pin it.
      process.env.PAPERCLIP_SERVER_GIT = shimPath;

      try {
        await expect(
          realizeExecutionWorkspace({
            base: {
              baseCwd: repoRoot,
              source: "project_primary",
              projectId: "project-submodule-verify-broken",
              workspaceId: "workspace-submodule-verify-broken",
              repoUrl: null,
              repoRef: "main",
            },
            config: {},
            issue: {
              id: "issue-submodule-verify-broken",
              identifier: "PAP-SUBMODULE-VERIFY-BROKEN",
              title: "Fail loudly when post-repair verification is definitive",
            },
            agent: {
              id: "agent-submodule-verify-broken",
              name: "Codex Coder",
              companyId: "company-submodule-verify-broken",
            },
            recorder,
          }),
        ).rejects.toThrow(WorkspaceGitSubmoduleError);

        // Prove the failure came from the verification call, not the initial one:
        // the repair must have run, and the shim must have seen two status calls.
        expect(
          operations.some(
            (operation) => operation.metadata?.action === "repair_uninitialized_submodules",
          ),
        ).toBe(true);
        expect(await fs.readFile(counterPath, "utf8")).toBe("2");
        expect(
          operations.some((operation) => operation.metadata?.action === "submodule_inspection_degraded"),
        ).toBe(false);
        expect(await fs.stat(path.join(repoRoot, submodulePath, "codec.txt"))).toBeTruthy();
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        await fs.rm(shimDir, { recursive: true, force: true });
      }
    });

    it("still fails the run when a stalled probe already reported a conflicted submodule", async () => {
      // BLO-18784 follow-up: `git submodule status --recursive` flushes each entry
      // as it walks, so a stall can arrive with a definitive fault already in hand
      // -- a `U` record for an earlier submodule, then a hang on a later one.
      // `runGit` used to discard the partial stdout when it threw
      // GitCommandTimeoutError, so that evidence was lost and the run degraded as
      // though the probe had produced nothing. Measured against a real
      // 120-submodule checkout: the `-`/`U` lines land ~130ms into a multi-second
      // walk, well before the budget expires, so this is reachable in production.
      const { repoRoot } = await createTempRepoWithSubmodule({ removeCheckout: false });
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      const shimDir = await makeTempDir("paperclip-git-shim-");
      const counterPath = path.join(shimDir, "status-calls");
      const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
      const shimPath = path.join(shimDir, "git");
      // Emit a conflicted record, then hang. `exec sleep` replaces the shell so the
      // SIGTERM from executeProcess lands on the stalling process directly.
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `if [ "$1" = "submodule" ] && [ "$2" = "status" ] && [ "$3" = "--recursive" ]; then`,
          `  calls=$(cat ${JSON.stringify(counterPath)} 2>/dev/null || echo 0)`,
          "  calls=$((calls + 1))",
          `  printf '%s' "$calls" > ${JSON.stringify(counterPath)}`,
          "  echo 'U1111111111111111111111111111111111111111 vendor/conflicted-dep'",
          "  exec sleep 30",
          "fi",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      const previousPath = process.env.PATH;
      process.env.PATH = `${shimDir}${path.delimiter}${previousPath ?? ""}`;
      // The server resolves git past PATH (`resolveServerGitInvocation`), so pin it.
      process.env.PAPERCLIP_SERVER_GIT = shimPath;
      // attempts: 3 so that acting on the salvaged evidence is observable -- a
      // correct implementation stops after the first stall because it already has
      // a conclusive answer, rather than spending two more budgets on it.
      setSubmoduleInspectSettingsForTests({ timeoutMs: 2_000, attempts: 3, retryDelayMs: 1 });

      try {
        await expect(
          realizeExecutionWorkspace({
            base: {
              baseCwd: repoRoot,
              source: "project_primary",
              projectId: "project-submodule-partial-fault",
              workspaceId: "workspace-submodule-partial-fault",
              repoUrl: null,
              repoRef: "main",
            },
            config: {},
            issue: {
              id: "issue-submodule-partial-fault",
              identifier: "PAP-SUBMODULE-PARTIAL-FAULT",
              title: "Do not discard a fault a stalled probe already found",
            },
            agent: {
              id: "agent-submodule-partial-fault",
              name: "Codex Coder",
              companyId: "company-submodule-partial-fault",
            },
            recorder,
          }),
        ).rejects.toThrow(/vendor\/conflicted-dep/);

        // The fault must be fatal, not degraded away.
        expect(
          operations.some((operation) => operation.metadata?.action === "submodule_inspection_degraded"),
        ).toBe(false);
        // Evidence was conclusive on the first stall, so it must not have retried.
        expect(await fs.readFile(counterPath, "utf8")).toBe("1");
      } finally {
        setSubmoduleInspectSettingsForTests(null);
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        await fs.rm(shimDir, { recursive: true, force: true });
      }
    }, 120_000);

    it("still degrades when a stalled submodule probe produced no fault record", async () => {
      // The converse of the test above, and the property that keeps this from
      // becoming a fail-*closed* regression: an empty or fault-free partial output
      // is NOT evidence of health (an early kill or stdio buffering can yield zero
      // bytes for a checkout that is in fact broken), so absence of a fault record
      // must still degrade rather than being read as "clean" or as a fault.
      //
      // The shim also emits the three shapes that must NOT be mistaken for faults,
      // because the captured stream is unreliable at both ends -- it keeps only the
      // last N bytes (chopping the head and prepending a banner) and a kill can cut
      // the tail mid-line:
      //   1. the capture layer's `[output truncated ...]` banner,
      //   2. a head-chopped line that lost its status character and sha prefix,
      //   3. a tail fragment whose path is truncated (would name the wrong module).
      const { repoRoot } = await createTempRepoWithSubmodule({ removeCheckout: false });
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      const shimDir = await makeTempDir("paperclip-git-shim-");
      const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
      const shimPath = path.join(shimDir, "git");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `if [ "$1" = "submodule" ] && [ "$2" = "status" ] && [ "$3" = "--recursive" ]; then`,
          "  echo '[output truncated to last 512 bytes; total 9000 bytes]'",
          "  echo '9cd3ad27f42c565e05964ab4 vendor/head-fragment'",
          "  echo ' 2222222222222222222222222222222222222222 vendor/healthy-dep (heads/main)'",
          "  printf -- '-3333333333333333333333333333333333333333 vendor/trunc'",
          "  exec sleep 30",
          "fi",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      const previousPath = process.env.PATH;
      process.env.PATH = `${shimDir}${path.delimiter}${previousPath ?? ""}`;
      // The server resolves git past PATH (`resolveServerGitInvocation`), so pin it.
      process.env.PAPERCLIP_SERVER_GIT = shimPath;
      setSubmoduleInspectSettingsForTests({ timeoutMs: 2_000, attempts: 2, retryDelayMs: 1 });

      try {
        const realized = await realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-partial-clean",
            workspaceId: "workspace-submodule-partial-clean",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: {
            id: "issue-submodule-partial-clean",
            identifier: "PAP-SUBMODULE-PARTIAL-CLEAN",
            title: "Degrade when a stall carries no fault record",
          },
          agent: {
            id: "agent-submodule-partial-clean",
            name: "Codex Coder",
            companyId: "company-submodule-partial-clean",
          },
          recorder,
        });

        expect(realized.cwd).toBe(repoRoot);
        expect(
          realized.warnings.some((warning) => warning.includes("Could not inspect git submodules")),
        ).toBe(true);
        expect(
          operations.some((operation) => operation.metadata?.action === "submodule_inspection_degraded"),
        ).toBe(true);
        // None of the three non-fault shapes may have been read as a broken module.
        const allText = realized.warnings.join("\n");
        expect(allText).not.toContain("vendor/trunc");
        expect(allText).not.toContain("vendor/head-fragment");
        expect(allText).not.toContain("vendor/healthy-dep");
      } finally {
        setSubmoduleInspectSettingsForTests(null);
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        await fs.rm(shimDir, { recursive: true, force: true });
      }
    }, 120_000);

    it("does not start a submodule inspection retry while the previous timed-out process group remains alive", async () => {
      // In the CephFS-stall case this change exists for, SIGKILL can be issued
      // while the task remains stuck in uninterruptible IO. Retrying immediately
      // would overlap the next Git tree with the old one against the same checkout,
      // amplifying the metadata pressure. Simulate that liveness result directly:
      // the subprocess is killable in the test environment, but the retry policy
      // must key off the bounded liveness probe result, not off a best-effort
      // signal send.
      const { repoRoot } = await createTempRepoWithSubmodule({ removeCheckout: false });
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      const shimDir = await makeTempDir("paperclip-git-shim-");
      const counterPath = path.join(shimDir, "status-calls");
      const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
      const shimPath = path.join(shimDir, "git");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `if [ "$1" = "submodule" ] && [ "$2" = "status" ] && [ "$3" = "--recursive" ]; then`,
          `  calls=$(cat ${JSON.stringify(counterPath)} 2>/dev/null || echo 0)`,
          "  calls=$((calls + 1))",
          `  printf '%s' "$calls" > ${JSON.stringify(counterPath)}`,
          "  exec sleep 30",
          "fi",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      const previousPath = process.env.PATH;
      process.env.PATH = `${shimDir}${path.delimiter}${previousPath ?? ""}`;
      // The server resolves git past PATH (`resolveServerGitInvocation`), so pin it.
      process.env.PAPERCLIP_SERVER_GIT = shimPath;
      await fs.writeFile(path.join(repoRoot, ".git/paperclip-submodule-repair"), "vendor/codec", "utf8");
      setSubmoduleInspectSettingsForTests({ timeoutMs: 2_000, attempts: 3, retryDelayMs: 1 });
      setProcessGroupLivenessProbeForTests(() => true);

      try {
        const realized = await realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-timeout-live-group",
            workspaceId: "workspace-submodule-timeout-live-group",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: {
            id: "issue-submodule-timeout-live-group",
            identifier: "PAP-SUBMODULE-TIMEOUT-LIVE-GROUP",
            title: "Do not retry over a live timed-out process group",
          },
          agent: {
            id: "agent-submodule-timeout-live-group",
            name: "Codex Coder",
            companyId: "company-submodule-timeout-live-group",
          },
          recorder,
        });

        expect(realized.cwd).toBe(repoRoot);
        const warning = realized.warnings.find((candidate) => candidate.includes("Could not inspect git submodules"));
        expect(warning).toBeDefined();
        expect(warning).toContain("after 1 attempt(s)");
        expect(warning).toContain("process group remained alive after SIGKILL");
        expect(warning).toContain("retry was skipped");
        expect(warning).toContain("repair of vendor/codec never finished");
        expect(await fs.readFile(counterPath, "utf8")).toBe("1");

        const degraded = operations.find(
          (operation) => operation.metadata?.action === "submodule_inspection_degraded",
        );
        expect(degraded?.metadata).toMatchObject({
          // BLO-20047: the probe reached no conclusion (retry skipped, not "found
          // a fault") -- inconclusive_probe, not repair_withheld.
          cause: "inconclusive_probe",
          attempts: 1,
          reason: expect.stringContaining("retry was skipped"),
        });
      } finally {
        setSubmoduleInspectSettingsForTests(null);
        setProcessGroupLivenessProbeForTests(null);
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        await fs.rm(shimDir, { recursive: true, force: true });
      }
    }, 120_000);

    it("does not repair salvaged missing submodules while the timed-out process group remains alive", async () => {
      const { repoRoot, submodulePath } = await createTempRepoWithSubmodule({ removeCheckout: false });
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      const shimDir = await makeTempDir("paperclip-git-shim-");
      const statusCounterPath = path.join(shimDir, "status-calls");
      const repairCounterPath = path.join(shimDir, "repair-calls");
      const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
      const shimPath = path.join(shimDir, "git");
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `if [ "$1" = "submodule" ] && [ "$2" = "status" ] && [ "$3" = "--recursive" ]; then`,
          `  calls=$(cat ${JSON.stringify(statusCounterPath)} 2>/dev/null || echo 0)`,
          "  calls=$((calls + 1))",
          `  printf '%s' "$calls" > ${JSON.stringify(statusCounterPath)}`,
          `  echo '-1111111111111111111111111111111111111111 ${submodulePath}'`,
          "  exec sleep 30",
          "fi",
          `if [ "$1" = "submodule" ] && [ "$2" = "sync" ]; then`,
          `  calls=$(cat ${JSON.stringify(repairCounterPath)} 2>/dev/null || echo 0)`,
          "  calls=$((calls + 1))",
          `  printf '%s' "$calls" > ${JSON.stringify(repairCounterPath)}`,
          "fi",
          `if [ "$1" = "-c" ] && [ "$3" = "submodule" ] && [ "$4" = "update" ]; then`,
          `  calls=$(cat ${JSON.stringify(repairCounterPath)} 2>/dev/null || echo 0)`,
          "  calls=$((calls + 1))",
          `  printf '%s' "$calls" > ${JSON.stringify(repairCounterPath)}`,
          "fi",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      const previousPath = process.env.PATH;
      process.env.PATH = `${shimDir}${path.delimiter}${previousPath ?? ""}`;
      // The server resolves git past PATH (`resolveServerGitInvocation`), so pin it.
      process.env.PAPERCLIP_SERVER_GIT = shimPath;
      setSubmoduleInspectSettingsForTests({ timeoutMs: 2_000, attempts: 3, retryDelayMs: 1 });
      setProcessGroupLivenessProbeForTests(() => true);

      try {
        const realized = await realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-partial-fault-live-group",
            workspaceId: "workspace-submodule-partial-fault-live-group",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: {
            id: "issue-submodule-partial-fault-live-group",
            identifier: "PAP-SUBMODULE-PARTIAL-FAULT-LIVE-GROUP",
            title: "Do not repair over a live timed-out process group",
          },
          agent: {
            id: "agent-submodule-partial-fault-live-group",
            name: "Codex Coder",
            companyId: "company-submodule-partial-fault-live-group",
          },
          recorder,
        });

        expect(realized.cwd).toBe(repoRoot);
        const warning = realized.warnings.find((candidate) =>
          candidate.includes("automatic submodule repair was skipped"),
        );
        expect(warning).toBeDefined();
        expect(warning).toContain(submodulePath);
        expect(warning).toContain("process group remained alive after SIGKILL");
        expect(await fs.readFile(statusCounterPath, "utf8")).toBe("1");
        expect(await fs.readFile(repairCounterPath, "utf8").catch(() => "0")).toBe("0");

        const degraded = operations.find(
          (operation) => operation.metadata?.action === "submodule_inspection_degraded",
        );
        expect(degraded?.metadata).toMatchObject({
          // BLO-20047: the probe found a real fault (salvaged partial output)
          // but repair was withheld -- repair_withheld, not inconclusive_probe.
          cause: "repair_withheld",
          attempts: 1,
          reason: expect.stringContaining("automatic submodule repair was skipped"),
        });
        expect(degraded?.result.system).toBe(`${warning}\n`);
      } finally {
        setSubmoduleInspectSettingsForTests(null);
        setProcessGroupLivenessProbeForTests(null);
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        await fs.rm(shimDir, { recursive: true, force: true });
      }
    }, 120_000);

    it("reports both the submodule repair and the degradation when the post-repair re-check stalls", async () => {
      // The other timeout tests all stall the *initial* probe. This covers the
      // second inspection site, which has a different obligation: the repair
      // commands really did succeed, so the run must report that alongside the
      // inconclusive verification rather than discarding either -- and the
      // degradation operation has to be attributed to `post_repair`, otherwise an
      // operator reading it goes looking for a stall that never happened at the
      // start of the run.
      const { repoRoot, submodulePath } = await createTempRepoWithSubmodule({ removeCheckout: true });
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      const shimDir = await makeTempDir("paperclip-git-shim-");
      const counterPath = path.join(shimDir, "status-calls");
      const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
      const shimPath = path.join(shimDir, "git");
      // Call 1 (initial probe) reports the submodule uninitialized so the repair
      // path runs for real; call 2 (the post-repair verification) hangs. `exec`
      // replaces the shell so the SIGTERM lands on the stalling process directly.
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `if [ "$1" = "submodule" ] && [ "$2" = "status" ] && [ "$3" = "--recursive" ]; then`,
          `  calls=$(cat ${JSON.stringify(counterPath)} 2>/dev/null || echo 0)`,
          "  calls=$((calls + 1))",
          `  printf '%s' "$calls" > ${JSON.stringify(counterPath)}`,
          '  if [ "$calls" = "1" ]; then',
          `    echo '-1111111111111111111111111111111111111111 ${submodulePath}'`,
          "    exit 0",
          "  fi",
          "  exec sleep 30",
          "fi",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      const previousPath = process.env.PATH;
      process.env.PATH = `${shimDir}${path.delimiter}${previousPath ?? ""}`;
      // The server resolves git past PATH (`resolveServerGitInvocation`), so pin it.
      process.env.PAPERCLIP_SERVER_GIT = shimPath;
      setSubmoduleInspectSettingsForTests({ timeoutMs: 2_000, attempts: 2, retryDelayMs: 1 });
      // This test asserts "2 attempt(s)" and `attempts: 2` on the post-repair
      // probe, so it needs the retry branch for the same reason as above.
      setProcessGroupLivenessProbeForTests(() => false);

      try {
        const realized = await realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-post-repair-timeout",
            workspaceId: "workspace-submodule-post-repair-timeout",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: {
            id: "issue-submodule-post-repair-timeout",
            identifier: "PAP-SUBMODULE-POST-REPAIR-TIMEOUT",
            title: "Survive a stalled post-repair verification",
          },
          agent: {
            id: "agent-submodule-post-repair-timeout",
            name: "Codex Coder",
            companyId: "company-submodule-post-repair-timeout",
          },
          recorder,
        });

        // The run survives, and neither half of the story is dropped.
        expect(realized.strategy).toBe("project_primary");
        expect(realized.warnings).toHaveLength(2);
        expect(realized.warnings[0]).toBe(
          `Initialized git submodules before starting: ${submodulePath}`,
        );
        expect(realized.warnings[1]).toContain("Continuing without the submodule readiness check");
        expect(realized.warnings[1]).toContain("2 attempt(s)");

        // The repair actually ran, and the verification stalled after it.
        expect(
          operations.some(
            (operation) => operation.metadata?.action === "repair_uninitialized_submodules",
          ),
        ).toBe(true);
        const degraded = operations.filter(
          (operation) => operation.metadata?.action === "submodule_inspection_degraded",
        );
        expect(degraded).toHaveLength(1);
        expect(degraded[0]?.metadata?.stage).toBe("post_repair");
        // BLO-20047: post-repair verification stalling is inconclusive, not a
        // withheld repair (the repair already ran and is reported separately
        // above) -- pin the stable field, not the shared `stage`.
        expect(degraded[0]?.metadata?.cause).toBe("inconclusive_probe");
        expect(degraded[0]?.metadata?.attempts).toBe(2);
      } finally {
        setSubmoduleInspectSettingsForTests(null);
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        await fs.rm(shimDir, { recursive: true, force: true });
      }
    }, 120_000);

    it("reports both the submodule repair and the degradation when a salvaged initial stall is followed by a stalled re-check", async () => {
      // BLO-30301: this is the exact path CI drifted into when the sibling
      // "degrades to a warning ..." test ran on a 1ms budget with no shim, and it
      // is a distinct path from the test above -- there the initial probe *exits*
      // with the fault; here it stalls and the fault is recovered from partial
      // output. That difference is the whole point: it chains
      // salvageGitSubmoduleFaults (`ok: true, partial: true`) into the repair, and
      // then into a second stall at the verification site. Every one of those
      // steps is specified behaviour, so the run must end with both warnings --
      // the repair really did happen and only the re-check was inconclusive.
      //
      // CI reported `after 2 attempt(s)` while the initial probe had salvaged on
      // attempt 1; that count comes from the post-repair probe exhausting its own
      // budget, which is what pins this path rather than any other.
      const { repoRoot, submodulePath } = await createTempRepoWithSubmodule({ removeCheckout: true });
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      const shimDir = await makeTempDir("paperclip-git-shim-");
      const counterPath = path.join(shimDir, "status-calls");
      const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
      const shimPath = path.join(shimDir, "git");
      // Call 1 (initial probe): flush a real `-` fault record, *then* hang, so the
      // probe times out holding salvageable evidence. Calls 2+ (the post-repair
      // verification and its retry): the submodule is genuinely healthy by then,
      // so emit the leading-space record git would print -- which is not a fault,
      // leaves salvage empty, and exhausts the budget.
      await fs.writeFile(
        shimPath,
        [
          "#!/bin/sh",
          `if [ "$1" = "submodule" ] && [ "$2" = "status" ] && [ "$3" = "--recursive" ]; then`,
          `  calls=$(cat ${JSON.stringify(counterPath)} 2>/dev/null || echo 0)`,
          "  calls=$((calls + 1))",
          `  printf '%s' "$calls" > ${JSON.stringify(counterPath)}`,
          '  if [ "$calls" = "1" ]; then',
          `    echo '-1111111111111111111111111111111111111111 ${submodulePath}'`,
          "  else",
          `    echo ' 2222222222222222222222222222222222222222 ${submodulePath} (heads/main)'`,
          "  fi",
          "  exec sleep 30",
          "fi",
          `exec ${JSON.stringify(realGit)} "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(shimPath, 0o755);
      const previousPath = process.env.PATH;
      process.env.PATH = `${shimDir}${path.delimiter}${previousPath ?? ""}`;
      // The server resolves git past PATH (`resolveServerGitInvocation`), so pin it.
      process.env.PAPERCLIP_SERVER_GIT = shimPath;
      setSubmoduleInspectSettingsForTests({ timeoutMs: 2_000, attempts: 2, retryDelayMs: 1 });
      // The `repair_withheld` guard keys off whether the timed-out process group
      // survived SIGKILL. In the CI occurrence it had not, so the repair ran; pin
      // that rather than leaving it to how promptly a loaded host reaps `sleep`.
      // Without this the test would race the very same way the original did.
      setProcessGroupLivenessProbeForTests(() => false);

      try {
        const realized = await realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-salvaged-then-stalled",
            workspaceId: "workspace-submodule-salvaged-then-stalled",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: {
            id: "issue-submodule-salvaged-then-stalled",
            identifier: "PAP-SUBMODULE-SALVAGED-THEN-STALLED",
            title: "Repair off a salvaged stall, then survive a stalled re-check",
          },
          agent: {
            id: "agent-submodule-salvaged-then-stalled",
            name: "Codex Coder",
            companyId: "company-submodule-salvaged-then-stalled",
          },
          recorder,
        });

        expect(realized.strategy).toBe("project_primary");
        expect(realized.cwd).toBe(repoRoot);

        // Both halves are reported, in order, and neither is discarded.
        expect(realized.warnings).toHaveLength(2);
        expect(realized.warnings[0]).toBe(
          `Initialized git submodules before starting: ${submodulePath}`,
        );
        expect(realized.warnings[1]).toContain("Could not inspect git submodules");
        expect(realized.warnings[1]).toContain("inconclusive");

        // The initial probe salvaged its fault on the first stall rather than
        // retrying, so the two remaining calls are the post-repair budget.
        expect(await fs.readFile(counterPath, "utf8")).toBe("3");
        expect(
          operations.some(
            (operation) => operation.metadata?.action === "repair_uninitialized_submodules",
          ),
        ).toBe(true);

        // And the single degradation is attributed to `post_repair` -- the field
        // the sibling test now keys on. If this were ever recorded as `initial`,
        // the pairing above would be a real defect rather than the contract.
        const degradedOps = operations.filter(
          (operation) => operation.metadata?.action === "submodule_inspection_degraded",
        );
        expect(degradedOps).toHaveLength(1);
        expect(degradedOps[0]?.metadata).toMatchObject({
          stage: "post_repair",
          cause: "inconclusive_probe",
          attempts: 2,
        });
      } finally {
        setSubmoduleInspectSettingsForTests(null);
        setProcessGroupLivenessProbeForTests(null);
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        await fs.rm(shimDir, { recursive: true, force: true });
      }
    }, 120_000);

    it("ignores a non-integer submodule inspection override instead of truncating it to zero", async () => {
      // `Math.trunc(0.5)` is 0, which does not fall back: 0 attempts skips the
      // retry loop (degrading a healthy workspace) and a 0ms timeout disables
      // `executeProcess`'s timer entirely. Both fail open silently, so a
      // non-integer override must be rejected outright.
      const { repoRoot } = await createTempRepoWithSubmodule({ removeCheckout: false });
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      const previousAttempts = process.env.PAPERCLIP_WORKSPACE_SUBMODULE_INSPECT_ATTEMPTS;
      process.env.PAPERCLIP_WORKSPACE_SUBMODULE_INSPECT_ATTEMPTS = "0.5";

      try {
        const realized = await realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-bad-override",
            workspaceId: "workspace-submodule-bad-override",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: {
            id: "issue-submodule-bad-override",
            identifier: "PAP-SUBMODULE-BAD-OVERRIDE",
            title: "Reject a fractional attempts override",
          },
          agent: {
            id: "agent-submodule-bad-override",
            name: "Codex Coder",
            companyId: "company-submodule-bad-override",
          },
          recorder,
        });

        // The healthy checkout is inspected normally: no degradation at all.
        expect(
          realized.warnings.filter((warning) => warning.includes("Could not inspect git submodules")),
        ).toEqual([]);
        expect(
          operations.some((operation) => operation.metadata?.action === "submodule_inspection_degraded"),
        ).toBe(false);
      } finally {
        if (previousAttempts === undefined) delete process.env.PAPERCLIP_WORKSPACE_SUBMODULE_INSPECT_ATTEMPTS;
        else process.env.PAPERCLIP_WORKSPACE_SUBMODULE_INSPECT_ATTEMPTS = previousAttempts;
      }
    });

    it("ignores an oversized submodule inspection timeout instead of letting Node clamp it to 1ms", async () => {
      // Node clamps any `setTimeout` delay above `2^31 - 1` ms to *1ms* with a
      // `TimeoutOverflowWarning`. A plausible-looking large override (an extra
      // digit, or seconds/ms confusion) would therefore make every probe time out
      // immediately and degrade a perfectly healthy checkout -- the same
      // silent-fail-open class as the fractional-value bug above, arrived at from
      // the opposite end of the range.
      const { repoRoot } = await createTempRepoWithSubmodule({ removeCheckout: false });
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      const previousTimeout = process.env.PAPERCLIP_WORKSPACE_SUBMODULE_INSPECT_TIMEOUT_MS;
      // 2^31, the first value Node cannot represent.
      process.env.PAPERCLIP_WORKSPACE_SUBMODULE_INSPECT_TIMEOUT_MS = "2147483648";

      try {
        const realized = await realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-huge-override",
            workspaceId: "workspace-submodule-huge-override",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: {
            id: "issue-submodule-huge-override",
            identifier: "PAP-SUBMODULE-HUGE-OVERRIDE",
            title: "Reject an oversized timeout override",
          },
          agent: {
            id: "agent-submodule-huge-override",
            name: "Codex Coder",
            companyId: "company-submodule-huge-override",
          },
          recorder,
        });

        // Falls back to the 60s default, so the healthy checkout is inspected
        // normally rather than degrading on a 1ms timer.
        expect(
          realized.warnings.filter((warning) => warning.includes("Could not inspect git submodules")),
        ).toEqual([]);
        expect(
          operations.some((operation) => operation.metadata?.action === "submodule_inspection_degraded"),
        ).toBe(false);
      } finally {
        if (previousTimeout === undefined) delete process.env.PAPERCLIP_WORKSPACE_SUBMODULE_INSPECT_TIMEOUT_MS;
        else process.env.PAPERCLIP_WORKSPACE_SUBMODULE_INSPECT_TIMEOUT_MS = previousTimeout;
      }
    });

    it("ignores an undersized submodule inspection timeout instead of turning the knob into a fail-open switch", async () => {
      // A budget too small to ever complete fails open exactly like the oversized
      // case above: every probe times out, so every workspace takes the degrade
      // path and the submodule check stops running at all. `=60` -- meaning the
      // documented 60s, in a field that takes milliseconds -- is the likeliest way
      // to reach that state, so it must fall back rather than be honoured.
      const { repoRoot } = await createTempRepoWithSubmodule({ removeCheckout: false });
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();
      const previousTimeout = process.env.PAPERCLIP_WORKSPACE_SUBMODULE_INSPECT_TIMEOUT_MS;
      // Seconds-vs-milliseconds slip: the operator means 60s, the field takes ms.
      process.env.PAPERCLIP_WORKSPACE_SUBMODULE_INSPECT_TIMEOUT_MS = "60";

      try {
        const realized = await realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-submodule-tiny-override",
            workspaceId: "workspace-submodule-tiny-override",
            repoUrl: null,
            repoRef: "main",
          },
          config: {},
          issue: {
            id: "issue-submodule-tiny-override",
            identifier: "PAP-SUBMODULE-TINY-OVERRIDE",
            title: "Reject an undersized timeout override",
          },
          agent: {
            id: "agent-submodule-tiny-override",
            name: "Codex Coder",
            companyId: "company-submodule-tiny-override",
          },
          recorder,
        });

        // Falls back to the 60s default, so the healthy checkout is inspected
        // normally rather than degrading on a 60ms timer.
        expect(
          realized.warnings.filter((warning) => warning.includes("Could not inspect git submodules")),
        ).toEqual([]);
        expect(
          operations.some((operation) => operation.metadata?.action === "submodule_inspection_degraded"),
        ).toBe(false);
      } finally {
        if (previousTimeout === undefined) delete process.env.PAPERCLIP_WORKSPACE_SUBMODULE_INSPECT_TIMEOUT_MS;
        else process.env.PAPERCLIP_WORKSPACE_SUBMODULE_INSPECT_TIMEOUT_MS = previousTimeout;
      }
    });
  });

  it("repairs worktree submodules before running provision commands", async () => {
    const { repoRoot, submodulePath } = await createTempRepoWithSubmodule({ removeCheckout: false });
    const scriptsDir = path.join(repoRoot, "scripts");
    await fs.mkdir(scriptsDir, { recursive: true });
    await fs.writeFile(
      path.join(scriptsDir, "check-submodule.sh"),
      [
        "#!/bin/sh",
        "set -eu",
        `test -f ${submodulePath}/codec.txt`,
        "touch provision-ok",
        "",
      ].join("\n"),
      "utf8",
    );
    await runGit(repoRoot, ["add", "scripts/check-submodule.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add provision check"]);
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    const previousGitAllowProtocol = process.env.GIT_ALLOW_PROTOCOL;
    process.env.GIT_ALLOW_PROTOCOL = "file";
    try {
      const realized = await realizeExecutionWorkspace({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-submodule-provision",
          workspaceId: "workspace-submodule-provision",
          repoUrl: null,
          repoRef: "main",
        },
        config: {
          workspaceStrategy: {
            type: "git_worktree",
            branchTemplate: "{{issue.identifier}}-{{slug}}",
            provisionCommand: "sh ./scripts/check-submodule.sh",
          },
        },
        issue: {
          id: "issue-submodule-provision",
          identifier: "PAP-SUBMODULE-PROVISION",
          title: "Provision needs submodules",
        },
        agent: {
          id: "agent-submodule-provision",
          name: "Codex Coder",
          companyId: "company-submodule-provision",
        },
        recorder,
      });

      expect(realized.strategy).toBe("git_worktree");
      await expect(fs.stat(path.join(realized.cwd, submodulePath, "codec.txt"))).resolves.toBeTruthy();
      await expect(fs.stat(path.join(realized.cwd, "provision-ok"))).resolves.toBeTruthy();

      const repairIndex = operations.findIndex((operation) =>
        operation.metadata?.action === "repair_uninitialized_submodules"
      );
      const provisionIndex = operations.findIndex((operation) => operation.phase === "workspace_provision");
      expect(repairIndex).toBeGreaterThanOrEqual(0);
      expect(provisionIndex).toBeGreaterThanOrEqual(0);
      expect(repairIndex).toBeLessThan(provisionIndex);
    } finally {
      if (previousGitAllowProtocol === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
      else process.env.GIT_ALLOW_PROTOCOL = previousGitAllowProtocol;
    }
  }, 120_000);

  it("auto-detects the default branch when baseRef is not configured", async () => {
    // Create a repo with "master" as default branch (not "main")
    const repoRoot = await createTempRepo("master");

    // Set up a bare remote and push master so refs/remotes/origin/master
    // exists locally. Note: refs/remotes/origin/HEAD is NOT set by a manual
    // fetch — that requires git clone or git remote set-head. This test
    // exercises the heuristic fallback path in detectDefaultBranch.
    const bareRemote = await makeTempDir("paperclip-worktree-bare-");
    await runGit(bareRemote, ["init", "--bare"]);
    await runGit(repoRoot, ["remote", "add", "origin", bareRemote]);
    await runGit(repoRoot, ["push", "-u", "origin", "master"]);
    await runGit(repoRoot, ["fetch", "origin"]);

    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: null,
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          // No baseRef configured — should default to origin/master.
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-460",
        title: "Auto detect default branch",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    expect(workspace.strategy).toBe("git_worktree");
    expect(workspace.created).toBe(true);
    // The worktree should have been created successfully from the canonical remote base.
    const worktreeOp = operations.find(op => op.phase === "worktree_prepare" && op.metadata?.created);
    expect(worktreeOp).toBeDefined();
    expect(worktreeOp!.metadata!.baseRef).toBe("origin/master");
  }, 120_000);

  it("auto-detects the default branch via symbolic-ref when origin/HEAD is set", async () => {
    const repoRoot = await createTempRepo("main");
    await runGit(repoRoot, ["branch", "-f", "master", "main"]);

    // Ensure a `master` branch exists alongside `main` so the remote advertises
    // both. This test needs origin/master to assert the code prefers it over the
    // origin/HEAD symbolic-ref → main. Use -f so it works whether or not the
    // host's git default already created `master` at init (CI runners default to
    // master, so a plain `git branch master main` fails "already exists").
    await runGit(repoRoot, ["branch", "-f", "master", "main"]);

    const bareRemote = await makeTempDir("paperclip-worktree-bare-symref-");
    await runGit(bareRemote, ["init", "--bare"]);
    await runGit(repoRoot, ["remote", "add", "origin", bareRemote]);
    await runGit(repoRoot, ["branch", "-f", "master"]);
    await runGit(repoRoot, ["push", "-u", "origin", "main", "master"]);
    await runGit(repoRoot, ["fetch", "origin"]);
    // Explicitly set refs/remotes/origin/HEAD to exercise the symbolic-ref path
    // (git remote set-head -a requires the remote to advertise HEAD, so we set it manually)
    await runGit(repoRoot, ["remote", "set-head", "origin", "main"]);

    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: null,
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          // No baseRef configured — origin/master is preferred over the symbolic-ref.
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-461",
        title: "Auto detect default branch via symref",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    expect(workspace.strategy).toBe("git_worktree");
    expect(workspace.created).toBe(true);
    const worktreeOp = operations.find(op => op.phase === "worktree_prepare" && op.metadata?.created);
    expect(worktreeOp).toBeDefined();
    expect(worktreeOp!.metadata!.baseRef).toBe("origin/master");
  }, 120_000);

  it("removes a created git worktree and branch during cleanup", async () => {
    const repoRoot = await createTempRepo();

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-449",
        title: "Cleanup workspace",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    const cleanup = await cleanupExecutionWorkspaceArtifacts({
      workspace: {
        id: "execution-workspace-1",
        cwd: workspace.cwd,
        providerType: "git_worktree",
        providerRef: workspace.worktreePath,
        branchName: workspace.branchName,
        repoUrl: workspace.repoUrl,
        baseRef: workspace.repoRef,
        projectId: workspace.projectId,
        projectWorkspaceId: workspace.workspaceId,
        sourceIssueId: "issue-1",
        metadata: {
          createdByRuntime: true,
        },
      },
      projectWorkspace: {
        cwd: repoRoot,
        cleanupCommand: null,
      },
    });

    expect(cleanup.cleaned).toBe(true);
    expect(cleanup.warnings).toEqual([]);
    await expect(fs.stat(workspace.cwd)).rejects.toThrow();
    await expect(
      execFileAsync("git", ["branch", "--list", workspace.branchName!], { cwd: repoRoot }),
    ).resolves.toMatchObject({
      stdout: "",
    });
  });

  it("refuses an operator archive's forced removal of a dirty owned worktree (BLO-45629)", async () => {
    const repoRoot = await createTempRepo();
    const realize = (identifier: string) => realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: { workspaceStrategy: { type: "git_worktree", branchTemplate: "{{issue.identifier}}-{{slug}}" } },
      issue: { id: `issue-${identifier}`, identifier, title: "Dirty operator archive" },
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    });
    const cleanupDirty = async (identifier: string, trigger?: "operator") => {
      const workspace = await realize(identifier);
      await fs.writeFile(path.join(workspace.cwd, "uncommitted.txt"), "live work\n");
      const cleanup = await cleanupExecutionWorkspaceArtifacts({
        trigger,
        workspace: {
          id: `execution-workspace-${identifier}`,
          cwd: workspace.cwd,
          providerType: "git_worktree",
          providerRef: workspace.worktreePath,
          branchName: workspace.branchName,
          repoUrl: workspace.repoUrl,
          baseRef: workspace.repoRef,
          projectId: workspace.projectId,
          projectWorkspaceId: workspace.workspaceId,
          sourceIssueId: `issue-${identifier}`,
          metadata: null,
        },
        projectWorkspace: { cwd: repoRoot, cleanupCommand: null },
      });
      return { workspace, cleanup };
    };

    const operator = await cleanupDirty("PAP-480", "operator");
    expect(operator.cleanup.cleaned).toBe(false);
    expect(operator.cleanup.warnings.join("\n")).toContain("uncommitted changes");
    await expect(fs.readFile(path.join(operator.workspace.cwd, "uncommitted.txt"), "utf8")).resolves.toBe("live work\n");

    // Control: without the operator trigger the same dirty tree IS force-removed, so the
    // assertion above is the guard and not an artifact of the fixture.
    const control = await cleanupDirty("PAP-481");
    expect(control.cleanup.cleaned).toBe(true);
    await expect(fs.stat(control.workspace.cwd)).rejects.toThrow();
  }, 30_000);

  it.each([
    ["the removal of its worktree is refused", false],
    ["its worktree cannot be read in time", true],
  ])("keeps the recorded branch when %s", async (_name, unreadable) => {
    const repoRoot = await createTempRepo();
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", "recorded");
    await runGit(repoRoot, ["worktree", "add", "-b", "recorded", worktreePath]);
    // On another branch git no longer protects `recorded`, and it is fully merged.
    await runGit(worktreePath, ["checkout", "-b", "switched"]);

    const realStat = fs.stat.bind(fs);
    let answer = () => {};
    const stat = vi.spyOn(fs, "stat").mockImplementation(((target: any, ...rest: any[]) => {
      if (!unreadable || target !== worktreePath) return (realStat as any)(target, ...rest);
      setImmediate(() => vi.advanceTimersByTime(30_000));
      return new Promise((_, reject) => { answer = () => reject(new Error("answered late")); });
    }) as typeof fs.stat);
    if (unreadable) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      answer();
      stat.mockRestore();
      vi.useRealTimers();
    });

    const cleanup = await cleanupExecutionWorkspaceArtifacts({
      trigger: "collector",
      workspace: {
        id: "execution-workspace-1",
        cwd: worktreePath,
        providerType: "git_worktree",
        providerRef: worktreePath,
        branchName: "recorded",
        repoUrl: null,
        baseRef: null,
        projectId: null,
        projectWorkspaceId: null,
        sourceIssueId: null,
        metadata: { createdByRuntime: true },
      },
      projectWorkspace: { cwd: repoRoot, cleanupCommand: null },
    });

    expect(cleanup).toMatchObject({ cleaned: false, warnings: [expect.stringContaining(unreadable ? "Could not stat" : "Refusing to")] });
    expect(await readGit(repoRoot, ["branch", "--list", "recorded"])).toContain("recorded");
  });

  it("refuses an operator archive when worktree cleanliness is unverifiable (BLO-45629)", async () => {
    const repoRoot = await createTempRepo();
    const realize = (identifier: string) => realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: { workspaceStrategy: { type: "git_worktree", branchTemplate: "{{issue.identifier}}-{{slug}}" } },
      issue: { id: `issue-${identifier}`, identifier, title: "Unverifiable operator archive" },
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    });
    const cleanupWorktree = async (identifier: string, trigger?: "operator") => {
      const workspace = await realize(identifier);
      await fs.writeFile(path.join(workspace.cwd, "uncommitted.txt"), "live work\n");
      const cleanup = await cleanupExecutionWorkspaceArtifacts({
        trigger,
        workspace: {
          id: `execution-workspace-${identifier}`,
          cwd: workspace.cwd,
          providerType: "git_worktree",
          providerRef: workspace.worktreePath,
          branchName: workspace.branchName,
          repoUrl: workspace.repoUrl,
          baseRef: workspace.repoRef,
          projectId: workspace.projectId,
          projectWorkspaceId: workspace.workspaceId,
          sourceIssueId: `issue-${identifier}`,
          metadata: null,
        },
        projectWorkspace: { cwd: repoRoot, cleanupCommand: null },
      });
      return { workspace, cleanup };
    };

    const shimDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-git-status-fails-"));
    const shimPath = path.join(shimDir, "git");
    const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
    await fs.writeFile(
      shimPath,
      [
        "#!/bin/sh",
        'if [ "$1" = "status" ] && [ "$2" = "--porcelain" ]; then',
        '  echo "simulated status failure" >&2',
        "  exit 128",
        "fi",
        `exec ${JSON.stringify(realGit)} "$@"`,
        "",
      ].join("\n"),
      "utf8",
    );
    await fs.chmod(shimPath, 0o755);
    const previousServerGit = process.env.PAPERCLIP_SERVER_GIT;
    process.env.PAPERCLIP_SERVER_GIT = shimPath;
    try {
      const operator = await cleanupWorktree("PAP-482", "operator");
      expect(operator.cleanup.cleaned).toBe(false);
      expect(operator.cleanup.warnings.join("\n")).toContain("state could not be verified");
      expect(operator.cleanup.warnings.join("\n")).toContain("git status failed");
      await expect(fs.readFile(path.join(operator.workspace.cwd, "uncommitted.txt"), "utf8"))
        .resolves.toBe("live work\n");

      // Control: the same unverifiable tree is still removed by the non-operator path.
      const control = await cleanupWorktree("PAP-483");
      expect(control.cleanup.cleaned).toBe(true);
      await expect(fs.stat(control.workspace.cwd)).rejects.toThrow();
    } finally {
      if (previousServerGit === undefined) delete process.env.PAPERCLIP_SERVER_GIT;
      else process.env.PAPERCLIP_SERVER_GIT = previousServerGit;
      await fs.rm(shimDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("refuses an operator archive of a detached HEAD with unpushed commits (BLO-45957)", async () => {
    const repoRoot = await createTempRepo();
    const cleanupCommitted = async (identifier: string, detach: boolean) => {
      const workspace = await realizeExecutionWorkspace({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: "HEAD",
        },
        config: { workspaceStrategy: { type: "git_worktree", branchTemplate: "{{issue.identifier}}-{{slug}}" } },
        issue: { id: `issue-${identifier}`, identifier, title: "Detached operator archive" },
        agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
      });
      await fs.writeFile(path.join(workspace.cwd, "work.txt"), "unpushed\n");
      await runGit(workspace.cwd, ["add", "work.txt"]);
      await runGit(workspace.cwd, ["commit", "-m", "unpushed work"]);
      const head = await readGit(workspace.cwd, ["rev-parse", "HEAD"]);
      if (detach) await runGit(workspace.cwd, ["checkout", "--detach"]);
      const cleanup = await cleanupExecutionWorkspaceArtifacts({
        trigger: "operator",
        workspace: {
          id: `execution-workspace-${identifier}`,
          cwd: workspace.cwd,
          providerType: "git_worktree",
          providerRef: workspace.worktreePath,
          branchName: workspace.branchName,
          repoUrl: workspace.repoUrl,
          baseRef: workspace.repoRef,
          projectId: workspace.projectId,
          projectWorkspaceId: workspace.workspaceId,
          sourceIssueId: `issue-${identifier}`,
          metadata: null,
        },
        projectWorkspace: { cwd: repoRoot, cleanupCommand: null },
      });
      return { workspace, cleanup, head };
    };

    const detached = await cleanupCommitted("PAP-484", true);
    expect(detached.cleanup.warnings.join("\n")).toContain("HEAD is detached with unpushed commits");
    await expect(readGit(detached.workspace.cwd, ["rev-parse", "HEAD"])).resolves.toBe(detached.head);

    // Control: the same unpushed commit on a branch is still removed — the branch keeps it.
    const onBranch = await cleanupCommitted("PAP-485", false);
    expect(onBranch.cleanup.warnings.join("\n")).not.toContain("Refusing to remove git worktree");
    await expect(fs.stat(onBranch.workspace.cwd)).rejects.toThrow();
  }, 30_000);

  it("keeps an unmerged runtime-created branch and warns instead of force deleting it", async () => {
    const repoRoot = await createTempRepo();

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-451",
        title: "Keep unmerged branch",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await fs.writeFile(path.join(workspace.cwd, "unmerged.txt"), "still here\n", "utf8");
    await runGit(workspace.cwd, ["add", "unmerged.txt"]);
    await runGit(workspace.cwd, ["commit", "-m", "Keep unmerged work"]);

    const cleanup = await cleanupExecutionWorkspaceArtifacts({
      workspace: {
        id: "execution-workspace-1",
        cwd: workspace.cwd,
        providerType: "git_worktree",
        providerRef: workspace.worktreePath,
        branchName: workspace.branchName,
        repoUrl: workspace.repoUrl,
        baseRef: workspace.repoRef,
        projectId: workspace.projectId,
        projectWorkspaceId: workspace.workspaceId,
        sourceIssueId: "issue-1",
        metadata: {
          createdByRuntime: true,
        },
      },
      projectWorkspace: {
        cwd: repoRoot,
        cleanupCommand: null,
      },
    });

    expect(cleanup.cleaned).toBe(true);
    expect(cleanup.warnings).toHaveLength(1);
    expect(cleanup.warnings[0]).toContain(`Skipped deleting branch "${workspace.branchName}"`);
    await expect(
      execFileAsync("git", ["branch", "--list", workspace.branchName!], { cwd: repoRoot }),
    ).resolves.toMatchObject({
      stdout: expect.stringContaining(workspace.branchName!),
    });
  }, 120_000);

  it("records teardown and cleanup operations when a recorder is provided", async () => {
    const repoRoot = await createTempRepo();
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-541",
        title: "Cleanup recorder",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await cleanupExecutionWorkspaceArtifacts({
      workspace: {
        id: "execution-workspace-1",
        cwd: workspace.cwd,
        providerType: "git_worktree",
        providerRef: workspace.worktreePath,
        branchName: workspace.branchName,
        repoUrl: workspace.repoUrl,
        baseRef: workspace.repoRef,
        projectId: workspace.projectId,
        projectWorkspaceId: workspace.workspaceId,
        sourceIssueId: "issue-1",
        metadata: {
          createdByRuntime: true,
        },
      },
      projectWorkspace: {
        cwd: repoRoot,
        cleanupCommand: "printf 'cleanup ok\\n'",
      },
      recorder,
    });

    expect(operations.map((operation) => operation.phase)).toEqual([
      "workspace_teardown",
      "worktree_cleanup",
      "worktree_cleanup",
    ]);
    expect(operations[0]?.command).toBe("printf 'cleanup ok\\n'");
    expect(operations[1]?.metadata).toMatchObject({
      cleanupAction: "worktree_remove",
    });
    expect(operations[2]?.metadata).toMatchObject({
      cleanupAction: "branch_delete",
    });
  });
});

describe("inspectManagedGitWorktreeBranch when `git worktree list` fails (BLO-42089)", () => {
  // On the shared CephFS checkouts `git worktree list` walks every registration,
  // and a contended walk has run past its 30s bound while the worktree stayed
  // registered. A failed list must not become `not_registered`. The shim fails
  // only `worktree`, so every other git call in the inspection is real.
  // `exit` fails the list with exit 128; `stall` hangs it so the 30s bound fires;
  // `slowDir` runs the real list, but only once `<slowDir>/release` exists.
  async function withFailingWorktreeList<T>(
    run: () => Promise<T>,
    mode: "exit" | "stall" | { slowDir: string } = "exit",
  ): Promise<T> {
    const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
    const fakeBin = await makeTempDir("paperclip-git-list-fails-");
    const failList = mode === "stall"
      ? "exec sleep 300"
      : mode === "exit"
        ? `echo "simulated failure" >&2; exit 128`
        : `: > "${mode.slowDir}/started"; while [ ! -e "${mode.slowDir}/release" ]; do sleep 0.05; done; break`;
    await fs.writeFile(
      path.join(fakeBin, "git"),
      `#!/bin/sh\nfor arg in "$@"; do [ "$arg" = worktree ] && { ${failList}; }; done\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    const previousPath = process.env.PATH;
    const previousServerGit = process.env.PAPERCLIP_SERVER_GIT;
    process.env.PATH = `${fakeBin}${path.delimiter}${previousPath ?? ""}`;
    // BLO-42838: the server no longer resolves its git off PATH -- it pins the
    // real binary past the agent egress wrapper -- so prepending a fake `git`
    // here no longer reaches it. `PAPERCLIP_SERVER_GIT` is that pin's override
    // seam. Without this the stub is silently bypassed, `git worktree list`
    // succeeds, and these tests pass without ever entering the failure path
    // they exist to cover.
    process.env.PAPERCLIP_SERVER_GIT = path.join(fakeBin, "git");
    try {
      return await run();
    } finally {
      process.env.PATH = previousPath;
      if (previousServerGit === undefined) delete process.env.PAPERCLIP_SERVER_GIT;
      else process.env.PAPERCLIP_SERVER_GIT = previousServerGit;
      await fs.rm(fakeBin, { recursive: true, force: true });
    }
  }

  async function createLinkedWorktree(branchName: string) {
    const repoRoot = await createTempRepo();
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await runGit(repoRoot, ["worktree", "add", "-b", branchName, worktreePath]);
    return { repoRoot, worktreePath };
  }

  it("reads the worktree's own registration and keeps a registered worktree valid", async () => {
    const { worktreePath } = await createLinkedWorktree("BLO-42089-registered");

    const inspection = await withFailingWorktreeList(() =>
      inspectManagedGitWorktreeBranch({ worktreePath, expectedBranchName: "BLO-42089-registered" }),
    );

    expect(inspection).toMatchObject({ valid: true, reasonCode: null, actualBranchName: "BLO-42089-registered" });
  });

  it("still reports not_registered when the admin dir does not point back at the worktree", async () => {
    // The control: the fallback must not turn every failed list into a pass. A
    // `gitdir` naming some other checkout is exactly what an unregistered path
    // looks like from the inside.
    const { repoRoot, worktreePath } = await createLinkedWorktree("BLO-42089-dangling");
    await fs.writeFile(
      path.join(repoRoot, ".git", "worktrees", "BLO-42089-dangling", "gitdir"),
      `${path.join(repoRoot, ".paperclip", "worktrees", "somewhere-else", ".git")}\n`,
    );

    const inspection = await withFailingWorktreeList(() =>
      inspectManagedGitWorktreeBranch({ worktreePath, expectedBranchName: "BLO-42089-dangling" }),
    );

    expect(inspection).toMatchObject({ valid: false, reasonCode: "not_registered" });
  });

  // PEN-3381. Both stepping loops below drive SIMULATED time past a bound the
  // subject arms in simulated time, while everything the subject does in
  // between -- `git worktree list` and the other git subprocesses, a real
  // `fs.readFile` -- runs in REAL time. So each step has to hand that real work
  // some wall clock before simulated time is allowed to move again. Starve it
  // and fake time runs away from the subprocesses, and the subject reports a
  // stall that is not there: a false red on a contended runner, in a test whose
  // subject is fine, which reds the whole shard for an unrelated PR.
  //
  // Starvation is MEASURABLE, and measuring it is what set the number below.
  // Sweeping the per-step grace on an idle host and recording how much
  // SIMULATED time each loop needed before it settled:
  //
  //     grace    rethrows-stall   finalize   sameHead-repair
  //      20ms      125_000ms      130_000ms      575_000ms
  //      50ms       85_000ms       90_000ms      245_000ms
  //     100ms       75_000ms       70_000ms      135_000ms
  //     200ms       65_000ms       65_000ms       85_000ms
  //     400ms       60_000ms       60_000ms       60_000ms
  //
  // 60_000ms is the floor and it is structural, not empirical: these subjects
  // chain exactly two 30s bounds. Everything above it is fake time the real
  // work never got to use. The previous literal (20ms per step, i.e. 6 x 20ms =
  // 120ms of wall clock per 30s bound) was therefore ALREADY in the starved
  // regime on an IDLE host, overshooting the floor by 2x and by 9.6x -- so the
  // margin on the shared ARC pool, where this row measured a ~9.4x contention
  // multiplier, was not thin, it was already gone.
  //
  // The grace is DERIVED from the wall-clock budget we mean to grant per bound,
  // never written as a literal: a literal silently changes that budget whenever
  // the step size or the subject's bound is edited, which is the same drift
  // that left a 10_000ms vitest deadline wrapping a 30_000ms executionTarget in
  // two other tests on this row. 6_000ms per bound is 50x what the old literal
  // granted, and it costs ~13s of wall clock per test (13 steps x 1_000ms)
  // against the 60s suite-wide testTimeout.
  //
  // Nothing in either helper asserts how long the wait took, so this is
  // plumbing and widening it weakens no assertion. If these tests fail at this
  // budget the answer is NOT another multiplier: that is then a real finding
  // about worktree-inspection latency.
  const FAKE_STEP_MS = 5_000;
  const SUBJECT_BOUND_MS = 30_000;
  const STEPS_PER_BOUND = SUBJECT_BOUND_MS / FAKE_STEP_MS;
  const REAL_BUDGET_PER_BOUND_MS = 6_000;
  const STEP_REAL_GRACE_MS = REAL_BUDGET_PER_BOUND_MS / STEPS_PER_BOUND;
  // The measured floor, in steps, for a loop that is NOT starved.
  const SETTLE_FLOOR_STEPS = (2 * SUBJECT_BOUND_MS) / FAKE_STEP_MS;
  // Give up after this many bounds' worth of simulated time. Stated in bounds
  // so it keeps meaning the same thing if either constant above moves, and
  // deliberately below the suite testTimeout in REAL terms
  // (STEP_MAX x STEP_REAL_GRACE_MS = 36s < 60s) so a starved loop surfaces as
  // the named throw below rather than as an anonymous vitest timeout.
  const STEP_MAX_BOUNDS = 6;
  const STEP_MAX = STEP_MAX_BOUNDS * STEPS_PER_BOUND;

  // Stalls `git worktree list` (30s bound) and the direct `.git` read (reclaim
  // deadline), then steps fake time until the inspection settles.
  async function inspectWithListAndReadStalled(branchName: string, rethrowListStall?: boolean) {
    const { worktreePath } = await createLinkedWorktree(branchName);
    const dotGit = path.join(worktreePath, ".git");
    const realReadFile = fs.readFile.bind(fs);
    const realSetTimeout = globalThis.setTimeout;
    let releaseRead: (value: string) => void = () => {};
    const readSpy = vi.spyOn(fs, "readFile").mockImplementation(((file: unknown, ...rest: unknown[]) =>
      file === dotGit
        ? new Promise<string>((resolve) => { releaseRead = resolve; })
        : (realReadFile as (...args: unknown[]) => Promise<unknown>)(file, ...rest)) as never);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      return await withFailingWorktreeList(async () => {
        const settled = inspectManagedGitWorktreeBranch({ worktreePath, expectedBranchName: branchName, rethrowListStall })
          .then((value) => ({ value }), (error: unknown) => ({ error }));
        // Each bound is armed only when its call starts, so step fake time while
        // handing the real subprocesses STEP_REAL_GRACE_MS of wall clock per step.
        for (let step = 0; step < STEP_MAX; step += 1) {
          const done = await Promise.race([
            settled,
            new Promise<null>((resolve) => realSetTimeout(() => resolve(null), STEP_REAL_GRACE_MS)),
          ]);
          if (done) return done;
          await vi.advanceTimersByTimeAsync(FAKE_STEP_MS);
        }
        throw new Error(
          `inspection never settled: fake time outran the real work for ${STEP_MAX} steps ` +
            `(${STEP_MAX * FAKE_STEP_MS}ms simulated, ${STEP_MAX * STEP_REAL_GRACE_MS}ms real). ` +
            `The floor is ${SETTLE_FLOOR_STEPS} steps; see REAL_BUDGET_PER_BOUND_MS above.`,
        );
      }, "stall");
    } finally {
      vi.useRealTimers();
      // Settle the abandoned read so its reclaim-deadline hold is released.
      releaseRead("");
      readSpy.mockRestore();
    }
  }

  it("rethrows the list's stall when the direct read stalls too, instead of reporting not_registered", async () => {
    // Neither source answered. `not_registered` would park the issue for manual
    // repair on a guess, so the stall must surface as an error the run treats as
    // retryable.
    const outcome = await inspectWithListAndReadStalled("BLO-42089-stalled");
    expect(outcome).toMatchObject({
      error: { name: "GitCommandTimeoutError", message: expect.stringContaining("worktree list") },
    });
  });

  it("keeps not_registered for finalize, which must not turn a finished run into a retry", async () => {
    const outcome = await inspectWithListAndReadStalled("BLO-42089-finalize", false);
    expect(outcome).toMatchObject({ value: { valid: false, reasonCode: "not_registered" } });
  });

  // BLO-48176: the branch-incoherence evidence read a timed-out list as
  // "worktree path is not registered", so no safe repair could ever run on a
  // checkout whose list outlives the 30s bound (multicast: 302 worktrees, 49.7s).
  async function stallListUntilSettled<T>(run: () => Promise<T>) {
    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      return await withFailingWorktreeList(async () => {
        const settled = run().then((value) => ({ value }), (error: unknown) => ({ error }));
        for (let step = 0; step < STEP_MAX; step += 1) {
          const done = await Promise.race([
            settled,
            new Promise<null>((resolve) => realSetTimeout(() => resolve(null), STEP_REAL_GRACE_MS)),
          ]);
          if (done) return done;
          await vi.advanceTimersByTimeAsync(FAKE_STEP_MS);
        }
        throw new Error(
          `never settled: fake time outran the real work for ${STEP_MAX} steps ` +
            `(${STEP_MAX * FAKE_STEP_MS}ms simulated, ${STEP_MAX * STEP_REAL_GRACE_MS}ms real). ` +
            `The floor is ${SETTLE_FLOOR_STEPS} steps; see REAL_BUDGET_PER_BOUND_MS above.`,
        );
      }, "stall");
    } finally {
      vi.useRealTimers();
    }
  }

  it("still runs the sameHead safe repair when `git worktree list` times out (BLO-48176)", async () => {
    const { repoRoot, worktreePath } = await createLinkedWorktree("BLO-48176-live");
    await runGit(repoRoot, ["branch", "BLO-48176-recorded", "BLO-48176-live"]);

    const outcome = await stallListUntilSettled(() => ensureGitWorktreeBranchCoherent({
      db: null,
      repoRoot,
      worktreePath,
      expectedBranchName: "BLO-48176-recorded",
      sourceIssue: null,
      enableWorkspaceBranchReconcileForward: true,
    }));

    expect(outcome).toMatchObject({ value: { branchName: "BLO-48176-recorded" } });
    expect(await readGit(worktreePath, ["symbolic-ref", "--short", "HEAD"])).toBe("BLO-48176-recorded");
  });

  it.each([
    ["removes a clean worktree when the ownership list takes longer than the 30s dispatch bound", "collector", null, null],
    ["keeps a worktree that was edited while a slow ownership list ran", "collector", "edit", "it has uncommitted changes"],
    ["keeps a worktree with a commit made while a slow ownership list ran", "collector", "commit", "it has unpushed commits"],
    ["does not make an operator archive wait for a slow ownership list", "operator", null, "timed out after 30000ms"],
  ] as const)("%s", async (_name, trigger, meanwhile, refusal) => {
    const { repoRoot, worktreePath } = await createLinkedWorktree("slow-list-cleanup");
    await runGit(repoRoot, ["update-ref", "refs/remotes/origin/slow-list-cleanup", "HEAD"]);
    const slowDir = await makeTempDir("paperclip-git-list-slow-");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const cleanup = await withFailingWorktreeList(async () => {
        const settled = cleanupExecutionWorkspaceArtifacts({
          trigger,
          workspace: {
            id: "execution-workspace-1",
            cwd: worktreePath,
            providerType: "git_worktree",
            providerRef: worktreePath,
            branchName: "slow-list-cleanup",
            repoUrl: null,
            baseRef: null,
            projectId: null,
            projectWorkspaceId: null,
            sourceIssueId: null,
          },
          projectWorkspace: { cwd: repoRoot, cleanupCommand: null },
        });
        while (!existsSync(path.join(slowDir, "started"))) await new Promise((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(2 * SUBJECT_BOUND_MS);
        if (meanwhile) await fs.writeFile(path.join(worktreePath, "started-meanwhile.txt"), "work\n", "utf8");
        if (meanwhile === "commit") {
          await runGit(worktreePath, ["add", "."]);
          await runGit(worktreePath, ["commit", "-m", "started meanwhile"]);
        }
        await fs.writeFile(path.join(slowDir, "release"), "");
        return await settled;
      }, { slowDir });

      expect(cleanup).toMatchObject({
        cleaned: !refusal,
        warnings: refusal ? [expect.stringContaining(refusal)] : [],
      });
      expect(existsSync(worktreePath)).toBe(refusal !== null);
    } finally {
      vi.useRealTimers();
      await fs.rm(slowDir, { recursive: true, force: true });
    }
  });

  it("names the failed enumeration, not \"not registered\", when a diverged repair needs the list (BLO-48176)", async () => {
    const { repoRoot, worktreePath } = await createLinkedWorktree("BLO-48176-diverged-live");
    // Each branch carries a commit the other lacks, so only the diverged arm applies.
    await runGit(repoRoot, ["commit", "--allow-empty", "-m", "recorded work"]);
    await runGit(repoRoot, ["branch", "BLO-48176-diverged-recorded"]);
    await runGit(worktreePath, ["commit", "--allow-empty", "-m", "live work"]);

    const error = await withFailingWorktreeList(() => captureBranchCoherenceRefusal({
      db: createClaimantLookupDb({ kind: "rows", rows: [] }),
      repoRoot,
      worktreePath,
      expectedBranch: "BLO-48176-diverged-recorded",
    }));

    const reason = (error as { resultJson?: { workspaceValidation?: { safeRepair?: { reason?: string } } } })
      ?.resultJson?.workspaceValidation?.safeRepair?.reason;
    expect(reason).toContain("could not enumerate worktrees");
    expect(reason).not.toContain("not registered");
  }, 30_000);
});

describe("inspectManagedGitWorktreeBranch when `git worktree list` outgrows the output capture (BLO-51647)", () => {
  // onprem-k8s reached 525 registrations and `git worktree list --porcelain`
  // printed 271,934 bytes. The default 256 KiB capture keeps only the TAIL, so
  // the first registrations silently fell off the list and their live worktrees
  // failed validation as `not_registered`. The shim runs the real list and then
  // appends ~300 KiB of extra registrations, so the real one sits at the head.
  it("still finds a registration printed before 256 KiB of later entries", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "BLO-51647-head-of-list";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await runGit(repoRoot, ["worktree", "add", "-b", branchName, worktreePath]);

    const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
    const fakeBin = await makeTempDir("paperclip-git-list-long-");
    const padDir = `/nonexistent-blo-51647/${"p".repeat(380)}`;
    await fs.writeFile(
      path.join(fakeBin, "git"),
      [
        "#!/bin/sh",
        `if [ "$1" = worktree ] && [ "$2" = list ]; then`,
        `  "${realGit}" "$@" || exit $?`,
        `  i=0; while [ $i -lt 800 ]; do printf 'worktree ${padDir}/%d\nHEAD 0000000000000000000000000000000000000000\ndetached\n\n' $i; i=$((i+1)); done`,
        "  exit 0",
        "fi",
        `exec "${realGit}" "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const previousServerGit = process.env.PAPERCLIP_SERVER_GIT;
    process.env.PAPERCLIP_SERVER_GIT = path.join(fakeBin, "git");
    try {
      const listed = (await execFileAsync(path.join(fakeBin, "git"), ["worktree", "list", "--porcelain"], {
        cwd: repoRoot,
        maxBuffer: 8 * 1024 * 1024,
      })).stdout;
      // Guard the fixture: the list must really exceed the old capture.
      expect(Buffer.byteLength(listed)).toBeGreaterThan(256 * 1024);

      const inspection = await inspectManagedGitWorktreeBranch({ worktreePath, expectedBranchName: branchName });

      expect(inspection).toMatchObject({ valid: true, reasonCode: null, actualBranchName: branchName });
    } finally {
      if (previousServerGit === undefined) delete process.env.PAPERCLIP_SERVER_GIT;
      else process.env.PAPERCLIP_SERVER_GIT = previousServerGit;
      await fs.rm(fakeBin, { recursive: true, force: true });
    }
  }, 60_000);

  it("refuses a truncated list instead of returning its tail as the whole answer", async () => {
    const repoRoot = await createTempRepo();
    await runGit(repoRoot, ["worktree", "add", "-b", "BLO-51647-a", path.join(repoRoot, ".paperclip", "worktrees", "a")]);
    const args = ["worktree", "list", "--porcelain"];

    // The control: without the flag the capture still silently keeps the tail.
    expect(await runGitForTests(args, repoRoot, { maxStdoutBytes: 64 })).toContain("output truncated");
    await expect(runGitForTests(args, repoRoot, { maxStdoutBytes: 64, rejectTruncatedStdout: true }))
      .rejects.toMatchObject({ name: "GitCommandOutputTruncatedError" });
  });
});

describe("ensureRuntimeServicesForRun", () => {
  it("passes only known names of the agent's env to a service", async () => {
    const workspaceRoot = await makeTempDir("paperclip-runtime-env-");
    const out = path.join(workspaceRoot, "env.json");
    const log: string[] = [];
    try {
      await ensureRuntimeServicesForRun({
        runId: "run-env",
        agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
        issue: null,
        workspace: buildWorkspace(workspaceRoot),
        config: {
          workspaceRuntime: {
            services: [{
              name: "web",
              command: `node -e ${JSON.stringify(`require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env)); setInterval(() => {}, 1000)`)}`,
              env: { PAGER: "board" },
              lifecycle: "ephemeral",
            }],
          },
        },
        adapterEnv: { NODE_OPTIONS: "--no-warnings", PAGER: "agent", GH_TOKEN: "t" },
        onLog: async (_stream, chunk) => void log.push(chunk),
      });
      await vi.waitFor(async () => JSON.parse(await fs.readFile(out, "utf8")), { timeout: 30_000 });
      const env = JSON.parse(await fs.readFile(out, "utf8"));
      expect(env).toMatchObject({ GH_TOKEN: "t", PAGER: "board" });
      expect(env.NODE_OPTIONS ?? "").not.toContain("--no-warnings");
      expect(log.join("")).toContain("NODE_OPTIONS, PAGER");
    } finally {
      await releaseRuntimeServicesForRun("run-env");
    }
  }, 60_000);

  it("leaves manual runtime services untouched during agent runs", async () => {
    const workspaceRoot = await makeTempDir("paperclip-runtime-manual-");
    const workspace = buildWorkspace(workspaceRoot);

    const services = await ensureRuntimeServicesForRun({
      runId: "run-manual",
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      config: {
        desiredState: "manual",
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command: "node -e \"throw new Error('should not start')\"",
              port: { type: "auto" },
            },
          ],
        },
      },
      adapterEnv: {},
    });

    expect(services).toEqual([]);
  });

  it("requires Paperclip dev runtime services to pass /api/health readiness", async () => {
    const workspaceRoot = await makeTempDir("paperclip-runtime-health-");
    const workspace = buildWorkspace(workspaceRoot);
    const runId = "run-paperclip-health";
    const serviceCommand =
      "node -e \"const http=require('node:http'); http.createServer((req,res)=>{ if (req.url==='/api/health') { res.statusCode=503; res.end('database_unreachable'); return; } res.end('ok'); }).listen(Number(process.env.PORT), '127.0.0.1')\"";

    try {
      await expect(
        ensureRuntimeServicesForRun({
          runId,
          agent: {
            id: "agent-1",
            name: "Codex Coder",
            companyId: "company-1",
          },
          issue: null,
          workspace,
          config: {
            workspaceRuntime: {
              services: [
                {
                  name: "paperclip-dev",
                  command: serviceCommand,
                  cwd: ".",
                  port: { type: "auto" },
                  readiness: {
                    type: "http",
                    urlTemplate: "http://127.0.0.1:{{port}}",
                    timeoutSec: 3,
                    intervalMs: 100,
                  },
                  expose: {
                    type: "url",
                    urlTemplate: "http://127.0.0.1:{{port}}",
                  },
                  lifecycle: "shared",
                  stopPolicy: {
                    type: "manual",
                  },
                },
              ],
            },
          },
          adapterEnv: {},
        }),
      ).rejects.toThrow(/Readiness check failed for http:\/\/127\.0\.0\.1:\d+\/api\/health: received HTTP 503/);
    } finally {
      await releaseRuntimeServicesForRun(runId);
    }
  });

  it("uses explicit readiness URL when exposed URL is not the local probe address", async () => {
    const workspaceRoot = await makeTempDir("paperclip-runtime-explicit-readiness-");
    const workspace = buildWorkspace(workspaceRoot);
    const runId = "run-paperclip-explicit-readiness";
    const serviceCommand =
      "node -e \"const http=require('node:http'); http.createServer((req,res)=>{ if (req.url==='/api/health') { res.end('ok'); return; } res.statusCode=404; res.end('not found'); }).listen(Number(process.env.PORT), '127.0.0.1')\"";

    try {
      const services = await ensureRuntimeServicesForRun({
        runId,
        agent: {
          id: "agent-1",
          name: "Codex Coder",
          companyId: "company-1",
        },
        issue: null,
        workspace,
        config: {
          workspaceRuntime: {
            services: [
              {
                name: "paperclip-dev",
                command: serviceCommand,
                cwd: ".",
                port: { type: "auto" },
                readiness: {
                  type: "http",
                  urlTemplate: "http://127.0.0.1:{{port}}/api/health",
                  timeoutSec: 3,
                  intervalMs: 100,
                },
                expose: {
                  type: "url",
                  urlTemplate: "http://not-a-real-paperclip-host.invalid:{{port}}",
                },
                lifecycle: "shared",
                stopPolicy: {
                  type: "manual",
                },
              },
            ],
          },
        },
        adapterEnv: {},
      });

      expect(services).toHaveLength(1);
      expect(services[0]?.url).toMatch(/^http:\/\/not-a-real-paperclip-host\.invalid:\d+$/);
    } finally {
      await releaseRuntimeServicesForRun(runId);
    }
  });

  const ephemeralWebAcquire = (workspace: RealizedExecutionWorkspace, runId: string, version = "1") =>
    ensureRuntimeServicesForRun({
      runId,
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
      issue: null,
      workspace,
      config: {
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command:
                "node -e \"require('node:http').createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')\"",
              port: { type: "auto" },
              env: { VERSION: version },
              readiness: { type: "http", urlTemplate: "http://127.0.0.1:{{port}}", timeoutSec: 10, intervalMs: 100 },
              expose: { type: "url", urlTemplate: "http://127.0.0.1:{{port}}" },
              lifecycle: "ephemeral",
            },
          ],
        },
      },
      adapterEnv: {},
    });

  it("hands a repeat acquire its held services and releases every one it leased", async () => {
    const workspace = buildWorkspace(await makeTempDir("paperclip-runtime-reacquire-"));
    const runId = "run-reacquire";
    leasedRunIds.add(runId);

    const [first] = await ephemeralWebAcquire(workspace, runId);
    const [repeat] = await ephemeralWebAcquire(workspace, runId);
    expect(repeat).toMatchObject({ id: first!.id, url: first!.url, reused: true });
    const [changed] = await ephemeralWebAcquire(workspace, runId, "2");
    expect(changed!.id).not.toBe(first!.id);

    await releaseRuntimeServicesForRun(runId);
    leasedRunIds.delete(runId);

    await expect(fetch(first!.url!)).rejects.toThrow();
    await expect(fetch(changed!.url!)).rejects.toThrow();
  });

  it("still releases a service that becomes ready after the run was released", async () => {
    const workspace = buildWorkspace(await makeTempDir("paperclip-runtime-release-race-"));
    const runId = "run-release-race";
    leasedRunIds.add(runId);

    const acquiring = ephemeralWebAcquire(workspace, runId);
    // A cancel releases the run while the acquire is still waiting on readiness.
    await releaseRuntimeServicesForRun(runId);
    const [service] = await acquiring;
    await releaseRuntimeServicesForRun(runId);
    leasedRunIds.delete(runId);

    await expect(fetch(service!.url!)).rejects.toThrow();
  });

  it("reuses shared runtime services across runs and starts a new service after release", async () => {
    const workspaceRoot = await makeTempDir("paperclip-runtime-workspace-");
    const workspace = buildWorkspace(workspaceRoot);
    const serviceCommand =
      "node -e \"require('node:http').createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')\"";

    const config = {
      workspaceRuntime: {
        services: [
          {
            name: "web",
            command: serviceCommand,
            port: { type: "auto" },
            readiness: {
              type: "http",
              urlTemplate: "http://127.0.0.1:{{port}}",
              timeoutSec: 10,
              intervalMs: 100,
            },
            expose: {
              type: "url",
              urlTemplate: "http://127.0.0.1:{{port}}",
            },
            lifecycle: "shared",
            reuseScope: "project_workspace",
            stopPolicy: {
              type: "on_run_finish",
            },
          },
        ],
      },
    };

    const run1 = "run-1";
    const run2 = "run-2";
    leasedRunIds.add(run1);
    leasedRunIds.add(run2);

    const first = await ensureRuntimeServicesForRun({
      runId: run1,
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      config,
      adapterEnv: {},
    });

    expect(first).toHaveLength(1);
    expect(first[0]?.reused).toBe(false);
    expect(first[0]?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const response = await fetch(first[0]!.url!);
    expect(await response.text()).toBe("ok");

    const second = await ensureRuntimeServicesForRun({
      runId: run2,
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      config,
      adapterEnv: {},
    });

    expect(second).toHaveLength(1);
    expect(second[0]?.reused).toBe(true);
    expect(second[0]?.id).toBe(first[0]?.id);

    await releaseRuntimeServicesForRun(run1);
    leasedRunIds.delete(run1);
    await releaseRuntimeServicesForRun(run2);
    leasedRunIds.delete(run2);

    const run3 = "run-3";
    leasedRunIds.add(run3);
    const third = await ensureRuntimeServicesForRun({
      runId: run3,
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      config,
      adapterEnv: {},
    });

    expect(third).toHaveLength(1);
    expect(third[0]?.reused).toBe(false);
    expect(third[0]?.id).not.toBe(first[0]?.id);
  }, 120_000);

  it("does not reuse project-scoped shared services across different workspace launch contexts", async () => {
    const primaryWorkspaceRoot = await makeTempDir("paperclip-runtime-primary-");
    const worktreeWorkspaceRoot = path.join(primaryWorkspaceRoot, ".paperclip", "worktrees", "PAP-874-chat-speed-issues");
    await fs.mkdir(worktreeWorkspaceRoot, { recursive: true });

    const primaryWorkspace = buildWorkspace(primaryWorkspaceRoot);
    const executionWorkspace: RealizedExecutionWorkspace = {
      ...buildWorkspace(worktreeWorkspaceRoot),
      source: "task_session",
      strategy: "git_worktree",
      cwd: worktreeWorkspaceRoot,
      branchName: "PAP-874-chat-speed-issues",
      worktreePath: worktreeWorkspaceRoot,
    };
    const serviceCommand =
      "node -e \"require('node:http').createServer((req,res)=>res.end(process.env.PAPERCLIP_HOME)).listen(Number(process.env.PORT), '127.0.0.1')\"";
    const config = {
      workspaceRuntime: {
        services: [
          {
            name: "paperclip-dev",
            command: serviceCommand,
            cwd: ".",
            env: {
              PAPERCLIP_HOME: "{{workspace.cwd}}/.paperclip/runtime-services",
            },
            port: { type: "auto" },
            readiness: {
              type: "http",
              urlTemplate: "http://127.0.0.1:{{port}}",
              timeoutSec: 10,
              intervalMs: 100,
            },
            expose: {
              type: "url",
              urlTemplate: "http://127.0.0.1:{{port}}",
            },
            lifecycle: "shared",
            reuseScope: "project_workspace",
            stopPolicy: {
              type: "on_run_finish",
            },
          },
        ],
      },
    };

    const primaryRunId = "run-project-workspace";
    const executionRunId = "run-execution-workspace";
    leasedRunIds.add(primaryRunId);
    leasedRunIds.add(executionRunId);

    const primaryServices = await ensureRuntimeServicesForRun({
      runId: primaryRunId,
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace: primaryWorkspace,
      config,
      adapterEnv: {},
    });

    const executionServices = await ensureRuntimeServicesForRun({
      runId: executionRunId,
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace: executionWorkspace,
      executionWorkspaceId: "execution-workspace-1",
      config,
      adapterEnv: {},
    });

    expect(primaryServices).toHaveLength(1);
    expect(executionServices).toHaveLength(1);
    expect(primaryServices[0]?.reused).toBe(false);
    expect(executionServices[0]?.reused).toBe(false);
    expect(executionServices[0]?.id).not.toBe(primaryServices[0]?.id);
    expect(executionServices[0]?.executionWorkspaceId).toBe("execution-workspace-1");
    expect(executionServices[0]?.cwd).toBe(worktreeWorkspaceRoot);
    expect(executionServices[0]?.url).not.toBe(primaryServices[0]?.url);

    const primaryResponse = await fetch(primaryServices[0]!.url!);
    expect(await primaryResponse.text()).toBe(path.join(primaryWorkspaceRoot, ".paperclip", "runtime-services"));

    const executionResponse = await fetch(executionServices[0]!.url!);
    expect(await executionResponse.text()).toBe(path.join(worktreeWorkspaceRoot, ".paperclip", "runtime-services"));
  });

  it("does not leak parent Paperclip instance env into runtime service commands", async () => {
    const workspaceRoot = await makeTempDir("paperclip-runtime-env-");
    const workspace = buildWorkspace(workspaceRoot);
    const envCapturePath = path.join(workspaceRoot, "captured-env.json");
    const serviceCommand = [
      "node -e",
      JSON.stringify(
        [
          "const fs = require('node:fs');",
          `fs.writeFileSync(${JSON.stringify(envCapturePath)}, JSON.stringify({`,
          "paperclipConfig: process.env.PAPERCLIP_CONFIG ?? null,",
          "paperclipHome: process.env.PAPERCLIP_HOME ?? null,",
          "paperclipInstanceId: process.env.PAPERCLIP_INSTANCE_ID ?? null,",
          "databaseUrl: process.env.DATABASE_URL ?? null,",
          "customEnv: process.env.RUNTIME_CUSTOM_TOKEN ?? null,",
          "port: process.env.PORT ?? null,",
          "}));",
          "require('node:http').createServer((req, res) => res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');",
        ].join(" "),
      ),
    ].join(" ");

    process.env.PAPERCLIP_CONFIG = "/tmp/base-paperclip-config.json";
    process.env.PAPERCLIP_HOME = "/tmp/base-paperclip-home";
    process.env.PAPERCLIP_INSTANCE_ID = "base-instance";
    process.env.DATABASE_URL = "postgres://shared-db.example.com/paperclip";

    const runId = "run-env";
    leasedRunIds.add(runId);

    const services = await ensureRuntimeServicesForRun({
      runId,
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      executionWorkspaceId: "execution-workspace-1",
      config: {
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command: serviceCommand,
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
              stopPolicy: {
                type: "on_run_finish",
              },
            },
          ],
        },
      },
      adapterEnv: {
        RUNTIME_CUSTOM_TOKEN: "from-adapter",
      },
    });

    expect(services).toHaveLength(1);
    const captured = JSON.parse(await fs.readFile(envCapturePath, "utf8")) as Record<string, string | null>;
    expect(captured.paperclipConfig).toBeNull();
    expect(captured.paperclipHome).toBeNull();
    expect(captured.paperclipInstanceId).toBeNull();
    expect(captured.databaseUrl).toBeNull();
    expect(captured.customEnv).toBe("from-adapter");
    expect(captured.port).toMatch(/^\d+$/);
    expect(services[0]?.executionWorkspaceId).toBe("execution-workspace-1");
    expect(services[0]?.scopeType).toBe("execution_workspace");
    expect(services[0]?.scopeId).toBe("execution-workspace-1");
  });

  it("stops execution workspace runtime services by executionWorkspaceId", async () => {
    const workspaceRoot = await makeTempDir("paperclip-runtime-stop-");
    const workspace = buildWorkspace(workspaceRoot);
    const runId = "run-stop";
    leasedRunIds.add(runId);

    const services = await ensureRuntimeServicesForRun({
      runId,
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      executionWorkspaceId: "execution-workspace-stop",
      config: {
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command:
                "node -e \"require('node:http').createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')\"",
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
              stopPolicy: {
                type: "manual",
              },
            },
          ],
        },
      },
      adapterEnv: {},
    });

    expect(services[0]?.url).toBeTruthy();
    await stopRuntimeServicesForExecutionWorkspace({
      executionWorkspaceId: "execution-workspace-stop",
      workspaceCwd: workspace.cwd,
    });
    await releaseRuntimeServicesForRun(runId);
    leasedRunIds.delete(runId);
    await new Promise((resolve) => setTimeout(resolve, 250));

    await expect(fetch(services[0]!.url!)).rejects.toThrow();
  });

  it("does not stop services in sibling directories when matching by workspace cwd", async () => {
    const workspaceParent = await makeTempDir("paperclip-runtime-sibling-");
    const targetWorkspaceRoot = path.join(workspaceParent, "project");
    const siblingWorkspaceRoot = path.join(workspaceParent, "project-extended", "service");
    await fs.mkdir(targetWorkspaceRoot, { recursive: true });
    await fs.mkdir(siblingWorkspaceRoot, { recursive: true });

    const siblingWorkspace = buildWorkspace(siblingWorkspaceRoot);
    const runId = "run-sibling";
    leasedRunIds.add(runId);

    const services = await ensureRuntimeServicesForRun({
      runId,
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace: siblingWorkspace,
      executionWorkspaceId: "execution-workspace-sibling",
      config: {
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command:
                "node -e \"require('node:http').createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')\"",
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
              stopPolicy: {
                type: "manual",
              },
            },
          ],
        },
      },
      adapterEnv: {},
    });

    await stopRuntimeServicesForExecutionWorkspace({
      executionWorkspaceId: "execution-workspace-target",
      workspaceCwd: targetWorkspaceRoot,
    });

    const response = await fetch(services[0]!.url!);
    expect(await response.text()).toBe("ok");

    await releaseRuntimeServicesForRun(runId);
    leasedRunIds.delete(runId);
  });

  it("starts only the selected workspace-controlled runtime service", async () => {
    const workspaceRoot = await makeTempDir("paperclip-runtime-control-start-");
    const workspace = buildWorkspace(workspaceRoot);

    const services = await startRuntimeServicesForWorkspaceControl({
      actor: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      executionWorkspaceId: "execution-workspace-control-start",
      config: {
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command:
                "node -e \"require('node:http').createServer((req,res)=>res.end('web')).listen(Number(process.env.PORT), '127.0.0.1')\"",
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
            },
            {
              name: "worker",
              command:
                "node -e \"require('node:http').createServer((req,res)=>res.end('worker')).listen(Number(process.env.PORT), '127.0.0.1')\"",
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
            },
          ],
        },
      },
      adapterEnv: {},
      serviceIndex: 1,
    });

    expect(services).toHaveLength(1);
    expect(services[0]?.serviceName).toBe("worker");
    await expect(fetch(services[0]!.url!)).resolves.toMatchObject({ ok: true });

    await stopRuntimeServicesForExecutionWorkspace({
      executionWorkspaceId: "execution-workspace-control-start",
      workspaceCwd: workspace.cwd,
    });
  });

  it("stops only the selected execution workspace runtime service", async () => {
    const workspaceRoot = await makeTempDir("paperclip-runtime-control-stop-");
    const workspace = buildWorkspace(workspaceRoot);

    const services = await startRuntimeServicesForWorkspaceControl({
      actor: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      executionWorkspaceId: "execution-workspace-control-stop",
      config: {
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command:
                "node -e \"require('node:http').createServer((req,res)=>res.end('web')).listen(Number(process.env.PORT), '127.0.0.1')\"",
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
              stopPolicy: {
                type: "manual",
              },
            },
            {
              name: "worker",
              command:
                "node -e \"require('node:http').createServer((req,res)=>res.end('worker')).listen(Number(process.env.PORT), '127.0.0.1')\"",
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
              stopPolicy: {
                type: "manual",
              },
            },
          ],
        },
      },
      adapterEnv: {},
    });

    expect(services).toHaveLength(2);
    const web = services.find((service) => service.serviceName === "web");
    const worker = services.find((service) => service.serviceName === "worker");

    await stopRuntimeServicesForExecutionWorkspace({
      executionWorkspaceId: "execution-workspace-control-stop",
      workspaceCwd: workspace.cwd,
      runtimeServiceId: web?.id ?? null,
    });

    await expect(fetch(web!.url!)).rejects.toThrow();
    await expect(fetch(worker!.url!)).resolves.toMatchObject({ ok: true });

    await stopRuntimeServicesForExecutionWorkspace({
      executionWorkspaceId: "execution-workspace-control-stop",
      workspaceCwd: workspace.cwd,
      runtimeServiceId: worker?.id ?? null,
    });
  }, 120_000);
});

describe("buildWorkspaceRuntimeDesiredStatePatch", () => {
  it("derives service entries from command-first runtime config", () => {
    const services = listConfiguredRuntimeServiceEntries({
      workspaceRuntime: {
        commands: [
          { id: "web", name: "web", kind: "service", command: "pnpm dev" },
          { id: "db-migrate", name: "db:migrate", kind: "job", command: "pnpm db:migrate" },
        ],
      },
    });

    expect(services).toEqual([
      expect.objectContaining({
        id: "web",
        kind: "service",
        command: "pnpm dev",
      }),
    ]);
  });

  it("preserves sibling service state when updating a single configured runtime service", () => {
    const patch = buildWorkspaceRuntimeDesiredStatePatch({
      config: {
        workspaceRuntime: {
          services: [
            { name: "web", command: "pnpm dev" },
            { name: "worker", command: "pnpm worker" },
          ],
        },
      },
      currentDesiredState: "running",
      currentServiceStates: null,
      action: "stop",
      serviceIndex: 1,
    });

    expect(patch).toEqual({
      desiredState: "running",
      serviceStates: {
        "0": "running",
        "1": "stopped",
      },
    });
  });

  it("preserves manual service state when manually starting or stopping services", () => {
    const baseInput = {
      config: {
        workspaceRuntime: {
          services: [
            { name: "web", command: "pnpm dev" },
          ],
        },
      },
      currentDesiredState: "manual" as const,
      currentServiceStates: null,
      serviceIndex: 0,
    };

    expect(buildWorkspaceRuntimeDesiredStatePatch({
      ...baseInput,
      action: "start",
    })).toEqual({
      desiredState: "manual",
      serviceStates: {
        "0": "manual",
      },
    });

    expect(buildWorkspaceRuntimeDesiredStatePatch({
      ...baseInput,
      action: "stop",
    })).toEqual({
      desiredState: "manual",
      serviceStates: {
        "0": "manual",
      },
    });
  });
});

describe("resolveWorkspaceRuntimeReadinessTimeoutSec", () => {
  it("extends the default readiness timeout for dev-server commands", () => {
    expect(
      resolveWorkspaceRuntimeReadinessTimeoutSec({
        command: "pnpm dev",
        readiness: {
          type: "http",
          urlTemplate: "http://127.0.0.1:{{port}}",
        },
      }),
    ).toBe(90);
    expect(
      resolveWorkspaceRuntimeReadinessTimeoutSec({
        command: "npm run dev -- --host 127.0.0.1",
        readiness: {
          type: "http",
          urlTemplate: "http://127.0.0.1:{{port}}",
        },
      }),
    ).toBe(90);
  });

  it("keeps explicit readiness timeouts and non-dev defaults unchanged", () => {
    expect(
      resolveWorkspaceRuntimeReadinessTimeoutSec({
        command: "pnpm dev",
        readiness: {
          type: "http",
          timeoutSec: 12,
          urlTemplate: "http://127.0.0.1:{{port}}",
        },
      }),
    ).toBe(12);
    expect(
      resolveWorkspaceRuntimeReadinessTimeoutSec({
        command: "node server.js",
        readiness: {
          type: "http",
          urlTemplate: "http://127.0.0.1:{{port}}",
        },
      }),
    ).toBe(30);
  });
});

describe("executeProcess (timeout classification)", () => {
  // BLO-18784 follow-up. `close` fires only once every writer on the inherited
  // pipes is done, which can be long after the command itself exited: `git
  // submodule status --recursive` forks per submodule, so one straggler is
  // enough. Clearing the budget on `close` therefore let the timer fire against
  // a command that had already returned a definitive status, and `runGit` --
  // which checks `timedOut` before the exit code -- turned git's exit 128 into a
  // retryable stall that degrades to a non-fatal warning. A broken checkout
  // would have failed open.
  it("keeps a nonzero exit definitive when a descendant holds stdio past the budget", async () => {
    // Exits 128 immediately while a backgrounded grandchild keeps stdout open
    // for 5s -- well past both the 300ms budget and the 2s drain grace.
    const started = Date.now();
    const result = await executeProcessForTests({
      command: "sh",
      args: ["-c", "sh -c 'sleep 5' & exit 128"],
      cwd: os.tmpdir(),
      timeoutMs: 300,
    });

    expect(result.code).toBe(128);
    expect(result.timedOut).toBe(false);
    // Settled on the drain bound rather than waiting out the straggler.
    expect(Date.now() - started).toBeLessThan(4_000);
  }, 15_000);

  it("still reports a timeout, and reaps the tree, when the command itself stalls", async () => {
    // Nothing exits on its own here: the budget has to kill it. Signalling only
    // the direct child leaves the descendant running -- against the same
    // checkout we have already given up waiting for, which is how one stalled
    // probe makes the *next* one slower. The marker file is the observable
    // proof: it is only ever written if the grandchild outlived the timeout.
    const markerDir = await makeTempDir("paperclip-reap-");
    const markerPath = path.join(markerDir, "survived");
    const started = Date.now();

    try {
      const result = await executeProcessForTests({
        command: "sh",
        args: ["-c", `sh -c 'sleep 2; : > ${JSON.stringify(markerPath)}' & wait`],
        cwd: os.tmpdir(),
        timeoutMs: 300,
      });

      expect(result.timedOut).toBe(true);
      expect(result.code).not.toBe(0);
      // Settled on the timeout rather than hanging until the descendant finished.
      expect(Date.now() - started).toBeLessThan(5_000);

      // Outlive the grandchild's own sleep, then confirm it never got there.
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      await expect(fs.stat(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fs.rm(markerDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("reaps a TERM-resistant descendant before the caller can start its next attempt", async () => {
    // The timeout path sends SIGTERM, then escalates to SIGKILL. If the group
    // leader exits on SIGTERM but a descendant ignores it, that descendant must
    // be dead by the time this call resolves -- `inspectGitSubmoduleReadiness`
    // retries after a backoff (WORKSPACE_SUBMODULE_INSPECT_RETRY_DELAY_MS, 1s)
    // that is shorter than the remaining kill grace, so leaving the SIGKILL
    // merely *scheduled* would overlap attempt N+1 with a straggler still
    // walking the same checkout.
    const markerDir = await makeTempDir("paperclip-reap-ignore-term-");
    const markerPath = path.join(markerDir, "survived");
    const pidPath = path.join(markerDir, "descendant.pid");
    const started = Date.now();

    try {
      const result = await executeProcessForTests({
        command: "sh",
        args: [
          "-c",
          [
            `sh -c 'trap "" TERM; echo $$ > ${JSON.stringify(pidPath)}; sleep 7; : > ${JSON.stringify(markerPath)}' &`,
            `trap "exit 0" TERM`,
            "wait",
          ].join("\n"),
        ],
        cwd: os.tmpdir(),
        timeoutMs: 300,
      });

      expect(result.timedOut).toBe(true);
      expect(Date.now() - started).toBeLessThan(5_000);

      const descendantPid = Number((await fs.readFile(pidPath, "utf8")).trim());
      expect(Number.isInteger(descendantPid)).toBe(true);

      // SIGKILL is issued before we resolve, but reaping is the kernel's to
      // schedule -- poll rather than asserting on the same tick. The bound is
      // well inside the 1s retry backoff, and far short of the ~2.7s the
      // descendant survived when the escalation was left on the clock.
      const deadline = Date.now() + 750;
      let alive = true;
      while (Date.now() < deadline) {
        try {
          process.kill(descendantPid, 0);
        } catch {
          alive = false;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(alive).toBe(false);

      // Belt and braces: the descendant never reached its own post-sleep write.
      await new Promise((resolve) => setTimeout(resolve, 7_500));
      await expect(fs.stat(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fs.rm(markerDir, { recursive: true, force: true });
    }
    // 40_000, matching the sibling drain-grace case below. This body sleeps a
    // deliberate 7_500 to prove the descendant stays reaped, so its floor is
    // ~9.8s (measured 9857ms on a quiet 64-core host, load1 ~11) and the old
    // 15_000 left only 1.5x -- too thin for a merge-queue shard (BLO-22985).
    // The `< 5_000` assertion above still enforces reap promptness; this only
    // bounds a hang.
  }, 40_000);

  it("destroys captured stdio when drain grace expires after a clean exit", async () => {
    // A command can exit 0 while a descendant still owns the inherited pipes.
    // Drain grace must resolve the call, but it also has to close our captured
    // stream handles; otherwise the pipe, listeners, and output accumulators live
    // until the descendant eventually exits.
    const markerDir = await makeTempDir("paperclip-stdio-drain-");
    const markerPath = path.join(markerDir, "write-after-drain");
    // The invariant is an ordering one: the call must return on the 2s
    // PROCESS_STDIO_DRAIN_GRACE_MS rather than waiting for the descendant. The
    // return budget is therefore derived from that 2s contract and kept
    // INDEPENDENT of the descendant delay — tying the two together would let any
    // implementation that returns before the descendant writes pass, however long
    // its grace had silently grown.
    //
    // 7s is 3.5x the contract and 1.5x the 4.65s worst case observed under
    // merge-queue load (BLO-22985); it fails a grace inflated past ~5s. A tighter
    // bound is not available: 5s is only 1.07x that observed worst case and would
    // have failed on the very occurrence this issue was opened for.
    const DRAIN_GRACE_RETURN_BUDGET_MS = 7_000;
    // Comfortably above the budget so the two stay decoupled, and above the call's
    // own timeoutMs so a call that really waits for the descendant trips that too.
    const DESCENDANT_WRITE_DELAY_MS = 12_000;
    const writerScript = `
      const fs = require("node:fs");
      setTimeout(() => {
        fs.writeSync(1, "late output after drain\\n");
        fs.writeFileSync(${JSON.stringify(markerPath)}, "survived");
      }, ${DESCENDANT_WRITE_DELAY_MS});
    `;
    const launcherScript = `
      const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, ["-e", ${JSON.stringify(writerScript)}], {
        stdio: ["ignore", "inherit", "inherit"],
      });
      child.unref();
      process.exit(0);
    `;
    const started = Date.now();

    try {
      const result = await executeProcessForTests({
        command: process.execPath,
        args: ["-e", launcherScript],
        cwd: os.tmpdir(),
        timeoutMs: 10_000,
      });

      expect(result.code).toBe(0);
      expect(result.timedOut).toBe(false);
      const elapsedMs = Date.now() - started;
      expect(elapsedMs).toBeLessThan(DRAIN_GRACE_RETURN_BUDGET_MS);

      // Load-independent half of the same ordering invariant: the descendant has
      // not written yet, so a call that returned only after the descendant's write
      // fails here regardless of how contended the shard is.
      await expect(fs.stat(markerPath)).rejects.toMatchObject({ code: "ENOENT" });

      // Without destroying the captured streams, the descendant keeps stdout open,
      // writes successfully, and leaves the marker after this call has returned.
      // Wait past the descendant's own write deadline before asserting absence.
      await new Promise((resolve) =>
        setTimeout(resolve, DESCENDANT_WRITE_DELAY_MS - elapsedMs + 2_500),
      );
      await expect(fs.stat(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fs.rm(markerDir, { recursive: true, force: true });
    }
  }, 40_000);

  it("reports a clean exit unchanged", async () => {
    const result = await executeProcessForTests({
      command: "sh",
      args: ["-c", "printf 'ok\\n'"],
      cwd: os.tmpdir(),
      timeoutMs: 10_000,
    });

    expect(result.code).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.stdout).toBe("ok\n");
  }, 15_000);

  it("keeps a character that arrives in two parts, and counts its bytes", async () => {
    const result = await executeProcessForTests({
      command: "sh",
      args: ["-c", "printf 'a\\303'; printf '\\303' >&2; sleep 0.3; printf '\\251b'; printf '\\251' >&2"],
      cwd: os.tmpdir(),
    });
    expect(result).toMatchObject({ stdout: "a\u00e9b", stderr: "\u00e9", stdoutBytes: 4, stderrBytes: 2, stdoutTruncated: false });
    const cut = await executeProcessForTests({
      command: "sh",
      args: ["-c", "printf 'aa\\303'; sleep 0.3; printf '\\251b'"],
      cwd: os.tmpdir(),
      maxStdoutBytes: 3,
    });
    expect(cut).toMatchObject({ stdoutTruncated: true, stdoutBytes: 5 });
    expect(cut.stdout.split("\n")[1]).toBe("\u00e9b");
  }, 15_000);

  it("settles within budget when a wedged direct child emits neither exit nor close (BLO-20047)", async () => {
    // The tests above all rely on `exit`/`close` eventually firing. A direct
    // child wedged in uninterruptible I/O (D state) on a stalled mount fires
    // neither: SIGKILL stays pending-but-undelivered until the syscall
    // returns. No real subprocess can be made to do that on demand, so this
    // drives a stub `child_process.spawn` return value that never emits
    // either event, and asserts the call still settles from the timeout
    // path alone.
    //
    // Revert check: with the settle call removed from the kill timer (or
    // `killTimer.unref()` restored so the timer cannot fire on its own),
    // this hangs until the surrounding test timeout kills the run.
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const fakeStdout = { on: vi.fn(), off: vi.fn(), destroy: vi.fn(), setEncoding: vi.fn() };
    const fakeStderr = { on: vi.fn(), off: vi.fn(), destroy: vi.fn(), setEncoding: vi.fn() };
    const fakeChild: Record<string, unknown> = {
      pid: 999_999_999,
      stdout: fakeStdout,
      stderr: fakeStderr,
      kill: vi.fn(),
    };
    fakeChild.on = vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      listeners.set(event, handler);
      return fakeChild;
    });
    vi.mocked(spawn).mockImplementationOnce(() => fakeChild as unknown as ChildProcess);
    // `terminateChildProcess` signals the fabricated pid directly -- stub
    // `process.kill` so the test never sends a real signal to an
    // arbitrary/unrelated process on the host.
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    setProcessGroupLivenessProbeForTests(() => true);
    const started = Date.now();

    try {
      const result = await executeProcessForTests({
        command: "unused-because-spawn-is-stubbed",
        args: [],
        cwd: os.tmpdir(),
        timeoutMs: 50,
      });
      const elapsed = Date.now() - started;

      expect(result.timedOut).toBe(true);
      // Never `0`: callers that branch on `code === 0` without checking
      // `timedOut` (BLO-20047 AC bullet 3 -- `runWorkspaceCommand`,
      // `recordWorkspaceCommandOperation`) must not read a wedged-and-killed
      // child as a clean success once they gain a timeout budget.
      expect(result.code).toBeNull();
      expect(result.processGroupAliveAfterTimeout).toBe(true);
      // Floor: timeoutMs (50) + SIGTERM->SIGKILL grace (5_000) + the bounded
      // post-kill liveness wait (750, PROCESS_TIMEOUT_GROUP_LIVENESS_GRACE_MS)
      // = 5_800, all timers -- the child is a stub, so there is no real work in
      // the span. Measured 5819/5822/5821ms on a quiet 64-core host (load1
      // ~10-11), i.e. ~20ms of non-timer overhead. The old 6_500 left 679ms of
      // slack (1.12x): three chained timers only have to fire ~230ms late each
      // to trip it, and this file's original BLO-22985 ejection was a 33%
      // overrun on a comparable timer-dominated span. 12_000 is 2.06x the
      // measured floor and still well inside the 15_000 per-test cap, so a
      // genuine regression fails here with this message rather than on the
      // harness timeout.
      expect(elapsed).toBeLessThan(12_000);
      // Confirms the promise settled purely off the timeout timers: `exit`
      // and `close` handlers were armed but this stub never invoked them.
      expect(listeners.has("exit")).toBe(true);
      expect(listeners.has("close")).toBe(true);
    } finally {
      killSpy.mockRestore();
      setProcessGroupLivenessProbeForTests(null);
    }
  }, 15_000);
});

describe("isProcessGroupAlive", () => {
  // Every other test in this file drives `setProcessGroupLivenessProbeForTests`,
  // which proves the *policy* built on top of `isProcessGroupAlive` but never
  // calls the real `process.kill(-pgid, 0)` primitive. These stub
  // `process.kill` itself instead, to exercise that primitive directly.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports alive when process.kill(-pgid, 0) does not throw", () => {
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    expect(isProcessGroupAliveForTests(4242)).toBe(true);
    expect(killSpy).toHaveBeenCalledWith(-4242, 0);
  });

  it("reports not-alive when process.kill(-pgid, 0) throws ESRCH", () => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
    expect(isProcessGroupAliveForTests(4242)).toBe(false);
  });

  it("documented false-degrade: an unreaped zombie group leader still answers signal 0, reading as alive", () => {
    // A group leader that has exited but not yet been reaped keeps its PID
    // reserved by the kernel, so `kill(pid, 0)` still succeeds -- identical to
    // the genuinely-alive case above. `isProcessGroupAlive` cannot tell the
    // two apart without parsing `/proc/<pid>/stat` for state `Z` (Linux-only).
    // BLO-20047 accepts this as a false *degrade*, never a false proceed --
    // see the function's doc comment in workspace-runtime.ts.
    vi.spyOn(process, "kill").mockImplementation(() => true);
    expect(isProcessGroupAliveForTests(4242)).toBe(true);
  });
});

describe("resolveShell (shell fallback)", () => {
  const originalShell = process.env.SHELL;
  const originalPlatform = process.platform;

  afterEach(() => {
    if (originalShell !== undefined) {
      process.env.SHELL = originalShell;
    } else {
      delete process.env.SHELL;
    }
    Object.defineProperty(process, "platform", { value: originalPlatform });
  });

  it("returns process.env.SHELL when set", () => {
    process.env.SHELL = process.execPath;
    expect(resolveShell()).toBe(process.execPath);
  });

  it("trims whitespace from SHELL env var", () => {
    process.env.SHELL = `  ${process.execPath}  `;
    expect(resolveShell()).toBe(process.execPath);
  });

  it("preserves non-absolute shell names so PATH lookup still works", () => {
    process.env.SHELL = "zsh";
    expect(resolveShell()).toBe("zsh");
  });

  it("falls back to /bin/sh on non-Windows when SHELL is unset", () => {
    delete process.env.SHELL;
    Object.defineProperty(process, "platform", { value: "linux" });
    expect(resolveShell()).toBe("/bin/sh");
  });

  it("falls back to sh (bare) on Windows when SHELL is unset", () => {
    delete process.env.SHELL;
    Object.defineProperty(process, "platform", { value: "win32" });
    expect(resolveShell()).toBe("sh");
  });

  it("falls back to /bin/sh on darwin when SHELL is unset", () => {
    delete process.env.SHELL;
    Object.defineProperty(process, "platform", { value: "darwin" });
    expect(resolveShell()).toBe("/bin/sh");
  });

  it("treats empty SHELL as unset and uses platform fallback", () => {
    process.env.SHELL = "";
    Object.defineProperty(process, "platform", { value: "linux" });
    expect(resolveShell()).toBe("/bin/sh");
  });

  it("treats whitespace-only SHELL as unset and uses platform fallback", () => {
    process.env.SHELL = "   ";
    Object.defineProperty(process, "platform", { value: "win32" });
    expect(resolveShell()).toBe("sh");
  });

  it("falls back when SHELL points to a missing absolute path", () => {
    process.env.SHELL = "/definitely/missing/zsh";
    Object.defineProperty(process, "platform", { value: "linux" });
    expect(resolveShell()).toBe("/bin/sh");
  });
});

describe("readLocalServicePortOwner", () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform });
  });

  it("detects the owner of a listening TCP port", async () => {
    try {
      await execFileAsync("lsof", ["-v"]);
    } catch {
      return;
    }

    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : null;
      expect(port).toBeTypeOf("number");

      const owner = await readLocalServicePortOwner(port!);
      expect(owner).toBe(process.pid);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
  });

  it("accepts service cwd nested within the requested workspace", async () => {
    const workspace = await makeTempDir("paperclip-runtime-workspace-");
    const serviceCwd = path.join(workspace, "server");
    await fs.mkdir(serviceCwd);

    await expect(isLocalServiceProcessInWorkspace(serviceCwd, workspace)).resolves.toBe(true);
  });

  it("keeps a live registry record adoptable when cwd inspection is unsupported", async () => {
    try {
      await execFileAsync("lsof", ["-v"]);
    } catch {
      return;
    }

    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : null;
    const serviceKey = `unsupported-cwd-${randomUUID()}`;
    const paperclipHome = await makeTempDir("paperclip-runtime-home-");
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = `unsupported-cwd-${randomUUID()}`;
    expect(port).toBeTypeOf("number");

    try {
      await writeLocalServiceRegistryRecord({
        version: 1,
        serviceKey,
        profileKind: "workspace-runtime",
        serviceName: "node",
        command: "node",
        cwd: process.cwd(),
        envFingerprint: "",
        port,
        url: null,
        pid: process.pid,
        processGroupId: null,
        provider: "local_process",
        runtimeServiceId: null,
        reuseKey: null,
        startedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        metadata: null,
      });
      Object.defineProperty(process, "platform", { value: "darwin" });

      await expect(findAdoptableLocalService({
        serviceKey,
        cwd: process.cwd(),
        port,
      })).resolves.toMatchObject({ pid: expect.any(Number), port });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
      await fs.rm(paperclipHome, { recursive: true, force: true });
    }
  });

  it("trusts unavailable cwd for registry records only off Linux", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    await expect(isLocalServiceRegistryCwdCompatible(null, process.cwd())).resolves.toBe(true);

    Object.defineProperty(process, "platform", { value: "linux" });
    await expect(isLocalServiceRegistryCwdCompatible(null, process.cwd())).resolves.toBe(false);
  });

  it("refuses to adopt a listener whose real cwd belongs to another workspace", async () => {
    if (process.platform !== "linux") return;
    try {
      await execFileAsync("lsof", ["-v"]);
    } catch {
      return;
    }

    const targetWorkspace = await makeTempDir("paperclip-runtime-target-");
    const ownerWorkspace = await makeTempDir("paperclip-runtime-owner-");
    const paperclipHome = await makeTempDir("paperclip-runtime-home-");
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = `cross-workspace-${randomUUID()}`;
    const serviceKey = `cross-workspace-${randomUUID()}`;
    const child = spawn(
      process.execPath,
      [
        "-e",
        "const server=require('node:http').createServer((req,res)=>res.end('ok')); server.listen(0, '127.0.0.1', () => console.log(server.address().port));",
      ],
      { cwd: ownerWorkspace, stdio: ["ignore", "pipe", "inherit"] },
    );
    const port = await new Promise<number>((resolve, reject) => {
      let output = "";
      child.stdout?.on("data", (chunk) => {
        output += String(chunk);
        const value = Number.parseInt(output.trim(), 10);
        if (Number.isInteger(value) && value > 0) resolve(value);
      });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`Port owner exited before listening: ${code ?? "unknown"}`)));
    });

    try {
      await expect(findAdoptableLocalService({
        serviceKey,
        serviceName: "node",
        command: "node",
        cwd: targetWorkspace,
        port,
      })).resolves.toBeNull();

      await writeLocalServiceRegistryRecord({
        version: 1,
        serviceKey,
        profileKind: "workspace-runtime",
        serviceName: "node",
        command: "node",
        cwd: targetWorkspace,
        envFingerprint: "",
        port,
        url: null,
        pid: child.pid!,
        processGroupId: null,
        provider: "local_process",
        runtimeServiceId: null,
        reuseKey: null,
        startedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        metadata: null,
      });
      await expect(findAdoptableLocalService({
        serviceKey,
        serviceName: "node",
        command: "node",
        cwd: targetWorkspace,
        port,
      })).resolves.toBeNull();

      await expect(startRuntimeServicesForWorkspaceControl({
        actor: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
        issue: null,
        workspace: buildWorkspace(targetWorkspace),
        config: {
          workspaceRuntime: {
            services: [{
              name: "web",
              command: "node",
              cwd: ".",
              port,
              lifecycle: "shared",
            }],
          },
        },
        adapterEnv: {},
      })).rejects.toThrow(new RegExp(`cross-workspace port conflict.*pid ${child.pid}.*${ownerWorkspace.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i"));
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      await fs.rm(paperclipHome, { recursive: true, force: true });
    }
  });
});

describeEmbeddedPostgres("stale locked worktree of another run (BLO-67159)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-workspace-stale-lock-");
    db = createDb(tempDb.connectionString);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it.each([
    { status: "running", kept: true, parentDir: undefined },
    { status: "failed", kept: false, parentDir: undefined },
    { status: "running", kept: true, parentDir: ".paperclip/worktrees/moved" },
    { status: "failed", kept: true, parentDir: undefined, jobUnreleased: true },
  ])("keeps the lock of a $status run: $kept, parent dir $parentDir", async ({ status, kept, parentDir, jobUnreleased }) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codex Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status });
    if (jobUnreleased) {
      await db.insert(externalRuntimeReservations).values({ companyId, agentId, runId, slotId: 0 });
    }
    const stale = await createLockedMissingWorktree(`paperclip-owned branch={branch} workspace=- run=${runId}`, parentDir ? "branch" : "zero");

    const realized = realizeWorktreeForTest(stale.repoRoot, "main", db, undefined, parentDir);

    // A moved parent dir puts the stale entry off the computed path, where the branch lookup reports it.
    if (kept) await expect(realized).rejects.toThrow(parentDir ? "is not reusable" : "locked worktree");
    else await expect(realized).resolves.toMatchObject({ cwd: stale.cwd });
  });
});

describeEmbeddedPostgres("workspace dirty quarantine branch repair", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-workspace-dirty-quarantine-");
    db = createDb(tempDb.connectionString);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(workspaceRuntimeServices);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  async function createDirtyMismatchRepo(input: {
    expectedBranch: string;
    actualBranch: string;
  }) {
    const repoRoot = await createTempRepo();
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", input.expectedBranch);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", input.expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", input.actualBranch, worktreePath, input.expectedBranch]);
    const actualBranchHead = await readGit(worktreePath, ["rev-parse", input.actualBranch]);
    await fs.appendFile(path.join(worktreePath, "README.md"), "dirty tracked work\n", "utf8");
    await fs.writeFile(path.join(worktreePath, "untracked.txt"), "dirty untracked work\n", "utf8");
    return { repoRoot, worktreePath, actualBranchHead };
  }

  async function seedDirtyQuarantineRecords(input: {
    repoRoot: string;
    worktreePath: string;
    expectedBranch: string;
    actualBranch: string;
    sourceIdentifier?: string;
    claimant?: "idle" | "active" | "none";
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const sourceIssueId = randomUUID();
    const sourceWorkspaceId = randomUUID();
    const runId = randomUUID();
    const now = new Date();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `Q${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codex Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Paperclip App",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: input.repoRoot,
      isPrimary: true,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "manual",
      status: "running",
      startedAt: now,
      updatedAt: now,
    });
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Repair dirty branch mismatch",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      identifier: input.sourceIdentifier ?? "PAP-455",
    });
    await db.insert(executionWorkspaces).values({
      id: sourceWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      sourceIssueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: input.expectedBranch,
      status: "active",
      cwd: input.worktreePath,
      providerRef: input.worktreePath,
      baseRef: "HEAD",
      branchName: input.expectedBranch,
      providerType: "git_worktree",
      lastUsedAt: now,
      updatedAt: now,
    });
    await db
      .update(issues)
      .set({ executionWorkspaceId: sourceWorkspaceId, executionRunId: runId, updatedAt: now })
      .where(eq(issues.id, sourceIssueId));

    let claimant:
      | {
        issueId: string;
        workspaceId: string;
        runId: string | null;
        identifier: string;
      }
      | null = null;
    if (input.claimant && input.claimant !== "none") {
      const claimantIssueId = randomUUID();
      const claimantWorkspaceId = randomUUID();
      const claimantRunId = input.claimant === "active" ? randomUUID() : null;
      const claimantIdentifier = "PAP-999";
      await db.insert(issues).values({
        id: claimantIssueId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Live branch claimant",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        identifier: claimantIdentifier,
      });
      if (claimantRunId) {
        await db.insert(heartbeatRuns).values({
          id: claimantRunId,
          companyId,
          agentId,
          invocationSource: "manual",
          status: "running",
          startedAt: now,
          updatedAt: now,
        });
      }
      await db.insert(executionWorkspaces).values({
        id: claimantWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId,
        sourceIssueId: claimantIssueId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: input.actualBranch,
        status: "active",
        cwd: path.join(input.repoRoot, ".paperclip", "claimants", claimantWorkspaceId),
        providerRef: path.join(input.repoRoot, ".paperclip", "claimants", claimantWorkspaceId),
        baseRef: "HEAD",
        branchName: input.actualBranch,
        providerType: "git_worktree",
        lastUsedAt: new Date(now.getTime() + 1_000),
        updatedAt: new Date(now.getTime() + 1_000),
      });
      await db
        .update(issues)
        .set({
          executionWorkspaceId: claimantWorkspaceId,
          executionRunId: claimantRunId,
          updatedAt: now,
        })
        .where(eq(issues.id, claimantIssueId));
      claimant = {
        issueId: claimantIssueId,
        workspaceId: claimantWorkspaceId,
        runId: claimantRunId,
        identifier: claimantIdentifier,
      };
    }

    return {
      companyId,
      agentId,
      projectId,
      projectWorkspaceId,
      sourceIssueId,
      sourceWorkspaceId,
      runId,
      claimant,
      sourceIdentifier: input.sourceIdentifier ?? "PAP-455",
    };
  }

  async function restoreDirtyQuarantine(input: {
    repoRoot: string;
    worktreePath: string;
    expectedBranch: string;
    actualBranch: string;
    ids: Awaited<ReturnType<typeof seedDirtyQuarantineRecords>>;
    recorder?: WorkspaceOperationRecorder | null;
    baseRef?: string;
  }) {
    return ensurePersistedExecutionWorkspaceAvailable({
      db,
      base: {
        baseCwd: input.repoRoot,
        source: "project_primary",
        projectId: input.ids.projectId,
        workspaceId: input.ids.projectWorkspaceId,
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: input.ids.sourceWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: input.worktreePath,
        providerRef: input.worktreePath,
        projectId: input.ids.projectId,
        projectWorkspaceId: input.ids.projectWorkspaceId,
        repoUrl: null,
        baseRef: input.baseRef ?? "HEAD",
        branchName: input.expectedBranch,
      },
      issue: {
        id: input.ids.sourceIssueId,
        identifier: input.ids.sourceIdentifier,
        title: "Repair dirty branch mismatch",
      },
      agent: {
        id: input.ids.agentId,
        name: "Codex Coder",
        companyId: input.ids.companyId,
      },
      heartbeatRunId: input.ids.runId,
      enableWorkspaceBranchReconcileForward: true,
      enableWorkspaceDirtyQuarantineRepair: true,
      recorder: input.recorder ?? null,
    });
  }

  it("quarantines dirty foreign-branch work into a rescue branch before restoring the recorded branch", async () => {
    const expectedBranch = "PAP-455-recorded";
    const actualBranch = "PAP-455-live";
    const { repoRoot, worktreePath, actualBranchHead } = await createDirtyMismatchRepo({
      expectedBranch,
      actualBranch,
    });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-455",
      claimant: "none",
    });
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    const restored = await restoreDirtyQuarantine({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      ids,
      recorder,
    });

    expect(restored?.branchName).toBe(expectedBranch);
    const warning = restored?.warnings.find((entry) => entry.includes("dirty worktree state was quarantined"));
    expect(warning).toBeTruthy();
    const rescueBranch = warning?.match(/"([^"]+)"/)?.[1] ?? "";
    expect(rescueBranch).toMatch(/^paperclip\/rescue\/PAP-455\/\d{8}T\d{6}Z$/);
    const rescueCommitSha = await readGit(repoRoot, ["rev-parse", rescueBranch]);
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.toBe("");
    await expect(readGit(repoRoot, ["rev-parse", actualBranch])).resolves.toBe(actualBranchHead);
    await expect(readGit(repoRoot, ["show", `${rescueBranch}:untracked.txt`])).resolves.toBe("dirty untracked work");

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.companyId, ids.companyId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.issueId).toBe(ids.sourceIssueId);
    expect(comments[0]?.body).toContain(`Rescue branch: \`${rescueBranch}\``);
    expect(comments[0]?.body).toContain(`Rescue commit: \`${rescueCommitSha}\``);
    expect(comments[0]?.body).toContain("Dirty file count: `2`");
    expect(comments[0]?.body).toContain("`untracked.txt`");
    expect(comments[0]?.body).toContain("- Claimant: none");

    const activityRows = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.companyId, ids.companyId));
    expect(activityRows).toEqual([
      expect.objectContaining({
        action: "execution_workspace.dirty_worktree_quarantined",
        entityType: "execution_workspace",
        entityId: ids.sourceWorkspaceId,
        details: expect.objectContaining({
          rescueBranch,
          rescueCommitSha,
          fileCount: 2,
          dirtyPathSample: expect.arrayContaining(["README.md", "untracked.txt"]),
        }),
      }),
    ]);
    expect(operations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        command: `git checkout -b ${rescueBranch}`,
        metadata: expect.objectContaining({
          branchIncoherenceDirtyQuarantineRepair: true,
          rescueBranch,
          fileCount: 2,
        }),
      }),
      expect.objectContaining({
        command: null,
        metadata: expect.objectContaining({
          branchIncoherenceDirtyQuarantineRepair: true,
          rescueBranch,
          rescueCommitSha,
        }),
      }),
    ]));
  }, 20_000);

  // BLO-55723 / BLO-54736: two prepares raced the repair inside one second. The peer
  // quarantined to the same second-resolution rescue name, so our `checkout -b` collided
  // ("already exists") and the row was blocked although the tree was already repaired.
  async function runRaceWithPeerRepair(peer: boolean | "leaves-merge-in-progress", key = peer === true ? "PAP-470" : "PAP-471") {
    const peerRepairs = peer !== false;
    const expectedBranch = `${key}-recorded`;
    const actualBranch = `${key}-live`;
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: key,
      claimant: "none",
    });
    const recorder: WorkspaceOperationRecorder = {
      ...createWorkspaceOperationRecorderDouble().recorder,
      recordOperation: async (op) => {
        const rescue = op.command?.match(/^git checkout -b (paperclip\/rescue\/\S+)$/)?.[1];
        if (rescue) {
          // The peer wins the race with the identical rescue name.
          await readGit(worktreePath, ["checkout", "-b", rescue]);
          if (peerRepairs) {
            await readGit(worktreePath, ["add", "-A"]);
            await readGit(worktreePath, ["commit", "-m", "peer rescue"]);
            await readGit(worktreePath, ["checkout", expectedBranch]);
            if (peer === "leaves-merge-in-progress") {
              const mergeHead = await readGit(worktreePath, ["rev-parse", "--git-path", "MERGE_HEAD"]);
              await fs.writeFile(path.resolve(worktreePath, mergeHead), `${await readGit(worktreePath, ["rev-parse", "HEAD"])}\n`);
            }
          } else {
            await readGit(worktreePath, ["checkout", actualBranch]);
          }
        }
        const result = await op.run();
        return { id: "op", status: result.status ?? "succeeded" } as unknown as WorkspaceOperation;
      },
    };
    const attempt = restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids, recorder });
    return { attempt, worktreePath, expectedBranch };
  }

  it("accepts a concurrent attempt's repair when the rescue branch name collides", async () => {
    const { attempt, worktreePath, expectedBranch } = await runRaceWithPeerRepair(true);
    const restored = await attempt;
    expect(restored?.branchName).toBe(expectedBranch);
    expect(restored?.warnings.some((w) => w.includes("lost a race to a concurrent attempt"))).toBe(true);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.toBe("");
  }, 20_000);

  it("still fails a rescue-branch collision when the worktree was not repaired", async () => {
    const { attempt, worktreePath } = await runRaceWithPeerRepair(false);
    await expect(attempt).rejects.toMatchObject({ code: "workspace_validation_failed" });
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.not.toBe("");
  }, 20_000);

  it("still fails a rescue-branch collision when the peer left a git operation in progress", async () => {
    const { attempt } = await runRaceWithPeerRepair("leaves-merge-in-progress", "PAP-472");
    await expect(attempt).rejects.toMatchObject({ code: "workspace_validation_failed" });
  }, 20_000);

  // Ally review on #3858: a failure AFTER our own repair restored the tree (here the final
  // operation record) must not be mistaken for a peer's repair just because the tree reads clean.
  it("keeps a post-restore repair failure fatal even though the worktree reads repaired", async () => {
    const expectedBranch = "PAP-473-recorded";
    const actualBranch = "PAP-473-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot, worktreePath, expectedBranch, actualBranch, sourceIdentifier: "PAP-473", claimant: "none",
    });
    const recorder: WorkspaceOperationRecorder = {
      ...createWorkspaceOperationRecorderDouble().recorder,
      recordOperation: async (op) => {
        if (op.command == null && op.metadata?.rescueCommitSha) throw new Error("operation log write failed");
        const result = await op.run();
        return { id: "op", status: result.status ?? "succeeded" } as unknown as WorkspaceOperation;
      },
    };
    const attempt = restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids, recorder });
    await expect(attempt).rejects.toMatchObject({ code: "workspace_validation_failed" });
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.toBe("");
  }, 20_000);

  // BLO-55723: the recorded branch was deleted (closed PR) while the worktree sat
  // dirty on another branch; the repair used to refuse forever.
  it("quarantines dirty work and recreates the recorded branch when it no longer exists", async () => {
    const expectedBranch = "PAP-460-recorded-missing";
    const actualBranch = "PAP-460-live";
    const { repoRoot, worktreePath, actualBranchHead } = await createDirtyMismatchRepo({
      expectedBranch,
      actualBranch,
    });
    await runGit(repoRoot, ["branch", "-D", expectedBranch]);
    const baseHead = await readGit(repoRoot, ["rev-parse", "HEAD"]);
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-460",
      claimant: "none",
    });

    const restored = await restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids });

    expect(restored?.branchName).toBe(expectedBranch);
    const warning = restored?.warnings.find((entry) => entry.includes("dirty worktree state was quarantined"));
    expect(warning).toContain("did not exist, so it was recreated from");
    const rescueBranch = warning?.match(/"([^"]+)"/)?.[1] ?? "";
    expect(rescueBranch).toMatch(/^paperclip\/rescue\/PAP-460\/\d{8}T\d{6}Z$/);
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    await expect(readGit(worktreePath, ["rev-parse", "HEAD"])).resolves.toBe(baseHead);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.toBe("");
    await expect(readGit(repoRoot, ["rev-parse", actualBranch])).resolves.toBe(actualBranchHead);
    await expect(readGit(repoRoot, ["show", `${rescueBranch}:untracked.txt`])).resolves.toBe("dirty untracked work");
    await expect(readGit(repoRoot, ["show", `${rescueBranch}:README.md`])).resolves.toContain("dirty tracked work");
  }, 20_000);

  it("recreates a locally-missing recorded branch from origin/<branch> so its pushed history survives", async () => {
    const expectedBranch = "PAP-461-recorded-pruned";
    const actualBranch = "PAP-461-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const tree = await readGit(repoRoot, ["rev-parse", `${expectedBranch}^{tree}`]);
    const pushedSha = await readGit(repoRoot, ["commit-tree", tree, "-p", expectedBranch, "-m", "pushed task commit"]);
    await runGit(repoRoot, ["update-ref", `refs/remotes/origin/${expectedBranch}`, pushedSha]);
    await runGit(repoRoot, ["branch", "-D", expectedBranch]);
    const ids = await seedDirtyQuarantineRecords({
      repoRoot, worktreePath, expectedBranch, actualBranch, sourceIdentifier: "PAP-461", claimant: "none",
    });

    const restored = await restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids });

    expect(restored?.branchName).toBe(expectedBranch);
    expect(restored?.warnings.join("\n")).toContain(`recreated from origin/${expectedBranch}`);
    await expect(readGit(worktreePath, ["rev-parse", "HEAD"])).resolves.toBe(pushedSha);
  }, 20_000);

  it("counts a failed fetch when the recorded branch is recreated from the detected branch (BLO-64231)", async () => {
    const expectedBranch = "PAP-463-recorded-missing";
    const actualBranch = "PAP-463-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    await runGit(repoRoot, ["branch", "-D", expectedBranch]);
    await runGit(repoRoot, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
    await runGit(repoRoot, ["remote", "add", "origin", path.join(repoRoot, "no-such-remote")]);
    const ids = await seedDirtyQuarantineRecords({
      repoRoot, worktreePath, expectedBranch, actualBranch, sourceIdentifier: "PAP-463", claimant: "none",
    });

    await restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids });

    expect(await baseRefRefreshFailures(await fs.realpath(repoRoot))).toBe(1);
  }, 20_000);

  it("refuses and leaves the dirty tree untouched when the recorded branch and base ref are both missing", async () => {
    const expectedBranch = "PAP-462-recorded-missing";
    const actualBranch = "PAP-462-live";
    const { repoRoot, worktreePath, actualBranchHead } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    await runGit(repoRoot, ["branch", "-D", expectedBranch]);
    const ids = await seedDirtyQuarantineRecords({
      repoRoot, worktreePath, expectedBranch, actualBranch, sourceIdentifier: "PAP-462", claimant: "none",
    });

    await expect(restoreDirtyQuarantine({
      repoRoot, worktreePath, expectedBranch, actualBranch, ids, baseRef: "no-such-base",
    })).rejects.toThrow(/base ref "no-such-base" to resolve/);
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
    await expect(readGit(worktreePath, ["rev-parse", "HEAD"])).resolves.toBe(actualBranchHead);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.not.toBe("");
  }, 20_000);

  it("quarantines a worktree wedged mid-rebase and clears the interrupted rebase state", async () => {
    const expectedBranch = "PAP-456-recorded";
    const repoRoot = await createTempRepo("master");
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, expectedBranch]);
    await fs.writeFile(path.join(worktreePath, "README.md"), "feature change\n", "utf8");
    await runGit(worktreePath, ["commit", "-am", "Feature change"]);
    const expectedBranchHead = await readGit(worktreePath, ["rev-parse", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "README.md"), "master change\n", "utf8");
    await runGit(repoRoot, ["commit", "-am", "Master change"]);
    await expect(runGit(worktreePath, ["rebase", "master"])).rejects.toThrow();
    const rebaseStatePath = await readGit(worktreePath, ["rev-parse", "--git-path", "rebase-merge"]);
    expect(existsSync(path.resolve(worktreePath, rebaseStatePath))).toBe(true);
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe("");

    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch: "PAP-456-live",
      sourceIdentifier: "PAP-456",
      claimant: "none",
    });
    const { recorder } = createWorkspaceOperationRecorderDouble();

    const restored = await restoreDirtyQuarantine({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch: "PAP-456-live",
      ids,
      recorder,
    });

    expect(restored?.branchName).toBe(expectedBranch);
    const warning = restored?.warnings.find((entry) => entry.includes("dirty worktree state was quarantined"));
    expect(warning).toContain("An interrupted git rebase was also cleared");
    const rescueBranch = warning?.match(/"([^"]+)"/)?.[1] ?? "";
    expect(rescueBranch).toMatch(/^paperclip\/rescue\/PAP-456\/\d{8}T\d{6}Z$/);

    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.toBe("");
    expect(existsSync(path.resolve(worktreePath, rebaseStatePath))).toBe(false);
    await expect(readGit(repoRoot, ["rev-parse", expectedBranch])).resolves.toBe(expectedBranchHead);
    await expect(readGit(repoRoot, ["show", `${rescueBranch}:README.md`])).resolves.toContain("<<<<<<<");

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.companyId, ids.companyId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("Interrupted operation: `git rebase`");
  }, 20_000);

  it("clears an interrupted bisect without running the repository's hooks", async () => {
    const [expectedBranch, actualBranch] = ["PAP-457-recorded", "PAP-457-live"];
    const repoRoot = await createTempRepo("master");
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath]);
    await runGit(worktreePath, ["commit", "--allow-empty", "-m", "live"]);
    await runGit(worktreePath, ["bisect", "start"]);
    await runGit(worktreePath, ["bisect", "bad"]);
    await runGit(repoRoot, ["branch", "bystander"]);
    await runGit(worktreePath, ["symbolic-ref", "refs/bisect/skip-link", "refs/heads/bystander"]);
    await fs.writeFile(path.join(worktreePath, "README.md"), "dirty\n", "utf8");
    const ids = await seedDirtyQuarantineRecords({
      repoRoot, worktreePath, expectedBranch, actualBranch, sourceIdentifier: "PAP-457", claimant: "none",
    });
    const ran = path.join(repoRoot, "..", `${path.basename(repoRoot)}-hook-ran`);
    await fs.writeFile(path.join(repoRoot, ".git/hooks/reference-transaction"), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });

    const { recorder, operations } = createWorkspaceOperationRecorderDouble();
    try {
      const restored = await restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids, recorder });
      expect(restored?.warnings.join()).toContain("An interrupted git bisect was also cleared");
      expect(operations.map((operation) => operation.result.system).join()).toContain("state files of the interrupted git bisect");
      expect(existsSync(ran)).toBe(false);
    } finally {
      await fs.rm(ran, { force: true });
      await fs.rm(path.join(repoRoot, ".git/hooks/reference-transaction"), { force: true });
    }
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    await expect(readGit(worktreePath, ["for-each-ref", "refs/bisect"])).resolves.toBe("");
    await expect(readGit(repoRoot, ["branch", "--list", "bystander"])).resolves.toContain("bystander");
    const gitDir = await readGit(worktreePath, ["rev-parse", "--absolute-git-dir"]);
    expect((await fs.readdir(gitDir)).filter((name) => name.startsWith("BISECT"))).toEqual([]);
  }, 60_000);

  it("records that it cleared a bisect with nothing marked", async () => {
    const [expectedBranch, actualBranch] = ["PAP-458-recorded", "PAP-458-live"];
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    await runGit(worktreePath, ["bisect", "start"]);
    await expect(readGit(worktreePath, ["for-each-ref", "refs/bisect"])).resolves.toBe("");
    const ids = await seedDirtyQuarantineRecords({
      repoRoot, worktreePath, expectedBranch, actualBranch, sourceIdentifier: "PAP-458", claimant: "none",
    });
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();
    await restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids, recorder });
    const cleared = operations.filter((operation) => operation.metadata?.clearedInProgressOperation === "bisect");
    expect(cleared.map((operation) => operation.result)).toEqual([
      { status: "succeeded", system: expect.stringMatching(/^Removed the state files .*: .*BISECT_LOG.*BISECT_START\n$/) },
    ]);
  }, 60_000);

  it("rescues a dirty worktree only when its changed files need no filter of the repository's own", async () => {
    const [expectedBranch, actualBranch] = ["PAP-459-recorded", "PAP-459-live"];
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    await runGit(repoRoot, ["config", "filter.shout.clean", "tr a-z A-Z"]);
    await fs.writeFile(path.join(repoRoot, ".git/info/attributes"), "*.sec filter=shout\n", "utf8");
    // Committed through the filter and then deleted, so the rescue has nothing of it to store.
    await fs.writeFile(path.join(worktreePath, "gone.sec"), "old\n", "utf8");
    await runGit(worktreePath, ["add", "gone.sec"]);
    await runGit(worktreePath, ["commit", "-m", "Filtered file"]);
    await fs.rm(path.join(worktreePath, "gone.sec"));
    await fs.writeFile(path.join(worktreePath, " new.sec"), "plain\n", "utf8");
    const ids = await seedDirtyQuarantineRecords({
      repoRoot, worktreePath, expectedBranch, actualBranch, sourceIdentifier: "PAP-459", claimant: "none",
    });
    const input = { repoRoot, worktreePath, expectedBranch, actualBranch, ids };

    await expect(restoreDirtyQuarantine(input)).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          safeRepair: expect.objectContaining({
            succeeded: false,
            reason: expect.stringContaining('only this repository\'s own config defines "shout"'),
          }),
        }),
      },
    });
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
    await expect(readGit(repoRoot, ["branch", "--list", "paperclip/rescue/*"])).resolves.toBe("");
    await expect(fs.readFile(path.join(worktreePath, " new.sec"), "utf8")).resolves.toBe("plain\n");

    await fs.rm(path.join(worktreePath, " new.sec"));
    expect((await restoreDirtyQuarantine(input))?.branchName).toBe(expectedBranch);
  }, 60_000);

  it("finds a filter of the repository's own among more changed files than one check-attr output can hold", async () => {
    const [expectedBranch, actualBranch] = ["PAP-461-recorded", "PAP-461-live"];
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    await runGit(repoRoot, ["config", "filter.shout.clean", "tr a-z A-Z"]);
    // 17,000 paths, each printed with this long value, are more than 32 MiB.
    const attributes = `bulk/* filter=${"n".repeat(2000)}\n*.sec filter=shout\n`;
    await fs.writeFile(path.join(repoRoot, ".git/info/attributes"), attributes, "utf8");
    await fs.mkdir(path.join(worktreePath, "bulk"));
    for (let i = 0; i < 17_000; i += 1) writeFileSync(path.join(worktreePath, "bulk", String(i)), "");
    await fs.writeFile(path.join(worktreePath, "zz.sec"), "plain\n", "utf8");
    const ids = await seedDirtyQuarantineRecords({
      repoRoot, worktreePath, expectedBranch, actualBranch, sourceIdentifier: "PAP-461", claimant: "none",
    });
    await expect(restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids })).rejects.toMatchObject({
      resultJson: {
        workspaceValidation: expect.objectContaining({
          safeRepair: expect.objectContaining({
            reason: expect.stringContaining('only this repository\'s own config defines "shout"'),
          }),
        }),
      },
    });
  }, 60_000);

  it("fails with the refused setting when the server's git does not use the workspace", async () => {
    const [expectedBranch, actualBranch] = ["PAP-460-recorded", "PAP-460-live"];
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot, worktreePath, expectedBranch, actualBranch, sourceIdentifier: "PAP-460", claimant: "none",
    });
    // For this worktree only, so the server can still use the clone it belongs to.
    await runGit(repoRoot, ["config", "extensions.worktreeConfig", "true"]);
    await runGit(worktreePath, ["config", "--worktree", "filter.a=b.clean", "cat"]);
    const refused = {
      message: expect.stringContaining('its config sets "filter.a=b.clean"'),
      resultJson: { workspaceValidation: { reason: "git_repository_check_failed" } },
    };
    await expect(restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids })).rejects.toMatchObject(refused);
    await expect(inspectManagedGitWorktreeBranch({ worktreePath, expectedBranchName: expectedBranch })).rejects.toMatchObject(refused);
    // The finalize callers only record what they find.
    await expect(inspectManagedGitWorktreeBranch({ worktreePath, expectedBranchName: expectedBranch, rethrowListStall: false }))
      .resolves.toMatchObject({ valid: false });
  }, 60_000);

  it("refuses dirty quarantine repair when the live branch has an active claimant", async () => {
    const expectedBranch = "PAP-456-recorded";
    const actualBranch = "PAP-456-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-456",
      claimant: "active",
    });

    await expect(restoreDirtyQuarantine({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      ids,
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          cleanliness: "dirty",
          dirtyPathSample: expect.arrayContaining(["README.md", "untracked.txt"]),
          contention: expect.objectContaining({
            claimedByWorkspaceId: ids.claimant!.workspaceId,
            claimedByIssueIdentifier: ids.claimant!.identifier,
            activeRun: expect.objectContaining({
              id: ids.claimant!.runId,
              status: "running",
              issueIdentifier: ids.claimant!.identifier,
            }),
          }),
          safeRepair: expect.objectContaining({
            eligible: false,
            succeeded: false,
            reason: expect.stringContaining("active run"),
          }),
        }),
      },
    });
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.not.toBe("");
  }, 20_000);

  it("refuses dirty quarantine repair when the live branch has an idle claimant", async () => {
    const expectedBranch = "PAP-457-recorded";
    const actualBranch = "PAP-457-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-457",
      claimant: "idle",
    });

    await expect(restoreDirtyQuarantine({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      ids,
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          cleanliness: "dirty",
          dirtyPathSample: expect.arrayContaining(["README.md", "untracked.txt"]),
          contention: expect.objectContaining({
            claimedByWorkspaceId: ids.claimant!.workspaceId,
            claimedByIssueIdentifier: ids.claimant!.identifier,
            activeRun: null,
          }),
          safeRepair: expect.objectContaining({
            eligible: false,
            succeeded: false,
            reason: expect.stringContaining("no active run"),
          }),
        }),
      },
    });
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.not.toBe("");
  }, 20_000);

  it("skips an idle claimant whose linked issues are all terminal (BLO-45629)", async () => {
    const expectedBranch = "PAP-470-recorded";
    const actualBranch = "PAP-470-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-470",
      claimant: "idle",
    });
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, ids.claimant!.issueId));

    const contention = await executionWorkspaceService(db).findGitWorktreeContention({
      companyId: ids.companyId,
      worktreePath,
      liveBranchName: actualBranch,
      excludingExecutionWorkspaceId: ids.sourceWorkspaceId,
      excludingSourceIssueId: ids.sourceIssueId,
    });

    expect(contention).toBeNull();
  }, 20_000);

  // BLO-45957: the source issue alone reads terminal; the linked row's status decides.
  it.each([
    [472, "uncapped", "in_progress", true],
    [473, "hidden", "in_progress", true],
    [474, "uncapped", "done", false],
    [475, "hidden", "done", false],
  ] as const)("PAP-%i: a %s linked issue that is %s contends=%s (BLO-45957)", async (n, variant, liveStatus, contends) => {
    const expectedBranch = `PAP-${n}-recorded`;
    const actualBranch = `PAP-${n}-live`;
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: `PAP-${n}`,
      claimant: "idle",
    });
    const base = Date.now();
    // Newest, so the source issue stays inside the capped read.
    await db
      .update(issues)
      .set({ status: "done", updatedAt: new Date(base + 60_000) })
      .where(eq(issues.id, ids.claimant!.issueId));
    const [claimantIssue] = await db.select().from(issues).where(eq(issues.id, ids.claimant!.issueId));
    const linked = (i: number, status: "in_progress" | "done", updatedAt: Date, hiddenAt: Date | null = null) => ({
      id: randomUUID(),
      companyId: ids.companyId,
      projectId: claimantIssue!.projectId,
      projectWorkspaceId: claimantIssue!.projectWorkspaceId,
      title: `Linked ${i}`,
      status,
      priority: "medium" as const,
      identifier: `PAP-${n}-L${i}`,
      executionWorkspaceId: ids.claimant!.workspaceId,
      updatedAt,
      hiddenAt,
    });
    if (variant === "uncapped") {
      // 19 terminal rows fill the read with the source; the live row is the 21st, oldest.
      await db.insert(issues).values([
        ...Array.from({ length: 19 }, (_, i) => linked(i, "done", new Date(base + 30_000))),
        linked(19, liveStatus, new Date(base - 60_000)),
      ]);
    } else {
      await db.insert(issues).values(linked(0, liveStatus, new Date(base), new Date(base)));
    }
    const contention = await executionWorkspaceService(db).findGitWorktreeContention({
      companyId: ids.companyId,
      worktreePath,
      liveBranchName: actualBranch,
      excludingExecutionWorkspaceId: ids.sourceWorkspaceId,
      excludingSourceIssueId: ids.sourceIssueId,
    });
    if (contends) {
      expect(contention).toMatchObject({ claimedByWorkspaceId: ids.claimant!.workspaceId, activeRun: null });
    } else {
      expect(contention).toBeNull();
    }
  }, 30_000);

  it("contends with a claimant whose record is heads/<live branch> (BLO-67305)", async () => {
    const expectedBranch = "PAP-476-recorded";
    const actualBranch = "PAP-476-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-476",
      claimant: "idle",
    });
    // Only the branch name can match: the claimant sits at another path.
    await db
      .update(executionWorkspaces)
      .set({ branchName: `heads/${actualBranch}`, cwd: "/tmp/elsewhere", providerRef: "/tmp/elsewhere" })
      .where(eq(executionWorkspaces.id, ids.claimant!.workspaceId));
    const find = (at = worktreePath, liveBranchName = actualBranch) => executionWorkspaceService(db).findGitWorktreeContention({
      companyId: ids.companyId,
      worktreePath: at,
      liveBranchName,
      excludingExecutionWorkspaceId: ids.sourceWorkspaceId,
      excludingSourceIssueId: ids.sourceIssueId,
    });

    await expect(find()).resolves.toMatchObject({ claimedByWorkspaceId: ids.claimant!.workspaceId });
    // The ref lookup fails where there is no repo.
    await expect(find(path.join(repoRoot, "missing"))).resolves.toMatchObject({
      claimedByWorkspaceId: ids.claimant!.workspaceId,
    });
    // A claimant in another repo where `heads/<name>` is a real branch is not on <name>.
    const otherRepo = await createTempRepo();
    await runGit(otherRepo, ["branch", `heads/${actualBranch}`]);
    await db
      .update(executionWorkspaces)
      .set({ cwd: otherRepo, providerRef: otherRepo })
      .where(eq(executionWorkspaces.id, ids.claimant!.workspaceId));
    await expect(find()).resolves.toBeNull();
    // A claimant directory that lost its `.git` must not be answered by the repo enclosing it.
    const lostGit = path.join(otherRepo, "lost-git");
    await fs.mkdir(lostGit);
    await db
      .update(executionWorkspaces)
      .set({ cwd: lostGit, providerRef: lostGit })
      .where(eq(executionWorkspaces.id, ids.claimant!.workspaceId));
    await expect(find()).resolves.toMatchObject({ claimedByWorkspaceId: ids.claimant!.workspaceId });
    // Outside `git_worktree`, a directory without `.git` is a subdirectory of its checkout.
    await db
      .update(executionWorkspaces)
      .set({ strategyType: "project_primary" })
      .where(eq(executionWorkspaces.id, ids.claimant!.workspaceId));
    await expect(find()).resolves.toBeNull();
    await db
      .update(executionWorkspaces)
      .set({ strategyType: "git_worktree", cwd: "/tmp/elsewhere", providerRef: "/tmp/elsewhere" })
      .where(eq(executionWorkspaces.id, ids.claimant!.workspaceId));

    await runGit(repoRoot, ["branch", `heads/${actualBranch}`, actualBranch]);
    await expect(find()).resolves.toBeNull();
    // With no readable repo, the stored name still matches a live `heads/<name>`.
    await expect(find(path.join(repoRoot, "missing"), `heads/${actualBranch}`)).resolves.toMatchObject({
      claimedByWorkspaceId: ids.claimant!.workspaceId,
    });
  }, 30_000);

  it("still contends on an idle orphan claimant with no source issue (BLO-45629)", async () => {
    const expectedBranch = "PAP-471-recorded";
    const actualBranch = "PAP-471-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-471",
      claimant: "idle",
    });
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, ids.claimant!.issueId));
    await db
      .update(executionWorkspaces)
      .set({ sourceIssueId: null })
      .where(eq(executionWorkspaces.id, ids.claimant!.workspaceId));

    const contention = await executionWorkspaceService(db).findGitWorktreeContention({
      companyId: ids.companyId,
      worktreePath,
      liveBranchName: actualBranch,
      excludingExecutionWorkspaceId: ids.sourceWorkspaceId,
      excludingSourceIssueId: ids.sourceIssueId,
    });

    expect(contention).toMatchObject({ claimedByWorkspaceId: ids.claimant!.workspaceId, activeRun: null });
  }, 20_000);

  it("does not treat the validating issue's own workspace as a rival claimant (BLO-33610)", async () => {
    const expectedBranch = "PAP-461-recorded";
    const actualBranch = "PAP-461-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-461",
      claimant: "none",
    });
    // The operator remedy for a poisoned worktree: rebind executionWorkspaceId -> null. That is
    // exactly the input that used to disable the self-exclusion.
    await db
      .update(issues)
      .set({ executionWorkspaceId: null })
      .where(eq(issues.id, ids.sourceIssueId));

    const contention = await executionWorkspaceService(db).findGitWorktreeContention({
      companyId: ids.companyId,
      worktreePath,
      liveBranchName: actualBranch,
      excludingExecutionWorkspaceId: null,
      excludingSourceIssueId: ids.sourceIssueId,
    });

    expect(contention).toBeNull();
  }, 20_000);

  it("still reports a different issue's workspace on the same path as a rival claimant", async () => {
    const expectedBranch = "PAP-462-recorded";
    const actualBranch = "PAP-462-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-462",
      claimant: "none",
    });
    await db
      .update(issues)
      .set({ executionWorkspaceId: null })
      .where(eq(issues.id, ids.sourceIssueId));

    // A genuine rival: a different issue, squatting the same worktree path, with a live run.
    const rivalIssueId = randomUUID();
    const rivalWorkspaceId = randomUUID();
    const rivalRunId = randomUUID();
    const later = new Date(Date.now() + 5_000);
    await db.insert(heartbeatRuns).values({
      id: rivalRunId,
      companyId: ids.companyId,
      agentId: ids.agentId,
      invocationSource: "manual",
      status: "running",
      startedAt: later,
      updatedAt: later,
    });
    await db.insert(issues).values({
      id: rivalIssueId,
      companyId: ids.companyId,
      projectId: ids.projectId,
      projectWorkspaceId: ids.projectWorkspaceId,
      title: "Rival on the same path",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: ids.agentId,
      identifier: "PAP-998",
      executionRunId: rivalRunId,
    });
    await db.insert(executionWorkspaces).values({
      id: rivalWorkspaceId,
      companyId: ids.companyId,
      projectId: ids.projectId,
      projectWorkspaceId: ids.projectWorkspaceId,
      sourceIssueId: rivalIssueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: expectedBranch,
      status: "active",
      cwd: worktreePath,
      providerRef: worktreePath,
      baseRef: "HEAD",
      branchName: expectedBranch,
      providerType: "git_worktree",
      lastUsedAt: later,
      updatedAt: later,
    });

    const contention = await executionWorkspaceService(db).findGitWorktreeContention({
      companyId: ids.companyId,
      worktreePath,
      liveBranchName: actualBranch,
      excludingExecutionWorkspaceId: null,
      excludingSourceIssueId: ids.sourceIssueId,
    });

    expect(contention).toMatchObject({
      claimedByWorkspaceId: rivalWorkspaceId,
      claimedByIssueIdentifier: "PAP-998",
      activeRun: expect.objectContaining({ id: rivalRunId, status: "running" }),
    });
    // A run never contends with itself, on any path.
    expect(contention?.activeRun?.id).not.toBe(ids.runId);
  }, 20_000);

  // BLO-55723: the standard recovery recipe unbinds executionWorkspaceId. The runtime-service
  // precondition used to fail-close on the null id forever; it now scopes the check by path.
  async function seedUnboundDirtyMismatch(prefix: string) {
    const expectedBranch = `${prefix}-recorded`;
    const actualBranch = `${prefix}-live`;
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: prefix,
      claimant: "none",
    });
    await db
      .update(issues)
      .set({ executionWorkspaceId: null })
      .where(eq(issues.id, ids.sourceIssueId));
    const coherent = (callPath = worktreePath) => ensureGitWorktreeBranchCoherent({
      db,
      repoRoot,
      worktreePath: callPath,
      expectedBranchName: expectedBranch,
      sourceIssue: { id: ids.sourceIssueId, identifier: ids.sourceIdentifier, title: "Repair dirty branch mismatch" },
      executionWorkspaceId: null,
      heartbeatRunId: ids.runId,
      enableWorkspaceDirtyQuarantineRepair: true,
    });
    return { expectedBranch, actualBranch, repoRoot, worktreePath, ids, coherent };
  }

  it("quarantines a self-contending dirty worktree whose issue has no execution workspace id", async () => {
    const { expectedBranch, repoRoot, worktreePath, coherent } = await seedUnboundDirtyMismatch("PAP-463");

    await coherent();

    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.toBe("");
    const rescue = (await readGit(repoRoot, ["branch", "--list", "paperclip/rescue/PAP-463/*", "--format=%(refname:short)"])).trim();
    expect(rescue).toMatch(/^paperclip\/rescue\/PAP-463\/\d{8}T\d{6}Z$/);
    await expect(readGit(repoRoot, ["show", `${rescue}:untracked.txt`])).resolves.toBe("dirty untracked work");
  }, 20_000);

  it("quarantines and restores the recorded branch when a tag shares its name", async () => {
    const { expectedBranch, repoRoot, worktreePath, coherent } = await seedUnboundDirtyMismatch("PAP-466");
    await runGit(repoRoot, ["tag", expectedBranch, `refs/heads/${expectedBranch}`]);

    await coherent();

    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    // Already coherent: the second call reads the current branch and finds no mismatch.
    await expect(coherent()).resolves.toMatchObject({ branchName: expectedBranch, warnings: [] });
    await expect(inspectManagedGitWorktreeBranch({ worktreePath, expectedBranchName: expectedBranch }))
      .resolves.toMatchObject({ valid: true, actualBranchName: expectedBranch });
  }, 20_000);

  async function insertOrphanRuntimeService(ids: Awaited<ReturnType<typeof seedUnboundDirtyMismatch>>["ids"], cwd: string) {
    await db.insert(workspaceRuntimeServices).values({
      id: randomUUID(),
      companyId: ids.companyId,
      projectId: ids.projectId,
      projectWorkspaceId: ids.projectWorkspaceId,
      executionWorkspaceId: null,
      issueId: ids.sourceIssueId,
      scopeType: "execution_workspace",
      scopeId: ids.sourceWorkspaceId,
      serviceName: "orphan-dev",
      status: "running",
      lifecycle: "shared",
      reuseKey: "orphan-dev",
      command: "pnpm dev",
      cwd,
      port: 49196,
      url: "http://127.0.0.1:49196",
      provider: "local_process",
      providerRef: "999998",
      ownerAgentId: ids.agentId,
      startedByRunId: ids.runId,
      lastUsedAt: new Date(),
      startedAt: new Date(),
      stoppedAt: null,
      stopPolicy: { type: "manual" },
      healthStatus: "healthy",
    });
  }

  it("still refuses an unbound dirty quarantine while a runtime service runs inside the worktree", async () => {
    const { actualBranch, worktreePath, ids, coherent } = await seedUnboundDirtyMismatch("PAP-464");
    await insertOrphanRuntimeService(ids, path.join(worktreePath, "server"));

    await expect(coherent()).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          safeRepair: expect.objectContaining({
            eligible: false,
            reason: expect.stringContaining('runtime service "orphan-dev"'),
          }),
        }),
      },
    });
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
  }, 20_000);

  it("finds a runtime service whose cwd spells the worktree path differently (symlink, trailing slash)", async () => {
    const { actualBranch, worktreePath, ids, coherent } = await seedUnboundDirtyMismatch("PAP-465");
    await insertOrphanRuntimeService(ids, `${worktreePath}/`);
    const alias = `${worktreePath}-alias`;
    await fs.symlink(worktreePath, alias);

    await expect(coherent(alias)).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          safeRepair: expect.objectContaining({
            eligible: false,
            reason: expect.stringContaining('runtime service "orphan-dev"'),
          }),
        }),
      },
    });
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
  }, 20_000);

  it("refuses branch repair with zero git writes when the worktree's .git link is gone (BLO-47493)", async () => {
    const expectedBranch = "PAP-47493-recorded";
    const actualBranch = "PAP-47493-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-47493",
      claimant: "none",
    });
    // Husk with nothing to re-link to: the `.git` link is gone and the registration's
    // back-pointer no longer names it (BLO-49622 re-links only a surviving one).
    const adminDir = (await readGit(worktreePath, ["rev-parse", "--absolute-git-dir"])).trim();
    await fs.rm(path.join(worktreePath, ".git"));
    await fs.writeFile(path.join(adminDir, "gitdir"), "/nonexistent/.git\n", "utf8");
    await fs.appendFile(path.join(repoRoot, "README.md"), "main checkout dirty\n", "utf8");
    const snapshot = async () => ({
      head: await readGit(repoRoot, ["symbolic-ref", "HEAD"]),
      status: await readGit(repoRoot, ["status", "--porcelain", "--untracked-files=all"]),
      refs: await readGit(repoRoot, ["for-each-ref", "--format=%(refname) %(objectname)"]),
    });
    const before = await snapshot();

    await expect(ensureGitWorktreeBranchCoherent({
      db,
      repoRoot,
      worktreePath,
      expectedBranchName: expectedBranch,
      sourceIssue: { id: ids.sourceIssueId, identifier: ids.sourceIdentifier, title: "Husk worktree" },
      executionWorkspaceId: ids.sourceWorkspaceId,
      heartbeatRunId: ids.runId,
      enableWorkspaceDirtyQuarantineRepair: true,
      enableWorkspaceBranchReconcileForward: true,
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: { workspaceValidation: expect.objectContaining({ reason: "wrong_repository_root" }) },
    });

    expect(await snapshot()).toEqual(before);
  }, 20_000);

  it("re-links a husk worktree whose registration survives and repairs it in place (BLO-49622)", async () => {
    const expectedBranch = "PAP-49622-recorded";
    const actualBranch = "PAP-49622-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-49622",
      claimant: "none",
    });
    await fs.rm(path.join(worktreePath, ".git"));
    await fs.appendFile(path.join(repoRoot, "README.md"), "main checkout dirty\n", "utf8");
    const snapshot = async () => ({
      head: await readGit(repoRoot, ["symbolic-ref", "HEAD"]),
      // Tracked state only: the husk's files read as untracked to the main checkout until re-linked.
      tracked: await readGit(repoRoot, ["diff", "HEAD"]),
      mainRefs: await readGit(repoRoot, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/main"]),
    });
    const before = await snapshot();
    const warn = vi.spyOn(logger, "warn");

    let result: Awaited<ReturnType<typeof ensureGitWorktreeBranchCoherent>>;
    let relinkLog: unknown[] | undefined;
    try {
      result = await ensureGitWorktreeBranchCoherent({
        db,
        repoRoot,
        worktreePath,
        expectedBranchName: expectedBranch,
        sourceIssue: { id: ids.sourceIssueId, identifier: ids.sourceIdentifier, title: "Husk worktree" },
        executionWorkspaceId: ids.sourceWorkspaceId,
        heartbeatRunId: ids.runId,
        enableWorkspaceDirtyQuarantineRepair: true,
      });
      // The server-side trace that keeps the deleter measurable (BLO-49622): a populated husk, not a kubelet mkdir.
      relinkLog = warn.mock.calls.find(([, msg]) => String(msg).includes("re-linked a worktree"));
    } finally {
      warn.mockRestore();
    }

    expect(result.branchName).toBe(expectedBranch);
    expect(result.warnings[0]).toContain("re-linked");
    expect(relinkLog?.[0]).toMatchObject({ worktreePath, entryCount: expect.any(Number), worktreeDirMtime: expect.any(String) });
    expect((relinkLog?.[0] as { entryCount: number }).entryCount).toBeGreaterThan(0);
    expect((await readGit(worktreePath, ["rev-parse", "--show-toplevel"])).trim())
      .toBe(await fs.realpath(worktreePath));
    expect((await readGit(worktreePath, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(expectedBranch);
    expect(await snapshot()).toEqual(before);
  }, 20_000);

  it("concurrent re-links of one husk both report a healthy worktree (BLO-49622)", async () => {
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({
      expectedBranch: "PAP-49622-a",
      actualBranch: "PAP-49622-b",
    });
    await fs.rm(path.join(worktreePath, ".git"));

    // The loser of the exclusive create must not report a healthy worktree as unrepairable.
    expect(await Promise.all([
      relinkHuskGitWorktree(repoRoot, worktreePath),
      relinkHuskGitWorktree(repoRoot, worktreePath),
    ])).toEqual([true, true]);
    expect((await readGit(worktreePath, ["rev-parse", "--show-toplevel"])).trim())
      .toBe(await fs.realpath(worktreePath));
  }, 20_000);

  // PEN-4877: the two ways `relinkHuskGitWorktree` called a healthy husk
  // unrepairable. Both are concurrency/load sensitive, so they are asserted at
  // the primitive rather than by winning the race -- the contended-pair probe
  // above detects defect 1 at ~0.075% and is not a mutation check on its own.

  it("publishes the .git link only once it is complete, so no observer sees a half-written one (PEN-4877)", async () => {
    // The primitive is content-agnostic, so this drives it with a payload large
    // enough that a create which is atomic in NAME but not in CONTENT leaves an
    // observable window every time. That is the point: contention alone exposes
    // the defect at ~0.075%, which is not a mutation check.
    //
    // 1 MB, down from the 8 MB first shipped (PEN-4878) -- and re-measured at
    // the new size rather than inferred, because a quieter test that no longer
    // reliably goes red on the unfixed code is strictly worse than an expensive
    // one that does. Same protocol as this test, 20 trials x 3 rounds per size,
    // node 24 on the CI runner's tmpdir:
    //
    //   size   pre-fix `wx`            post-fix staged+`link`
    //   1 MB   red 20/20, 4-7 short    green 20/20
    //   8 MB   red 20/20, 3-10 short   green 20/20
    //
    // So 1 MB detects the mutation on every trial with a *tighter* floor than
    // 8 MB did (4 short reads vs 3), at an eighth of the I/O -- this shard
    // writes ~3 MB instead of ~24 MB. A 5-trial sweep put the first thinning of
    // the margin at 256 KB (red 5/5 but only 2-3 short reads), which is why
    // this stops at 1 MB rather than going smaller. If you change the size
    // again, re-run that mutation check and record the trial count here.
    const content = `gitdir: ${"x".repeat(1024 * 1024)}\n`;
    const partials: number[] = [];

    for (let round = 0; round < 3; round += 1) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pen4877-atomic-"));
      const target = path.join(dir, ".git");
      let polling = true;
      const observer = (async () => {
        while (polling) {
          const seen = await fs.readFile(target, "utf8").catch(() => null);
          if (seen !== null && seen.length !== content.length) partials.push(seen.length);
          await new Promise((resolve) => setImmediate(resolve));
        }
      })();

      expect(await createGitLinkExclusivelyForTests(target, dir, content)).toBe("created");
      polling = false;
      await observer;

      expect(await fs.readFile(target, "utf8")).toBe(content);
      // And the staging file is gone, so a checkout never sees untracked noise.
      expect((await fs.readdir(dir)).filter((name) => name !== ".git")).toEqual([]);
      await fs.rm(dir, { recursive: true, force: true });
    }

    expect(partials).toEqual([]);
  }, 40_000);

  it("reports the race lost without clobbering the winner's link (PEN-4877)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pen4877-exists-"));
    const target = path.join(dir, ".git");
    await fs.writeFile(target, "gitdir: /winner\n", "utf8");

    expect(await createGitLinkExclusivelyForTests(target, dir, "gitdir: /loser\n")).toBe("exists");
    // Exclusivity is the property the winner/loser determination rests on: a
    // create that overwrote here would destroy a link that is already correct.
    expect(await fs.readFile(target, "utf8")).toBe("gitdir: /winner\n");
    expect((await fs.readdir(dir)).filter((name) => name !== ".git")).toEqual([]);
  }, 20_000);

  it("reports a staging dir it cannot use as unsupported, so the caller degrades instead of refusing (PEN-4877)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pen4877-unsupported-"));
    const target = path.join(dir, ".git");

    expect(await createGitLinkExclusivelyForTests(target, path.join(dir, "absent"), "gitdir: /x\n"))
      .toBe("unsupported");
    // "unsupported" must not have published a partial target: the caller takes
    // that branch to retry with the plain exclusive write.
    expect(existsSync(target)).toBe(false);
  }, 20_000);

  it("tells a stall and a spawn failure apart from a real non-zero exit (PEN-4877)", async () => {
    // A real spawn failure, from the real process runner -- not a hand-built
    // stand-in, because the whole discriminator rests on which fields node
    // actually sets on this error.
    const spawnFailure = await executeProcessForTests({
      command: path.join(os.tmpdir(), `absent-git-${randomUUID()}`),
      args: [],
      cwd: os.tmpdir(),
    }).then(() => null, (error: unknown) => error);
    expect((spawnFailure as NodeJS.ErrnoException | null)?.code).toBe("ENOENT");
    expect(isInconclusiveGitFailureForTests(spawnFailure)).toBe(true);

    expect(isInconclusiveGitFailureForTests(
      new GitCommandTimeoutError("git rev-parse --show-toplevel timed out after 1ms", { stdout: "" }),
    )).toBe(true);

    // The one shape that IS evidence about the checkout: `runGit` throws a
    // plain Error built from stderr when git ran and exited non-zero.
    expect(isInconclusiveGitFailureForTests(new Error("fatal: not a git repository"))).toBe(false);
    expect(isInconclusiveGitFailureForTests(null)).toBe(false);
  }, 20_000);

  it("tells a SYNCHRONOUS spawn failure apart from a real non-zero exit (PEN-4878)", async () => {
    // The fourth shape, and the one the first cut of the discriminator read
    // backwards. `spawn()` validates its arguments and throws *synchronously*
    // for a malformed command or options object, so the throw escapes
    // `executeProcess`'s Promise executor instead of arriving as the child's
    // `error` event -- which means no `syscall`, and the pre-PEN-4878 check
    // scored it a verdict. Direction of failure mattered: the caller acts on a
    // verdict by `fs.rm`-ing a `.git` it had just written correctly.
    //
    // Driven through the real process runner rather than a hand-built
    // stand-in, because the whole discriminator rests on which fields node
    // actually sets -- the same rationale as the ENOENT case above.
    const syncThrows = await Promise.all([
      // ERR_INVALID_ARG_TYPE -- command is not a string.
      { command: 7 as unknown as string, args: [], cwd: os.tmpdir() },
      // ERR_INVALID_ARG_TYPE -- malformed options (cwd is not a path).
      { command: "git", args: ["rev-parse"], cwd: 7 as unknown as string },
    ].map((input) => executeProcessForTests(input).then(() => null, (error: unknown) => error)));

    for (const thrown of syncThrows) {
      // The shape itself, asserted rather than assumed: an ERR_-coded
      // validation error with no `syscall` for the first arm to catch.
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as NodeJS.ErrnoException).syscall).toBeUndefined();
      expect((thrown as NodeJS.ErrnoException).code).toMatch(/^ERR_/);
      expect(isInconclusiveGitFailureForTests(thrown)).toBe(true);
    }

    // Two-sided, or this scores identically to "always inconclusive", which
    // would stop a genuinely unresolvable worktree ever being cleaned up: an
    // ERR_-ish *message* is not an ERR_ code, and a verdict carries no code.
    expect(isInconclusiveGitFailureForTests(new Error("ERR_INVALID_ARG_TYPE"))).toBe(false);
    expect(isInconclusiveGitFailureForTests(
      Object.assign(new Error("fatal: not a git repository"), { code: 128 }),
    )).toBe(false);
  }, 20_000);

  it("keeps a correct .git when git cannot be run, and removes it only on a real verdict (PEN-4877)", async () => {
    const previous = process.env.PAPERCLIP_SERVER_GIT;
    const restore = () => {
      if (previous === undefined) delete process.env.PAPERCLIP_SERVER_GIT;
      else process.env.PAPERCLIP_SERVER_GIT = previous;
    };
    // PEN-4878: the refusal this function returns on an inconclusive probe is
    // outwardly identical to "this husk is not repairable", so the only thing
    // separating a persistently broken git binary from an unrepairable husk is
    // this warning. Asserted on both sides below -- a log that also fires on a
    // real verdict would be noise an operator learns to ignore.
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const warningsNaming = (worktreePath: string) => warn.mock.calls.filter(
      ([fields]) => (fields as { worktreePath?: unknown } | undefined)?.worktreePath === worktreePath,
    );
    try {
      // Side A -- no verdict. Node cannot start git at all, which the old
      // catch-all read as "this worktree does not resolve" and acted on by
      // deleting the link it had just written correctly.
      const inconclusive = await createDirtyMismatchRepo({
        expectedBranch: "PAP-4877-a",
        actualBranch: "PAP-4877-a-live",
      });
      const inconclusiveDotGit = path.join(inconclusive.worktreePath, ".git");
      await fs.rm(inconclusiveDotGit);
      process.env.PAPERCLIP_SERVER_GIT = path.join(inconclusive.repoRoot, "no-such-git");

      expect(await relinkHuskGitWorktree(inconclusive.repoRoot, inconclusive.worktreePath)).toBe(false);
      expect(existsSync(inconclusiveDotGit)).toBe(true);
      // ...and said so, naming the worktree and the error, rather than
      // refusing silently on every wake.
      const inconclusiveWarnings = warningsNaming(inconclusive.worktreePath);
      expect(inconclusiveWarnings).toHaveLength(1);
      expect(inconclusiveWarnings[0]?.[1]).toMatch(/inconclusive/i);
      expect((inconclusiveWarnings[0]?.[0] as { err?: unknown })?.err).toBeInstanceOf(Error);
      restore();
      // The link it kept is the correct one -- so the refusal was transient and
      // the next wake succeeds, rather than the husk being recreated.
      expect((await readGit(inconclusive.worktreePath, ["rev-parse", "--show-toplevel"])).trim())
        .toBe(await fs.realpath(inconclusive.worktreePath));

      // Side B -- a real verdict. git ran and answered, so the link must still
      // be removed. Without this the fix would score identically to "never
      // clean up", which is the wrong repair in the other direction.
      const verdict = await createDirtyMismatchRepo({
        expectedBranch: "PAP-4877-b",
        actualBranch: "PAP-4877-b-live",
      });
      const verdictDotGit = path.join(verdict.worktreePath, ".git");
      await fs.rm(verdictDotGit);
      const failingGit = path.join(verdict.repoRoot, "failing-git.sh");
      await fs.writeFile(failingGit, "#!/bin/sh\necho 'fatal: not a git repository' >&2\nexit 128\n", { mode: 0o755 });
      process.env.PAPERCLIP_SERVER_GIT = failingGit;

      expect(await relinkHuskGitWorktree(verdict.repoRoot, verdict.worktreePath)).toBe(false);
      expect(existsSync(verdictDotGit)).toBe(false);
      // The other side: git ran and answered, so this is a verdict and must NOT
      // be reported as an inconclusive probe.
      expect(warningsNaming(verdict.worktreePath)).toEqual([]);
    } finally {
      restore();
      warn.mockRestore();
    }
  }, 40_000);

  it("keeps a real non-zero exit a VERDICT even when the throw carries a string ERR_ code (PEN-4900)", async () => {
    // The `ERR_` arm of `isInconclusiveGitFailure` is deliberately broad, and
    // used to be safe only because of an invariant held at the `runGit` throw
    // ~2,800 lines away: that it was a bare `Error` carrying no `code`. Nothing
    // next to that throw said so. Attaching `code: "ERR_GIT_EXIT"` there for
    // diagnostics reads as purely additive at the call site, and would in fact
    // have reclassified EVERY real verdict as inconclusive -- which disables
    // the `fs.rm(dotGit)` cleanup in `relinkHuskGitWorktree`, silently, since
    // the inconclusive branch only warns.
    //
    // The guarantee is now carried by the error's TYPE, and it has two halves
    // that only compose if both are pinned here:
    //   A. the production throw really is a `GitCommandFailedError`, and
    //   B. that type outranks anything later attached to the error.
    // Asserting B alone would still pass if the throw were downgraded to a bare
    // `new Error(...)`; asserting A alone would still pass if the predicate
    // stopped consulting the type.
    const previous = process.env.PAPERCLIP_SERVER_GIT;
    const restore = () => {
      if (previous === undefined) delete process.env.PAPERCLIP_SERVER_GIT;
      else process.env.PAPERCLIP_SERVER_GIT = previous;
    };
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), `pen-4900-${randomUUID()}-`));
    try {
      // Half A -- the real throw, from a git that genuinely ran and exited 128,
      // not a hand-built stand-in. Same rationale as the PEN-4877/PEN-4878
      // cases above: the discriminator rests on what the production path
      // actually produces.
      const failingGit = path.join(dir, "failing-git.sh");
      await fs.writeFile(failingGit, "#!/bin/sh\necho 'fatal: not a git repository' >&2\nexit 128\n", { mode: 0o755 });
      process.env.PAPERCLIP_SERVER_GIT = failingGit;
      const thrown = await runGitForTests(["rev-parse", "--show-toplevel"], dir)
        .then(() => null, (error: unknown) => error);
      restore();

      expect(thrown).toBeInstanceOf(GitCommandFailedError);
      // The message is load-bearing elsewhere (`gitErrorIncludes` matches on
      // it), so the subclass must not have changed it.
      expect((thrown as Error).message).toBe("fatal: not a git repository");
      expect(isInconclusiveGitFailureForTests(thrown)).toBe(false);

      // Half B -- the predicted mutation, applied to that very object: a string
      // `ERR_` code attached after the fact. Still a verdict.
      expect(isInconclusiveGitFailureForTests(
        Object.assign(thrown as Error, { code: "ERR_GIT_EXIT" }),
      )).toBe(false);
      // ...and still a verdict when decorated the way a spawn failure looks,
      // which is the stronger statement: `syscall` no longer wins either.
      expect(isInconclusiveGitFailureForTests(
        Object.assign(thrown as Error, { code: "ERR_GIT_EXIT", syscall: "spawn" }),
      )).toBe(false);

      // Two-sided, or "always verdict" scores identically to a correct fix and
      // a genuine stall would start deleting good `.git` links -- the exact
      // regression PEN-4877 closed. An `ERR_`-coded error that is NOT a
      // non-zero exit must still read inconclusive.
      const syncThrow = await executeProcessForTests({
        command: 7 as unknown as string,
        args: [],
        cwd: os.tmpdir(),
      }).then(() => null, (error: unknown) => error);
      expect((syncThrow as NodeJS.ErrnoException).code).toMatch(/^ERR_/);
      expect(syncThrow).not.toBeInstanceOf(GitCommandFailedError);
      expect(isInconclusiveGitFailureForTests(syncThrow)).toBe(true);

      const spawnFailure = await executeProcessForTests({
        command: path.join(os.tmpdir(), `absent-git-${randomUUID()}`),
        args: [],
        cwd: os.tmpdir(),
      }).then(() => null, (error: unknown) => error);
      expect(isInconclusiveGitFailureForTests(spawnFailure)).toBe(true);

      expect(isInconclusiveGitFailureForTests(
        new GitCommandTimeoutError("git rev-parse --show-toplevel timed out after 1ms", { stdout: "" }),
      )).toBe(true);
    } finally {
      restore();
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }, 40_000);

  it("refuses dirty quarantine repair while the execution workspace has an active runtime service", async () => {
    const expectedBranch = "PAP-458-recorded";
    const actualBranch = "PAP-458-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-458",
      claimant: "none",
    });
    const runtimeServiceId = randomUUID();
    await db.insert(workspaceRuntimeServices).values({
      id: runtimeServiceId,
      companyId: ids.companyId,
      projectId: ids.projectId,
      projectWorkspaceId: ids.projectWorkspaceId,
      executionWorkspaceId: ids.sourceWorkspaceId,
      issueId: ids.sourceIssueId,
      scopeType: "execution_workspace",
      scopeId: ids.sourceWorkspaceId,
      serviceName: "paperclip-dev",
      status: "running",
      lifecycle: "shared",
      reuseKey: `execution_workspace:${ids.sourceWorkspaceId}:paperclip-dev`,
      command: "pnpm dev",
      cwd: worktreePath,
      port: 49195,
      url: "http://127.0.0.1:49195",
      provider: "local_process",
      providerRef: "999999",
      ownerAgentId: ids.agentId,
      startedByRunId: ids.runId,
      lastUsedAt: new Date(),
      startedAt: new Date(),
      stoppedAt: null,
      stopPolicy: { type: "manual" },
      healthStatus: "healthy",
    });

    await expect(restoreDirtyQuarantine({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      ids,
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          cleanliness: "dirty",
          safeRepair: expect.objectContaining({
            eligible: false,
            attempted: false,
            succeeded: false,
            reason: expect.stringContaining("runtime service"),
          }),
        }),
      },
    });
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.not.toBe("");
    await expect(readGit(repoRoot, [
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads/paperclip/rescue",
    ])).resolves.toBe("");
  }, 20_000);

  it("falls back to validation failure when git reports index-lock contention during quarantine", async () => {
    const expectedBranch = "PAP-459-recorded";
    const actualBranch = "PAP-459-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-459",
      claimant: "none",
    });
    const lockPath = await readGit(worktreePath, ["rev-parse", "--git-path", "index.lock"]);
    await fs.writeFile(lockPath, "locked\n", "utf8");
    try {
      await expect(restoreDirtyQuarantine({
        repoRoot,
        worktreePath,
        expectedBranch,
        actualBranch,
        ids,
      })).rejects.toMatchObject({
        code: "workspace_validation_failed",
        resultJson: {
          workspaceValidation: expect.objectContaining({
            cleanliness: "dirty",
            safeRepair: expect.objectContaining({
              attempted: true,
              succeeded: false,
              reason: expect.stringContaining("index contention"),
            }),
          }),
        },
      });
    } finally {
      await fs.rm(lockPath, { force: true });
    }
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
  }, 20_000);

  // The `/proc` walk exists only on Linux, and the platform gate refuses ahead
  // of the liveness and age gates -- so without a seam every test of the gates
  // *around* the scan would assert `unavailable on darwin` rather than what it
  // means to assert, and a developer on macOS would see reds on a path they did
  // not touch. Stating the verdict here makes these tests portable and keeps
  // them about the gate under test. The real walk is not thereby untested: the
  // live-holder case below runs it for real, on Linux, against a real open fd.
  function stubLockHolderScan(verdict: LockHolderScan) {
    setLockHolderScanForTests(async () => verdict);
  }

  const UNHELD: LockHolderScan = { holders: [] };

  // A run killed mid-`git` leaves a 0-byte index.lock that git never reaps, which
  // aborted the quarantine repair forever and parked the row on
  // manual_repair_required (BLO-35981).
  async function writeIndexLock(worktreePath: string, input: { body: string; ageMs: number }) {
    const rawLockPath = await readGit(worktreePath, ["rev-parse", "--git-path", "index.lock"]);
    const lockPath = path.isAbsolute(rawLockPath) ? rawLockPath : path.resolve(worktreePath, rawLockPath);
    await fs.writeFile(lockPath, input.body, "utf8");
    // Whole seconds: `utimes` converts a Date to float seconds, so a millisecond
    // stamp can land as ...431.999 and fail to round-trip through `new Date()`,
    // which flaked the replaced-lock fixture's own mtime check.
    const stamp = new Date(Math.floor((Date.now() - input.ageMs) / 1000) * 1000);
    await fs.utimes(lockPath, stamp, stamp);
    return lockPath;
  }

  // Every refusal here reads as "index contention", so asserting only that
  // cannot tell the gates apart: it stays green if the wrong gate fired, if all
  // of them were collapsed into one unconditional throw, or if some pre-check
  // refused before `ensureGitIndexIsUnlocked` was ever reached. Each refusal
  // test therefore pins the tail that only *its* gate can produce.
  async function expectIndexLockRefusal(call: Promise<unknown>, distinguishingTail: string) {
    const caught = await call.then(
      () => {
        throw new Error("expected the dirty quarantine repair to be refused, but it resolved");
      },
      (error: unknown) => error as { code?: string; resultJson?: Record<string, any> },
    );
    expect(caught.code).toBe("workspace_validation_failed");
    const safeRepair = caught.resultJson?.workspaceValidation?.safeRepair;
    expect(safeRepair).toMatchObject({ attempted: true, succeeded: false });
    expect(safeRepair.reason).toContain("index contention");
    expect(safeRepair.reason).toContain(distinguishingTail);
  }

  function rescueBranchFromWarnings(warnings: string[] | undefined) {
    const warning = warnings?.find((entry) => entry.includes("dirty worktree state was quarantined"));
    return { warning, rescueBranch: warning?.match(/"([^"]+)"/)?.[1] ?? "" };
  }

  it("breaks a stale 0-byte index lock and completes the dirty quarantine repair", async () => {
    const expectedBranch = "PAP-468-recorded";
    const actualBranch = "PAP-468-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-468",
      claimant: "none",
    });
    const lockPath = await writeIndexLock(worktreePath, { body: "", ageMs: 21.5 * 60 * 60 * 1000 });
    stubLockHolderScan(UNHELD);

    const restored = await restoreDirtyQuarantine({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      ids,
    });

    expect(restored?.branchName).toBe(expectedBranch);
    expect(existsSync(lockPath)).toBe(false);
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.toBe("");

    // The lock is moved aside, not deleted: the verdict that it was abandoned is
    // evidential, so the evidence has to survive being wrong about it.
    const lockWarning = restored?.warnings.find((entry) => entry.includes("abandoned 0-byte git index lock"));
    const quarantinedLock = lockWarning?.match(/preserved at "([^"]+)"/)?.[1] ?? "";
    expect(quarantinedLock).toMatch(/index\.lock\.paperclip-broken-\d{8}T\d{6}Z$/);
    expect(existsSync(quarantinedLock)).toBe(true);
    await expect(fs.stat(quarantinedLock).then((entry) => entry.size)).resolves.toBe(0);

    // AC3: assert on recovered file *content*, not on the rescue branch existing.
    const { rescueBranch } = rescueBranchFromWarnings(restored?.warnings);
    expect(rescueBranch).toMatch(/^paperclip\/rescue\/PAP-468\/\d{8}T\d{6}Z$/);
    await expect(readGit(repoRoot, ["show", `${rescueBranch}:untracked.txt`])).resolves.toBe("dirty untracked work");
    await expect(readGit(repoRoot, ["show", `${rescueBranch}:README.md`])).resolves.toContain("dirty tracked work");
  }, 20_000);

  it("refuses to break a non-empty index lock however stale it is", async () => {
    const expectedBranch = "PAP-469-recorded";
    const actualBranch = "PAP-469-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-469",
      claimant: "none",
    });
    // Aged well past the floor and unheld, so the non-empty gate is the only one
    // left that can refuse.
    const lockPath = await writeIndexLock(worktreePath, {
      body: "in-flight index\n",
      ageMs: 21.5 * 60 * 60 * 1000,
    });
    try {
      await expectIndexLockRefusal(
        restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids }),
        "bytes of serialised index state",
      );
      expect(existsSync(lockPath)).toBe(true);
      await expect(fs.readFile(lockPath, "utf8")).resolves.toBe("in-flight index\n");
    } finally {
      await fs.rm(lockPath, { force: true });
    }
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
  }, 20_000);

  // Straddles GIT_INDEX_LOCK_STALE_MS by 30s either side, so the constant is
  // pinned rather than merely exercised: the earlier 60s-vs-21.5h pair left it
  // free to be anything from ~2min to 21h, and `<` free to become `<=`.
  it("refuses to break a 0-byte index lock 30s under the staleness floor", async () => {
    const expectedBranch = "PAP-470-recorded";
    const actualBranch = "PAP-470-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-470",
      claimant: "none",
    });
    // The boundary cases below are written relative to the constant, so they
    // pin *where the behaviour flips* rather than the number itself -- asserting
    // the literal would be a change-detector that breaks on deliberate tuning.
    // The number still has one real invariant worth holding: a floor small
    // enough to clear a lock a live git only just took makes the whole guard
    // reckless, and no age argument survives it.
    expect(GIT_INDEX_LOCK_STALE_MS).toBeGreaterThanOrEqual(5 * 60 * 1000);
    // Empty and unheld, so the age floor is the only gate left that can refuse.
    const lockPath = await writeIndexLock(worktreePath, {
      body: "",
      ageMs: GIT_INDEX_LOCK_STALE_MS - 30_000,
    });
    stubLockHolderScan(UNHELD);
    try {
      await expectIndexLockRefusal(
        restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids }),
        "staleness floor",
      );
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      await fs.rm(lockPath, { force: true });
    }
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
  }, 20_000);

  it("breaks a 0-byte index lock 30s over the staleness floor", async () => {
    const expectedBranch = "PAP-472-recorded";
    const actualBranch = "PAP-472-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-472",
      claimant: "none",
    });
    const lockPath = await writeIndexLock(worktreePath, {
      body: "",
      ageMs: GIT_INDEX_LOCK_STALE_MS + 30_000,
    });
    stubLockHolderScan(UNHELD);

    const restored = await restoreDirtyQuarantine({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      ids,
    });

    expect(restored?.branchName).toBe(expectedBranch);
    expect(existsSync(lockPath)).toBe(false);
  }, 20_000);

  // The Critical-1 guard. Size and mtime are provably *not* evidence of
  // abandonment -- measured against a live `git add` and a live `git checkout`,
  // index.lock stays 0 bytes with an mtime frozen at creation for the whole
  // operation, which is exactly the signature the age floor would clear. An
  // open descriptor is the signal that actually discriminates, so this fixture
  // presents the "safe to break" size and age and holds the fd anyway.
  //
  // This is the one case that runs the *real* `/proc` walk rather than stubbing
  // its verdict, so it is the coverage the seam would otherwise cost -- and it
  // is inherently Linux-only for the same reason the seam exists. Skipped
  // elsewhere rather than stubbed, because a stubbed `{holders: ["…"]}` would
  // assert the refusal and prove nothing about the scan that produced it.
  it.skipIf(process.platform !== "linux")(
    "refuses to break a stale 0-byte index lock while a live process holds it open",
    async () => {
    const expectedBranch = "PAP-473-recorded";
    const actualBranch = "PAP-473-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-473",
      claimant: "none",
    });
    const lockPath = await writeIndexLock(worktreePath, { body: "", ageMs: 21.5 * 60 * 60 * 1000 });
    // This test process becomes the live holder, which is the same fd the scan
    // sees for a real `git` child.
    const handle = await fs.open(lockPath, "r");
    try {
      await expectIndexLockRefusal(
        restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids }),
        `held open by live pid ${process.pid}`,
      );
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      await handle.close();
      await fs.rm(lockPath, { force: true });
    }
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
    },
    20_000,
  );

  // The liveness scan is the safety argument, so "I could not run it" must not
  // read as "nobody holds it" -- that would silently degrade the guard back to
  // the bare size+age heuristic that a live writer also satisfies. This is the
  // *environmental* way of not knowing: /proc exists and refused, which is a
  // hardened container or a sandbox policy, and which re-running could resolve.
  // The static way -- a platform with no /proc at all -- is the case below, and
  // is much the larger of the two: it is every invocation on every non-Linux
  // host, not a rare container configuration. Failing closed here parks the
  // row, which is the defect this change removes, and is still the correct
  // trade: an unverifiable lock is not one to break.
  it.skipIf(process.platform !== "linux")(
    "refuses to break a stale 0-byte index lock when /proc cannot be read",
    async () => {
    const expectedBranch = "PAP-475-recorded";
    const actualBranch = "PAP-475-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-475",
      claimant: "none",
    });
    const lockPath = await writeIndexLock(worktreePath, { body: "", ageMs: 21.5 * 60 * 60 * 1000 });

    // Failing a real readdir rather than stating the verdict, so this covers
    // the `readdir("/proc")` catch itself -- with the verdict stubbed, deleting
    // that catch leaves this green. That makes it Linux-only: off Linux the
    // platform gate refuses ahead of the readdir the spy intercepts, so the
    // test would assert the wrong refusal. Skipped there rather than stubbed,
    // which keeps the coverage where it can run instead of trading it away.
    //
    // Only /proc fails; every other readdir on the repair path must still work,
    // or this would pass for the wrong reason.
    const realReaddir = fs.readdir.bind(fs);
    const spy = vi.spyOn(fs, "readdir").mockImplementation(((target: any, ...rest: any[]) => {
      if (target === "/proc") {
        return Promise.reject(Object.assign(new Error("EACCES: permission denied, scandir '/proc'"), {
          code: "EACCES",
        }));
      }
      return (realReaddir as any)(target, ...rest);
    }) as typeof fs.readdir);
    try {
      await expectIndexLockRefusal(
        restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids }),
        "/proc is unreadable",
      );
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      spy.mockRestore();
      await fs.rm(lockPath, { force: true });
    }
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
    },
    20_000,
  );

  // The scan is /proc-only, so on any non-Linux host it cannot run at all and
  // the break never fires -- every stale lock there still parks the row. That
  // is a real bound on this fix and this test is what stops it being silent:
  // the refusal has to name the *platform* rather than blame an unreadable
  // /proc, because the two differ in the only way an operator reading a parked
  // row cares about -- whether re-running could ever answer differently.
  //
  // It deliberately does NOT fall back to the age floor on this branch. Doing
  // so would break a lock having established nothing about who holds it, which
  // is the argument-from-absence this guard was rewritten to stop making, and
  // it would make that argument on the one platform where the scan that would
  // have checked is unavailable.
  it("refuses to break a stale 0-byte index lock on a platform with no /proc", async () => {
    const expectedBranch = "PAP-476-recorded";
    const actualBranch = "PAP-476-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-476",
      claimant: "none",
    });
    // Empty, aged past the floor and unheld: every other gate would let this
    // through, so the platform gate is the only one left that can refuse.
    const lockPath = await writeIndexLock(worktreePath, { body: "", ageMs: 21.5 * 60 * 60 * 1000 });

    // Deliberately NOT the scan seam. This case passes on every platform
    // already -- the gate it asserts is reached the same way everywhere -- so
    // stubbing the verdict would buy no portability and would cost the only
    // coverage of the platform check inside `lockHolderPids` itself: with the
    // verdict supplied, deleting that check leaves this test green. Mutating
    // the global is safe because vitest runs tests within a file sequentially
    // and nothing here opts into `concurrent`; if that ever changes, this is
    // the test that has to move to the seam and accept the loss.
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    try {
      await expectIndexLockRefusal(
        restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids }),
        "liveness scan is unavailable on darwin",
      );
      expect(existsSync(lockPath)).toBe(true);
      await expect(fs.stat(lockPath).then((entry) => entry.size)).resolves.toBe(0);
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
      await fs.rm(lockPath, { force: true });
    }
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
  }, 20_000);

  // Every gate above vets an *inode*; the rename names a *path*. Between them
  // sits the O(processes x fds) /proc walk, so the window is the scan's whole
  // duration. If the holder releases inside it, a live `git` can take the path
  // afresh with O_CREAT|O_EXCL -- and renaming then moves *that* live mutex
  // aside, losing the victim's index write. The ENOENT branch does not cover
  // it: that is the lock being gone, not replaced.
  //
  // The fixture keeps size and mtime identical to the vetted lock and changes
  // only the inode, so this cannot pass on a size or mtime comparison alone --
  // `ino` has to be the field doing the work. Replacing it from inside the scan
  // seam puts the swap exactly where the real race happens.
  it("refuses to move aside an index lock that was replaced while the scan ran", async () => {
    const expectedBranch = "PAP-477-recorded";
    const actualBranch = "PAP-477-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-477",
      claimant: "none",
    });
    const lockPath = await writeIndexLock(worktreePath, { body: "", ageMs: 21.5 * 60 * 60 * 1000 });
    const vetted = await fs.stat(lockPath);
    setLockHolderScanForTests(async () => {
      // Allocated while the original still exists, then renamed over it. An
      // `rm` followed by a `writeFile` is not enough: ext4 handed back the very
      // same inode, so the swap was invisible to the guard -- which the
      // assertion below caught rather than passing vacuously. This is also the
      // closer model of the race, where a live `git` creates its own lock file.
      const usurperPath = `${lockPath}.usurper`;
      await fs.writeFile(usurperPath, "", "utf8");
      await fs.utimes(usurperPath, new Date(vetted.mtimeMs), new Date(vetted.mtimeMs));
      await fs.rename(usurperPath, lockPath);
      const replaced = await fs.stat(lockPath);
      // Guards the fixture itself: with the inode unchanged the test would
      // assert nothing, and a vacuous negative control is exactly what this
      // suite's mutation sweep exists to catch.
      expect(replaced.ino).not.toBe(vetted.ino);
      expect(replaced.size).toBe(vetted.size);
      expect(replaced.mtimeMs).toBe(vetted.mtimeMs);
      return UNHELD;
    });
    try {
      await expectIndexLockRefusal(
        restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids }),
        "was replaced while its holder was being determined",
      );
      // The replacement -- a live git's mutex, in the case this models -- is
      // still where its owner left it.
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      await fs.rm(lockPath, { force: true });
    }
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
  }, 20_000);

  // The lock's holder finishing inside the /proc walk is the common way it
  // vanishes mid-repair, and it resolves at the pre-rename re-stat, not at the
  // rename's ENOENT catch. Rethrowing there would reinstate the permanent park.
  it("completes the repair when the lock is released while the scan runs", async () => {
    const expectedBranch = "PAP-478-recorded";
    const actualBranch = "PAP-478-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-478",
      claimant: "none",
    });
    const lockPath = await writeIndexLock(worktreePath, { body: "", ageMs: 21.5 * 60 * 60 * 1000 });
    setLockHolderScanForTests(async () => {
      await fs.rm(lockPath, { force: true });
      return UNHELD;
    });

    const restored = await restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids });

    expect(restored?.branchName).toBe(expectedBranch);
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    // Nothing was moved aside, so the repair must not report breaking a lock.
    expect(restored?.warnings.some((entry) => entry.includes("abandoned 0-byte git index lock"))).toBe(false);
    const lockDir = await fs.readdir(path.dirname(lockPath));
    expect(lockDir.filter((name) => name.includes("paperclip-broken"))).toEqual([]);
  }, 20_000);

  // `--git-path` answers relative (".git/index.lock") for a normal repo and
  // absolute for a linked worktree. The old code handed the relative answer
  // straight to `existsSync`, which resolved it against the *server process*
  // cwd -- so on a project_primary workspace, where the worktree is the repo
  // root, the guard silently never fired at all. This is the case that change
  // newly reaches, and nothing else in the suite uses a non-linked repo.
  it("breaks a stale index lock in a non-linked repo, where the path is relative", async () => {
    const expectedBranch = "PAP-474-recorded";
    const actualBranch = "PAP-474-live";
    const repoRoot = await createTempRepo();
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["checkout", "-b", actualBranch]);
    await fs.appendFile(path.join(repoRoot, "README.md"), "dirty tracked work\n", "utf8");
    await fs.writeFile(path.join(repoRoot, "untracked.txt"), "dirty untracked work\n", "utf8");
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath: repoRoot,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-474",
      claimant: "none",
    });

    const rawLockPath = await readGit(repoRoot, ["rev-parse", "--git-path", "index.lock"]);
    expect(path.isAbsolute(rawLockPath)).toBe(false);
    const lockPath = await writeIndexLock(repoRoot, { body: "", ageMs: 21.5 * 60 * 60 * 1000 });
    stubLockHolderScan(UNHELD);

    const restored = await restoreDirtyQuarantine({
      repoRoot,
      worktreePath: repoRoot,
      expectedBranch,
      actualBranch,
      ids,
    });

    expect(restored?.branchName).toBe(expectedBranch);
    expect(existsSync(lockPath)).toBe(false);
    const { rescueBranch } = rescueBranchFromWarnings(restored?.warnings);
    await expect(readGit(repoRoot, ["show", `${rescueBranch}:untracked.txt`])).resolves.toBe("dirty untracked work");
  }, 20_000);

  it("best-effort restores the recorded branch when the rescue commit fails", async () => {
    const expectedBranch = "PAP-460-recorded";
    const actualBranch = "PAP-460-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-460",
      claimant: "none",
    });
    // Not a hook: the server's git runs none.
    const gitDir = path.resolve(worktreePath, await readGit(worktreePath, ["rev-parse", "--git-dir"]));
    await fs.rm(path.join(gitDir, "COMMIT_EDITMSG"), { force: true });
    await fs.mkdir(path.join(gitDir, "COMMIT_EDITMSG"));

    await expect(restoreDirtyQuarantine({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      ids,
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          safeRepair: expect.objectContaining({
            attempted: true,
            succeeded: false,
            reason: expect.stringContaining("COMMIT_EDITMSG"),
          }),
        }),
      },
    });
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.not.toBe("");
  }, 20_000);

  // BLO-32628: isolates the claimant-contention guard. Every other contended
  // fixture in the repo — the dirty-quarantine ones above and the
  // branch-containment suite — ALSO leaves the recorded branch checked out in
  // the main worktree, so the git-level refusal fires there too and neither can
  // prove this guard bites. Here the recorded branch is free and the tree is
  // clean, so contention is the only thing left that can refuse; dropping the
  // second claimant must flip the very same git state to a successful repair.
  // PEN-5493. Retargeted from a claimant COUNT to a claimant LIVENESS test, and
  // deliberately kept on a real database rather than the drizzle stub upstairs,
  // because the join to `heartbeat_runs` is the part a stub cannot vouch for.
  //
  // The two attempts below differ in exactly one column — the sibling's run
  // status — while the claimant count, the git state and every other fact stay
  // byte-identical. That is the control: under the old predicate both attempts
  // refused and no sequence of events could ever reach the second, which is why
  // 353 of 581 non-terminal rows in this company were permanently unrepairable.
  it("refuses safe repair only while another claimant's run is live", async () => {
    const expectedBranch = "PAP-460-contended-recorded";
    const actualBranch = "PAP-460-contended-sibling";
    const repoRoot = await createTempRepo();
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, "HEAD"]);

    await runGit(repoRoot, ["checkout", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "recorded.txt"), "recorded branch work\n", "utf8");
    await runGit(repoRoot, ["add", "recorded.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add recorded branch work"]);
    // Release the recorded branch: this is what makes the test load-bearing.
    await runGit(repoRoot, ["checkout", "main"]);

    await fs.writeFile(path.join(worktreePath, "actual.txt"), "actual branch work\n", "utf8");
    await runGit(worktreePath, ["add", "actual.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add actual branch work"]);

    // Captured before either attempt: the no-loss guarantee is about this exact
    // commit surviving, so it must be read while the sibling is still the tip.
    const actualHeadBefore = await readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]);

    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-460",
      claimant: "none",
    });

    const siblingIssueId = randomUUID();
    const siblingRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: siblingRunId,
      companyId: ids.companyId,
      agentId: ids.agentId,
      invocationSource: "manual",
      status: "running",
      startedAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(issues).values({
      id: siblingIssueId,
      companyId: ids.companyId,
      projectId: ids.projectId,
      projectWorkspaceId: ids.projectWorkspaceId,
      title: "Same-workspace sibling",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: ids.agentId,
      identifier: "PAP-461",
      executionWorkspaceId: ids.sourceWorkspaceId,
      // The sibling is not merely non-terminal — it holds the execution lock,
      // which is what makes restoring the recorded branch unsafe here.
      executionRunId: siblingRunId,
    });

    await expect(restoreDirtyQuarantine({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      ids,
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          cleanliness: "clean",
          provenance: expect.objectContaining({
            ancestryVerdict: "diverged",
            actualBranchExists: true,
          }),
          workspaceClaimants: expect.arrayContaining([
            expect.objectContaining({ issueIdentifier: "PAP-460", status: "in_progress" }),
            expect.objectContaining({ issueIdentifier: "PAP-461", status: "in_progress" }),
          ]),
          // Only the sibling is reported live: the validating issue's own lock is
          // excluded, because it is held on every pass through this path and
          // counting it would make the test unsatisfiable by construction.
          workspaceLiveClaimants: [
            expect.objectContaining({
              issueIdentifier: "PAP-461",
              runId: siblingRunId,
              runStatus: "running",
            }),
          ],
          safeRepair: expect.objectContaining({
            eligible: false,
            attempted: false,
            succeeded: false,
            reason: expect.stringContaining("execution workspace is in use by 1 other non-terminal issue"),
          }),
        }),
      },
    });
    await expect(readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]))
      .resolves.toBe(actualBranch);

    // Same git state, same TWO claimants — only the sibling's run reaches a
    // terminal status, which is exactly what releases its execution lock
    // (`issue-execution-lock.ts`). The repair now runs and restores the branch.
    await db.update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, siblingRunId));
    const realized = await restoreDirtyQuarantine({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      ids,
    });
    expect(realized?.branchName).toBe(expectedBranch);
    await expect(readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]))
      .resolves.toBe(expectedBranch);
    // The sibling ref still resolves to the commit captured before the repair.
    await expect(readGit(repoRoot, ["rev-parse", `refs/heads/${actualBranch}`]))
      .resolves.toBe(actualHeadBefore);
    // The sibling row is still there and still non-terminal, so what changed is
    // the liveness answer and not the claimant count.
    await expect(db.select({ status: issues.status }).from(issues).where(eq(issues.id, siblingIssueId)))
      .resolves.toEqual([{ status: "in_progress" }]);
  }, 30_000);
});

describeEmbeddedPostgres("workspace runtime service control persistence", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-workspace-runtime-control-");
    db = createDb(tempDb.connectionString);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  afterEach(async () => {
    await resetRuntimeServicesForTests();
    await db.delete(workspaceRuntimeServices);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  it("commits a starting service row before waiting for slow readiness", async () => {
    const workspaceRoot = await makeTempDir("paperclip-runtime-slow-control-");
    const paperclipHome = await makeTempDir("paperclip-runtime-control-home-");
    const previousPaperclipHome = process.env.PAPERCLIP_HOME;
    const previousPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = `runtime-control-${randomUUID()}`;

    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const markerPath = path.join(workspaceRoot, "runtime-spawned.marker");
    const serverScript = [
      `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "spawned");`,
      "setTimeout(() => {",
      "  require(\"node:http\")",
      "    .createServer((_req, res) => { res.end(\"ok\"); })",
      "    .listen(Number(process.env.PORT), \"127.0.0.1\");",
      "}, 700);",
      "setInterval(() => {}, 1000);",
    ].join(" ");
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(serverScript)}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Runtime control",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      cwd: workspaceRoot,
      isPrimary: true,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Source task",
      status: "in_progress",
      priority: "high",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Runtime control workspace",
      status: "active",
      providerType: "git_worktree",
      cwd: workspaceRoot,
      providerRef: workspaceRoot,
      branchName: "feature/runtime-control",
      baseRef: "main",
    });

    const waitForMarker = async () => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (existsSync(markerPath)) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error("Timed out waiting for runtime service process marker");
    };
    const waitForPersistedStatus = async (status: string) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const row = await db
          .select()
          .from(workspaceRuntimeServices)
          .where(eq(workspaceRuntimeServices.executionWorkspaceId, executionWorkspaceId))
          .then((rows) => rows[0] ?? null);
        if (row?.status === status) return row;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`Timed out waiting for persisted runtime service status ${status}`);
    };

    const startPromise = startRuntimeServicesForWorkspaceControl({
      db,
      invocationId: randomUUID(),
      actor: {
        id: null,
        name: "Board",
        companyId,
      },
      issue: {
        id: issueId,
        identifier: null,
        title: "Source task",
      },
      workspace: {
        baseCwd: workspaceRoot,
        source: "task_session",
        projectId,
        workspaceId: projectWorkspaceId,
        repoUrl: null,
        repoRef: "main",
        strategy: "git_worktree",
        cwd: workspaceRoot,
        branchName: "feature/runtime-control",
        worktreePath: workspaceRoot,
        warnings: [],
        created: false,
      },
      executionWorkspaceId,
      config: {
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command,
              lifecycle: "shared",
              reuseScope: "execution_workspace",
              port: { type: "auto", envKey: "PORT" },
              expose: { urlTemplate: "http://127.0.0.1:{{port}}" },
              readiness: { type: "http", intervalMs: 50, timeoutSec: 10 },
              stopPolicy: { type: "manual" },
            },
          ],
        },
      },
      adapterEnv: {},
    });
    startPromise.catch(() => undefined);

    try {
      await waitForMarker();
      const startingRow = await waitForPersistedStatus("starting");
      expect(startingRow).toMatchObject({
        companyId,
        projectId,
        projectWorkspaceId,
        executionWorkspaceId,
        issueId,
        serviceName: "web",
        status: "starting",
        healthStatus: "unknown",
      });
      expect(startingRow.providerRef).toMatch(/^\d+$/);
      expect(startingRow.port).toEqual(expect.any(Number));

      const services = await startPromise;
      expect(services).toHaveLength(1);
      expect(services[0]).toMatchObject({
        id: startingRow.id,
        status: "running",
        healthStatus: "healthy",
      });

      const runningRow = await waitForPersistedStatus("running");
      expect(runningRow.id).toBe(startingRow.id);
      await expect(fetch(services[0]!.url!)).resolves.toMatchObject({ ok: true });
    } finally {
      await startPromise.catch(() => undefined);
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId,
        workspaceCwd: workspaceRoot,
      });
      await fs.rm(paperclipHome, { recursive: true, force: true });
      if (previousPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousPaperclipHome;
      if (previousPaperclipInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
      else process.env.PAPERCLIP_INSTANCE_ID = previousPaperclipInstanceId;
    }
  }, 15_000);
});

describeEmbeddedPostgres("workspace runtime startup reconciliation", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-workspace-runtime-");
    db = createDb(tempDb.connectionString);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  afterEach(async () => {
    await db.delete(workspaceRuntimeServices);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  it("adopts a live auto-port shared service after runtime state is reset", async () => {
    const workspaceRoot = await makeTempDir("paperclip-runtime-reconcile-");
    const paperclipHome = await makeTempDir("paperclip-runtime-home-");
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = `runtime-reconcile-${randomUUID()}`;

    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codex Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "manual",
      status: "running",
      startedAt: new Date(),
      updatedAt: new Date(),
    });

    const workspace = {
      ...buildWorkspace(workspaceRoot),
      projectId: null,
      workspaceId: null,
    };
    leasedRunIds.add(runId);

    const services = await ensureRuntimeServicesForRun({
      db,
      runId,
      agent: {
        id: agentId,
        name: "Codex Coder",
        companyId,
      },
      issue: null,
      workspace,
      config: {
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command:
                "node -e \"require('node:http').createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')\"",
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "agent",
              stopPolicy: {
                type: "manual",
              },
            },
          ],
        },
      },
      adapterEnv: {},
    });

    expect(services).toHaveLength(1);
    const service = services[0];
    expect(service?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    await expect(fetch(service!.url!)).resolves.toMatchObject({ ok: true });

    await fs.rm(paperclipHome, { recursive: true, force: true });
    await resetRuntimeServicesForTests();

    const result = await reconcilePersistedRuntimeServicesOnStartup(db);
    expect(result).toMatchObject({ reconciled: 1, adopted: 1, stopped: 0 });

    const persisted = await db
      .select()
      .from(workspaceRuntimeServices)
      .where(eq(workspaceRuntimeServices.id, service!.id))
      .then((rows) => rows[0] ?? null);
    expect(persisted?.status).toBe("running");
    expect(persisted?.providerRef).toMatch(/^\d+$/);

    await stopRuntimeServicesForExecutionWorkspace({
      db,
      executionWorkspaceId,
      workspaceCwd: workspace.cwd,
    });

    await expect(fetch(service!.url!)).rejects.toThrow();
  });

  it("does not reuse a stopped auto-port service port while another process owns it", async () => {
    const workspaceRoot = await makeTempDir("paperclip-runtime-unhealthy-adopt-");
    const paperclipHome = await makeTempDir("paperclip-runtime-home-");
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = `runtime-unhealthy-adopt-${randomUUID()}`;

    const portProbe = net.createServer();
    await new Promise<void>((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
    const address = portProbe.address();
    const stalePort = typeof address === "object" && address ? address.port : null;
    await new Promise<void>((resolve, reject) => {
      portProbe.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    expect(stalePort).toBeTypeOf("number");

    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const runId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const stoppedServiceId = randomUUID();
    const staleOwnerMarker = `stale-owner-${randomUUID()}`;
    const serviceCommand =
      "node -e \"const http=require('node:http'); const stale=process.env.STALE_HEALTH==='1'; http.createServer((req,res)=>{ if (req.url==='/api/health' && stale) { res.statusCode=503; res.end(process.env.STALE_OWNER_MARKER); return; } res.end('ok'); }).listen(Number(process.env.PORT), '127.0.0.1')\"";
    const scopeType = "agent";
    const scopeId = agentId;
    const reuseKey = createHash("sha256")
      .update(
        stableStringifyForTest({
          scopeType,
          scopeId,
          serviceName: "paperclip-dev",
          command: serviceCommand,
          cwd: workspaceRoot,
          port: null,
          env: {},
        }),
      )
      .digest("hex");

    const staleProcess = spawn(resolveShell(), ["-lc", serviceCommand], {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        PORT: String(stalePort),
        STALE_HEALTH: "1",
        STALE_OWNER_MARKER: staleOwnerMarker,
      },
      detached: process.platform !== "win32",
      stdio: "ignore",
    });
    staleProcess.unref();

    try {
      const rootUrl = `http://127.0.0.1:${stalePort}`;
      const healthUrl = `${rootUrl}/api/health`;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        try {
          const response = await fetch(rootUrl);
          if (response.ok) break;
        } catch {
          // Keep polling until the stale process has bound its port.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await expect(fetch(rootUrl)).resolves.toMatchObject({ ok: true });
      await expect(fetch(healthUrl)).resolves.toMatchObject({ ok: false, status: 503 });

      await db.insert(companies).values({
        id: companyId,
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Codex Coder",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        invocationSource: "manual",
        status: "running",
        startedAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(projects).values({
        id: projectId,
        companyId,
        name: "Runtime unhealthy adoption test",
        status: "in_progress",
      });
      await db.insert(executionWorkspaces).values({
        id: executionWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId: null,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Runtime unhealthy adoption",
        status: "active",
        cwd: workspaceRoot,
        providerType: "git_worktree",
        providerRef: workspaceRoot,
      });
      await db.insert(workspaceRuntimeServices).values({
        id: stoppedServiceId,
        companyId,
        projectId,
        projectWorkspaceId: null,
        executionWorkspaceId,
        issueId: null,
        scopeType,
        scopeId,
        serviceName: "paperclip-dev",
        status: "stopped",
        lifecycle: "shared",
        reuseKey,
        command: serviceCommand,
        cwd: workspaceRoot,
        port: stalePort,
        url: rootUrl,
        provider: "local_process",
        providerRef: String(staleProcess.pid ?? ""),
        ownerAgentId: null,
        startedByRunId: null,
        lastUsedAt: new Date(),
        startedAt: new Date(),
        stoppedAt: new Date(),
        stopPolicy: { type: "manual" },
        healthStatus: "unknown",
      });

      leasedRunIds.add(runId);
      const services = await ensureRuntimeServicesForRun({
        db,
        runId,
        agent: {
          id: agentId,
          name: "Codex Coder",
          companyId,
        },
        issue: null,
        workspace: {
          ...buildWorkspace(workspaceRoot),
          projectId,
          workspaceId: null,
        },
        executionWorkspaceId,
        config: {
          workspaceRuntime: {
            services: [
              {
                name: "paperclip-dev",
                command: serviceCommand,
                cwd: ".",
                port: { type: "auto" },
                readiness: {
                  type: "http",
                  urlTemplate: "http://127.0.0.1:{{port}}",
                  timeoutSec: 10,
                  intervalMs: 100,
                },
                expose: {
                  type: "url",
                  urlTemplate: "http://127.0.0.1:{{port}}",
                },
                lifecycle: "shared",
                reuseScope: "agent",
                stopPolicy: {
                  type: "manual",
                },
              },
            ],
          },
        },
        adapterEnv: {},
      });

      expect(services).toHaveLength(1);
      expect(services[0]?.reused).toBe(false);
      expect(services[0]?.id).toBe(stoppedServiceId);
      expect(services[0]?.port).not.toBe(stalePort);
      expect(services[0]?.url).not.toBe(rootUrl);
      await expect(fetch(services[0]!.url!)).resolves.toMatchObject({ ok: true });
      const staleOwnerResponse = await fetch(healthUrl);
      expect(staleOwnerResponse).toMatchObject({ ok: false, status: 503 });
      expect(await staleOwnerResponse.text()).toBe(staleOwnerMarker);
    } finally {
      leasedRunIds.delete(runId);
      await releaseRuntimeServicesForRun(runId);
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId,
        workspaceCwd: workspaceRoot,
      });
      if (staleProcess.pid) {
        try {
          process.kill(-staleProcess.pid, "SIGKILL");
        } catch {
          try {
            process.kill(staleProcess.pid, "SIGKILL");
          } catch {
            // Ignore cleanup races.
          }
        }
      }
    }
  }, 120_000);

  it("does not adopt a live registry process from another workspace with the same runtime service ID", async () => {
    const companyId = randomUUID();
    const runtimeServiceId = randomUUID();
    const startedAt = new Date("2026-04-04T17:00:00.000Z");
    const updatedAt = new Date("2026-04-04T17:10:00.000Z");
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Runtime reconcile test",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      cwd: "/tmp/paperclip-primary",
      isPrimary: true,
    });
    await db.insert(workspaceRuntimeServices).values({
      id: runtimeServiceId,
      companyId,
      projectId,
      projectWorkspaceId,
      executionWorkspaceId: null,
      issueId: null,
      scopeType: "project_workspace",
      scopeId: projectWorkspaceId,
      serviceName: "paperclip-dev",
      status: "running",
      lifecycle: "shared",
      reuseKey: `project_workspace:${projectWorkspaceId}:paperclip-dev`,
      command: "pnpm dev",
      cwd: "/tmp/paperclip-primary",
      port: 49195,
      url: "http://127.0.0.1:49195",
      provider: "local_process",
      providerRef: "999999",
      ownerAgentId: null,
      startedByRunId: null,
      lastUsedAt: updatedAt,
      startedAt,
      stoppedAt: null,
      stopPolicy: { type: "manual" },
      healthStatus: "healthy",
      createdAt: startedAt,
      updatedAt,
    });
    await writeLocalServiceRegistryRecord({
      version: 1,
      serviceKey: "workspace-runtime-paperclip-dev-stale",
      profileKind: "workspace-runtime",
      serviceName: "paperclip-dev",
      command: "pnpm dev",
      cwd: process.cwd(),
      envFingerprint: "fingerprint",
      port: 49195,
      url: "http://127.0.0.1:49195",
      pid: process.pid,
      processGroupId: process.pid,
      provider: "local_process",
      runtimeServiceId,
      reuseKey: `project_workspace:${projectWorkspaceId}:paperclip-dev`,
      startedAt: startedAt.toISOString(),
      lastSeenAt: updatedAt.toISOString(),
      metadata: null,
    });

    const result = await reconcilePersistedRuntimeServicesOnStartup(db);

    expect(result).toMatchObject({ reconciled: 1, adopted: 0, stopped: 1 });
    const persisted = await db
      .select()
      .from(workspaceRuntimeServices)
      .where(eq(workspaceRuntimeServices.id, runtimeServiceId))
      .then((rows) => rows[0] ?? null);
    expect(persisted?.status).toBe("stopped");
    expect(persisted?.stoppedAt).not.toBeNull();
  });

  it("adopts stopped persisted local services when a matching registry process is alive", async () => {
    const companyId = randomUUID();
    const runtimeServiceId = randomUUID();
    const startedAt = new Date("2026-04-04T17:00:00.000Z");
    const stoppedAt = new Date("2026-04-04T17:10:00.000Z");
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const cwd = process.cwd();
    const reuseKey = `project_workspace:${projectWorkspaceId}:paperclip-dev`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Runtime reconcile test",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      cwd,
      isPrimary: true,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Execution workspace",
      status: "active",
      cwd,
      providerType: "local_fs",
      providerRef: cwd,
    });
    await db.insert(workspaceRuntimeServices).values({
      id: runtimeServiceId,
      companyId,
      projectId,
      projectWorkspaceId,
      executionWorkspaceId,
      issueId: null,
      scopeType: "project_workspace",
      scopeId: projectWorkspaceId,
      serviceName: "paperclip-dev",
      status: "stopped",
      lifecycle: "shared",
      reuseKey,
      command: "node",
      cwd,
      port: null,
      url: null,
      provider: "local_process",
      providerRef: "stale",
      ownerAgentId: null,
      startedByRunId: null,
      lastUsedAt: stoppedAt,
      startedAt,
      stoppedAt,
      stopPolicy: { type: "manual" },
      healthStatus: "unknown",
      createdAt: startedAt,
      updatedAt: stoppedAt,
    });
    await writeLocalServiceRegistryRecord({
      version: 1,
      serviceKey: "workspace-runtime-paperclip-dev-live-stopped",
      profileKind: "workspace-runtime",
      serviceName: "paperclip-dev",
      command: "node",
      cwd,
      envFingerprint: reuseKey,
      port: null,
      url: null,
      pid: process.pid,
      processGroupId: process.pid,
      provider: "local_process",
      runtimeServiceId,
      reuseKey,
      startedAt: startedAt.toISOString(),
      lastSeenAt: stoppedAt.toISOString(),
      metadata: null,
    });

    const result = await reconcilePersistedRuntimeServicesOnStartup(db);

    expect(result).toMatchObject({ reconciled: 1, adopted: 1, stopped: 0 });
    const persisted = await db
      .select()
      .from(workspaceRuntimeServices)
      .where(eq(workspaceRuntimeServices.id, runtimeServiceId))
      .then((rows) => rows[0] ?? null);
    expect(persisted?.status).toBe("running");
    expect(persisted?.healthStatus).toBe("healthy");
    expect(persisted?.stoppedAt).toBeNull();
    expect(persisted?.providerRef).toBe(String(process.pid));
  });

  it("persists controlled execution workspace stops as stopped", async () => {
    const workspaceRoot = await makeTempDir("paperclip-runtime-stop-persisted-");
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const runId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codex Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Runtime stop test",
      status: "active",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Execution workspace stop test",
      status: "active",
      cwd: workspaceRoot,
      providerType: "local_fs",
      providerRef: workspaceRoot,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "manual",
      status: "running",
      startedAt: new Date(),
      updatedAt: new Date(),
    });

    const workspace = {
      ...buildWorkspace(workspaceRoot),
      projectId: null,
      workspaceId: null,
    };
    leasedRunIds.add(runId);

    const services = await ensureRuntimeServicesForRun({
      db,
      runId,
      agent: {
        id: agentId,
        name: "Codex Coder",
        companyId,
      },
      issue: null,
      workspace,
      executionWorkspaceId,
      config: {
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command:
                "node -e \"require('node:http').createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')\"",
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
              stopPolicy: {
                type: "manual",
              },
            },
          ],
        },
      },
      adapterEnv: {},
    });

    expect(services[0]?.url).toBeTruthy();

    await stopRuntimeServicesForExecutionWorkspace({
      db,
      executionWorkspaceId,
      workspaceCwd: workspace.cwd,
    });
    await releaseRuntimeServicesForRun(runId);
    leasedRunIds.delete(runId);
    await new Promise((resolve) => setTimeout(resolve, 250));

    await expect(fetch(services[0]!.url!)).rejects.toThrow();

    const persisted = await db
      .select()
      .from(workspaceRuntimeServices)
      .where(eq(workspaceRuntimeServices.id, services[0]!.id))
      .then((rows) => rows[0] ?? null);

    expect(persisted?.status).toBe("stopped");
    expect(persisted?.healthStatus).toBe("unknown");
    expect(persisted?.stoppedAt).toBeTruthy();
  });

  it("restarts a stopped auto-port service on the same port when rendered env changes", async () => {
    const workspaceRoot = await makeTempDir("paperclip-runtime-port-reuse-env-");
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codex Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Runtime port reuse env test",
      status: "active",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Execution workspace port reuse env test",
      status: "active",
      cwd: workspaceRoot,
      providerType: "local_fs",
      providerRef: workspaceRoot,
    });

    const actor = {
      id: agentId,
      name: "Codex Coder",
      companyId,
    };
    const workspace = {
      ...buildWorkspace(workspaceRoot),
      projectId,
      workspaceId: null,
    };
    const serviceCommand =
      "node -e \"require('node:http').createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')\"";
    const makeConfig = (flag: string) => ({
      workspaceRuntime: {
        services: [
          {
            name: "web",
            command: serviceCommand,
            env: { PAPERCLIP_TEST_RUNTIME_FLAG: flag },
            port: { type: "auto" },
            readiness: {
              type: "http",
              urlTemplate: "http://127.0.0.1:{{port}}",
              timeoutSec: 10,
              intervalMs: 100,
            },
            expose: {
              type: "url",
              urlTemplate: "http://127.0.0.1:{{port}}",
            },
            lifecycle: "shared",
            reuseScope: "execution_workspace",
            stopPolicy: {
              type: "manual",
            },
          },
        ],
      },
    });

    const first = await startRuntimeServicesForWorkspaceControl({
      db,
      actor,
      issue: null,
      workspace,
      executionWorkspaceId,
      config: makeConfig("before"),
      adapterEnv: {},
    });
    expect(first).toHaveLength(1);
    await expect(fetch(first[0]!.url!)).resolves.toMatchObject({ ok: true });

    await stopRuntimeServicesForExecutionWorkspace({
      db,
      executionWorkspaceId,
      workspaceCwd: workspace.cwd,
    });
    await expect(fetch(first[0]!.url!)).rejects.toThrow();

    const second = await startRuntimeServicesForWorkspaceControl({
      db,
      actor,
      issue: null,
      workspace,
      executionWorkspaceId,
      config: makeConfig("after"),
      adapterEnv: {},
    });

    expect(second).toHaveLength(1);
    expect(second[0]?.id).toBe(first[0]?.id);
    expect(second[0]?.port).toBe(first[0]?.port);
    expect(second[0]?.url).toBe(first[0]?.url);
    await expect(fetch(second[0]!.url!)).resolves.toMatchObject({ ok: true });

    await stopRuntimeServicesForExecutionWorkspace({
      db,
      executionWorkspaceId,
      workspaceCwd: workspace.cwd,
    });
  });

  it("restarts a stopped auto-port service on the same port when it is available", async () => {
    const workspaceRoot = await makeTempDir("paperclip-runtime-port-reuse-");
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codex Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Runtime port reuse test",
      status: "active",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Execution workspace port reuse test",
      status: "active",
      cwd: workspaceRoot,
      providerType: "local_fs",
      providerRef: workspaceRoot,
    });

    const actor = {
      id: agentId,
      name: "Codex Coder",
      companyId,
    };
    const workspace = {
      ...buildWorkspace(workspaceRoot),
      projectId,
      workspaceId: null,
    };
    const config = {
      workspaceRuntime: {
        services: [
          {
            name: "web",
            command:
              "node -e \"require('node:http').createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')\"",
            port: { type: "auto" },
            readiness: {
              type: "http",
              urlTemplate: "http://127.0.0.1:{{port}}",
              timeoutSec: 10,
              intervalMs: 100,
            },
            expose: {
              type: "url",
              urlTemplate: "http://127.0.0.1:{{port}}",
            },
            lifecycle: "shared",
            reuseScope: "execution_workspace",
            stopPolicy: {
              type: "manual",
            },
          },
        ],
      },
    };

    const first = await startRuntimeServicesForWorkspaceControl({
      db,
      actor,
      issue: null,
      workspace,
      executionWorkspaceId,
      config,
      adapterEnv: {},
    });
    expect(first).toHaveLength(1);
    expect(first[0]?.port).toBeGreaterThan(0);
    await expect(fetch(first[0]!.url!)).resolves.toMatchObject({ ok: true });

    await stopRuntimeServicesForExecutionWorkspace({
      db,
      executionWorkspaceId,
      workspaceCwd: workspace.cwd,
    });
    await expect(fetch(first[0]!.url!)).rejects.toThrow();

    const second = await startRuntimeServicesForWorkspaceControl({
      db,
      actor,
      issue: null,
      workspace,
      executionWorkspaceId,
      config,
      adapterEnv: {},
    });

    expect(second).toHaveLength(1);
    expect(second[0]?.id).toBe(first[0]?.id);
    expect(second[0]?.port).toBe(first[0]?.port);
    expect(second[0]?.url).toBe(first[0]?.url);
    await expect(fetch(second[0]!.url!)).resolves.toMatchObject({ ok: true });

    await stopRuntimeServicesForExecutionWorkspace({
      db,
      executionWorkspaceId,
      workspaceCwd: workspace.cwd,
    });
  });
});

describe("normalizeAdapterManagedRuntimeServices", () => {
  it("fills workspace defaults and derives stable ids for adapter-managed services", () => {
    const workspace = buildWorkspace("/tmp/project");
    const now = new Date("2026-03-09T12:00:00.000Z");

    const first = normalizeAdapterManagedRuntimeServices({
      adapterType: "openclaw_gateway",
      runId: "run-1",
      agent: {
        id: "agent-1",
        name: "Gateway Agent",
        companyId: "company-1",
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Worktree support",
      },
      workspace,
      reports: [
        {
          serviceName: "preview",
          url: "https://preview.example/run-1",
          providerRef: "sandbox-123",
          scopeType: "run",
        },
      ],
      now,
    });

    const second = normalizeAdapterManagedRuntimeServices({
      adapterType: "openclaw_gateway",
      runId: "run-1",
      agent: {
        id: "agent-1",
        name: "Gateway Agent",
        companyId: "company-1",
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Worktree support",
      },
      workspace,
      reports: [
        {
          serviceName: "preview",
          url: "https://preview.example/run-1",
          providerRef: "sandbox-123",
          scopeType: "run",
        },
      ],
      now,
    });

    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      companyId: "company-1",
      projectId: "project-1",
      projectWorkspaceId: "workspace-1",
      executionWorkspaceId: null,
      issueId: "issue-1",
      serviceName: "preview",
      provider: "adapter_managed",
      status: "running",
      healthStatus: "healthy",
      startedByRunId: "run-1",
    });
    expect(first[0]?.id).toBe(second[0]?.id);
  });

  it("prefers execution workspace ids over cwd for execution-scoped adapter services", () => {
    const workspace = buildWorkspace("/tmp/project");

    const refs = normalizeAdapterManagedRuntimeServices({
      adapterType: "openclaw_gateway",
      runId: "run-1",
      agent: {
        id: "agent-1",
        name: "Gateway Agent",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      executionWorkspaceId: "execution-workspace-1",
      reports: [
        {
          serviceName: "preview",
          scopeType: "execution_workspace",
        },
      ],
    });

    expect(refs[0]).toMatchObject({
      scopeType: "execution_workspace",
      scopeId: "execution-workspace-1",
      executionWorkspaceId: "execution-workspace-1",
    });
  });
});

/**
 * BLO-31281: `branchTemplate` write-time validation rejects any key outside
 * EXECUTION_WORKSPACE_BRANCH_TEMPLATE_KEYS, but that list lives in
 * @paperclipai/shared while the data it describes is built here. Nothing but
 * this test keeps the two honest, and drift is silent in both directions:
 * a key present in the data but undeclared gets wrongly rejected at write
 * time, and a key declared but absent from the data passes validation and
 * then renders as empty text — which is exactly the failure this ticket is
 * about.
 */
describe("branch template key contract", () => {
  function leafKeys(value: unknown, prefix = ""): string[] {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return prefix ? [prefix] : [];
    }
    return Object.entries(value as Record<string, unknown>)
      .flatMap(([key, child]) => leafKeys(child, prefix ? `${prefix}.${key}` : key));
  }

  const templateData = buildWorkspaceTemplateData({
    issue: { id: "issue-uuid", identifier: "BLO-31281", title: "Some Title" },
    agent: { id: "agent-uuid", name: "CTO" },
    projectId: "project-uuid",
    repoRef: "master",
  });

  it("exposes exactly the keys write-time validation accepts", () => {
    expect(leafKeys(templateData).sort()).toEqual(
      [...EXECUTION_WORKSPACE_BRANCH_TEMPLATE_KEYS].sort(),
    );
  });

  it("resolves every declared key to a non-empty value", () => {
    for (const key of EXECUTION_WORKSPACE_BRANCH_TEMPLATE_KEYS) {
      const resolved = key
        .split(".")
        .reduce<unknown>((cursor, part) => (cursor as Record<string, unknown>)?.[part], templateData);
      expect(resolved, `template key ${key} resolved empty`).toBeTruthy();
    }
  });
});

describe("isBranchAlreadyRegisteredError", () => {
  it.each([
    "fatal: 'b' is already checked out at '/x'",
    "fatal: 'b' is already used by worktree at '/x'",
  ])("matches %s", (message) => {
    expect(isBranchAlreadyRegisteredError(new Error(message))).toBe(true);
  });
  it("ignores other git errors", () => {
    expect(isBranchAlreadyRegisteredError(new Error("fatal: invalid reference"))).toBe(false);
  });
});
