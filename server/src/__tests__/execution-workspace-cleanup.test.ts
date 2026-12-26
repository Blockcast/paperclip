import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, branchRunClaims, companies, createDb, executionWorkspaces, heartbeatRuns, issues, projects, projectWorkspaces, worktreeClaims } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { acquireBranchRunClaim, computeBranchClaimKey } from "../services/branch-run-claims.ts";
import { classifyRemovalProof, decodeRunAttribution, encodeRetainedReason, executionWorkspaceCleanupService } from "../services/execution-workspace-cleanup.ts";
import {
  inspectWorktreeReclaimSafety,
  RECLAIM_FS_OUTSTANDING_LIMIT,
  reclaimFsOutstandingCount,
  realizeExecutionWorkspace,
  resolvePathForWorktreeComparison,
} from "../services/workspace-runtime.ts";
import {
  claimWorktreeForCollector,
  claimWorktreeForRun,
  WorktreeClaimConflictError,
} from "../services/worktree-claims.ts";
import { findGitWorktreeRegistration, lockGitWorktreeForOwner } from "../services/git-worktree-ownership.ts";
import {
  EXECUTION_WORKSPACE_COLLECTOR_PASSES_METRIC,
  EXECUTION_WORKSPACE_TEARDOWN_DURATION_METRIC,
  EXECUTION_WORKSPACE_TEARDOWN_METRIC,
  __resetMetricsForTest,
  renderMetrics,
} from "../services/metrics.ts";

/**
 * BLO-22984. A collector fails silently exactly like a detector: one that never
 * runs is indistinguishable from one that runs and finds nothing to collect.
 * That is how `pruneOwnStaleGitWorktree` was believed to reclaim disk for weeks
 * while reclaiming zero bytes, so these tests use real git repositories and a
 * real database rather than asserting on mock calls — every "removed" assertion
 * below is a stat of the filesystem and a read of `git worktree list`.
 */

const tempRoots = new Set<string>();

afterEach(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
  tempRoots.clear();
});

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }).trim();
}

/** Origin + clone, so `git branch -r --contains` has something real to answer. */
function createRepoWithRemote(): { repo: string; origin: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-ws-collector-"));
  tempRoots.add(root);
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  git(["init", "-q", "--bare", "--initial-branch=main", origin], root);
  git(["clone", "-q", origin, repo], root);
  git(["config", "user.email", "runtime@paperclip.test"], repo);
  git(["config", "user.name", "Paperclip Runtime"], repo);
  fs.writeFileSync(path.join(repo, "README.md"), "seed\n", "utf8");
  git(["add", "."], repo);
  git(["commit", "-qm", "seed"], repo);
  git(["push", "-q", "origin", "main"], repo);
  return { repo, origin };
}

/** Materializes a worktree the way the runtime does: `worktree add` + ownership lock. */
async function addOwnedWorktree(input: {
  repo: string;
  worktreePath: string;
  branchName: string;
  executionWorkspaceId: string;
}) {
  git(["worktree", "add", "-q", "-b", input.branchName, input.worktreePath, "main"], input.repo);
  await lockGitWorktreeForOwner({
    git: async (args, cwd) => git(args, cwd),
    repoRoot: input.repo,
    worktreePath: input.worktreePath,
    normalizePath: async (value) => path.resolve(fs.realpathSync(path.dirname(value)), path.basename(value)),
    token: { branchName: input.branchName, executionWorkspaceId: input.executionWorkspaceId, runId: null },
  });
}

function worktreeIsRegistered(repo: string, worktreePath: string): boolean {
  return git(["worktree", "list", "--porcelain"], repo)
    .split("\n")
    .some((line) => line.startsWith("worktree ") && fs.existsSync(line.slice("worktree ".length))
      && path.resolve(line.slice("worktree ".length)) === path.resolve(worktreePath));
}

describe("inspectWorktreeReclaimSafety", () => {
  it("clears a clean worktree whose HEAD is published", async () => {
    const { repo } = createRepoWithRemote();
    const worktreePath = path.join(path.dirname(repo), "wt-clean");
    await addOwnedWorktree({ repo, worktreePath, branchName: "wt-clean", executionWorkspaceId: randomUUID() });

    expect(await inspectWorktreeReclaimSafety(worktreePath, { trigger: "collector" })).toMatchObject({ safe: true, reason: "clean" });
  });

  it("refuses a worktree holding uncommitted work", async () => {
    const { repo } = createRepoWithRemote();
    const worktreePath = path.join(path.dirname(repo), "wt-dirty");
    await addOwnedWorktree({ repo, worktreePath, branchName: "wt-dirty", executionWorkspaceId: randomUUID() });
    fs.writeFileSync(path.join(worktreePath, "README.md"), "edited but never committed\n", "utf8");

    const verdict = await inspectWorktreeReclaimSafety(worktreePath, { trigger: "collector" });
    expect(verdict.safe).toBe(false);
    expect(verdict.reason).toBe("dirty");
  });

  it("refuses a worktree holding an untracked file", async () => {
    const { repo } = createRepoWithRemote();
    const worktreePath = path.join(path.dirname(repo), "wt-untracked");
    await addOwnedWorktree({ repo, worktreePath, branchName: "wt-untracked", executionWorkspaceId: randomUUID() });
    fs.writeFileSync(path.join(worktreePath, "scratch.txt"), "not added\n", "utf8");

    expect(await inspectWorktreeReclaimSafety(worktreePath, { trigger: "collector" })).toMatchObject({ safe: false, reason: "dirty" });
  });

  it("refuses a worktree whose commits reached no remote", async () => {
    const { repo } = createRepoWithRemote();
    const worktreePath = path.join(path.dirname(repo), "wt-unpushed");
    await addOwnedWorktree({ repo, worktreePath, branchName: "wt-unpushed", executionWorkspaceId: randomUUID() });
    fs.writeFileSync(path.join(worktreePath, "work.txt"), "committed, never pushed\n", "utf8");
    git(["add", "."], worktreePath);
    git(["commit", "-qm", "local work"], worktreePath);

    const verdict = await inspectWorktreeReclaimSafety(worktreePath, { trigger: "collector" });
    expect(verdict.safe).toBe(false);
    expect(verdict.reason).toBe("unpushed");
  });

  it("refuses anything it cannot read rather than assuming it is clean", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-ws-collector-nongit-"));
    tempRoots.add(root);
    // A directory that exists but is not a git worktree: every git probe fails.
    expect(await inspectWorktreeReclaimSafety(root, { trigger: "collector" })).toMatchObject({ safe: false, reason: "unverifiable" });
  });

  it("treats an unmaterialized path as registry-only", async () => {
    const verdict = await inspectWorktreeReclaimSafety(path.join(os.tmpdir(), `paperclip-absent-${randomUUID()}`), { trigger: "collector" });
    expect(verdict).toMatchObject({ safe: true, reason: "missing" });
  });

  it("refuses a path that is not a directory rather than calling it missing", async () => {
    // `stat().catch(() => false)` would collapse this into "missing" -> safe,
    // and so would every EACCES/EIO/ESTALE. Only a proving errno is missing.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-ws-collector-file-"));
    tempRoots.add(root);
    const filePath = path.join(root, "not-a-directory");
    fs.writeFileSync(filePath, "\n", "utf8");

    expect(await inspectWorktreeReclaimSafety(filePath, { trigger: "collector" })).toMatchObject({ safe: false, reason: "unverifiable" });
  });

  it("gives up on a stat that never returns instead of hanging the collector", async () => {
    // A wedged mount: stat neither resolves nor rejects. The collector is tracked
    // heartbeat-scheduler work, so without a bound this await also blocks the
    // shutdown drain forever.
    vi.useFakeTimers();
    // Resolvable at the end: an abandoned call holds its directory until the
    // syscall answers, and leaving that held would make every later test in
    // this file depend on declaration order.
    let unwedge!: () => void;
    const stat = vi.spyOn(fsp, "stat").mockImplementation(
      () => new Promise((resolve) => { unwedge = () => resolve(undefined as never); }),
    );
    try {
      const pending = inspectWorktreeReclaimSafety(path.join(os.tmpdir(), `paperclip-wedged-${randomUUID()}`), { trigger: "collector" });
      await vi.runOnlyPendingTimersAsync();
      expect(await pending).toMatchObject({ safe: false, reason: "unverifiable", detail: "stat failed: ETIMEDOUT" });
    } finally {
      unwedge?.();
      await vi.advanceTimersByTimeAsync(0);
      stat.mockRestore();
      vi.useRealTimers();
    }
    expect(reclaimFsOutstandingCount()).toBe(0);
  });

  it("refcounts the hold, so one answered syscall does not release a directory another still holds", async () => {
    vi.useFakeTimers();
    // Two abandoned calls under ONE directory. A `Set` collapses them to a
    // single entry, so the first syscall to answer clears the hold while the
    // second thread is still held — and the backstop then reads a threadpool
    // that is emptier than it is. The pre-checks make this rare rather than
    // impossible: two callers can both check before either expires, and the
    // run-teardown and operator-PATCH callers share the same map.
    const dir = path.join(os.tmpdir(), `paperclip-wedged-${randomUUID()}`);
    const unwedge: Array<() => void> = [];
    const stat = vi.spyOn(fsp, "stat").mockImplementation(
      () => new Promise((resolve) => { unwedge.push(() => resolve(undefined as never)); }),
    );
    try {
      const first = inspectWorktreeReclaimSafety(path.join(dir, "wt-a"), { trigger: "collector" });
      const second = inspectWorktreeReclaimSafety(path.join(dir, "wt-b"), { trigger: "collector" });
      await vi.runOnlyPendingTimersAsync();
      await Promise.all([first, second]);
      expect(reclaimFsOutstandingCount()).toBe(2);

      unwedge[0]?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(reclaimFsOutstandingCount()).toBe(1);

      unwedge[1]?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(reclaimFsOutstandingCount()).toBe(0);
    } finally {
      for (const release of unwedge) release();
      await vi.advanceTimersByTimeAsync(0);
      stat.mockRestore();
      vi.useRealTimers();
    }
  });

  it("abandons one thread for a wedged registry, not one per colocated registration", async () => {
    // The registry walk is the other route past the entry gate, and it scales
    // with the *population* rather than with the candidate count:
    // `findGitWorktreeRegistration` normalizes every registration it lists, so
    // on the 128-registration population this collector exists to drain, one
    // candidate against a wedged mount would abandon 128 threads — a pool of 4.
    // Driven through the real call site rather than by calling the normalizer
    // twice, because it is the loop that does the damage.
    //
    // `realpath`, not `stat`: the walk and the inspector use different calls,
    // which is why the existing wedge fixtures above do not cover this one.
    vi.useFakeTimers();
    const parent = path.join(os.tmpdir(), `paperclip-wedged-registry-${randomUUID()}`);
    const registrations = ["wt-a", "wt-b", "wt-c"].map((name) => path.join(parent, name));
    const unwedge: Array<() => void> = [];
    // Resolves to the path it was asked about — realpath's no-symlink answer.
    // Resolving to nothing instead would make the walk read it as a missing
    // segment and climb to the parent, issuing a second never-settling call,
    // so the hold would never release and the teardown below would not clear.
    const realpath = vi.spyOn(fsp, "realpath").mockImplementation(
      ((target: fs.PathLike) => new Promise((resolve) => {
        unwedge.push(() => resolve(String(target) as never));
      })) as typeof fsp.realpath,
    );
    try {
      const pending = findGitWorktreeRegistration({
        git: async () => registrations.map((worktree) => `worktree ${worktree}\nbranch refs/heads/${path.basename(worktree)}\n`).join("\n"),
        repoRoot: parent,
        // The *last* registration, deliberately: the walk matches and returns,
        // so an earlier one would leave the rest unvisited and drive every
        // normalize against one identical string. The guard keys on the parent
        // directory, so a fixture that never varies the path cannot tell it
        // from a per-path memo — both answer 1. Matching last means four
        // normalizes over three distinct paths: 1 held with the pre-check, 3
        // under a per-path memo, 4 with neither.
        worktreePath: registrations[2]!,
        normalizePath: resolvePathForWorktreeComparison,
      });
      // Drain until quiet rather than once. With the pre-check only the first
      // normalize ever arms a deadline, so every later pass is a no-op; without
      // it each normalize arms its own *after* the previous one expired, and a
      // single tick would leave this hanging on `pending`. Failing the mutation
      // on the count below is a far better signal than failing it on a timeout,
      // which is indistinguishable from an environmental stall.
      for (let i = 0; i < registrations.length + 1; i += 1) {
        await vi.runOnlyPendingTimersAsync();
      }
      const found = await pending;

      // The whole point: N registrations, one held thread.
      expect(reclaimFsOutstandingCount()).toBe(1);
      expect(unwedge).toHaveLength(1);
      // And the fallback still answers — both sides normalize lexically, so
      // the match the walk would have made is still made.
      expect(found?.worktree).toBe(registrations[2]);
    } finally {
      for (const release of unwedge) release();
      await vi.advanceTimersByTimeAsync(0);
      realpath.mockRestore();
      vi.useRealTimers();
    }
    expect(reclaimFsOutstandingCount()).toBe(0);
  });
});

/**
 * The archive decision, isolated.
 *
 * This one branch cannot be reached through the real-filesystem suite below,
 * and the reason is worth stating rather than papering over with a mock. The
 * divergence between `cleanup.cleaned` and a proving stat is a TOCTOU on a
 * transient errno: the pre-check reads the tree, removal runs, and only then
 * does EACCES/EIO/ESTALE land. The pre-check already rejects every *stable*
 * cause (a non-directory, an unreadable path) before removal is attempted, so
 * staging it needs the errno to appear mid-sweep — not reproducible with a real
 * fs, and not reproducible by chmod either, since these tests can run as root.
 *
 * So the wiring is covered by the sweep tests below (a proven removal archives;
 * a declined one does not) and the errno mapping by the inspector tests above;
 * this table covers the predicate that joins them.
 */
describe("classifyRemovalProof", () => {
  it("archives only on a removal proven by a missing path", () => {
    expect(classifyRemovalProof(true, "missing")).toBeNull();
  });

  it("defers when the stat that reported removal could not prove it", () => {
    // The BLO-22984 residual: `cleaned` is `stat().catch(() => false)`, so an
    // ESTALE on the network mount reads as "gone" and would archive the row
    // with a null stamp, which `selectEligible` can never re-select.
    expect(classifyRemovalProof(true, "unverifiable")).toBe("unverifiable");
  });

  it("defers when the tree is still demonstrably there after cleanup", () => {
    expect(classifyRemovalProof(true, "clean")).toBe("clean");
    expect(classifyRemovalProof(true, "dirty")).toBe("dirty");
    expect(classifyRemovalProof(true, "unpushed")).toBe("unpushed");
  });

  it("defers when removal itself was declined, whatever the path now stats as", () => {
    expect(classifyRemovalProof(false, "missing")).toBe("uncleaned");
    expect(classifyRemovalProof(false, null)).toBe("uncleaned");
  });

  it("archives a row with no path to prove, which is the registry-only case", () => {
    expect(classifyRemovalProof(true, null)).toBeNull();
  });
});

describe("run-attribution encoding", () => {
  it("carries a run origin through a deferral and back, without stacking suffixes", () => {
    expect(decodeRunAttribution("run_ended")).toBe("run_ended");
    const once = encodeRetainedReason("dirty", decodeRunAttribution("run_ended"));
    expect(once).toBe("retained_dirty_run_ended");
    // Re-deferring an already-suffixed row re-derives rather than appending.
    expect(encodeRetainedReason("unpushed", decodeRunAttribution(once))).toBe(
      "retained_unpushed_run_ended",
    );
  });

  it("leaves idle-origin values byte-identical to the pre-PEN-3692 encoding", () => {
    // The `cleanup_reason like 'retained_%'` census documented at the defer
    // site reads these, and this is the dominant population.
    expect(encodeRetainedReason("dirty", "idle_backfill")).toBe("retained_dirty");
    expect(decodeRunAttribution("idle_backfill")).toBe("idle_backfill");
    expect(decodeRunAttribution("retained_dirty")).toBe("idle_backfill");
  });

  it("keeps a row made eligible with no recorded reason distinct from idle reclamation", () => {
    // Ally, review of 50628a4: a null `cleanup_reason` on a STAMPED row is not
    // the backfill's silence, it is a writer that made the row collectable
    // without saying why. Reporting it as `idle_backfill` asserts idle
    // reclamation about work whose origin nobody recorded — and after the
    // heartbeat fix in this commit, a non-zero `unknown` in production means
    // another such writer exists.
    expect(decodeRunAttribution(null)).toBe("unknown");
    const deferred = encodeRetainedReason("dirty", decodeRunAttribution(null));
    // Suffixed for the same reason `run_ended` is: otherwise the first deferral
    // relabels it `idle_backfill` and the distinction lasts exactly one window.
    expect(deferred).toBe("retained_dirty_unknown");
    expect(deferred.startsWith("retained_")).toBe(true);
    expect(decodeRunAttribution(deferred)).toBe("unknown");
  });

  it("never reads a safety reason as an origin suffix", () => {
    // The safety union, plus `uncleaned` from classifyRemovalProof. If one of
    // these ever ends in `_run_ended` or `_unknown` the split stops being
    // unambiguous, so this is the guard on adding a new one.
    for (const reason of ["missing", "clean", "dirty", "unpushed", "unverifiable", "uncleaned"]) {
      expect(decodeRunAttribution(`retained_${reason}`)).toBe("idle_backfill");
    }
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("reconcileExecutionWorkspaceCleanup", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let cleanup: ReturnType<typeof executionWorkspaceCleanupService>;
  let companyId: string;
  let projectId: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-execution-workspace-cleanup-");
    db = createDb(tempDb.connectionString);
    cleanup = executionWorkspaceCleanupService(db);
  }, 180_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    await db.delete(branchRunClaims);
    await db.delete(worktreeClaims);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
    companyId = randomUUID();
    projectId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Collector Co", status: "active" });
    await db.insert(projects).values({ id: projectId, companyId, name: "collector-project" });
  });

  async function insertWorkspace(input: {
    worktreePath: string;
    branchName: string;
    cleanupEligibleAt: Date | null;
    lastUsedAt: Date;
    /**
     * Defaults to the production shape: a STAMPED row carries the reason
     * `stampIdleLegacyWorkspaces` writes, an unstamped one carries none. Pass
     * `null` against a stamp to exercise a row made eligible with NO recorded
     * reason — a distinct origin (`unknown`), not idle reclamation.
     */
    cleanupReason?: string | null;
  }) {
    const id = randomUUID();
    await db.insert(executionWorkspaces).values({
      id,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: input.branchName,
      status: "active",
      cwd: input.worktreePath,
      providerType: "git_worktree",
      providerRef: input.worktreePath,
      branchName: input.branchName,
      cleanupEligibleAt: input.cleanupEligibleAt,
      cleanupReason: input.cleanupReason === undefined
        ? (input.cleanupEligibleAt ? "idle_backfill" : null)
        : input.cleanupReason,
      lastUsedAt: input.lastUsedAt,
    });
    return id;
  }

  const hourAgo = () => new Date(Date.now() - 60 * 60 * 1000);

  /** `db`, with `hook` run once, as soon as the `nth` select (from 1) has its rows. */
  function dbWithHookAfterSelect(nth: number, hook: () => Promise<void>): typeof db {
    // Drizzle builders are chainable thenables, so the hook has to survive
    // `.from().where().orderBy().limit()`. `then` is read off the TARGET, not
    // the proxy, or awaiting it would re-enter this trap forever.
    const hooked = (builder: any): any => new Proxy(builder, {
      get(target, prop, receiver) {
        if (prop === "then") {
          return (onOk: any, onErr: any) =>
            Reflect.get(target, "then").call(target, async (rows: unknown) => {
              await hook();
              return rows;
            }).then(onOk, onErr);
        }
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const out = value.apply(target, args);
          return out && typeof out === "object" ? hooked(out) : out;
        };
      },
    });
    let selects = 0;
    return new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: unknown[]) => {
            const builder = (target as any).select(...args);
            selects += 1;
            return selects === nth ? hooked(builder) : builder;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as typeof db;
  }

  it("removes an eligible worktree from disk and from the git registry", async () => {
    const { repo } = createRepoWithRemote();
    const worktreePath = path.join(path.dirname(repo), "wt-collect");
    const id = randomUUID();
    await addOwnedWorktree({ repo, worktreePath, branchName: "wt-collect", executionWorkspaceId: id });
    await db.insert(executionWorkspaces).values({
      id,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "wt-collect",
      status: "active",
      cwd: worktreePath,
      providerType: "git_worktree",
      providerRef: worktreePath,
      branchName: "wt-collect",
      cleanupEligibleAt: hourAgo(),
      lastUsedAt: hourAgo(),
    });
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(worktreeIsRegistered(repo, worktreePath)).toBe(true);

    const result = await cleanup.reconcileExecutionWorkspaceCleanup();

    expect(result.collected).toBe(1);
    expect(result.skipped).toBe(0);
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(worktreeIsRegistered(repo, worktreePath)).toBe(false);

    const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id));
    expect(row?.status).toBe("archived");
    expect(row?.cleanupReason).toBe("collected");
    // Cleared so the row cannot be selected again.
    expect(row?.cleanupEligibleAt).toBeNull();
  });

  // BLO-42036: a collected workspace used to leave its binding behind, and
  // every closed-workspace guard keys on that binding — so the source issue
  // became permanently unwritable by its own assignee, with no agent-reachable
  // remedy. Reaching the collect branch means the tree was PROVEN clean and
  // removed, so the binding points at nothing recoverable.
  it("unbinds the source issue when it collects the workspace, and only then", async () => {
    const { repo } = createRepoWithRemote();
    const collectedId = randomUUID();
    const deferredId = randomUUID();
    const collectedPath = path.join(path.dirname(repo), "wt-unbind-collected");
    const deferredPath = path.join(path.dirname(repo), "wt-unbind-deferred");
    await addOwnedWorktree({ repo, worktreePath: collectedPath, branchName: "wt-unbind-collected", executionWorkspaceId: collectedId });
    await addOwnedWorktree({ repo, worktreePath: deferredPath, branchName: "wt-unbind-deferred", executionWorkspaceId: deferredId });
    // The control: uncommitted work, so this one is deferred rather than
    // collected and must keep its binding and its guard.
    fs.writeFileSync(path.join(deferredPath, "README.md"), "unsaved work\n", "utf8");

    for (const [id, worktreePath, branchName] of [
      [collectedId, collectedPath, "wt-unbind-collected"],
      [deferredId, deferredPath, "wt-unbind-deferred"],
    ] as const) {
      await db.insert(executionWorkspaces).values({
        id,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: branchName,
        status: "active",
        cwd: worktreePath,
        providerType: "git_worktree",
        providerRef: worktreePath,
        branchName,
        cleanupEligibleAt: hourAgo(),
        lastUsedAt: hourAgo(),
      });
    }

    const collectedIssueId = randomUUID();
    const deferredIssueId = randomUUID();
    await db.insert(issues).values([
      { id: collectedIssueId, companyId, projectId, title: "bound to the collected worktree", executionWorkspaceId: collectedId },
      { id: deferredIssueId, companyId, projectId, title: "bound to the deferred worktree", executionWorkspaceId: deferredId },
    ]);

    const result = await cleanup.reconcileExecutionWorkspaceCleanup();
    expect(result.collected).toBe(1);
    expect(result.skipped).toBe(1);

    const [collectedIssue] = await db.select().from(issues).where(eq(issues.id, collectedIssueId));
    expect(collectedIssue?.executionWorkspaceId).toBeNull();
    const [deferredIssue] = await db.select().from(issues).where(eq(issues.id, deferredIssueId));
    expect(deferredIssue?.executionWorkspaceId).toBe(deferredId);
    // The unbind is scoped to the collected row: the deferred sibling is
    // untouched, and the collected row itself still records what happened.
    const [collectedWorkspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, collectedId));
    expect(collectedWorkspace?.cleanupReason).toBe("collected");
  });

  /** An issue bound to the workspace, and a live run on it that can claim the branch. */
  async function seedRun(executionWorkspaceId: string, branchName: string) {
    const [agentId, runId, issueId] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(issues).values({ id: issueId, companyId, projectId, title: "resumed", executionWorkspaceId });
    await db.insert(agents).values({ id: agentId, companyId, name: "Engineer", role: "engineer", adapterType: "process" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", invocationSource: "manual" });
    const branchKey = computeBranchClaimKey({ repoUrl: null, branchName });
    const claimBranch = (leaseMs?: number) =>
      acquireBranchRunClaim(db, { companyId, agentId, issueId, runId, executionWorkspaceId, branchKey, leaseMs });
    return { issueId, claimBranch };
  }

  // A clean and pushed tree passes every git check, so only the row and the
  // branch claim can say that a run has taken it up again since the selection.
  // Select 1 is the candidate query, select 2 the check right before the removal.
  it.each([
    ["keeps the worktree when a run cleared the stamp after the selection", 1, "stamp"],
    ["keeps the worktree when a run has only claimed the branch so far", 1, "claim"],
    ["leaves the row and the issue to a run that arrives during the removal", 2, "stamp"],
    ["leaves the row and the issue to a run that claims during the removal", 2, "claim"],
  ] as const)("%s", async (_name, afterSelect, takenUpBy) => {
    const { repo } = createRepoWithRemote();
    const branchName = "wt-taken-up";
    const worktreePath = path.join(path.dirname(repo), branchName);
    const id = await insertWorkspace({ worktreePath, branchName, cleanupEligibleAt: hourAgo(), lastUsedAt: hourAgo() });
    await addOwnedWorktree({ repo, worktreePath, branchName, executionWorkspaceId: id });
    const { issueId, claimBranch } = await seedRun(id, branchName);

    let takenUp = false;
    const racingDb = dbWithHookAfterSelect(afterSelect, async () => {
      takenUp = true;
      if (takenUpBy === "claim") {
        await claimBranch();
      } else {
        await db.update(executionWorkspaces)
          .set({ cleanupEligibleAt: null, cleanupReason: null })
          .where(eq(executionWorkspaces.id, id));
      }
    });

    const result = await executionWorkspaceCleanupService(racingDb).reconcileExecutionWorkspaceCleanup();

    expect(takenUp).toBe(true);
    expect(result).toMatchObject({ collected: 0, skipped: 1, failed: 0 });
    expect(fs.existsSync(worktreePath)).toBe(afterSelect === 1);
    const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id));
    expect(row).toMatchObject({ status: "active", closedAt: null });
    // No retain stamp is layered onto a row the run has already written.
    if (takenUpBy === "stamp") expect(row).toMatchObject({ cleanupEligibleAt: null, cleanupReason: null });
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.executionWorkspaceId).toBe(id);
  });

  // A run that realizes a new row on the same branch reuses the same worktree,
  // and the older row keeps its own stamp.
  it.each([
    ["has claimed the branch but not yet cleared that row's stamp", "claim"],
    ["has written that row but holds no claim", "row"],
  ] as const)("keeps a worktree when a run on another workspace row %s", async (_name, seenBy) => {
    const { repo } = createRepoWithRemote();
    const branchName = "wt-two-rows";
    const worktreePath = path.join(path.dirname(repo), branchName);
    await insertWorkspace({ worktreePath, branchName, cleanupEligibleAt: hourAgo(), lastUsedAt: hourAgo() });
    const cleanupEligibleAt = seenBy === "claim" ? new Date(Date.now() + 60 * 60 * 1000) : null;
    const inUse = await insertWorkspace({ worktreePath, branchName, cleanupEligibleAt, lastUsedAt: new Date() });
    await addOwnedWorktree({ repo, worktreePath, branchName, executionWorkspaceId: inUse });
    if (seenBy === "claim") await (await seedRun(inUse, branchName)).claimBranch();

    expect(await cleanup.reconcileExecutionWorkspaceCleanup()).toMatchObject({ collected: 0, skipped: 1, failed: 0 });
    expect(fs.existsSync(worktreePath)).toBe(true);
  });

  async function seedRunningRun() {
    const [agentId, runId] = [randomUUID(), randomUUID()];
    await db.insert(agents).values({ id: agentId, companyId, name: "Runner", role: "engineer", adapterType: "process" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", invocationSource: "manual" });
    const claim = (worktreePath: string) => claimWorktreeForRun(db, { companyId, runId, worktreePath });
    const end = () => db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
    return { runId, claim, end };
  }

  /** A clean, pushed worktree with one due row. */
  async function seedDueWorktree(branchName: string) {
    const { repo } = createRepoWithRemote();
    const worktreePath = path.join(repo, ".paperclip", "worktrees", branchName);
    const id = await insertWorkspace({ worktreePath, branchName, cleanupEligibleAt: hourAgo(), lastUsedAt: hourAgo() });
    await addOwnedWorktree({ repo, worktreePath, branchName, executionWorkspaceId: id });
    return { repo, worktreePath, id };
  }

  function realizeDueWorktree(repo: string, worktreePath: string, claimWorktree: (path: string) => Promise<void>) {
    return realizeExecutionWorkspace({
      base: { baseCwd: repo, source: "project_primary", projectId, workspaceId: null, repoUrl: null, repoRef: "main" },
      config: { workspaceStrategy: { type: "git_worktree", branchTemplate: path.basename(worktreePath), worktreeParentDir: path.dirname(worktreePath) } },
      issue: null,
      agent: { id: randomUUID(), name: "Runner", companyId },
      claimWorktree,
    });
  }

  const kept = { collected: 0, skipped: 1, failed: 0 };

  // The end of one run stamps a row that another run still uses.
  it("keeps a stamped worktree until every run that claimed it has ended", async () => {
    const { worktreePath, id } = await seedDueWorktree("wt-shared-row");
    const [first, second] = [await seedRunningRun(), await seedRunningRun()];
    await first.claim(worktreePath);
    await second.claim(worktreePath);
    await second.end();

    expect(await cleanup.reconcileExecutionWorkspaceCleanup()).toMatchObject(kept);
    expect(fs.existsSync(worktreePath)).toBe(true);

    await first.end();
    // The keep above deferred the row by one grace window.
    await db.update(executionWorkspaces).set({ cleanupEligibleAt: hourAgo() }).where(eq(executionWorkspaces.id, id));
    expect(await cleanup.reconcileExecutionWorkspaceCleanup()).toMatchObject({ collected: 1, skipped: 0 });
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(await db.select().from(worktreeClaims).where(eq(worktreeClaims.worktreePath, worktreePath))).toEqual([]);
  });

  // A run claims the path before it restores the directory, so its branch and row have to wait.
  it("keeps the branch and row of a missing worktree while a run has claimed its path", async () => {
    const { repo, worktreePath, id } = await seedDueWorktree("wt-missing");
    // Once the directory is gone, only the project workspace says which repo the branch is in.
    const projectWorkspaceId = randomUUID();
    await db.insert(projectWorkspaces)
      .values({ id: projectWorkspaceId, companyId, projectId, name: "Primary", cwd: repo, isPrimary: true });
    await db.update(executionWorkspaces)
      .set({ metadata: { createdByRuntime: true }, projectWorkspaceId })
      .where(eq(executionWorkspaces.id, id));
    // Unregistered too: git itself refuses to delete the branch of a registered worktree.
    git(["worktree", "unlock", worktreePath], repo);
    git(["worktree", "remove", worktreePath], repo);
    const run = await seedRunningRun();
    await run.claim(worktreePath);
    const branch = () => git(["branch", "--list", "wt-missing"], repo).trim();
    const row = () => db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id)).then((rows) => rows[0]);

    expect(await cleanup.reconcileExecutionWorkspaceCleanup()).toMatchObject(kept);
    expect(branch()).toBe("wt-missing");
    expect(await row()).toMatchObject({ status: "active", closedAt: null });

    await run.end();
    await db.update(executionWorkspaces).set({ cleanupEligibleAt: hourAgo() }).where(eq(executionWorkspaces.id, id));
    expect(await cleanup.reconcileExecutionWorkspaceCleanup()).toMatchObject({ collected: 1, skipped: 0 });
    expect(branch()).toBe("");
    expect(await row()).toMatchObject({ status: "archived" });
  });

  it("keeps a worktree that a run claimed through a symlinked spelling of its path", async () => {
    const { repo, worktreePath } = await seedDueWorktree("wt-two-spellings");
    const link = path.join(path.dirname(repo), "linked-parent");
    fs.symlinkSync(path.dirname(worktreePath), link);
    const spelled = path.join(link, path.basename(worktreePath));
    await insertWorkspace({ worktreePath: spelled, branchName: "wt-two-spellings", cleanupEligibleAt: null, lastUsedAt: new Date() });
    await (await seedRunningRun()).claim(spelled);

    expect(await cleanup.reconcileExecutionWorkspaceCleanup()).toMatchObject(kept);
    expect(fs.existsSync(worktreePath)).toBe(true);
  });

  it("keeps a worktree claimed by a run whose row records another repo URL", async () => {
    const { worktreePath } = await seedDueWorktree("wt-two-urls");
    const other = await insertWorkspace({ worktreePath, branchName: "wt-two-urls", cleanupEligibleAt: hourAgo(), lastUsedAt: new Date() });
    await db.update(executionWorkspaces)
      .set({ repoUrl: "https://github.com/example/renamed.git" })
      .where(eq(executionWorkspaces.id, other));
    await (await seedRunningRun()).claim(worktreePath);

    expect(await cleanup.reconcileExecutionWorkspaceCleanup()).toMatchObject({ collected: 0, failed: 0 });
    expect(fs.existsSync(worktreePath)).toBe(true);
  });

  // Select 2 is the check right before the removal, after the collector took its claim.
  // One hook there covers a run on a new row and one that resumes a session: both claim first.
  it("turns away a run that arrives during the last check, then lets it rebuild the worktree", async () => {
    const { repo, worktreePath } = await seedDueWorktree("wt-late");
    const late = await seedRunningRun();
    const realize = () => realizeDueWorktree(repo, worktreePath, late.claim);
    let refused: unknown[] = [];
    const racingDb = dbWithHookAfterSelect(2, async () => {
      refused = await Promise.all([late.claim(worktreePath), realize()].map((p) => p.then(() => null, (err) => err)));
    });

    expect(await executionWorkspaceCleanupService(racingDb).reconcileExecutionWorkspaceCleanup())
      .toMatchObject({ collected: 1, failed: 0 });
    expect(refused).toEqual([expect.any(WorktreeClaimConflictError), expect.any(WorktreeClaimConflictError)]);
    // The deferred run tries again and gets a working directory.
    expect((await realize()).cwd).toBe(worktreePath);
    expect(fs.existsSync(path.join(worktreePath, "README.md"))).toBe(true);
  });

  // A run on the previous release takes a branch claim and no worktree claim.
  it("keeps a worktree when a run claims only the branch during the last git probe", async () => {
    const { repo, worktreePath, id } = await seedDueWorktree("wt-during-probe");
    const { claimBranch } = await seedRun(id, "wt-during-probe");
    // A `git` that claims the branch on the second `status`, which is the probe before the removal.
    const gate = path.dirname(repo);
    const shim = path.join(gate, "git-shim");
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    fs.writeFileSync(
      shim,
      `#!/bin/sh\ncase "$*" in *status*) echo >> "${gate}/probes"; if [ "$(wc -l < "${gate}/probes")" -eq 2 ]; then : > "${gate}/started"; while [ ! -e "${gate}/release" ]; do sleep 0.05; done; fi;; esac\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    const previous = process.env.PAPERCLIP_SERVER_GIT;
    process.env.PAPERCLIP_SERVER_GIT = shim;
    try {
      const pass = cleanup.reconcileExecutionWorkspaceCleanup();
      await vi.waitFor(() => expect(fs.existsSync(path.join(gate, "started"))).toBe(true), { timeout: 10_000 });
      await claimBranch();
      fs.writeFileSync(path.join(gate, "release"), "");
      expect(await pass).toMatchObject(kept);
    } finally {
      fs.writeFileSync(path.join(gate, "release"), "");
      if (previous === undefined) delete process.env.PAPERCLIP_SERVER_GIT;
      else process.env.PAPERCLIP_SERVER_GIT = previous;
    }
    expect(fs.existsSync(worktreePath)).toBe(true);
  });

  it("claims a branch's worktree that is registered under another path", async () => {
    const { repo, worktreePath } = await seedDueWorktree("wt-elsewhere");
    expect(await claimWorktreeForCollector(db, { companyId, worktreePath })).not.toBeNull();
    const late = await seedRunningRun();

    await expect(realizeExecutionWorkspace({
      base: { baseCwd: repo, source: "project_primary", projectId, workspaceId: null, repoUrl: null, repoRef: "main" },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "wt-elsewhere",
          worktreeParentDir: path.join(path.dirname(worktreePath), "moved-parent"),
        },
      },
      issue: null,
      agent: { id: randomUUID(), name: "Runner", companyId },
      claimWorktree: late.claim,
    })).rejects.toBeInstanceOf(WorktreeClaimConflictError);
  });

  it("turns away a run that arrives while git is removing the worktree", async () => {
    const { repo, worktreePath } = await seedDueWorktree("wt-removing");
    const late = await seedRunningRun();
    // A `git` that holds `worktree remove` open until `release` exists.
    const gate = path.dirname(repo);
    const shim = path.join(gate, "git-shim");
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    fs.writeFileSync(
      shim,
      `#!/bin/sh\ncase "$*" in *"worktree remove"*) : > "${gate}/started"; while [ ! -e "${gate}/release" ]; do sleep 0.05; done;; esac\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    const previous = process.env.PAPERCLIP_SERVER_GIT;
    process.env.PAPERCLIP_SERVER_GIT = shim;
    try {
      const pass = cleanup.reconcileExecutionWorkspaceCleanup();
      await vi.waitFor(() => expect(fs.existsSync(path.join(gate, "started"))).toBe(true), { timeout: 10_000 });
      await expect(late.claim(worktreePath)).rejects.toBeInstanceOf(WorktreeClaimConflictError);
      fs.writeFileSync(path.join(gate, "release"), "");
      expect(await pass).toMatchObject({ collected: 1, failed: 0 });
    } finally {
      fs.writeFileSync(path.join(gate, "release"), "");
      if (previous === undefined) delete process.env.PAPERCLIP_SERVER_GIT;
      else process.env.PAPERCLIP_SERVER_GIT = previous;
    }
    // The deferred run tries again and gets its directory back.
    expect((await realizeDueWorktree(repo, worktreePath, late.claim)).cwd).toBe(worktreePath);
    expect(fs.existsSync(path.join(worktreePath, "README.md"))).toBe(true);
  });

  it("lets a run past a collector claim that has expired, and not past a live one", async () => {
    const worktreePath = path.join(os.tmpdir(), `wt-lease-${randomUUID()}`);
    expect(await claimWorktreeForCollector(db, { companyId, worktreePath })).not.toBeNull();
    const run = await seedRunningRun();
    await expect(run.claim(worktreePath)).rejects.toBeInstanceOf(WorktreeClaimConflictError);

    await db.update(worktreeClaims).set({ expiresAt: hourAgo() });
    await expect(run.claim(worktreePath)).resolves.toBeUndefined();
  });

  it("still collects a worktree whose other workspace rows are idle or archived", async () => {
    const { repo } = createRepoWithRemote();
    const branchName = "wt-idle-rows";
    const worktreePath = path.join(path.dirname(repo), branchName);
    const row = { worktreePath, branchName, lastUsedAt: hourAgo() };
    const id = await insertWorkspace({ ...row, cleanupEligibleAt: hourAgo() });
    await insertWorkspace({ ...row, cleanupEligibleAt: hourAgo() });
    await insertWorkspace({ ...row, worktreePath: `${worktreePath}-other`, cleanupEligibleAt: null });
    // A collected row has no stamp either, and never gets one again.
    const archived = await insertWorkspace({ ...row, cleanupEligibleAt: null });
    await db.update(executionWorkspaces).set({ status: "archived" }).where(eq(executionWorkspaces.id, archived));
    await addOwnedWorktree({ repo, worktreePath, branchName, executionWorkspaceId: id });

    expect(await cleanup.reconcileExecutionWorkspaceCleanup()).toMatchObject({ collected: 2, skipped: 0, failed: 0 });
    expect(fs.existsSync(worktreePath)).toBe(false);
  });

  it("still collects a worktree whose branch claim was never released but has expired", async () => {
    // What a cancelled run leaves behind until another run wants the branch.
    const { repo } = createRepoWithRemote();
    const branchName = "wt-expired-claim";
    const worktreePath = path.join(path.dirname(repo), branchName);
    const id = await insertWorkspace({ worktreePath, branchName, cleanupEligibleAt: hourAgo(), lastUsedAt: hourAgo() });
    await addOwnedWorktree({ repo, worktreePath, branchName, executionWorkspaceId: id });
    const claim = await (await seedRun(id, branchName)).claimBranch(-1);
    expect(claim.releasedAt).toBeNull();

    expect(await cleanup.reconcileExecutionWorkspaceCleanup()).toMatchObject({ collected: 1, skipped: 0 });
    expect(fs.existsSync(worktreePath)).toBe(false);
  });

  it("lists a repo's worktrees once per pass when the list runs out of time, and still collects other repos", async () => {
    const stalled = createRepoWithRemote();
    const other = createRepoWithRemote();
    const worktrees: Array<{ id: string; worktreePath: string }> = [];
    for (const [repo, branchName] of [[stalled.repo, "wt-stalled-a"], [stalled.repo, "wt-stalled-b"], [other.repo, "wt-other"]] as const) {
      const worktreePath = path.join(path.dirname(repo), branchName);
      const cleanupEligibleAt = new Date(hourAgo().getTime() + worktrees.length);
      const id = await insertWorkspace({ worktreePath, branchName, cleanupEligibleAt, lastUsedAt: hourAgo() });
      await addOwnedWorktree({ repo, worktreePath, branchName, executionWorkspaceId: id });
      worktrees.push({ id, worktreePath });
    }

    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-git-list-stalls-"));
    tempRoots.add(shimDir);
    const lists = path.join(shimDir, "lists");
    fs.writeFileSync(lists, "");
    fs.writeFileSync(path.join(shimDir, "git"), [
      "#!/bin/sh",
      `case " $* " in *" worktree list "*) [ "$(pwd -P)" = "${fs.realpathSync(stalled.repo)}" ] && { echo list >> "${lists}"; exec sleep 300; };; esac`,
      `exec "${execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim()}" "$@"`,
      "",
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PAPERCLIP_SERVER_GIT", path.join(shimDir, "git"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const listCount = () => fs.readFileSync(lists, "utf8").split("\n").length - 1;
    try {
      let settled = false;
      const pass = cleanup.reconcileExecutionWorkspaceCleanup().finally(() => { settled = true; });
      // Only a stalled list may see time pass, or the other git calls would run out too.
      for (let expired = 0; !settled;) {
        if (listCount() > expired) {
          expired += 1;
          await vi.advanceTimersByTimeAsync(5 * 60_000);
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(await pass).toMatchObject({ scanned: 3, collected: 1, skipped: 2, failed: 0 });
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }

    expect(listCount()).toBe(1);
    expect(worktrees.map(({ worktreePath }) => fs.existsSync(worktreePath))).toEqual([true, true, false]);
    const [second] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, worktrees[1]!.id));
    expect(second?.cleanupReason).toBe("retained_uncleaned");
  });

  it("leaves a worktree with uncommitted work on disk and defers it", async () => {
    const { repo } = createRepoWithRemote();
    const worktreePath = path.join(path.dirname(repo), "wt-keep");
    const id = randomUUID();
    await addOwnedWorktree({ repo, worktreePath, branchName: "wt-keep", executionWorkspaceId: id });
    fs.writeFileSync(path.join(worktreePath, "README.md"), "unsaved work\n", "utf8");
    await db.insert(executionWorkspaces).values({
      id,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "wt-keep",
      status: "active",
      cwd: worktreePath,
      providerType: "git_worktree",
      providerRef: worktreePath,
      branchName: "wt-keep",
      // The dominant stamped shape: made eligible by the idle backfill.
      cleanupReason: "idle_backfill",
      cleanupEligibleAt: hourAgo(),
      lastUsedAt: hourAgo(),
    });

    const result = await cleanup.reconcileExecutionWorkspaceCleanup();

    expect(result.collected).toBe(0);
    expect(result.skipped).toBe(1);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(worktreeIsRegistered(repo, worktreePath)).toBe(true);
    expect(fs.readFileSync(path.join(worktreePath, "README.md"), "utf8")).toBe("unsaved work\n");

    const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id));
    expect(row?.cleanupReason).toBe("retained_dirty");
    // Deferred, not abandoned: re-checked next window so it collects once pushed.
    expect(row?.cleanupEligibleAt?.getTime() ?? 0).toBeGreaterThan(Date.now());
    // Idle-origin rows are byte-identical to what they were before the
    // run-attribution suffix landed, and still match the documented census.
    expect(row?.cleanupReason?.startsWith("retained_")).toBe(true);
  });

  it("keeps run attribution across a deferral, so a failed run's tree is not relabelled idle when it finally collects", async () => {
    // PEN-3692 asks how much teardown work FAILED runs cause, and a failed run
    // leaves its tree dirty or unpushed — i.e. the population most likely to be
    // DEFERRED. Overwriting `cleanup_reason` with the retain reason destroyed
    // the `run_ended` origin permanently: nothing restores it, because
    // `stampIdleLegacyWorkspaces` only writes rows whose `cleanupEligibleAt` is
    // null and a deferred row's is set. Every later pass then charged the work
    // to `idle_backfill` — including each window's `inspect_safety` walks, so a
    // tree deferred ten times contributed one pass of `run_ended` and ten of
    // `idle_backfill`. The bias ran one way only: downward, on exactly the
    // population the row exists to measure. Found by Ally on PR #2175.
    const { repo } = createRepoWithRemote();
    const worktreePath = path.join(path.dirname(repo), "wt-run-ended");
    const id = randomUUID();
    await addOwnedWorktree({ repo, worktreePath, branchName: "wt-run-ended", executionWorkspaceId: id });
    // Uncommitted work: what a failed run leaves behind.
    fs.writeFileSync(path.join(worktreePath, "scratch.txt"), "failed run\n", "utf8");
    await db.insert(executionWorkspaces).values({
      id,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "wt-run-ended",
      status: "active",
      cwd: worktreePath,
      providerType: "git_worktree",
      providerRef: worktreePath,
      branchName: "wt-run-ended",
      // What run end stamps; the collector does the removal.
      cleanupReason: "run_ended",
      cleanupEligibleAt: hourAgo(),
      lastUsedAt: hourAgo(),
    });

    // Pass 1: dirty, so it defers rather than collecting.
    const first = await cleanup.reconcileExecutionWorkspaceCleanup();
    expect(first.skipped).toBe(1);
    expect(first.collected).toBe(0);

    const [deferred] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id));
    // Both facts survive: the retain reason AND the run origin. The origin is a
    // SUFFIX so the `cleanup_reason like 'retained_%'` census documented at the
    // defer site still matches this row — a `run_ended_retained_` prefix would
    // have dropped run-origin retains out of that census silently.
    expect(deferred?.cleanupReason).toBe("retained_dirty_run_ended");
    expect(deferred?.cleanupReason?.startsWith("retained_")).toBe(true);

    // The work is finished and pushed, so next window the tree is reclaimable.
    git(["add", "."], worktreePath);
    git(["commit", "-qm", "finished"], worktreePath);
    git(["push", "-q", "origin", "HEAD"], worktreePath);
    // Undo only the grace window the defer added; the row is otherwise untouched.
    await db.update(executionWorkspaces)
      .set({ cleanupEligibleAt: hourAgo() })
      .where(eq(executionWorkspaces.id, id));

    __resetMetricsForTest();
    const second = await cleanup.reconcileExecutionWorkspaceCleanup();
    expect(second.collected).toBe(1);
    expect(fs.existsSync(worktreePath)).toBe(false);

    // The removal is charged to the run that caused it, one deferral later.
    const { body } = await renderMetrics();
    expect(body).toContain(
      `${EXECUTION_WORKSPACE_TEARDOWN_METRIC}{trigger="collector",method="worktree_remove",cleanup_reason="run_ended",outcome="succeeded"} 1`,
    );
    // And so are the safety walks, which the previous round established may be
    // the largest term in the integral this row reads.
    expect(body).toMatch(
      new RegExp(`${EXECUTION_WORKSPACE_TEARDOWN_DURATION_METRIC}_count\\{trigger="collector",method="inspect_safety",cleanup_reason="run_ended"\\} [1-9]`),
    );
    // The negative control, and the assertion that fails without the fix: this
    // pass touched exactly one workspace, and that workspace's work is NOT
    // idle reclamation. Before the fix every series here read `idle_backfill`.
    expect(body).not.toContain('cleanup_reason="idle_backfill"');
  });

  it("reports a row made eligible with no recorded reason as unknown, not as idle reclamation", async () => {
    // Ally, review of 50628a4. The heartbeat writer that demoted a reusable
    // workspace to `idle` nulled `cleanup_reason` WITHOUT nulling
    // `cleanup_eligible_at`, so a `run_ended` row could be stripped of its
    // origin and stay collectable — the same relabelling `deferCandidate` was
    // fixed for, in a second writer, biased the same way. That writer is fixed;
    // this pins the collector's side of it, which is what makes the fix
    // observable: a stamped row with no reason is reported as `unknown`, so a
    // non-zero `unknown` in production means another such writer exists.
    // Reporting it as `idle_backfill` would hide exactly that.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-unattributed-"));
    tempRoots.add(root);
    // Absent on disk: provably registry-only, so it collects without a repo.
    const id = await insertWorkspace({
      worktreePath: path.join(root, "wt-unattributed"),
      branchName: "wt-unattributed",
      cleanupEligibleAt: hourAgo(),
      lastUsedAt: hourAgo(),
      cleanupReason: null,
    });

    __resetMetricsForTest();
    const result = await cleanup.reconcileExecutionWorkspaceCleanup();
    expect(result.collected).toBe(1);

    const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id));
    expect(row?.status).toBe("archived");

    const { body } = await renderMetrics();
    expect(body).toMatch(
      new RegExp(`${EXECUTION_WORKSPACE_TEARDOWN_DURATION_METRIC}_count\\{trigger="collector",method="inspect_safety",cleanup_reason="unknown"\\} [1-9]`),
    );
    // The negative control: this pass touched exactly one workspace, and its
    // origin is not recorded anywhere. Before the decode fix every series here
    // read `idle_backfill`, asserting idle reclamation nobody observed.
    expect(body).not.toContain('cleanup_reason="idle_backfill"');
  });

  it("never archives a workspace whose worktree removal was declined", async () => {
    // The targeted population: a registration whose lock this workspace does
    // not own, so `authorizeOwnedGitWorktreeCleanup` declines and nothing is
    // removed. Archiving here would null `cleanupEligibleAt`, which
    // `selectEligible` requires, so the tree could never be reconsidered.
    const { repo } = createRepoWithRemote();
    const worktreePath = path.join(path.dirname(repo), "wt-foreign");
    const id = randomUUID();
    git(["worktree", "add", "-q", "-b", "wt-foreign", worktreePath, "main"], repo);
    git(["worktree", "lock", "--reason", "held by another tool", worktreePath], repo);
    await db.insert(executionWorkspaces).values({
      id,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "wt-foreign",
      status: "active",
      cwd: worktreePath,
      providerType: "git_worktree",
      providerRef: worktreePath,
      branchName: "wt-foreign",
      // The dominant stamped shape: made eligible by the idle backfill.
      cleanupReason: "idle_backfill",
      cleanupEligibleAt: hourAgo(),
      lastUsedAt: hourAgo(),
    });

    const result = await cleanup.reconcileExecutionWorkspaceCleanup();

    expect(result.collected).toBe(0);
    expect(result.skipped).toBe(1);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(worktreeIsRegistered(repo, worktreePath)).toBe(true);

    const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id));
    expect(row?.status).toBe("active");
    expect(row?.cleanupReason).toBe("retained_uncleaned");
    // Still selectable next window, so the leak stays recoverable.
    expect(row?.cleanupEligibleAt?.getTime() ?? 0).toBeGreaterThan(Date.now());
  });

  it("ends the pass after a stat hits its deadline instead of feeding the wedged mount another thread", async () => {
    // An abandoned stat keeps its libuv threadpool thread until the syscall
    // returns, and the pool is 4 threads process-wide. These trees are
    // colocated, so continuing the batch would retire the pool one candidate at
    // a time. The rest are re-selected next window; nothing is lost by stopping.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-wedged-pass-"));
    tempRoots.add(root);
    const wedgedPath = path.join(root, "wt-wedged");
    const nextPath = path.join(root, "wt-next");
    const wedgedId = await insertWorkspace({
      worktreePath: wedgedPath,
      branchName: "wt-wedged",
      cleanupEligibleAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      lastUsedAt: hourAgo(),
    });
    const nextId = await insertWorkspace({
      worktreePath: nextPath,
      branchName: "wt-next",
      cleanupEligibleAt: hourAgo(),
      lastUsedAt: hourAgo(),
    });

    const realStat = fsp.stat.bind(fsp);
    let reachedWedged!: () => void;
    let unwedge: (() => void) | undefined;
    const wedgedStatCalled = new Promise<void>((resolve) => {
      reachedWedged = resolve;
    });
    // Only timers are faked: the database client and Date stay real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stat = vi.spyOn(fsp, "stat").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (String(target) === wedgedPath) {
        reachedWedged();
        // Resolvable so the wedged directory does not stay held past this test.
        return new Promise((resolve) => { unwedge = () => resolve(undefined as never); });
      }
      return (realStat as (...args: unknown[]) => Promise<fs.Stats>)(target, ...rest);
    }) as typeof fsp.stat);
    try {
      __resetMetricsForTest();
      const pending = cleanup.reconcileExecutionWorkspaceCleanup();
      await wedgedStatCalled;
      await vi.advanceTimersByTimeAsync(30_000);
      const result = await pending;

      expect(result.scanned).toBe(1);
      expect(result.collected).toBe(0);
      expect(result.skipped).toBe(1);
    } finally {
      unwedge?.();
      await vi.advanceTimersByTimeAsync(0);
      stat.mockRestore();
      vi.useRealTimers();
    }

    const [wedged] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, wedgedId));
    expect(wedged?.cleanupReason).toBe("retained_unverifiable");
    // Never examined: still eligible, untouched, picked up next window.
    const [next] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, nextId));
    expect(next?.status).toBe("active");
    expect(next?.cleanupReason).toBe("idle_backfill");
    expect(next?.cleanupEligibleAt?.getTime() ?? Infinity).toBeLessThanOrEqual(Date.now());

    // The pass ENDED here rather than completing, and that has to be legible
    // from the census: a truncated pass reporting `complete` is indistinguishable
    // from one that genuinely had nothing left, which is how a wedged mount
    // would read as a quiet collector. Deleting the `stopReason` assignment at
    // the break leaves every other assertion in this test green.
    const { body } = await renderMetrics();
    expect(body).toContain(`${EXECUTION_WORKSPACE_COLLECTOR_PASSES_METRIC}{stop_reason="ended_wedged"} 1`);
    expect(body).toContain(`${EXECUTION_WORKSPACE_COLLECTOR_PASSES_METRIC}{stop_reason="complete"} 0`);
  });

  it("holds only the wedged directory, so a colocated sibling is skipped and another root still collects", async () => {
    const wedgedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-wedged-root-"));
    const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-other-root-"));
    tempRoots.add(wedgedRoot);
    tempRoots.add(otherRoot);
    const wedgedPath = path.join(wedgedRoot, "wt-wedged");
    const siblingPath = path.join(wedgedRoot, "wt-sibling");
    // Absent on disk, so it is provably registry-only and collectable.
    const otherPath = path.join(otherRoot, "wt-other");
    const hours = (n: number) => new Date(Date.now() - n * 60 * 60 * 1000);
    await insertWorkspace({
      worktreePath: wedgedPath, branchName: "wt-wedged", cleanupEligibleAt: hours(4), lastUsedAt: hourAgo(),
    });
    const siblingId = await insertWorkspace({
      worktreePath: siblingPath, branchName: "wt-sibling", cleanupEligibleAt: hours(3), lastUsedAt: hourAgo(),
    });
    const otherId = await insertWorkspace({
      worktreePath: otherPath, branchName: "wt-other", cleanupEligibleAt: hours(2), lastUsedAt: hourAgo(),
    });

    const realStat = fsp.stat.bind(fsp);
    const statted: string[] = [];
    let unwedge: (() => void) | undefined;
    let reachedWedged!: () => void;
    const wedgedStatCalled = new Promise<void>((resolve) => { reachedWedged = resolve; });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stat = vi.spyOn(fsp, "stat").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      statted.push(String(target));
      if (String(target) === wedgedPath) {
        reachedWedged();
        return new Promise((resolve) => { unwedge = () => resolve(undefined as never); });
      }
      return (realStat as (...args: unknown[]) => Promise<fs.Stats>)(target, ...rest);
    }) as typeof fsp.stat);
    try {
      const first = cleanup.reconcileExecutionWorkspaceCleanup();
      await wedgedStatCalled;
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await first).scanned).toBe(1);
      expect(reclaimFsOutstandingCount()).toBe(1);

      statted.length = 0;
      const second = await cleanup.reconcileExecutionWorkspaceCleanup();
      // The sibling shares the wedged mount, so it is deferred without a probe:
      // statting it would hold a second threadpool thread to learn the same thing.
      expect(statted).not.toContain(siblingPath);
      expect(second.skipped).toBeGreaterThanOrEqual(1);
      // ...and the hold is scoped to that directory, so an unrelated root is
      // still collected rather than the collector latching off process-wide.
      expect(second.collected).toBe(1);

      unwedge?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(reclaimFsOutstandingCount()).toBe(0);
    } finally {
      unwedge?.();
      await vi.advanceTimersByTimeAsync(0);
      stat.mockRestore();
      vi.useRealTimers();
    }

    const [sibling] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, siblingId));
    expect(sibling?.status).toBe("active");
    const [other] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, otherId));
    expect(other?.status).toBe("archived");
  });

  it("ends the pass once abandoned calls reach the threadpool ceiling, even under unrelated roots", async () => {
    // The entry gate bounds where a pass *starts*; this covers where it ends.
    // The targeted break above only fires on the inspector-expiry path. When
    // the *cleanup-side* stat expires instead — inspector already succeeded,
    // mount wedged between the two reads — the candidate defers and continues,
    // so outstanding grows with no break. Under one root the colocated
    // pre-check would deflect the next candidate; each of these gets its own
    // root so nothing deflects them and only the in-loop re-check can stop the
    // pass. Sized off the limit rather than a literal, since it is derived
    // from UV_THREADPOOL_SIZE.
    const wedgedPaths: string[] = [];
    const hours = (n: number) => new Date(Date.now() - n * 60 * 60 * 1000);
    for (let i = 0; i < RECLAIM_FS_OUTSTANDING_LIMIT; i += 1) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `paperclip-ceiling-${i}-`));
      tempRoots.add(root);
      // Absent on disk, so the inspector reads ENOENT and returns safe; the
      // only stat that can hang is the cleanup-side one.
      const wtPath = path.join(root, `wt-ceiling-${i}`);
      wedgedPaths.push(wtPath);
      await insertWorkspace({
        worktreePath: wtPath,
        branchName: `wt-ceiling-${i}`,
        cleanupEligibleAt: hours(10 - i),
        lastUsedAt: hourAgo(),
      });
    }
    // Youngest eligibility, so it sorts last and is the candidate the ceiling
    // must leave unscanned. Absent on disk, so it would otherwise collect.
    const trailingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-ceiling-trailing-"));
    tempRoots.add(trailingRoot);
    const trailingPath = path.join(trailingRoot, "wt-trailing");
    const trailingId = await insertWorkspace({
      worktreePath: trailingPath,
      branchName: "wt-trailing",
      cleanupEligibleAt: hours(1),
      lastUsedAt: hourAgo(),
    });

    const realStat = fsp.stat.bind(fsp);
    const seen = new Map<string, number>();
    const statted: string[] = [];
    const unwedge: Array<() => void> = [];
    // One signal per wedging candidate. The deadline's timer only exists once
    // its stat has actually been called, and that call happens after a real
    // inspect + git/ownership pass — so advancing fake time on a fixed loop
    // races it and advances past nothing. Wait for each call, then advance.
    const reached: Array<() => void> = [];
    const statCalled = wedgedPaths.map(() => new Promise<void>((resolve) => { reached.push(resolve); }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stat = vi.spyOn(fsp, "stat").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      const key = String(target);
      statted.push(key);
      const nth = (seen.get(key) ?? 0) + 1;
      seen.set(key, nth);
      // First stat per path is the inspector's (real ENOENT -> safe/missing);
      // the second is the cleanup-side one, and that is the one that hangs.
      const wedgedIndex = wedgedPaths.indexOf(key);
      if (nth > 1 && wedgedIndex >= 0) {
        reached[wedgedIndex]?.();
        return new Promise((resolve) => { unwedge.push(() => resolve(undefined as never)); });
      }
      return (realStat as (...args: unknown[]) => Promise<fs.Stats>)(target, ...rest);
    }) as typeof fsp.stat);
    try {
      __resetMetricsForTest();
      const pending = cleanup.reconcileExecutionWorkspaceCleanup();
      for (const called of statCalled) {
        await called;
        await vi.advanceTimersByTimeAsync(30_000);
      }
      const result = await pending;

      expect(reclaimFsOutstandingCount()).toBe(RECLAIM_FS_OUTSTANDING_LIMIT);
      // Scanned exactly the wedging candidates and stopped: the trailing one is
      // never examined, so its eligibility is not pushed out either.
      expect(result.scanned).toBe(RECLAIM_FS_OUTSTANDING_LIMIT);
      expect(statted).not.toContain(trailingPath);
      expect(result.collected).toBe(0);
    } finally {
      for (const release of unwedge) release();
      await vi.advanceTimersByTimeAsync(0);
      stat.mockRestore();
      vi.useRealTimers();
    }
    // Released, like the wedge tests above. This one parks exactly the limit,
    // so leaking it would leave the process-global count *at* the threshold
    // and every later test in this file would break at the loop top with
    // `scanned: 0`, on DB state that was never reached. It is also the only
    // coverage of the cleanup-side deadline's release path.
    expect(reclaimFsOutstandingCount()).toBe(0);

    const [trailing] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, trailingId));
    expect(trailing?.status).toBe("active");
    expect(trailing?.cleanupReason).toBe("idle_backfill");
    expect(trailing?.cleanupEligibleAt?.getTime() ?? Infinity).toBeLessThanOrEqual(Date.now());

    // Same contract as the wedged case: a pass the threadpool ceiling cut short
    // must not be censused as a completed one. These two in-loop reasons are
    // the only members of the stop-reason enum with no other coverage — the
    // entry-gate skip and the clean pass are pinned in the metrics suite.
    const { body } = await renderMetrics();
    expect(body).toContain(`${EXECUTION_WORKSPACE_COLLECTOR_PASSES_METRIC}{stop_reason="ended_saturated"} 1`);
    expect(body).toContain(`${EXECUTION_WORKSPACE_COLLECTOR_PASSES_METRIC}{stop_reason="complete"} 0`);
    // Each candidate costs a real-fs inspect, git spawns against a directory
    // that is not a repo, and DB round trips, all before its cleanup-side stat
    // can expire — so this is slower than the inspector-expiry tests above and
    // 60s is not enough headroom. (No repo is created here: the roots are bare
    // mkdtemp dirs and the worktree paths are deliberately absent.) The cost
    // scales with RECLAIM_FS_OUTSTANDING_LIMIT while this budget does not;
    // it assumes the small limit a default threadpool gives.
  }, 180_000);

  it("does not touch a workspace that is not yet eligible", async () => {
    const { repo } = createRepoWithRemote();
    const worktreePath = path.join(path.dirname(repo), "wt-active");
    const id = randomUUID();
    await addOwnedWorktree({ repo, worktreePath, branchName: "wt-active", executionWorkspaceId: id });
    await db.insert(executionWorkspaces).values({
      id,
      companyId,
      projectId,
      mode: "shared_workspace",
      strategyType: "git_worktree",
      name: "wt-active",
      status: "active",
      cwd: worktreePath,
      providerType: "git_worktree",
      providerRef: worktreePath,
      branchName: "wt-active",
      // Stamped, but the window has not elapsed — this is the reused per-issue shape.
      cleanupEligibleAt: new Date(Date.now() + 60 * 60 * 1000),
      lastUsedAt: hourAgo(),
    });

    const result = await cleanup.reconcileExecutionWorkspaceCleanup();

    expect(result.scanned).toBe(0);
    expect(result.collected).toBe(0);
    expect(fs.existsSync(worktreePath)).toBe(true);
  });

  it("never touches a shared local_fs workspace, which points at the project checkout", async () => {
    const id = randomUUID();
    await db.insert(executionWorkspaces).values({
      id,
      companyId,
      projectId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "project-primary",
      status: "active",
      cwd: path.join(os.tmpdir(), `paperclip-primary-${randomUUID()}`),
      providerType: "local_fs",
      providerRef: null,
      cleanupEligibleAt: hourAgo(),
      lastUsedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    });

    const result = await cleanup.reconcileExecutionWorkspaceCleanup();

    expect(result.scanned).toBe(0);
    expect(result.collected).toBe(0);
    const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id));
    expect(row?.status).toBe("active");
  });

  it("backfills long-idle unstamped rows so the pre-existing population is reclaimable", async () => {
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const legacy = await insertWorkspace({
      worktreePath: path.join(os.tmpdir(), `paperclip-legacy-${randomUUID()}`),
      branchName: "legacy",
      cleanupEligibleAt: null,
      lastUsedAt: eightDaysAgo,
    });
    // What an operator archive leaves when it could not remove the worktree.
    const failedArchive = await insertWorkspace({
      worktreePath: path.join(os.tmpdir(), `paperclip-failed-archive-${randomUUID()}`),
      branchName: "failed-archive",
      cleanupEligibleAt: null,
      lastUsedAt: eightDaysAgo,
    });
    await db.update(executionWorkspaces)
      .set({ status: "cleanup_failed", closedAt: eightDaysAgo })
      .where(eq(executionWorkspaces.id, failedArchive));
    const recent = await insertWorkspace({
      worktreePath: path.join(os.tmpdir(), `paperclip-recent-${randomUUID()}`),
      branchName: "recent",
      cleanupEligibleAt: null,
      lastUsedAt: hourAgo(),
    });

    const result = await cleanup.reconcileExecutionWorkspaceCleanup();

    expect(result.stamped).toBe(2);
    // Stamped and collected in the same pass: the paths are absent, so only the
    // registry entry could have remained.
    expect(result.collected).toBe(2);

    for (const id of [legacy, failedArchive]) {
      const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id));
      expect(row?.status).toBe("archived");
    }
    const [recentRow] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, recent));
    expect(recentRow?.cleanupEligibleAt).toBeNull();
    expect(recentRow?.status).toBe("active");
  });

  it("never backfills an archived row, so quarantined evidence survives", async () => {
    const id = await insertWorkspace({
      worktreePath: path.join(os.tmpdir(), `paperclip-quarantined-${randomUUID()}`),
      branchName: "quarantined",
      cleanupEligibleAt: null,
      lastUsedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    });
    await db.update(executionWorkspaces)
      .set({ status: "archived", cleanupReason: "workspace_validation_failed" })
      .where(eq(executionWorkspaces.id, id));

    const result = await cleanup.reconcileExecutionWorkspaceCleanup();

    expect(result.stamped).toBe(0);
    const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id));
    expect(row?.cleanupEligibleAt).toBeNull();
    expect(row?.cleanupReason).toBe("workspace_validation_failed");
  });

  it("never collects an archived row that still carries a stamp", async () => {
    // The backfill's evidence rule, asserted on the selection side. A row
    // archived elsewhere *while stamped* is reachable by `selectEligible`
    // even though `stampIdleLegacyWorkspaces` would never have stamped it,
    // so without a status filter the collector would remove the artifact
    // somebody archived to keep. The worktree is real and clean here, so the
    // only thing that can spare it is the selection predicate.
    const { repo } = createRepoWithRemote();
    const worktreePath = path.join(path.dirname(repo), "wt-quarantined");
    const id = randomUUID();
    await addOwnedWorktree({ repo, worktreePath, branchName: "wt-quarantined", executionWorkspaceId: id });
    await db.insert(executionWorkspaces).values({
      id,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "wt-quarantined",
      status: "archived",
      cwd: worktreePath,
      providerType: "git_worktree",
      providerRef: worktreePath,
      branchName: "wt-quarantined",
      cleanupReason: "workspace_validation_failed",
      cleanupEligibleAt: hourAgo(),
      lastUsedAt: hourAgo(),
    });

    const result = await cleanup.reconcileExecutionWorkspaceCleanup();

    expect(result.scanned).toBe(0);
    expect(result.collected).toBe(0);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(worktreeIsRegistered(repo, worktreePath)).toBe(true);

    const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id));
    expect(row?.cleanupReason).toBe("workspace_validation_failed");
  });


  it("never defers a row archived after it was selected, so the retained census stays true", async () => {
    // The evidence rule on the THIRD writer. `selectEligible` excludes archived
    // rows, so the only way `deferCandidate` can see one is the window between
    // selection and the defer write — which is exactly what two overlapping
    // passes produce: the leading pass archives a row it proved removed while
    // the trailing pass is still inspecting the tree underneath it.
    //
    // `deferCandidate` deliberately does not set `status`, so without the guard
    // the row ends `archived` while carrying `retained_dirty`: a tree that was
    // provably removed, recorded in the `cleanup_reason like 'retained_%'`
    // census as one the collector chose to keep. That census is this
    // collector's own observability deliverable, so the corruption is silent in
    // exactly the place we would look to detect it.
    //
    // The window is forced rather than raced: the db handed to the service
    // archives the row the moment the candidate query resolves, which is
    // deterministic where a real overlap would be timing-dependent.
    const { repo } = createRepoWithRemote();
    const worktreePath = path.join(path.dirname(repo), "wt-archived-midpass");
    const id = randomUUID();
    await addOwnedWorktree({ repo, worktreePath, branchName: "wt-archived-midpass", executionWorkspaceId: id });
    // Dirty, so the pass takes the defer path rather than removing the tree.
    fs.writeFileSync(path.join(worktreePath, "README.md"), "unsaved work\n", "utf8");
    await db.insert(executionWorkspaces).values({
      id,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "wt-archived-midpass",
      status: "active",
      cwd: worktreePath,
      providerType: "git_worktree",
      providerRef: worktreePath,
      branchName: "wt-archived-midpass",
      cleanupEligibleAt: hourAgo(),
      lastUsedAt: hourAgo(),
    });

    let archived = false;
    const racingDb = dbWithHookAfterSelect(1, async () => {
      archived = true;
      await db.update(executionWorkspaces)
        .set({ status: "archived", cleanupReason: "workspace_validation_failed" })
        .where(eq(executionWorkspaces.id, id));
    });

    const result = await executionWorkspaceCleanupService(racingDb)
      .reconcileExecutionWorkspaceCleanup();

    // The pass really did reach the defer path — otherwise this asserts nothing.
    expect(archived).toBe(true);
    expect(result.skipped).toBe(1);
    expect(result.collected).toBe(0);

    const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id));
    expect(row?.status).toBe("archived");
    // The archive's own reason survives; no `retained_*` stamp is layered onto it.
    expect(row?.cleanupReason).toBe("workspace_validation_failed");
  });
});
