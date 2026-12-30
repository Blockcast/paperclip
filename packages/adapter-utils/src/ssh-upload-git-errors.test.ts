import type * as childProcess from "node:child_process";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareWorkspaceForSshExecution } from "./ssh.js";

// The real limit on `bundle create` is minutes; shorten it for the timeout case.
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof childProcess>();
  const execFile = (file: string, args: string[], options: childProcess.ExecFileOptions, done: () => void) =>
    real.execFile(file, args, args.includes("bundle") ? { ...options, timeout: 200 } : options, done);
  return { ...real, execFile };
});

// A fake `ssh` that runs the remote command locally, and a `git` that can be told to fail (BLO-68218).
describe.skipIf(process.platform === "win32")("ssh workspace upload when a git command fails", () => {
  const originalPath = process.env.PATH;
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  let root: string;
  let local: string;
  let remote: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync(realGit, ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "ssh-git-errors-"));
    local = path.join(root, "local");
    remote = path.join(root, "remote");
    await mkdir(local);
    await fakeBin("ssh", 'for last; do :; done\nexec sh -c "$last"');
    process.env.PATH = `${root}${path.delimiter}${originalPath}`;
  });

  afterEach(async () => {
    process.env.PATH = originalPath;
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function fakeBin(name: string, script: string) {
    await writeFile(path.join(root, name), `#!/bin/sh\n${script}\n`);
    await chmod(path.join(root, name), 0o755);
  }

  const failGit = (command: string, action: string) =>
    fakeBin("git", `case "$*" in *"${command}"*) ${action};; esac\nexec '${realGit}' "$@"`);

  async function initRepo() {
    git(local, "init", "-b", "main");
    await writeFile(path.join(local, "a.txt"), "a\n");
    git(local, "add", "a.txt");
    git(local, "commit", "-m", "one");
  }

  const upload = (onProgress?: (line: string) => void) =>
    prepareWorkspaceForSshExecution({
      spec: {
        host: "example.invalid",
        port: 22,
        username: "u",
        remoteCwd: remote,
        remoteWorkspacePath: remote,
        privateKey: null,
        knownHosts: null,
        strictHostKeyChecking: false,
      },
      localDir: local,
      onProgress,
    });

  it.each(["rev-parse --is-inside-work-tree", "rev-parse --verify", "symbolic-full-name", "ls-files --deleted"])(
    "fails with the error of `%s` and uploads nothing",
    async (command) => {
      await initRepo();
      await failGit(command, "echo 'fatal: boom' >&2; exit 128");

      await expect(upload()).rejects.toThrow("fatal: boom");

      await expect(readdir(remote)).rejects.toThrow("ENOENT");
    },
  );

  it("says that `bundle create` timed out", async () => {
    await initRepo();
    await failGit("bundle create", "exec sleep 30");

    await expect(upload()).rejects.toThrow(/^Timed out after \d+ s \(SIGTERM\): .*bundle create/);
  });

  it("names the signal when a git command is killed", async () => {
    await initRepo();
    await failGit("ls-files", "kill -KILL $$");

    await expect(upload()).rejects.toThrow(/^Killed \(SIGKILL\): .*ls-files/);
  });

  it.each([
    ["an empty HEAD", ".git/HEAD"],
    ["an empty branch ref", ".git/refs/heads/main"],
  ])("fails on a repository with %s and uploads nothing", async (_name, file) => {
    await initRepo();
    await writeFile(path.join(local, file), "");

    await expect(upload()).rejects.toThrow(/fatal: /);

    await expect(readdir(remote)).rejects.toThrow("ENOENT");
  });

  it("fails on a `.git` file that points nowhere and uploads nothing", async () => {
    await writeFile(path.join(local, ".git"), `gitdir: ${path.join(root, "pruned")}\n`);

    // git 2.56 says "gitfile does not point to a valid repository" (and the guard relays it); older git says "not a git repository".
    await expect(upload()).rejects.toThrow(/not a git repository|gitfile does not point to a valid repository/);

    await expect(readdir(remote)).rejects.toThrow("ENOENT");
  });

  it("uploads a folder that is not a repository whole", async () => {
    await writeFile(path.join(local, "a.txt"), "a\n");

    await expect(upload()).resolves.toEqual({ gitBacked: false });

    expect(await readdir(remote)).toEqual(["a.txt"]);
  });

  it("keeps a live file whose name a deleted file's name trims to", async () => {
    await initRepo();
    await writeFile(path.join(local, "a.txt "), "gone\n");
    git(local, "add", ".");
    git(local, "commit", "-m", "two");
    await rm(path.join(local, "a.txt "));

    await upload();

    expect(await readdir(remote)).toContain("a.txt");
    expect(await readdir(remote)).not.toContain("a.txt ");
  });

  it("uploads a repository with no commits whole, and logs why", async () => {
    git(local, "init", "-b", "main");
    await writeFile(path.join(local, "a.txt"), "a\n");
    const lines: string[] = [];

    await expect(upload((line) => void lines.push(line))).resolves.toEqual({ gitBacked: false });

    expect(await readdir(remote)).toEqual(expect.arrayContaining([".git", "a.txt"]));
    expect(lines.join("")).toContain("No git history to send");
  });

  it("removes more deleted paths than one argument can hold", async () => {
    await initRepo();
    const names = Array.from({ length: 1500 }, (_, i) => `${"x".repeat(200)}-${i}`);
    await Promise.all(names.map((name) => writeFile(path.join(local, name), "")));
    git(local, "add", ".");
    git(local, "commit", "-m", "two");
    await Promise.all(names.map((name) => rm(path.join(local, name))));

    await upload();

    expect((await readdir(remote)).filter((name) => name.startsWith("x"))).toEqual([]);
  }, 60_000);
});
