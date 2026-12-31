import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../middleware/logger.js";
import {
  cleanupExecutionWorkspaceArtifacts,
  clearRecoveryRecord,
  ensurePersistedExecutionWorkspaceAvailable,
  realizeExecutionWorkspace,
  resolveRecordedBranchName,
} from "../services/workspace-runtime.ts";
import {
  authorizeOwnedGitWorktreeCleanup,
  classifyWorktreeOwnership,
  formatWorktreeOwnerLockReason,
  lockGitWorktreeForOwner,
  parseGitWorktreeRegistrations,
  parseWorktreeOwnerLockReason,
  pruneOwnStaleGitWorktree,
} from "../services/git-worktree-ownership.ts";

const tempRoots = new Set<string>();

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of tempRoots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
  tempRoots.clear();
});

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  }).trim();
}

const asyncGit = async (args: string[], cwd: string) => git(args, cwd);
function normalizePathSync(value: string) {
  const resolved = path.resolve(value);
  const missingSegments: string[] = [];
  let current = resolved;
  while (true) {
    try {
      return path.resolve(fs.realpathSync(current), ...missingSegments);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      missingSegments.unshift(path.basename(current));
      current = parent;
    }
  }
}
const normalizePath = async (value: string) => normalizePathSync(value);

function createRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-worktree-ownership-"));
  tempRoots.add(root);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(["init", "-q", "--initial-branch=main", "."], repo);
  git(["config", "user.email", "runtime@paperclip.test"], repo);
  git(["config", "user.name", "Paperclip Runtime"], repo);
  fs.writeFileSync(path.join(repo, "README.md"), "seed\n", "utf8");
  git(["add", "."], repo);
  git(["commit", "-qm", "seed"], repo);
  return repo;
}

/** Registers a worktree the way the runtime does: `worktree add` then an ownership lock. */
async function createOwnedWorktree(input: {
  repo: string;
  worktreePath: string;
  branchName: string;
  executionWorkspaceId: string;
  runId: string;
}) {
  git(["worktree", "add", "-q", "-b", input.branchName, input.worktreePath, "main"], input.repo);
  const result = await lockGitWorktreeForOwner({
    git: asyncGit,
    repoRoot: input.repo,
    worktreePath: input.worktreePath,
    normalizePath,
    token: {
      branchName: input.branchName,
      executionWorkspaceId: input.executionWorkspaceId,
      runId: input.runId,
    },
  });
  expect(result.locked).toBe(true);
}

function registeredWorktreePaths(repo: string): string[] {
  return parseGitWorktreeRegistrations(git(["worktree", "list", "--porcelain"], repo))
    .map((entry) => normalizePathSync(entry.worktree));
}

/**
 * The reported failure mode is a *live* worktree whose directory git cannot
 * read from the pruning process (a mount that is not visible, a tmpfs that is
 * not attached). Renaming the directory away reproduces exactly the state git
 * observes — `prunable: gitdir file points to non-existent location` — while
 * the run's edits are still on disk under the moved path.
 */
async function withWorktreeUnreadable<T>(worktreePath: string, fn: () => Promise<T> | T): Promise<T> {
  const hidden = `${worktreePath}.unreadable`;
  fs.renameSync(worktreePath, hidden);
  try {
    // Must await inside the try: returning the promise would restore the
    // directory before the work under test ever observes it missing.
    return await fn();
  } finally {
    fs.renameSync(hidden, worktreePath);
  }
}

describe("concurrent runs sharing one worktree registry (BLO-19607)", () => {
  /**
   * The reported failure: one run repairs its own missing worktree while a
   * second run is live, and the repair takes the second run's registration with
   * it. This drives the real restore path, which is where the repo-global
   * `git worktree prune` used to run.
   *
   * Both worktrees are registered *without* ownership locks here, exactly as a
   * pre-fix (or hand-made) worktree is. That isolates the guarantee to the one
   * thing under test — the repair no longer issues a repo-global prune — rather
   * than letting the lock do the work.
   */
  it("restores its own worktree without collecting a concurrent run's registration", async () => {
    const repo = createRepo();
    const runAPath = path.join(path.dirname(repo), "run-a");
    const runBPath = path.join(repo, ".paperclip", "worktrees", "run-b");

    git(["worktree", "add", "-q", "-b", "blo-19607-run-a", runAPath, "main"], repo);
    git(["worktree", "add", "-q", "-b", "blo-19607-run-b", runBPath, "main"], repo);

    // Run A holds validated-but-uncommitted work: the state that was lost.
    fs.writeFileSync(path.join(runAPath, "evidence.sql"), "select 1;\n", "utf8");

    // Run B's worktree directory is gone, so run B takes the repair path.
    fs.rmSync(runBPath, { recursive: true, force: true });

    const realized = await withWorktreeUnreadable(runAPath, async () =>
      await ensurePersistedExecutionWorkspaceAvailable({
        db: null,
        base: {
          baseCwd: repo,
          source: "task_session",
          projectId: null,
          workspaceId: null,
          repoUrl: null,
          repoRef: "main",
        },
        workspace: {
          id: "workspace-b",
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          cwd: runBPath,
          providerRef: runBPath,
          projectId: null,
          projectWorkspaceId: null,
          repoUrl: null,
          baseRef: "main",
          branchName: "blo-19607-run-b",
        },
        issue: null,
        agent: { id: "agent-b", name: "Runner B", companyId: "company-1" },
        heartbeatRunId: "run-b-repair",
      }));

    // Run B repaired itself.
    expect(realized?.worktreePath).toBe(runBPath);
    expect(registeredWorktreePaths(repo)).toContain(normalizePathSync(runBPath));

    // Run A survived: registration, edits, and the ability to commit them.
    expect(registeredWorktreePaths(repo)).toContain(normalizePathSync(runAPath));
    expect(fs.readFileSync(path.join(runAPath, "evidence.sql"), "utf8")).toBe("select 1;\n");

    git(["add", "."], runAPath);
    git(["commit", "-qm", "run A commits after a concurrent repair"], runAPath);
    expect(git(["log", "-1", "--pretty=%s"], runAPath)).toBe("run A commits after a concurrent repair");
  });

  it("restores through an unlocked stale registration whose branch no longer matches", async () => {
    const repo = createRepo();
    const worktreePath = path.join(repo, ".paperclip", "worktrees", "run-branch-drift");

    git(["worktree", "add", "-q", "-b", "blo-19607-old-branch", worktreePath, "main"], repo);
    fs.rmSync(worktreePath, { recursive: true, force: true });

    const restored = await ensurePersistedExecutionWorkspaceAvailable({
      db: null,
      base: {
        baseCwd: repo,
        source: "task_session",
        projectId: null,
        workspaceId: null,
        repoUrl: null,
        repoRef: "main",
      },
      workspace: {
        id: "workspace-drift",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: null,
        projectWorkspaceId: null,
        repoUrl: null,
        baseRef: "main",
        branchName: "blo-19607-new-branch",
      },
      issue: null,
      agent: { id: "agent-drift", name: "Runner Drift", companyId: "company-1" },
      heartbeatRunId: "run-drift-repair",
    });

    expect(restored?.worktreePath).toBe(worktreePath);
    expect(registeredWorktreePaths(repo)).toContain(normalizePathSync(worktreePath));
    expect(git(["branch", "--show-current"], worktreePath)).toBe("blo-19607-new-branch");
  });

  it("keeps a live run's registration and uncommitted edits when a concurrent run tears its own workspace down", async () => {
    const repo = createRepo();
    const runAPath = path.join(path.dirname(repo), "run-a");
    const runBPath = path.join(path.dirname(repo), "run-b");

    await createOwnedWorktree({
      repo,
      worktreePath: runAPath,
      branchName: "blo-19607-run-a",
      executionWorkspaceId: "workspace-a",
      runId: "run-a",
    });
    await createOwnedWorktree({
      repo,
      worktreePath: runBPath,
      branchName: "blo-19607-run-b",
      executionWorkspaceId: "workspace-b",
      runId: "run-b",
    });

    // Run A has validated-but-uncommitted work, the state that was being lost.
    fs.writeFileSync(path.join(runAPath, "evidence.sql"), "select 1;\n", "utf8");
    fs.writeFileSync(path.join(runAPath, "README.md"), "edited by run A\n", "utf8");

    // Run B tears its own workspace down while run A's directory is unreadable.
    const result = await withWorktreeUnreadable(runAPath, async () =>
      await cleanupExecutionWorkspaceArtifacts({
        workspace: {
          id: "workspace-b",
          cwd: runBPath,
          providerType: "git_worktree",
          providerRef: runBPath,
          branchName: "blo-19607-run-b",
          repoUrl: null,
          baseRef: "main",
          projectId: null,
          projectWorkspaceId: null,
          sourceIssueId: null,
          metadata: { createdByRuntime: true },
        },
        projectWorkspace: { cwd: repo, cleanupCommand: null },
      }));

    // Run B's own teardown still succeeds.
    expect(registeredWorktreePaths(repo)).not.toContain(normalizePathSync(runBPath));
    expect(result.warnings.filter((warning) => warning.includes("run-a"))).toEqual([]);

    // Run A survived: registration, edits, and the ability to commit them.
    expect(registeredWorktreePaths(repo)).toContain(normalizePathSync(runAPath));
    expect(fs.readFileSync(path.join(runAPath, "evidence.sql"), "utf8")).toBe("select 1;\n");

    git(["add", "."], runAPath);
    git(["commit", "-qm", "run A commits after concurrent cleanup"], runAPath);
    expect(git(["log", "-1", "--pretty=%s"], runAPath)).toBe("run A commits after concurrent cleanup");
  });

  it("demonstrates the regression: a repo-global prune drops the concurrent run's registration", async () => {
    const repo = createRepo();
    const runAPath = path.join(path.dirname(repo), "run-a");
    // Registered the pre-fix way — no ownership lock.
    git(["worktree", "add", "-q", "-b", "blo-19607-run-a", runAPath, "main"], repo);

    await withWorktreeUnreadable(runAPath, () => {
      git(["worktree", "prune"], repo);
    });

    expect(registeredWorktreePaths(repo)).not.toContain(normalizePathSync(runAPath));
  });

  it("leaves a concurrent run registered when a run clears its own stale entry", async () => {
    const repo = createRepo();
    const runAPath = path.join(path.dirname(repo), "run-a");
    const runBPath = path.join(path.dirname(repo), "run-b");

    await createOwnedWorktree({
      repo,
      worktreePath: runAPath,
      branchName: "blo-19607-run-a",
      executionWorkspaceId: "workspace-a",
      runId: "run-a",
    });
    await createOwnedWorktree({
      repo,
      worktreePath: runBPath,
      branchName: "blo-19607-run-b",
      executionWorkspaceId: "workspace-b",
      runId: "run-b",
    });

    // Run B's own worktree really is gone; run A's is merely unreadable.
    fs.rmSync(runBPath, { recursive: true, force: true });

    const outcome = await withWorktreeUnreadable(runAPath, async () =>
      await pruneOwnStaleGitWorktree({
        git: asyncGit,
        repoRoot: repo,
        worktreePath: runBPath,
        token: { branchName: "blo-19607-run-b", executionWorkspaceId: "workspace-b", runId: "run-b-2" },
        normalizePath,
      }));

    expect(outcome.removed).toBe(true);
    expect(registeredWorktreePaths(repo)).not.toContain(normalizePathSync(runBPath));
    expect(registeredWorktreePaths(repo)).toContain(normalizePathSync(runAPath));
  });

  it("clears an unlocked stale registration by exact path even when the branch drifted", async () => {
    const repo = createRepo();
    const stalePath = path.join(path.dirname(repo), "stale-unowned");
    git(["worktree", "add", "-q", "-b", "stale-old-branch", stalePath, "main"], repo);
    fs.rmSync(stalePath, { recursive: true, force: true });

    const outcome = await pruneOwnStaleGitWorktree({
      git: asyncGit,
      repoRoot: repo,
      worktreePath: stalePath,
      token: { branchName: "stale-new-branch", executionWorkspaceId: "workspace-stale", runId: "run-stale" },
      normalizePath,
    });

    expect(outcome).toEqual({ removed: true, warnings: [] });
    expect(registeredWorktreePaths(repo)).not.toContain(normalizePathSync(stalePath));
  });

  it("leaves an owned stale registration locked when path-scoped removal fails", async () => {
    const calls: string[][] = [];
    const result = await pruneOwnStaleGitWorktree({
      git: async (args) => {
        calls.push(args);
        if (args.join(" ") === "worktree list --porcelain") {
          return [
            "worktree /missing-owned",
            "branch refs/heads/run-a",
            "locked paperclip-owned branch=run-a workspace=workspace-a run=run-a",
            "",
          ].join("\n");
        }
        if (args[0] === "worktree" && args[1] === "remove") {
          throw new Error("simulated remove failure");
        }
        throw new Error(`unexpected git call: ${args.join(" ")}`);
      },
      repoRoot: "/repo",
      worktreePath: "/missing-owned",
      token: { branchName: "run-a", executionWorkspaceId: "workspace-a", runId: "run-a-2" },
      normalizePath: async (value) => value,
    });

    expect(result.removed).toBe(false);
    expect(result.warnings.join(" ")).toContain("simulated remove failure");
    expect(calls).toContainEqual(["worktree", "remove", "--force", "--force", "/missing-owned"]);
    expect(calls).not.toContainEqual(["worktree", "unlock", "/missing-owned"]);
  });

  /** A fake registry holding one locked entry of run-a, and the calls made against it. */
  function lockedEntry(worktreePath: string) {
    const calls: string[] = [];
    return {
      calls,
      input: {
        git: async (args: string[]) => {
          calls.push(args[1]!);
          return args[1] === "list"
            ? `worktree ${worktreePath}\nHEAD ${"a".repeat(40)}\ndetached\n`
              + "locked paperclip-owned branch=run-a workspace=- run=run-a\n"
            : "";
        },
        repoRoot: "/repo",
        worktreePath,
        token: { branchName: "run-a", executionWorkspaceId: null, runId: "run-b" },
        normalizePath: async (value: string) => value,
      },
    };
  }

  it("records the HEAD and lock reason before removing a stale registration", async () => {
    const warn = vi.spyOn(logger, "warn");
    const { input } = lockedEntry("/missing-owned");

    await pruneOwnStaleGitWorktree(input);

    expect(warn).toHaveBeenCalledWith(
      {
        worktreePath: "/missing-owned",
        head: "a".repeat(40),
        lockReason: "paperclip-owned branch=run-a workspace=- run=run-a",
      },
      "removing stale git worktree registration",
    );
    warn.mockRestore();
  });

  it("keeps the registration when the directory reappears during the live-run check", async () => {
    const worktreePath = path.join(path.dirname(createRepo()), "re-added");
    const { calls, input } = lockedEntry(worktreePath);

    const outcome = await pruneOwnStaleGitWorktree({
      ...input,
      isRunLive: async () => {
        fs.mkdirSync(worktreePath);
        return false;
      },
    });

    expect(outcome.removed).toBe(false);
    expect(calls).not.toContain("remove");
  });

  it("keeps the registration when the directory cannot be checked", async () => {
    const worktreePath = path.join(path.dirname(createRepo()), "loop");
    fs.symlinkSync(worktreePath, worktreePath); // stat fails with ELOOP, not ENOENT
    const { calls, input } = lockedEntry(worktreePath);

    const outcome = await pruneOwnStaleGitWorktree(input);

    expect(outcome.removed).toBe(false);
    expect(outcome.warnings.join(" ")).toContain("could not be checked");
    expect(calls).not.toContain("remove");
  });

  it("refuses to prune a stale registration when the worktree registry cannot be read", async () => {
    const calls: string[][] = [];
    const result = await pruneOwnStaleGitWorktree({
      git: async (args) => {
        calls.push(args);
        if (args.join(" ") === "worktree list --porcelain") throw new Error("registry unavailable");
        throw new Error(`unexpected git call: ${args.join(" ")}`);
      },
      repoRoot: "/repo",
      worktreePath: "/missing-owned",
      token: { branchName: "run-a", executionWorkspaceId: "workspace-a", runId: "run-a-2" },
      normalizePath: async (value) => value,
    });

    expect(result.removed).toBe(false);
    expect(result.warnings.join(" ")).toContain("registry unavailable");
    expect(calls).toEqual([["worktree", "list", "--porcelain"]]);
  });

  it("refuses to clean up a worktree owned by another run and reports why", async () => {
    const repo = createRepo();
    const runAPath = path.join(path.dirname(repo), "run-a");
    await createOwnedWorktree({
      repo,
      worktreePath: runAPath,
      branchName: "blo-19607-run-a",
      executionWorkspaceId: "workspace-a",
      runId: "run-a",
    });

    const authorization = await authorizeOwnedGitWorktreeCleanup({
      git: asyncGit,
      repoRoot: repo,
      worktreePath: runAPath,
      token: { branchName: "blo-19607-run-b", executionWorkspaceId: "workspace-b", runId: "run-b" },
      normalizePath,
    });

    expect(authorization.authorized).toBe(false);
    expect(authorization.warnings.join(" ")).toContain("blo-19607-run-a");
    // The refusal is non-destructive: the lock is still held by its owner.
    const entry = parseGitWorktreeRegistrations(git(["worktree", "list", "--porcelain"], repo))
      .find((candidate) => normalizePathSync(candidate.worktree) === normalizePathSync(runAPath));
    expect(entry?.locked).toBe(true);
  });

  it("refuses cleanup authorization when the worktree registry cannot be read", async () => {
    const authorization = await authorizeOwnedGitWorktreeCleanup({
      git: async (args) => {
        if (args.join(" ") === "worktree list --porcelain") throw new Error("registry unavailable");
        throw new Error(`unexpected git call: ${args.join(" ")}`);
      },
      repoRoot: "/repo",
      worktreePath: "/possibly-foreign",
      token: { branchName: "run-a", executionWorkspaceId: "workspace-a", runId: "run-a" },
      normalizePath: async (value) => value,
    });

    expect(authorization.authorized).toBe(false);
    expect(authorization.warnings.join(" ")).toContain("registry unavailable");
  });

  it("keeps cleanup single-force when no registration matches the path", async () => {
    const authorization = await authorizeOwnedGitWorktreeCleanup({
      git: async (args) => {
        if (args.join(" ") === "worktree list --porcelain") {
          return [
            "worktree /repo",
            "branch refs/heads/main",
            "",
            "worktree /other",
            "branch refs/heads/other",
            "locked paperclip-owned branch=other workspace=workspace-other run=run-other",
            "",
          ].join("\n");
        }
        throw new Error(`unexpected git call: ${args.join(" ")}`);
      },
      repoRoot: "/repo",
      worktreePath: "/missing-registration",
      token: { branchName: "run-a", executionWorkspaceId: "workspace-a", runId: "run-a" },
      normalizePath: async (value) => value,
    });

    expect(authorization).toEqual({ authorized: true, warnings: [], removeForce: "single" });
  });

  it("does not report a claim when the worktree is already locked by another owner", async () => {
    const repo = createRepo();
    const runAPath = path.join(path.dirname(repo), "run-a");
    await createOwnedWorktree({
      repo,
      worktreePath: runAPath,
      branchName: "blo-19607-run-a",
      executionWorkspaceId: "workspace-a",
      runId: "run-a",
    });

    // git refuses to re-lock, and the existing lock is not ours.
    const result = await lockGitWorktreeForOwner({
      git: asyncGit,
      repoRoot: repo,
      worktreePath: runAPath,
      normalizePath,
      token: { branchName: "blo-19607-run-b", executionWorkspaceId: "workspace-b", runId: "run-b" },
    });

    expect(result.locked).toBe(false);
    expect(result.warnings.join(" ")).toContain("already locked by another owner");
  });

  it("treats a re-lock of our own worktree as a held claim", async () => {
    const repo = createRepo();
    const runAPath = path.join(path.dirname(repo), "run-a");
    await createOwnedWorktree({
      repo,
      worktreePath: runAPath,
      branchName: "blo-19607-run-a",
      executionWorkspaceId: "workspace-a",
      runId: "run-a",
    });

    // A later run of the same workspace re-stamps its own branch.
    const result = await lockGitWorktreeForOwner({
      git: asyncGit,
      repoRoot: repo,
      worktreePath: runAPath,
      normalizePath,
      token: { branchName: "blo-19607-run-a", executionWorkspaceId: "workspace-a", runId: "run-a-2" },
    });

    expect(result).toEqual({ locked: true, warnings: [] });
    const entry = parseGitWorktreeRegistrations(git(["worktree", "list", "--porcelain"], repo))
      .find((candidate) => normalizePathSync(candidate.worktree) === normalizePathSync(runAPath));
    expect(entry?.lockReason).toContain("run=run-a-2");
  });

  it("cleans up a locked worktree by workspace id when the branch name is missing", async () => {
    const repo = createRepo();
    const runAPath = path.join(path.dirname(repo), "run-a");
    await createOwnedWorktree({
      repo,
      worktreePath: runAPath,
      branchName: "blo-19607-run-a",
      executionWorkspaceId: "workspace-a",
      runId: "run-a",
    });

    const cleanup = await cleanupExecutionWorkspaceArtifacts({
      workspace: {
        id: "workspace-a",
        cwd: runAPath,
        providerType: "git_worktree",
        providerRef: runAPath,
        branchName: null,
        repoUrl: null,
        baseRef: "main",
        projectId: null,
        projectWorkspaceId: null,
        sourceIssueId: null,
        metadata: { createdByRuntime: true },
      },
      projectWorkspace: { cwd: repo, cleanupCommand: null },
    });

    expect(cleanup.cleaned).toBe(true);
    expect(cleanup.warnings).toEqual([]);
    expect(registeredWorktreePaths(repo)).not.toContain(normalizePathSync(runAPath));
  });

  it("still tears down a worktree created before ownership stamping", async () => {
    const repo = createRepo();
    const legacyPath = path.join(path.dirname(repo), "legacy");
    // Pre-fix registration: no lock at all.
    git(["worktree", "add", "-q", "-b", "legacy-branch", legacyPath, "main"], repo);

    const authorization = await authorizeOwnedGitWorktreeCleanup({
      git: asyncGit,
      repoRoot: repo,
      worktreePath: legacyPath,
      token: { branchName: "legacy-branch", executionWorkspaceId: "workspace-legacy", runId: null },
      normalizePath,
    });

    expect(authorization).toEqual({ authorized: true, warnings: [], removeForce: "single" });
  });
});

describe("records saved as heads/<name> (BLO-67305)", () => {
  const agent = { id: "agent-1", name: "Codex Coder", companyId: "company-1" };

  it("restores <name>, not a new heads/<name> branch, after <name> was deleted", async () => {
    const repo = createRepo();
    const worktreePath = path.join(repo, ".paperclip", "worktrees", "restored");

    await ensurePersistedExecutionWorkspaceAvailable({
      base: { baseCwd: repo, source: "project_primary", projectId: "p", workspaceId: "w", repoUrl: null, repoRef: "main" },
      workspace: {
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "p",
        projectWorkspaceId: "w",
        repoUrl: null,
        baseRef: "main",
        branchName: "heads/gone",
      },
      issue: null,
      agent,
    });

    expect(git(["symbolic-ref", "HEAD"], worktreePath)).toBe("refs/heads/gone");
  }, 60_000);

  it("restores a heads/<name> branch that survives only on a remote, with its pushed commits", async () => {
    const repo = createRepo();
    const worktreePath = path.join(repo, ".paperclip", "worktrees", "pushed");
    git(["remote", "add", "origin", repo], repo);
    const pushed = git(["commit-tree", "main^{tree}", "-p", "main", "-m", "pushed"], repo);
    git(["update-ref", "refs/remotes/origin/heads/pushed", pushed], repo);
    // With a local `pushed`, git reads `heads/pushed` as that branch, so the record is stripped.
    git(["branch", "pushed", "main"], repo);
    await expect(resolveRecordedBranchName(repo, "heads/pushed")).resolves.toBe("pushed");
    git(["branch", "-q", "-D", "pushed"], repo);

    await ensurePersistedExecutionWorkspaceAvailable({
      base: { baseCwd: repo, source: "project_primary", projectId: "p", workspaceId: "w", repoUrl: null, repoRef: "main" },
      workspace: {
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "p",
        projectWorkspaceId: "w",
        repoUrl: null,
        baseRef: "main",
        branchName: "heads/pushed",
      },
      issue: null,
      agent,
    });

    expect(git(["symbolic-ref", "HEAD"], worktreePath)).toBe("refs/heads/heads/pushed");
    expect(git(["rev-parse", "HEAD"], worktreePath)).toBe(pushed);
  }, 60_000);

  it("reads a remote-only heads/<name> as <name> only when a remote <name> contains it", async () => {
    const repo = createRepo();
    // A `refs/remotes/*/` pattern misses a remote whose name contains "/".
    for (const remote of ["fork", "up/stream"]) git(["remote", "add", remote, repo], repo);
    const commit = (parent: string) => git(["commit-tree", "main^{tree}", "-p", parent, "-m", "c"], repo);
    const older = commit("main");
    const newer = commit(older);
    git(["update-ref", "refs/remotes/up/stream/heads/both", older], repo);
    git(["update-ref", "refs/remotes/up/stream/both", "main"], repo);
    await expect(resolveRecordedBranchName(repo, "heads/both")).resolves.toBe("heads/both");
    git(["update-ref", "refs/remotes/up/stream/both", newer], repo);
    await expect(resolveRecordedBranchName(repo, "heads/both")).resolves.toBe("both");
    // Every remote `heads/both` must be contained, not only the first.
    git(["update-ref", "refs/remotes/fork/heads/both", older], repo);
    git(["update-ref", "refs/remotes/up/stream/heads/both", commit(newer)], repo);
    await expect(resolveRecordedBranchName(repo, "heads/both")).resolves.toBe("heads/both");
    // With two remotes holding `both`, a restore could not check it out.
    git(["update-ref", "refs/remotes/up/stream/heads/both", older], repo);
    git(["update-ref", "refs/remotes/fork/both", "main"], repo);
    await expect(resolveRecordedBranchName(repo, "heads/both")).resolves.toBe("heads/both");
  });

  it("finds a remote heads/<name> where the remote's fetch refspec puts it", async () => {
    const repo = createRepo();
    git(["remote", "add", "origin", repo], repo);
    git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/mirror/*"], repo);
    git(["update-ref", "refs/remotes/mirror/heads/pushed", "main"], repo);

    await expect(resolveRecordedBranchName(repo, "heads/pushed")).resolves.toBe("heads/pushed");
  });

  it("does not pick between two remote copies of a tagged branch, one under a remote named with a slash", async () => {
    const repo = createRepo();
    const worktreePath = path.join(repo, ".paperclip", "worktrees", "tagged");
    for (const remote of ["a", "fork/b"]) {
      git(["remote", "add", remote, repo], repo);
      git(["update-ref", `refs/remotes/${remote}/tagged`, "main"], repo);
    }
    git(["tag", "tagged", "main"], repo);

    await expect(ensurePersistedExecutionWorkspaceAvailable({
      base: { baseCwd: repo, source: "project_primary", projectId: "p", workspaceId: "w", repoUrl: null, repoRef: "main" },
      workspace: {
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "p",
        projectWorkspaceId: "w",
        repoUrl: null,
        baseRef: "main",
        branchName: "tagged",
      },
      issue: null,
      agent,
    })).rejects.toThrow("refs/remotes/a/tagged, refs/remotes/fork/b/tagged");
  }, 60_000);

  it("restores a missing detached worktree locked under the legacy name", async () => {
    const repo = createRepo();
    const worktreePath = path.join(repo, ".paperclip", "worktrees", "legacy");
    git(["worktree", "add", "-q", "-b", "legacy", worktreePath, "main"], repo);
    git(["checkout", "-q", "--detach"], worktreePath);
    git(["worktree", "lock", "--reason", "paperclip-owned branch=heads/legacy workspace=- run=-", worktreePath], repo);
    fs.rmSync(worktreePath, { recursive: true, force: true });

    await ensurePersistedExecutionWorkspaceAvailable({
      base: { baseCwd: repo, source: "project_primary", projectId: "p", workspaceId: "w", repoUrl: null, repoRef: "main" },
      workspace: {
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "p",
        projectWorkspaceId: "w",
        repoUrl: null,
        baseRef: "main",
        branchName: "heads/legacy",
      },
      issue: null,
      agent,
    });

    expect(git(["symbolic-ref", "HEAD"], worktreePath)).toBe("refs/heads/legacy");
  }, 60_000);

  it.each(["attached", "detached"])("removes the %s worktree locked under the legacy name and deletes branch <name>", async (head) => {
    const repo = createRepo();
    const worktreePath = path.join(path.dirname(repo), "legacy");
    git(["worktree", "add", "-q", "-b", "legacy", worktreePath, "main"], repo);
    if (head === "detached") git(["checkout", "-q", "--detach"], worktreePath);
    git(["worktree", "lock", "--reason", "paperclip-owned branch=heads/legacy workspace=- run=-", worktreePath], repo);

    await cleanupExecutionWorkspaceArtifacts({
      workspace: {
        id: "workspace-legacy",
        cwd: worktreePath,
        providerType: "git_worktree",
        providerRef: worktreePath,
        branchName: "heads/legacy",
        repoUrl: null,
        baseRef: "main",
        projectId: "p",
        projectWorkspaceId: "w",
        sourceIssueId: null,
        metadata: { createdByRuntime: true },
      },
      projectWorkspace: { cwd: repo, cleanupCommand: null },
    });

    expect(registeredWorktreePaths(repo)).not.toContain(normalizePathSync(worktreePath));
    expect(git(["branch", "--list", "legacy"], repo)).toBe("");
  }, 60_000);

  it("does not let <name> claim a lock held by a real heads/<name> branch", () => {
    const lock = { locked: true, lockReason: "paperclip-owned branch=heads/x workspace=- run=-" };
    const expected = { branchName: "x", executionWorkspaceId: "ws-a", runId: null };

    expect(classifyWorktreeOwnership({ ...lock, branch: "refs/heads/x" }, expected).kind).toBe("owned");
    expect(classifyWorktreeOwnership({ ...lock, branch: "refs/heads/heads/x" }, expected).kind).toBe("owned_by_other");
  });
});

describe("worktree ownership tokens", () => {
  it("round-trips through a git lock reason", () => {
    const token = { branchName: "blo-19607-fix", executionWorkspaceId: "ws-1", runId: "run-1" };
    expect(parseWorktreeOwnerLockReason(formatWorktreeOwnerLockReason(token))).toEqual(token);
  });

  it("keeps the lock reason on a single line so porcelain stays parseable", () => {
    const reason = formatWorktreeOwnerLockReason({
      branchName: "branch\nwith\nnewlines",
      executionWorkspaceId: "ws-1",
      runId: null,
    });
    expect(reason).not.toContain("\n");
    expect(parseWorktreeOwnerLockReason(reason)?.runId).toBeNull();
  });

  it("does not claim ownership of a foreign lock", () => {
    expect(parseWorktreeOwnerLockReason("mounted on a usb stick")).toBeNull();
  });

  it("parses a workspace-owned lock even when the branch field is blank", () => {
    expect(parseWorktreeOwnerLockReason("paperclip-owned branch=- workspace=ws-a run=run-a")).toEqual({
      branchName: "",
      executionWorkspaceId: "ws-a",
      runId: "run-a",
    });
  });

  it("parses locked and prunable attributes from porcelain output", () => {
    const registrations = parseGitWorktreeRegistrations(
      [
        "worktree /repo",
        "branch refs/heads/main",
        "",
        "worktree /runs/a",
        "branch refs/heads/run-a",
        "locked paperclip-owned branch=run-a workspace=ws-a run=r1",
        "",
        "worktree /runs/b",
        "branch refs/heads/run-b",
        "prunable gitdir file points to non-existent location",
        "",
      ].join("\n"),
    );

    expect(registrations).toHaveLength(3);
    expect(registrations[1]).toMatchObject({
      worktree: "/runs/a",
      locked: true,
      lockReason: "paperclip-owned branch=run-a workspace=ws-a run=r1",
      prunable: false,
    });
    expect(registrations[2]).toMatchObject({
      worktree: "/runs/b",
      locked: false,
      prunable: true,
      prunableReason: "gitdir file points to non-existent location",
    });
  });

  it("classifies ownership so only a provable claim authorizes removal", () => {
    const expected = { branchName: "run-a", executionWorkspaceId: "ws-a", runId: "r2" };
    const owned = { locked: true, lockReason: "paperclip-owned branch=run-a workspace=ws-a run=r1", branch: null };
    const driftedBranch = { locked: true, lockReason: "paperclip-owned branch=old-run-a workspace=ws-a run=r1", branch: null };
    const other = { locked: true, lockReason: "paperclip-owned branch=run-b workspace=ws-b run=r9", branch: null };

    // A later run of the same workspace still owns its own branch.
    expect(classifyWorktreeOwnership(owned, expected).kind).toBe("owned");
    // Workspace id survives branch drift and missing branch metadata.
    expect(classifyWorktreeOwnership(driftedBranch, expected).kind).toBe("owned");
    expect(classifyWorktreeOwnership(driftedBranch, { ...expected, branchName: "" }).kind).toBe("owned");
    expect(classifyWorktreeOwnership(other, expected).kind).toBe("owned_by_other");
    expect(classifyWorktreeOwnership({ locked: true, lockReason: "held by hand", branch: null }, expected).kind)
      .toBe("foreign_lock");
    // Unlocked and on someone else's branch: not provably ours.
    expect(classifyWorktreeOwnership({ locked: false, lockReason: null, branch: "refs/heads/other" }, expected).kind)
      .toBe("unowned");
    // Unlocked but on our branch: a pre-ownership worktree we may adopt.
    expect(classifyWorktreeOwnership({ locked: false, lockReason: null, branch: "refs/heads/run-a" }, expected).kind)
      .toBe("owned");
    // No branch identity at all: nothing can be asserted.
    expect(classifyWorktreeOwnership(owned, { branchName: "", executionWorkspaceId: null, runId: "r2" }).kind)
      .toBe("indeterminate");
  });

  it("parses ownership fields without matching field names inside the branch", () => {
    const reason = "paperclip-owned branch=feature/workspace=not-ws/run=not-run workspace=ws-a run=run-a";

    expect(parseWorktreeOwnerLockReason(reason)).toEqual({
      branchName: "feature/workspace=not-ws/run=not-run",
      executionWorkspaceId: "ws-a",
      runId: "run-a",
    });
  });
});

describe("restoring a branch that exists only on two remotes (BLO-68106)", () => {
  it("fails naming both refs instead of recreating the branch from base", async () => {
    const repo = createRepo();
    const worktreePath = path.join(repo, ".paperclip", "worktrees", "two-remotes");
    const pushed = git(["commit-tree", "main^{tree}", "-p", "main", "-m", "pushed"], repo);
    for (const remote of ["a", "fork/b"]) {
      git(["remote", "add", remote, repo], repo);
      git(["update-ref", `refs/remotes/${remote}/pushed`, pushed], repo);
    }
    // Over 256 KiB of ref names sorting after both matches: a tail-truncated listing would lose them.
    fs.appendFileSync(
      path.join(repo, ".git", "packed-refs"),
      Array.from({ length: 1500 }, (_, i) => `${pushed} refs/remotes/z/${"x".repeat(200)}${i}\n`).join(""),
    );

    await expect(
      ensurePersistedExecutionWorkspaceAvailable({
        base: { baseCwd: repo, source: "project_primary", projectId: "p", workspaceId: "w", repoUrl: null, repoRef: "main" },
        workspace: {
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          cwd: worktreePath,
          providerRef: worktreePath,
          projectId: "p",
          projectWorkspaceId: "w",
          repoUrl: null,
          baseRef: "main",
          branchName: "pushed",
        },
        issue: null,
        agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
      }),
    ).rejects.toThrow(/refs\/remotes\/a\/pushed, refs\/remotes\/fork\/b\/pushed[\s\S]*git said:[\s\S]*fatal: /);

    expect(git(["branch", "--list", "pushed"], repo)).toBe("");
    expect(fs.existsSync(worktreePath)).toBe(false);
  }, 60_000);

  it("names both refs when nested refs would overrun one listing", async () => {
    const repo = createRepo();
    const worktreePath = path.join(repo, ".paperclip", "worktrees", "nested-refs");
    const pushed = git(["commit-tree", "main^{tree}", "-p", "main", "-m", "pushed"], repo);
    for (const remote of ["a", "b", "z"]) {
      git(["remote", "add", remote, repo], repo);
    }
    git(["update-ref", "refs/remotes/a/pushed", pushed], repo);
    git(["update-ref", "refs/remotes/b/pushed", pushed], repo);
    // Over 256 KiB of ref names nested under z/pushed: a tail-truncated listing would lose a/pushed and b/pushed.
    fs.appendFileSync(
      path.join(repo, ".git", "packed-refs"),
      Array.from({ length: 1500 }, (_, i) => `${pushed} refs/remotes/z/pushed/${"x".repeat(200)}${i}\n`).join(""),
    );

    await expect(
      ensurePersistedExecutionWorkspaceAvailable({
        base: { baseCwd: repo, source: "project_primary", projectId: "p", workspaceId: "w", repoUrl: null, repoRef: "main" },
        workspace: {
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          cwd: worktreePath,
          providerRef: worktreePath,
          projectId: "p",
          projectWorkspaceId: "w",
          repoUrl: null,
          baseRef: "main",
          branchName: "pushed",
        },
        issue: null,
        agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
      }),
    ).rejects.toThrow("refs/remotes/a/pushed, refs/remotes/b/pushed");

    expect(git(["branch", "--list", "pushed"], repo)).toBe("");
    expect(fs.existsSync(worktreePath)).toBe(false);
  }, 60_000);

  // Only git 2.56 and later say "matched multiple"; older git cannot tell this from a missing branch.
  const gitSaysAmbiguous = (() => {
    const [major, minor] = /(\d+)\.(\d+)/.exec(git(["version"], process.cwd()))!.slice(1).map(Number);
    return major > 2 || (major === 2 && minor >= 56);
  })();

  it.runIf(gitSaysAmbiguous)("keeps git's refusal when the matches are outside refs/remotes/<remote>", async () => {
    const repo = createRepo();
    const worktreePath = path.join(repo, ".paperclip", "worktrees", "custom-refspec");
    const pushed = git(["commit-tree", "main^{tree}", "-p", "main", "-m", "pushed"], repo);
    for (const remote of ["a", "b"]) {
      git(["remote", "add", remote, repo], repo);
      git(["config", `remote.${remote}.fetch`, `+refs/heads/*:refs/mirrors/${remote}/*`], repo);
      git(["update-ref", `refs/mirrors/${remote}/pushed`, pushed], repo);
    }

    await expect(
      ensurePersistedExecutionWorkspaceAvailable({
        base: { baseCwd: repo, source: "project_primary", projectId: "p", workspaceId: "w", repoUrl: null, repoRef: "main" },
        workspace: {
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          cwd: worktreePath,
          providerRef: worktreePath,
          projectId: "p",
          projectWorkspaceId: "w",
          repoUrl: null,
          baseRef: "main",
          branchName: "pushed",
        },
        issue: null,
        agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
      }),
    ).rejects.toThrow("matched multiple");

    expect(git(["branch", "--list", "pushed"], repo)).toBe("");
  }, 60_000);

  it("rethrows git's add error when the remote probe itself fails", async () => {
    const repo = createRepo();
    const worktreePath = path.join(repo, ".paperclip", "worktrees", "probe-fails");
    const pushed = git(["commit-tree", "main^{tree}", "-p", "main", "-m", "pushed"], repo);
    git(["remote", "add", "a", repo], repo);
    git(["update-ref", "refs/remotes/a/pushed", pushed], repo);
    git(["remote", "add", "b", repo], repo);
    git(["update-ref", "refs/remotes/b/pushed", pushed], repo);
    // A stand-in git that fails only a bare `git remote` (the probe) and records that it did.
    const shimDir = path.join(path.dirname(repo), "git-shim");
    const probed = path.join(shimDir, "probed");
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    fs.mkdirSync(shimDir);
    fs.writeFileSync(
      path.join(shimDir, "git"),
      `#!/bin/sh\nfor last in "$@"; do :; done\n[ "$last" = remote ] && { : > "${probed}"; echo "fatal: probe failed" >&2; exit 128; }\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PAPERCLIP_SERVER_GIT", path.join(shimDir, "git"));

    const attempt = ensurePersistedExecutionWorkspaceAvailable({
      base: { baseCwd: repo, source: "project_primary", projectId: "p", workspaceId: "w", repoUrl: null, repoRef: "main" },
      workspace: {
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "p",
        projectWorkspaceId: "w",
        repoUrl: null,
        baseRef: "main",
        branchName: "pushed",
      },
      issue: null,
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    });
    // git's wording for this add failure differs between versions.
    await expect(attempt).rejects.toThrow(/fatal: /);
    await expect(attempt).rejects.not.toThrow("probe failed");
    expect(fs.existsSync(probed)).toBe(true);
    expect(git(["branch", "--list", "pushed"], repo)).toBe("");
  }, 60_000);
});

describe("fresh worktree for a branch that exists only on remotes (BLO-68183)", () => {
  function setup(remotes: string[], options: { repoRef?: string | null; provisionCommand?: string } = {}) {
    const repo = createRepo();
    const pushed = git(["commit-tree", "main^{tree}", "-p", "main", "-m", "pushed"], repo);
    for (const remote of remotes) {
      git(["remote", "add", remote, repo], repo);
      git(["update-ref", `refs/remotes/${remote}/pushed`, pushed], repo);
    }
    const realize = () =>
      realizeExecutionWorkspace({
        base: { baseCwd: repo, source: "project_primary", projectId: "p", workspaceId: "w", repoUrl: null, repoRef: options.repoRef === undefined ? "main" : options.repoRef },
        config: {
          workspaceStrategy: { type: "git_worktree", branchTemplate: "pushed", provisionCommand: options.provisionCommand },
        },
        issue: null,
        agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
      });
    return { repo, pushed, realize };
  }

  it("checks out the commits of the one remote that carries it", async () => {
    const { repo, pushed, realize } = setup(["fork/b"]);
    const forkPoint = git(["rev-parse", "main"], repo);
    git(["commit", "--allow-empty", "-m", "base moved"], repo);

    const workspace = await realize();

    expect(workspace.baseRefSha).toBe(forkPoint);
    expect(workspace.warnings.join("\n")).toContain(`from refs/remotes/fork/b/pushed at ${pushed.slice(0, 12)}`);

    expect(git(["rev-parse", "HEAD"], workspace.cwd)).toBe(pushed);
    expect(git(["rev-parse", "--abbrev-ref", "HEAD@{upstream}"], workspace.cwd)).toBe("fork/b/pushed");
  }, 60_000);

  it.each(["reuses the leftover worktree", "attaches the leftover branch"])(
    "still warns when a failed first attempt is retried and %s",
    async (retry) => {
      const marker = path.join(os.tmpdir(), `paperclip-provisioned-${process.pid}-${retry.split(" ")[0]}`);
      fs.rmSync(marker, { force: true });
      const { repo, pushed, realize } = setup(["fork/b"], {
        provisionCommand: `test -f '${marker}' || { touch '${marker}'; exit 1; }`,
      });
      const recovered = `from refs/remotes/fork/b/pushed at ${pushed.slice(0, 12)}`;

      await expect(realize()).rejects.toThrow();
      if (retry.startsWith("attaches")) {
        const worktree = git(["worktree", "list", "--porcelain"], repo).match(/^worktree (.*pushed)$/m)![1]!;
        git(["worktree", "remove", "--force", "--force", worktree], repo);
      }

      // Realizing is not delivery: the record stays until a run that carried it succeeds.
      expect((await realize()).warnings.join("\n")).toContain(recovered);
      const delivered = await realize();
      expect(delivered.warnings.join("\n")).toContain(recovered);
      await clearRecoveryRecord(delivered.cwd, "pushed");
      expect((await realize()).warnings.join("\n")).not.toContain(recovered);
      fs.rmSync(marker, { force: true });
    },
    60_000,
  );

  it.each([
    ["a base ref", "main", "not from main."],
    ["no known base ref", null, "and no base ref is known for it."],
  ])("names the base of a saved workspace in the warning, with %s", async (_, baseRef, expected) => {
    const { repo, realize } = setup(["fork/b"]);
    const { cwd } = await realize();
    const restore = () =>
      ensurePersistedExecutionWorkspaceAvailable({
        base: { baseCwd: repo, source: "project_primary", projectId: "p", workspaceId: "w", repoUrl: null, repoRef: null },
        workspace: {
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          cwd,
          providerRef: cwd,
          projectId: "p",
          projectWorkspaceId: "w",
          repoUrl: null,
          baseRef,
          branchName: "pushed",
        },
        issue: null,
        agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
      });

    // First the worktree is there, then it has to be made again.
    expect((await restore())!.warnings.join("\n")).toContain(expected);
    git(["worktree", "remove", "--force", "--force", cwd], repo);
    expect((await restore())!.warnings.join("\n")).toContain(expected);
  }, 60_000);

  it("logs a recovery record that could not be cleared", async () => {
    const repo = createRepo();
    const warn = vi.spyOn(logger, "warn");
    git(["config", "branch.pushed.paperclipRecoveredFrom", "refs/remotes/fork/b/pushed at 000000000000"], repo);
    await clearRecoveryRecord(repo, "pushed");
    expect(warn).not.toHaveBeenCalled();
    fs.writeFileSync(path.join(repo, ".git", "config.lock"), "");
    await clearRecoveryRecord(repo, "pushed");
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ branchName: "pushed" }), expect.stringContaining("recovery record"));
    warn.mockRestore();
  }, 60_000);

  it("drops a leftover record when the branch is then created from base", async () => {
    const { repo, realize } = setup(["fork/b"]);
    git(["config", "branch.pushed.paperclipRecoveredFrom", "refs/remotes/fork/b/pushed at 000000000000"], repo);
    git(["update-ref", "-d", "refs/remotes/fork/b/pushed"], repo);

    const workspace = await realize();

    expect(git(["rev-parse", "HEAD"], workspace.cwd)).toBe(git(["rev-parse", "main"], repo));
    expect(workspace.warnings.join("\n")).not.toContain("had no local copy");
  }, 60_000);

  it("records the fork point when the base is the clone's HEAD", async () => {
    const { repo, realize } = setup(["fork/b"], { repoRef: null });
    git(["branch", "-m", "trunk"], repo);
    const forkPoint = git(["rev-parse", "HEAD"], repo);
    git(["commit", "--allow-empty", "-m", "base moved"], repo);

    const workspace = await realize();

    expect(workspace.repoRef).toBe("HEAD");
    expect(workspace.baseRefSha).toBe(forkPoint);
  }, 60_000);

  it("fails naming both refs when two remotes carry it", async () => {
    const { repo, realize } = setup(["a", "fork/b"]);

    await expect(realize()).rejects.toThrow("refs/remotes/a/pushed, refs/remotes/fork/b/pushed");

    expect(git(["branch", "--list", "pushed"], repo)).toBe("");
    expect(git(["worktree", "list"], repo).split("\n")).toHaveLength(1);
  }, 60_000);

  it("rethrows git's own error when one remote carries the branch and the add fails for another reason", async () => {
    const repo = createRepo();
    const worktreePath = path.join(repo, ".paperclip", "worktrees", "one-remote");
    const pushed = git(["commit-tree", "main^{tree}", "-p", "main", "-m", "pushed"], repo);
    git(["remote", "add", "a", repo], repo);
    git(["update-ref", "refs/remotes/a/pushed", pushed], repo);
    // `pushed` is checked out in another worktree, so `worktree add` fails for a reason unrelated to remotes.
    git(["worktree", "add", "-b", "pushed", path.join(repo, ".paperclip", "worktrees", "other"), "main"], repo);
    const attempt = ensurePersistedExecutionWorkspaceAvailable({
      base: { baseCwd: repo, source: "project_primary", projectId: "p", workspaceId: "w", repoUrl: null, repoRef: "main" },
      workspace: {
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "p",
        projectWorkspaceId: "w",
        repoUrl: null,
        baseRef: "main",
        branchName: "pushed",
      },
      issue: null,
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    });
    await expect(attempt).rejects.toThrow(/already (checked out|used by worktree)/);
    await expect(attempt).rejects.not.toThrow("has no local copy");
  }, 60_000);
});
