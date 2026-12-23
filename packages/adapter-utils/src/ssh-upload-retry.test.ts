import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareWorkspaceForSshExecution } from "./ssh.js";

// Fake `ssh` and `tar` on PATH; no sshd needed (BLO-65444).
// The retries really wait (2 s, then 4 s), hence the longer timeout.
describe.skipIf(process.platform === "win32")("ssh workspace upload while the folder changes", { timeout: 30_000 }, () => {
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
  // Outside the hook: the hookTimeout scanner misreads this literal as an argument.
  const swallowUpload = 'case "$*" in *"tar --overwrite"*) cat >/dev/null;; esac';
  let root: string;
  let localDir: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "ssh-upload-retry-"));
    localDir = path.join(root, "local");
    await mkdir(localDir);
    process.env.PATH = `${root}${path.delimiter}${originalPath}`;
    await fakeBin("ssh", swallowUpload);
  });

  afterEach(async () => {
    process.env.PATH = originalPath;
    await rm(root, { recursive: true, force: true });
  });

  async function fakeBin(name: string, script: string) {
    await writeFile(path.join(root, name), `#!/bin/sh\n${script}\n`);
    await chmod(path.join(root, name), 0o755);
  }

  // Each call appends a line; the first `failures` calls report `warning` and exit `code`.
  async function fakeTar(failures: number, warning: string, code = 1) {
    await fakeBin("tar", [
      `echo x >> '${root}/calls'`,
      `if [ $(wc -l < '${root}/calls') -le ${failures} ]; then echo '${warning}' >&2; exit ${code}; fi`,
    ].join("\n"));
  }

  const tarCalls = async () => (await readFile(path.join(root, "calls"), "utf8")).trim().split("\n").length;
  const upload = () => prepareWorkspaceForSshExecution({ spec, localDir, remoteDir: "/r" });
  const changed = "tar: ./trafficcontrol: file changed as we read it";

  it.each([changed, "tar: ./pack: File shrank by 12 bytes; padding with zeros"])("uploads again after %s", async (warning) => {
    await fakeTar(1, warning);
    await expect(upload()).resolves.toEqual({ gitBacked: false });
    expect(await tarCalls()).toBe(2);
  });

  it("gives up after three attempts", async () => {
    await fakeTar(9, changed);
    await expect(upload()).rejects.toThrow("file changed as we read it");
    expect(await tarCalls()).toBe(3);
  });

  it("does not retry another tar failure", async () => {
    await fakeTar(9, "tar: ./x: Cannot open: Permission denied", 2);
    await expect(upload()).rejects.toThrow("Permission denied");
    expect(await tarCalls()).toBe(1);
  });
});
