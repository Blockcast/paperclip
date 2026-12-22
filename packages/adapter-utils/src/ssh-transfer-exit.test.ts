import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { syncDirectoryFromSsh, syncDirectoryToSsh } from "./ssh.js";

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

  it("restore settles with tar's failure when tar dies first", async () => {
    await fakeBin("ssh", "exec yes");
    await fakeBin("tar", "head -c 1024 >/dev/null; echo 'tar: boom' >&2; exit 2");
    await expect(syncDirectoryFromSsh({ spec, remoteDir: "/r", localDir })).rejects.toThrow("tar: boom");
    expect(await readdir(localDir)).toEqual(["big.bin"]);
  });

  it("restore leaves the workspace alone when ssh is killed after a readable archive", async () => {
    await mkdir(path.join(root, "remote"));
    await writeFile(path.join(root, "remote", "partial.txt"), "partial");
    await fakeBin("ssh", `tar -C '${path.join(root, "remote")}' -cf - .; kill -9 $$`);
    await expect(syncDirectoryFromSsh({ spec, remoteDir: "/r", localDir })).rejects.toThrow(/code -1/);
    expect(await readdir(localDir)).toEqual(["big.bin"]);
  });
});
