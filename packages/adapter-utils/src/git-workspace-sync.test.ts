import { execFile as execFileCallback } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildRemoteGitDeltaBundleScript,
  createImportedGitRef,
  createRemoteGitExportRef,
  deleteLocalGitRef,
  fetchGitBundleIntoLocalRef,
  integrateImportedGitHead,
  readGitHead,
  readGitWorkspaceSnapshot,
  runLocalGit,
  withShallowGitWorkspaceClone,
} from "./git-workspace-sync.js";

import { guardGitArgs } from "./git-exec-guard.js";

vi.mock("./git-exec-guard.js", async (original) => {
  const real = await original<typeof import("./git-exec-guard.js")>();
  return { ...real, guardGitArgs: vi.fn(real.guardGitArgs) };
});

const execFile = promisify(execFileCallback);

async function git(cwd: string, args: string[]): Promise<string> {
  return (await runLocalGit(cwd, args)).stdout.trim();
}

describe("git workspace sync", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function createRepo(rootDir: string): Promise<string> {
    const repo = path.join(rootDir, "repo");
    await mkdir(repo, { recursive: true });
    await git(repo, ["init"]);
    await git(repo, ["checkout", "-b", "main"]);
    await git(repo, ["config", "user.name", "Paperclip Test"]);
    await git(repo, ["config", "user.email", "test@paperclip.dev"]);
    await writeFile(path.join(repo, "tracked.txt"), "base\n", "utf8");
    await git(repo, ["add", "tracked.txt"]);
    await git(repo, ["commit", "-m", "base"]);
    return repo;
  }

  it.skipIf(process.platform === "win32")("gives a command only the time that the check before it left", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-git-sync-deadline-"));
    cleanupDirs.push(rootDir);
    await writeFile(path.join(rootDir, "git"), "#!/bin/sh\nsleep 0.5\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${rootDir}${path.delimiter}${process.env.PATH}`);
    try {
      const slowCheck = (ms: number) =>
        vi.mocked(guardGitArgs).mockImplementationOnce(async (args) => {
          await new Promise((resolve) => setTimeout(resolve, ms));
          return [...args];
        });
      slowCheck(0);
      await expect(runLocalGit(rootDir, ["status"], { timeout: 20_000 })).resolves.toMatchObject({ stdout: "" });
      slowCheck(5_050);
      await expect(runLocalGit(rootDir, ["status"], { timeout: 5_000 })).rejects.toMatchObject({ killed: true });
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it.skipIf(process.platform === "win32")("integrates run commits when an unrelated git read fails (BLO-66234)", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-git-sync-head-"));
    cleanupDirs.push(rootDir);
    const repo = await createRepo(rootDir);
    const baseCommit = await git(repo, ["rev-parse", "HEAD"]);
    await git(repo, ["commit", "--allow-empty", "-m", "run commit"]);
    const importedHead = await git(repo, ["rev-parse", "HEAD"]);
    await git(repo, ["reset", "--hard", baseCommit]);
    const { stdout: realGit } = await execFile("sh", ["-c", "command -v git"]);
    await writeFile(
      path.join(rootDir, "git"),
      `#!/bin/sh\ncase " $* " in *" status "*|*" ls-files "*|*" diff "*) exit 1 ;; esac\nexec ${realGit.trim()} "$@"\n`,
      { mode: 0o755 },
    );
    const originalPath = process.env.PATH;
    process.env.PATH = `${rootDir}${path.delimiter}${originalPath}`;
    try {
      await expect(integrateImportedGitHead({ localDir: repo, importedHead, baseCommit })).resolves.toBeUndefined();
    } finally {
      process.env.PATH = originalPath;
    }
    expect(await git(repo, ["rev-parse", "refs/heads/main"])).toBe(importedHead);
  });

  it("reads the branch name when a tag has the same name (BLO-66721)", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-git-sync-tag-"));
    cleanupDirs.push(rootDir);
    const repo = await createRepo(rootDir);
    const baseCommit = await git(repo, ["rev-parse", "HEAD"]);
    await git(repo, ["commit", "--allow-empty", "-m", "run commit"]);
    const importedHead = await git(repo, ["rev-parse", "HEAD"]);
    await git(repo, ["reset", "--hard", baseCommit]);
    await git(repo, ["tag", "main"]);

    expect((await readGitWorkspaceSnapshot(repo))?.branchName).toBe("main");
    await expect(integrateImportedGitHead({ localDir: repo, importedHead, baseCommit })).resolves.toBeUndefined();
    expect(await git(repo, ["rev-parse", "refs/heads/main"])).toBe(importedHead);
  });

  it("snapshots a HEAD that points outside refs/heads as detached (BLO-66721)", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-git-sync-symref-"));
    cleanupDirs.push(rootDir);
    const repo = await createRepo(rootDir);
    const head = await git(repo, ["rev-parse", "HEAD"]);
    await git(repo, ["update-ref", "refs/remotes/origin/main", head]);
    await git(repo, ["symbolic-ref", "HEAD", "refs/remotes/origin/main"]);

    expect(await readGitWorkspaceSnapshot(repo)).toMatchObject({ headCommit: head, branchName: null });
    await expect(readGitHead(repo)).resolves.toBeNull();
  });

  it("creates a shallow standalone clone from the local HEAD snapshot", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-git-sync-"));
    cleanupDirs.push(rootDir);
    const repo = await createRepo(rootDir);
    const baseHead = await git(repo, ["rev-parse", "HEAD"]);
    await rm(path.join(repo, "tracked.txt"));

    const snapshot = await readGitWorkspaceSnapshot(repo);
    expect(snapshot).toMatchObject({
      headCommit: baseHead,
      branchName: "main",
      deletedPaths: ["tracked.txt"],
    });

    await withShallowGitWorkspaceClone({
      localDir: repo,
      snapshot: snapshot!,
    }, async (cloneDir) => {
      expect((await lstat(path.join(cloneDir, ".git"))).isDirectory()).toBe(true);
      await expect(readFile(path.join(cloneDir, ".git", "shallow"), "utf8")).resolves.toContain(baseHead);
      expect(await git(cloneDir, ["rev-list", "--count", "HEAD"])).toBe("1");
      expect(await git(cloneDir, ["branch", "--show-current"])).toBe("main");
      await expect(readFile(path.join(cloneDir, "tracked.txt"), "utf8")).resolves.toBe("base\n");
    });
  });

  it("builds thin git delta bundles relative to the imported base", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-git-delta-"));
    cleanupDirs.push(rootDir);
    const repo = await createRepo(rootDir);
    const baseHead = await git(repo, ["rev-parse", "HEAD"]);
    const snapshot = await readGitWorkspaceSnapshot(repo);
    expect(snapshot).not.toBeNull();

    await withShallowGitWorkspaceClone({
      localDir: repo,
      snapshot: snapshot!,
    }, async (remoteDir) => {
      const emptyBundle = path.join(rootDir, "empty.bundle");
      await execFile("sh", ["-c", buildRemoteGitDeltaBundleScript({
        remoteDir,
        baseSha: baseHead,
        exportRef: createRemoteGitExportRef("test"),
        bundlePath: emptyBundle,
      })]);
      expect((await stat(emptyBundle)).size).toBe(0);

      await git(remoteDir, ["config", "user.name", "Paperclip Remote"]);
      await git(remoteDir, ["config", "user.email", "remote@paperclip.dev"]);
      await writeFile(path.join(remoteDir, "tracked.txt"), "remote\n", "utf8");
      await git(remoteDir, ["commit", "-am", "remote update"]);
      const remoteHead = await git(remoteDir, ["rev-parse", "HEAD"]);

      const deltaBundle = path.join(rootDir, "delta.bundle");
      const importedRef = createImportedGitRef("test");
      const exportRef = createRemoteGitExportRef("test");
      try {
        await execFile("sh", ["-c", buildRemoteGitDeltaBundleScript({
          remoteDir,
          baseSha: baseHead,
          exportRef,
          bundlePath: deltaBundle,
        })]);
        expect((await stat(deltaBundle)).size).toBeGreaterThan(0);

        const importedHead = await fetchGitBundleIntoLocalRef({
          localDir: repo,
          bundlePath: deltaBundle,
          exportRef,
          importedRef,
          baseSha: baseHead,
          listRemoteShallowBoundaries: async () => "",
        });
        expect(importedHead).toBe(remoteHead);
        expect(await git(repo, ["rev-list", "--count", importedRef, "--not", baseHead])).toBe("1");
      } finally {
        await deleteLocalGitRef({ localDir: repo, ref: importedRef });
      }
    });
  });
});
