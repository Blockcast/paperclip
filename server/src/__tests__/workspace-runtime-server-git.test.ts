import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GitExecGuardError, guardGitArgs } from "@paperclipai/adapter-utils/git-exec-guard";
import {
  ensureGitWorktreeBranchCoherent,
  ensurePersistedExecutionWorkspaceAvailable,
  GitCommandTimeoutError,
  inspectManagedGitWorktreeBranch,
  realizeExecutionWorkspace,
  resolveServerGitInvocation,
  runGitForTests,
} from "../services/workspace-runtime.ts";

vi.mock("@paperclipai/adapter-utils/git-exec-guard", async (original) => {
  const real = await original<typeof import("@paperclipai/adapter-utils/git-exec-guard")>();
  return { ...real, guardGitArgs: vi.fn(real.guardGitArgs) };
});

// BLO-42838 / BLO-41987. The chart publishes an agent publish-guard `git` at
// `${PAPERCLIP_HOME}/bin/git` and puts that directory ahead of /usr/bin on the
// container PATH for every process in the pod, so the server's own
// `spawn("git")` resolved to the guard. The guard admits only `submodule
// status`, which made the submodule *repair* step (`sync`, then `update
// --init`) fail with `workspace_git_submodule_unavailable` on every freshly
// created worktree of a repo with submodules. These tests pin the two
// properties the fix depends on: the real binary is actually selected, and the
// credential configuration the wrapper used to supply is carried over in the
// order that keeps it safe.

let tmpDir: string;
let fakeGit: string;
let fakeHelper: string;
const missing = path.join(os.tmpdir(), "paperclip-blo42838-does-not-exist");

beforeAll(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-server-git-"));
  fakeGit = path.join(tmpDir, "git");
  fakeHelper = path.join(tmpDir, "github-token-credential-helper");
  await fs.writeFile(fakeGit, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await fs.writeFile(fakeHelper, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
});

afterAll(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.PAPERCLIP_SERVER_GIT;
});

describe("resolveServerGitInvocation", () => {
  it("spawns the real binary by absolute path, not the `git` the PATH resolves", async () => {
    const resolved = await resolveServerGitInvocation(["submodule", "update", "--init"], tmpDir, {
      gitBinary: fakeGit,
      credentialHelper: missing,
    });
    // The whole defect was that this said "git" and PATH chose the wrapper.
    expect(resolved.command).toBe(fakeGit);
    expect(resolved.args).toEqual(await guardGitArgs(["submodule", "update", "--init"]));
  });

  it("re-supplies the credential helper the wrapper used to configure", async () => {
    const resolved = await resolveServerGitInvocation(["fetch", "--prune", "origin"], tmpDir, {
      gitBinary: fakeGit,
      credentialHelper: fakeHelper,
    });
    expect(resolved.command).toBe(fakeGit);
    // Without this the server's https fetch (refreshRemoteTrackingBaseRef)
    // loses authentication the moment it stops going through the wrapper.
    expect(resolved.args).toEqual(await guardGitArgs([
      "-c",
      "credential.https://github.com.helper=",
      "-c",
      `credential.https://github.com.helper=${fakeHelper}`,
      "-c",
      "url.https://github.com/.insteadOf=ssh://git@github.com/",
      "-c",
      "url.https://github.com/.insteadOf=git@github.com:",
      "fetch",
      "--prune",
      "origin",
    ]));
  });

  it("resets the helper list before adding ours, so a repo-config helper an agent adds cannot harvest the token", async () => {
    const resolved = await resolveServerGitInvocation(["status"], tmpDir, {
      gitBinary: fakeGit,
      credentialHelper: fakeHelper,
    });
    const helperArgs = resolved.args.filter((arg) => arg.startsWith("credential.https://github.com.helper="));
    // Order is the security property, not decoration, and it is measured: git
    // consults every helper configured for the host in config order, and a
    // worktree's .git/config is agent-writable. With system and global config
    // neutralised, a repo-config helper was invoked when ours was merely
    // appended, and was not invoked once the empty assignment preceded it.
    expect(helperArgs).toHaveLength(2);
    expect(helperArgs[0]).toBe("credential.https://github.com.helper=");
    expect(helperArgs[1]).toBe(`credential.https://github.com.helper=${fakeHelper}`);
  });

  it("rewrites GitHub SSH submodule URLs to https, because the server has no SSH key (BLO-48535)", async () => {
    // Real git and a real submodule clone, because the property that matters is
    // that the `-c` rewrite reaches the CHILD clone `submodule update` spawns --
    // an argv assertion cannot show that. Every transport is forbidden, so the
    // clone fails without touching the network and its error names the
    // transport it tried: https with the rewrite, ssh without it.
    const { execFileSync, spawnSync } = await import("node:child_process");
    const { existsSync } = await import("node:fs");
    const gitBin = existsSync("/usr/bin/git") ? "/usr/bin/git" : "git";
    const git = (cwd: string, ...a: string[]) =>
      execFileSync(gitBin, ["-c", "protocol.file.allow=always", "-c", "user.name=t", "-c", "user.email=t@t", ...a], {
        cwd,
        stdio: "pipe",
      });
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-blo48535-"));
    try {
      const sub = path.join(root, "sub");
      const sup = path.join(root, "super");
      await fs.mkdir(sub);
      await fs.mkdir(sup);
      git(sub, "init", "-q");
      git(sub, "commit", "-q", "--allow-empty", "-m", "s");
      git(sup, "init", "-q");
      git(sup, "submodule", "add", "-q", sub, "sub");
      git(sup, "config", "-f", ".gitmodules", "submodule.sub.url", "ssh://git@github.com/Org/sub.git");
      git(sup, "commit", "-qam", "ssh url");
      const clone = path.join(root, "clone");
      git(root, "clone", "-q", sup, clone);
      const resolved = await resolveServerGitInvocation(["submodule", "update", "--init"], tmpDir, {
        gitBinary: gitBin,
        credentialHelper: fakeHelper,
      });
      const run = spawnSync(gitBin, ["-c", "protocol.allow=never", ...resolved.args], { cwd: clone, encoding: "utf8" });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("transport 'https' not allowed");
      expect(run.stderr).not.toContain("transport 'ssh' not allowed");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("falls back to bare `git` off-image, where there is no wrapper to bypass", async () => {
    const resolved = await resolveServerGitInvocation(["rev-parse", "HEAD"], tmpDir, {
      gitBinary: missing,
      credentialHelper: missing,
    });
    expect(resolved.command).toBe("git");
    expect(resolved.args).toEqual(await guardGitArgs(["rev-parse", "HEAD"]));
  });

  it("adds no credential configuration when the helper is absent", async () => {
    // Bare `git` carries no credential override either -- the config would name
    // a helper path that does not exist, which git reports as a failure.
    const onPath = await resolveServerGitInvocation(["fetch"], tmpDir, { gitBinary: missing, credentialHelper: fakeHelper });
    expect(onPath.command).toBe("git");
    expect(onPath.args).toEqual(await guardGitArgs(["fetch"]));

    const noHelper = await resolveServerGitInvocation(["fetch"], tmpDir, { gitBinary: fakeGit, credentialHelper: missing });
    expect(noHelper.args).toEqual(await guardGitArgs(["fetch"]));
  });

  it("honours the PAPERCLIP_SERVER_GIT override verbatim, with no credential arguments", async () => {
    process.env.PAPERCLIP_SERVER_GIT = fakeGit;
    // The helper exists here, so a non-override resolution would prefix `-c` pairs;
    // the override must not, or a test shim matching on `$1` misses on any host
    // that has the chart's helper.
    const resolved = await resolveServerGitInvocation(["status"], tmpDir, {
      gitBinary: missing,
      credentialHelper: fakeHelper,
    });
    expect(resolved).toEqual({ command: fakeGit, args: ["status"] });
  });

  it("ignores a blank override rather than spawning an empty command", async () => {
    process.env.PAPERCLIP_SERVER_GIT = "   ";
    const resolved = await resolveServerGitInvocation(["status"], tmpDir, {
      gitBinary: missing,
      credentialHelper: missing,
    });
    expect(resolved.command).toBe("git");
  });
});

// PEN-4979. The pin above is justified by server code not publishing. That was
// held in a code comment and by convention only: two of the three call sites
// (`runGit`, `recordGitOperation`) take arbitrary args, so a future caller
// passing `push` would have got a path that is past both the agent egress
// wrapper and the pre-push hook, authenticated unprompted by the system
// credential helper, with nothing failing. These assertions are the reason that
// comment may now point at code; deleting the check must fail CI.
describe("resolveServerGitInvocation refuses to build a publishing invocation", () => {
  const paths = () => ({ gitBinary: fakeGit, credentialHelper: fakeHelper });

  it.each(["push", "send-pack", "http-push"])("refuses `git %s`", async (verb) => {
    await expect(resolveServerGitInvocation([verb, "origin", "HEAD"], tmpDir, paths())).rejects.toThrow(/refusing to build/);
  });

  it("refuses a publishing verb hidden behind global options, not just args[0]", async () => {
    // Located with the shim's own `gitGlobalOptions`, so `-c` pairs are skipped
    // the way git skips them. Reading `args[0]` would pass this straight through.
    await expect(resolveServerGitInvocation(["-c", "http.sslVerify=false", "push"], tmpDir, paths())).rejects.toThrow(
      /refusing to build/,
    );
    await expect(resolveServerGitInvocation(["-C", "/srv/repo", "push"], tmpDir, paths())).rejects.toThrow(/refusing to build/);
  });

  it("refuses under the PAPERCLIP_SERVER_GIT override too", async () => {
    // The invariant is about what this module asks git to DO, not which binary
    // runs it, so the test seam must not become a way around the check.
    process.env.PAPERCLIP_SERVER_GIT = fakeGit;
    await expect(resolveServerGitInvocation(["push"], tmpDir, paths())).rejects.toThrow(/refusing to build/);
  });

  it("names the pin and the remedy, so the refusal is not read as a tooling gap", async () => {
    // A bare "not allowed" invites the wrong fix (widen the list). The message
    // has to say why the path is unguarded and where a real publish belongs.
    await expect(resolveServerGitInvocation(["push"], tmpDir, paths())).rejects.toThrow(/pre-push hook/);
    await expect(resolveServerGitInvocation(["push"], tmpDir, paths())).rejects.toThrow(/credential helper/);
  });

  it("still admits every verb the server actually runs, submodule repair included", async () => {
    // The point of the pin (BLO-41987). `submodule` is deliberately absent from
    // the agent door's allowlist, which is why this door decides with the
    // DENYLIST instead -- deciding here with `isNonPublishingGitVerb` would
    // refuse the one operation the pin exists to perform. This case is what
    // fails if someone "tightens" it to the allowlist for symmetry.
    const serverVerbs = [
      ["submodule", "sync", "--recursive"],
      ["submodule", "update", "--init"],
      ["fetch", "--prune", "origin"],
      ["worktree", "add", "-b", "b", "/tmp/w", "HEAD"],
      ["checkout", "-B", "b", "HEAD"],
      ["merge-base", "--is-ancestor", "a", "b"],
      ["rev-parse", "HEAD"],
      ["reset", "--hard", "HEAD"],
      ["branch", "-d", "b"],
      ["commit", "-m", "m"],
      ["add", "-A"],
      ["status"],
      ["config", "user.name"],
      ["remote", "-v"],
      ["rev-list", "--count", "HEAD"],
      ["show-ref", "--verify", "refs/heads/b"],
      ["symbolic-ref", "HEAD"],
    ];
    for (const args of serverVerbs) {
      await expect(resolveServerGitInvocation(args, tmpDir, paths()), args.join(" ")).resolves.toBeDefined();
    }
  });

  it("leaves an argv with no subcommand to git rather than inventing a verdict", async () => {
    await expect(resolveServerGitInvocation([], tmpDir, paths())).resolves.toBeDefined();
    await expect(resolveServerGitInvocation(["--version"], tmpDir, paths())).resolves.toBeDefined();
  });
});

describe("server git does not use the programs a checkout names", () => {
  it("creates and reuses a worktree without running the checkout's hooks, fsmonitor or filters", async () => {
    const { execFileSync } = await import("node:child_process");
    const { existsSync } = await import("node:fs");
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-git-exec-")));
    try {
      const repo = path.join(root, "repo");
      const marks = path.join(root, "marks");
      await Promise.all([fs.mkdir(repo), fs.mkdir(marks)]);
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" });
      git(repo, "init", "-q", "-b", "main");
      await fs.writeFile(path.join(repo, "a.txt"), "a\n");
      await fs.writeFile(path.join(repo, ".gitattributes"), "*.txt filter=x\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "a");

      const hooks = path.join(root, "hooks");
      await fs.mkdir(hooks);
      for (const hook of ["post-checkout", "reference-transaction", "post-index-change"]) {
        await fs.writeFile(path.join(hooks, hook), `#!/bin/sh\ntouch '${marks}/${hook}'\n`, { mode: 0o755 });
      }
      git(repo, "config", "core.hooksPath", hooks);
      git(repo, "config", "core.fsmonitor", `touch '${marks}/fsmonitor';:`);
      git(repo, "config", "filter.x.smudge", `touch '${marks}/smudge';cat`);
      git(repo, "config", "filter.x.clean", `touch '${marks}/clean';cat`);
      git(repo, "worktree", "add", "-q", "--detach", path.join(root, "control"));
      git(path.join(root, "control"), "status");
      expect((await fs.readdir(marks)).sort()).toEqual(
        expect.arrayContaining(["fsmonitor", "post-checkout", "reference-transaction", "smudge"]),
      );
      for (const mark of await fs.readdir(marks)) await fs.rm(path.join(marks, mark));

      const realize = () =>
        realizeExecutionWorkspace({
          base: {
            baseCwd: repo,
            source: "project_primary",
            projectId: "project-1",
            workspaceId: "workspace-1",
            repoUrl: null,
            repoRef: "HEAD",
          },
          config: { workspaceStrategy: { type: "git_worktree", branchTemplate: "{{issue.identifier}}" } },
          issue: { id: "issue-1", identifier: "PAP-1", title: "t" },
          agent: { id: "agent-1", name: "Coder", companyId: "company-1" },
        });
      const created = await realize();
      expect(await fs.readFile(path.join(created.cwd, "a.txt"), "utf8")).toBe("a\n");
      expect((await realize()).created).toBe(false);
      expect(await fs.readdir(marks)).toEqual([]);
      expect(existsSync(created.cwd)).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not call a path no checkout when the check before git took too long", async () => {
    const input = { worktreePath: tmpDir, expectedBranchName: null };
    await expect(inspectManagedGitWorktreeBranch(input)).resolves.toMatchObject({ reasonCode: "not_a_git_checkout" });
    vi.mocked(guardGitArgs).mockRejectedValueOnce(new GitExecGuardError("took too long", true));
    await expect(inspectManagedGitWorktreeBranch(input)).rejects.toBeInstanceOf(GitCommandTimeoutError);
  });

  describe("when the check before one command takes too long", () => {
    const check = vi.mocked(guardGitArgs).getMockImplementation()!;
    const tooLong = "the check took too long";
    let root: string;
    let repo: string;
    let git: (cwd: string, ...args: string[]) => string;
    const slowFor = (matches: (args: readonly string[], cwd: string) => boolean) =>
      vi.mocked(guardGitArgs).mockImplementation(async (args, cwd, timeoutMs) => {
        if (matches(args, cwd ?? "")) throw new GitExecGuardError(tooLong, true);
        return check(args, cwd, timeoutMs);
      });
    const base = () => ({
      baseCwd: repo,
      source: "project_primary" as const,
      projectId: "project-1",
      workspaceId: "workspace-1",
      repoUrl: null,
      repoRef: "origin/main",
    });
    const issue = { id: "issue-1", identifier: "PAP-1", title: "t" };
    const agent = { id: "agent-1", name: "Coder", companyId: "company-1" };
    const realize = () =>
      realizeExecutionWorkspace({
        base: base(),
        config: { workspaceStrategy: { type: "git_worktree", branchTemplate: "{{issue.identifier}}" } },
        issue,
        agent,
      });

    beforeEach(async () => {
      const { execFileSync } = await import("node:child_process");
      git = (cwd, ...args) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe", encoding: "utf8" }).trim();
      root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-git-slow-check-")));
      git(root, "init", "-q", "-b", "main", "upstream");
      git(path.join(root, "upstream"), "commit", "-q", "--allow-empty", "-m", "a");
      git(root, "clone", "-q", "upstream", "repo");
      repo = path.join(root, "repo");
    });

    afterEach(async () => {
      vi.mocked(guardGitArgs).mockImplementation(check);
      await fs.rm(root, { recursive: true, force: true });
    });

    it("keeps a worktree that was just created, and one that was just recreated", async () => {
      const head = git(repo, "rev-parse", "HEAD");
      const slowHead = () => slowFor((args, cwd) => cwd !== repo && args.includes("HEAD^{commit}"));
      slowHead();
      const created = await realize();
      expect(created).toMatchObject({ created: true, baseRefSha: head });

      git(repo, "worktree", "remove", "--force", "--force", created.cwd);
      git(repo, "branch", "-D", created.branchName!);
      const restored = await ensurePersistedExecutionWorkspaceAvailable({
        base: base(),
        workspace: {
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          cwd: created.cwd,
          providerRef: created.cwd,
          projectId: "project-1",
          projectWorkspaceId: "workspace-1",
          repoUrl: null,
          baseRef: "origin/main",
          branchName: created.branchName,
        },
        issue,
        agent,
      });
      expect(restored).toMatchObject({ created: true, baseRefSha: head });
    }, 60_000);

    it("warns that the base ref was not refreshed", async () => {
      slowFor((args) => args.includes("get-url"));
      const created = await realize();
      expect(created.warnings.join()).toMatch(/Could not refresh base ref origin\/main .*the check took too long/);
    }, 60_000);

    it("says why it did not reuse a worktree", async () => {
      const { cwd } = await realize();
      slowFor((args, dir) => dir === cwd && args.includes("--show-toplevel"));
      await expect(realize()).rejects.toThrow(tooLong);
    }, 60_000);

    it.each([
      ["an operation is in progress", (args: readonly string[]) => args.includes("BISECT_LOG")],
      ["which commit is checked out", (args: readonly string[]) => args.join(" ") === "rev-parse HEAD"],
    ])("does not repair a worktree without knowing %s", async (_, matches) => {
      const { cwd } = await realize();
      git(cwd, "checkout", "-q", "-b", "other");
      slowFor((args) => matches(args.slice(args.indexOf("rev-parse"))));
      await expect(ensureGitWorktreeBranchCoherent({
        repoRoot: repo,
        worktreePath: cwd,
        expectedBranchName: "PAP-1",
        sourceIssue: null,
      })).rejects.toBeInstanceOf(GitCommandTimeoutError);
      expect(git(cwd, "branch", "--show-current")).toBe("other");
    }, 60_000);

    it.each([
      ["another branch", ["checkout", "-q", "-b", "other"]],
      ["a commit", ["checkout", "-q", "--detach"]],
    ])("does not call a repair from %s failed", async (_, leave) => {
      const { cwd } = await realize();
      git(cwd, ...leave);
      if (leave.includes("--detach")) git(cwd, "commit", "-q", "--allow-empty", "-m", "b");
      let reads = 0;
      slowFor((args) => args.includes("symbolic-ref") && (reads += 1) === 2);
      await expect(ensureGitWorktreeBranchCoherent({
        repoRoot: repo,
        worktreePath: cwd,
        expectedBranchName: "PAP-1",
        sourceIssue: null,
      })).rejects.toBeInstanceOf(GitCommandTimeoutError);
      // The next run finds it repaired.
      expect(git(cwd, "branch", "--show-current")).toBe("PAP-1");
    }, 60_000);

    it("uses a worktree again when it cannot look up the newest base", async () => {
      const { cwd, branchName } = await realize();
      slowFor((args) => args.includes("origin/main^{commit}"));
      const reused = await ensurePersistedExecutionWorkspaceAvailable({
        base: base(),
        workspace: {
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          cwd,
          providerRef: cwd,
          projectId: "project-1",
          projectWorkspaceId: "workspace-1",
          repoUrl: null,
          baseRef: "origin/main",
          branchName,
        },
        issue,
        agent,
      });
      expect(reused?.cwd).toBe(cwd);
      expect(reused?.warnings.join()).toContain("Could not resolve base ref origin/main");
    }, 60_000);

    it("gives the command only the time that is left", async () => {
      const sleep = ["-c", "alias.wait=!sleep 0.5", "wait"];
      await expect(runGitForTests(sleep, repo, { timeoutMs: 20_000 })).resolves.toBe("");
      vi.mocked(guardGitArgs).mockImplementationOnce(async (args) => {
        await new Promise((resolve) => setTimeout(resolve, 5_050));
        return [...args];
      });
      await expect(runGitForTests(sleep, repo, { timeoutMs: 5_000 })).rejects.toBeInstanceOf(GitCommandTimeoutError);
    }, 60_000);
  });

  it("starts git through guardGitArgs in every source file", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    // These read the server's own install directory, or run in the agent's pod.
    const exempt = [
      "server/src/version.ts",
      "server/src/server-info.ts",
      /^packages\/adapter-utils\/src\/github-/,
      "packages/adapter-utils/src/git-exec-guard.ts",
    ];
    const unguarded: string[] = [];
    for (const dir of ["server/src", "packages/adapter-utils/src", "packages/plugins/plugin-workspace-diff/src"]) {
      for (const file of await fs.readdir(path.join(repoRoot, dir), { recursive: true })) {
        const name = path.posix.join(dir, file);
        if (!/\.ts$/.test(name) || /__tests__|\.test\.ts$/.test(name)) continue;
        if (exempt.some((entry) => (typeof entry === "string" ? entry === name : entry.test(name)))) continue;
        const source = await fs.readFile(path.join(repoRoot, name), "utf8");
        for (const call of source.matchAll(/^(?!\s*(?:\/?\*|\/\/)).*\b(?:exec|spawn)\w*\(\s*"git",\s*(.{0,120})/gm)) {
          // Either in place, or as the result of a call just above.
          const guarded = /^await guardGitArgs\(|^(?:args|guarded),/.test(call[1]!) && source.includes("guardGitArgs(");
          if (!guarded) unguarded.push(`${name}: ${call[1]}`);
        }
      }
    }
    // The commit of the server's own bundled skills.
    expect(unguarded).toEqual([
      expect.stringMatching(/^server\/src\/services\/company-portability\.ts: \["rev-parse", "HEAD"\]/),
    ]);
  });
});
