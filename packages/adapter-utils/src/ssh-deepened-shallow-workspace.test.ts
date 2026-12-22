import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareWorkspaceForSshExecution, restoreWorkspaceFromSshExecution } from "./ssh.js";

// A fake `ssh` that runs the remote command locally; no sshd needed.
describe.skipIf(process.platform === "win32")("ssh restore after the remote went shallower (BLO-64407)", () => {
  const originalPath = process.env.PATH;
  let root: string | undefined;

  afterEach(async () => {
    process.env.PATH = originalPath;
    vi.unstubAllEnvs();
    if (root) await rm(root, { recursive: true, force: true });
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      encoding: "utf8",
    }).trim();

  // A local clone two commits behind `source`, and a remote prepared from it that
  // then does `fetch --depth=1` and commits on top.
  async function deepenedRun() {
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

    // Git's own SSH transport goes through this too, and is refused like a keyless host.
    await writeFile(
      path.join(root, "ssh"),
      [
        "#!/bin/sh",
        "for last; do :; done",
        'case "$last" in git-upload-pack*) echo "Permission denied (publickey)." >&2; exit 255 ;; esac',
        'exec sh -c "$last"',
        "",
      ].join("\n"),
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
    git(remote, "fetch", "--depth=1", pathToFileURL(source).href, "main");
    git(remote, "reset", "--hard", "FETCH_HEAD");
    git(remote, "commit", "--allow-empty", "-m", "from remote");
    return { source, local, remote, spec };
  }

  it("brings back commits made on top of a `fetch --depth=1`", async () => {
    const { local, remote, spec } = await deepenedRun();
    // A boundary that `origin` does not have and HEAD does not reach must be left alone.
    const other = path.join(root!, "other");
    await mkdir(other);
    git(other, "init", "-b", "main");
    git(other, "commit", "--allow-empty", "-m", "unrelated one");
    git(other, "commit", "--allow-empty", "-m", "unrelated two");
    git(remote, "fetch", "--depth=1", pathToFileURL(other).href, "main");

    await restoreWorkspaceFromSshExecution({ spec, localDir: local });
    expect(git(local, "log", "--pretty=%s")).toBe("from remote\nthree\ntwo\none");
  });

  it("retries a GitHub SSH origin over HTTPS and reports both failures", async () => {
    const { local, spec } = await deepenedRun();
    git(local, "remote", "set-url", "origin", "git@github.com:example/example.git");
    // Keeps the retry off the network.
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "file:ssh");

    await expect(restoreWorkspaceFromSshExecution({ spec, localDir: local })).rejects.toThrow(
      /did not send all necessary objects[\s\S]*recovery failed[\s\S]*'https' not allowed/,
    );
  });
});
