import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendCapped,
  extractTarConflictPaths,
  prepareWorkspaceForSshExecution,
  restoreWorkspaceFromSshExecution,
  syncDirectoryFromSsh,
} from "./ssh.js";

// Fake `ssh` and `tar` on PATH flood stderr; no sshd needed (BLO-64340).
describe.skipIf(process.platform === "win32")("ssh workspace transfer stderr cap", () => {
  const CAP = 512 * 1024;
  const FLOOD = "head -c 2000000 /dev/zero | tr '\\0' x >&2; exit 1";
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
    root = await mkdtemp(path.join(os.tmpdir(), "ssh-stderr-cap-"));
    localDir = path.join(root, "local");
    await mkdir(localDir);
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

  // Overflow cuts back to three quarters of the cap, so a capped message lands between the two.
  function expectCapped(message: string) {
    expect(message.length).toBeGreaterThanOrEqual(CAP / 2);
    expect(message.length).toBeLessThanOrEqual(CAP);
  }

  async function errorMessage(run: Promise<unknown>) {
    const error = await run.then(() => null, (reason: Error) => reason);
    return error?.message ?? "";
  }

  it("caps ssh stderr from the file transfer", async () => {
    await fakeBin("ssh", FLOOD);
    await fakeBin("tar", "cat >/dev/null");
    expectCapped(await errorMessage(syncDirectoryFromSsh({ spec, remoteDir: "/r", localDir })));
  });

  it("does not split a surrogate pair at either cut", () => {
    // The leading "a" and trailing "z" put both cuts in the middle of a pair.
    const capped = appendCapped("", `a${"\u{1F600}".repeat(300_000)}z`);
    expect(capped).not.toMatch(/\p{Cs}/u);
    expect(capped.startsWith("a\u{1F600}")).toBe(true);
    expect(capped.endsWith("\u{1F600}z")).toBe(true);
  });

  it("caps tar stderr", async () => {
    await fakeBin("ssh", "exit 0");
    await fakeBin("tar", `cat >/dev/null; ${FLOOD}`);
    expectCapped(await errorMessage(syncDirectoryFromSsh({ spec, remoteDir: "/r", localDir })));
  });

  it("keeps the first and last lines, and marks the cut", async () => {
    await fakeBin("ssh", "exit 0");
    // Head ends inside a `tar:` line, so a marker without a colon would be read as part of a path.
    await fakeBin(
      "tar",
      `cat >/dev/null; printf 'first line\\n' >&2; head -c 200000 /dev/zero | tr '\\0' x >&2
printf '\\nline at 200 KB\\ntar: ' >&2; head -c 2000000 /dev/zero | tr '\\0' x >&2
printf ': Cannot open: File exists\\nfatal line' >&2; exit 1`,
    );
    const error = await syncDirectoryFromSsh({ spec, remoteDir: "/r", localDir }).catch((reason: Error) => reason);
    const message = (error as Error).message;
    expectCapped(message);
    expect(message.startsWith("first line\n")).toBe(true);
    expect(message).toContain("\nline at 200 KB\n");
    expect(message.endsWith("fatal line")).toBe(true);
    expect(message).toContain("[stderr truncated: middle omitted]");
    expect(extractTarConflictPaths(message)).toEqual([]);
  });

  async function initRepo() {
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", localDir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "init");
    await fakeBin("ssh", FLOOD);
  }

  it("caps ssh stderr from the git history export", async () => {
    await initRepo();
    expectCapped(await errorMessage(restoreWorkspaceFromSshExecution({ spec, localDir })));
  });

  it("caps ssh stderr from the git history import", async () => {
    await initRepo();
    expectCapped(await errorMessage(prepareWorkspaceForSshExecution({ spec, localDir })));
  });
});
