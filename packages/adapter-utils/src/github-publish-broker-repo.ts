// The git directory a brokered push runs in. It belongs to the broker and is
// built from the checkout's data, so git running beside the credential never
// opens a text file the agent can write: repository config can run programs and
// redirect the connection, and a parse error echoes the line it read.

import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import path from "node:path";

import { isUnderRoot, PublishBrokerRefusal, wantsSubmoduleRecursion } from "./github-publish-broker-policy.js";
import type { PublishBrokerRepoChanges } from "./github-publish-broker-protocol.js";

const GIT = "/usr/bin/git";
const MAX_FILE_BYTES = 16 * 1024 * 1024;
// shortcut: a checkout with more loose ref entries than this is refused; raise it if a real one is.
const MAX_REF_ENTRIES = 100_000;
// The broker's own directory also holds what the push added, so its walk gets more room.
const MAX_OWN_REF_ENTRIES = 10 * MAX_REF_ENTRIES;
// Git reads an id or a branch name from a loose ref; the rest of a longer file is never needed.
const MAX_LOOSE_REF_BYTES = 4096;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// ASCII only: git allows other whitespace, such as U+00A0, in a ref name.
const trimRefEnd = (text: string) => text.replace(/[\t-\r ]+$/, "");
// What git can use from a loose ref file: an object id, then anything after a space, or a symbolic ref.
const LOOSE_REF = /^((?:[0-9a-f]{40}|[0-9a-f]{64})(?=[\t-\r ]|$)|ref:[\t-\r ]*refs\/[^\t-\r ]+$)/;
const PACKED_REF = /^((?:[0-9a-f]{40}|[0-9a-f]{64})) (refs\/[^\t-\r ]+)$/;
const COPIED_CONFIG_KEY =
  /^(?:remote\.(?:pushdefault|.+\.(?:url|pushurl|fetch|push|promisor|partialclonefilter))|url\..+\.(?:insteadof|pushinsteadof)|branch\..+\.(?:remote|merge|pushremote)|push\.(?:default|autosetupremote|followtags)|core\.repositoryformatversion|extensions\.(?:objectformat|partialclone|refstorage))$/;

// Never names the resolved path or quotes a line: either could be something only the broker can read.
const refuseCheckout = (why: string) => new PublishBrokerRefusal(`refusing to publish from this checkout: ${why}`);

/**
 * Where `file` leads, following links as the kernel does, or null if nothing is there. A path that
 * leaves `root` is refused before anything there is looked at, so it reads the same whether it exists.
 */
function follow(file: string, root: string, what: string): string | null {
  const parts = file.split("/");
  let at = "/";
  let links = 0;
  const outside = () => refuseCheckout(`${what} is outside the shared workspace`);
  while (parts.length > 0) {
    const part = parts.shift()!;
    if (part === "" || part === ".") continue;
    const next = part === ".." ? path.dirname(at) : path.join(at, part);
    // The directories above `root` are known to exist, so passing through them says nothing.
    if (!isUnderRoot(next, root) && !isUnderRoot(root, next)) throw outside();
    try {
      const stat = lstatSync(next);
      if (stat.isSymbolicLink()) {
        if (++links > 40) throw refuseCheckout(`${what} cannot be resolved`);
        const target = readlinkSync(next);
        if (path.isAbsolute(target)) at = "/";
        parts.unshift(...target.split("/"));
        continue;
      }
      if (parts.length > 0 && !stat.isDirectory()) return null;
    } catch (error) {
      if (error instanceof PublishBrokerRefusal) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw refuseCheckout(`${what} cannot be resolved`);
    }
    at = next;
  }
  if (!isUnderRoot(at, root)) throw outside();
  return at;
}

/** A checkout file's text, or null if there is none. Refuses one that is not a file under `root`. */
function readContained(file: string, root: string, maxBytes = MAX_FILE_BYTES): string | null {
  if (follow(file, root, "one of its git files") === null) return null;
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw refuseCheckout("one of its git files cannot be opened");
  }
  try {
    // Asked of the open file, not the path, so swapping a link after this changes nothing.
    const opened = readlinkSync(`/proc/self/fd/${fd}`);
    const stat = fstatSync(fd);
    if (!isUnderRoot(opened, root) || !stat.isFile()) {
      throw refuseCheckout("one of its git files is not an ordinary file inside the shared workspace");
    }
    if (stat.size > maxBytes) throw refuseCheckout("one of its git files is too large");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

// Joined as text, never tidied: git follows a link before the `..` after it.
const from = (base: string, value: string) => (path.isAbsolute(value) ? value : `${base}/${value}`);

function realDir(base: string, value: string, root: string): string {
  const real = follow(from(base, value), root, "a git directory it points at");
  if (real === null) throw refuseCheckout("a git directory it points at cannot be resolved");
  return real;
}

function list(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw refuseCheckout("one of its git directories cannot be listed");
  }
}

function isDirectory(file: string, root: string, what = "one of its git paths"): boolean {
  const real = follow(file, root, what);
  return real !== null && statSync(real).isDirectory();
}

/** Every ref git would read, as an object id or a `ref: ...` line. */
function readRefs(dir: string, root: string, maxEntries = MAX_REF_ENTRIES): Map<string, string> {
  const refs = new Map<string, string>();
  let entries = 0;
  const walk = (name: string) => {
    const real = follow(path.join(dir, name), root, "one of its ref directories");
    if (real === null) return;
    const listed = list(real);
    // Links can show one directory under exponentially many names, and this walk is synchronous.
    // Counted before any is walked, so the listings the parent calls hold stay under the cap too.
    if ((entries += listed.length) > maxEntries) throw refuseCheckout("it has too many refs to read");
    for (const entry of listed) {
      // git ignores dot and `.lock` names here. Whitespace: a newline would add lines to the broker's packed-refs.
      if (entry.name.startsWith(".") || entry.name.endsWith(".lock") || /[\t-\r ]/.test(entry.name)) continue;
      const child = `${name}/${entry.name}`;
      // git follows a linked directory too. A loop of links ends at ELOOP and refuses.
      if (entry.isDirectory() || (entry.isSymbolicLink() && isDirectory(path.join(dir, child), root, "one of its ref directories"))) walk(child);
      else {
        const text = readContained(path.join(dir, child), root, MAX_LOOSE_REF_BYTES);
        // Gone since it was listed: `pack-refs` moved it. A dangling link is still there.
        if (text === null && !entry.isSymbolicLink()) continue;
        // "" hides the packed value, as a loose ref git cannot use does.
        refs.set(child, LOOSE_REF.exec(trimRefEnd(text ?? ""))?.[1] ?? "");
      }
    }
  };
  walk("refs");
  // Read after the loose refs: the other order can miss a ref that `pack-refs` moves in between.
  for (const line of (readContained(path.join(dir, "packed-refs"), root) ?? "").split("\n")) {
    const match = PACKED_REF.exec(line);
    if (match && !refs.has(match[2]!)) refs.set(match[2]!, match[1]!);
  }
  for (const [name, value] of refs) if (!value) refs.delete(name);
  return refs;
}

/** Parse config text with git itself. `--no-includes` keeps it to this one text. */
function parseConfig(text: string, scratch: string): [string, string][] {
  writeFileSync(scratch, text);
  const result = spawnSync(GIT, ["config", "--file", scratch, "--no-includes", "--null", "--list"], {
    encoding: "utf8",
    maxBuffer: MAX_FILE_BYTES,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (result.status !== 0) throw refuseCheckout("its git config does not parse");
  return result.stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const newline = entry.indexOf("\n");
      return newline < 0 ? [entry, "true"] : [entry.slice(0, newline), entry.slice(newline + 1)];
    });
}

/**
 * Every setting git would read for this checkout, includes and worktree config
 * too. An included file that says where or how to push is refused rather than
 * merged: its conditions and order are git's to evaluate. `~` paths are not followed.
 */
function readConfig(
  source: { gitDir: string; commonDir: string },
  root: string,
  scratch: string,
): [string, string][] {
  const common = path.join(source.commonDir, "config");
  const worktree = path.join(source.gitDir, "config.worktree");
  const files = [common];
  const all: [string, string][] = [];
  const own: [string, string][] = [];
  for (let index = 0; index < files.length; index += 1) {
    if (index > 20) throw refuseCheckout("its git config includes too many files");
    const file = files[index]!;
    const text = readContained(file, root);
    if (text === null) continue;
    const entries = parseConfig(text, scratch);
    all.push(...entries);
    if (file === common || file === worktree) {
      own.push(...entries);
      const enabled = entries.some(([key, value]) => key === "extensions.worktreeconfig" && !/^(?:false|no|off|0|)$/i.test(value));
      if (file === common && enabled) files.push(worktree);
    } else if (entries.some(([key]) => /^(?:remote|branch|url|push)\.|^submodule\.recurse$/.test(key))) {
      throw refuseCheckout("an included config file sets where or how it pushes");
    }
    for (const [key, value] of entries) {
      if (key === "include.path" || /^includeif\..+\.path$/.test(key)) files.push(from(path.dirname(file), value));
    }
  }
  return all;
}

function formatConfig(entries: readonly [string, string][]): string {
  const quote = (text: string) => `"${text.replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\n")}"`;
  return entries
    .map(([key, value]) => {
      const first = key.indexOf(".");
      const last = key.lastIndexOf(".");
      const subsection = first === last ? "" : ` ${quote(key.slice(first + 1, last))}`;
      return `[${key.slice(0, first)}${subsection}]\n\t${key.slice(last + 1)} = ${quote(value)}\n`;
    })
    .join("");
}

function findGitDir(cwd: string, root: string): { gitDir: string; commonDir: string } {
  for (let dir = cwd; isUnderRoot(dir, root); dir = path.dirname(dir)) {
    const dotGit = path.join(dir, ".git");
    let gitDir: string | undefined;
    if (isDirectory(dotGit, root)) {
      gitDir = dotGit;
    } else {
      const pointer = readContained(dotGit, root);
      if (pointer !== null) {
        const target = /^gitdir: (.+?)\r?\n?$/.exec(pointer)?.[1];
        if (!target) throw refuseCheckout("its `.git` file is not a `gitdir:` pointer");
        gitDir = realDir(dir, target, root);
      } else if (["HEAD", "objects"].every((name) => follow(path.join(dir, name), root, "one of its git paths") !== null)) {
        gitDir = dir;
      }
    }
    if (gitDir) {
      const common = readContained(path.join(gitDir, "commondir"), root)?.trim();
      return { gitDir, commonDir: common ? realDir(gitDir, common, root) : gitDir };
    }
    if (dir === root) break;
  }
  throw refuseCheckout("it is not inside a git repository");
}

/**
 * Make an object directory git may read. Only `pack` and the two-hex fan-out
 * are linked: they hold binary data, while `info/` holds text git would echo.
 */
function linkObjects(source: string, target: string, root: string): void {
  mkdirSync(path.join(target, "info"), { recursive: true });
  for (const entry of list(source)) {
    if (entry.name === "pack" || /^[0-9a-f]{2}$/.test(entry.name)) {
      const real = follow(path.join(source, entry.name), root, "its object store");
      if (!real) continue;
      // git follows a linked object file to wherever it points.
      if (list(real).some((file) => file.isSymbolicLink())) throw refuseCheckout("its object store holds linked files");
      symlinkSync(real, path.join(target, entry.name));
    }
  }
}

export interface BrokerGitDir {
  gitDir: string;
  /** What the push recorded here that the checkout would otherwise have recorded. */
  changes(): PublishBrokerRepoChanges;
  cleanup(): void;
}

export function createBrokerGitDir(options: {
  cwd: string;
  workspaceRoot: string;
  privateDir: string;
  /** The subcommand and its arguments, `push` first. */
  pushArgs: readonly string[];
}): BrokerGitDir {
  const root = realpathSync(options.workspaceRoot);
  const source = findGitDir(options.cwd, root);
  mkdirSync(options.privateDir, { recursive: true, mode: 0o700 });
  const gitDir = realpathSync(mkdtempSync(path.join(options.privateDir, "git-")));
  const cleanup = () => rmSync(gitDir, { recursive: true, force: true });
  try {
    const head = trimRefEnd(readContained(path.join(source.gitDir, "HEAD"), root, MAX_LOOSE_REF_BYTES) ?? "");
    if (!head || !(OID.test(head) || /^ref: refs\/[^\t-\r ]+$/.test(head))) throw refuseCheckout("its HEAD is not readable");

    const checkoutConfig = readConfig(source, root, path.join(gitDir, "config"));
    if (wantsSubmoduleRecursion(options.pushArgs, checkoutConfig)) {
      throw new PublishBrokerRefusal(
        "refusing a push that recurses into submodules: push the submodule itself, then push here with --no-recurse-submodules",
      );
    }
    const config = checkoutConfig.filter(([key]) => COPIED_CONFIG_KEY.test(key));
    if (config.some(([key]) => key === "extensions.refstorage")) {
      throw refuseCheckout("it uses a ref storage format the broker cannot read");
    }
    writeFileSync(
      path.join(gitDir, "config"),
      formatConfig([
        ...config,
        ["core.bare", "true"],
        ["core.logallrefupdates", "true"],
        // Its chain file under `pack/` is text, and git echoes a line of it that does not parse.
        ["core.multipackindex", "false"],
        // The objects are the checkout's, and this directory does not see everything that keeps one alive.
        ["gc.auto", "0"],
        ["maintenance.auto", "false"],
      ]),
    );

    const refs = readRefs(source.commonDir, root);
    // Replace refs would let the pre-push scan read something other than what is sent.
    for (const name of refs.keys()) if (name.startsWith("refs/replace/")) refs.delete(name);
    mkdirSync(path.join(gitDir, "refs"));
    writeFileSync(path.join(gitDir, "HEAD"), `${head}\n`);
    const packed: string[] = [];
    for (const [name, value] of refs) {
      if (!value.startsWith("ref:")) {
        packed.push(`${value} ${name}\n`);
        continue;
      }
      // `packed-refs` cannot hold a symbolic ref, and git pushes one to the branch it names.
      mkdirSync(path.dirname(path.join(gitDir, name)), { recursive: true });
      writeFileSync(path.join(gitDir, name), `${value}\n`);
    }
    writeFileSync(path.join(gitDir, "packed-refs"), packed.join(""));
    const shallow = readContained(path.join(source.commonDir, "shallow"), root);
    if (shallow !== null) {
      const oids = shallow.split("\n").filter((line) => OID.test(line));
      writeFileSync(path.join(gitDir, "shallow"), oids.map((oid) => `${oid}\n`).join(""));
    }

    const stores = [{ listedAs: path.join(source.commonDir, "objects"), depth: 0 }];
    const linked = new Set<string>();
    const alternates: string[] = [];
    for (const { listedAs, depth } of stores) {
      // git follows the links in an object directory before reading it, or anything it lists relative to itself.
      const dir = follow(listedAs, root, "its object store");
      if (dir === null) {
        if (depth === 0) throw refuseCheckout("it has no object store");
        continue; // git skips a missing alternate too
      }
      if (linked.has(dir)) continue;
      const target = path.join(gitDir, linked.size === 0 ? "objects" : `alternate-${linked.size}`);
      linkObjects(dir, target, root);
      if (linked.size > 0) alternates.push(target);
      linked.add(dir);
      // git limits how deeply alternates nest, not how many there are.
      if (depth > 5) continue;
      const listed = readContained(path.join(dir, "info", "alternates"), root) ?? "";
      for (const line of listed.split("\n")) {
        if (!line || line.startsWith("#")) continue;
        if (stores.length > 100) throw refuseCheckout("its object store lists too many alternates");
        stores.push({ listedAs: from(dir, line), depth: depth + 1 });
      }
    }
    writeFileSync(
      path.join(gitDir, "objects", "info", "alternates"),
      alternates.map((dir) => `${dir}\n`).join(""),
    );

    const seenConfig = new Set(config.map(([key, value]) => `${key}\n${value}`));
    return {
      gitDir,
      cleanup,
      changes() {
        const after = readRefs(gitDir, gitDir, MAX_OWN_REF_ENTRIES);
        const names = new Set([...refs.keys(), ...after.keys()]);
        const changedRefs = [...names]
          .filter((name) => name.startsWith("refs/remotes/") && refs.get(name) !== after.get(name))
          .map((name): [string, string | null] => [name, after.get(name) ?? null]);
        const written = readContained(path.join(gitDir, "config"), gitDir) ?? "";
        const upstream = parseConfig(written, path.join(gitDir, "config.after")).filter(
          ([key, value]) => key.startsWith("branch.") && !seenConfig.has(`${key}\n${value}`),
        );
        return { refs: changedRefs, config: upstream };
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
