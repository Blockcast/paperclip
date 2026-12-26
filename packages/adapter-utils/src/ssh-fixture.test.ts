import { execFile } from "node:child_process";
import { promises as fsPromises, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  buildSshSpawnTarget,
  buildSshEnvLabFixtureConfig,
  getSshEnvLabSupport,
  prepareWorkspaceForSshExecution,
  readSshEnvLabFixtureStatus,
  restoreWorkspaceFromSshExecution,
  runSshCommand,
  syncDirectoryFromSsh,
  syncDirectoryToSsh,
  startSshEnvLabFixture,
  stopSshEnvLabFixture,
  WorkspaceImportConflictError,
} from "./ssh.js";
import { captureDirectorySnapshot } from "./workspace-restore-merge.js";
import { prepareRemoteManagedRuntime } from "./remote-managed-runtime.js";

const SSH_FIXTURE_TEST_TIMEOUT_MS = 30_000;

// The SSH wrapper is `sh -c '<fixed script>'`; the caller's script travels as
// base64 in the fixed script's `e=` assignment, behind the nvm/profile prelude.
function decodeRemoteScript(remoteCmd: string): string {
  return Buffer.from(remoteCmd.match(/(?:^|[\s;'])e=([A-Za-z0-9+/=]+)/)![1]!, "base64").toString();
}
let sshEnvLabUnsupportedReason: string | null = null;

async function git(cwd: string, args: string[]): Promise<string> {
  return await new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], (error, stdout, stderr) => {
      if (error) {
        reject(new Error((stderr || stdout || error.message).trim()));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

async function startSshEnvLabFixtureOrSkip(statePath: string, label: string) {
  // A skip counts as a pass, so in CI a broken sshd has to fail (BLO-67679).
  if (process.env.CI) return await startSshEnvLabFixture({ statePath });

  if (sshEnvLabUnsupportedReason) {
    console.warn(`Skipping ${label}: ${sshEnvLabUnsupportedReason}`);
    return null;
  }

  const support = await getSshEnvLabSupport();
  if (!support.supported) {
    sshEnvLabUnsupportedReason = support.reason ?? "unsupported environment";
    console.warn(`Skipping ${label}: ${sshEnvLabUnsupportedReason}`);
    return null;
  }

  try {
    return await startSshEnvLabFixture({ statePath });
  } catch (error) {
    sshEnvLabUnsupportedReason = error instanceof Error ? error.message : String(error);
    console.warn(`Skipping ${label}: ${sshEnvLabUnsupportedReason}`);
    return null;
  }
}

interface ParsedProgressLine {
  raw: string;
  percent: number | null;
  doneMb: number | null;
  totalMb: number | null;
}

function parseProgressLine(line: string): ParsedProgressLine {
  const trimmed = line.trimEnd();
  const percentMatch = trimmed.match(/:\s*(\d+)%\s*\(([\d.]+)\/([\d.]+) MB\)$/);
  if (percentMatch) {
    return {
      raw: trimmed,
      percent: Number.parseInt(percentMatch[1]!, 10),
      doneMb: Number.parseFloat(percentMatch[2]!),
      totalMb: Number.parseFloat(percentMatch[3]!),
    };
  }
  const mbMatch = trimmed.match(/:\s*([\d.]+) MB$/);
  if (mbMatch) {
    return { raw: trimmed, percent: null, doneMb: Number.parseFloat(mbMatch[1]!), totalMb: null };
  }
  return { raw: trimmed, percent: null, doneMb: null, totalMb: null };
}

describe("ssh env-lab fixture", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      // sshd is detached: it outlives the run unless stopped before its state file is removed.
      await stopSshEnvLabFixture(path.join(dir, "state.json"));
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  // Fake sshd/ssh, so these run where there is no real sshd.
  async function fakeSshDir(sshScript: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fake-"));
    cleanupDirs.push(dir);
    await writeFile(path.join(dir, "sshd"), '#!/bin/sh\n# Stays as sh so ps shows the config path.\nwhile :; do sleep 1; done\n', { mode: 0o755 });
    await writeFile(path.join(dir, "ssh"), `#!/bin/sh\n${sshScript}\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
    vi.stubEnv("PAPERCLIP_ENABLE_DARWIN_SSH_ENV_LAB", "1");
    onTestFinished(() => void vi.unstubAllEnvs());
    return dir;
  }

  it.skipIf(process.platform === "win32")("starts over keys and a lock left by an interrupted start", async () => {
    const dir = await fakeSshDir("exit 0");
    await writeFile(path.join(dir, "client_key"), "stale");
    await writeFile(path.join(dir, "host_key"), "stale");
    // Above any Linux or macOS PID limit, so never a live owner.
    await symlink("999999999", `${dir}.lock`);

    const started = await startSshEnvLabFixture({ statePath: path.join(dir, "state.json") });

    expect(await readFile(started.clientPrivateKeyPath, "utf8")).toContain("PRIVATE KEY");
    expect(await readFile(started.hostPrivateKeyPath, "utf8")).toContain("PRIVATE KEY");
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it.skipIf(process.platform === "win32")("refuses a second start while the first is still starting", async () => {
    const dir = await fakeSshDir('test -e "$(dirname "$0")/ready" || { : > "$(dirname "$0")/probed"; exit 1; }');
    const statePath = path.join(dir, "state.json");

    const first = startSshEnvLabFixture({ statePath });
    await vi.waitFor(() => readFile(path.join(dir, "probed")), { timeout: 8_000 });
    const clientKey = await readFile(path.join(dir, "client_key"), "utf8");

    await expect(startSshEnvLabFixture({ statePath })).rejects.toThrow("already being started");
    expect(await readFile(path.join(dir, "client_key"), "utf8")).toBe(clientKey);

    await writeFile(path.join(dir, "ready"), "");
    const started = await first;
    await expect(readdir(path.dirname(dir))).resolves.not.toContain(`${path.basename(dir)}.lock`);
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it.skipIf(process.platform === "win32")("leaves a lock that replaced its own during the start", async () => {
    const dir = await fakeSshDir('test -e "$(dirname "$0")/ready" || { : > "$(dirname "$0")/probed"; exit 1; }');
    onTestFinished(() => rm(`${dir}.lock`, { force: true }));

    const first = startSshEnvLabFixture({ statePath: path.join(dir, "state.json") });
    await vi.waitFor(() => readFile(path.join(dir, "probed")), { timeout: 8_000 });
    // A person removes the lock and another process's start takes it.
    await rm(`${dir}.lock`);
    await symlink("999999999", `${dir}.lock`);
    await writeFile(path.join(dir, "ready"), "");
    await first;

    expect(await readlink(`${dir}.lock`)).toBe("999999999");
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it.skipIf(process.platform === "win32")("returns a running fixture to concurrent starts", async () => {
    const dir = await fakeSshDir("exit 0");
    const statePath = path.join(dir, "state.json");
    const started = await startSshEnvLabFixture({ statePath });

    const again = await Promise.all([startSshEnvLabFixture({ statePath }), startSshEnvLabFixture({ statePath })]);

    expect(again.map((state) => state.pid)).toEqual([started.pid, started.pid]);
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it.skipIf(process.platform === "win32")("leaves a dead owner's lock alone while another start reclaims it", async () => {
    const dir = await fakeSshDir("exit 0");
    await symlink("999999999", `${dir}.lock`);
    await symlink(String(process.pid), `${dir}.lock.reclaim`);
    onTestFinished(() => Promise.all([rm(`${dir}.lock`, { force: true }), rm(`${dir}.lock.reclaim`, { force: true })]).then(() => {}));

    await expect(startSshEnvLabFixture({ statePath: path.join(dir, "state.json") })).rejects.toThrow("already being started");
    expect(await readlink(`${dir}.lock`)).toBe("999999999");
  });

  it.skipIf(process.platform === "win32")("treats a lock owner it may not signal as alive", async () => {
    const dir = await fakeSshDir("exit 0");
    await symlink("999999999", `${dir}.lock`);
    onTestFinished(() => rm(`${dir}.lock`, { force: true }));
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    onTestFinished(() => kill.mockRestore());

    await expect(startSshEnvLabFixture({ statePath: path.join(dir, "state.json") })).rejects.toThrow("already being started");
    expect(await readlink(`${dir}.lock`)).toBe("999999999");
  });

  it.skipIf(process.platform === "win32")("leaves a lock another start took after the dead owner was read", async () => {
    const dir = await fakeSshDir("exit 0");
    await symlink("999999999", `${dir}.lock`);
    onTestFinished(() => rm(`${dir}.lock`, { force: true }));
    // The old owner releases and exits, and a third start links the lock, between the read and the removal.
    const kill = vi.spyOn(process, "kill").mockImplementationOnce(() => {
      unlinkSync(`${dir}.lock`);
      symlinkSync(String(process.pid), `${dir}.lock`);
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
    onTestFinished(() => kill.mockRestore());

    await expect(startSshEnvLabFixture({ statePath: path.join(dir, "state.json") })).rejects.toThrow("already being started");
    expect(await readlink(`${dir}.lock`)).toBe(String(process.pid));
  });

  it.skipIf(process.platform === "win32")("leaves a reclaim link that replaced its own", async () => {
    const dir = await fakeSshDir("exit 0");
    await symlink("999999999", `${dir}.lock`);
    onTestFinished(() => Promise.all([rm(`${dir}.lock`, { force: true }), rm(`${dir}.lock.reclaim`, { force: true })]).then(() => {}));
    // A person removes the held link and another process's start takes it.
    const kill = vi.spyOn(process, "kill").mockImplementationOnce(() => {
      unlinkSync(`${dir}.lock.reclaim`);
      symlinkSync("999999999", `${dir}.lock.reclaim`);
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
    onTestFinished(() => kill.mockRestore());

    await startSshEnvLabFixture({ statePath: path.join(dir, "state.json") });

    expect(await readlink(`${dir}.lock.reclaim`)).toBe("999999999");
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it.skipIf(process.platform === "win32")("warns when it cannot read its reclaim link", async () => {
    const dir = await fakeSshDir("exit 0");
    await symlink("999999999", `${dir}.lock`);
    onTestFinished(() => Promise.all([rm(`${dir}.lock`, { force: true }), rm(`${dir}.lock.reclaim`, { force: true })]).then(() => {}));
    // A regular file in the link's place makes readlink fail with EINVAL.
    const kill = vi.spyOn(process, "kill").mockImplementationOnce(() => {
      unlinkSync(`${dir}.lock.reclaim`);
      writeFileSync(`${dir}.lock.reclaim`, "");
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      kill.mockRestore();
      warn.mockRestore();
    });

    await startSshEnvLabFixture({ statePath: path.join(dir, "state.json") });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${dir}.lock.reclaim`));
    await expect(readFile(`${dir}.lock.reclaim`, "utf8")).resolves.toBe("");
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it("starts an isolated sshd fixture and executes commands through it", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");

    const started = await startSshEnvLabFixtureOrSkip(statePath, "SSH env-lab fixture test");
    if (!started) return;
    const config = await buildSshEnvLabFixtureConfig(started);
    const quotedWorkspace = JSON.stringify(started.workspaceDir);
    const result = await runSshCommand(
      config,
      `cd ${quotedWorkspace} && pwd`,
    );

    expect(result.stdout.trim()).toBe(started.workspaceDir);
    const status = await readSshEnvLabFixtureStatus(statePath);
    expect(status.running).toBe(true);

    await stopSshEnvLabFixture(statePath);

    const stopped = await readSshEnvLabFixtureStatus(statePath);
    expect(stopped.running).toBe(false);
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  // A stand-in `ssh` runs the remote script locally, so this runs where there is no sshd, as in CI.
  it.skipIf(process.platform === "win32")("keeps relative symlink targets through an SSH restore (BLO-67671)", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const localDir = path.join(rootDir, "local");
    const remoteDir = path.join(rootDir, "remote");
    await mkdir(localDir);
    await mkdir(path.join(remoteDir, "sub"), { recursive: true });
    await writeFile(path.join(localDir, "file"), "hi\n");
    await symlink("file", path.join(localDir, "untouched"));
    const baselineSnapshot = await captureDirectorySnapshot(localDir, { exclude: [] });
    await writeFile(path.join(remoteDir, "file"), "hi\n");
    await symlink("file", path.join(remoteDir, "untouched"));
    await symlink("../file", path.join(remoteDir, "sub", "added"));
    await writeFile(path.join(rootDir, "ssh"), '#!/bin/sh\nfor script; do :; done\nexec sh -c "$script"\n', { mode: 0o755 });
    vi.stubEnv("PATH", `${rootDir}${path.delimiter}${process.env.PATH}`);
    const spec = {
      host: "stand-in",
      port: 22,
      username: "u",
      remoteCwd: remoteDir,
      remoteWorkspacePath: remoteDir,
      privateKey: null,
      knownHosts: null,
      strictHostKeyChecking: false,
    };

    try {
      await restoreWorkspaceFromSshExecution({ spec, localDir, baselineSnapshot });
      expect(await readlink(path.join(localDir, "untouched"))).toBe("file");
      expect(await readlink(path.join(localDir, "sub", "added"))).toBe("../file");

      // Without a baseline the restore copies straight over the local folder.
      await restoreWorkspaceFromSshExecution({ spec, localDir });
      expect(await readlink(path.join(localDir, "untouched"))).toBe("file");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("forwards stdin to remote SSH commands", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");

    const started = await startSshEnvLabFixtureOrSkip(statePath, "SSH stdin forwarding test");
    if (!started) return;
    const config = await buildSshEnvLabFixtureConfig(started);
    const remotePath = path.posix.join(started.workspaceDir, "stdin-forwarded.txt");

    await runSshCommand(
      config,
      `cat > ${JSON.stringify(remotePath)}`,
      {
        stdin: "hello over ssh stdin\n",
        timeoutMs: 30_000,
        maxBuffer: 256 * 1024,
      },
    );

    const result = await runSshCommand(
      config,
      `cat ${JSON.stringify(remotePath)}`,
      { timeoutMs: 30_000, maxBuffer: 256 * 1024 },
    );

    expect(result.stdout).toBe("hello over ssh stdin\n");
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it("does not treat an unrelated reused pid as the running fixture", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");

    const started = await startSshEnvLabFixtureOrSkip(statePath, "SSH env-lab fixture test");
    if (!started) return;
    await stopSshEnvLabFixture(statePath);
    await mkdir(path.dirname(statePath), { recursive: true });

    await writeFile(
      statePath,
      JSON.stringify({ ...started, pid: process.pid }, null, 2),
      { mode: 0o600 },
    );

    const staleStatus = await readSshEnvLabFixtureStatus(statePath);
    expect(staleStatus.running).toBe(false);

    const restarted = await startSshEnvLabFixtureOrSkip(statePath, "SSH env-lab fixture restart test");
    if (!restarted) return;
    expect(restarted.pid).not.toBe(process.pid);

    await stopSshEnvLabFixture(statePath);
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it("uploads the branch under its own name when a tag shares it (BLO-66721)", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");
    const localDir = path.join(rootDir, "local");
    await mkdir(localDir);
    await git(localDir, ["init", "-b", "main"]);
    await git(localDir, ["-c", "user.name=t", "-c", "user.email=t@t.dev", "commit", "--allow-empty", "-m", "base"]);
    await git(localDir, ["tag", "main"]);

    const started = await startSshEnvLabFixtureOrSkip(statePath, "SSH same-named tag test");
    if (!started) return;
    const config = await buildSshEnvLabFixtureConfig(started);
    const spec = { ...config, remoteCwd: started.workspaceDir } as const;

    await prepareWorkspaceForSshExecution({ spec, localDir });

    const result = await runSshCommand(config, `git -C ${JSON.stringify(started.workspaceDir)} branch --show-current`);
    expect(result.stdout.trim()).toBe("main");

    // A HEAD outside refs/heads still uploads with its history, detached.
    await git(localDir, ["update-ref", "refs/remotes/origin/main", "refs/heads/main"]);
    await git(localDir, ["symbolic-ref", "HEAD", "refs/remotes/origin/main"]);
    await prepareWorkspaceForSshExecution({ spec, localDir });
    const detached = await runSshCommand(
      config,
      `git -C ${JSON.stringify(started.workspaceDir)} rev-parse --symbolic-full-name HEAD && git -C ${JSON.stringify(started.workspaceDir)} log -1 --format=%s`,
    );
    expect(detached.stdout.trim()).toBe("HEAD\nbase");
    await stopSshEnvLabFixture(statePath);
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  // Root can unlink inside a read-only directory, so it cannot show the leak.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "removes the restore's temporary copy when copying into it fails partway (BLO-66721)",
    async () => {
      const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
      cleanupDirs.push(rootDir);
      const statePath = path.join(rootDir, "state.json");
      const localDir = path.join(rootDir, "local");
      const tmpDir = path.join(rootDir, "tmp");
      await mkdir(localDir);
      await mkdir(tmpDir);

      const started = await startSshEnvLabFixtureOrSkip(statePath, "SSH staging cleanup test");
      if (!started) return;
      const config = await buildSshEnvLabFixtureConfig(started);
      const spec = { ...config, remoteCwd: started.workspaceDir } as const;
      const remoteDir = JSON.stringify(started.workspaceDir);
      const baselineSnapshot = await captureDirectorySnapshot(localDir, { exclude: [] });
      await runSshCommand(
        config,
        `cd ${remoteDir} && mkdir locked d && echo hi > locked/file && chmod 555 locked`,
      );
      // Copy `d` for real, then fail it: every other entry has settled by the time the copy rejects.
      const copy = fsPromises.cp;
      const failingCopy = vi.spyOn(fsPromises, "cp").mockImplementation(async (source, target, options) => {
        await copy(source, target, options);
        if (path.basename(String(source)) === "d") throw new Error("copy failed partway");
      });

      const originalTmpDir = process.env.TMPDIR;
      process.env.TMPDIR = tmpDir;
      try {
        await expect(restoreWorkspaceFromSshExecution({ spec, localDir, baselineSnapshot })).rejects.toThrow("copy failed partway");
        expect(await readdir(tmpDir)).toEqual([]);
      } finally {
        failingCopy.mockRestore();
        if (originalTmpDir === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = originalTmpDir;
        await runSshCommand(config, `chmod u+w ${remoteDir}/locked`);
        await stopSshEnvLabFixture(statePath);
      }
    },
    SSH_FIXTURE_TEST_TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32")(
    "restores a workspace that holds a FIFO, leaving the FIFO out (BLO-67226)",
    async () => {
      const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
      cleanupDirs.push(rootDir);
      const statePath = path.join(rootDir, "state.json");
      const localDir = path.join(rootDir, "local");
      await mkdir(localDir);

      const started = await startSshEnvLabFixtureOrSkip(statePath, "SSH restore FIFO test");
      if (!started) return;
      const config = await buildSshEnvLabFixtureConfig(started);
      const spec = { ...config, remoteCwd: started.workspaceDir } as const;
      const baselineSnapshot = await captureDirectorySnapshot(localDir, { exclude: [] });
      await runSshCommand(
        config,
        `cd ${JSON.stringify(started.workspaceDir)} && mkdir sub && echo hi > sub/file && mkfifo sub/pipe`,
      );

      await restoreWorkspaceFromSshExecution({ spec, localDir, baselineSnapshot });

      expect(await readFile(path.join(localDir, "sub", "file"), "utf8")).toBe("hi\n");
      expect(await readdir(path.join(localDir, "sub"))).toEqual(["file"]);
      await stopSshEnvLabFixture(statePath);
    },
    SSH_FIXTURE_TEST_TIMEOUT_MS,
  );

  it("rejects invalid environment variable keys when constructing SSH spawn targets", async () => {
    await expect(
      buildSshSpawnTarget({
        spec: {
          host: "ssh.example.test",
          port: 22,
          username: "ssh-user",
          remoteCwd: "/srv/paperclip/workspace",
          remoteWorkspacePath: "/srv/paperclip/workspace",
          privateKey: null,
          knownHosts: null,
          strictHostKeyChecking: true,
        },
        command: "env",
        args: [],
        env: {
          "BAD KEY": "value",
        },
      }),
    ).rejects.toThrow("Invalid SSH environment variable key: BAD KEY");
  });

  it("merges pod-injected PATH with host PATH instead of clobbering it", async () => {
    // Regression: pod env had `PATH=/paperclip/bin:/usr/local/bin:...` and was
    // passed to `env PATH=… cmd`, overriding the login-shell PATH that had just
    // been sourced from .profile / .bash_profile / nvm.sh. Result: host-only
    // CLIs (claude, codex, opencode at ~/.nvm/versions/node/*/bin) were
    // unreachable and the spawn died with exit 127. Fix preserves $PATH.
    const target = await buildSshSpawnTarget({
      spec: {
        host: "ssh.example.test",
        port: 22,
        username: "ssh-user",
        remoteCwd: "/srv/paperclip/workspace",
        remoteWorkspacePath: "/srv/paperclip/workspace",
        privateKey: null,
        knownHosts: null,
        strictHostKeyChecking: false,
      },
      command: "claude",
      args: ["--version"],
      env: {
        PATH: "/paperclip/bin:/usr/local/bin",
        FOO: "bar",
      },
    });

    // Last arg is `sh -c '<fixed wrapper>'`; the caller's script rides inside it
    // as base64 (after the nvm/profile prelude), so decode it before asserting.
    const remoteCmd = target.args[target.args.length - 1];
    const remoteScript = decodeRemoteScript(remoteCmd!);

    // The pod-injected PATH value appears as a literal substring (no singles
    // in `/paperclip/bin:/usr/local/bin` so quoting is a no-op).
    expect(remoteScript).toContain(`/paperclip/bin:/usr/local/bin`);
    // The host $PATH is preserved via the merge marker `:"$PATH"` — colon is
    // outside double quotes so it's literal, "$PATH" expands at remote
    // evaluation time (after .profile / nvm.sh have been sourced).
    expect(remoteScript).toContain(`:"$PATH"`);
    // Command + args are present.
    expect(remoteScript).toContain(`claude`);
    expect(remoteScript).toContain(`--version`);
    // Single PATH= assignment — no double-emit, no leftover override.
    expect(remoteScript.match(/PATH=/g)?.length).toBe(1);
  });

  it("preserves host PATH with no env override", async () => {
    // Without any PATH in env, the script doesn't add a PATH override, so the
    // login-shell PATH (sourced inside the remote script) is what the spawned
    // command sees.
    const target = await buildSshSpawnTarget({
      spec: {
        host: "ssh.example.test",
        port: 22,
        username: "ssh-user",
        remoteCwd: "/srv/paperclip/workspace",
        remoteWorkspacePath: "/srv/paperclip/workspace",
        privateKey: null,
        knownHosts: null,
        strictHostKeyChecking: false,
      },
      command: "claude",
      args: [],
      env: {},
    });

    const remoteCmd = target.args[target.args.length - 1];
    const remoteScript = decodeRemoteScript(remoteCmd!);
    expect(remoteScript).not.toContain("PATH=");
    expect(remoteScript).toContain(`'claude'`);
  });

  it("syncs a local directory into the remote fixture workspace", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");
    const localDir = path.join(rootDir, "local-overlay");

    await mkdir(localDir, { recursive: true });
    await writeFile(path.join(localDir, "message.txt"), "hello from paperclip\n", "utf8");
    await writeFile(path.join(localDir, "._message.txt"), "should never sync\n", "utf8");

    const started = await startSshEnvLabFixtureOrSkip(statePath, "SSH env-lab fixture test");
    if (!started) return;
    const config = await buildSshEnvLabFixtureConfig(started);
    const remoteDir = path.posix.join(started.workspaceDir, "overlay");

    await syncDirectoryToSsh({
      spec: {
        ...config,
        remoteCwd: started.workspaceDir,
      },
      localDir,
      remoteDir,
    });

    const result = await runSshCommand(
      config,
      `cat ${JSON.stringify(path.posix.join(remoteDir, "message.txt"))} && if [ -e ${JSON.stringify(path.posix.join(remoteDir, "._message.txt"))} ]; then echo appledouble-present; fi`,
    );

    expect(result.stdout).toContain("hello from paperclip");
    expect(result.stdout).not.toContain("appledouble-present");
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it("reports throttled upload progress with a clamped percent and terminal 100% line", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");
    const localDir = path.join(rootDir, "local-overlay");

    await mkdir(localDir, { recursive: true });
    // Multiple files large enough that tar emits several pipe chunks, so the
    // byte counter crosses several step boundaries before the stream closes.
    for (let index = 0; index < 4; index += 1) {
      await writeFile(path.join(localDir, `blob-${index}.bin`), Buffer.alloc(256 * 1024, index + 1));
    }

    const started = await startSshEnvLabFixtureOrSkip(statePath, "SSH upload progress test");
    if (!started) return;
    const config = await buildSshEnvLabFixtureConfig(started);
    const remoteDir = path.posix.join(started.workspaceDir, "overlay-progress");

    const lines: ParsedProgressLine[] = [];
    await syncDirectoryToSsh({
      spec: { ...config, remoteCwd: started.workspaceDir },
      localDir,
      remoteDir,
      onProgress: (line) => {
        lines.push(parseProgressLine(line));
      },
      progressLabel: "workspace",
    });

    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line.raw).toContain("Syncing workspace to ssh");
    }
    // Monotonically increasing byte counts.
    const doneSeries = lines.map((line) => line.doneMb ?? 0);
    for (let index = 1; index < doneSeries.length; index += 1) {
      expect(doneSeries[index]!).toBeGreaterThanOrEqual(doneSeries[index - 1]!);
    }
    // Percent clamped to <= 99% on every line emitted before the stream closed.
    for (const line of lines.slice(0, -1)) {
      if (line.percent != null) expect(line.percent).toBeLessThanOrEqual(99);
    }
    // Terminal completion line is 100% with matching done/total.
    const last = lines.at(-1)!;
    expect(last.percent).toBe(100);
    expect(last.doneMb).toBe(last.totalMb);
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it("reports restore progress with a terminal completion line", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");
    const localDir = path.join(rootDir, "local-overlay");
    const restoreDir = path.join(rootDir, "restore-target");

    await mkdir(localDir, { recursive: true });
    await mkdir(restoreDir, { recursive: true });
    for (let index = 0; index < 4; index += 1) {
      await writeFile(path.join(localDir, `blob-${index}.bin`), Buffer.alloc(256 * 1024, index + 1));
    }

    const started = await startSshEnvLabFixtureOrSkip(statePath, "SSH restore progress test");
    if (!started) return;
    const config = await buildSshEnvLabFixtureConfig(started);
    const spec = { ...config, remoteCwd: started.workspaceDir } as const;
    const remoteDir = path.posix.join(started.workspaceDir, "restore-source");

    await syncDirectoryToSsh({ spec, localDir, remoteDir });

    const lines: ParsedProgressLine[] = [];
    await syncDirectoryFromSsh({
      spec,
      remoteDir,
      localDir: restoreDir,
      onProgress: (line) => {
        lines.push(parseProgressLine(line));
      },
      progressLabel: "workspace",
    });

    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line.raw).toContain("Restoring workspace from ssh");
    }
    // Terminal completion line: either an exact 100% (probe succeeded) or a
    // final MB-received line (probe unavailable). Either is a valid terminal.
    const last = lines.at(-1)!;
    expect(last.percent === 100 || (last.percent === null && last.doneMb !== null)).toBe(true);
    // The restored files round-tripped through the byte-counting transport.
    await expect(readFile(path.join(restoreDir, "blob-0.bin"))).resolves.toEqual(
      Buffer.alloc(256 * 1024, 1),
    );
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it("reports exact git-history import percentage from the known bundle size", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");
    const localRepo = path.join(rootDir, "local-workspace");

    await mkdir(localRepo, { recursive: true });
    await git(localRepo, ["init"]);
    await git(localRepo, ["checkout", "-b", "main"]);
    await git(localRepo, ["config", "user.name", "Paperclip Test"]);
    await git(localRepo, ["config", "user.email", "test@paperclip.dev"]);
    await writeFile(path.join(localRepo, "tracked.bin"), Buffer.alloc(256 * 1024, 7));
    await git(localRepo, ["add", "tracked.bin"]);
    await git(localRepo, ["commit", "-m", "initial"]);

    const started = await startSshEnvLabFixtureOrSkip(statePath, "SSH git import progress test");
    if (!started) return;
    const config = await buildSshEnvLabFixtureConfig(started);
    const spec = { ...config, remoteCwd: started.workspaceDir } as const;

    const lines: ParsedProgressLine[] = [];
    await prepareWorkspaceForSshExecution({
      spec,
      localDir: localRepo,
      remoteDir: started.workspaceDir,
      onProgress: (line) => {
        lines.push(parseProgressLine(line));
      },
    });

    const importLines = lines.filter((line) => line.raw.includes("Importing git history to ssh"));
    expect(importLines.length).toBeGreaterThan(0);
    // Known bundle size -> exact percentage with no "workspace" label.
    for (const line of importLines) {
      expect(line.raw).not.toContain("workspace");
      expect(line.percent).not.toBeNull();
    }
    const lastImport = importLines.at(-1)!;
    expect(lastImport.percent).toBe(100);
    expect(lastImport.doneMb).toBe(lastImport.totalMb);
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it("can dereference local symlinks while syncing to the remote fixture", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");
    const sourceDir = path.join(rootDir, "source");
    const localDir = path.join(rootDir, "local-overlay");

    await mkdir(sourceDir, { recursive: true });
    await mkdir(localDir, { recursive: true });
    await writeFile(path.join(sourceDir, "auth.json"), "{\"token\":\"secret\"}\n", "utf8");
    await symlink(path.join(sourceDir, "auth.json"), path.join(localDir, "auth.json"));

    const started = await startSshEnvLabFixtureOrSkip(statePath, "SSH symlink sync test");
    if (!started) return;
    const config = await buildSshEnvLabFixtureConfig(started);
    const remoteDir = path.posix.join(started.workspaceDir, "overlay-follow-links");

    await syncDirectoryToSsh({
      spec: {
        ...config,
        remoteCwd: started.workspaceDir,
      },
      localDir,
      remoteDir,
      followSymlinks: true,
    });

    const result = await runSshCommand(
      config,
      `if [ -L ${JSON.stringify(path.posix.join(remoteDir, "auth.json"))} ]; then echo symlink; else echo regular; fi && cat ${JSON.stringify(path.posix.join(remoteDir, "auth.json"))}`,
    );

    expect(result.stdout).toContain("regular");
    expect(result.stdout).toContain("{\"token\":\"secret\"}");
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it("round-trips a git workspace through the SSH fixture", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");
    const localRepo = path.join(rootDir, "local-workspace");

    await mkdir(localRepo, { recursive: true });
    await git(localRepo, ["init"]);
    await git(localRepo, ["checkout", "-b", "main"]);
    await git(localRepo, ["config", "user.name", "Paperclip Test"]);
    await git(localRepo, ["config", "user.email", "test@paperclip.dev"]);
    await writeFile(path.join(localRepo, "tracked.txt"), "base\n", "utf8");
    await writeFile(path.join(localRepo, "._tracked.txt"), "should stay local only\n", "utf8");
    await mkdir(path.join(localRepo, ".paperclip", "worktrees"), { recursive: true });
    await writeFile(path.join(localRepo, ".paperclip", "worktrees", "local.txt"), "local metadata\n", "utf8");
    await git(localRepo, ["add", "tracked.txt"]);
    await git(localRepo, ["commit", "-m", "initial"]);
    const originalHead = await git(localRepo, ["rev-parse", "HEAD"]);
    await writeFile(path.join(localRepo, "tracked.txt"), "dirty local\n", "utf8");
    await writeFile(path.join(localRepo, "untracked.txt"), "from local\n", "utf8");

    const started = await startSshEnvLabFixtureOrSkip(statePath, "SSH workspace round-trip test");
    if (!started) return;
    const config = await buildSshEnvLabFixtureConfig(started);
    const spec = {
      ...config,
      remoteCwd: started.workspaceDir,
    } as const;

    await prepareWorkspaceForSshExecution({
      spec,
      localDir: localRepo,
      remoteDir: started.workspaceDir,
    });

    const remoteStatus = await runSshCommand(
      config,
      `cd ${JSON.stringify(started.workspaceDir)} && git status --short`,
    );
    expect(remoteStatus.stdout).toContain("M tracked.txt");
    expect(remoteStatus.stdout).toContain("?? untracked.txt");
    expect(remoteStatus.stdout).not.toContain("._tracked.txt");
    const remotePaperclip = await runSshCommand(
      config,
      `if [ -e ${JSON.stringify(path.posix.join(started.workspaceDir, ".paperclip", "worktrees", "local.txt"))} ]; then echo paperclip-present; fi`,
    );
    expect(remotePaperclip.stdout).not.toContain("paperclip-present");

    await runSshCommand(
      config,
      `cd ${JSON.stringify(started.workspaceDir)} && git config user.name "Paperclip SSH" && git config user.email "ssh@paperclip.dev" && git add tracked.txt untracked.txt && git commit -m "remote update" >/dev/null && printf "remote dirty\\n" > tracked.txt && printf "remote extra\\n" > remote-only.txt`,
      { timeoutMs: 30_000, maxBuffer: 256 * 1024 },
    );

    await restoreWorkspaceFromSshExecution({
      spec,
      localDir: localRepo,
      remoteDir: started.workspaceDir,
    });

    const restoredHead = await git(localRepo, ["rev-parse", "HEAD"]);
    expect(restoredHead).not.toBe(originalHead);
    expect(await git(localRepo, ["log", "-1", "--pretty=%s"])).toBe("remote update");
    expect(await git(localRepo, ["status", "--short"])).toContain("M tracked.txt");
    expect(await git(localRepo, ["status", "--short"])).not.toContain("._tracked.txt");
    await expect(readFile(path.join(localRepo, ".paperclip", "worktrees", "local.txt"), "utf8")).resolves.toBe("local metadata\n");
  });

  // BLO-1497: stale files at incoming paths used to crash the import with
  // "Cannot open: File exists" and strand the next adapter run. The remote
  // tar extract now passes --overwrite, so two consecutive syncs over the
  // same destination must succeed.
  it("overwrites pre-existing files when re-syncing into the same remote workspace", async () => {
    const support = await getSshEnvLabSupport();
    if (!support.supported && !process.env.CI) {
      console.warn(
        `Skipping SSH overwrite-on-import test: ${support.reason ?? "unsupported environment"}`,
      );
      return;
    }

    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");
    const localDir = path.join(rootDir, "local-overlay");

    await mkdir(path.join(localDir, "release-eng-tmp", "magma-blo-1475", "orc8r", "cloud", "go", "serde"), {
      recursive: true,
    });
    await writeFile(path.join(localDir, "tracked.txt"), "first run\n", "utf8");
    await writeFile(
      path.join(localDir, "release-eng-tmp", "magma-blo-1475", "orc8r", "cloud", "go", "serde", "doc.go"),
      "// first run\n",
      "utf8",
    );

    const started = await startSshEnvLabFixture({ statePath });
    const config = await buildSshEnvLabFixtureConfig(started);
    const remoteDir = path.posix.join(started.workspaceDir, "overlay-overwrite");

    await syncDirectoryToSsh({
      spec: { ...config, remoteCwd: started.workspaceDir },
      localDir,
      remoteDir,
    });

    await writeFile(path.join(localDir, "tracked.txt"), "second run\n", "utf8");
    await writeFile(
      path.join(localDir, "release-eng-tmp", "magma-blo-1475", "orc8r", "cloud", "go", "serde", "doc.go"),
      "// second run\n",
      "utf8",
    );

    await syncDirectoryToSsh({
      spec: { ...config, remoteCwd: started.workspaceDir },
      localDir,
      remoteDir,
    });

    const result = await runSshCommand(
      config,
      `cat ${JSON.stringify(path.posix.join(remoteDir, "tracked.txt"))} && cat ${JSON.stringify(path.posix.join(remoteDir, "release-eng-tmp/magma-blo-1475/orc8r/cloud/go/serde/doc.go"))}`,
    );
    expect(result.stdout).toContain("second run");
    expect(result.stdout).toContain("// second run");
    expect(result.stdout).not.toContain("first run");
  });

  // BLO-1497: when the remote already has a non-empty directory at the path
  // the incoming archive wants to occupy with a regular file, --overwrite
  // cannot unlink the directory. The import must surface a structured
  // WorkspaceImportConflictError carrying the offending path(s) so the
  // recovery owner can act in one heartbeat instead of inspecting the run
  // log.
  it("raises WorkspaceImportConflictError on a file-vs-dir path conflict", async () => {
    const support = await getSshEnvLabSupport();
    if (!support.supported && !process.env.CI) {
      console.warn(
        `Skipping SSH import-conflict test: ${support.reason ?? "unsupported environment"}`,
      );
      return;
    }

    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");
    const localDir = path.join(rootDir, "local-overlay");

    // Local has a *file* at "conflict"; we will pre-seed the remote with a
    // non-empty *directory* at the same path so the regular-file extract
    // cannot reconcile the type mismatch.
    await mkdir(localDir, { recursive: true });
    await writeFile(path.join(localDir, "conflict"), "from local\n", "utf8");

    const started = await startSshEnvLabFixture({ statePath });
    const config = await buildSshEnvLabFixtureConfig(started);
    const remoteDir = path.posix.join(started.workspaceDir, "overlay-conflict");

    const remoteConflictDir = path.posix.join(remoteDir, "conflict");
    await runSshCommand(
      config,
      `mkdir -p ${JSON.stringify(path.posix.join(remoteConflictDir, "child"))} && printf "blocker\\n" > ${JSON.stringify(path.posix.join(remoteConflictDir, "child", "leftover.txt"))}`,
    );

    let caught: unknown;
    try {
      await syncDirectoryToSsh({
        spec: { ...config, remoteCwd: started.workspaceDir },
        localDir,
        remoteDir,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(WorkspaceImportConflictError);
    const conflict = caught as WorkspaceImportConflictError;
    expect(conflict.code).toBe("workspace_import_conflict");
    expect(conflict.paths.length).toBeGreaterThan(0);
    expect(conflict.paths.some((entry) => entry.includes("conflict"))).toBe(true);
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it("preserves both concurrent SSH restores in a shared git workspace", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");
    const localRepo = path.join(rootDir, "local-workspace");

    await mkdir(localRepo, { recursive: true });
    await git(localRepo, ["init"]);
    await git(localRepo, ["checkout", "-b", "main"]);
    await git(localRepo, ["config", "user.name", "Paperclip Test"]);
    await git(localRepo, ["config", "user.email", "test@paperclip.dev"]);
    await writeFile(path.join(localRepo, "tracked.txt"), "base\n", "utf8");
    await git(localRepo, ["add", "tracked.txt"]);
    await git(localRepo, ["commit", "-m", "initial"]);

    const started = await startSshEnvLabFixtureOrSkip(statePath, "concurrent SSH restore test");
    if (!started) return;
    const config = await buildSshEnvLabFixtureConfig(started);
    const spec = {
      ...config,
      remoteCwd: started.workspaceDir,
    } as const;

    const preparedA = await prepareRemoteManagedRuntime({
      spec,
      runId: "run-a",
      adapterKey: "test-adapter",
      workspaceLocalDir: localRepo,
    });
    const preparedB = await prepareRemoteManagedRuntime({
      spec,
      runId: "run-b",
      adapterKey: "test-adapter",
      workspaceLocalDir: localRepo,
    });

    expect(preparedA.workspaceRemoteDir).not.toBe(preparedB.workspaceRemoteDir);

    await runSshCommand(
      config,
      `printf "from run a\\n" > ${JSON.stringify(path.posix.join(preparedA.workspaceRemoteDir, "run-a.txt"))}`,
      { timeoutMs: 30_000, maxBuffer: 256 * 1024 },
    );
    await runSshCommand(
      config,
      `printf "from run b\\n" > ${JSON.stringify(path.posix.join(preparedB.workspaceRemoteDir, "run-b.txt"))}`,
      { timeoutMs: 30_000, maxBuffer: 256 * 1024 },
    );

    await Promise.all([
      preparedA.restoreWorkspace(),
      preparedB.restoreWorkspace(),
    ]);

    await expect(readFile(path.join(localRepo, "run-a.txt"), "utf8")).resolves.toBe("from run a\n");
    await expect(readFile(path.join(localRepo, "run-b.txt"), "utf8")).resolves.toBe("from run b\n");
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it("preserves nested per-run files across sequential SSH restores with stale baselines", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");
    const localRepo = path.join(rootDir, "local-workspace");

    await mkdir(localRepo, { recursive: true });
    await git(localRepo, ["init"]);
    await git(localRepo, ["checkout", "-b", "main"]);
    await git(localRepo, ["config", "user.name", "Paperclip Test"]);
    await git(localRepo, ["config", "user.email", "test@paperclip.dev"]);
    await writeFile(path.join(localRepo, "tracked.txt"), "base\n", "utf8");
    await git(localRepo, ["add", "tracked.txt"]);
    await git(localRepo, ["commit", "-m", "initial"]);

    const started = await startSshEnvLabFixtureOrSkip(statePath, "sequential nested SSH restore test");
    if (!started) return;
    const config = await buildSshEnvLabFixtureConfig(started);
    const spec = {
      ...config,
      remoteCwd: started.workspaceDir,
    } as const;

    const preparedA = await prepareRemoteManagedRuntime({
      spec,
      runId: "run-a",
      adapterKey: "test-adapter",
      workspaceLocalDir: localRepo,
    });
    const preparedB = await prepareRemoteManagedRuntime({
      spec,
      runId: "run-b",
      adapterKey: "test-adapter",
      workspaceLocalDir: localRepo,
    });

    await runSshCommand(
      config,
      `mkdir -p ${JSON.stringify(path.posix.join(preparedA.workspaceRemoteDir, "manual-qa/environment-matrix/ssh"))} && printf "from run a\\n" > ${JSON.stringify(path.posix.join(preparedA.workspaceRemoteDir, "manual-qa/environment-matrix/ssh/claude_local.md"))}`,
      { timeoutMs: 30_000, maxBuffer: 256 * 1024 },
    );
    await runSshCommand(
      config,
      `mkdir -p ${JSON.stringify(path.posix.join(preparedB.workspaceRemoteDir, "manual-qa/environment-matrix/ssh"))} && printf "from run b\\n" > ${JSON.stringify(path.posix.join(preparedB.workspaceRemoteDir, "manual-qa/environment-matrix/ssh/codex_local.md"))}`,
      { timeoutMs: 30_000, maxBuffer: 256 * 1024 },
    );

    await preparedA.restoreWorkspace();
    await preparedB.restoreWorkspace();

    await expect(readFile(path.join(localRepo, "manual-qa/environment-matrix/ssh/claude_local.md"), "utf8")).resolves
      .toBe("from run a\n");
    await expect(readFile(path.join(localRepo, "manual-qa/environment-matrix/ssh/codex_local.md"), "utf8")).resolves
      .toBe("from run b\n");
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it("keeps a submodule initialised across an SSH upload and restore", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");
    const upstream = path.join(rootDir, "upstream");
    const localRepo = path.join(rootDir, "local-workspace");

    for (const repo of [upstream, localRepo]) {
      await mkdir(repo, { recursive: true });
      await git(repo, ["init"]);
      await git(repo, ["checkout", "-b", "main"]);
      await git(repo, ["config", "user.name", "Paperclip Test"]);
      await git(repo, ["config", "user.email", "test@paperclip.dev"]);
      await writeFile(path.join(repo, "tracked.txt"), "base\n", "utf8");
      await git(repo, ["add", "tracked.txt"]);
      await git(repo, ["commit", "-m", "initial"]);
    }
    await git(localRepo, ["-c", "protocol.file.allow=always", "submodule", "add", upstream, "vendor/lib"]);
    await git(localRepo, ["commit", "-m", "add submodule"]);
    const gitFile = await readFile(path.join(localRepo, "vendor/lib/.git"), "utf8");

    const started = await startSshEnvLabFixtureOrSkip(statePath, "SSH submodule restore test");
    if (!started) return;
    const config = await buildSshEnvLabFixtureConfig(started);
    const prepared = await prepareRemoteManagedRuntime({
      spec: { ...config, remoteCwd: started.workspaceDir },
      runId: "run-submodule",
      adapterKey: "test-adapter",
      workspaceLocalDir: localRepo,
    });
    await runSshCommand(
      config,
      `printf "from the run\\n" > ${JSON.stringify(path.posix.join(prepared.workspaceRemoteDir, "vendor/lib/tracked.txt"))}`,
      { timeoutMs: 30_000, maxBuffer: 256 * 1024 },
    );
    await prepared.restoreWorkspace();

    await expect(readFile(path.join(localRepo, "vendor/lib/.git"), "utf8")).resolves.toBe(gitFile);
    // A leading "-" would mean the submodule is no longer initialised.
    expect(await git(localRepo, ["submodule", "status"])).not.toMatch(/^-/);
    await expect(readFile(path.join(localRepo, "vendor/lib/tracked.txt"), "utf8")).resolves.toBe("from the run\n");
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it("round-trips remote git commits through the managed runtime restore path", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");
    const localRepo = path.join(rootDir, "local-workspace");

    await mkdir(localRepo, { recursive: true });
    await git(localRepo, ["init"]);
    await git(localRepo, ["checkout", "-b", "main"]);
    await git(localRepo, ["config", "user.name", "Paperclip Test"]);
    await git(localRepo, ["config", "user.email", "test@paperclip.dev"]);
    await writeFile(path.join(localRepo, "tracked.txt"), "base\n", "utf8");
    await git(localRepo, ["add", "tracked.txt"]);
    await git(localRepo, ["commit", "-m", "initial"]);

    const started = await startSshEnvLabFixtureOrSkip(statePath, "managed-runtime SSH git round-trip test");
    if (!started) return;
    const config = await buildSshEnvLabFixtureConfig(started);
    const spec = {
      ...config,
      remoteCwd: started.workspaceDir,
    } as const;

    const prepared = await prepareRemoteManagedRuntime({
      spec,
      runId: "run-commit",
      adapterKey: "test-adapter",
      workspaceLocalDir: localRepo,
    });

    await runSshCommand(
      config,
      `cd ${JSON.stringify(prepared.workspaceRemoteDir)} && git config user.name "Paperclip SSH" && git config user.email "ssh@paperclip.dev" && printf "committed\\n" > tracked.txt && git add tracked.txt && git commit -m "remote update" >/dev/null && printf "dirty remote\\n" > tracked.txt`,
      { timeoutMs: 30_000, maxBuffer: 256 * 1024 },
    );

    await prepared.restoreWorkspace();

    expect(await git(localRepo, ["log", "-1", "--pretty=%s"])).toBe("remote update");
    await expect(readFile(path.join(localRepo, "tracked.txt"), "utf8")).resolves.toBe("dirty remote\n");
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it("propagates remote commits to the local worktree with no git remote configured (no-remote-git contract)", async () => {
    // Locks in the architectural contract documented in
    // packages/adapter-utils/README.md and packages/adapters/AUTHORING.md:
    // the local execution-workspace cwd is the only persistence boundary
    // across runs. No adapter may depend on a git remote for cross-run state.
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");
    const localRepo = path.join(rootDir, "local-workspace");

    await mkdir(localRepo, { recursive: true });
    await git(localRepo, ["init"]);
    await git(localRepo, ["checkout", "-b", "main"]);
    await git(localRepo, ["config", "user.name", "Paperclip Test"]);
    await git(localRepo, ["config", "user.email", "test@paperclip.dev"]);
    await writeFile(path.join(localRepo, "tracked.txt"), "base\n", "utf8");
    await git(localRepo, ["add", "tracked.txt"]);
    await git(localRepo, ["commit", "-m", "initial"]);

    // Assert there is no git remote configured before we begin, and verify
    // that no point in the round-trip introduces one. `git remote` returns an
    // empty string when no remotes exist (and exit code 0).
    expect(await git(localRepo, ["remote"])).toBe("");

    const started = await startSshEnvLabFixtureOrSkip(
      statePath,
      "no-remote-git contract test",
    );
    if (!started) return;
    const config = await buildSshEnvLabFixtureConfig(started);
    const spec = {
      ...config,
      remoteCwd: started.workspaceDir,
    } as const;

    const prepared = await prepareRemoteManagedRuntime({
      spec,
      runId: "run-no-remote",
      adapterKey: "test-adapter",
      workspaceLocalDir: localRepo,
    });

    // Remote commit lands a deliverable that must show up locally via
    // sync-back alone — no `git push`, no fetch from any origin.
    await runSshCommand(
      config,
      `cd ${JSON.stringify(prepared.workspaceRemoteDir)} && git config user.name "Paperclip SSH" && git config user.email "ssh@paperclip.dev" && printf "deliverable\\n" > tracked.txt && git add tracked.txt && git commit -m "remote-only commit" >/dev/null`,
      { timeoutMs: 30_000, maxBuffer: 256 * 1024 },
    );

    await prepared.restoreWorkspace();

    expect(await git(localRepo, ["log", "-1", "--pretty=%s"])).toBe(
      "remote-only commit",
    );
    expect(await readFile(path.join(localRepo, "tracked.txt"), "utf8")).toBe(
      "deliverable\n",
    );
    // Final assertion: still no git remote — restore did not silently add one.
    expect(await git(localRepo, ["remote"])).toBe("");
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);

  it("merges concurrent remote commits through the managed runtime restore path", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-fixture-"));
    cleanupDirs.push(rootDir);
    const statePath = path.join(rootDir, "state.json");
    const localRepo = path.join(rootDir, "local-workspace");

    await mkdir(localRepo, { recursive: true });
    await git(localRepo, ["init"]);
    await git(localRepo, ["checkout", "-b", "main"]);
    await git(localRepo, ["config", "user.name", "Paperclip Test"]);
    await git(localRepo, ["config", "user.email", "test@paperclip.dev"]);
    await writeFile(path.join(localRepo, "tracked.txt"), "base\n", "utf8");
    await git(localRepo, ["add", "tracked.txt"]);
    await git(localRepo, ["commit", "-m", "initial"]);

    const started = await startSshEnvLabFixtureOrSkip(statePath, "concurrent managed-runtime SSH git merge test");
    if (!started) return;
    const config = await buildSshEnvLabFixtureConfig(started);
    const spec = {
      ...config,
      remoteCwd: started.workspaceDir,
    } as const;

    const preparedA = await prepareRemoteManagedRuntime({
      spec,
      runId: "run-commit-a",
      adapterKey: "test-adapter",
      workspaceLocalDir: localRepo,
    });
    const preparedB = await prepareRemoteManagedRuntime({
      spec,
      runId: "run-commit-b",
      adapterKey: "test-adapter",
      workspaceLocalDir: localRepo,
    });

    await runSshCommand(
      config,
      `cd ${JSON.stringify(preparedA.workspaceRemoteDir)} && git config user.name "Paperclip SSH" && git config user.email "ssh@paperclip.dev" && printf "from run a\\n" > run-a.txt && git add run-a.txt && git commit -m "remote update a" >/dev/null`,
      { timeoutMs: 30_000, maxBuffer: 256 * 1024 },
    );
    await runSshCommand(
      config,
      `cd ${JSON.stringify(preparedB.workspaceRemoteDir)} && git config user.name "Paperclip SSH" && git config user.email "ssh@paperclip.dev" && printf "from run b\\n" > run-b.txt && git add run-b.txt && git commit -m "remote update b" >/dev/null`,
      { timeoutMs: 30_000, maxBuffer: 256 * 1024 },
    );

    await Promise.all([
      preparedA.restoreWorkspace(),
      preparedB.restoreWorkspace(),
    ]);

    await expect(readFile(path.join(localRepo, "run-a.txt"), "utf8")).resolves.toBe("from run a\n");
    await expect(readFile(path.join(localRepo, "run-b.txt"), "utf8")).resolves.toBe("from run b\n");
    expect(await git(localRepo, ["log", "-1", "--pretty=%s"])).toContain("Paperclip SSH sync merge");

    const recentSubjects = await git(localRepo, ["log", "--pretty=%s", "-3"]);
    expect(recentSubjects).toContain("remote update a");
    expect(recentSubjects).toContain("remote update b");
  }, SSH_FIXTURE_TEST_TIMEOUT_MS);
});
