import { execFile as execFileCallback, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareSandboxManagedRuntime, type SandboxManagedRuntimeClient } from "./sandbox-managed-runtime.js";

const execFile = promisify(execFileCallback);

// A sandbox client backed by the local filesystem.
const client: SandboxManagedRuntimeClient = {
  makeDir: async (remotePath) => {
    await mkdir(remotePath, { recursive: true });
  },
  writeFile: async (remotePath, bytes) => {
    await writeFile(remotePath, Buffer.from(bytes));
  },
  readFile: async (remotePath) => await readFile(remotePath),
  listFiles: async () => [],
  remove: async (remotePath) => {
    await rm(remotePath, { recursive: true, force: true });
  },
  run: async (command) => {
    await execFile("sh", ["-c", command]);
  },
};

describe.skipIf(process.platform === "win32")("sandbox restore after the sandbox went shallower (BLO-64428)", { timeout: 60_000 }, () => {
  let root: string | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    // git may still be running background maintenance here after a fetch.
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      encoding: "utf8",
    }).trim();

  // A local clone two commits behind `source`, and a sandbox prepared from it
  // that has done `fetch --depth=1` of `source`.
  async function deepenedSandbox(setUpLocal: (local: string) => void = () => {}) {
    root = await mkdtemp(path.join(os.tmpdir(), "sandbox-deepened-"));
    const source = path.join(root, "source");
    const local = path.join(root, "local");
    const remote = path.join(root, "remote");
    await mkdir(source);
    git(source, "init", "-b", "main");
    git(source, "commit", "--allow-empty", "-m", "one");
    git(root, "clone", pathToFileURL(source).href, local);
    setUpLocal(local);
    // Upstream moves on; the local clone has neither of these.
    git(source, "commit", "--allow-empty", "-m", "two");
    git(source, "commit", "--allow-empty", "-m", "three");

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
      client,
      workspaceLocalDir: local,
    });
    git(remote, "fetch", "--depth=1", pathToFileURL(source).href, "main");
    return { local, remote, prepared };
  }

  it("brings back commits made on top of a `fetch --depth=1`", async () => {
    const { local, remote, prepared } = await deepenedSandbox();
    git(remote, "reset", "--hard", "FETCH_HEAD");
    await writeFile(path.join(remote, "run.txt"), "run\n", "utf8");
    git(remote, "add", "run.txt");
    git(remote, "commit", "-m", "from sandbox");

    await prepared.restoreWorkspace();

    expect(git(local, "log", "--pretty=%s")).toBe("from sandbox\nthree\ntwo\none");
    expect(await readFile(path.join(local, "run.txt"), "utf8")).toBe("run\n");
  });

  it("brings back a merge onto a starting commit that origin has never seen", async () => {
    const { local, remote, prepared } = await deepenedSandbox((dir) => {
      git(dir, "commit", "--allow-empty", "-m", "local only");
    });
    git(remote, "merge", "--allow-unrelated-histories", "-m", "merge upstream", "FETCH_HEAD");

    await prepared.restoreWorkspace();

    expect(git(local, "log", "-1", "--pretty=%s")).toBe("merge upstream");
    expect(git(local, "log", "--pretty=%s")).toContain("local only");
  });

  it.each([
    ["is still shallow", false],
    ["has unshallowed", true],
  ])("fetches the starting commit back when the host lost it and the sandbox %s", async (_, unshallow) => {
    const { local, remote, prepared } = await deepenedSandbox((dir) => {
      git(path.join(dir, "..", "source"), "commit", "--allow-empty", "-m", "later");
      git(dir, "pull", "--ff-only");
    });
    const base = git(local, "rev-parse", "HEAD");
    if (unshallow) git(remote, "fetch", "--unshallow", pathToFileURL(path.join(local, "..", "source")).href, "main");
    git(remote, "commit", "--allow-empty", "-m", "from sandbox");
    git(local, "reset", "--hard", "HEAD~1");
    git(local, "update-ref", "-d", "ORIG_HEAD");
    git(local, "remote", "remove", "origin");
    git(local, "reflog", "expire", "--expire=now", "--all");
    git(local, "gc", "--prune=now", "--quiet");
    git(local, "remote", "add", "origin", pathToFileURL(path.join(local, "..", "source")).href);
    expect(() => git(local, "cat-file", "-e", base)).toThrow();
    const hostHead = git(local, "rev-parse", "HEAD");
    const runHead = git(remote, "rev-parse", "HEAD");

    // The host reset the base away, so the commits are kept, not fast-forwarded onto its HEAD.
    const ref = `refs/paperclip/git-sync/conflict/${runHead}`;
    await expect(prepared.restoreWorkspace()).rejects.toThrow(ref);

    expect(git(local, "rev-parse", "HEAD")).toBe(hostHead);
    expect(git(local, "log", "--pretty=%s", ref)).toBe("from sandbox\nlater\none");
  });

  it("does not blame shallow history for a bundle that fails for another reason", async () => {
    const { remote, prepared } = await deepenedSandbox();
    git(remote, "commit", "--allow-empty", "-m", "from sandbox");
    const readRemote = client.readFile;
    vi.spyOn(client, "readFile").mockImplementation(async (remotePath) =>
      remotePath.endsWith("git-delta.bundle") ? Buffer.from("corrupt") : await readRemote(remotePath));

    const error = await prepared.restoreWorkspace().then(() => "", String);

    expect(error).toContain("git-delta.bundle");
    expect(error).not.toContain("Shallow-boundary");
  });
});
