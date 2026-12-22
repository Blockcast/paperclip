import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { prepareWorkspaceForSshExecution, restoreWorkspaceFromSshExecution } from "./ssh.js";

// A fake `ssh` that runs the remote command locally; no sshd needed.
describe.skipIf(process.platform === "win32")("ssh restore after the remote went shallower (BLO-64407)", () => {
  const originalPath = process.env.PATH;
  let root: string | undefined;

  afterEach(async () => {
    process.env.PATH = originalPath;
    if (root) await rm(root, { recursive: true, force: true });
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      encoding: "utf8",
    }).trim();

  it("brings back commits made on top of a `fetch --depth=1`", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "ssh-deepened-"));
    const source = path.join(root, "source");
    const local = path.join(root, "local");
    const remote = path.join(root, "remote");
    await mkdir(source);
    git(source, "init", "-b", "main");
    git(source, "commit", "--allow-empty", "-m", "one");
    git(root, "clone", pathToFileURL(source).href, local);
    // Upstream moves on; the local clone has neither of these.
    git(source, "commit", "--allow-empty", "-m", "two");
    git(source, "commit", "--allow-empty", "-m", "three");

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
    git(remote, "fetch", "--depth=1", pathToFileURL(source).href, "main");
    git(remote, "reset", "--hard", "FETCH_HEAD");
    git(remote, "commit", "--allow-empty", "-m", "from remote");

    await restoreWorkspaceFromSshExecution({ spec, localDir: local });
    expect(git(local, "log", "--pretty=%s")).toBe("from remote\nthree\ntwo\none");
  });
});
