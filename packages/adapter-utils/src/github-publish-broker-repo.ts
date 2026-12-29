// The git directory a brokered push runs in. It belongs to the broker and is
// built from the checkout's data, so git running beside the credential never
// opens a text file the agent can write: repository config can run programs and
// redirect the connection, and a parse error echoes the line it read.

import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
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

import {
  boundedRealpath,
  createPathBudget,
  isUnderRoot,
  PATH_MAX,
  PublishBrokerRefusal,
  wantsSubmoduleRecursion,
} from "./github-publish-broker-policy.js";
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
// What git can use from a loose ref file: an object id, then anything after a space, or a symbolic ref.
const LOOSE_REF = /^((?:[0-9a-f]{40}|[0-9a-f]{64})(?=\s|$)|ref:\s*refs\/\S+$)/;
const PACKED_REF = /^((?:[0-9a-f]{40}|[0-9a-f]{64})) (refs\/\S+)$/;
const COPIED_CONFIG_KEY =
  /^(?:remote\.(?:pushdefault|.+\.(?:url|pushurl|fetch|push|promisor|partialclonefilter))|url\..+\.(?:insteadof|pushinsteadof)|branch\..+\.(?:remote|merge|pushremote)|push\.(?:default|autosetupremote|followtags)|core\.repositoryformatversion|extensions\.(?:objectformat|partialclone|refstorage))$/;

// Never names the resolved path or quotes a line: either could be something only the broker can read.
const refuseCheckout = (why: string) => new PublishBrokerRefusal(`refusing to publish from this checkout: ${why}`);

type Realpath = (p: string) => string;

const capped = (rp: Realpath): Realpath => (p) => {
  // The kernel opens no path this long, and libc `realpath` walks all of it first.
  if (Buffer.byteLength(p) >= PATH_MAX) throw refuseCheckout("a git directory it points at has too long a path");
  return rp(p);
};

// The ref and object walks list up to MAX_REF_ENTRIES names, each resolved, so they get a larger allowance
// than the few paths the setup resolves; it still bounds what each link may cost the broker.
const WALK_LOOKUP_BUDGET = 16 * 32 * 5 * PATH_MAX;

/**
 * `realpath` for a path a checkout's git file names, walked through a budget of lookups per push (as the
 * request's own paths are). The ref and object walks have their own entry caps, which the setup's budget would pre-empt.
 */
const boundedCheckoutRealpath = (max?: number): Realpath =>
  capped(
    boundedRealpath(
      realpathSync.native,
      createPathBudget(
        (p) => readlinkSync(p, { encoding: "buffer" }),
        max,
        "refusing to publish from this checkout: its git directories take too many filesystem lookups to check",
      ).readlink,
      { noun: "a git directory a checkout file names", token: "(path not shown)" },
    ),
  );

/** A checkout file's text, or null if there is none. Refuses one that is not a file under `roots`. */
function readContained(file: string, roots: readonly string[], maxBytes = MAX_FILE_BYTES): string | null {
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
    if (!isUnderRoot(opened, roots) || !stat.isFile()) {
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

function realDir(rp: Realpath, base: string, value: string): string {
  try {
    return rp(from(base, value));
  } catch (error) {
    if (error instanceof PublishBrokerRefusal) throw error;
    throw refuseCheckout("a git directory it points at cannot be resolved");
  }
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

/** Where a directory really is, or null if there is none. Refuses one outside `roots`. */
function resolveDir(rp: Realpath, dir: string, roots: readonly string[], what: string): string | null {
  let real: string;
  try {
    real = rp(dir);
  } catch (error) {
    if (error instanceof PublishBrokerRefusal) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw refuseCheckout(`${what} cannot be resolved`);
  }
  if (!isUnderRoot(real, roots)) throw refuseCheckout(`${what} is outside the shared workspace`);
  return real;
}

function isDirectory(file: string): boolean {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

/** Every ref git would read, as an object id or a `ref: ...` line. */
function readRefs(rp: Realpath, dir: string, roots: readonly string[], maxEntries = MAX_REF_ENTRIES): Map<string, string> {
  const refs = new Map<string, string>();
  let entries = 0;
  const walk = (name: string) => {
    const real = resolveDir(rp, path.join(dir, name), roots, "one of its ref directories");
    if (real === null) return;
    const listed = list(real);
    // Links can show one directory under exponentially many names, and this walk is synchronous.
    // Counted before any is walked, so the listings the parent calls hold stay under the cap too.
    if ((entries += listed.length) > maxEntries) throw refuseCheckout("it has too many refs to read");
    for (const entry of listed) {
      // git ignores dot and `.lock` names here. Whitespace: a newline would add lines to the broker's packed-refs.
      if (entry.name.startsWith(".") || entry.name.endsWith(".lock") || /\s/.test(entry.name)) continue;
      const child = `${name}/${entry.name}`;
      // git follows a linked directory too. A loop of links ends at ELOOP and refuses.
      if (entry.isDirectory() || (entry.isSymbolicLink() && isDirectory(path.join(dir, child)))) walk(child);
      else {
        const text = readContained(path.join(dir, child), roots, MAX_LOOSE_REF_BYTES);
        // Gone since it was listed: `pack-refs` moved it. A dangling link is still there.
        if (text === null && !entry.isSymbolicLink()) continue;
        // "" hides the packed value, as a loose ref git cannot use does.
        refs.set(child, LOOSE_REF.exec(text?.trimEnd() ?? "")?.[1] ?? "");
      }
    }
  };
  walk("refs");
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

function findGitDir(rp: Realpath, cwd: string, roots: readonly string[]): { gitDir: string; commonDir: string } {
  for (let dir = cwd; isUnderRoot(dir, roots); dir = path.dirname(dir)) {
    const dotGit = path.join(dir, ".git");
    let gitDir: string | undefined;
    if (statSync(dotGit, { throwIfNoEntry: false })?.isDirectory()) {
      gitDir = dotGit;
    } else {
      const pointer = readContained(dotGit, roots);
      if (pointer !== null) {
        const target = /^gitdir: (.+?)\r?\n?$/.exec(pointer)?.[1];
        if (!target) throw refuseCheckout("its `.git` file is not a `gitdir:` pointer");
        gitDir = realDir(rp, dir, target);
      } else if (existsSync(path.join(dir, "HEAD")) && existsSync(path.join(dir, "objects"))) {
        gitDir = dir;
      }
    }
    if (gitDir) {
      const common = readContained(path.join(gitDir, "commondir"), roots)?.trim();
      return { gitDir, commonDir: common ? realDir(rp, gitDir, common) : gitDir };
    }
    if (dir === path.dirname(dir)) break;
  }
  throw refuseCheckout("it is not inside a git repository");
}

/**
 * Make an object directory git may read. Only `pack` and the two-hex fan-out
 * are linked: they hold binary data, while `info/` holds text git would echo.
 */
function linkObjects(rp: Realpath, source: string, target: string, roots: readonly string[]): void {
  mkdirSync(path.join(target, "info"), { recursive: true });
  for (const entry of list(source)) {
    if (entry.name === "pack" || /^[0-9a-f]{2}$/.test(entry.name)) {
      const real = resolveDir(rp, path.join(source, entry.name), roots, "its object store");
      if (real) symlinkSync(real, path.join(target, entry.name));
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
  /** Lookups the ref and object walks may cost; for tests. */
  walkLookupBudget?: number;
}): BrokerGitDir {
  const rp = boundedCheckoutRealpath();
  const walkRp = boundedCheckoutRealpath(options.walkLookupBudget ?? WALK_LOOKUP_BUDGET);
  const roots = [options.workspaceRoot, ...(options.scratchRoot ? [options.scratchRoot] : [])].map((dir) =>
    realpathSync(dir),
  );
  const source = findGitDir(rp, options.cwd, roots);
  mkdirSync(options.privateDir, { recursive: true, mode: 0o700 });
  const gitDir = realpathSync(mkdtempSync(path.join(options.privateDir, "git-")));
  const cleanup = () => rmSync(gitDir, { recursive: true, force: true });
  try {
    const head = readContained(path.join(source.gitDir, "HEAD"), roots)?.trim();
    if (!head || !(OID.test(head) || /^ref: refs\/\S+$/.test(head))) throw refuseCheckout("its HEAD is not readable");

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

    const refs = readRefs(walkRp, source.commonDir, roots);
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
    for (const { listedAs, depth } of stores) {
      // git follows the links in an object directory before reading it, or anything it lists relative to itself.
      const dir = resolveDir(rp, listedAs, roots, "its object store");
      if (dir === null) {
        if (depth === 0) throw refuseCheckout("it has no object store");
        continue; // git skips a missing alternate too
      }
      if (linked.has(dir)) continue;
      const target = path.join(gitDir, linked.size === 0 ? "objects" : `alternate-${linked.size}`);
      linkObjects(walkRp, dir, target, roots);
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
        const after = readRefs(realpathSync.native, gitDir, [gitDir], MAX_OWN_REF_ENTRIES);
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
