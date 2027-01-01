// The git directory a brokered push runs in. It belongs to the broker and is
// built from the checkout's data, so git running beside the credential never
// opens a text file the agent can write: repository config can run programs and
// redirect the connection, and a parse error echoes the line it read.

import { isUtf8 } from "node:buffer";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  linkSync,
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
// Linux's PATH_MAX: the kernel refuses a longer path, and walking one here stalls the broker.
const MAX_PATH_LENGTH = 4096;
// 512 levels walked from the root cost about 131k lookups, which the budget below admits.
const MAX_CWD_DEPTH = 512;
// Lookups (opens and link reads) one push may spend walking paths its checkout names.
const DEFAULT_LOOKUP_BUDGET = 1_000_000;
// shortcut: module state, sound while every walk is synchronous; a push's walks share one allowance.
let lookupsLeft = DEFAULT_LOOKUP_BUDGET;
// Linux's O_PATH, which node does not name: a descriptor for a path, whatever it leads to.
const O_PATH = 0o10000000;
// shortcut: a checkout with more loose ref entries than this is refused; raise it if a real one is.
const MAX_REF_ENTRIES = 100_000;
// The broker's own directory also holds what the push added, so its walk gets more room.
const MAX_OWN_REF_ENTRIES = 10 * MAX_REF_ENTRIES;
// Git reads an id or a branch name from a loose ref; the rest of a longer file is never needed.
const MAX_LOOSE_REF_BYTES = 4096;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// ASCII only: git allows other whitespace, such as U+00A0, in a ref name.
// Walked backwards: a `+$` regex is quadratic on a long run of whitespace inside the text.
function trimRefEnd(text: string): string {
  let end = text.length;
  while (end > 0 && /[\t-\r ]/.test(text[end - 1]!)) end -= 1;
  return text.slice(0, end);
}
// What git can use from a loose ref file: an object id, then anything after a space, or a symbolic ref.
const LOOSE_REF = /^((?:[0-9a-f]{40}|[0-9a-f]{64})(?=[\t-\r ]|$)|ref:[\t-\r ]*refs\/[^\t-\r ]+$)/;
const PACKED_REF = /^((?:[0-9a-f]{40}|[0-9a-f]{64})) (refs\/[^\t-\r ]+)$/;
const COPIED_CONFIG_KEY =
  /^(?:remote\.(?:pushdefault|.+\.(?:url|pushurl|fetch|push|promisor|partialclonefilter))|url\..+\.(?:insteadof|pushinsteadof)|branch\..+\.(?:remote|merge|pushremote)|push\.(?:default|autosetupremote|followtags)|core\.repositoryformatversion|extensions\.(?:objectformat|partialclone|refstorage))$/;

// Never names the resolved path or quotes a line: either could be something only the broker can read.
const refuseCheckout = (why: string) => new PublishBrokerRefusal(`refusing to publish from this checkout: ${why}`);

/** Where a walk stands, so a walk of what it leads to need not start again from `/`. */
interface Walk {
  at: string;
  open: readonly number[];
  length: number;
  links: number;
}

/**
 * Follow `file` as the kernel does and give `use` what it leads to, or null if nothing is there. A
 * path that leaves `roots` is refused before anything there is looked at, so it reads the same whether
 * it exists. `held` names the object the walk checked, so swapping a directory afterwards changes
 * nothing; `real` is its path. With `from`, `file` is a name in the directory that walk led to, and
 * its path length and link count carry on, so the limits are those of the whole path.
 */
function follow<T>(
  file: string,
  roots: readonly string[],
  what: string,
  use: (held: string, real: string, here: Walk) => T,
  from?: Walk,
): T | null {
  // Link targets count too: the kernel has no total, and walking a long one stalls the broker.
  let length = from ? from.length + 1 : 0;
  const count = (text: string) => {
    if ((length += Buffer.byteLength(text)) >= MAX_PATH_LENGTH) throw refuseCheckout(`${what} has too long a path`);
  };
  const outside = () => refuseCheckout(`${what} is outside the shared workspace`);
  count(file);
  const parts = file.split("/");
  let at = from?.at ?? "/";
  let links = from?.links ?? 0;
  // From a root down, each directory is held open and the next step is looked up in it, not by path.
  const open: number[] = [...(from?.open ?? [])];
  // Those below this index are the earlier walk's, and stay open.
  let borrowed = open.length;
  // Nothing is held only at or above a root.
  const top = () => (open.length > 0 ? `/proc/self/fd/${open[open.length - 1]}` : "/");
  const back = (to: number) => {
    while (open.length > to) {
      const fd = open.pop()!;
      if (open.length < borrowed) borrowed = open.length;
      else closeSync(fd);
    }
  };
  try {
    while (parts.length > 0) {
      const part = parts.shift()!;
      if (part === "" || part === ".") continue;
      const next = part === ".." ? path.dirname(at) : path.join(at, part);
      // The directories above a root are known to exist, so passing through them says nothing.
      if (!isUnderRoot(next, roots) && !roots.some((root) => isUnderRoot(root, next))) throw outside();
      // Roots are real paths, so what is above one is known to be directories and needs no look.
      if (!isUnderRoot(next, roots)) {
        back(0);
        at = next;
        continue;
      }
      if (part === "..") {
        // `/..` is `/`, where nothing is held.
        if (next !== at) back(open.length - 1);
        at = next;
        continue;
      }
      if (--lookupsLeft < 0) throw refuseCheckout("its git directories take too many filesystem lookups to check");
      try {
        // With nothing held, `next` is a root, or the first step below a root of `/`.
        const child = open.length > 0 ? `${top()}/${part}` : next;
        open.push(openSync(child, O_PATH | constants.O_NOFOLLOW));
        const stat = fstatSync(open[open.length - 1]!);
        if (stat.isSymbolicLink()) {
          back(open.length - 1);
          if (++links > 40) throw refuseCheckout(`${what} cannot be resolved`);
          const bytes = readlinkSync(child, "buffer");
          // Decoded lossily, it would name a different path from the one the kernel follows.
          if (!isUtf8(bytes)) throw refuseCheckout(`${what} cannot be resolved`);
          const target = bytes.toString();
          count(target);
          if (path.isAbsolute(target)) {
            back(0);
            at = "/";
          }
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
    if (!isUnderRoot(at, roots)) throw outside();
    return use(top(), at, { at, open, length, links });
  } finally {
    back(0);
  }
}

const resolve = (file: string, roots: readonly string[], what: string) => follow(file, roots, what, (_held, real) => real);

/** A checkout file's text, or null if there is none. Refuses one that is not a file under `roots`. */
function readContained(file: string, roots: readonly string[], maxBytes = MAX_FILE_BYTES, from?: Walk): string | null {
  return follow(file, roots, "one of its git files", (held) => {
    let fd: number;
    try {
      // The object that was checked, not the path asked for.
      fd = openSync(held, constants.O_RDONLY | constants.O_NONBLOCK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw refuseCheckout("one of its git files cannot be opened");
    }
    try {
      const opened = readlinkSync(`/proc/self/fd/${fd}`);
      const stat = fstatSync(fd);
      if (!isUnderRoot(opened, roots) || !stat.isFile()) {
        throw refuseCheckout("one of its git files is not an ordinary file inside the shared workspace");
      }
      if (stat.size > maxBytes) throw refuseCheckout("one of its git files is too large");
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  }, from);
}

// Joined as text, never tidied: git follows a link before the `..` after it.
const from = (base: string, value: string) => (path.isAbsolute(value) ? value : `${base}/${value}`);

function realDir(base: string, value: string, roots: readonly string[]): string {
  const real = resolve(from(base, value), roots, "a git directory it points at");
  if (real === null) throw refuseCheckout("a git directory it points at cannot be resolved");
  return real;
}

function entriesOf(held: string): Dirent[] {
  try {
    return readdirSync(held, { withFileTypes: true });
  } catch (error) {
    // ENOENT: removed since it was opened.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw refuseCheckout("one of its git directories cannot be listed");
  }
}

/** The entries of a checkout directory, or none if it is not there. */
const list = (dir: string, roots: readonly string[], what: string) => follow(dir, roots, what, entriesOf) ?? [];

function isDirectory(file: string, roots: readonly string[], what = "one of its git paths", from?: Walk): boolean {
  return follow(file, roots, what, (held) => statSync(held).isDirectory(), from) ?? false;
}

/** Every ref git would read, as an object id or a `ref: ...` line. */
function readRefs(dir: string, roots: readonly string[], maxEntries = MAX_REF_ENTRIES): Map<string, string> {
  const refs = new Map<string, string>();
  let entries = 0;
  // Each name is looked up in the directory already held: from `/` for every ref is too slow.
  const walk = (name: string, file: string, from?: Walk) => {
    const visit = (held: string, _real: string, here: Walk) => {
      const listed = entriesOf(held);
      // Links can show one directory under exponentially many names, and this walk is synchronous.
      // Counted before any is walked, so the listings the parent calls hold stay under the cap too.
      if ((entries += listed.length) > maxEntries) throw refuseCheckout("it has too many refs to read");
      for (const entry of listed) {
        // git ignores dot and `.lock` names here. Whitespace: a newline would add lines to the broker's packed-refs.
        if (entry.name.startsWith(".") || entry.name.endsWith(".lock") || /[\t-\r ]/.test(entry.name)) continue;
        const child = `${name}/${entry.name}`;
        // git follows a linked directory too. A loop of links ends at ELOOP and refuses.
        if (entry.isDirectory() || (entry.isSymbolicLink() && isDirectory(entry.name, roots, "one of its ref directories", here))) {
          walk(child, entry.name, here);
        } else {
          const text = readContained(entry.name, roots, MAX_LOOSE_REF_BYTES, here);
          // Gone since it was listed: `pack-refs` moved it. A dangling link is still there.
          if (text === null && !entry.isSymbolicLink()) continue;
          // "" hides the packed value, as a loose ref git cannot use does.
          refs.set(child, LOOSE_REF.exec(trimRefEnd(text ?? ""))?.[1] ?? "");
        }
      }
    };
    follow(file, roots, "one of its ref directories", visit, from);
  };
  walk("refs", path.join(dir, "refs"));
  // Read after the loose refs: the other order can miss a ref that `pack-refs` moves in between.
  for (const line of (readContained(path.join(dir, "packed-refs"), roots) ?? "").split("\n")) {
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
  roots: readonly string[],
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
    const text = readContained(file, roots);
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

function findGitDir(cwd: string, roots: readonly string[]): { gitDir: string; commonDir: string } {
  // Each ancestor is walked from the root down, so the cost grows with the square of the depth.
  if (cwd.split("/").length > MAX_CWD_DEPTH) throw refuseCheckout("its working directory is nested too deeply");
  for (let dir = cwd; isUnderRoot(dir, roots); dir = path.dirname(dir)) {
    const dotGit = path.join(dir, ".git");
    let gitDir: string | undefined;
    if (isDirectory(dotGit, roots)) {
      gitDir = dotGit;
    } else {
      const pointer = readContained(dotGit, roots);
      if (pointer !== null) {
        const target = /^gitdir: (.+?)\r?\n?$/.exec(pointer)?.[1];
        if (!target) throw refuseCheckout("its `.git` file is not a `gitdir:` pointer");
        gitDir = realDir(dir, target, roots);
      } else if (["HEAD", "objects"].every((name) => resolve(path.join(dir, name), roots, "one of its git paths") !== null)) {
        gitDir = dir;
      }
    }
    if (gitDir) {
      const common = trimRefEnd(readContained(path.join(gitDir, "commondir"), roots) ?? "");
      return { gitDir, commonDir: common ? realDir(gitDir, common, roots) : gitDir };
    }
    if (dir === path.dirname(dir)) break;
  }
  throw refuseCheckout("it is not inside a git repository");
}

/**
 * Give git an object directory it can read. Only `pack` and the two-hex fan-out
 * are used: they hold binary data, while `info/` holds text git would echo.
 * Each file is hard-linked (or copied) into the broker's own directory and then
 * inspected there, so the agent cannot swap a link in after the check: git never
 * opens a path the agent can write. (A hard link shares the inode, so the agent can
 * still rewrite the bytes in place; a link is not a copy of the content.)
 */
function linkObject(src: string, dst: string): void {
  try {
    linkSync(src, dst); // link(2) does not follow a link at `src`: a planted one is linked as a link
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    // Removed since it was listed (gc, repack): not offered to git, which fails cleanly if it was needed.
    if (code === "ENOENT" || code === "ENOTDIR") return;
    // shortcut: a copy where the hard link is refused (another filesystem, protected_hardlinks); costs disk for large packs.
    if (!["EXDEV", "EPERM", "EMLINK", "EACCES", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(code)) throw error;
    let fd: number;
    try {
      // O_NONBLOCK: a file swapped for a FIFO must not stall the broker; fstat below refuses it.
      fd = openSync(src, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (openError) {
      const openCode = (openError as NodeJS.ErrnoException).code;
      if (openCode === "ENOENT" || openCode === "ENOTDIR") return;
      throw refuseCheckout("its object store holds linked files");
    }
    try {
      if (!fstatSync(fd).isFile()) throw refuseCheckout("its object store holds linked files");
      copyFileSync(`/proc/self/fd/${fd}`, dst);
    } finally {
      closeSync(fd);
    }
  }
  if (!lstatSync(dst).isFile()) throw refuseCheckout("its object store holds linked files");
}

function linkObjects(source: string, target: string, roots: readonly string[], copied: Map<string, string>): void {
  mkdirSync(path.join(target, "info"), { recursive: true });
  for (const entry of list(source, roots, "its object store")) {
    if (entry.name === "pack" || /^[0-9a-f]{2}$/.test(entry.name)) {
      const dst = path.join(target, entry.name);
      // Listed and linked inside one walk: `held` is the directory that was checked, so renaming a
      // parent and planting a link afterwards changes nothing.
      follow(path.join(source, entry.name), roots, "its object store", (held, real) => {
        // Once each: every name in every store can link to the same large directory.
        const earlier = copied.get(real);
        if (earlier) {
          symlinkSync(earlier, dst);
          return;
        }
        mkdirSync(dst);
        for (const file of entriesOf(held)) {
          if (file.isSymbolicLink()) throw refuseCheckout("its object store holds linked files");
          if (file.isFile()) linkObject(`${held}/${file.name}`, path.join(dst, file.name));
        }
        copied.set(real, dst);
      });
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
  scratchRoot?: string;
  privateDir: string;
  /** The subcommand and its arguments, `push` first. */
  pushArgs: readonly string[];
  /** Lookups the walks may cost; for tests. */
  walkLookupBudget?: number;
}): BrokerGitDir {
  lookupsLeft = options.walkLookupBudget ?? DEFAULT_LOOKUP_BUDGET;
  const roots = [options.workspaceRoot, ...(options.scratchRoot ? [options.scratchRoot] : [])].map((dir) =>
    realpathSync(dir),
  );
  const source = findGitDir(options.cwd, roots);
  mkdirSync(options.privateDir, { recursive: true, mode: 0o700 });
  const gitDir = realpathSync(mkdtempSync(path.join(options.privateDir, "git-")));
  const cleanup = () => rmSync(gitDir, { recursive: true, force: true });
  try {
    const head = trimRefEnd(readContained(path.join(source.gitDir, "HEAD"), roots, MAX_LOOSE_REF_BYTES) ?? "");
    if (!head || !(OID.test(head) || /^ref: refs\/[^\t-\r ]+$/.test(head))) throw refuseCheckout("its HEAD is not readable");

    const checkoutConfig = readConfig(source, roots, path.join(gitDir, "config"));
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

    const refs = readRefs(source.commonDir, roots);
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
    const shallow = readContained(path.join(source.commonDir, "shallow"), roots);
    if (shallow !== null) {
      const oids = shallow.split("\n").filter((line) => OID.test(line));
      writeFileSync(path.join(gitDir, "shallow"), oids.map((oid) => `${oid}\n`).join(""));
    }

    const stores = [{ listedAs: path.join(source.commonDir, "objects"), depth: 0 }];
    const linked = new Set<string>();
    const alternates: string[] = [];
    const checked = new Map<string, string>();
    for (const { listedAs, depth } of stores) {
      // git follows the links in an object directory before reading it, or anything it lists relative to itself.
      const dir = resolve(listedAs, roots, "its object store");
      if (dir === null) {
        if (depth === 0) throw refuseCheckout("it has no object store");
        continue; // git skips a missing alternate too
      }
      if (linked.has(dir)) continue;
      const target = path.join(gitDir, linked.size === 0 ? "objects" : `alternate-${linked.size}`);
      linkObjects(dir, target, roots, checked);
      if (linked.size > 0) alternates.push(target);
      linked.add(dir);
      // git limits how deeply alternates nest, not how many there are.
      if (depth > 5) continue;
      const listed = readContained(path.join(dir, "info", "alternates"), roots) ?? "";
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
        // Its own allowance: the push has succeeded, so setup spending the setup's must not lose the changes.
        lookupsLeft = DEFAULT_LOOKUP_BUDGET;
        const after = readRefs(gitDir, [gitDir], MAX_OWN_REF_ENTRIES);
        const names = new Set([...refs.keys(), ...after.keys()]);
        const changedRefs = [...names]
          .filter((name) => name.startsWith("refs/remotes/") && refs.get(name) !== after.get(name))
          .map((name): [string, string | null] => [name, after.get(name) ?? null]);
        const written = readContained(path.join(gitDir, "config"), [gitDir]) ?? "";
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
