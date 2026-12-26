import { execFileSync } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { prepareWorkspaceForSshExecution, restoreWorkspaceFromSshExecution } from "./ssh.js";
import { captureDirectorySnapshot } from "./workspace-restore-merge.js";

// A fake `ssh` that runs the remote command locally; no sshd needed.
describe.skipIf(process.platform === "win32")("ssh workspace sync from a shallow repo (BLO-64388)", () => {
  const originalPath = process.env.PATH;
  let root: string | undefined;

  afterEach(async () => {
    process.env.PATH = originalPath;
    // git may still be running background maintenance here after a fetch.
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      encoding: "utf8",
    }).trim();

  it("imports the history into the remote and brings remote commits back", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "ssh-shallow-"));
    const source = path.join(root, "source");
    const local = path.join(root, "local");
    const remote = path.join(root, "remote");
    await mkdir(source);
    git(source, "init", "-b", "main");
    git(source, "commit", "--allow-empty", "-m", "one");
    git(source, "commit", "--allow-empty", "-m", "two");
    git(root, "clone", "--depth=1", pathToFileURL(source).href, local);
    // Push the shallow list past Linux's 128 KiB single-argument limit.
    const padding = Array.from({ length: 4000 }, (_, i) => `${(i + 1).toString(16).padStart(40, "0")}\n`);
    await appendFile(path.join(local, ".git", "shallow"), padding.join(""));

    await writeFile(path.join(root, "ssh"), '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n');
    await chmod(path.join(root, "ssh"), 0o755);
    process.env.PATH = `${root}${path.delimiter}${originalPath}`;
    const spec = {
      host: "example.invalid",
      port: 22,
      username: "u",
      remoteCwd: remote,
      remoteWorkspacePath: remote,
      privateKey: null,
      knownHosts: null,
      strictHostKeyChecking: false,
    };

    await prepareWorkspaceForSshExecution({ spec, localDir: local });
    expect(git(remote, "rev-parse", "HEAD")).toBe(git(local, "rev-parse", "HEAD"));

    git(remote, "commit", "--allow-empty", "-m", "from remote");
    await restoreWorkspaceFromSshExecution({ spec, localDir: local });
    expect(git(local, "log", "--pretty=%s")).toBe("from remote\ntwo");

    // A shallow file that exists but cannot be read is an error, not "not shallow".
    // `source` has full history, so git still bundles it and only our read fails.
    await mkdir(path.join(source, ".git", "shallow"));
    await expect(prepareWorkspaceForSshExecution({ spec, localDir: source })).rejects.toThrow(/EISDIR/);
  });

  it("keeps the run's commits when the restore fails before integrating them (BLO-66015)", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "ssh-kept-commits-"));
    const local = path.join(root, "local");
    const remote = path.join(root, "remote");
    await mkdir(local);
    git(local, "init", "-b", "main");
    git(local, "commit", "--allow-empty", "-m", "base");
    const baseHeadCommit = git(local, "rev-parse", "HEAD");

    // Fails the workspace download, which comes after the history import.
    await writeFile(
      path.join(root, "ssh"),
      '#!/bin/sh\nfor last; do :; done\ncase "$last" in *"-cf - ."*) [ -e "$0.down" ] && exit 1 ;; esac\nexec sh -c "$last"\n',
    );
    await chmod(path.join(root, "ssh"), 0o755);
    process.env.PATH = `${root}${path.delimiter}${originalPath}`;
    const spec = {
      host: "example.invalid",
      port: 22,
      username: "u",
      remoteCwd: remote,
      remoteWorkspacePath: remote,
      privateKey: null,
      knownHosts: null,
      strictHostKeyChecking: false,
    };

    await prepareWorkspaceForSshExecution({ spec, localDir: local });
    const baselineSnapshot = await captureDirectorySnapshot(local, { exclude: [".git"] });
    git(remote, "commit", "--allow-empty", "-m", "from remote");
    const runHead = git(remote, "rev-parse", "HEAD");
    const keptRef = `refs/paperclip/git-sync/conflict/${runHead}`;
    await writeFile(path.join(root, "ssh.down"), "");

    await expect(
      restoreWorkspaceFromSshExecution({
        spec,
        localDir: local,
        baselineSnapshot,
        restoreGitHistory: true,
        baseHeadCommit,
      }),
    ).rejects.toThrow(`The run's commits are kept at ${keptRef}.`);
    expect(git(local, "rev-parse", keptRef)).toBe(runHead);
    expect(git(local, "rev-parse", "HEAD")).toBe(baseHeadCommit);
  });

  it.each([
    ["the host HEAD cannot be read", ["rev-parse --abbrev-ref HEAD"], "git-sync/conflict"],
    ["the imported ref cannot be read", ["rev-parse refs/paperclip/ssh-sync/imported/"], "ssh-sync/imported"],
    ["the conflict ref cannot be written", ["rev-parse --abbrev-ref HEAD", "update-ref refs/paperclip/git-sync/conflict/"], "ssh-sync/imported"],
  ])("keeps the run's commits when %s (BLO-66234)", async (_case, failingGitArgs, keptUnder) => {
    const patterns = failingGitArgs.map((args) => `*"${args}"*`).join("|");
    root = await mkdtemp(path.join(os.tmpdir(), "ssh-unread-"));
    const local = path.join(root, "local");
    const remote = path.join(root, "remote");
    await mkdir(local);
    git(local, "init", "-b", "main");
    git(local, "commit", "--allow-empty", "-m", "base");
    const baseHeadCommit = git(local, "rev-parse", "HEAD");

    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    await writeFile(path.join(root, "ssh"), '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n');
    await writeFile(
      path.join(root, "git"),
      `#!/bin/sh\ncase "$*" in ${patterns}) [ -e "$0.down" ] && exit 1 ;; esac\nexec ${realGit} "$@"\n`,
    );
    await chmod(path.join(root, "ssh"), 0o755);
    await chmod(path.join(root, "git"), 0o755);
    process.env.PATH = `${root}${path.delimiter}${originalPath}`;
    const spec = {
      host: "example.invalid",
      port: 22,
      username: "u",
      remoteCwd: remote,
      remoteWorkspacePath: remote,
      privateKey: null,
      knownHosts: null,
      strictHostKeyChecking: false,
    };

    await prepareWorkspaceForSshExecution({ spec, localDir: local });
    const baselineSnapshot = await captureDirectorySnapshot(local, { exclude: [".git"] });
    git(remote, "commit", "--allow-empty", "-m", "from remote");
    const runHead = git(remote, "rev-parse", "HEAD");
    await writeFile(path.join(root, "git.down"), "");

    await expect(
      restoreWorkspaceFromSshExecution({
        spec,
        localDir: local,
        baselineSnapshot,
        restoreGitHistory: true,
        baseHeadCommit,
      }),
    ).rejects.toThrow(
      `refs/paperclip/${keptUnder}/`,
    );
    await rm(path.join(root, "git.down"));
    expect(git(local, "for-each-ref", "--format=%(objectname)", `refs/paperclip/${keptUnder}`)).toBe(runHead);
  });

  // root can read anything, so unreadable paths cannot be staged for it.
  it.skipIf(process.getuid?.() === 0)("restores files and directories the run left unreadable (BLO-66234)", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "ssh-unreadable-"));
    const local = path.join(root, "local");
    const remote = path.join(root, "remote");
    await mkdir(local);
    await writeFile(path.join(root, "ssh"), '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n');
    await chmod(path.join(root, "ssh"), 0o755);
    process.env.PATH = `${root}${path.delimiter}${originalPath}`;
    const spec = {
      host: "example.invalid",
      port: 22,
      username: "u",
      remoteCwd: remote,
      remoteWorkspacePath: remote,
      privateKey: null,
      knownHosts: null,
      strictHostKeyChecking: false,
    };
    const baselineSnapshot = await captureDirectorySnapshot(local, { exclude: [] });
    const restored = ["secret.txt", "list-only/child.txt", "locked/inner.txt", "read-only/file.txt"];
    for (const file of restored) {
      await mkdir(path.dirname(path.join(remote, file)), { recursive: true });
      await writeFile(path.join(remote, file), `${file}\n`);
    }
    await chmod(path.join(remote, "secret.txt"), 0o000);
    await chmod(path.join(remote, "locked", "inner.txt"), 0o000);
    await chmod(path.join(remote, "list-only"), 0o600);
    await chmod(path.join(remote, "locked"), 0o000);
    await chmod(path.join(remote, "read-only"), 0o500);
    const originalTmpdir = process.env.TMPDIR;
    const tempDir = path.join(root, "tmp");
    await mkdir(tempDir);
    process.env.TMPDIR = tempDir;

    try {
      await restoreWorkspaceFromSshExecution({ spec, localDir: local, baselineSnapshot });
      // No staged copy of the workspace is left behind.
      expect((await readdir(tempDir)).filter((name) => name.startsWith("paperclip-ssh-sync-back-"))).toEqual([]);
      for (const file of restored) {
        await expect(readFile(path.join(local, file), "utf8")).resolves.toBe(`${file}\n`);
      }
    } finally {
      if (originalTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = originalTmpdir;
      for (const dir of ["list-only", "locked", "read-only"]) {
        await chmod(path.join(remote, dir), 0o755).catch(() => undefined);
      }
    }
  });
});
