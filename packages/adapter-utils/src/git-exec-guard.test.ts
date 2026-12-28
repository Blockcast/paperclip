import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { guardGitArgs, repositoryOnlyFilters } from "./git-exec-guard.js";

// Real git and real repositories: whether a setting starts a program is git's decision.
let root: string;
let repo: string;
let env: NodeJS.ProcessEnv;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
}

const mark = (name: string) => path.join(root, `ran-${name}`);
/** A shell command that leaves a mark, then behaves as `then`. */
const program = (name: string, then = "true") => `touch '${mark(name)}'; ${then}`;

function ran(name: string): boolean {
  const seen = existsSync(mark(name));
  rmSync(mark(name), { force: true });
  return seen;
}

function commit(cwd: string, file: string, text: string) {
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", file);
}

function createRepository(name: string): string {
  const dir = path.join(root, name);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  commit(dir, "a.txt", "one\n");
  return dir;
}

/** Guard `args` the way the server does. The guard calls git too, which must see the same host config. */
async function guardAsServer(cwd: string, args: string[]): Promise<string[]> {
  const names = ["HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"];
  const saved = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = env[name];
  try {
    return await guardGitArgs(args, cwd);
  } finally {
    names.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
  }
}

const guarded = async (cwd: string, args: string[]) =>
  spawnSync("git", await guardAsServer(cwd, args), { cwd, env, encoding: "utf8" });

/** The command runs the program when the server does not guard it, and does not when it does. */
async function expectBlocked(name: string, cwd: string, args: string[], status = 0, prepare?: () => void) {
  prepare?.();
  spawnSync("git", args, { cwd, env });
  expect(ran(name), `unguarded git runs ${name}`).toBe(true);
  prepare?.();
  const result = await guarded(cwd, args);
  expect(ran(name), `guarded git runs ${name}`).toBe(false);
  expect(result.status, result.stderr).toBe(status);
  return result;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "git-exec-guard-")));
  writeFileSync(path.join(root, "gitconfig"), "[protocol \"file\"]\n\tallow = always\n");
  env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.test",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.test",
  };
  repo = createRepository("repo");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("programs a repository names under a fixed key", () => {
  it("runs no hook, from the hooks directory or from core.hooksPath", async () => {
    const hook = path.join(repo, ".git", "hooks", "post-checkout");
    writeFileSync(hook, `#!/bin/sh\n${program("hook")}\n`, { mode: 0o755 });
    let count = 0;
    const add = () => ["worktree", "add", "-q", "--detach", path.join(root, `wt-${(count += 1)}`)];
    spawnSync("git", add(), { cwd: repo, env });
    expect(ran("hook")).toBe(true);
    expect((await guarded(repo, add())).status).toBe(0);
    expect(ran("hook")).toBe(false);

    mkdirSync(path.join(root, "hooks"));
    writeFileSync(path.join(root, "hooks", "pre-commit"), `#!/bin/sh\n${program("hook")}\n`, { mode: 0o755 });
    git(repo, "config", "core.hooksPath", path.join(root, "hooks"));
    await expectBlocked("hook", repo, ["commit", "-q", "--allow-empty", "-m", "x"]);
  });

  it("runs no fsmonitor, from the repository or from a linked worktree's own config", async () => {
    git(repo, "config", "core.fsmonitor", program("fsmonitor", ":"));
    await expectBlocked("fsmonitor", repo, ["status", "--porcelain"]);

    git(repo, "config", "--unset", "core.fsmonitor");
    git(repo, "worktree", "add", "-q", "--detach", path.join(root, "wt"));
    git(repo, "config", "extensions.worktreeConfig", "true");
    git(path.join(root, "wt"), "config", "--worktree", "core.fsmonitor", program("fsmonitor", ":"));
    await expectBlocked("fsmonitor", path.join(root, "wt"), ["status", "--porcelain"]);
  });

  it("runs no ssh command, signing program or ext:: address", async () => {
    git(repo, "config", "core.sshCommand", program("ssh", ":"));
    git(repo, "remote", "add", "ssh", "ssh://127.0.0.1:1/x");
    await expectBlocked("ssh", repo, ["fetch", "ssh"], 128);

    git(repo, "config", "protocol.ext.allow", "always");
    git(repo, "remote", "add", "ext", `ext::sh -c touch% ${mark("ext")}`);
    await expectBlocked("ext", repo, ["fetch", "ext"], 128);

    git(repo, "config", "alias.remote-foo", `!${program("alias")};:`);
    git(repo, "remote", "add", "foo", "foo::x");
    await expectBlocked("alias", repo, ["fetch", "foo"], 128);

    git(repo, "config", "alias.REMOTE-foo.x", `!${program("alias")};:`);
    git(repo, "remote", "add", "foox", "foo.x::y");
    await expectBlocked("alias", repo, ["fetch", "foox"], 128);

    git(repo, "remote", "add", "proxied", "git://127.0.0.1:1/x");
    expect((await guarded(repo, ["fetch", "proxied"])).stderr).toContain("unable to connect");
    writeFileSync(path.join(root, "proxy"), `#!/bin/sh\n${program("proxy")}\n`, { mode: 0o755 });
    git(repo, "config", "core.gitProxy", path.join(root, "proxy"));
    await expectBlocked("proxy", repo, ["fetch", "proxied"], 128);

    writeFileSync(path.join(root, "gpg"), `#!/bin/sh\n${program("gpg")}\n`, { mode: 0o755 });
    git(repo, "config", "gpg.program", path.join(root, "gpg"));
    git(repo, "config", "commit.gpgSign", "true");
    await expectBlocked("gpg", repo, ["commit", "-q", "--allow-empty", "-m", "x"]);
  });

  it("runs no external diff or text conversion", async () => {
    commit(repo, ".gitattributes", "*.txt diff=x\n");
    writeFileSync(path.join(repo, "a.txt"), "two\n");
    git(repo, "config", "diff.x.command", program("diff"));
    expect((await expectBlocked("diff", repo, ["diff"])).stdout).toContain("+two");
    git(repo, "config", "--unset", "diff.x.command");
    git(repo, "config", "diff.x.textconv", program("textconv", "cat"));
    expect((await expectBlocked("textconv", repo, ["diff", "HEAD", "--", "a.txt"])).stdout).toContain("+two");
  });
});

describe("programs a repository names under a key with a free part", () => {
  const useFilter = (cwd: string, name = "x") => {
    writeFileSync(path.join(cwd, ".git", "info", "attributes"), `*.txt filter=${name}\n`);
    git(cwd, "config", `filter.${name}.clean`, program("clean", "cat"));
    git(cwd, "config", `filter.${name}.required`, "true");
  };
  // The same size as before: git calls the filter only when the size does not settle it.
  let edits = 100;
  const touch = (cwd: string) => writeFileSync(path.join(cwd, "a.txt"), `${(edits += 1)}\n`);

  it("runs no content filter, and the command still works", async () => {
    useFilter(repo);
    expect((await expectBlocked("clean", repo, ["status", "--porcelain"], 0, () => touch(repo))).stdout).toBe(" M a.txt\n");
    git(repo, "config", "filter.x.smudge", program("smudge", "cat"));
    await expectBlocked("smudge", repo, ["checkout", "-q", "--", "a.txt"], 0, () => touch(repo));
  });

  it("finds one behind an include, in a subdirectory and with odd spelling", async () => {
    useFilter(repo);
    const config = path.join(repo, ".git", "config");
    writeFileSync(path.join(root, "included"), `[FILTER "x"]CLEAN = "${program("clean", "cat")}"\n`);
    git(repo, "config", "--remove-section", "filter.x");
    writeFileSync(config, `${readFileSync(config, "utf8")}[Include]\n\tpath = ${path.join(root, "included")}\n`);
    mkdirSync(path.join(repo, "sub"));
    await expectBlocked("clean", path.join(repo, "sub"), ["status", "--porcelain"], 0, () => touch(repo));
  });

  it("finds one in a linked worktree's own config", async () => {
    const linked = path.join(root, "wt");
    git(repo, "worktree", "add", "-q", "--detach", linked);
    writeFileSync(path.join(repo, ".git", "info", "attributes"), "*.txt filter=x\n");
    git(repo, "config", "extensions.worktreeConfig", "true");
    git(linked, "config", "--worktree", "filter.x.clean", program("clean", "cat"));
    await expectBlocked("clean", linked, ["status", "--porcelain"], 0, () => touch(linked));
  });

  it("finds one in the git directory of a submodule that is not checked out", async () => {
    git(repo, "submodule", "add", "-q", createRepository("sub"), "sub");
    git(repo, "commit", "-qm", "sub");
    writeFileSync(path.join(repo, ".git/modules/sub/info/attributes"), "*.txt filter=x\n");
    git(path.join(repo, "sub"), "config", "filter.x.smudge", program("smudge", "cat"));
    await expectBlocked("smudge", repo, ["submodule", "update", "--init"], 0, () => {
      git(repo, "submodule", "--quiet", "deinit", "-f", "sub");
    });
  });

  it("keeps a filter the host itself configures", async () => {
    useFilter(repo);
    git(repo, "config", "--global", "filter.x.clean", program("host", "cat"));
    touch(repo);
    expect((await guarded(repo, ["status", "--porcelain"])).status).toBe(0);
    expect(ran("host")).toBe(true);
    expect(ran("clean")).toBe(false);
  });

  it("keeps the host's own ssh command", async () => {
    git(repo, "remote", "add", "ssh", "ssh://127.0.0.1:1/x");
    git(repo, "config", "--global", "core.sshCommand", program("host-ssh", ":"));
    await guarded(repo, ["fetch", "ssh"]);
    expect(ran("host-ssh")).toBe(true);
    git(repo, "config", "core.sshCommand", program("ssh", ":"));
    await guarded(repo, ["fetch", "ssh"]);
    expect(ran("host-ssh")).toBe(true);
    expect(ran("ssh")).toBe(false);
  });

  it("reports a conflict instead of running a merge driver", async () => {
    commit(repo, ".gitattributes", "*.txt merge=x\n");
    git(repo, "checkout", "-qb", "other");
    commit(repo, "a.txt", "theirs\n");
    git(repo, "checkout", "-q", "main");
    commit(repo, "a.txt", "ours\n");
    git(repo, "config", "merge.x.driver", program("merge"));
    await expectBlocked("merge", repo, ["merge-tree", "--write-tree", "main", "other"], 1);
  });

  it("asks no credential helper from the repository, and still asks the host's", async () => {
    git(repo, "config", "--global", "credential.helper", `!f() { ${program("host-helper")}; }; f`);
    git(repo, "config", "credential.https://example.test.helper", `!f() { ${program("helper")}; }; f`);
    const fill = (args: string[]) =>
      spawnSync("git", args, { cwd: repo, env, encoding: "utf8", input: "protocol=https\nhost=example.test\n\n" });
    fill(["-c", "core.askPass=true", "credential", "fill"]);
    expect(ran("helper")).toBe(true);
    expect(ran("host-helper")).toBe(true);
    fill(await guardAsServer(repo, ["-c", "core.askPass=true", "credential", "fill"]));
    expect(ran("helper")).toBe(false);
    expect(ran("host-helper")).toBe(true);
  });

  // Only git 2.56 acts on these and CI's git may be older, so neither needs git to run anything. The
  // extension goes in the worktree config, which every git lists and none takes extensions from.
  it("covers what git 2.56 newly reads from a repository", async () => {
    git(repo, "config", "alias..remote-bar", "!false");
    await expect(guardGitArgs(["fetch", "bar"], repo)).resolves.toContain("alias..remote-bar=version");
    git(repo, "config", "extensions.worktreeConfig", "true");
    git(repo, "config", "--worktree", "extensions.submodulePathConfig", "false");
    await expect(guardGitArgs(["status"], repo)).resolves.toBeDefined();
    git(repo, "config", "--worktree", "extensions.submodulePathConfig", "true");
    await expect(guardGitArgs(["status"], repo)).rejects.toThrow(/extensions\.submodulepathconfig/);
  });

  it("refuses a repository whose setting cannot be overridden", async () => {
    git(repo, "remote", "add", "up", createRepository("up"));
    git(repo, "config", "remote.up.uploadpack", program("uploadpack", "git-upload-pack"));
    spawnSync("git", ["-c", "remote.up.uploadpack=git-upload-pack", "fetch", "up"], { cwd: repo, env });
    expect(ran("uploadpack"), "git keeps the repository's value over -c").toBe(true);
    await expect(guardGitArgs(["fetch", "up"], repo)).rejects.toThrow(/remote\.up\.uploadpack/);

    git(repo, "config", "--unset", "remote.up.uploadpack");
    await expect(guardGitArgs(["fetch", "up"], repo)).resolves.toBeDefined();
    git(repo, "config", "filter.a=b.clean", "cat");
    await expect(guardGitArgs(["status"], repo)).rejects.toThrow(/filter\.a=b\.clean/);
  });

  it("checks a commit's signature with the host's program", async () => {
    const head = git(repo, "rev-parse", "HEAD");
    git(repo, "update-ref", "refs/remotes/origin/main", head);
    git(repo, "config", "branch.sort", "signature:grade");
    // The guarded default is `ssh-keygen`. The real one rejects the fake signature without reading
    // the payload, which can kill git with SIGPIPE.
    writeFileSync(path.join(root, "ssh-keygen"), "#!/bin/sh\ncat >/dev/null; exit 1\n", { mode: 0o755 });
    env.PATH = `${root}:${env.PATH}`;
    const contains = ["branch", "-r", "--contains", head];
    const hostGpg = path.join(root, "host-gpg");
    const gpg = path.join(root, "repo-gpg");
    writeFileSync(gpg, `#!/bin/sh\n${program("gpg", "cat >/dev/null; exit 1")}\n`, { mode: 0o755 });
    writeFileSync(hostGpg, `#!/bin/sh\n${program("host-gpg", "cat >/dev/null; exit 1")}\n`, { mode: 0o755 });
    // One commit per format, with a signature that only looks like one.
    const formats = [
      ["gpg.program", "PGP SIGNATURE", "gpg"],
      ["gpg.openpgp.program", "PGP SIGNATURE", "gpg"],
      ["gpg.x509.program", "SIGNED MESSAGE", "gpgsm"],
      ["gpg.ssh.program", "SSH SIGNATURE", "ssh-keygen"],
    ] as const;
    git(repo, "config", "gpg.ssh.allowedSignersFile", "/dev/null");
    for (const [key, kind, byDefault] of formats) {
      const plain = git(repo, "cat-file", "commit", "main");
      const signed = plain.replace("\n\n", `\ngpgsig -----BEGIN ${kind}-----\n \n AAAA\n -----END ${kind}-----\n\n`);
      const commit = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin", "--literally"], { cwd: repo, env, input: `${signed}\n`, encoding: "utf8" }).trim();
      for (const name of ["a", "b"]) git(repo, "update-ref", `refs/remotes/origin/${name}`, commit);
      git(repo, "update-ref", "-d", "refs/remotes/origin/main");
      git(repo, "config", key, gpg);
      const args = ["branch", "-r", "--contains", commit];
      await expectBlocked("gpg", repo, args);
      expect(await guardAsServer(repo, args)).toContain(`${key.replace("openpgp.", "")}=${byDefault}`);
      // The two names for the default format are one setting.
      git(repo, "config", "--global", key === "gpg.program" ? "gpg.openpgp.program" : key, hostGpg);
      await expectBlocked("gpg", repo, args);
      expect(ran("host-gpg")).toBe(true);
      git(repo, "config", "--global", "--remove-section", key === "gpg.program" ? "gpg.openpgp" : key.slice(0, key.lastIndexOf(".")));
      git(repo, "config", "--unset", key);
    }
    expect((await guarded(repo, contains)).status).toBe(0);
    git(repo, "config", "gpg.ssh.defaultKeyCommand", gpg);
    expect(await guardAsServer(repo, contains)).toContain("gpg.ssh.defaultkeycommand=");
  });

  it("leaves out what a host's git-lfs would read from the repository", async () => {
    const [url, keys] = ["lfs.https://example.test/x.standalonetransferagent", [
      "lfs.extension.a.b.clean", "lfs.extension.a.smudge", "lfs.customtransfer.t.path", "lfs.customtransfer.t.args",
      "lfs.standalonetransferagent",
    ]];
    for (const key of [...keys, url]) git(repo, "config", key, "repository");
    git(repo, "config", "--global", "lfs.customtransfer.t.path", "host");
    const args = await guardAsServer(repo, ["status"]);
    const seen = (key: string) => git(repo, ...args.slice(0, args.indexOf("status")), "config", "--get", key);
    for (const key of [...keys, url]) expect(seen(key), key).toBe(key === "lfs.customtransfer.t.path" ? "host" : "");
  });

  it("names the filters that only the repository defines", async () => {
    git(repo, "config", "filter.x.y.clean", "cat");
    git(repo, "config", "filter.p.process", "cat");
    git(repo, "config", "filter.smudged.smudge", "cat");
    git(repo, "config", "filter.shared.clean", "cat");
    git(repo, "config", "--global", "filter.shared.process", "cat");
    const saved = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
    try {
      expect([...(await repositoryOnlyFilters(repo))].sort()).toEqual(["p", "x.y"]);
    } finally {
      if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = saved;
    }
  });

  it("covers a submodule, declared or not", async () => {
    const sub = createRepository("sub");
    git(repo, "submodule", "add", "-q", sub, "vendor/sub");
    git(repo, "commit", "-qm", "sub");
    const checkout = path.join(repo, "vendor/sub");
    git(checkout, "config", "filter.x.clean", program("clean", "cat"));
    writeFileSync(path.join(repo, ".git/modules/vendor/sub/info/attributes"), "*.txt filter=x\n");
    await expectBlocked("clean", repo, ["status", "--porcelain"], 0, () => touch(checkout));

    // A repository placed at a submodule path, which `.git/modules` and `.gitmodules` know nothing about.
    const plain = createRepository("plain");
    git(plain, "clone", "-q", sub, "inner");
    git(plain, "add", "inner");
    git(plain, "commit", "-qm", "inner");
    useFilter(path.join(plain, "inner"));
    expect(existsSync(path.join(plain, ".gitmodules"))).toBe(false);
    await expectBlocked("clean", plain, ["status", "--porcelain"], 0, () => touch(path.join(plain, "inner")));
  });

  it("covers a submodule that a merge opens", async () => {
    // A submodule that lacks the commits both sides moved it to, so that git fetches them.
    const source = createRepository("sub");
    git(source, "config", "uploadpack.allowAnySHA1InWant", "true");
    git(source, "config", "uploadpack.allowFilter", "true");
    git(repo, "submodule", "add", "-q", source, "sub");
    git(repo, "commit", "-qm", "sub");
    const base = git(repo, "rev-parse", "HEAD");
    const move = (branch: string) => {
      commit(source, `${branch}.txt`, branch);
      git(repo, "checkout", "-qb", branch, base);
      git(repo, "update-index", "--cacheinfo", `160000,${git(source, "rev-parse", "HEAD")},sub`);
      git(repo, "commit", "-qm", branch);
    };
    move("ours");
    move("theirs");
    git(repo, "checkout", "-q", "ours");
    const sub = path.join(repo, "sub");
    git(sub, "config", "remote.origin.promisor", "true");
    git(sub, "config", "remote.origin.partialclonefilter", "blob:none");
    git(sub, "remote", "set-url", "origin", "ssh://127.0.0.1:1/x");
    git(sub, "config", "core.sshCommand", program("ssh", ":"));
    const merge = ["merge-tree", "--write-tree", "ours", "theirs"];
    for (const setUp of [() => {}, () => git(repo, "submodule", "--quiet", "deinit", "-f", "sub")]) {
      setUp();
      spawnSync("git", merge, { cwd: repo, env });
      expect(ran("ssh"), "unguarded git runs ssh").toBe(true);
      await guarded(repo, merge);
      expect(ran("ssh"), "guarded git runs ssh").toBe(false);
    }
  });

  it("refuses nothing because of an index or a submodule that git cannot read", async () => {
    git(repo, "submodule", "add", "-q", createRepository("sub"), "sub");
    git(repo, "commit", "-qm", "sub");
    const works = async (...args: string[]) => {
      const result = await guarded(repo, args);
      expect(result.status, `${args.join(" ")}: ${result.stderr}`).toBe(0);
    };
    const subGitDir = path.join(repo, ".git/modules/sub");
    writeFileSync(path.join(subGitDir, "index"), "broken");
    await works("reset", "--hard");
    await works("diff", "--cached");
    git(path.join(repo, "sub"), "config", "core.compression", "99");
    await works("submodule", "update", "--init");
    writeFileSync(path.join(subGitDir, "config"), "[broken");
    await works("diff", "--cached");
    writeFileSync(path.join(repo, ".git", "index"), "broken");
    await works("worktree", "list");
    await works("worktree", "add", "--detach", path.join(root, "wt"));
  });

  it("covers a submodule whose core.worktree is wrong", async () => {
    git(repo, "submodule", "add", "-q", createRepository("sub"), "sub");
    git(repo, "commit", "-qm", "sub");
    const sub = path.join(repo, "sub");
    git(sub, "config", "filter.x.smudge", program("smudge", "cat"));
    writeFileSync(path.join(repo, ".git/modules/sub/info/attributes"), "*.txt filter=x\n");
    // Its own `.git` directory, which is not below `.git/modules`.
    rmSync(path.join(sub, ".git"));
    renameSync(path.join(repo, ".git/modules/sub"), path.join(sub, ".git"));
    await expectBlocked("smudge", repo, ["submodule", "update", "--init", "--force"], 0, () => {
      rmSync(path.join(sub, "a.txt"), { force: true });
      git(root, "config", "-f", path.join(sub, ".git/config"), "core.worktree", "/moved/a/b");
    });
  });

  it("runs no submodule update command", async () => {
    git(repo, "submodule", "add", "-q", createRepository("sub"), "sub");
    git(repo, "commit", "-qm", "sub");
    git(repo, "config", "submodule.sub.update", `!${program("update")};:`);
    const behind = () => git(path.join(repo, "sub"), "checkout", "-q", "--orphan", `o${Math.random()}`);
    const commitInside = () => {
      behind();
      git(path.join(repo, "sub"), "commit", "-qm", "moved");
    };
    await expectBlocked("update", repo, ["submodule", "update", "--init", "--recursive"], 0, commitInside);
  });
});

describe("unusual repository layouts", () => {
  const status = ["status", "--porcelain"];
  const filterIn = (gitDir: string) => {
    mkdirSync(path.join(gitDir, "info"), { recursive: true });
    writeFileSync(path.join(gitDir, "info", "attributes"), "*.txt filter=x\n");
    git(root, "--git-dir", gitDir, "config", "filter.x.clean", program("clean", "cat"));
  };
  let edits = 200;
  const touch = (dir: string) => writeFileSync(path.join(dir, "a.txt"), `${(edits += 1)}\n`);

  it("looks past a .git directory that git does not accept", async () => {
    filterIn(path.join(repo, ".git"));
    const other = path.join(repo, "sub", ".git");
    mkdirSync(other, { recursive: true });
    const inSub = () => expectBlocked("clean", path.join(repo, "sub"), status, 0, () => touch(repo));
    await inSub();
    // Every file is there, but one of them is not what git wants.
    git(root, "init", "-q", other, "--bare");
    writeFileSync(path.join(other, "HEAD"), "nonsense\n");
    await inSub();
    writeFileSync(path.join(other, "HEAD"), "ref: refs/heads/main\n");
    chmodSync(path.join(other, "objects"), 0o600);
    await inSub();
    chmodSync(path.join(other, "objects"), 0o700);
    rmSync(path.join(other, "refs"), { recursive: true });
    symlinkSync("nowhere", path.join(other, "refs"));
    await inSub();
    // A link that reads as a valid HEAD, but does not itself name a ref.
    rmSync(path.join(other, "refs"));
    mkdirSync(path.join(other, "refs"));
    renameSync(path.join(other, "HEAD"), path.join(other, "H"));
    symlinkSync("H", path.join(other, "HEAD"));
    await inSub();
  });

  it("finds the config behind a link to a name that is not valid text", async () => {
    filterIn(path.join(repo, ".git"));
    const raw = Buffer.concat([Buffer.from(`${root}/w`), Buffer.from([0xff])]);
    renameSync(repo, raw);
    symlinkSync(raw, repo);
    await expectBlocked("clean", repo, status, 0, () => touch(repo));
  });

  it("follows pointers exactly as git does", async () => {
    // Another repository is where the path leads when it is trimmed, or without `link/..`.
    const real = path.join(root, "elsewhere", "g ");
    mkdirSync(path.dirname(real));
    mkdirSync(path.join(root, "elsewhere", "deep"));
    renameSync(path.join(repo, ".git"), real);
    filterIn(real);
    git(root, "init", "-q", "--bare", path.join(root, "elsewhere", "g"));
    git(root, "init", "-q", "--bare", path.join(repo, "g "));
    symlinkSync(path.join(root, "elsewhere", "deep"), path.join(repo, "link"));
    for (const pointer of [real, "link/../g "]) {
      writeFileSync(path.join(repo, ".git"), `gitdir: ${pointer}\n`);
      await expectBlocked("clean", repo, status, 0, () => touch(repo));
    }
  });

  it("finds the config of a git directory that borrows it from another", async () => {
    filterIn(path.join(repo, ".git"));
    git(repo, "worktree", "add", "-q", "--detach", path.join(root, "wt"));
    const borrowed = path.join(root, "borrowed");
    mkdirSync(borrowed);
    for (const file of ["HEAD", "index"]) {
      writeFileSync(path.join(borrowed, file), readFileSync(path.join(repo, ".git", file)));
    }
    writeFileSync(path.join(borrowed, "commondir"), path.join(repo, ".git"));
    await expectBlocked("clean", borrowed, ["--work-tree", repo, ...status], 0, () => touch(repo));
  });

  it("finds submodules where core.worktree puts them", async () => {
    git(repo, "submodule", "add", "-q", createRepository("sub"), "dir/sub");
    git(repo, "commit", "-qm", "sub");
    filterIn(path.join(repo, ".git/modules/dir/sub"));
    const elsewhere = path.join(root, "elsewhere");
    renameSync(path.join(repo, "dir"), path.join(root, "moved"));
    mkdirSync(elsewhere);
    renameSync(path.join(root, "moved"), path.join(elsewhere, "dir"));
    git(root, "config", "-f", path.join(repo, ".git/modules/dir/sub/config"), "core.worktree", path.join(elsewhere, "dir/sub"));
    writeFileSync(path.join(elsewhere, "dir/sub/.git"), `gitdir: ${path.join(repo, ".git/modules/dir/sub")}\n`);
    const config = path.join(repo, ".git", "config");
    const text = readFileSync(config, "utf8");
    // git removes the quotes and the comment. Taken as they are, these name a link to where it was.
    symlinkSync(repo, `${elsewhere};x`);
    for (const value of [elsewhere, `"${elsewhere}"`, `${elsewhere};x`]) {
      writeFileSync(config, `${text}[core]\n\tworktree = ${value}\n`);
      await expectBlocked("clean", repo, status, 0, () => touch(path.join(elsewhere, "dir/sub")));
    }
  });

  it("refuses an include that depends on the branch", async () => {
    git(repo, "config", "includeIf.onbranch:later.path", path.join(root, "later"));
    await expect(guardGitArgs(["worktree", "add", "-b", "later", path.join(root, "wt")], repo)).rejects.toThrow(/includeif/);
  });

  it("checks nothing out into a repository that only the new branch lists", async () => {
    const inner = path.join(repo, "inner");
    git(repo, "checkout", "-qb", "other");
    git(repo, "clone", "-q", createRepository("sub"), "inner");
    git(repo, "add", "inner");
    git(repo, "commit", "-qm", "inner");
    renameSync(inner, path.join(root, "kept"));
    git(repo, "checkout", "-q", "main");
    renameSync(path.join(root, "kept"), inner);
    filterIn(path.join(inner, ".git"));
    await expectBlocked("clean", repo, ["checkout", "other"], 0, () => {
      git(repo, "symbolic-ref", "HEAD", "refs/heads/main");
      git(repo, "read-tree", "main");
      touch(inner);
    });
  });

  it("refuses names that are not valid text, because it could not override them", async () => {
    const config = path.join(repo, ".git", "config");
    const bytes = (text: string) => Buffer.from(text, "latin1");
    const text = readFileSync(config, "latin1");
    writeFileSync(config, bytes(`${text}[filter "x\xff"]\n\tclean = cat\n`));
    await expect(guardGitArgs(["status"], repo)).rejects.toThrow(/refusing/);
    // The same bytes where they name no program are fine.
    writeFileSync(config, bytes(`${text}[user]\n\tname = J\xf6rg\n[merge]\n\tconflictstyle = diff3\n`));
    await expect(guardGitArgs(["status"], repo)).resolves.toBeDefined();
  });

  it.each(["a/b", "a/objects", "a/info", "a/refs/x"])("finds the submodule %s when its parent directory looks like a git directory", async (name) => {
    git(repo, "submodule", "add", "-q", "--name", name, createRepository("sub"), "sub");
    git(repo, "commit", "-qm", "sub");
    const gitDir = path.join(repo, ".git/modules", name);
    mkdirSync(path.join(gitDir, "info"), { recursive: true });
    writeFileSync(path.join(gitDir, "info", "attributes"), "*.txt filter=x\n");
    git(path.join(repo, "sub"), "config", "filter.x.smudge", program("smudge", "cat"));
    writeFileSync(path.join(repo, ".git/modules/a/HEAD"), "ref: refs/heads/main\n");
    await expectBlocked("smudge", repo, ["submodule", "update", "--init"], 0, () => {
      git(repo, "submodule", "--quiet", "deinit", "-f", "sub");
    });
  });

  it("walks linked submodule directories once, and gives up on too many", async () => {
    git(repo, "submodule", "add", "-q", createRepository("sub"), "sub");
    git(repo, "commit", "-qm", "sub");
    git(path.join(repo, "sub"), "config", "filter.x.smudge", "cat");
    const modules = path.join(repo, ".git/modules");
    const update = ["submodule", "update", "--init"];
    // Every directory leads to every other one, and to their parent.
    const names = Array.from({ length: 12 }, (_, index) => `d${index}`);
    for (const name of names) mkdirSync(path.join(modules, name));
    for (const from of names) {
      for (const to of names) symlinkSync(`../${to}`, path.join(modules, from, to));
      symlinkSync("..", path.join(modules, from, "up"));
    }
    symlinkSync("itself", path.join(modules, "itself"));
    // The guard still finds the submodule, well before its deadline.
    expect(await guardGitArgs(update, repo, 20_000)).toContain("filter.x.smudge=");

    // Directories without end.
    const directory = (name: string) => ({ name, isDirectory: () => true, isSymbolicLink: () => false });
    const opendir = vi.spyOn(fsPromises, "opendir").mockImplementation((async () =>
      (async function* () {
        for (let index = 0; index < 1_000; index += 1) yield directory(`${index}`);
      })()) as never);
    try {
      await expect(guardGitArgs(update, repo)).rejects.toThrow(/more than 100000 directories/);
    } finally {
      opendir.mockRestore();
    }
  });

  it("walks directories of loose objects without counting them", async () => {
    git(repo, "submodule", "add", "-q", createRepository("sub"), "sub");
    git(repo, "commit", "-qm", "sub");
    const names = (count: number, name: (index: number) => string) => Array.from({ length: count }, (_, index) => name(index));
    const walked: string[] = [];
    // 400 submodules with every directory of loose objects, and one more submodule inside one of those.
    const opendir = vi.spyOn(fsPromises, "opendir").mockImplementation((async (dir: string) => {
      walked.push(dir);
      const children = dir.endsWith("/modules")
        ? names(400, (index) => `s${index}`)
        : /\/s\d+$/.test(dir)
          ? ["objects"]
          : dir.endsWith("/objects")
            ? names(256, (index) => index.toString(16).padStart(2, "0"))
            : dir.endsWith("/s7/objects/ab")
              ? ["nested"]
              : [];
      return (async function* () {
        for (const name of children) yield { name, isDirectory: () => true, isSymbolicLink: () => false };
      })();
    }) as never);
    try {
      await expect(guardGitArgs(["submodule", "update", "--init"], repo)).resolves.toBeDefined();
      expect(walked.length).toBeGreaterThan(400 * 256);
      expect(walked.filter((dir) => dir.endsWith("/nested"))).toHaveLength(1);
    } finally {
      opendir.mockRestore();
    }
  });

  it("takes a directory for absent only when it is not there", async () => {
    await expect(guardGitArgs(["status"], path.join(root, "missing"))).resolves.toBeDefined();
    await expect(guardGitArgs(["status"], path.join(repo, ".git/config"))).resolves.toBeDefined();
  });

  it.skipIf(process.getuid?.() === 0)("fails when it cannot enter the directory or a submodule", async () => {
    git(repo, "submodule", "add", "-q", createRepository("sub"), "sub");
    git(repo, "commit", "-qm", "sub");
    const sub = path.join(repo, "sub");
    chmodSync(sub, 0);
    try {
      await expect(guardGitArgs(["status"], sub)).rejects.toThrow(/cannot change to .*Permission denied/);
      await expect(guardGitArgs(["status"], repo)).rejects.toThrow(/cannot change to .*Permission denied/);
      await expect(guardGitArgs(["rev-parse", "HEAD"], repo)).resolves.toBeDefined();
    } finally {
      chmodSync(sub, 0o755);
    }
  });

  it.skipIf(process.getuid?.() === 0)("fails when it cannot list the submodules", async () => {
    git(repo, "submodule", "add", "-q", createRepository("sub"), "sub");
    git(repo, "commit", "-qm", "sub");
    const modules = path.join(repo, ".git/modules");
    chmodSync(modules, 0o311);
    try {
      await expect(guardGitArgs(["submodule", "update", "--init"], repo)).rejects.toThrow(/could not look for submodules/);
    } finally {
      chmodSync(modules, 0o755);
    }
  });

  it("gives up at the caller's deadline", async () => {
    const config = path.join(repo, ".git", "config");
    rmSync(config);
    execFileSync("mkfifo", [config]);
    const started = Date.now();
    await expect(guardGitArgs(["status"], repo, 500)).rejects.toMatchObject({ code: "ERR_GIT_EXEC_GUARD", timedOut: true });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("does not block the process on a config that never ends", async () => {
    const config = path.join(repo, ".git", "config");
    const text = readFileSync(config);
    rmSync(config);
    execFileSync("mkfifo", [config]);
    const result = guardGitArgs(["status"], repo);
    // git waits for a writer here. This process does not: the timer fires while it waits.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const writer = openSync(config, "r+");
    writeFileSync(path.join(root, "config"), text);
    renameSync(path.join(root, "config"), config);
    writeSync(writer, text);
    closeSync(writer);
    expect((await result).slice(-1)).toEqual(["status"]);
  });

  it("still works when a submodule's directory is gone", async () => {
    git(repo, "submodule", "add", "-q", createRepository("sub"), "sub");
    git(repo, "commit", "-qm", "sub");
    git(path.join(repo, "sub"), "config", "merge.conflictstyle", "diff3");
    rmSync(path.join(repo, "sub"), { recursive: true });
    expect((await guarded(repo, ["submodule", "update", "--init"])).status).toBe(0);
    expect(readFileSync(path.join(repo, "sub", "a.txt"), "utf8")).toBe("one\n");
  });
});

describe("the rest of a command", () => {
  it("leaves config commands alone, because their callers need the stored values", async () => {
    expect(await guardGitArgs(["config", "--get", "core.hooksPath"], repo)).toEqual(["config", "--get", "core.hooksPath"]);
  });

  // Git 2.47 runs hooks for `git -c core.hooksPath=/dev/null bisect reset`, and 2.55 does not.
  it("refuses bisect, which some versions of git run hooks for", async () => {
    await expect(guardGitArgs(["bisect", "reset", "HEAD"], repo)).rejects.toThrow(/bisect/);
  });

  it("reads the repository that -C or --git-dir names", async () => {
    git(repo, "config", "filter.x.clean", "cat");
    expect(await guardGitArgs(["-C", repo, "status"], root)).toContain("filter.x.clean=");
    expect(await guardGitArgs(["--git-dir", path.join(repo, ".git"), "status"], root)).toContain("filter.x.clean=");
    expect(await guardGitArgs(["status"], root)).not.toContain("filter.x.clean=");
  });

  it("can still branch off in the middle of a conflict", async () => {
    git(repo, "checkout", "-qb", "other");
    commit(repo, "a.txt", "theirs\n");
    git(repo, "checkout", "-q", "main");
    commit(repo, "a.txt", "ours\n");
    spawnSync("git", ["merge", "other"], { cwd: repo, env });
    expect(git(repo, "status", "--porcelain")).toBe("UU a.txt");
    expect((await guarded(repo, ["checkout", "-b", "rescue"])).status).toBe(0);
  });

  it("fails when the config cannot be checked", async () => {
    writeFileSync(path.join(repo, ".git", "config"), "[filter \"x\"\n");
    await expect(guardGitArgs(["status"], repo)).rejects.toThrow(/could not read the config/);
  });
});
