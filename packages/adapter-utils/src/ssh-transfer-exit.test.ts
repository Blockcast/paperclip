import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  restoreWorkspaceFromSshExecution,
  runSshCommand,
  syncDirectoryFromSsh,
  syncDirectoryToSsh,
} from "./ssh.js";

// A fake `ssh` on PATH that dies mid-transfer; no sshd needed (BLO-58597).
describe.skipIf(process.platform === "win32")("ssh directory sync when one side dies", () => {
  const originalPath = process.env.PATH;
  const spec = {
    host: "example.invalid",
    port: 22,
    username: "u",
    remoteCwd: "/r",
    remoteWorkspacePath: "/r",
    privateKey: null,
    knownHosts: null,
    strictHostKeyChecking: false,
  };
  let root: string;
  let localDir: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "ssh-transfer-exit-"));
    localDir = path.join(root, "local");
    await mkdir(localDir);
    // Larger than the pipe buffers, so the producer is still writing when ssh dies.
    await writeFile(path.join(localDir, "big.bin"), randomBytes(8 * 1024 * 1024));
    process.env.PATH = `${root}${path.delimiter}${originalPath}`;
  });

  afterEach(async () => {
    process.env.PATH = originalPath;
    await rm(root, { recursive: true, force: true });
  });

  async function fakeBin(name: string, script: string) {
    await writeFile(path.join(root, name), `#!/bin/sh\n${script}\n`);
    await chmod(path.join(root, name), 0o755);
  }

  it.each([
    ["exits non-zero", "head -c 1024 >/dev/null; exit 3", /code 3/],
    ["is killed", "head -c 1024 >/dev/null; kill -9 $$", /code -1/],
  ])("upload settles with a failure when ssh %s", async (_name, script, message) => {
    await fakeBin("ssh", script);
    await expect(syncDirectoryToSsh({ spec, localDir, remoteDir: "/r" })).rejects.toThrow(message);
  });

  it("fails when another child's exit reaps ssh before its EPIPE is raised", async () => {
    await fakeBin("ssh", "sleep 0.2; exit 0");
    const result = expect(
      runSshCommand(spec, "cat", { stdin: "x".repeat(8 * 1024 * 1024) }),
    ).rejects.toThrow(/not fully delivered/);
    // libuv reaps children last in a poll batch. Stalling in another child's output
    // handler until ssh has exited gets ssh reaped before its EPIPE is polled.
    const stall = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    setTimeout(() => {
      spawn("echo", ["x"]).stdout.once("data", () => stall(400));
      stall(50);
    }, 20);
    await result;
  });

  it.each([
    ["exit 3", /code 3/],
    ["exit 0", /not fully delivered/],
  ])("command with stdin settles with a failure when ssh does `%s` without reading it", async (script, message) => {
    await fakeBin("ssh", script);
    const stdin = "x".repeat(8 * 1024 * 1024);
    await expect(runSshCommand(spec, "true", { stdin })).rejects.toThrow(message);
  });

  it("upload reports a tar failure that arrives after ssh already succeeded", async () => {
    await fakeBin("ssh", "cat >/dev/null");
    await fakeBin("tar", "printf x; exec 1>&-; sleep 0.5; echo 'tar: late' >&2; exit 2");
    await expect(syncDirectoryToSsh({ spec, localDir, remoteDir: "/r" })).rejects.toThrow("tar: late");
  });

  it("upload reports intermediate progress", async () => {
    await fakeBin("ssh", "cat >/dev/null");
    const lines: string[] = [];
    await syncDirectoryToSsh({ spec, localDir, remoteDir: "/r", onProgress: (line) => void lines.push(line) });
    expect(lines.length).toBeGreaterThan(1);
  });

  it.each([
    ["dies by signal", "exec yes"],
    ["traps TERM and exits 255", "trap 'kill $!; exit 255' TERM; yes & wait"],
  ])("restore keeps tar's reason when tar dies first and ssh %s", async (_name, script) => {
    await fakeBin("ssh", script);
    await fakeBin("tar", "head -c 1024 >/dev/null; echo 'tar: boom' >&2; exit 2");
    await expect(syncDirectoryFromSsh({ spec, remoteDir: "/r", localDir })).rejects.toThrow("tar: boom");
    expect(await readdir(localDir)).toEqual(["big.bin"]);
  });

  it("restore leads with ssh's reason when ssh fails first", async () => {
    await fakeBin("ssh", "echo 'Permission denied' >&2; exit 255");
    await fakeBin("tar", "cat >/dev/null; echo 'tar: empty' >&2; exit 2");
    await expect(syncDirectoryFromSsh({ spec, remoteDir: "/r", localDir })).rejects.toThrow(
      /^Permission denied\ntar: empty$/,
    );
  });

  it("git history export fails when ssh is killed", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", localDir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "init");
    await fakeBin("ssh", "kill -9 $$");
    await expect(restoreWorkspaceFromSshExecution({ spec, localDir })).rejects.toThrow(/code -1/);
  });

  it("restore leaves the workspace alone when ssh is killed after a readable archive", async () => {
    await mkdir(path.join(root, "remote"));
    await writeFile(path.join(root, "remote", "partial.txt"), "partial");
    await fakeBin("ssh", `tar -C '${path.join(root, "remote")}' -cf - .; kill -9 $$`);
    await expect(syncDirectoryFromSsh({ spec, remoteDir: "/r", localDir })).rejects.toThrow(/code -1/);
    expect(await readdir(localDir)).toEqual(["big.bin"]);
  });

  // "é" is the two bytes C3 A9; the sleep makes them arrive as separate chunks.
  const splitChar = "printf '\\303' >&2; sleep 0.3; printf '\\251' >&2";
  const drain = "cat >/dev/null";

  it.each([
    ["upload, from ssh", `${drain}; ${splitChar}; exit 3`, undefined, () => syncDirectoryToSsh({ spec, localDir, remoteDir: "/r" })],
    ["upload, from tar", drain, `${splitChar}; exit 2`, () => syncDirectoryToSsh({ spec, localDir, remoteDir: "/r" })],
    ["restore, from ssh", `${splitChar}; exit 3`, drain, () => syncDirectoryFromSsh({ spec, remoteDir: "/r", localDir })],
    ["restore, from tar", "printf x", `${drain}; ${splitChar}; exit 2`, () => syncDirectoryFromSsh({ spec, remoteDir: "/r", localDir })],
    ["command with stdin", `${drain}; ${splitChar}; exit 3`, undefined, () => runSshCommand(spec, "true", { stdin: "x" })],
  ])("keeps a multibyte character split across stderr chunks (%s)", async (_name, ssh, tar, run) => {
    await fakeBin("ssh", ssh);
    if (tar) await fakeBin("tar", tar);
    const error = await run().then(
      () => null,
      (e: Error & { stderr?: string }) => e,
    );
    expect(`${error?.message}${error?.stderr ?? ""}`).toContain("é");
    expect(`${error?.message}${error?.stderr ?? ""}`).not.toContain("\uFFFD");
  });
});
