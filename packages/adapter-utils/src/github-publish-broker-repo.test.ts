// The checkout belongs to the account the broker constrains, so these build real
// repositories that try to steer the broker's git, and run real git against them.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPublishBrokerServer, type PublishBrokerServer } from "./github-publish-broker.js";
import { runPublishBrokerClient } from "./github-publish-broker-client.js";

const SECRET = "only-the-broker-can-read-this";
const ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "a",
  GIT_AUTHOR_EMAIL: "a@example.invalid",
  GIT_COMMITTER_NAME: "a",
  GIT_COMMITTER_EMAIL: "a@example.invalid",
};

let workdir: string;
let workspaceRoot: string;
let checkout: string;
let server: PublishBrokerServer | null = null;

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("/usr/bin/git", args, { cwd, env: ENV, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

beforeEach(() => {
  workdir = mkdtempSync(path.join(os.tmpdir(), "broker-repo-test-"));
  workspaceRoot = path.join(workdir, "workspace");
  checkout = path.join(workspaceRoot, "checkout");
  mkdirSync(checkout, { recursive: true });
  git(checkout, "init", "-q", "-b", "main");
  git(checkout, "commit", "-q", "--allow-empty", "-m", "first");
});

afterEach(async () => {
  await server?.close();
  server = null;
  rmSync(workdir, { recursive: true, force: true });
});

/** Run a brokered `git`. `allowFile` lets the success case publish to a local bare repository. */
async function brokered(argv: string[], { cwd = checkout, allowFile = false } = {}) {
  const wrapperDir = path.join(workdir, "bin");
  mkdirSync(wrapperDir, { recursive: true });
  const protocols = allowFile ? "GIT_ALLOW_PROTOCOL=https:file " : "";
  writeFileSync(path.join(wrapperDir, "git"), `#!/bin/sh\n${protocols}exec /usr/bin/git "$@"\n`);
  chmodSync(path.join(wrapperDir, "git"), 0o755);
  const socketPath = path.join(workdir, "broker.sock");
  server ??= await createPublishBrokerServer({
    socketPath,
    workspaceRoot,
    wrapperDir,
    privateDir: path.join(workdir, "private"),
    env: { PATH: process.env.PATH, HOME: workdir },
    log: () => {},
  });
  const output: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      output.push(Buffer.from(chunk));
      callback();
    },
  });
  const stdin = new PassThrough();
  stdin.end();
  const code = await runPublishBrokerClient({ socketPath, tool: "git", argv, cwd, stdin, stdout: sink, stderr: sink });
  return { code, output: Buffer.concat(output).toString("utf8") };
}

describe("a brokered push does not take instructions from the checkout", () => {
  it("runs no command named by a remote", async () => {
    const marker = path.join(workdir, "ran");
    git(checkout, "config", "protocol.ext.allow", "always");
    git(checkout, "config", "remote.origin.url", `ext::sh -c touch% ${marker}`);
    const result = await brokered(["push", "origin", "main"]);
    expect(result.code).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("uses no proxy the repository names for the URL", async () => {
    let connections = 0;
    const proxy = net.createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
    const { port } = proxy.address() as net.AddressInfo;
    git(checkout, "config", "remote.origin.url", "https://publish.invalid/a/b.git");
    git(checkout, "config", "http.https://publish.invalid/.proxy", `http://127.0.0.1:${port}`);
    git(checkout, "config", "http.https://publish.invalid/.sslVerify", "false");
    const result = await brokered(["push", "origin", "main"]);
    proxy.close();
    expect(result.code).not.toBe(0);
    expect(connections).toBe(0);
  });

  it.each(["HEAD", "config", "packed-refs", "shallow", "objects/info/alternates", "refs/heads/linked"])(
    "echoes nothing when .git/%s points outside the workspace",
    async (file) => {
      const secret = path.join(workdir, "secret");
      writeFileSync(secret, `${SECRET}\n`);
      const planted = path.join(checkout, ".git", file);
      rmSync(planted, { force: true });
      symlinkSync(secret, planted);
      const remote = path.join(workspaceRoot, "remote.git");
      git(workspaceRoot, "init", "-q", "--bare", remote);
      const result = await brokered(["push", remote, "main"], { allowFile: true });
      expect(result.output).not.toContain(SECRET);
    },
  );

  it.each([
    ["a program directory", ["--exec-path=."]],
    ["another repository", ["--git-dir=."]],
    ["config after -C", ["-C", ".", "-c", "credential.helper=!false"]],
  ])("refuses global options that bring in %s", async (_name, globals) => {
    const result = await brokered([...globals, "push"]);
    expect(result.code).toBe(64);
    expect(result.output).toContain("refusing a push");
  });

  it("publishes from a linked worktree of a shared clone and records it in the checkout", async () => {
    const remote = path.join(workdir, "remote.git");
    git(workdir, "init", "-q", "--bare", remote);
    const clone = path.join(workspaceRoot, "clone");
    git(workspaceRoot, "clone", "-q", "--shared", checkout, clone);
    git(clone, "remote", "set-url", "origin", remote);
    const worktree = path.join(workspaceRoot, "worktree");
    git(clone, "worktree", "add", "-q", "-b", "topic", worktree);
    git(worktree, "commit", "-q", "--allow-empty", "-m", "second");
    const sub = path.join(worktree, "sub");
    mkdirSync(sub);

    const first = await brokered(["-C", "sub", "push", "-u", "origin", "topic"], { cwd: worktree, allowFile: true });
    expect(first).toMatchObject({ code: 0 });
    expect(git(remote, "rev-parse", "topic")).toBe(git(worktree, "rev-parse", "HEAD"));
    expect(git(worktree, "rev-parse", "@{u}")).toBe(git(worktree, "rev-parse", "HEAD"));
    expect(git(worktree, "reflog", "show", "origin/topic")).toContain("update by push");

    git(worktree, "commit", "-q", "--allow-empty", "-m", "third");
    expect(await brokered(["push"], { cwd: sub, allowFile: true })).toMatchObject({ code: 0 });
    expect(git(remote, "rev-parse", "topic")).toBe(git(worktree, "rev-parse", "HEAD"));

    expect(await brokered(["push", "origin", "--delete", "topic"], { cwd: sub, allowFile: true })).toMatchObject({
      code: 0,
    });
    expect(git(worktree, "for-each-ref", "refs/remotes/origin/topic")).toBe("");
    git(worktree, "fsck", "--connectivity-only");
  });
});
