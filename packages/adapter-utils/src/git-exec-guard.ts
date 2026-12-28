/**
 * Arguments that make git do the same thing in every repository.
 *
 * A repository's own config can name programs: hooks, `core.fsmonitor`, content filters, merge drivers,
 * credential helpers and more. They are for work in the checkout. The server's git uses the host's.
 *
 * - Keys with a fixed name are overridden with `-c`, which outranks every config file.
 * - Other keys (`filter.<name>.clean`) can only be overridden by name, and some must keep the host's
 *   own value, so git is asked for the repository's config first. That is one short git process per
 *   command. A command that can start git inside a submodule needs one more, and two per submodule.
 * - `remote.<name>.uploadpack` cannot be overridden (git keeps the first value it reads), and an
 *   `includeIf` depends on the moment git reads it. A repository that sets one is refused.
 *
 * System and user config keep working for the keys that are read, but not for the fixed ones. A filter
 * that only the repository defines does not run, so its files are seen as they are stored.
 *
 * These settings are decided before the command starts. They are a default for the server's git, not
 * isolation from something that writes to the checkout at the same moment.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";

import { gitGlobalOptions } from "./github-git-egress-shim.js";

const FIXED = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.editor=true",
  // Signing and signature checks run `gpg.program`.
  "commit.gpgSign=false",
  "log.showSignature=false",
  // `ext::` URLs are commands.
  "protocol.ext.allow=never",
  // Each of these starts more git commands inside submodules.
  "diff.submodule=short",
  "submodule.recurse=false",
  "fetch.recurseSubmodules=false",
].flatMap((setting) => ["-c", setting]);

/** Flags that stop a command from starting a second one the settings above do not reach. */
function extraFlags(verb: string, rest: readonly string[]): string[] {
  if (verb === "diff" || verb === "log" || verb === "show") return ["--no-ext-diff", "--no-textconv"];
  // The summary checks submodules of the new commit, which the current index does not list. A new
  // branch at the same commit has no summary, and with this flag git refuses it during a conflict.
  if (verb === "checkout" && !(rest.length === 2 && rest[0] === "-b")) return ["--quiet"];
  return [];
}
/** Verbs that can start git inside a submodule's working tree. */
const SUBMODULE_VERBS = new Set(["add", "checkout", "commit", "diff", "merge-tree", "reset", "status", "submodule"]);

/** Below `.git/modules`, without the directories of loose objects. */
const MAX_MODULE_DIRECTORIES = 100_000;
const MAX_OUTPUT_BYTES = 512 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

/** Says that the check failed or refused, never something about the checkout's health. */
export class GitExecGuardError extends Error {
  readonly code = "ERR_GIT_EXEC_GUARD";
  /** `fatal`: git itself stopped with an error, as for an unreadable index. */
  constructor(message: string, readonly timedOut = false, readonly fatal = false) {
    super(message);
  }
}

const refusal = (key: string) =>
  new GitExecGuardError(
    `git: refusing to use this repository: its config sets ${JSON.stringify(key)}, which the server's git cannot leave out`,
  );

/** Where a git command runs, as git is told: a directory and the global options before the verb. */
type Place = { cwd: string; globals: readonly string[]; deadline: number };

/** Text that git printed (one character per byte), as the exact string to give back to it. */
function exact(latin1: string): string {
  const text = Buffer.from(latin1, "latin1").toString("utf8");
  if (text.includes("\ufffd")) {
    throw new GitExecGuardError(`git: refusing to use this repository: ${JSON.stringify(text)} is not valid UTF-8, so it cannot be named to git`);
  }
  return text;
}

/** The repository or directory is not there. The command itself will say so. */
const NOTHING_THERE =
  /^fatal: (?:not a git repository|this operation must be run in a work tree|cannot change to [^]*: (?:No such file or directory|Not a directory)\s*(?![^]))/m;
/** Any other reason, such as a permission or an I/O error, can be gone when the command runs. */
const CANNOT_ENTER = /^fatal: cannot change to /m;

/** Git's answer, one character per byte: see {@link exact}. Empty when there is no repository to ask. */
async function ask(place: Place, args: string[]): Promise<string> {
  // Not a `git` wrapper that comes first on PATH.
  const git = existsSync("/usr/bin/git") ? "/usr/bin/git" : "git";
  return new Promise((resolve, reject) => {
    execFile(
      git,
      [...FIXED, "-C", place.cwd, ...place.globals, ...args],
      {
        env: { ...process.env, LC_ALL: "C" },
        encoding: "latin1",
        maxBuffer: MAX_OUTPUT_BYTES,
        timeout: Math.max(1, place.deadline - Date.now()),
        killSignal: "SIGKILL",
      },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        if (NOTHING_THERE.test(stderr)) return resolve("");
        const reason = stderr.trim() || error.message;
        reject(new GitExecGuardError(`git: could not read the config of the repository in ${place.cwd}: ${reason}`, error.killed, error.code === 128 && !CANNOT_ENTER.test(stderr)));
      },
    );
  });
}

/** `gpg.program` and `gpg.openpgp.program` are one setting, and git takes the last of them. */
const canonical = (key: string) => (key === "gpg.openpgp.program" ? "gpg.program" : key);
const GPG_DEFAULTS: Readonly<Record<string, string>> = {
  "gpg.program": "gpg",
  "gpg.x509.program": "gpgsm",
  "gpg.ssh.program": "ssh-keygen",
};

/** `-c` settings for one key a repository sets, or null if the key runs nothing. */
function neutralise(key: string, value: string, host: ReadonlyMap<string, string>): string[] | null {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  const section = key.slice(0, first);
  const name = key.slice(last + 1);
  const keep = (neutral: string) => [`${key}=${host.get(key) ?? neutral}`];
  if (section === "includeif") throw refusal(key);
  if (section === "remote" && /^(?:uploadpack|receivepack|vcs)$/.test(name)) throw refusal(key);
  if (section === "filter" && /^(?:clean|smudge|process)$/.test(name)) {
    // An empty command means "no conversion"; `required` would turn that into an error.
    const required = `${key.slice(0, last)}.required`;
    return [...keep(""), `${required}=${host.get(required) ?? "false"}`];
  }
  // `false` reports a conflict. An empty command would report a clean merge that dropped one side.
  if (section === "merge" && name === "driver") return keep("false");
  if (section === "hook" && name === "command") return keep("true");
  if (section === "submodule" && name === "update") return value.startsWith("!") ? [`${key}=checkout`] : null;
  // git looks for `git remote-foo` to fetch from a `foo::` address, and an alias can have that name.
  // git 2.56 also reads it from `[alias ""]`, the key `alias..remote-foo`.
  if (/^alias\.\.?remote-/.test(key.toLowerCase())) return keep("version");
  // git 2.56: lets `submodule.<name>.gitdir` put a submodule's config where this guard does not look.
  if (key === "extensions.submodulepathconfig" && !/^(?:false|no|off|0|)$/i.test(value)) throw refusal(key);
  // It cannot be overridden, but it is only used for `git://`.
  if (key === "core.gitproxy") return ["protocol.git.allow=never"];
  if (key === "core.sshcommand") return keep("ssh");
  // A sort key can ask for the signature of a commit, which git checks with these.
  const gpg = GPG_DEFAULTS[canonical(key)];
  if (gpg) return [`${canonical(key)}=${host.get(canonical(key)) ?? gpg}`];
  if (key === "gpg.ssh.defaultkeycommand") return keep("");
  // git-lfs, when the host uses it as a filter, reads these from the repository too. It fails on an
  // empty command, and an empty agent means none.
  if (/^lfs\.(?:extension\..+\.(?:clean|smudge)|customtransfer\..+\.(?:path|args)|(?:.+\.)?standalonetransferagent)$/s.test(key)) {
    return keep("");
  }
  if (key === "core.askpass") return keep("");
  if (key === "core.alternaterefscommand") return keep("true");
  if (key === "gc.recentobjectshook") return ["gc.auto=0", "maintenance.auto=false"];
  return null;
}

const isCredentialHelper = (key: string) => /^credential\.(?:.+\.)?helper$/.test(key);

type Config = { host: Map<string, string>; hostHelpers: string[]; own: [string, string][] };

/** Git's own reading of the config that applies in a place: the host's, and the repository's own. */
async function readConfig(place: Place): Promise<Config> {
  // `submodule update` corrects a `core.worktree` that leads nowhere, so that may not end the check.
  const readable = place.globals.includes("--git-dir=.git") ? { ...place, globals: ["--git-dir=.git", "--work-tree=."] } : place;
  const fields = (await ask(readable, ["config", "--list", "--null", "--show-scope"])).split("\0");
  const host = new Map<string, string>();
  const hostHelpers: string[] = [];
  const own: [string, string][] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const entry = fields[index + 1]!;
    const newline = entry.indexOf("\n");
    const key = newline < 0 ? entry : entry.slice(0, newline);
    const value = newline < 0 ? "true" : entry.slice(newline + 1);
    if (fields[index] === "local" || fields[index] === "worktree") own.push([key, value]);
    else if (fields[index] !== "command") {
      host.set(canonical(key), value);
      if (isCredentialHelper(key)) hostHelpers.push(`${key}=${value}`);
    }
  }
  return { host, hostHelpers, own };
}

/** The settings a place needs. */
async function settingsOf(place: Place): Promise<string[]> {
  const { host, hostHelpers, own } = await readConfig(place);
  const settings: string[] = [];
  for (const [key, value] of own) {
    const neutral = neutralise(key, value, host)?.map(exact);
    if (!neutral) continue;
    // `-c` ends the key at the first `=`, so it cannot override a name that contains one.
    if (key.includes("=")) throw refusal(key);
    settings.push(...neutral);
  }
  // Helpers add up, so the list is emptied and then rebuilt from the host's own.
  if (own.some(([key]) => isCredentialHelper(key))) settings.push("credential.helper=", ...hostHelpers.map(exact));
  return settings;
}

/** For an index or a submodule that the command may never read. It reports the problem itself if it needs them. */
function nullIfFatal(error: unknown): null {
  if (error instanceof GitExecGuardError && error.fatal) return null;
  throw error;
}

/** Submodules in the index, declared or not. */
async function submodules(place: Place): Promise<Place[]> {
  const index = await ask(place, ["ls-files", "--stage", "--sparse", "-z", "--full-name", ":/"]).catch(nullIfFatal);
  const names = (index ?? "").split("\0").filter((entry) => entry.startsWith("160000 ")).map((entry) => exact(entry.slice(entry.indexOf("\t") + 1)));
  if (names.length === 0) return [];
  const top = exact(await ask(place, ["rev-parse", "--show-toplevel"])).replace(/\n$/, "");
  // Not found from there, because without a `.git` of its own that would be the parent.
  return names.map((name) => ({ ...place, cwd: `${top}/${name}`, globals: ["--git-dir=.git"] }));
}

/** Every git directory below `<gitDir>/modules`. A submodule can have any name, even `a/objects/b`. */
async function moduleGitDirs(place: Place): Promise<Place[]> {
  const gitDir = exact((await ask(place, ["rev-parse", "--absolute-git-dir"]).catch(nullIfFatal)) ?? "").replace(/\n$/, "");
  if (!gitDir) return [];
  const failed = (dir: string, error: unknown) =>
    new GitExecGuardError(`git: could not look for submodules in ${dir}: ${error instanceof Error ? error.message : String(error)}`);
  // Nothing there, a link to a file, or a link git cannot follow either.
  const absent = (error: unknown) => ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");
  const found: Place[] = [];
  // Real paths, so that a directory that links lead to again is not walked again.
  const pending = new Set<string>();
  let objectDirs = 0;
  const add = (dir: string) => {
    if (pending.has(dir)) return;
    pending.add(dir);
    // Walked like any other, but a repository has up to 256 of them. They only have a limit to bound memory.
    if (/\/objects\/[0-9a-f]{2}$/.test(dir)) objectDirs += 1;
    if (pending.size - objectDirs > MAX_MODULE_DIRECTORIES || objectDirs > 10 * MAX_MODULE_DIRECTORIES) {
      throw new GitExecGuardError(`git: more than ${MAX_MODULE_DIRECTORIES} directories in ${gitDir}/modules`);
    }
  };
  const follow = async (link: string) => {
    try {
      add(exact(await fs.realpath(link, { encoding: "latin1" })));
    } catch (error) {
      if (error instanceof GitExecGuardError) throw error;
      if (!absent(error)) throw failed(link, error);
    }
  };
  await follow(`${gitDir}/modules`);
  for (const dir of pending) {
    const names = new Set<string>();
    try {
      // One entry at a time: a directory can hold any number of files.
      for await (const entry of await fs.opendir(dir, { encoding: "latin1", bufferSize: 256 })) {
        if (Date.now() > place.deadline) throw new GitExecGuardError(`git: looking for submodules in ${gitDir}/modules took too long`, true);
        if (["HEAD", "objects", "commondir"].includes(entry.name)) names.add(entry.name);
        if (entry.isDirectory()) add(`${dir}/${exact(entry.name)}`);
        else if (entry.isSymbolicLink()) await follow(`${dir}/${exact(entry.name)}`);
      }
    } catch (error) {
      if (error instanceof GitExecGuardError) throw error;
      // git can open what it cannot list, so the rest is an error.
      if (!absent(error)) throw failed(dir, error);
    }
    // `refs/remotes/origin` has a `HEAD` too. The working tree that its config names may be gone.
    if (names.has("HEAD") && (names.has("objects") || names.has("commondir"))) {
      found.push({ ...place, cwd: dir, globals: ["--git-dir=.", "--work-tree=."] });
    }
  }
  return found;
}

async function settingsFor(start: Place, verb: string, rest: readonly string[]): Promise<string[]> {
  // These also open a submodule's git directory when it is not checked out.
  const opensModules = verb === "merge-tree" || (verb === "submodule" && rest.includes("update"));
  const settings: string[] = [];
  const pending = [start];
  const seen = new Set<string>();
  for (let index = 0; index < pending.length; index += 1) {
    const place = pending[index]!;
    const own = await settingsOf(place).catch((error) => (place === start ? Promise.reject(error) : nullIfFatal(error)));
    if (!own) continue;
    settings.push(...own);
    if (!SUBMODULE_VERBS.has(verb)) continue;
    const next = [...(await submodules(place)), ...(opensModules ? await moduleGitDirs(place) : [])];
    for (const candidate of next) {
      const id = `${candidate.globals.length} ${candidate.cwd}`;
      if (seen.has(id)) continue;
      seen.add(id);
      pending.push(candidate);
    }
  }
  return settings;
}

/** Names of the filters that change stored content and that only the repository in `cwd` defines. */
export async function repositoryOnlyFilters(cwd: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Set<string>> {
  const { host, own } = await readConfig({ cwd, globals: [], deadline: Date.now() + timeoutMs });
  const names = own.map(([key]) => /^filter\.(.+)\.(?:clean|process)$/s.exec(key)?.[1]);
  return new Set(
    names
      .filter((name): name is string => name !== undefined && !host.get(`filter.${name}.clean`) && !host.get(`filter.${name}.process`))
      .map(exact),
  );
}

/**
 * `args` for a git command run in `cwd`, with the host's settings for the programs a repository can name.
 * Leave `cwd` out only for a command that reads no repository, such as `clone`.
 */
export async function guardGitArgs(
  args: readonly string[],
  cwd?: string | null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<string[]> {
  const globals = gitGlobalOptions(args);
  const verb = args[globals.length] ?? "";
  // Runs nothing a repository names, and its callers need the values as they are.
  if (verb === "config") return [...args];
  // It has no way to leave the hooks out.
  if (verb === "bisect") throw new GitExecGuardError("git: bisect can run the repository's hooks, so the server does not use it");
  const place = { cwd: cwd ?? "", globals, deadline: Date.now() + timeoutMs };
  const settings = cwd && verb ? await settingsFor(place, verb, args.slice(globals.length + 1)) : [];
  return [
    ...FIXED,
    ...settings.flatMap((setting) => ["-c", setting]),
    ...args.slice(0, globals.length + 1),
    ...extraFlags(verb, args.slice(globals.length + 1)),
    ...args.slice(globals.length + 1),
  ];
}
