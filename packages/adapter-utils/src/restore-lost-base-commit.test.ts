import { execFile as execFileCallback } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reportOverwrittenHostFiles } from "./git-workspace-sync.js";
import { prepareRemoteManagedRuntime } from "./remote-managed-runtime.js";
import { prepareSandboxManagedRuntime, type SandboxManagedRuntimeAsset } from "./sandbox-managed-runtime.js";
import { prepareWorkspaceForSshExecution } from "./ssh.js";

const execFile = promisify(execFileCallback);

describe.skipIf(process.platform === "win32")("workspace restore when the host lost the base commit (BLO-64883)", () => {
  const originalPath = process.env.PATH;
  let root = "";
  let local = "";

  const git = async (cwd: string, ...args: string[]) =>
    (await execFile("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args])).stdout.trim();
  const write = (dir: string, name: string, body: string) => writeFile(path.join(dir, name), body, "utf8");
  const read = (name: string) => readFile(path.join(local, name), "utf8");
  const commit = async (cwd: string, name: string, body: string) => {
    await write(cwd, name, body);
    await git(cwd, "add", name);
    await git(cwd, "commit", "-m", `${name} ${body.trim()}`);
  };
  const prune = async () => {
    await git(local, "reflog", "expire", "--expire=now", "--all");
    await git(local, "gc", "--prune=now", "--quiet");
  };

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "restore-lost-base-"));
    local = path.join(root, "local");
    await mkdir(local);
    await git(local, "init", "-b", "main");
    // The restore runs git without `-c`, and merge commits need an identity.
    await git(local, "config", "user.name", "t");
    await git(local, "config", "user.email", "t@t");
    await commit(local, "host.txt", "v0\n");
    await commit(local, "host.txt", "v1\n");
  });

  afterEach(async () => {
    process.env.PATH = originalPath;
    // git may still be running background maintenance here.
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("says so when the run's copy could not be kept", async () => {
    let logged = "";
    await reportOverwrittenHostFiles({ saved: [], skipped: ["a.txt"], recreated: [], kept: [], backupDir: "" }, (line) => {
      logged += line;
    });
    expect(logged).toContain("could not be kept on this host");
  });

  it("SSH: a run with no commits leaves an amended host HEAD alone and applies the file edits", async () => {
    const { prepared } = await prepareSsh();

    await write(prepared.workspaceRemoteDir, "run.txt", "from run\n");
    await write(local, "host.txt", "v2\n");
    await git(local, "commit", "-a", "--amend", "-m", "amended");
    const hostHead = await git(local, "rev-parse", "HEAD");

    await prepared.restoreWorkspace();

    expect(await git(local, "rev-parse", "HEAD")).toBe(hostHead);
    expect(await read("host.txt")).toBe("v2\n");
    expect(await read("run.txt")).toBe("from run\n");
  }, 60_000);

  const fakeSsh = async (remoteCwd: string) => {
    // A fake `ssh` that runs the remote command locally; no sshd needed.
    await writeFile(path.join(root, "ssh"), '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n');
    await chmod(path.join(root, "ssh"), 0o755);
    process.env.PATH = `${root}${path.delimiter}${originalPath}`;
    return {
      host: "example.invalid",
      port: 22,
      username: "u",
      remoteCwd,
      remoteWorkspacePath: remoteCwd,
      privateKey: null,
      knownHosts: null,
      strictHostKeyChecking: false,
    };
  };

  const prepareSsh = async (onProgress?: (line: string) => void) => {
    const prepared = await prepareRemoteManagedRuntime({
      spec: await fakeSsh(path.join(root, "remote")),
      runId: "run-1",
      adapterKey: "test-adapter",
      workspaceLocalDir: local,
      onProgress,
    });
    return { prepared, remote: prepared.workspaceRemoteDir };
  };

  const prepareSandbox = async (onProgress?: (line: string) => void, assets?: SandboxManagedRuntimeAsset[]) => {
    const remote = path.join(root, "remote");
    for (const asset of assets ?? []) await mkdir(asset.localDir, { recursive: true });
    const prepared = await prepareSandboxManagedRuntime({
      spec: {
        transport: "sandbox",
        provider: "test",
        sandboxId: "sandbox-1",
        remoteCwd: remote,
        timeoutMs: 30_000,
        apiKey: null,
      },
      adapterKey: "test-adapter",
      client: {
        makeDir: async (p) => void (await mkdir(p, { recursive: true })),
        writeFile: async (p, bytes) => writeFile(p, Buffer.from(bytes)),
        readFile: async (p) => await readFile(p),
        listFiles: async () => [],
        remove: async (p) => rm(p, { recursive: true, force: true }),
        run: async (command) => void (await execFile("sh", ["-c", command])),
      },
      workspaceLocalDir: local,
      onProgress,
      assets,
    });
    return { prepared, remote };
  };

  it("SSH: still returns the file edits when the history cannot be exported, then reports it", async () => {
    const { prepared, remote } = await prepareSsh();
    await write(remote, "run.txt", "from run\n");
    await write(remote, "host.txt", "from run\n");
    // An unborn HEAD makes the remote history export fail.
    await git(remote, "symbolic-ref", "HEAD", "refs/heads/unborn");
    await write(local, "host.txt", "uncommitted\n");

    const message = await prepared.restoreWorkspace().then(() => "", String);

    expect(message).toContain("HEAD: not a valid SHA1");
    expect(message).toContain("replaced host changes to: host.txt");
    const dir = message.split("The host copies are saved in ")[1]!.trim();
    expect(await readFile(path.join(dir, "host.txt"), "utf8")).toBe("uncommitted\n");
    expect(await read("host.txt")).toBe("from run\n");
    expect(await read("run.txt")).toBe("from run\n");
  }, 60_000);

  const removeGitDir = (dir: string) => rm(dir, { recursive: true });

  it.each([
    ["", false, removeGitDir],
    [" inside another checkout", true, removeGitDir],
    [" and left .git empty", false, async (dir: string) => void (await removeGitDir(dir), await mkdir(dir))],
    [" and left .git without HEAD", false, (dir: string) => rm(path.join(dir, "HEAD"))],
  ])("SSH: applies nothing when the remote lost its repository and files%s", async (_name, nested, breakGitDir) => {
    await write(local, "kept.txt", "untracked\n");
    const { prepared, remote } = await prepareSsh();
    if (nested) {
      // The run workspace sits under remoteCwd, so git finds this repository once the run's own is gone.
      const parent = path.join(root, "remote");
      await git(parent, "init", "-b", "main");
      await commit(parent, "parent.txt", "parent\n");
    }
    const hostHead = await git(local, "rev-parse", "HEAD");
    await breakGitDir(path.join(remote, ".git"));
    await rm(path.join(remote, "kept.txt"));
    await write(remote, "run.txt", "from run\n");

    await expect(prepared.restoreWorkspace()).rejects.toThrow("not a git repository");
    expect(await git(local, "rev-parse", "HEAD")).toBe(hostHead);

    expect(await read("kept.txt")).toBe("untracked\n");
    await expect(read("run.txt")).rejects.toThrow("ENOENT");
  }, 60_000);

  it("sandbox: applies nothing when a nested workspace lost its repository and files", async () => {
    await write(local, "kept.txt", "untracked\n");
    const { prepared, remote } = await prepareSandbox();
    // An enclosing checkout that has the base commit, with one of its own on top.
    await git(root, "init", "-b", "main");
    await git(root, "fetch", local, "main");
    await git(root, "reset", "--soft", "FETCH_HEAD");
    await commit(root, "parent.txt", "parent\n");
    const hostHead = await git(local, "rev-parse", "HEAD");
    await rm(path.join(remote, ".git"), { recursive: true });
    await rm(path.join(remote, "kept.txt"));
    await write(remote, "run.txt", "from run\n");

    await expect(prepared.restoreWorkspace()).rejects.toThrow("not a git repository");

    expect(await git(local, "rev-parse", "HEAD")).toBe(hostHead);
    expect(await read("kept.txt")).toBe("untracked\n");
    await expect(read("run.txt")).rejects.toThrow("ENOENT");
  }, 60_000);

  it.each([
    ["empty", async (gitDir: string) => void (await mkdir(gitDir, { recursive: true }))],
    ["without HEAD", async (gitDir: string) => {
      await git(root, "init", path.dirname(gitDir));
      await rm(path.join(gitDir, "HEAD"));
    }],
  ])("SSH: upload leaves the enclosing checkout alone when .git is %s", async (_name, breakGitDir) => {
    const parent = path.join(root, "parent");
    await mkdir(parent);
    await git(parent, "init", "-b", "main");
    await commit(parent, "host.txt", "parent\n");
    const parentHead = await git(parent, "rev-parse", "HEAD");
    const remoteDir = path.join(parent, "ws");
    await breakGitDir(path.join(remoteDir, ".git"));

    await prepareWorkspaceForSshExecution({ spec: await fakeSsh(remoteDir), localDir: local });

    expect(await git(parent, "rev-parse", "HEAD")).toBe(parentHead);
    expect(await readFile(path.join(parent, "host.txt"), "utf8")).toBe("parent\n");
    expect(await git(remoteDir, "rev-parse", "--show-toplevel")).toBe(await realpath(remoteDir));
    expect(await git(remoteDir, "rev-parse", "HEAD")).toBe(await git(local, "rev-parse", "HEAD"));
  }, 60_000);

  for (const [transport, prepare] of [["SSH", prepareSsh], ["sandbox", prepareSandbox]] as const) {
    it.each([
      ["has an unborn HEAD", async (remote: string) => void (await git(remote, "symbolic-ref", "HEAD", "refs/heads/unborn"))],
      ["lost its object files", async (remote: string) => {
        await rm(path.join(remote, ".git", "objects"), { recursive: true });
        await mkdir(path.join(remote, ".git", "objects"));
      }],
      ["was re-initialised", async (remote: string) => {
        await rm(path.join(remote, ".git"), { recursive: true });
        await git(remote, "init", "-b", "main");
      }],
    ])(`${transport}: returns the run files and deletes nothing when the remote repository %s`, async (_name, damage) => {
      await mkdir(path.join(local, "d"));
      await write(local, "d/kept.txt", "untracked\n");
      const { prepared, remote } = await prepare();
      await damage(remote);
      await rm(path.join(remote, "d"), { recursive: true });
      await write(remote, "run.txt", "from run\n");

      const message = await prepared.restoreWorkspace().then(() => "", String);

      expect(message).toContain("not deleted on the host");
      expect(message).toContain("d/kept.txt");
      expect(await read("d/kept.txt")).toBe("untracked\n");
      expect(await read("run.txt")).toBe("from run\n");
    }, 60_000);
  }

  it("SSH: keeps the export error when the file sync then fails too", async () => {
    const { prepared, remote } = await prepareSsh();
    await git(remote, "symbolic-ref", "HEAD", "refs/heads/unborn");
    // A fake `tar` that fails, so the file sync after the export throws as well.
    await writeFile(path.join(root, "tar"), "#!/bin/sh\necho tar broke >&2\nexit 2\n");
    await chmod(path.join(root, "tar"), 0o755);

    const message = await prepared.restoreWorkspace().then(() => "", String);

    expect(message).toContain("tar broke");
    expect(message).toContain("Git history was also not restored:");
    expect(message).toContain("HEAD: not a valid SHA1");
  }, 60_000);

  it.each(["SSH", "sandbox"])("%s: saves and logs a host file that a run directory replaces", async (transport) => {
    await mkdir(path.join(local, "d"));
    await write(local, "d/child.txt", "base\n");
    const lines: string[] = [];
    // The sink is given at prepare time only, as codex-local, pi-local and opencode-local do.
    const sink = (line: string) => void lines.push(line);
    const { prepared, remote } = await (transport === "SSH" ? prepareSsh(sink) : prepareSandbox(sink));
    await write(remote, "d/child.txt", "from run\n");
    await rm(path.join(local, "d"), { recursive: true });
    await write(local, "d", "host file\n");

    await prepared.restoreWorkspace();

    expect(await read("d/child.txt")).toBe("from run\n");
    const log = lines.join("");
    expect(log).toContain("replaced host changes to: d");
    const dir = log.split("The host copies are saved in ")[1]!.split("\n")[0]!;
    expect(await readFile(path.join(dir, "d"), "utf8")).toBe("host file\n");
  }, 60_000);

  it.each(["SSH", "sandbox"])("%s: rejects when run files are left out, with no history error", async (transport) => {
    await mkdir(path.join(local, "d"));
    await write(local, "d/child.txt", "base\n");
    const { prepared, remote } = await (transport === "SSH" ? prepareSsh() : prepareSandbox());
    await write(remote, "d/child.txt", "from run\n");
    await write(remote, "run.txt", "from run\n");
    await rm(path.join(local, "d"), { recursive: true });
    await write(local, "d", "host file\n");
    // A file where the backup directory goes makes the copy fail.
    await mkdir(path.join(local, ".git", "paperclip"), { recursive: true });
    await write(local, ".git/paperclip/overwritten", "");

    const message = await prepared.restoreWorkspace().then(() => "", String);

    expect(message).toContain("restore is incomplete");
    expect(message).toContain("could not be saved first: d");
    expect(message).toContain(remote);
    expect(await read("d")).toBe("host file\n");
    expect(await read("run.txt")).toBe("from run\n");
  }, 60_000);

  it("sandbox: brings back run commits and edits after the host amended and pruned the base commit", async () => {
    const { prepared, remote } = await prepareSandbox();
    const base = await git(local, "rev-parse", "HEAD");
    await commit(remote, "run.txt", "from run\n");
    const runHead = await git(remote, "rev-parse", "HEAD");
    await git(local, "commit", "--amend", "-m", "amended");
    await prune();
    await expect(git(local, "cat-file", "-e", base)).rejects.toThrow();

    const ref = `refs/paperclip/git-sync/conflict/${runHead}`;
    await expect(prepared.restoreWorkspace()).rejects.toThrow(ref);

    expect(await read("run.txt")).toBe("from run\n");
    expect(await git(local, "rev-parse", ref)).toBe(runHead);
  }, 60_000);

  it("sandbox: fetches a lost base commit and parent from origin", async () => {
    await commit(local, "host.txt", "v2\n");
    const { prepared, remote } = await prepareSandbox();
    await commit(remote, "run.txt", "from run\n");
    const origin = path.join(root, "origin.git");
    await git(root, "clone", "--bare", local, origin);
    await git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    await git(local, "remote", "add", "origin", origin);
    const runHead = await git(remote, "rev-parse", "HEAD");
    await git(local, "reset", "--hard", "HEAD~2");
    await prune();
    const hostHead = await git(local, "rev-parse", "HEAD");

    // The host reset the base away, so the commits are kept, not fast-forwarded onto its HEAD.
    const ref = `refs/paperclip/git-sync/conflict/${runHead}`;
    await expect(prepared.restoreWorkspace()).rejects.toThrow(ref);

    expect(await read("run.txt")).toBe("from run\n");
    expect(await git(local, "rev-parse", "HEAD")).toBe(hostHead);
    // Walking the whole history proves the base and its parent came back from origin.
    expect(await git(local, "log", "--pretty=%s", ref)).toContain("run.txt from run");
  }, 60_000);

  it("sandbox: a run with no commits leaves an amended host HEAD alone without reporting an error", async () => {
    const { prepared, remote } = await prepareSandbox();
    await write(remote, "run.txt", "from run\n");
    await write(local, "host.txt", "v2\n");
    await git(local, "commit", "-a", "--amend", "-m", "amended");
    const hostHead = await git(local, "rev-parse", "HEAD");

    await prepared.restoreWorkspace();

    expect(await git(local, "rev-parse", "HEAD")).toBe(hostHead);
    expect(await read("host.txt")).toBe("v2\n");
    expect(await read("run.txt")).toBe("from run\n");
  }, 60_000);

  it("sandbox: keeps the files and commits when the run rewrote the base and the host pruned it", async () => {
    const { prepared, remote } = await prepareSandbox();
    const base = await git(local, "rev-parse", "HEAD");
    await write(remote, "run.txt", "from run\n");
    await git(remote, "add", "run.txt");
    await git(remote, "commit", "--amend", "-m", "run rewrote the base");
    const runHead = await git(remote, "rev-parse", "HEAD");
    await git(local, "commit", "--amend", "-m", "amended");
    await prune();
    await expect(git(local, "cat-file", "-e", base)).rejects.toThrow();

    const ref = `refs/paperclip/git-sync/conflict/${runHead}`;
    await expect(prepared.restoreWorkspace()).rejects.toThrow(ref);

    expect(await read("run.txt")).toBe("from run\n");
    expect(await git(local, "rev-parse", ref)).toBe(runHead);
  }, 60_000);

  for (const [name, prepare] of [["SSH", prepareSsh], ["sandbox", prepareSandbox]] as const) {
    it(`${name}: saves uncommitted and untracked host content before the run files replace it`, async () => {
      const { prepared, remote } = await prepare();
      await commit(remote, "host.txt", "from run\n");
      await commit(remote, "new.txt", "from run\n");
      await write(local, "host.txt", "v2\n");
      await git(local, "commit", "-a", "--amend", "-m", "amended");
      await write(local, "host.txt", "uncommitted\n");
      await write(local, "new.txt", "untracked\n");

      const message = await prepared.restoreWorkspace().then(() => "", String);

      expect(message).toContain("replaced host changes to: host.txt, new.txt");
      const dir = message.split("The host copies are saved in ")[1]!.trim();
      expect(await readFile(path.join(dir, "host.txt"), "utf8")).toBe("uncommitted\n");
      expect(await readFile(path.join(dir, "new.txt"), "utf8")).toBe("untracked\n");
      expect(await read("host.txt")).toBe("from run\n");
      expect(await read("new.txt")).toBe("from run\n");
    }, 60_000);

    it(`${name}: restores the other files when a host copy cannot be saved`, async () => {
      const { prepared, remote } = await prepare();
      await mkdir(path.join(remote, "d"));
      await commit(remote, "d/child.txt", "from run\n");
      await commit(remote, "host.txt", "from run\n");
      await commit(remote, "new.txt", "from run\n");
      const runHead = await git(remote, "rev-parse", "HEAD");
      await git(local, "commit", "--amend", "-m", "amended");
      await write(local, "d", "untracked\n");
      await write(local, "host.txt", "uncommitted\n");
      // A file where the backup directory goes makes every copy fail.
      await mkdir(path.join(local, ".git", "paperclip"), { recursive: true });
      await write(local, ".git/paperclip/overwritten", "");
      const [expired, recent] = await Promise.all(
        [8, 6].map(async (days) => {
          const dir = await mkdtemp(path.join(os.tmpdir(), "paperclip-unrestored-"));
          const then = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
          await utimes(dir, then, then);
          return dir;
        }),
      );

      const message = await prepared.restoreWorkspace().then(() => "", String);

      // Keeping a new copy drops the expired ones only.
      await expect(stat(expired!)).rejects.toThrow();
      expect((await stat(recent!)).isDirectory()).toBe(true);
      await rm(recent!, { recursive: true, force: true });
      expect(message).toContain(`refs/paperclip/git-sync/conflict/${runHead}`);
      expect(message).toContain("could not be saved first: d, host.txt");
      expect(await read("d")).toBe("untracked\n");
      expect(await read("host.txt")).toBe("uncommitted\n");
      expect(await read("new.txt")).toBe("from run\n");
      // The run's versions of the skipped paths outlive the restore.
      const runCopy = message.split("The run's files are in ")[1]!.split(" until this host restarts")[0]!;
      expect(await readFile(path.join(runCopy, "host.txt"), "utf8")).toBe("from run\n");
      expect(await readFile(path.join(runCopy, "d/child.txt"), "utf8")).toBe("from run\n");
      await rm(path.dirname(runCopy), { recursive: true, force: true });
    }, 60_000);

    it(`${name}: names a host-deleted file that the run's change brings back`, async () => {
      const { prepared, remote } = await prepare();
      await commit(remote, "host.txt", "from run\n");
      await git(local, "commit", "--amend", "-m", "amended");
      await rm(path.join(local, "host.txt"));

      await expect(prepared.restoreWorkspace()).rejects.toThrow("brought back paths the host had deleted: host.txt");

      expect(await read("host.txt")).toBe("from run\n");
    }, 60_000);

    it(`${name}: still logs the saved host copies when a later file copy fails`, async () => {
      const lines: string[] = [];
      const { prepared, remote } = await prepare((line) => void lines.push(line));
      await mkdir(path.join(remote, "locked"));
      await commit(remote, "host.txt", "from run\n");
      await commit(remote, "locked/new.txt", "from run\n");
      const runHead = await git(remote, "rev-parse", "HEAD");
      await git(local, "commit", "--amend", "-m", "amended");
      await write(local, "host.txt", "uncommitted\n");
      // The run's new file cannot be written into a read-only host directory.
      await mkdir(path.join(local, "locked"), { mode: 0o500 });

      const message = await prepared.restoreWorkspace().then(() => "", String);

      expect(message).toContain("EACCES");
      expect(message).toContain(`refs/paperclip/git-sync/conflict/${runHead}`);
      const dir = lines.join("").split("The host copies are saved in ")[1]!.split("\n")[0]!;
      expect(await readFile(path.join(dir, "host.txt"), "utf8")).toBe("uncommitted\n");
    }, 60_000);

    for (const [change, rewrite, hostFile] of [
      ["amended the base commit", async () => {
        await write(local, "host.txt", "v2\n");
        await git(local, "commit", "-a", "--amend", "-m", "amended");
      }, "v2\n"],
      ["switched to a diverged branch", async () => {
        await git(local, "checkout", "-b", "release", "HEAD~1");
        await commit(local, "host.txt", "v2\n");
      }, "v2\n"],
      // Without the base check this one is a fast-forward, which brings the removed commit back.
      ["reset to an earlier commit", async () => {
        await git(local, "reset", "--hard", "HEAD~1");
      }, "v0\n"],
    ] as const) {
      it(`${name}: after the host ${change}, returns the files without merging the run commits`, async () => {
        const { prepared, remote } = await prepare();
        await commit(remote, "run.txt", "from run\n");
        const runHead = await git(remote, "rev-parse", "HEAD");
        await rewrite();
        const hostHead = await git(local, "rev-parse", "HEAD");

        const ref = `refs/paperclip/git-sync/conflict/${runHead}`;
        await expect(prepared.restoreWorkspace()).rejects.toThrow(ref);

        expect(await git(local, "rev-parse", "HEAD")).toBe(hostHead);
        expect(await git(local, "rev-parse", ref)).toBe(runHead);
        expect(await read("host.txt")).toBe(hostFile);
        expect(await read("run.txt")).toBe("from run\n");
      }, 60_000);
    }

    it(`${name}: keeps the run commits under a named ref when they conflict with the host`, async () => {
      const { prepared, remote } = await prepare();
      await commit(remote, "host.txt", "from run\n");
      const runHead = await git(remote, "rev-parse", "HEAD");
      await write(local, "host.txt", "v2\n");
      await git(local, "commit", "-a", "-m", "host change");
      const hostHead = await git(local, "rev-parse", "HEAD");

      const ref = `refs/paperclip/git-sync/conflict/${runHead}`;
      await expect(prepared.restoreWorkspace()).rejects.toThrow(ref);

      expect(await git(local, "rev-parse", ref)).toBe(runHead);
      expect(await git(local, "rev-parse", "HEAD")).toBe(hostHead);
      expect(await read("host.txt")).toBe("v2\n");
    }, 60_000);
  }

  for (const [step, fail] of [
    ["index reset", async () => write(local, ".git/index.lock", "")],
    ["asset restore", async () => undefined],
  ] as const) {
    it(`sandbox: still reports the history error when the ${step} fails`, async () => {
      const { prepared, remote } = await prepareSandbox(undefined, step === "asset restore"
        ? [{ key: "asset", localDir: path.join(root, "asset"), restore: async () => { throw new Error("asset boom"); } }]
        : undefined);
      await commit(remote, "run.txt", "from run\n");
      const runHead = await git(remote, "rev-parse", "HEAD");
      await git(local, "commit", "--amend", "-m", "amended");
      await fail();

      const message = await prepared.restoreWorkspace().then(() => "", String);

      expect(message).toContain(`refs/paperclip/git-sync/conflict/${runHead}`);
      expect(message).toContain(step === "asset restore" ? "asset boom" : "index.lock");
    }, 60_000);
  }

  it("sandbox: still reports the merge failure when the run commits cannot be kept", async () => {
    const { prepared, remote } = await prepareSandbox();
    await commit(remote, "host.txt", "from run\n");
    const runHead = await git(remote, "rev-parse", "HEAD");
    await commit(local, "host.txt", "v2\n");
    // A ref at the parent path makes the kept-ref write fail.
    await git(local, "update-ref", "refs/paperclip/git-sync/conflict", "HEAD");

    const error = await prepared.restoreWorkspace().then(() => "", String);

    expect(error).toContain("merge-tree --write-tree");
    const keptRef = error.match(/are kept at (refs\/paperclip\/git-sync\/imported\/.+)\./)?.[1] ?? "";
    expect(await git(local, "rev-parse", keptRef)).toBe(runHead);
  }, 60_000);

  it("sandbox: still returns the file edits when the history cannot be imported, then reports it", async () => {
    await commit(local, "host.txt", "v2\n");
    const { prepared, remote } = await prepareSandbox();
    await commit(remote, "run.txt", "from run\n");
    // Drop two unpushed commits, so the base commit's parent is gone too.
    await git(local, "reset", "--hard", "HEAD~2");
    await prune();
    const hostHead = await git(local, "rev-parse", "HEAD");

    await expect(prepared.restoreWorkspace()).rejects.toThrow(/did not send all necessary objects|prerequisite/);

    expect(await read("run.txt")).toBe("from run\n");
    expect(await git(local, "rev-parse", "HEAD")).toBe(hostHead);
  }, 60_000);
});
