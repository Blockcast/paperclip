// The checkout belongs to the account the broker constrains, so these build real
// repositories that try to steer the broker's git, and run real git against them.

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Lets a test see what the broker listed, and change the checkout in the middle of a walk.
const listings: string[] = [];
let afterStep: ((reached: string) => void) | null = null;
let linkFails: string | null = null; // errno code that every linkSync call reports
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const named = (file: unknown) => {
    try {
      return fs.realpathSync(file as string);
    } catch {
      return String(file);
    }
  };
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args);
      afterStep?.(named(`/proc/self/fd/${fd}`));
      return fd;
    },
    lstatSync: ((file: string, options: never) => {
      const stat = fs.lstatSync(file, options);
      afterStep?.(named(file));
      return stat;
    }) as typeof fs.lstatSync,
    linkSync: (...args: Parameters<typeof fs.linkSync>) => {
      if (linkFails) throw Object.assign(new Error(linkFails), { code: linkFails });
      return fs.linkSync(...args);
    },
    readdirSync: ((file: string, options: never) => {
      listings.push(named(file));
      return fs.readdirSync(file, options);
    }) as typeof fs.readdirSync,
  };
});

import { createPublishBrokerServer, type PublishBrokerServer } from "./github-publish-broker.js";
import { createBrokerGitDir } from "./github-publish-broker-repo.js";
import { runPublishBrokerClient } from "./github-publish-broker-client.js";
import { encodeFrame, ServerFrameKind } from "./github-publish-broker-protocol.js";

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
async function brokered(
  argv: string[],
  { cwd = checkout, allowFile = false, tool = "", scratchRoot = undefined as string | undefined } = {},
) {
  const wrapperDir = path.join(workdir, "bin");
  mkdirSync(wrapperDir, { recursive: true });
  const protocols = allowFile ? "GIT_ALLOW_PROTOCOL=https:file " : "";
  // Records the config the broker's git ran with, which is gone once the push returns.
  const seen = `/usr/bin/git config --list > '${path.join(workdir, "seen-config")}'\n`;
  writeFileSync(path.join(wrapperDir, "git"), `#!/bin/sh\n${tool || `${seen}${protocols}exec /usr/bin/git "$@"`}\n`);
  chmodSync(path.join(wrapperDir, "git"), 0o755);
  const socketPath = path.join(workdir, "broker.sock");
  server ??= await createPublishBrokerServer({
    socketPath,
    workspaceRoot,
    scratchRoot,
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

  const bare = (name: string) => {
    const dir = path.join(workspaceRoot, name);
    git(workspaceRoot, "init", "-q", "--bare", dir);
    return dir;
  };
  const tip = (repo: string) => git(repo, "rev-parse", "main");

  it("echoes nothing from a text file planted beside the packs", async () => {
    const secret = path.join(workdir, "secret");
    writeFileSync(secret, `${SECRET}-${"x".repeat(40)}\n`);
    const chain = path.join(checkout, ".git", "objects", "pack", "multi-pack-index.d");
    mkdirSync(chain, { recursive: true });
    symlinkSync(secret, path.join(chain, "multi-pack-index-chain"));
    const result = await brokered(["push", bare("remote.git"), "main"], { allowFile: true });
    expect(result).toMatchObject({ code: 0 });
    expect(result.output).not.toContain(SECRET);
  });

  it("never maintains the checkout's object store", async () => {
    await brokered(["push", bare("remote.git"), "main"], { allowFile: true });
    const seen = readFileSync(path.join(workdir, "seen-config"), "utf8");
    expect(seen).toContain("gc.auto=0\n");
    expect(seen).toContain("maintenance.auto=false\n");
  });

  it("ignores the global config under HOME", async () => {
    let connections = 0;
    const proxy = net.createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
    const { port } = proxy.address() as net.AddressInfo;
    writeFileSync(
      path.join(workdir, ".gitconfig"),
      `[http "https://publish.invalid/"]\n\tproxy = http://127.0.0.1:${port}\n`,
    );
    await brokered(["push", "https://publish.invalid/a/b.git", "main"]);
    proxy.close();
    expect(connections).toBe(0);
  });

  it("ignores a global config left in the broker's private directory", async () => {
    let connections = 0;
    const proxy = net.createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
    const { port } = proxy.address() as net.AddressInfo;
    const planted = `[http "https://publish.invalid/"]\n\tproxy = http://127.0.0.1:${port}\n`;
    mkdirSync(path.join(workdir, "private", ".config", "git"), { recursive: true });
    writeFileSync(path.join(workdir, "private", ".gitconfig"), planted);
    writeFileSync(path.join(workdir, "private", ".config", "git", "config"), planted);
    await brokered(["push", "https://publish.invalid/a/b.git", "main"]);
    proxy.close();
    expect(connections).toBe(0);
  });

  it("reads a relative alternate from where a linked object directory really is, as git does", async () => {
    const clone = path.join(workspaceRoot, "borrower");
    git(workspaceRoot, "clone", "-q", "--shared", checkout, clone);
    const moved = path.join(workspaceRoot, "store", "a", "b", "objects");
    mkdirSync(path.dirname(moved), { recursive: true });
    renameSync(path.join(clone, ".git", "objects"), moved);
    symlinkSync(moved, path.join(clone, ".git", "objects"));
    writeFileSync(
      path.join(moved, "info", "alternates"),
      `${path.relative(moved, path.join(checkout, ".git", "objects"))}\n`,
    );
    const remote = bare("remote.git");
    const result = await brokered(["push", remote, "main"], { cwd: clone, allowFile: true });
    expect(result).toMatchObject({ code: 0 });
    expect(tip(remote)).toBe(tip(checkout));
  });

  it("follows a link before the `..` after it in an include path, as git does", async () => {
    const elsewhere = path.join(workspaceRoot, "elsewhere");
    mkdirSync(path.join(elsewhere, "sub"), { recursive: true });
    symlinkSync(path.join(elsewhere, "sub"), path.join(checkout, ".git", "link"));
    writeFileSync(path.join(elsewhere, "extra"), `[remote "origin"]\n\tpushurl = ${bare("other.git")}\n`);
    git(checkout, "config", "include.path", "link/../extra");
    const result = await brokered(["push", bare("remote.git"), "main"], { allowFile: true });
    expect(result.code).toBe(64);
    expect(result.output).toContain("included config file");
  });

  it("follows a link before the `..` after it in a `gitdir:` pointer", async () => {
    const elsewhere = path.join(workspaceRoot, "elsewhere");
    mkdirSync(path.join(elsewhere, "sub"), { recursive: true });
    const pointed = path.join(workspaceRoot, "pointed");
    git(workspaceRoot, "clone", "-q", `--separate-git-dir=${path.join(elsewhere, "store")}`, checkout, pointed);
    symlinkSync(path.join(elsewhere, "sub"), path.join(pointed, "link"));
    writeFileSync(path.join(pointed, ".git"), "gitdir: link/../store\n");
    const remote = bare("remote.git");
    expect(await brokered(["push", remote, "main"], { cwd: pointed, allowFile: true })).toMatchObject({ code: 0 });
    expect(tip(remote)).toBe(tip(checkout));
  });

  it("refuses a `gitdir:` pointer of PATH_MAX bytes before resolving it (BLO-69149)", async () => {
    const pointed = path.join(workspaceRoot, "pointed");
    mkdirSync(pointed);
    writeFileSync(path.join(pointed, ".git"), `gitdir: ${"a/".repeat(2100)}\n`);
    const result = await brokered(["push", "origin", "main"], { cwd: pointed });
    expect(result.code).toBe(64);
    expect(result.output).toContain("too long a path");
  });

  it("does not echo a checkout-controlled path in a refusal (BLO-69149)", async () => {
    const pointed = path.join(workspaceRoot, "pointed-echo");
    mkdirSync(pointed);
    writeFileSync(path.join(pointed, ".git"), "gitdir: /proc/self/secret-marker-69149\n");
    const result = await brokered(["push", "origin", "main"], { cwd: pointed });
    expect(result.code).toBe(64);
    expect(result.output).toContain("outside the shared workspace");
    expect(result.output).not.toContain("secret-marker-69149");
  });

  it("refuses ref directories whose links cost too many lookups to resolve (BLO-69149)", () => {
    const deep = path.join(workspaceRoot, ...Array<string>(400).fill("a"));
    mkdirSync(deep, { recursive: true });
    const heads = path.join(checkout, ".git", "refs", "heads");
    for (let i = 0; i < 20; i++) symlinkSync(deep, path.join(heads, `deep${i}`));
    const privateDir = path.join(workdir, "private-69149");
    mkdirSync(privateDir);
    const make = (walkLookupBudget?: number) =>
      createBrokerGitDir({ cwd: checkout, workspaceRoot, privateDir, pushArgs: ["push", "origin", "main"], walkLookupBudget });
    expect(() => make(10_000)).toThrow(/this checkout: its git directories take too many filesystem lookups/);
    make().cleanup(); // the default allowance admits the same repository
  });

  it("lets a later `submodule.recurse=false` win, but not one from an included file", async () => {
    const remote = bare("remote.git");
    git(checkout, "config", "push.recurseSubmodules", "check");
    git(checkout, "config", "submodule.recurse", "false");
    expect(await brokered(["push", remote, "main"], { allowFile: true })).toMatchObject({ code: 0 });
    writeFileSync(path.join(checkout, ".git", "extra"), "[submodule]\n\trecurse = false\n");
    git(checkout, "config", "include.path", "extra");
    expect((await brokered(["push", remote, "main"], { allowFile: true })).code).toBe(64);
  });

  it.each([
    ["asked on the command line", ["--recurse-submodules=check"], [] as string[]],
    ["asked by config", [], ["submodule.recurse", "true"]],
  ])("refuses a push that would recurse into submodules, %s", async (_name, flags, config) => {
    if (config.length) git(checkout, "config", ...config);
    const remote = bare("remote.git");
    const refused = await brokered(["push", ...flags, remote, "main"], { allowFile: true });
    expect(refused.code).toBe(64);
    expect(refused.output).toContain("submodule");
    const allowed = await brokered(["push", "--no-recurse-submodules", remote, "main"], { allowFile: true });
    expect(allowed).toMatchObject({ code: 0 });
  });

  it("follows url rewrites and the worktree's own config", async () => {
    const remote = bare("remote.git");
    git(checkout, "config", "url." + workspaceRoot + "/.pushInsteadOf", "short:");
    git(checkout, "config", "extensions.worktreeConfig", "true");
    git(checkout, "config", "--worktree", "remote.origin.url", "short:remote.git");
    expect(await brokered(["push", "origin", "main"], { allowFile: true })).toMatchObject({ code: 0 });
    expect(tip(remote)).toBe(tip(checkout));
  });

  it("refuses an included file that says where to push, and allows any other", async () => {
    const remote = bare("remote.git");
    const included = path.join(checkout, ".git", "extra");
    git(checkout, "config", "include.path", "extra");
    writeFileSync(included, "[core]\n\tautocrlf = false\n");
    expect(await brokered(["push", remote, "main"], { allowFile: true })).toMatchObject({ code: 0 });
    writeFileSync(included, `[remote "origin"]\n\tpushurl = ${remote}\n`);
    expect((await brokered(["push", remote, "main"], { allowFile: true })).code).toBe(64);
  });

  it("changes directory through each -C in turn, as git does", async () => {
    const other = path.join(workspaceRoot, "other");
    git(workspaceRoot, "clone", "-q", checkout, other);
    git(other, "commit", "-q", "--allow-empty", "-m", "only in other");
    mkdirSync(path.join(other, "sub"));
    symlinkSync(path.join(other, "sub"), path.join(checkout, "dep"));
    const remote = bare("remote.git");
    expect(await brokered(["-C", "dep/..", "push", remote, "main"], { allowFile: true })).toMatchObject({ code: 0 });
    expect(tip(remote)).toBe(tip(other));
  });

  it("says so when the checkout cannot record the push", async () => {
    git(checkout, "remote", "add", "origin", bare("remote.git"));
    writeFileSync(path.join(checkout, ".git", "config.lock"), "");
    const result = await brokered(["push", "-u", "origin", "main"], { allowFile: true });
    expect(result.code).toBe(0);
    expect(result.output).toContain("warning: could not record this push");
  });

  it("keeps a key-shaped ref name out of that warning", async () => {
    // Assembled at runtime, so no key-shaped literal sits in the source.
    const key = ["gh", `p_${"Ab1c".repeat(10)}`].join("");
    git(checkout, "remote", "add", "origin", bare("remote.git"));
    git(checkout, "branch", key);
    mkdirSync(path.join(checkout, ".git", "refs", "remotes", "origin"), { recursive: true });
    writeFileSync(path.join(checkout, ".git", "refs", "remotes", "origin", `${key}.lock`), "");
    const result = await brokered(["push", "origin", key], { allowFile: true });
    const warning = result.output.split("warning: could not record this push")[1];
    expect(warning).toBeDefined();
    expect(warning).not.toContain(key);
  });

  it("refuses an environment that names another repository", async () => {
    const other = path.join(workspaceRoot, "other");
    git(workspaceRoot, "clone", "-q", checkout, other);
    const remote = bare("remote.git");
    process.env.GIT_DIR = path.join(other, ".git");
    try {
      expect((await brokered(["push", remote, "main"], { allowFile: true })).code).toBe(64);
      process.env.GIT_DIR = path.join(checkout, ".git");
      expect(await brokered(["push", remote, "main"], { allowFile: true })).toMatchObject({ code: 0 });
    } finally {
      delete process.env.GIT_DIR;
    }
  });

  it("refuses an environment whose repository cannot be looked up", async () => {
    process.env.GIT_DIR = path.join(workdir, "no-such-repository");
    try {
      // Not a repository, so the lookup without the variable prints nothing either.
      const result = await brokered(["push"], { cwd: workspaceRoot });
      expect(result.code).toBe(64);
      expect(result.output).toContain("GIT_DIR or GIT_COMMON_DIR");
    } finally {
      delete process.env.GIT_DIR;
    }
  });

  /** `x` packed at the first commit, `main` one commit on, and a loose `x` holding `loose`. */
  const staleRef = (loose: string) => {
    git(checkout, "branch", "x");
    git(checkout, "pack-refs", "--all");
    git(checkout, "commit", "-q", "--allow-empty", "-m", "second");
    writeFileSync(path.join(checkout, ".git", "refs", "heads", "x"), loose);
  };
  const branches = (repo: string) => git(repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");

  it.each([
    ["empty", ""],
    ["zero-filled", "\0".repeat(41)],
    ["not a ref", "x\n"],
  ])("does not fall back to the packed value when the loose ref is %s", async (_name, loose) => {
    staleRef(loose);
    const remote = bare("remote.git");
    const result = await brokered(["push", remote, "x"], { allowFile: true });
    expect(result.code).not.toBe(0);
    expect(branches(remote)).toBe("");
  });

  it("pushes a symbolic branch where git would", async () => {
    staleRef("ref: refs/heads/main\n");
    const local = bare("local.git");
    git(checkout, "push", "-q", local, "x");
    const remote = bare("remote.git");
    expect(await brokered(["push", remote, "x"], { allowFile: true })).toMatchObject({ code: 0 });
    expect(branches(remote)).toBe(branches(local));
  });

  it("follows a linked refs directory, as git does", async () => {
    git(checkout, "branch", "x");
    git(checkout, "pack-refs", "--all");
    git(checkout, "commit", "-q", "--allow-empty", "-m", "second");
    git(checkout, "branch", "-f", "x", "main");
    const heads = path.join(checkout, ".git", "refs", "heads");
    const shared = path.join(workspaceRoot, "shared-heads");
    renameSync(heads, shared);
    symlinkSync(shared, heads);
    const remote = bare("remote.git");
    expect(await brokered(["push", remote, "x"], { allowFile: true })).toMatchObject({ code: 0 });
    expect(git(remote, "rev-parse", "x")).toBe(tip(checkout));
  });

  it.each(["refs", "refs/heads"])("lists no `%s` linked from outside the workspace", async (name) => {
    const linked = path.join(checkout, ".git", name);
    const outside = path.join(workdir, "outside-refs");
    renameSync(linked, outside);
    symlinkSync(outside, linked);
    const result = await brokered(["push", "origin", "main"]);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("ref directories is outside the shared workspace");
  });

  it("refuses links that fan ref directories out without end", async () => {
    // A hundred links to one directory of a thousand names: over the cap after about a hundred listings.
    // Dot names are counted but never opened, so the test stays fast.
    const wide = path.join(workspaceRoot, "wide");
    const fan = path.join(workspaceRoot, "fan");
    mkdirSync(wide);
    mkdirSync(fan);
    for (let name = 0; name < 1000; name += 1) writeFileSync(path.join(wide, `.${name}`), "");
    for (let link = 0; link < 100; link += 1) symlinkSync(wide, path.join(fan, `${link}`));
    symlinkSync(fan, path.join(checkout, ".git", "refs", "heads", "fan"));
    const result = await brokered(["push", "origin", "main"]);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("too many refs");
  });

  // The climb passes directories the listing still holds, which must stay open.
  it("follows a ref link that climbs with `..`, then reads on beside it", async () => {
    const heads = path.join(checkout, ".git", "refs", "heads");
    const shared = path.join(workspaceRoot, "shared");
    mkdirSync(shared);
    writeFileSync(path.join(shared, "topic"), `${tip(checkout)}\n`);
    symlinkSync(path.relative(heads, shared), path.join(heads, "up"));
    const remote = bare("remote.git");
    expect(await brokered(["push", remote, "main", "up/topic"], { allowFile: true })).toMatchObject({ code: 0 });
    expect(git(remote, "rev-parse", "up/topic")).toBe(tip(checkout));
    expect(tip(remote)).toBe(tip(checkout));
  });

  // The link count carries from each ref directory into the ones listed under it.
  it("refuses a ref directory linked into itself", async () => {
    symlinkSync(".", path.join(checkout, ".git", "refs", "heads", "self"));
    const result = await brokered(["push", "origin", "main"]);
    expect(result.code).toBe(64);
    expect(result.output).toContain("cannot be resolved");
  });

  it("refuses a working directory nested too deeply to walk", async () => {
    const cwd = path.join(checkout, ...Array<string>(512).fill("d"));
    mkdirSync(cwd, { recursive: true });
    const result = await brokered(["push", "origin", "main"], { cwd });
    expect(result.code).toBe(64);
    expect(result.output).toContain("nested too deeply");
  });

  it("refuses a loose ref too long to be one", async () => {
    writeFileSync(path.join(checkout, ".git", "refs", "heads", "long"), `${tip(checkout)} ${"x".repeat(5000)}\n`);
    const result = await brokered(["push", bare("remote.git"), "main"], { allowFile: true });
    expect(result.code).toBe(64);
    expect(result.output).toContain("too large");
  });

  it("ignores the files under `refs/` that git ignores, whatever their size", async () => {
    for (const name of [".DS_Store", "main.lock"]) {
      writeFileSync(path.join(checkout, ".git", "refs", "heads", name), "x".repeat(5000));
    }
    const remote = bare("remote.git");
    expect(await brokered(["push", remote, "main"], { allowFile: true })).toMatchObject({ code: 0 });
    expect(tip(remote)).toBe(tip(checkout));
  });

  // A stand-in push that leaves more in the broker's own git directory than the checkout may hold.
  it("records a push whose own directory passes the ref cap", async () => {
    const tool = `for d in 0 1 2 3 4 5; do mkdir "$GIT_DIR/fan-$d"; done
for d in 0 1 2 3 4; do for l in 0 1 2 3 4 5 6 7 8 9; do ln -s "$GIT_DIR/fan-$((d + 1))" "$GIT_DIR/fan-$d/$l"; done; done
ln -s "$GIT_DIR/fan-0" "$GIT_DIR/refs/fan"`;
    const result = await brokered(["push", "origin", "main"], { tool });
    expect(result).toEqual({ code: 0, output: "" });
  }, 180_000);

  it("stops recording a push whose own directory fans out without end", async () => {
    // 1,001 links to one directory of 1,000 names git ignores: cheap to walk, and past 10^6 entries.
    const tool = `mkdir "$GIT_DIR/leaf" "$GIT_DIR/refs/fan"
(cd "$GIT_DIR/leaf" && seq -f .%g 1000 | xargs touch)
for l in $(seq 1001); do ln -s "$GIT_DIR/leaf" "$GIT_DIR/refs/fan/$l"; done`;
    const result = await brokered(["push", "origin", "main"], { tool });
    expect(result.code).toBe(0);
    expect(result.output).toContain("could not record this push");
  }, 60_000);

  it("still reports the exit code when the changed refs do not fit a frame", async () => {
    const tool = `seq 60000 | sed "s|.*|${tip(checkout)} refs/remotes/origin/${"b".repeat(100)}-&|" > "$GIT_DIR/packed-refs"`;
    const result = await brokered(["push", "origin", "main"], { tool });
    expect(result.code).toBe(0);
    expect(result.output).toContain("could not record this push");
  }, 60_000);

  it("refuses an endless alternates list", async () => {
    writeFileSync(path.join(checkout, ".git", "objects", "info", "alternates"), "missing\n".repeat(200));
    const result = await brokered(["push", bare("remote.git"), "main"], { allowFile: true });
    expect(result.code).toBe(64);
    expect(result.output).toContain("too many alternates");
  });

  // root lists a directory whatever its mode
  it.skipIf(process.getuid?.() === 0)("refuses refs it cannot list", async () => {
    const heads = path.join(checkout, ".git", "refs", "heads");
    chmodSync(heads, 0o100);
    try {
      const result = await brokered(["push", bare("remote.git"), "main"], { allowFile: true });
      expect(result.code).toBe(64);
      expect(result.output).toContain("cannot be listed");
    } finally {
      chmodSync(heads, 0o755);
    }
  });

  /** Move the checkout's objects into a store that only an alternates chain or list reaches. */
  const borrowObjects = (link: (objects: string, store: string) => void) => {
    const objects = path.join(checkout, ".git", "objects");
    const store = path.join(workspaceRoot, "store");
    renameSync(objects, store);
    mkdirSync(path.join(objects, "info"), { recursive: true });
    link(objects, store);
  };
  const listAlternates = (objects: string, alternates: string[]) => {
    mkdirSync(path.join(objects, "info"), { recursive: true });
    writeFileSync(path.join(objects, "info", "alternates"), alternates.map((dir) => `${dir}\n`).join(""));
  };
  const emptyStores = (count: number) =>
    Array.from({ length: count }, (_, index) => {
      const dir = path.join(workspaceRoot, `empty-${index}`);
      mkdirSync(dir);
      return dir;
    });

  it.each([
    ["listed side by side", (objects: string, store: string) => listAlternates(objects, [...emptyStores(8), store])],
    [
      "nested as deeply as git follows",
      (objects: string, store: string) => {
        const chain = [objects, ...emptyStores(5), store];
        chain.slice(0, -1).forEach((dir, index) => listAlternates(dir, [chain[index + 1]!]));
      },
    ],
  ])("reads every alternate git reads, %s", async (_name, link) => {
    borrowObjects(link);
    git(checkout, "cat-file", "-e", "HEAD");
    const remote = bare("remote.git");
    expect(await brokered(["push", remote, "main"], { allowFile: true })).toMatchObject({ code: 0 });
    expect(tip(remote)).toBe(tip(checkout));
  });

  it("publishes when the workspace root is `/`", async () => {
    const remote = bare("remote.git");
    borrowObjects((objects, store) => listAlternates(objects, [`/..${store}`]));
    workspaceRoot = "/";
    expect(await brokered(["push", remote, "main"], { allowFile: true })).toMatchObject({ code: 0 });
    expect(tip(remote)).toBe(tip(checkout));
  });

  it.each(["pack", "ab"])("refuses a `%s` object directory linked from outside the workspace", async (name) => {
    const outside = path.join(workdir, "outside-objects");
    mkdirSync(outside);
    const planted = path.join(checkout, ".git", "objects", name);
    rmSync(planted, { recursive: true, force: true });
    symlinkSync(outside, planted);
    const result = await brokered(["push", bare("remote.git"), "main"], { allowFile: true });
    expect(result.code).toBe(64);
    expect(result.output).toContain("object store is outside");
  });

  it("hands the pre-push scan no checkout key that names a program", async () => {
    git(checkout, "config", "log.showSignature", "true");
    git(checkout, "config", "gpg.program", "/nonexistent");
    git(checkout, "config", "diff.submodule", "diff");
    git(checkout, "config", "core.sshCommand", "/nonexistent");
    git(checkout, "config", "core.fsmonitor", "/nonexistent");
    const result = await brokered(["push", bare("remote.git"), "main"], { allowFile: true });
    expect(result.code).toBe(0);
    const seen = readFileSync(path.join(workdir, "seen-config"), "utf8");
    expect(seen).toContain("core.bare=true");
    expect(seen).not.toMatch(/^(log\.|gpg\.|diff\.|core\.sshcommand|core\.fsmonitor)/m);
  });

  it("refuses an object store outside the workspace", async () => {
    const outside = path.join(workdir, "outside-objects");
    const objects = path.join(checkout, ".git", "objects");
    renameSync(objects, outside);
    symlinkSync(outside, objects);
    const result = await brokered(["push", bare("remote.git"), "main"], { allowFile: true });
    expect(result.code).toBe(64);
    expect(result.output).toContain("object store is outside");
  });

  it.each(["loose object", "pack"])("refuses a linked %s", async (kind) => {
    const objects = path.join(checkout, ".git", "objects");
    let file: string;
    if (kind === "pack") {
      git(checkout, "repack", "-q", "-a", "-d");
      file = path.join(objects, "pack", readdirSync(path.join(objects, "pack")).find((name) => name.endsWith(".pack"))!);
    } else {
      const oid = tip(checkout);
      file = path.join(objects, oid.slice(0, 2), oid.slice(2));
    }
    const outside = path.join(workdir, "outside-file");
    renameSync(file, outside);
    symlinkSync(outside, file);
    const result = await brokered(["push", bare("remote.git"), "main"], { allowFile: true });
    expect(result.code).toBe(64);
    expect(result.output).toContain("holds linked files");
  });

  it("does not follow an object file linked after the broker copied the store", () => {
    const objects = path.join(checkout, ".git", "objects");
    const oid = tip(checkout);
    const file = path.join(objects, oid.slice(0, 2), oid.slice(2));
    const privateDir = path.join(workdir, "private-link-window");
    const brokerDir = createBrokerGitDir({ cwd: checkout, workspaceRoot, privateDir, pushArgs: ["push", "origin", "main"] });
    const outside = path.join(workdir, "outside-file");
    renameSync(file, outside);
    symlinkSync(outside, file);
    expect(lstatSync(path.join(brokerDir.gitDir, "objects", oid.slice(0, 2), oid.slice(2))).isFile()).toBe(true);
    brokerDir.cleanup();
  });

  describe("object files in the broker's directory", () => {
    const build = () => {
      const oid = tip(checkout);
      const src = path.join(checkout, ".git", "objects", oid.slice(0, 2), oid.slice(2));
      const dir = createBrokerGitDir({ cwd: checkout, workspaceRoot, privateDir: path.join(workdir, "private-objects"), pushArgs: ["push", "origin", "main"] });
      return { src, dir, copy: path.join(dir.gitDir, "objects", oid.slice(0, 2), oid.slice(2)), fan: path.join(dir.gitDir, "objects", oid.slice(0, 2)) };
    };
    afterEach(() => {
      linkFails = null;
      afterStep = null;
    });

    it("copies the bytes where a hard link is refused", () => {
      linkFails = "EXDEV";
      const { src, dir, copy } = build();
      expect(lstatSync(copy).isFile()).toBe(true);
      expect(lstatSync(copy).ino).not.toBe(lstatSync(src).ino);
      expect(readFileSync(copy).equals(readFileSync(src))).toBe(true);
      dir.cleanup();
    });

    it("skips a file that vanished before it was linked", () => {
      linkFails = "ENOENT";
      const { dir, fan } = build();
      expect(readdirSync(fan)).toEqual([]);
      dir.cleanup();
    });

    it("takes the file from the directory it checked when a parent is swapped after the check", () => {
      const oid = tip(checkout);
      const fan = path.join(checkout, ".git", "objects", oid.slice(0, 2));
      const outside = path.join(workdir, "outside-fan");
      mkdirSync(outside);
      writeFileSync(path.join(outside, oid.slice(2)), "outside");
      const original = readFileSync(path.join(fan, oid.slice(2)));
      let swapped = false;
      afterStep = (reached) => {
        if (swapped || reached !== fan) return;
        swapped = true;
        renameSync(fan, `${fan}.moved`);
        symlinkSync(outside, fan);
      };
      const { dir, copy } = build();
      expect(swapped).toBe(true);
      expect(readFileSync(copy).equals(original)).toBe(true);
      dir.cleanup();
    });
  });

  const gitFile = (...parts: string[]) => path.join(checkout, ".git", ...parts);
  const inSub = (link: (dotGit: string) => void) => {
    mkdirSync(path.join(checkout, "sub"));
    link(path.join(checkout, "sub", ".git"));
    return path.join(checkout, "sub");
  };
  it.each<[string, (outside: string) => string | void]>([
    ["an include path", (outside) => void git(checkout, "config", "include.path", outside)],
    ["`commondir`", (outside) => writeFileSync(gitFile("commondir"), `${outside}\n`)],
    ["a linked ref", (outside) => symlinkSync(outside, gitFile("refs", "heads", "linked"))],
    ["an alternate", (outside) => writeFileSync(gitFile("objects", "info", "alternates"), `${outside}\n`)],
    ["a `gitdir:` pointer", (outside) => inSub((dotGit) => writeFileSync(dotGit, `gitdir: ${outside}\n`))],
    ["a linked `.git`", (outside) => inSub((dotGit) => symlinkSync(outside, dotGit))],
  ])("cannot tell whether %s outside the workspace exists", async (_name, plant) => {
    const outside = path.join(workdir, "outside-path");
    const cwd = plant(outside) || checkout;
    const push = () => brokered(["push", bare("remote.git"), "main"], { cwd, allowFile: true });
    const missing = await push();
    mkdirSync(outside);
    const asDirectory = await push();
    rmSync(outside, { recursive: true });
    writeFileSync(outside, "");
    expect(missing.code).toBe(64);
    expect(missing.output).toContain("is outside the shared workspace");
    expect(asDirectory).toEqual(missing);
    expect(await push()).toEqual(missing);
  });

  it("does not look through a link whose target is not UTF-8", async () => {
    const outside = path.join(workdir, "outside-path");
    const raw = Buffer.concat([Buffer.from(`${gitFile()}/`), Buffer.from([0xff])]);
    symlinkSync(raw, gitFile("linked"));
    symlinkSync(outside, raw);
    // What the lossy decoding of that target names.
    writeFileSync(gitFile("\ufffd"), "");
    git(checkout, "config", "include.path", "linked");
    const push = () => brokered(["push", bare("remote.git"), "main"], { allowFile: true });
    const missing = await push();
    writeFileSync(outside, "");
    expect(missing.code).toBe(64);
    expect(await push()).toEqual(missing);
  });

  it("refuses a path longer than the kernel would open", async () => {
    git(checkout, "config", "include.path", `${"./".repeat(2048)}absent`);
    const result = await brokered(["push", bare("remote.git"), "main"], { allowFile: true });
    expect(result.code).toBe(64);
    expect(result.output).toContain("has too long a path");
  });

  it("counts link targets toward the path length", async () => {
    // Each link is short enough to make; together they pass what the kernel takes in one path.
    for (let index = 0; index < 8; index += 1) {
      symlinkSync(`${"./".repeat(300)}${index + 1 < 8 ? `chain-${index + 1}` : "absent"}`, gitFile(`chain-${index}`));
    }
    git(checkout, "config", "include.path", "chain-0");
    const result = await brokered(["push", bare("remote.git"), "main"], { allowFile: true });
    expect(result.code).toBe(64);
    expect(result.output).toContain("has too long a path");
  });

  it("lists a directory that many object names link to once", async () => {
    const objects = gitFile("objects");
    mkdirSync(path.join(objects, "shared"));
    const names = [...Array(256).keys()].map((n) => n.toString(16).padStart(2, "0"));
    for (const name of names) {
      if (!existsSync(path.join(objects, name))) symlinkSync("shared", path.join(objects, name));
    }
    listings.length = 0;
    expect(await brokered(["push", bare("remote.git"), "main"], { allowFile: true })).toMatchObject({ code: 0 });
    expect(listings.filter((dir) => dir.endsWith("/objects/shared"))).toHaveLength(1);
  });

  it("does not look through a directory swapped for a link after it was checked", async () => {
    const inside = gitFile("swapped");
    mkdirSync(inside);
    writeFileSync(path.join(inside, "extra"), "");
    git(checkout, "config", "include.path", "swapped/extra");
    const outside = path.join(workdir, "outside-dir");
    mkdirSync(outside);
    // Swaps the directory between the walk reaching it and the step below it.
    const push = async () => {
      afterStep = (reached) => {
        if (reached !== inside) return;
        afterStep = null;
        renameSync(inside, `${inside}-moved`);
        symlinkSync(outside, inside);
      };
      const result = await brokered(["push", bare("remote.git"), "main"], { allowFile: true });
      expect(afterStep).toBeNull();
      rmSync(inside);
      renameSync(`${inside}-moved`, inside);
      return result.code;
    };
    const missing = await push();
    writeFileSync(path.join(outside, "extra"), "");
    expect([missing, await push()]).toEqual([0, 0]);
  });

  it("ignores an included file that is missing inside the workspace", async () => {
    git(checkout, "config", "include.path", "../absent");
    expect(await brokered(["push", bare("remote.git"), "main"], { allowFile: true })).toMatchObject({ code: 0 });
  });

  // git allows a no-break space in a ref name, at the end too.
  it.each(["loose", "packed"])("pushes a %s branch with a no-break space in its name", async (kind) => {
    const branch = "topic\u00a0x\u00a0";
    git(checkout, "checkout", "-q", "-b", branch);
    git(checkout, "symbolic-ref", "refs/heads/alias", `refs/heads/${branch}`);
    if (kind === "packed") git(checkout, "pack-refs", "--all");
    const remote = bare("remote.git");
    expect(await brokered(["push", remote, branch], { allowFile: true })).toMatchObject({ code: 0 });
    expect(git(remote, "rev-parse", `refs/heads/${branch}`)).toBe(tip(checkout));
    expect(await brokered(["push", remote, "alias:refs/heads/copy"], { allowFile: true })).toMatchObject({ code: 0 });
  });

  it("keeps the exit code when input arrives after it", async () => {
    const socketPath = path.join(workdir, "exit.sock");
    const exit = encodeFrame(ServerFrameKind.EXIT, Buffer.from(JSON.stringify({ code: 7 })));
    const fake = net.createServer((socket) => socket.end(exit));
    await new Promise<void>((resolve) => fake.listen(socketPath, resolve));
    const stdin = new PassThrough();
    const connect = (target: string) => {
      const socket = net.connect(target);
      socket.on("end", () => queueMicrotask(() => stdin.emit("data", Buffer.from("late"))));
      return socket;
    };
    try {
      await expect(
        runPublishBrokerClient({ socketPath, tool: "gh", argv: [], cwd: checkout, stdin, connect }),
      ).resolves.toBe(7);
    } finally {
      fake.close();
    }
  });
});

// BLO-68357: run isolation clones `--shared` onto the pod's scratch volume, so the checkout and the
// objects it borrows are under different roots.
describe("a run-isolated checkout on the scratch volume", () => {
  // Not under `/tmp`, which the broker admits for file arguments whatever its roots are.
  let scratchRoot: string;
  beforeEach(() => {
    scratchRoot = mkdtempSync("/var/tmp/broker-scratch-");
  });
  afterEach(() => rmSync(scratchRoot, { recursive: true, force: true }));

  function runCheckout() {
    const clone = path.join(scratchRoot, "run", "workspace");
    mkdirSync(path.dirname(clone), { recursive: true });
    git(workdir, "clone", "-q", "--shared", checkout, clone);
    git(clone, "commit", "-q", "--allow-empty", "-m", "run");
    const remote = path.join(scratchRoot, "remote.git");
    git(scratchRoot, "init", "-q", "--bare", remote);
    return { scratchRoot, clone, remote };
  }

  it("publishes when the broker is given the scratch root", async () => {
    const { scratchRoot, clone, remote } = runCheckout();
    const result = await brokered(["push", remote, "main"], { cwd: clone, scratchRoot, allowFile: true });
    expect(result).toMatchObject({ code: 0 });
    expect(git(remote, "rev-parse", "main")).toBe(git(clone, "rev-parse", "HEAD"));
  });

  it("is refused without it", async () => {
    const { clone, remote } = runCheckout();
    const result = await brokered(["push", remote, "main"], { cwd: clone, allowFile: true });
    expect(result.code).toBe(64);
    expect(result.output).toContain("outside the shared workspace");
  });

  it("still refuses a checkout outside both roots", async () => {
    const { scratchRoot, remote } = runCheckout();
    const outside = path.join(workdir, "outside");
    git(workdir, "clone", "-q", checkout, outside);
    const result = await brokered(["push", remote, "main"], { cwd: outside, scratchRoot, allowFile: true });
    expect(result.code).toBe(64);
    expect(result.output).toContain("outside the shared workspace");
  });
});
