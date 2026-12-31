// PEN-3156: the THIRD egress door. PEN-2527 put `scrubGitHubEgressText` in front
// of the GitHub CLI and PEN-3152 put it in front of the `github` MCP server. The
// `git` wrapper the Helm seed writes alongside them reaches the same destination
// with the same seat token and, on a push, publishes commit messages and file
// contents — a strict superset of what `create_or_update_file` / `push_files`
// carry — with no scrubber anywhere on the path.
//
// This door cannot be fixed the way the other two were. Both of those rewrite a
// payload in flight, which is available to them precisely because nothing has
// hashed it yet. A commit object is content-addressed: altering a blob or a
// message after the fact changes that commit's SHA and every descendant's,
// breaks any signature over them, and desynchronises the agent's local ref from
// what landed. So the enforcement here is REFUSAL, not redaction — the push is
// stopped and the author is told which commit to amend.
//
// Everything in this module is pure. Git is reached only through the injected
// `runGit` callback, so the classification and scanning rules are testable
// without a repository, a remote, or a network.

import {
  ENVIRONMENT_DUMP_MAX_INERT_GAP,
  ENVIRONMENT_INERT_LINE_RE,
  ENVIRONMENT_DUMP_MIN_RUN,
  ENVIRONMENT_RUN_LINE_RE,
  type GitHubEgressScrubClass,
  hasSplitPrivateKey,
  scrubGitHubEgressNulText,
  scrubGitHubEgressText,
} from "./github-egress-scrub.js";
import { IDENTIFIER_CLASS_DECISION_URL } from "./security-decision-records.js";

/**
 * Git global options that consume a SEPARATE following token.
 *
 * Getting this set wrong is not cosmetic: it shifts which token is read as the
 * subcommand. `git -c foo=bar push` would classify as a `foo=bar` subcommand
 * and the push would sail past the guard, so this list is the guard's integrity
 * rather than a parsing nicety. The `--opt=value` spelling is self-contained and
 * is handled separately.
 *
 * ONE KNOWN MISMATCH WITH GIT, and it is safe in the one direction that
 * matters. `--exec-path` takes a value only in its `=` form: bare
 * `--exec-path` PRINTS the exec path and exits without consuming the next
 * token. So for `git --exec-path push origin main` this scan skips `push` as a
 * value and classifies `origin` as the subcommand — not a push, no hook
 * injected. That costs nothing, because git does not push on that invocation
 * either: measured against git 2.47.3, it printed `/usr/lib/git-core`, exited
 * 0, and left the remote with no refs. An invocation that publishes nothing
 * cannot be a hole.
 *
 * Do not read the rest of this set as an exact model of git's parser on the
 * strength of that one. The property the set needs is narrower: over-skipping
 * is safe only while the over-skipped invocation publishes nothing, and
 * UNDER-skipping is what opens a hole. Anything added here should be checked
 * against git for which of the two it can do.
 *
 * Take the list from `handle_options` in git.c: `git -h` omits `--shallow-file`.
 */
const VALUE_TAKING_GLOBAL_OPTIONS: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--exec-path",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--attr-source",
  "--shallow-file",
]);

/** The flag that skips the pre-push hook. */
const NO_VERIFY_FLAG = "--no-verify";

/**
 * True for any token git would resolve to `--no-verify`.
 *
 * Matching the fully-spelled flag alone was a measured bypass. Git's
 * `parse-options` accepts any unambiguous long-option ABBREVIATION, so
 * `--no-veri` and `--no-verif` are `--no-verify` to git while matching no
 * literal spelling here. Measured against git 2.47.3:
 *
 *   git -c core.hooksPath=<h> push --no-veri origin HEAD:refs/heads/t
 *
 * printed no hook output and landed the ref on the remote, while the same push
 * without the flag ran the hook and was refused. The alias leg had the same gap
 * (`alias.q = push --no-veri`).
 *
 * So this tests "could this token be that flag?" rather than enumerating
 * spellings — the enumeration is exactly the parser-disagrees-with-git failure
 * this module sets out to avoid, and a new git release could shorten the
 * accepted prefix without anything here changing. `--no-ver` and shorter are
 * ambiguous with `--no-verbose` and git rejects them outright; refusing them
 * too costs nothing, because no command git accepts is being turned away.
 *
 * The length floor keeps the bare `--` end-of-options separator out.
 *
 * `-n` is deliberately NOT matched. For `push` it means `--dry-run`, not
 * `--no-verify` (see the subcommand's own `-h` output), and it is harmless
 * twice over: the pre-push hook still runs under it, and a dry run publishes
 * nothing even if it did not. Refusing it would reject a safe command while
 * telling the author something untrue about why.
 *
 * The global-option scan needs no equivalent: git does NOT abbreviate those.
 * Measured — `--config-e`, `--config-en` and `--exec-p` are each rejected with
 * `unknown option`.
 */
function isNoVerifyFlag(token: string): boolean {
  return token.length > 2 && NO_VERIFY_FLAG.startsWith(token);
}

/** The config key whose value decides which directory git reads hooks from. */
const HOOKS_PATH_KEY = "core.hookspath";

/** The config section under which an assignment defines an alias. */
const ALIAS_KEY_PREFIX = "alias.";

/**
 * Git verbs that do NOT publish to a remote, and so may pass through unguarded.
 *
 * This is an allowlist, and the direction is the point. The obvious shape is a
 * denylist — refuse `send-pack`, guard `push`, pass everything else — and it
 * was the shape this guard shipped with, as `subcommand === "push"`. It fails
 * OPEN on every verb nobody thought of, which is not a hypothetical: `git
 * send-pack <url> <ref>` classified as not-a-push, went through untouched, and
 * published. Measured against git 2.47.3, `git -c core.hooksPath=<hooks>
 * send-pack <remote> HEAD:refs/heads/x` printed `* [new branch]`, landed the
 * ref, and produced no hook output at all — the guard's own injected config was
 * present and made no difference, because `send-pack` is plumbing and never
 * consults the pre-push hook. Only `push` runs it.
 *
 * So an unrecognised verb refuses. The cost is a loud, self-describing refusal
 * on a verb that turns out to be harmless, which an operator fixes by adding it
 * here. The cost of the other direction is a silent publish, which nobody sees.
 *
 * Derived from `git --list-cmds=builtins,main,others,nohelpers` at git 2.47.3
 * (157 verbs), less three groups held back deliberately:
 *
 *   publishing    `push` (guarded, not listed here), `send-pack`, `http-push`,
 *                 and `subtree`, whose `push` mode shells out to a bare `git`
 *                 that resolves to git's own exec-path rather than back through
 *                 this wrapper. `submodule` is held back for the same reason
 *                 (`foreach`, and `update` with a `!` update command); only its
 *                 read-only `status` passes, see {@link isReadOnlySubmoduleInvocation}.
 *                 `for-each-repo` too: it runs any git command, `push` included.
 *   transport     `remote-http{,s}`, `remote-ext`, `remote-fd`, `remote-ftp{,s}`.
 *                 Invoked directly these speak the transport protocol on stdin,
 *                 which includes push.
 *   server/egress `daemon`, `http-backend`, `instaweb`, `shell`, `receive-pack`,
 *                 `upload-pack`, `upload-archive`, `imap-send`. None has an
 *                 agent use, and each either serves the repository to the
 *                 network or sends its contents somewhere.
 *
 * A third-party verb (`git lfs`, `git flow`) is unrecognised and therefore
 * refused. That is correct for those two specifically — both publish.
 */
const NON_PUBLISHING_GIT_VERBS: ReadonlySet<string> = new Set([
  "add", "am", "annotate", "apply", "archive", "bisect", "blame", "branch",
  "bugreport", "bundle", "cat-file", "check-attr", "check-ignore",
  "check-mailmap", "check-ref-format", "checkout", "checkout-index", "cherry",
  "cherry-pick", "clean", "clone", "column", "commit", "commit-graph",
  "commit-tree", "config", "count-objects", "credential", "credential-cache",
  "credential-store", "describe", "diagnose", "diff", "diff-files",
  "diff-index", "diff-tree", "difftool", "fast-export", "fast-import", "fetch",
  "fetch-pack", "filter-branch", "fmt-merge-msg", "for-each-ref",
  "format-patch", "fsck", "fsck-objects", "gc",
  "get-tar-commit-id", "grep", "hash-object", "help", "hook", "http-fetch",
  "index-pack", "init", "init-db", "interpret-trailers", "log", "ls-files",
  "ls-remote", "ls-tree", "mailinfo", "mailsplit", "maintenance", "merge",
  "merge-base", "merge-file", "merge-index", "merge-octopus", "merge-one-file",
  "merge-ours", "merge-recursive", "merge-recursive-ours",
  "merge-recursive-theirs", "merge-resolve", "merge-subtree", "merge-tree",
  "mergetool", "mktag", "mktree", "multi-pack-index", "mv", "name-rev", "notes",
  "pack-objects", "pack-redundant", "pack-refs", "patch-id", "pickaxe", "prune",
  "prune-packed", "pull", "quiltimport", "range-diff", "read-tree", "rebase",
  "reflog", "refs", "remote", "repack", "replace", "replay", "request-pull",
  "rerere", "reset", "restore", "rev-list", "rev-parse", "revert", "rm",
  "shortlog", "show", "show-branch", "show-index", "show-ref",
  "sparse-checkout", "stage", "stash", "status", "stripspace", "switch",
  "symbolic-ref", "tag", "unpack-file", "unpack-objects", "update-index",
  "update-ref", "update-server-info", "var", "verify-commit", "verify-pack",
  "verify-tag", "version", "whatchanged", "worktree", "write-tree",
]);

/**
 * Allowlisted verbs that run a caller's command, or the diff or merge program git
 * config names (`diff.external`, `mergetool.<name>.cmd`). Git puts its exec-path
 * ahead of PATH for it, so a `git` inside skips this wrapper. The guard's `-c
 * core.hooksPath` is inherited by child git processes, so injecting it keeps the
 * pre-push hook on. Matched by verb, not by `-x`/`run`/`--ext-diff` flags, so todo
 * `exec` lines and `rebase --continue` are covered without copying git's option parser.
 *
 * shortcut: not covered are programs only config, attributes or the environment
 * name for other verbs (editors, filters, textconv, ssh commands), nor a child that
 * passes its own core.hooksPath or --no-verify. Whoever writes those can also run
 * /usr/bin/git. BLO-69925 is to send every child through the guard instead.
 */
const COMMAND_RUNNING_GIT_VERBS: ReadonlySet<string> = new Set([
  "bisect", "diff", "diff-files", "diff-index", "diff-tree", "difftool", "filter-branch",
  "format-patch", "grep", "log", "mergetool", "range-diff", "rebase", "reflog", "show",
]);

/** Of these, the scripts: `--exec-path` can make git expand an alias of the same name. */
const COMMAND_RUNNING_GIT_SCRIPTS: ReadonlySet<string> = new Set(["filter-branch", "mergetool"]);

/** A `-c`/`--config-env` token that pulls in a file, which could set `core.hooksPath` unseen. */
const CONFIG_INCLUDE_PATTERN = /(^|=)include(if\..*)?\.path=/i;

/**
 * Verbs known to publish, as opposed to merely unrecognised.
 *
 * {@link NON_PUBLISHING_GIT_VERBS} decides what is refused, so a publishing verb
 * missing from here is still refused unless an alias of the same name hides it
 * (see {@link UNALIASABLE_GIT_VERBS}). It also lets the refusal say "this
 * publishes without running the hook" where that is known, instead of the weaker
 * "I do not recognise this", which reads like a tooling gap rather than a
 * security decision and invites the wrong fix.
 */
const KNOWN_PUBLISHING_GIT_VERBS: ReadonlySet<string> = new Set([
  "push", "send-pack", "http-push", "subtree", "remote-http", "remote-https",
  "remote-ext", "remote-fd", "remote-ftp", "remote-ftps",
]);

/**
 * Commands the allowlist holds back that git runs in preference to an alias of
 * the same name, so their aliases must not hide them (BLO-68680).
 *
 * The floor under the `gitCommandKind` query, for callers without one, a query
 * that fails, and add-ons that are not installed.
 */
const UNALIASABLE_GIT_VERBS: ReadonlySet<string> = new Set([
  ...KNOWN_PUBLISHING_GIT_VERBS,
  "daemon", "for-each-repo", "http-backend", "imap-send", "instaweb", "receive-pack", "shell",
  "submodule", "upload-archive", "upload-pack", "flow", "lfs",
]);

/** Deprecated builtins that git 2.52+ lets an alias replace, so they are still looked up. */
const ALIASABLE_DEPRECATED_GIT_VERBS: ReadonlySet<string> = new Set(["pack-redundant", "whatchanged"]);

/**
 * Git stops reading global options at these and runs `help` or `version`, so
 * each stands where the verb would and publishes nothing.
 */
const HELP_AND_VERSION_FLAGS: ReadonlySet<string> = new Set(["--help", "-h", "--version", "-v"]);

/**
 * True when `verb` is one git will run without any chance of publishing.
 *
 * Case-sensitive, matching git: `git STATUS` is not `git status` (measured
 * against git 2.47.3 — `git: 'STATUS' is not a git command`). Folding here
 * would admit spellings git itself rejects, which is a widening with no caller.
 */
export function isNonPublishingGitVerb(verb: string): boolean {
  return NON_PUBLISHING_GIT_VERBS.has(verb) || HELP_AND_VERSION_FLAGS.has(verb);
}

/** True when `verb` is a verb this guard knows publishes to a remote. */
export function isKnownPublishingGitVerb(verb: string): boolean {
  return KNOWN_PUBLISHING_GIT_VERBS.has(verb);
}

/**
 * True for `git submodule status`, the one `submodule` form admitted (BLO-41987).
 *
 * `submodule` as a whole stays off {@link NON_PUBLISHING_GIT_VERBS}: `git
 * submodule foreach <cmd>` runs an arbitrary command, and `submodule update`
 * runs a configured `submodule.<name>.update = !<cmd>`. Git puts its own
 * exec-path ahead of PATH for both, so a `push` run inside resolves to the real
 * binary and reaches neither this wrapper nor the hook — the `subtree` hole.
 *
 * `status` only reads, and the server's workspace setup runs `git submodule
 * status --recursive` through this wrapper, treating a refusal as an unusable
 * checkout. Only `-q`/`--quiet` may precede it. A bare `git submodule` also
 * means `status`, but nothing runs it that way, so it stays refused.
 *
 * Residual: an uninitialised submodule still needs `sync` / `update --init`,
 * which stay refused here and always will. That is not a gap -- the *server*
 * no longer comes through this wrapper at all. `resolveServerGitInvocation` in
 * server/src/services/workspace-runtime.ts pins /usr/bin/git for Paperclip's
 * own workspace setup, so it repairs such a checkout itself (BLO-42838). For an
 * agent the refusal stands, and the remedy is an attended repair run with
 * /usr/bin/git directly, not a wider allowlist.
 */
export function isReadOnlySubmoduleInvocation(verb: string, args: readonly string[]): boolean {
  return verb === "submodule" && args.find((arg) => arg !== "-q" && arg !== "--quiet") === "status";
}

/**
 * How many alias hops resolution will walk before refusing.
 *
 * Bounded rather than recursive because the config defining the chain is
 * agent-writable, so an unbounded walk is a denial of service on ourselves. The
 * bound is safe only because exhausting it REFUSES; see the
 * `hop === ALIAS_HOP_LIMIT` branch in {@link classifyGitInvocation}, where
 * falling through instead was a measured hook bypass.
 */
export const ALIAS_HOP_LIMIT = 4;

/**
 * How many objects an annotated-tag chain is peeled through before refusing.
 *
 * Bounded for the same reason as {@link ALIAS_HOP_LIMIT} — the chain is
 * agent-writable and a cycle must not spin a push forever — and safe for the
 * same reason: exhausting it refuses. Set well above any legitimate shape; a
 * tag pointing at a tag is already unusual and a chain of sixteen has no honest
 * use.
 */
export const TAG_PEEL_LIMIT = 16;

/**
 * The environment `--config-env` reads through.
 *
 * Narrower than `NodeJS.ProcessEnv` on purpose: this module is pure, and taking
 * the lookup as data keeps `--config-env` testable without mutating the real
 * environment.
 */
export type GitEgressEnv = Readonly<Record<string, string | undefined>>;

/** The key half of a `<name>=<value>` config assignment, case-folded. */
function assignmentKey(assignment: string): string {
  return (assignment.split("=", 1)[0] ?? "").trim().toLowerCase();
}

/**
 * True when a `<name>=<value>` config assignment targets `core.hooksPath`.
 *
 * The comparison is case-folded because git config keys are case-insensitive in
 * their section and variable names: `-c CORE.HOOKSPATH=...` sets exactly the
 * same key as `-c core.hooksPath=...`, and a case-sensitive check here would see
 * only one of the two spellings. Verified against git 2.47.3.
 */
function isHooksPathAssignment(assignment: string): boolean {
  return assignmentKey(assignment) === HOOKS_PATH_KEY;
}

/**
 * The alias a `<name>=<value>` config assignment defines, or null.
 *
 * Case-folded for the same reason {@link isHooksPathAssignment} is, and
 * measured the same way: against git 2.47.3, `-c alias.YOLO=...` defines the
 * alias `git yolo` runs and `-c ALIAS.zz=...` defines `git zz`, so a
 * case-sensitive match here would see one spelling of three.
 *
 * An assignment carrying no `=` defines nothing. Git rejects `-c alias.b`
 * outright (`missing value for 'alias.b'`, `fatal: unable to parse command-line
 * config`), so there is no boolean-true alias to model.
 */
function aliasAssignment(
  assignment: string,
  options: { fromEnv: boolean; env: GitEgressEnv },
): { name: string; expansion: string } | null {
  const separator = assignment.indexOf("=");
  if (separator < 0) return null;
  const key = assignmentKey(assignment);
  if (!key.startsWith(ALIAS_KEY_PREFIX)) return null;
  const name = key.slice(ALIAS_KEY_PREFIX.length);
  if (!name) return null;
  const raw = assignment.slice(separator + 1);
  // `--config-env` names an environment variable; `-c` carries the value itself.
  const expansion = options.fromEnv ? options.env[raw] : raw;
  return expansion === undefined ? null : { name, expansion };
}

interface GlobalOptionScan {
  /** Index of the first token that is not a global option or its value. */
  subcommandIndex: number;
  /** A caller-supplied `core.hooksPath` override, as spelled, or null. */
  hooksPathOverride: string | null;
  /** Aliases this token run defines, keyed by case-folded name. */
  aliasDefinitions: Map<string, string>;
}

/**
 * Walk git's global options, reporting where the subcommand starts, whether the
 * caller set `core.hooksPath` along the way, and which aliases they defined.
 *
 * All three outputs are security-relevant. Getting the option boundary wrong
 * shifts which token reads as the subcommand, so `git -c foo=bar push` would
 * classify as a `foo=bar` subcommand and sail past the guard. Missing a
 * `core.hooksPath` override lets the caller nominate the hooks directory
 * themselves. Missing an alias DEFINITION is the subtler one and is why
 * `aliasDefinitions` exists at all: an alias defined here is invisible to a
 * separate `git config --get`, so it cannot be looked up after the fact — see
 * {@link classifyGitInvocation}.
 *
 * Only the separate-token `-c <name>=<value>` spelling is modelled because it is
 * the only one git accepts: `-calias.x=push` is rejected with `unknown option`
 * (git 2.47.3), so there is no attached short form to miss.
 */
function scanGlobalOptions(
  tokens: readonly string[],
  env: GitEgressEnv = {},
): GlobalOptionScan {
  let index = 0;
  let hooksPathOverride: string | null = null;
  const aliasDefinitions = new Map<string, string>();
  const define = (assignment: string, fromEnv: boolean) => {
    const alias = aliasAssignment(assignment, { fromEnv, env });
    // Last wins, matching git: `-c alias.d=status -c alias.d=push` runs push.
    if (alias) aliasDefinitions.set(alias.name, alias.expansion);
  };
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (!token.startsWith("-") || HELP_AND_VERSION_FLAGS.has(token)) break;
    // `--opt=value` carries its own value; `--opt value` and `-c x=y` do not.
    if (VALUE_TAKING_GLOBAL_OPTIONS.has(token)) {
      const value = tokens[index + 1];
      if (value !== undefined && (token === "-c" || token === "--config-env")) {
        if (isHooksPathAssignment(value)) hooksPathOverride ??= `${token} ${value}`;
        define(value, token === "--config-env");
      }
      index += 2;
      continue;
    }
    if (token.startsWith("--config-env=")) {
      const assignment = token.slice("--config-env=".length);
      if (isHooksPathAssignment(assignment)) hooksPathOverride ??= token;
      define(assignment, true);
    }
    index += 1;
  }
  return { subcommandIndex: index, hooksPathOverride, aliasDefinitions };
}

/**
 * The leading global options of an invocation, up to but excluding the
 * subcommand.
 *
 * Exported so the wrapper can resolve aliases under the same effective
 * configuration git itself will use — `-C`, `--git-dir` and friends all select
 * WHICH config files an alias lookup reads, and a bare `git config --get` reads
 * the wrong ones.
 */
export function gitGlobalOptions(argv: readonly string[]): string[] {
  return argv.slice(0, scanGlobalOptions(argv).subcommandIndex);
}

/** A hook bypass carried by an alias expansion rather than by argv. */
export interface GitAliasBypass {
  /** The alias the caller invoked. */
  alias: string;
  /** Its expansion, so the refusal can quote what git would have run. */
  expansion: string;
  /**
   * Which bypass the expansion carries.
   *
   * `unquotable` is the fail-closed case: the expansion could not be tokenised
   * the way git would tokenise it, so no claim about its contents is sound.
   *
   * `alias-depth` is the other one: resolution ran out of hops with the chain
   * still unresolved, so whether it reaches a push went unanswered. Neither
   * asserts a bypass is present — both say the question could not be settled,
   * which is why both refuse without waiting for `isPush`.
   *
   * `subsection` refuses the same way: the name is also defined as
   * `[alias "<name>"] command` or `[alias ""] <name>`, either of which git 2.56
   * lets override `alias.<name>`.
   */
  reason: "no-verify" | "hooks-path" | "unquotable" | "alias-depth" | "subsection";
  /**
   * The alias names walked, in order, when the reason is `alias-depth`.
   *
   * Carried so the refusal can name the chain rather than just its head — the
   * author has to find the definition to fix it.
   */
  chain?: readonly string[];
}

/** Alias-carried globals git tolerates (git 2.47.3): -c, --config-env, -p/--paginate and the info options. */
function aliasGlobalsTolerated(tokens: string[]): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "-c" || token === "--config-env") i += 1;
    else if (/^(-c.+|--config-env=.*|-p|--paginate|--(exec|html|man|info)-path(=.*)?)$/.test(token)) continue;
    else return false;
  }
  return true;
}

/**
 * Split an alias expansion the way git splits it, or return null.
 *
 * Git does NOT split an alias on whitespace. It runs the expansion through
 * `split_cmdline()` (`alias.c`), which applies shell-style quoting, so the
 * tokens git acts on are not the tokens a `/\s+/` split produces. That gap was
 * a live bypass, measured against git 2.47.3:
 *
 *   git -c core.hooksPath=<h> -c 'alias.q=push "--no-verify"' q origin HEAD:t
 *
 * split on whitespace yields the token `"--no-verify"` WITH its quotes, which
 * matches no spelling {@link isNoVerifyFlag} accepts, so the expansion read as an
 * ordinary push and the guard injected its hooks path as usual. Git dequoted it
 * to `--no-verify`, skipped the hook, exited 0, and the ref landed on the
 * remote. The scanner never ran.
 *
 * Rules implemented, matching `split_cmdline`: only space, tab, LF and CR split
 * (git's `isspace`, narrower than `\s`); single quotes are literal to the
 * next single quote; double quotes run to the next unescaped double quote and
 * honour backslash escapes; a backslash outside quotes escapes the next
 * character; quoted and bare runs concatenate within one token (`"--no-ver"ify`
 * is one token, `--no-verify`).
 *
 * Returns null on an unterminated quote — which git rejects outright — so the
 * caller can fail closed. Guessing at a string git itself will not parse is how
 * a bypass gets waved through by a scanner that believed it understood the
 * command.
 */
export function splitAliasExpansion(expansion: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let started = false;
  let index = 0;

  while (index < expansion.length) {
    const char = expansion[index]!;

    // git's split_cmdline splits on ASCII whitespace only (isspace: space, \t, \n, \r), not \v/\f/NBSP/U+FEFF.
    if (/[ \t\n\r]/.test(char)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      index += 1;
      continue;
    }

    started = true;

    if (char === "'") {
      const end = expansion.indexOf("'", index + 1);
      if (end === -1) return null;
      current += expansion.slice(index + 1, end);
      index = end + 1;
      continue;
    }

    if (char === '"') {
      index += 1;
      let closed = false;
      while (index < expansion.length) {
        const inner = expansion[index]!;
        if (inner === "\\" && index + 1 < expansion.length) {
          current += expansion[index + 1]!;
          index += 2;
          continue;
        }
        if (inner === '"') {
          closed = true;
          index += 1;
          break;
        }
        current += inner;
        index += 1;
      }
      if (!closed) return null;
      continue;
    }

    if (char === "\\") {
      // Git rejects an alias ending in a lone backslash.
      if (index + 1 >= expansion.length) return null;
      current += expansion[index + 1]!;
      index += 2;
      continue;
    }

    current += char;
    index += 1;
  }

  if (started) tokens.push(current);
  return tokens;
}

/**
 * A verb that reached the wrapper without being cleared as non-publishing.
 *
 * Covers two cases the refusal wording distinguishes but enforcement does not:
 * a verb known to publish (`send-pack`), and one simply not on the allowlist.
 * Both refuse, because the second cannot be shown to be safe.
 */
export interface GitPublishVerb {
  /** The verb git would actually have run. */
  verb: string;
  /** True when {@link isKnownPublishingGitVerb} recognises it. */
  known: boolean;
  /** The alias the caller typed, when the verb was reached through one. */
  alias: string | null;
  /**
   * The alias names walked, ending at {@link verb}, when `alias` is set.
   *
   * Carried for the same reason `alias-depth` carries one: the author has to
   * find the definition to fix it, and the head of the chain is rarely where
   * the publishing verb is written.
   */
  chain?: readonly string[];
}

/**
 * Push options that consume a SEPARATE following token as their value.
 *
 * Exists for exactly one reason: so a value that happens to begin with `+` is
 * not read as a force refspec. The argv `push -o +weird origin main` carries no
 * force, and refusing it would be the "wrong answer refuses any push" failure
 * this guard must not have. Measured against git 2.47.3 — `+weird` was taken as
 * the push-option value and reached the remote as one.
 *
 * Matching is by PREFIX, because git accepts any unambiguous abbreviation of a
 * long option and an abbreviation takes its value the same way (measured:
 * `--force-with-l=<ref>:<sha>` parses as `--force-with-lease=`). Over-consuming
 * on an ambiguous prefix such as `--r` costs nothing: git rejects the
 * invocation outright, so there is no push to miss.
 *
 * The `--opt=value` spelling is self-contained and is handled separately, as it
 * is for the global options.
 */
const PUSH_VALUE_TAKING_OPTIONS: readonly string[] = [
  "--repo",
  "--receive-pack",
  "--exec",
  "--recurse-submodules",
  "--push-option",
];

/** The one short push option that takes a value, `-o <server-specific>`. */
const SHORT_PUSH_OPTION_WITH_VALUE = "o";

/** The short push option that forces, `-f`. */
const SHORT_FORCE_OPTION = "f";

/**
 * True when `token` could be the long option `flag`, including abbreviations.
 *
 * The same "could this token be that flag?" test {@link isNoVerifyFlag} makes,
 * and for the same reason: git's `parse-options` accepts any unambiguous long
 * abbreviation, so enumerating spellings is the parser-disagrees-with-git
 * failure this module exists to avoid. Measured against git 2.47.3, `--mir`,
 * `--mi` and `--m` all reach `--mirror`, and `--force-with-l` reaches
 * `--force-with-lease`.
 *
 * Matching prefixes git currently rejects as AMBIGUOUS (`--forc` could be
 * `--force-with-lease` or `--force-if-includes`) is deliberate and costs
 * nothing: git refuses those invocations itself, so no command git would run is
 * being turned away, and a future git that disambiguated one would find this
 * guard already covering it.
 *
 * The length floor keeps the bare `--` end-of-options separator out.
 */
function couldBeLongOption(token: string, flag: string): boolean {
  return token.length > 2 && flag.startsWith(token);
}

/** What shape of force a push carries. See {@link GitForcePush}. */
export type GitForcePushReason = "force-flag" | "plus-refspec" | "mirror" | "bare-lease";

/** A push that would overwrite remote history without an explicit lease. */
export interface GitForcePush {
  /** Which shape of force was found; the refusal words each differently. */
  reason: GitForcePushReason;
  /** The token carrying it, as spelled, so the refusal can quote it. */
  token: string;
}

/**
 * Classify a `push`'s own arguments as a blind force, a leased force, or
 * neither (PEN-4869).
 *
 * WHAT THIS IS FOR, and what it is NOT. PEN-4764 measured two heartbeat runs of
 * one seat, on two different issues, racing a push to one branch. The collision
 * itself was detected for free, server-side at GitHub, by git's own
 * non-fast-forward rejection — and it was bounded and self-healing. The
 * unbounded harm was the obvious recovery: a blind `push --force` would have
 * destroyed `92ded9ee`, which on comparison was the better of the two fixes.
 *
 * So this predicate does **not** prevent two runs pushing to one branch, and
 * must not be mistaken for the branch-claim mechanism PEN-4868 considered and
 * declined. It prevents the destructive recovery, and nothing else.
 *
 * It is also an ACCIDENT GUARD, NOT ENFORCEMENT. It sits on the same
 * agent-writable surface as the rest of this door — the module header says the
 * same of the credential scanner — so anything that means to force past it can.
 * PEN-3183 tracks moving enforcement off the agent's own machine; that is where
 * a real control lives, and no integrity check bolted on here would substitute
 * for it (the header explains why such a check asserts a boundary that does not
 * exist).
 *
 * The predicate is TOTAL and OFFLINE on purpose. No network, no credential, no
 * run id, no environment read, no config read — nothing that can fail. That
 * property is what made this seam the right home for the check (PEN-4868), and
 * it bounds the rollout risk: this file is on every agent `git` invocation
 * fleet-wide, and PEN-4518 was a full push outage originating at this door. A
 * wrong answer here refuses a FORCE push specifically; it cannot refuse an
 * ordinary one, because nothing but a force token reaches a non-null return.
 *
 * Examples in these comments name the argv without a leading `git`. The
 * repo-wide no-push policy check under `scripts/` rejects a
 * `git`-then-`push` adjacency anywhere in this package, and its
 * comment-stripping heuristic only understands `//` lines, so the same
 * words inside a block comment trip it. Keep the examples in this form.
 *
 * Shapes handled, each measured against git 2.47.3 on a real non-fast-forward
 * push:
 *
 *   --force, -f, and bundled clusters   `-fu` and `-uf` both force.
 *   +<refspec>                          `push origin +HEAD:refs/heads/x`
 *                                       reported `forced update` carrying no
 *                                       `--force` token at all. Still forces
 *                                       after a `--` separator, which is why
 *                                       `--` switches this scan to positional
 *                                       only rather than ending it.
 *   --mirror                            forces every ref; no lease form exists.
 *   --force-with-lease, bare            reported `forced update`. NOT safe: an
 *                                       intervening `git fetch` advances the
 *                                       remote-tracking ref the lease is taken
 *                                       against, and the lease then passes over
 *                                       the very commit it was meant to
 *                                       protect — the PEN-4764 shape exactly.
 *   --force-with-lease=<ref>            same hazard; the expectation still
 *                                       comes from the remote-tracking ref.
 *
 * Accepted: `--force-with-lease=<ref>:<expect>` with both halves non-empty,
 * the form `skills/paperclip/SKILL.md` already mandates.
 *
 * `--force-if-includes` is NOT accepted as an alternative, and is not itself a
 * force: measured, a non-fast-forward push carrying only `--force-if-includes`
 * was `rejected`. It is a safety add-on to `--force-with-lease` and a no-op
 * without one, so admitting it would admit a flag that can silently mean
 * nothing. It passes through untouched alongside an explicit lease, which is
 * the combination that loses no legitimate use.
 *
 * NOT COVERED, stated rather than implied: a `+` carried by CONFIG instead of
 * argv. Measured — with `remote.origin.push = +HEAD:refs/heads/ff`, a bare `git
 * push origin` reported `forced update`. A pure argv predicate cannot see that,
 * and reading config here would cost the totality the paragraph above buys. The
 * config is agent-writable anyway, the same caveat aliases carry, so covering
 * it would not make this enforcement; PEN-3183 is where that gap closes.
 * Config-carried MIRRORING is the same blind spot: with `remote.<name>.mirror
 * = true`, a bare `push <name>` argv force-updates and prunes every ref, and
 * an argv predicate cannot see that either.
 *
 * Ref DELETIONS are deliberately out of scope: `push origin :branch`,
 * `--delete` and `-d` remove a ref but destroy no commits, and deleting a
 * merged branch is routine. Note `:branch` has no leading `+`, so it does not
 * trip the refspec arm by accident.
 *
 * Last-wins negation (`--force --no-force`) is NOT modelled: such an
 * invocation refuses. Git would run it as a non-force, so this is a widening —
 * a pathological one with no honest caller, kept because modelling negation
 * would add state to a predicate whose value is that it has none.
 */
export function classifyForcePush(args: readonly string[]): GitForcePush | null {
  let positionalOnly = false;

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;

    // Everything after `--` is a refspec, including a token spelled like a
    // flag: measured, `git push origin -- -f` failed with `src refspec -f does
    // not match any`, i.e. git read it as a refspec. A `+` one still forces,
    // so the scan narrows rather than stopping.
    if (positionalOnly) {
      if (token.startsWith("+")) return { reason: "plus-refspec", token };
      continue;
    }
    if (token === "--") {
      positionalOnly = true;
      continue;
    }

    if (token.startsWith("--")) {
      const separator = token.indexOf("=");
      const name = separator < 0 ? token : token.slice(0, separator);

      // Checked before the lease arms because `--force` and every abbreviation
      // of it is also a prefix of `--force-with-lease`. Taking the force arm
      // first leaves the lease arms seeing only genuine lease spellings.
      if (couldBeLongOption(name, "--force")) return { reason: "force-flag", token };
      if (couldBeLongOption(name, "--mirror")) return { reason: "mirror", token };

      if (couldBeLongOption(name, "--force-with-lease")) {
        // Bare, or an abbreviation of it: the expectation comes from the
        // remote-tracking ref, which a `fetch` moves.
        if (separator < 0) return { reason: "bare-lease", token };
        const value = token.slice(separator + 1);
        const colon = value.indexOf(":");
        // `<ref>:<expect>` with both halves present is the accepted form. A
        // bare `<ref>` is the remote-tracking-ref hazard again; an empty
        // `<expect>` asserts the ref does not exist, which is a real git
        // meaning but not one this guard needs to admit — the remedy in the
        // refusal produces the full form either way.
        if (colon <= 0 || colon === value.length - 1) return { reason: "bare-lease", token };
        continue;
      }

      // A value-taking option in its separate-token spelling: skip its value so
      // a `+`-leading one is not read as a refspec.
      if (
        separator < 0 &&
        PUSH_VALUE_TAKING_OPTIONS.some((option) => couldBeLongOption(token, option))
      ) {
        index += 1;
      }
      continue;
    }

    if (token.startsWith("-") && token.length > 1) {
      // A short cluster. Measured: `-fu`, `-uf`, `-fn` and `-nf` all force, so
      // the whole cluster is scanned rather than only its first letter.
      for (let at = 1; at < token.length; at += 1) {
        const letter = token[at]!;
        // `-o` takes a value, attached or separate, and that value is not a
        // cluster. Measured: `-ofoo` sent `foo` as the push option — reading
        // its `f` as `--force` would refuse a push carrying none.
        if (letter === SHORT_PUSH_OPTION_WITH_VALUE) {
          if (at === token.length - 1) index += 1;
          break;
        }
        if (letter === SHORT_FORCE_OPTION) return { reason: "force-flag", token };
      }
      continue;
    }

    // A positional: the repository, then refspecs. A leading `+` on any of them
    // is a force, and no remote is named `+something`.
    if (token.startsWith("+")) return { reason: "plus-refspec", token };
  }

  return null;
}

export interface GitInvocationClassification {
  /** The resolved subcommand, or null when argv carries only global options. */
  subcommand: string | null;
  /** True when this invocation would contact a remote to publish refs. */
  isPush: boolean;
  /** True when the invocation asks git to skip hooks. */
  hasNoVerify: boolean;
  /** Index in argv at which the subcommand was found, or -1. */
  subcommandIndex: number;
  /**
   * The command git will run, with aliases spliced in the way git splices them,
   * and the index of its verb. Same as argv and `subcommandIndex` when the
   * subcommand is not an alias, or the walk did not reach a verb.
   */
  expandedArgv: readonly string[];
  verbIndex: number;
  /**
   * A caller-supplied `core.hooksPath` override among argv's global options.
   *
   * Injecting the guard last already beats this one (git takes the LAST `-c`
   * for a key), but it is reported so the wrapper can refuse it explicitly
   * rather than silently discarding what the caller asked for.
   */
  hooksPathOverride: string | null;
  /**
   * A bypass inside an alias expansion. Unlike the argv case this CANNOT be
   * beaten by injection: git expands the alias after the command line, so the
   * expansion's own `-c core.hooksPath=` or `--no-verify` wins.
   */
  aliasBypass: GitAliasBypass | null;
  /**
   * A `!`-prefixed shell alias reached while resolving the subcommand.
   *
   * Set whether or not the chain reached a push, because for a shell alias that
   * question is unanswerable: the expansion is arbitrary shell, and deciding
   * whether it publishes would mean parsing it. The wrapper refuses on this
   * rather than guessing. See `classifyGitInvocation` for why passing it through
   * is not an option.
   */
  shellAlias: GitShellAlias | null;
  /**
   * A verb that is neither `push` nor on the non-publishing allowlist.
   *
   * Set whether or not the chain reached a push — it is set precisely when it
   * did NOT — so, like `shellAlias`, it must be refused ahead of the
   * not-a-push early return. Gating it on `isPush` would discard every one of
   * them, which is the bug it exists to close.
   */
  publishVerb: GitPublishVerb | null;
  /** A name on the alias walk is in {@link COMMAND_RUNNING_GIT_VERBS}. */
  runsCommands: boolean;
  /**
   * A blind force push, when this invocation is one. Null on anything that is
   * not a push, and on a push carrying an explicit
   * `--force-with-lease=<ref>:<expect>`.
   *
   * Computed from the arguments git will hand `push`, which on an alias-carried
   * push means the expansion's own arguments ahead of the caller's — `git -c
   * alias.p='push --force' p origin main` runs `push --force origin main`,
   * and reading only the caller's half would miss the `--force` entirely.
   *
   * See {@link classifyForcePush} for the scope, the two honest limits, and
   * what is deliberately not covered.
   */
  forcePush: GitForcePush | null;
}

export interface GitShellAlias {
  /** The alias the caller invoked. */
  alias: string;
  /** Its expansion, so the refusal can quote what git would have run. */
  expansion: string;
}

/**
 * Split argv into git's global options and its subcommand.
 *
 * Aliases are resolved when the subcommand is not `push` — `git -c
 * alias.yolo=push yolo` is otherwise a complete bypass of this guard.
 * Resolution has two sources, and the order between them is the fix for a
 * measured hole:
 *
 *  1. Aliases the invocation DEFINES ITSELF, via `-c alias.x=...` or
 *     `--config-env=alias.x=VAR`. These come first because git resolves them
 *     first, and because they are invisible to any lookup made in a separate
 *     process: `git -c alias.yolo='push --no-verify' yolo` pushes, while a
 *     plain `git config --get alias.yolo` beside it exits 1 with no output.
 *     Asking `resolveAlias` alone therefore returns nothing, `yolo` classifies
 *     as not-a-push, and the argv is handed to git untouched — which then
 *     expands the alias and skips the hook. Measured end to end against git
 *     2.47.3: the push landed on the remote with the hook never running.
 *  2. `resolveAlias`, for aliases that live in config files. Cheap: a local
 *     config read with no network.
 *
 * Definitions accumulate ACROSS hops, because an expansion's own global options
 * define aliases too — `alias.outer = -c alias.inner=push inner` reaches a push
 * in git 2.47.3, so dropping the inner definition would lose the chain.
 *
 * Resolution is bounded rather than recursive: git permits an alias to expand to
 * another alias, and an unbounded loop here would be a denial-of-service on a
 * config the agent controls.
 *
 * An expansion is parsed with the same global-option scan as argv, not by
 * reading its first word. `alias.sneaky = -c core.hooksPath=/tmp/empty push`
 * expands to a push whose first word is `-c`, so a first-word test classifies it
 * as not-a-push and the guard is never injected at all — measured as a working
 * bypass against git 2.47.3.
 *
 * `gitCommandKind` says what git itself has under that name. A builtin always
 * beats an alias. A `program` (`git-<name>`) falls back to the alias when it
 * cannot be executed, so its alias is skipped only if the name is refused.
 */
export function classifyGitInvocation(
  argv: readonly string[],
  resolveAlias?: (name: string) => string | null,
  env: GitEgressEnv = {},
  gitCommandKind?: (name: string) => "builtin" | "program" | null,
): GitInvocationClassification {
  const globals = scanGlobalOptions(argv, env);

  if (globals.subcommandIndex >= argv.length) {
    return {
      subcommand: null,
      isPush: false,
      hasNoVerify: false,
      subcommandIndex: -1,
      expandedArgv: argv,
      verbIndex: -1,
      hooksPathOverride: globals.hooksPathOverride,
      aliasBypass: null,
      shellAlias: null,
      publishVerb: null,
      runsCommands: false,
      forcePush: null,
    };
  }

  const subcommandIndex = globals.subcommandIndex;
  const subcommand = argv[subcommandIndex]!;
  const rest = argv.slice(subcommandIndex + 1);
  const hasNoVerify = rest.some(isNoVerifyFlag);

  let isPush = subcommand === "push";
  // Accumulated across hops, then kept only if the chain reaches a push: a
  // bypass on an alias that never publishes anything is not this guard's
  // business, and refusing it would break unrelated tooling.
  let pendingBypass: GitAliasBypass | null = null;
  let shellAlias: GitShellAlias | null = null;
  // Set when alias resolution runs out of hops with the chain still live. Like
  // `unquotable`, it means "is this a push?" went unanswered, so the refusal
  // must not be gated on `isPush` — that is the very thing not known.
  let aliasDepthExhausted = false;
  // The verb git will actually run, when it is neither `push` nor cleared as
  // non-publishing. Set at the one place the walk learns what that verb is.
  let publishVerb: GitPublishVerb | null = null;
  let runsCommands = false;
  // Tracked apart from `pendingBypass`, which keeps only the first reason.
  let aliasHooksPath: GitAliasBypass | null = null;
  // The arguments git will hand that verb: an alias's own arguments come first,
  // then the caller's. Only `submodule` reads them, to admit `status` alone.
  let verbArgs: readonly string[] = rest;
  // The global options expansions carry, which git applies after the caller's.
  const aliasGlobals: string[] = [];
  let expandedArgv = argv;
  let verbIndex = subcommandIndex;

  if (!isPush) {
    const definitions = new Map(globals.aliasDefinitions);
    // Git never expands an alias named after a builtin command-running verb, or
    // `worktree` (its prune is refused), so the walk ends there even without an
    // answer from gitCommandKind (case-sensitive: git does expand `Rebase`).
    const aliasIrrelevant = (name: string): boolean => {
      if (name === "worktree") return true;
      if (COMMAND_RUNNING_GIT_VERBS.has(name) && !COMMAND_RUNNING_GIT_SCRIPTS.has(name)) return true;
      const kind = gitCommandKind?.(name);
      // Git runs the alias when it cannot execute a `git-<name>` program (broken shebang, an
      // `--exec-path` without it), so an admitted program's alias is judged too.
      return (
        (kind === "builtin" && !ALIASABLE_DEPRECATED_GIT_VERBS.has(name)) ||
        ((kind === "program" || UNALIASABLE_GIT_VERBS.has(name)) &&
          !isNonPublishingGitVerb(name) &&
          !isReadOnlySubmoduleInvocation(name, verbArgs))
      );
    };
    // Command-line definitions beat config files, as they do in git.
    const lookup = (name: string): string | null => {
      if (aliasIrrelevant(name)) return null;
      const expansion = definitions.get(name.toLowerCase()) ?? resolveAlias?.(name) ?? null;
      // `x = x -y` or `x = -c k=v x` adds nothing: git runs the command `x`, or rejects the alias.
      const tokens = expansion ? splitAliasExpansion(expansion) : null;
      return tokens && tokens[scanGlobalOptions(tokens, env).subcommandIndex] === name ? null : expansion;
    };

    // Which spelling wins depends on config order, so refuse rather than guess.
    // A command-line `alias.<name>` outranks every spelling in any config file.
    const subsectionAlias = (name: string): string | null => {
      if (aliasIrrelevant(name)) return null;
      const plain = name.toLowerCase();
      return (
        definitions.get(`${plain}.command`) ??
        definitions.get(`.${plain}`) ??
        (definitions.has(plain) ? null : (resolveAlias?.(`${name}.command`) ?? resolveAlias?.(`.${name}`) ?? null))
      );
    };

    let name: string | null = subcommand;
    // Names walked, for the refusal message when the cap is exhausted.
    const chain: string[] = [];
    let hop = 0;
    const judgeVerb = (verb: string): void => {
      if (isNonPublishingGitVerb(verb) || isReadOnlySubmoduleInvocation(verb, verbArgs)) return;
      publishVerb = {
        verb,
        known: isKnownPublishingGitVerb(verb),
        alias: hop === 0 ? null : subcommand,
        ...(hop === 0 ? {} : { chain: [...chain, verb] }),
      };
    };
    // `<=`: the last pass judges the name the final hop produced.
    for (; hop <= ALIAS_HOP_LIMIT && name && !isPush; hop += 1) {
      // Every name walked, so the verb left when the hops run out is not the
      // only one judged.
      runsCommands ||= COMMAND_RUNNING_GIT_VERBS.has(name);
      const subsection = subsectionAlias(name);
      // On the last pass the depth refusal below reports it instead.
      if (subsection !== null && hop < ALIAS_HOP_LIMIT) {
        pendingBypass = { alias: name, expansion: subsection, reason: "subsection" };
        break;
      }
      const expansion = lookup(name) || subsection;
      // No expansion means `name` is not an alias, so it is the verb git will
      // actually run — and this is the ONLY place in the walk where that is
      // known. Testing here covers the bare-argv leg (`hop === 0`, `name` is
      // the typed subcommand) and the alias-expansion leg (`hop > 0`, `name`
      // came out of an expansion) with one test. Ally's finding named the two
      // legs as separate call sites; they are deliberately not implemented as
      // two, because two tests of the same property are two things that can
      // drift, and the four bypasses already closed on this path were all
      // drift of exactly that kind.
      if (!expansion) {
        judgeVerb(name);
        // Git refuses an alias carrying any global but the few it tolerates ("alias changes
        // environment variables"); leave argv untouched so git refuses it instead of the wrapper running it.
        if (aliasGlobalsTolerated(aliasGlobals)) {
          expandedArgv = [...argv.slice(0, subcommandIndex), ...aliasGlobals, name, ...verbArgs];
          verbIndex = subcommandIndex + aliasGlobals.length;
        }
        break;
      }
      chain.push(name);
      // The cap is a denial-of-service bound, not a claim that chains stop here —
      // git resolves deeper. Falling through as NOT-a-push was a measured hole:
      // git expanded the whole chain to a push that ran no hook (git 2.47.3).
      // Refuse rather than classify as a push, because the unread tail may carry
      // `--no-verify`.
      if (hop === ALIAS_HOP_LIMIT) {
        aliasDepthExhausted = true;
        // Replaces an earlier hop's reason: that one is dropped unless the chain reaches a push.
        pendingBypass = { alias: subcommand, expansion, reason: "alias-depth", chain: [...chain] };
        break;
      }
      // A `!`-prefixed alias is an arbitrary shell command, and it is the one
      // expansion that escapes this guard completely — so it is recorded for
      // refusal rather than passed through.
      //
      // Passing it through used to be justified on the theory that a bare `git`
      // inside the expansion would re-enter the wrapper through PATH. Measured
      // against git 2.47.3, that is false: git PREPENDS its exec-path to PATH
      // for the shell it spawns, and `/usr/lib/git-core` ships a complete `git`
      // binary. So inside a shell alias, a bare `git push` resolves to
      // /usr/lib/git-core/git — the real one — and neither the wrapper nor the
      // hook is reached. No absolute path is needed for the bypass; the alias
      // supplies it. That makes this the dangerous shape: an ordinary-looking
      // `git <name>` that silently is not guarded.
      //
      // Refusal is the only sound response. Deciding whether the expansion
      // publishes would mean parsing arbitrary shell, and a textual test for
      // `push` is defeated by any indirection. Refusing every shell alias is
      // the conservative direction, and it is cheap: no shell alias is defined
      // in any config the agent image ships.
      if (expansion.startsWith("!")) {
        shellAlias = { alias: name, expansion };
        break;
      }

      // Tokenised the way git tokenises an alias, not on whitespace. See
      // `splitAliasExpansion`: a `/\s+/` split leaves quotes attached, and a
      // quoted `"--no-verify"` then matched nothing and pushed unscanned.
      const tokens = splitAliasExpansion(expansion);
      if (tokens === null) {
        // Unterminated quote. Git rejects this, so it cannot reach a push — but
        // the guard must not be the component that decides that on a guess, and
        // a parser disagreeing with git in the permissive direction is exactly
        // the failure this whole function exists to avoid.
        pendingBypass = { alias: name, expansion, reason: "unquotable" };
        break;
      }
      const expansionGlobals = scanGlobalOptions(tokens, env);
      for (const [alias, value] of expansionGlobals.aliasDefinitions) {
        definitions.set(alias, value);
      }
      const includesConfig = tokens
        .slice(0, expansionGlobals.subcommandIndex)
        .some((token) => CONFIG_INCLUDE_PATTERN.test(token));
      if (expansionGlobals.hooksPathOverride || includesConfig) {
        const bypass: GitAliasBypass = { alias: name, expansion, reason: "hooks-path" };
        aliasHooksPath ??= bypass;
        pendingBypass ??= bypass;
      }

      const expanded: string | null = tokens[expansionGlobals.subcommandIndex] ?? null;
      const expandedRest = tokens.slice(expansionGlobals.subcommandIndex + 1);
      if (!pendingBypass && expandedRest.some(isNoVerifyFlag)) {
        pendingBypass = { alias: name, expansion, reason: "no-verify" };
      }

      if (expanded === "push") {
        isPush = true;
        // Accumulated here as well as below, so an alias-carried push reports
        // the arguments git will actually hand `push`. Without this the force
        // scan would see only the caller's half and `alias.p='push --force'`
        // would read as an ordinary push.
        verbArgs = [...expandedRest, ...verbArgs];
        break;
      }
      aliasGlobals.push(...tokens.slice(0, expansionGlobals.subcommandIndex));
      verbArgs = [...expandedRest, ...verbArgs];
      name = expanded;
    }
  }

  return {
    subcommand,
    isPush,
    hasNoVerify,
    subcommandIndex,
    expandedArgv,
    verbIndex,
    hooksPathOverride: globals.hooksPathOverride,
    // An alias bypass only matters on a push — EXCEPT for the two reasons that
    // exist because "is it a push?" is itself the question that went
    // unanswered, where gating on `isPush` would read the unanswered question
    // as a "no":
    //
    //   unquotable   the expansion could not be tokenised the way git tokenises
    //                one. Git happens to reject an unclosed quote itself
    //                (measured: `fatal: bad alias.q string: unclosed quote`), so
    //                nothing publishes either way — but gating here would make
    //                this guard's safety depend on git's parser agreeing with
    //                ours.
    //   alias-depth  resolution ran out of hops with the chain still live, so
    //                the tail that decides it was never read. Unlike the above,
    //                git does NOT reject this one: the chain resolves fine and
    //                pushes.
    //
    // Where the two parsers disagree the guard must be the stricter one; a
    // visible refusal is the safe direction, a silent pass is not.
    // An alias's hooks path also matters on a verb that runs commands: git
    // applies it after the injected one.
    aliasBypass:
      runsCommands && aliasHooksPath
        ? aliasHooksPath
        : isPush ||
            aliasDepthExhausted ||
            pendingBypass?.reason === "unquotable" ||
            pendingBypass?.reason === "subsection"
          ? pendingBypass
          : null,
    shellAlias,
    publishVerb,
    runsCommands,
    // Only a push can force, so this is not even asked on anything else. That
    // is the rollout property PEN-4869 required: a wrong answer in
    // `classifyForcePush` refuses a force push, never an ordinary one.
    forcePush: isPush ? classifyForcePush(verbArgs) : null,
  };
}

/**
 * Raised when the hook's own stdin carries a ref-update line that does not
 * parse.
 *
 * Separate from {@link GitEgressScanError} because nothing failed to READ here
 * — git handed over input in a shape this parser does not recognise, which is a
 * different fault with a different remedy. Both reach the same place: the
 * runtime catches everything around the scan and refuses.
 */
export class GitEgressInputError extends Error {
  constructor(readonly line: string) {
    super(
      `the pre-push hook received a ref update it could not parse (\`${line}\`), so the refs this push would publish could not be determined`,
    );
    this.name = "GitEgressInputError";
  }
}

export interface PrePushRefUpdate {
  localRef: string;
  localSha: string;
  remoteRef: string;
  remoteSha: string;
}

/** git's all-zero sha, used for "this ref does not exist on the remote yet". */
const NULL_SHA_RE = /^0{40,64}$/;

export function isNullSha(sha: string): boolean {
  return NULL_SHA_RE.test(sha);
}

// The sha fields reach git as arguments, so anything but a full object id is refused.
const OBJECT_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Parse the pre-push hook's stdin: one `<local ref> <local sha> <remote ref>
 * <remote sha>` line per ref being updated.
 *
 * Using git's own computation rather than re-deriving the range from argv is
 * deliberate — refspec resolution, `push.default`, and tracking configuration
 * are git's to interpret, and a second implementation of them would disagree
 * with the push that is actually about to happen.
 *
 * A non-empty line that does not parse THROWS rather than being skipped. Git's
 * format is fixed and refs cannot contain whitespace, so this is not reachable
 * today — but skipping was the one fail-open shape left in a module that is
 * otherwise uniformly fail-closed, and it is the worst kind: `runPrePushHook`
 * treats an empty update list as a pass, so a line that silently failed to
 * parse would publish its ref unscanned rather than merely under-reporting.
 * Refusing costs nothing while the case stays unreachable, and holds if a
 * future git widens the format.
 */
export function parsePrePushInput(input: string): PrePushRefUpdate[] {
  const updates: PrePushRefUpdate[] = [];
  for (const rawLine of input.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 4) throw new GitEgressInputError(line);
    const [localRef, localSha, remoteRef, remoteSha] = parts as [string, string, string, string];
    if (!OBJECT_ID_RE.test(localSha) || !OBJECT_ID_RE.test(remoteSha)) throw new GitEgressInputError(line);
    updates.push({ localRef, localSha, remoteRef, remoteSha });
  }
  return updates;
}

export interface GitPushFinding {
  /** Full sha of the object carrying the material — a commit, or a tag object. */
  commit: string;
  /** Abbreviated sha, for the message. */
  shortCommit: string;
  /**
   * Commit subject, so the author can recognise it without looking it up.
   *
   * ALREADY SCRUBBED at construction, and that is a security invariant rather
   * than a formatting choice. For a `message` finding the subject IS the head of
   * the text that fired the detector, so a one-line commit would otherwise carry
   * the material back out through the refusal — into agent stderr, into run
   * logs, and from there into whatever the agent pastes when it reports the
   * refusal. That is PEN-2526's shape, reached from inside the control built to
   * prevent it. Anything reading this field is reading redacted text.
   */
  subject: string;
  /**
   * Where in the pushed object the material sits.
   *
   * `tag-message` is the annotated-tag object's own message, which is neither a
   * commit message nor file content and is published by the tag ref update
   * itself. It is a separate case because the remedy differs: a tag is retagged,
   * not amended.
   */
  where: "message" | "header" | "content" | "tag-message" | "tag-header";
  /** Which scrub classes fired. */
  classes: GitHubEgressScrubClass[];
  /**
   * A `content` finding on a merge commit. The material is in the conflict
   * resolution (nothing a parent carries is scanned), and the remedy differs:
   * a plain `rebase -i` drops the merge rather than reaching it.
   */
  merge?: boolean;
}

/** Reads git. Returns stdout, or null when the command failed. */
export type GitReader = (args: string[]) => string | null;

/**
 * A git read the scanner needed in order to reach a verdict did not succeed.
 *
 * This exists so an unreadable repository cannot be mistaken for a clean one.
 * Every read below decides either WHICH commits the push would publish or WHAT
 * is inside one, so a failure leaves the scanner with no evidence — and "no
 * evidence of credential-shaped material" is not the same statement as "no
 * credential-shaped material". Treating the two as equivalent turns any git
 * error, including a `maxBuffer` overflow on a large diff, into a silent pass
 * at exactly the moment the push is biggest.
 */
export class GitEgressScanError extends Error {
  constructor(
    readonly command: readonly string[],
    readonly commit?: string,
    /**
     * Overrides the failed-read wording for a refusal that is NOT a failed
     * read. Everything on this path refuses, but the author is told why, and
     * "git failed" would send them to look for a broken repository when the
     * scan in fact ran out of budget. See {@link tagPeelExhausted}.
     */
    reason?: string,
  ) {
    super(
      reason ??
        `\`git ${command.join(" ")}\` failed, so ${
          commit ? `commit ${commit.slice(0, 12)}` : "the set of commits this push would publish"
        } could not be read`,
    );
    this.name = "GitEgressScanError";
  }

  static tagWithoutTarget(sha: string): GitEgressScanError {
    return new GitEgressScanError(
      ["cat-file", "tag", sha],
      sha,
      `annotated tag ${sha.slice(0, 12)} has no readable \`object\` header line, so what it points at cannot be scanned; ` +
        "recreate the tag with `git tag -f -a`.",
    );
  }

  /**
   * The annotated-tag peel budget ran out with another tag object still in
   * front of the scanner, so the rest of the chain would be published
   * unscanned.
   */
  static tagPeelExhausted(sha: string, limit: number): GitEgressScanError {
    return new GitEgressScanError(
      ["cat-file", "-t", sha],
      sha,
      `an annotated tag chain deeper than ${limit} objects reached ${sha.slice(0, 12)} with objects still unscanned; ` +
        "a push of the tag ref publishes every object in the chain, so the unscanned tail cannot be reported clean. " +
        "Recreate the tag so it points at its target directly rather than through a chain of tags.",
    );
  }
}

/** Run a read the verdict depends on, refusing rather than guessing on failure. */
function readGit(runGit: GitReader, args: string[], commit?: string): string {
  const output = runGit(args);
  if (output === null) throw new GitEgressScanError(args, commit);
  return output;
}

/**
 * Commits that a push would publish for one ref update.
 *
 * Both arms exclude everything already published under any remote-tracking ref
 * (`--not --remotes`), which is what keeps a branch off a shared base from
 * re-reporting the entire history of the repository. The existing-ref arm
 * additionally excludes `remoteSha` itself, because the pre-push hook's view of
 * what the remote holds is authoritative and can be AHEAD of the local
 * remote-tracking ref when someone else has pushed since the last fetch.
 *
 * PEN-3907: the existing-ref arm used to be a bare `remoteSha..localSha`, which
 * contradicted the narrowness this function claims two paragraphs down. A
 * force-push after rebasing onto a newer upstream puts every intervening
 * upstream commit in that range: measured 43 commits, 4 of them flagged and all
 * 4 already on `origin/master`. Three consequences, all bad, and the third is
 * the dangerous one:
 *
 *   - the author is refused for material they did not write;
 *   - they cannot fix it, because amending another branch's merged history is
 *     not a thing a feature branch can do; and
 *   - the remedy text names the oldest offending commit in a `git rebase -i`
 *     suggestion, so following the tool's own instructions literally means
 *     REWRITING PUBLISHED HISTORY of a shared branch.
 *
 * The third is fixed here rather than in the message: once the range cannot
 * contain a published commit, the suggestion cannot name one. That is a
 * structural fix, so a future edit to the message cannot reintroduce it.
 *
 * This also removes an asymmetry that bought nothing. The strict arm was only
 * ever reachable for a ref the remote already has, and an author refused by it
 * could push the identical commits to a fresh branch name and take the lenient
 * arm — so the extra strictness never held against anyone who wanted around it,
 * while falling on every ordinary rebase.
 *
 * A known trade-off, recorded rather than fixed: `--remotes` is EVERY remote,
 * not the push target's. A commit present only on a second remote — a fork, an
 * upstream — is genuinely reaching this one for the first time and is skipped.
 * The exclusion set is therefore agent-writable via `git remote add`, which sits
 * oddly beside the hook's refusal to scope itself by remote URL. It stays as it
 * is because the alternative is worse in the common case: scoping to the target
 * remote re-reports every commit a branch shares with an already-published
 * upstream, on every push, with nothing the author can amend. The residual is
 * narrow — material already published to another remote, i.e. already disclosed
 * once — where the alternative's cost falls on ordinary clean pushes.
 * BLO-46233 extends it to merges: `scanCommit` now reads only a merge's own
 * resolution, so a parent excluded because a DIFFERENT remote has it is no
 * longer re-scanned through the merge, as it accidentally was under `-m`.
 *
 * PEN-3907 widened that trade-off to the existing-ref arm, which previously did
 * not consult `--remotes` at all. Stated plainly so it is not discovered later:
 * an agent can now also shrink a FORCE-PUSH's scan range by adding a remote and
 * pushing there first. That is not a new capability — the same agent could
 * always take the lenient arm by pushing to a branch name the remote does not
 * have — so the change costs no enforcement that was holding, and PEN-3183
 * tracks moving enforcement off the agent's machine, which is the only thing
 * that closes this class properly.
 *
 * Throws {@link GitEgressScanError} if `rev-list` fails: without its output the
 * scanner does not know what the push contains, and an empty list would read as
 * "nothing to check" and pass.
 */
export function commitsForRefUpdate(
  update: PrePushRefUpdate,
  runGit: GitReader,
): string[] {
  if (isNullSha(update.localSha)) return []; // a deletion publishes no content
  const args = isNullSha(update.remoteSha)
    ? ["rev-list", update.localSha, "--not", "--remotes"]
    : ["rev-list", update.localSha, "--not", update.remoteSha, "--remotes"];
  return readGit(runGit, args)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

// A key body line (PEM wraps at 64, OpenSSH at 70), bare or as a quoted string literal, and the armor
// lines that may precede the body, quoted the same way. A quoted or marker-led body line needs mixed case and a digit
// (only a bare token skips that), so hex digests and most paths are not body. The lead is bounded to one marker so a long run of `+` or `/` cannot backtrack quadratically.
// A comment tail may not be followed by code once it closes (`/* x */ loadKey(),` is code, not armor).
// shortcut: a literal with code before it on its line (`key += "…"`) is not recognised.
const KEY_QUOTE_OPEN = /(?:u8|[rRbBuU@]{0,2})(?:"""|'''|["'`])/.source;
const KEY_QUOTE_CLOSE = /(?:"""|'''|["'`])[ \t\r+,;.&_)\]}\\]*(?:(?:\/\/|#|--).*|\/\*(?:(?!\*\/).)*(?:\*\/[ \t\r]*(?:(?:\/\/|#|--).*)?)?)?\r?/.source;
const KEY_LEAD = String.raw`(?:(?:\/{1,3}|-{1,2}|#{1,2}|;{1,2}|%{1,2}|[+.&*])[ \t]*)`; // one list/comment/concat marker (doubled where real: `///`, `##`) before the literal: `+ "MIIE…"`, `- MIIE…`; bounded so `../` paths are not a lead and a long `+`/`/` run cannot backtrack quadratically
// shortcut: markers separated by a space (`// - MIIE…`, `> MIIE…`) are not recognised, so that body line closes a published header.
const KEY_LA = String.raw`(?=[A-Za-z0-9+/]*[a-z])(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*\d)`;
// Quoted (optionally led) or marker-led bodies need the lookaheads; only a bare token skips them.
const KEY_BODY_LINE_RE = new RegExp(
  String.raw`^[ \t]*(?:${KEY_LEAD}?${KEY_QUOTE_OPEN}${KEY_LA}|${KEY_LEAD}${KEY_LA}|)` +
    String.raw`[A-Za-z0-9+/]{32,}(?![A-Za-z0-9+/])={0,2}(?:\\[rn])*(?:${KEY_QUOTE_CLOSE}|\\?[ \t\r]*)$`,
);
// The lead sits inside the optional group so a lone marker line is not a blank armor line.
const KEY_ARMOR_LINE_RE = new RegExp(
  String.raw`^[ \t]*(?:${KEY_LEAD}?(?:(?:${KEY_QUOTE_OPEN})?(?:Version|Comment|MessageID|Hash|Charset|Proc-Type|DEK-Info):.*` +
    String.raw`|${KEY_QUOTE_OPEN}(?:\\[rn])*${KEY_QUOTE_CLOSE}))?\r?$`,
);

/**
 * Reduce a unified diff to just the content it ADDS, with the `+` markers
 * removed.
 *
 * This is load-bearing, not tidying. `scrubGitHubEgressText`'s environment-dump
 * detector anchors each assignment to the start of a line
 * (`^[ \t]*[A-Z][A-Z0-9_]{2,}=`), and every added line in a patch arrives
 * prefixed with `+`. Scanning raw `git show` output would therefore be blind to
 * an environment dump — which is the exact class that caused PEN-2526, the
 * exposure this whole control descends from. Stripping the marker restores the
 * anchor.
 *
 * Only added lines are kept. Context and removed lines are, by definition,
 * already on the remote; reporting them would refuse a push for material the
 * author cannot remove by amending anything in this range.
 *
 * One thing is inferred from unchanged lines: added key body directly under an
 * unchanged private-key BEGIN line gets a stand-in header, so it is recognised.
 * shortcut: only armor and body lines may sit between, within KEY_HEADER_CONTEXT lines. A kept
 * comment or other line closes the header, as a header constant followed by code must not refuse.
 * A lone added final line under 32 characters is not body: the lines before it are already published.
 *
 * The parse is a hunk-state machine rather than a prefix test, and that is the
 * fix for a measured blind spot. Skipping every line starting with `+++` — the
 * way to drop a `+++ b/path` file header — also discarded any ADDED CONTENT
 * LINE whose own text begins with `++`, because git emits that as `+++...`.
 * Measured: a file whose first line is `++<token>` produced the patch line
 * `+++<token>`, and the token was gone before `scrubGitHubEgressText` ever saw
 * it. That drops a real detection outright, because the vendor-key, JWT and
 * long-assignment detectors are `\b`-anchored substring matches rather than
 * line-anchored ones, so the line carried the whole finding.
 *
 * Tightening to `+++ ` with a trailing space does NOT fix it — content
 * beginning `++ ` reproduces it exactly. What separates the two is position,
 * not spelling: `---`/`+++` are headers only BEFORE the first `@@` of a file
 * block. Inside a hunk every line carries a one-character origin marker, so a
 * leading `+` is content no matter what follows it, and exactly one `+` comes
 * off.
 *
 * Outside a hunk the `+++ <path>` header is dropped so a path is not mistaken
 * for content, but any OTHER `+` line is still kept. Git emits no content
 * outside a hunk, so that branch is unreachable on real `git show` output; it
 * is there so malformed or synthetic input over-reports rather than
 * under-reports. Every uncertainty about what is content resolves toward
 * scanning more, because the cost of a spurious line is a false refusal the
 * author can read, and the cost of a dropped one is a credential on the remote.
 *
 * A `@@` line marks where an environment-dump run ends: between hunks, at an
 * unchanged line of real code inside one, and where more than
 * ENVIRONMENT_DUMP_MAX_INERT_GAP lines in a row are unchanged in every column.
 * Unchanged blank and comment lines there count toward the gap, unless the gap
 * also holds an unchanged assignment, which is dropped along with them.
 * shortcut: longer unchanged stretches always split; reading the new blob would close that, if
 * a dump ever slips through that way.
 */
export function addedLinesFromPatch(patch: string): string {
  const added: string[] = [];
  // Origin-marker columns per body line: 1 for an ordinary `@@` hunk, N for a
  // combined (`--cc`) hunk of an N-parent merge, whose header opens with N+1
  // `@`. 0 means "not in a hunk".
  let width = 0;
  // Unchanged new-file lines since the last added one.
  let gap: string[] = [];
  // Lines in a row unchanged in every column, and whether such a stretch since the last added line was too long.
  let still = 0;
  let apart = false;
  // An unchanged private-key BEGIN line is still open here.
  let openKey = false;
  for (const line of patch.split("\n")) {
    if (width > 0) {
      const marker = line.slice(0, width);
      // Added relative to EVERY parent — the only lines a merge introduces.
      // A combined line with any ` ` or `-` column is already on that parent,
      // and every parent is either published or scanned on its own (BLO-46233).
      if (marker === "+".repeat(width)) {
        if (apart || gap.some((l) => !ENVIRONMENT_RUN_LINE_RE.test(l))) added.push("@@");
        else if (gap.every((l) => ENVIRONMENT_INERT_LINE_RE.test(l))) {
          // Placeholders, not text: unchanged lines are already published. A longer gap splits anyway.
          if (gap.length > ENVIRONMENT_DUMP_MAX_INERT_GAP) added.push("@@");
          else for (const _ of gap) added.push("");
        }
        gap = [];
        still = 0;
        apart = false;
        const text = line.slice(width);
        if (openKey && KEY_BODY_LINE_RE.test(text)) {
          added.push(["-----BEGIN", "PRIVATE KEY-----"].join(" "));
          openKey = false;
        } else if (!KEY_ARMOR_LINE_RE.test(text)) openKey = false;
        added.push(text);
        continue;
      }
      // The rest of a hunk body: context, removals, mixed combined columns, the
      // no-newline marker, and the bare empty line git emits for a blank context
      // line under `diff.suppressBlankEmpty`.
      if (/^[ +-]*$/.test(marker) || line.startsWith("\\")) {
        if (marker.trim() !== "") still = 0;
        else if (++still > ENVIRONMENT_DUMP_MAX_INERT_GAP) apart = true;
        // Never scanned as content: only what it does to a run matters. A CRLF
        // file's `\r` would hide a code line from the line regexes.
        if (/^[ +]*$/.test(marker)) {
          const text = line.slice(width).replace(/\r$/, "");
          gap.push(text);
          if (hasSplitPrivateKey(text)) openKey = true;
          else if (!KEY_BODY_LINE_RE.test(text) && !KEY_ARMOR_LINE_RE.test(text)) openKey = false;
        }
        continue;
      }
      // Anything else has left the body — a `diff --git` for the next file, or
      // the next `@@`. Fall through to the out-of-hunk tests below.
      width = 0;
    }
    if (line.startsWith("@@")) {
      width = /^@+/.exec(line)![0].length - 1;
      gap = [];
      still = 0;
      apart = false;
      openKey = false;
      if (added.length > 0) added.push("@@");
      continue;
    }
    if (line.startsWith("+++ ")) continue;
    if (line.startsWith("+")) added.push(line.slice(1));
  }
  return added.join("\n");
}

// Context for the key-header reread: an RSA-8192 body is about 100 lines. The reread is limited to
// files whose changed lines hold a base64 run (`git show -G`), so unrelated files cannot overflow it.
// shortcut: a header further above than this is missed; reading the new blob would close that.
const KEY_HEADER_CONTEXT = 200;

/**
 * Scan one commit's message and its introduced content.
 *
 * Both legs matter and they fail differently: PEN-2526 was an environment dump
 * interpolated into prose, which here would land in a commit MESSAGE, while the
 * file-content leg is what makes this door a superset of the MCP write tools.
 *
 * Content is scanned as the commit's own patch rather than as full file bodies,
 * so the finding is attributable to the commit that introduced the material and
 * the remedy is a rewrite of that commit. Material already present on the remote
 * is out of scope here by construction: it has already been published, and
 * re-reporting it would make every push refuse with nothing the author can do.
 *
 * Every read throws {@link GitEgressScanError} on failure rather than being
 * skipped. An unreadable message or patch is an unscanned commit, and letting it
 * through would mean the guard reports clean on precisely the commits it could
 * not inspect. Note this is distinct from an EMPTY read: git exits zero with no
 * output for a commit with an empty message or no diff, and that genuinely is
 * nothing to scan.
 */
export function scanCommit(commit: string, runGit: GitReader): GitPushFinding[] {
  const findings: GitPushFinding[] = [];
  const shortCommit = commit.slice(0, 12);
  // The stored bytes, which no setting can re-decode, and the text `git log` on a
  // clone shows, decoded by the commit's `encoding` header. Either one can hide material.
  const object = readGit(runGit, ["cat-file", "commit", commit], commit);
  const stored = parseGitObject(object).message;
  const decoded = readGit(runGit, ["log", "-1", "--encoding=UTF-8", "--format=%B", commit], commit);
  // NUL-aware like the `gh` and MCP doors: UTF-16 text decoded as UTF-8 hides from the detectors.
  const fired = [stored, decoded]
    .map((message) => ({ message, ...scrubGitHubEgressNulText(message) }))
    .find((reading) => reading.redacted);
  // Scrubbed HERE rather than at the point it is printed, so the invariant
  // belongs to the finding and not to one renderer. The subject of a one-line
  // commit is the material that fired the detector; carrying it raw in the
  // object would leak through any sink that later reads a finding, not just
  // through `formatRefusal`.
  // Taken from the message AS SCRUBBED, line by line: scrubbing the joined line
  // instead loses the line-anchored detectors, so the subject could print what
  // the full-message scan flagged. Each line is trimmed: a stored `\r` would
  // overwrite the refusal line on a terminal.
  // A NUL-aware hit prints only the NUL-aware scrub's own output (markers): deleting NULs breaks the
  // detectors' boundaries, and index-mapping a scrubbed text to original lines shifts when a scrub
  // collapses a multi-line span (PEM block, env dump).
  const subjectText = fired ? fired.text : scrubGitHubEgressText(stored).text;
  const subject = scrubGitHubEgressText(
    subjectText
      .trim()
      .split(/\n\s*\n/)[0]!
      .split("\n")
      .map((line) => line.trimEnd())
      .join(" "),
  ).text;

  if (fired) {
    findings.push({ commit, shortCommit, subject, where: "message", classes: fired.classes });
  }

  // The headers are published with the object: author, committer, and the
  // message of an embedded `mergetag`. `tree`/`parent` are hashes, not text.
  // A continuation line's leading space is stripped so line-anchored detectors apply.
  const header = object
    .slice(0, object.indexOf("\n\n") === -1 ? object.length : object.indexOf("\n\n"))
    .split("\n")
    .filter((line) => !/^(tree|parent) [0-9a-f]+$/.test(line))
    .map((line) => line.replace(/^ /, ""))
    .join("\n");
  const headerScrub = scrubGitHubEgressNulText(header);
  if (headerScrub.redacted) {
    findings.push({ commit, shortCommit, subject, where: "header", classes: headerScrub.classes });
  }

  // `--format=` suppresses the commit header so the message is not scanned
  // twice and reported as two findings. `--no-color` keeps escape sequences out
  // of the scrubbed text. `--cc` makes a merge emit a COMBINED diff, whose
  // all-`+` lines are exactly the content absent from every parent — i.e. the
  // conflict resolution. BLO-46233: this was `-m`, which emits a patch against
  // EACH parent, so "merge master into my branch" re-scanned every line master
  // had added since the branch point and refused content already published.
  // Every parent is either reachable from a remote or inside the scanned range,
  // so narrowing the merge to what no parent carries drops nothing. A
  // non-merge's `--cc` output is byte-identical to the plain patch.
  //
  // `--text` and `--no-textconv` are SECURITY flags, not formatting ones. Both
  // defeat a way for a file's real bytes never to reach this scanner, and each
  // was verified against git 2.47 by committing the material and reading what
  // `show` emitted:
  //
  //   --text         Without it git prints `Binary files ... differ` and NO `+`
  //                  lines for anything it considers binary, so
  //                  `addedLinesFromPatch` returns the empty string and the
  //                  commit is reported clean. Two ways in: a single NUL byte in
  //                  the first 8000 bytes makes any file binary, and a
  //                  `.gitattributes` entry marking a path `-diff` does the same
  //                  to a plain-ASCII one. The second is the wider hole —
  //                  `* -diff` blanks the content leg for the WHOLE tree, needs
  //                  no binary content at all, and is committed in the same push
  //                  it hides.
  //   --no-textconv  A `diff.<driver>.textconv` in the repository's own config,
  //                  bound to a path by `.gitattributes`, replaces a file's
  //                  content with that command's output for display. It is
  //                  ordinary repo config, so it is agent-writable, and it
  //                  launders the bytes before the scanner ever sees them.
  //
  // Size policy is the reader's `maxBuffer`, and it fails closed: an oversized
  // read leaves spawnSync with `ENOBUFS` and a null status, `makeGitReader`
  // returns null, and `readGit` throws rather than scanning a truncated patch.
  // That is deliberate — the alternative is scanning a prefix and calling the
  // rest clean, which is worst exactly when the push is biggest.
  //
  // One exception, and it is fail-closed: git's combined diff IGNORES `--text`,
  // so on a merge a NUL-bearing or `-diff` file still prints `Binary files
  // differ` with no `+` lines — the hole `--text` exists to close. Any binary
  // line in the combined output re-reads the whole commit per parent, which does
  // honour `--text`. Not `-m`: `log.diffMerges` decides what that prints. That
  // restores the pre-BLO-46233 over-report for that merge.
  // ponytail: whole-commit fallback; narrow it to the binary paths if merges
  // with binary resolutions start refusing on parent content in practice.
  // Pinned, so `diff.interHunkContext` config cannot change which lines join.
  // Four context lines, so a key header stays in the hunk past its armor lines. `addedLinesFromPatch`
  // splits environment runs at unchanged stretches over ENVIRONMENT_DUMP_MAX_INERT_GAP, however wide the hunk.
  const show = (mode: "--cc" | "--diff-merges=separate", context = 4, ...filter: string[]) =>
    readGit(
      runGit,
      ["show", "--format=", "--no-color", mode, `--unified=${context}`, "--inter-hunk-context=0", "--text", "--no-textconv", ...filter, commit],
      commit,
    );
  let mode: "--cc" | "--diff-merges=separate" = "--cc";
  let patch = show(mode);
  // A merge's combined diff labels every file `diff --cc`; a non-merge's says
  // `diff --git`. Read before any fallback, and present even when the only file
  // is binary and there is no `@@@` hunk.
  const merge = /^diff --cc /m.test(patch);
  if (/^Binary files /m.test(patch)) {
    mode = "--diff-merges=separate";
    patch = show(mode);
  }
  if (patch) {
    const added = addedLinesFromPatch(patch);
    const classes = [...scrubGitHubEgressNulText(added).classes];
    // The header may sit above the hunk. Reread wider only when added text looks like key body, and
    // take only the key class from it, so how other material is split into runs does not change.
    if (!classes.includes("private-key-block") && added.split("\n").some((l) => KEY_BODY_LINE_RE.test(l))) {
      const wide = scrubGitHubEgressNulText(addedLinesFromPatch(show(mode, KEY_HEADER_CONTEXT, "-G[A-Za-z0-9+/]{32}"))).classes;
      if (wide.includes("private-key-block")) classes.push("private-key-block");
    }
    if (classes.length > 0) {
      findings.push({ commit, shortCommit, subject, where: "content", classes, ...(merge ? { merge } : {}) });
    }
  }

  return findings;
}

/**
 * Scan the annotated-tag objects a ref update would publish.
 *
 * `commitsForRefUpdate` peels a tag to the commits it reaches, because that is
 * what `rev-list` does — measured: `rev-list <tag-sha> --not --remotes` returns
 * the tagged COMMIT and never the tag object itself. So a tag object's own
 * message is reachable by nothing `scanCommit` reads, while a ref update naming
 * `refs/tags/<tag>` publishes that object verbatim, free-form message included.
 * A generated release tag that interpolates build environment into its message
 * is the PEN-2526 class exactly, on a ref update whose commits are all clean.
 *
 * Lightweight tags need nothing here: their ref points straight at a commit, so
 * `cat-file -t` reports `commit` and the commit leg already covers it.
 *
 * The peel loop handles a tag pointing at a tag, which git permits. It is
 * bounded rather than `while (true)`: a malformed or cyclic chain must not spin
 * a push forever. Exhausting that bound REFUSES rather than returning what it
 * has, for the same reason the alias hop limit does. Pushing `refs/tags/<tag>`
 * sends every object in the chain, not just the first, so a chain longer than
 * the budget would publish objects — messages included — that nothing read.
 * Returning the findings so far would be a clean verdict on an unscanned tail,
 * which is the permissive direction and contradicts this module's rule that
 * every uncertainty resolves toward scanning more.
 *
 * The budget is checked AFTER the type read, so a chain that is exactly
 * {@link TAG_PEEL_LIMIT} tags deep and then reaches a commit terminates
 * normally. Only a further tag object — one this loop would have had to scan
 * and cannot — refuses.
 *
 * Reads throw {@link GitEgressScanError} rather than being skipped, for the same
 * reason as every other read on this path — an unreadable tag object is an
 * unscanned tag object, and treating it as clean would report a pass on
 * precisely what could not be inspected.
 */
export function scanAnnotatedTags(
  update: PrePushRefUpdate,
  runGit: GitReader,
): GitPushFinding[] {
  if (isNullSha(update.localSha)) return []; // a deletion publishes no object

  const findings: GitPushFinding[] = [];
  let sha = update.localSha;

  for (let depth = 0; ; depth += 1) {
    if (readGit(runGit, ["cat-file", "-t", sha], sha).trim() !== "tag") break;

    // A tag object is in front of us and the budget is gone: this one and
    // everything behind it would be published unscanned. Refuse.
    if (depth >= TAG_PEEL_LIMIT) throw GitEgressScanError.tagPeelExhausted(sha, TAG_PEEL_LIMIT);

    const raw = readGit(runGit, ["cat-file", "tag", sha], sha);
    const shortCommit = sha.slice(0, 12);
    const { name: headerName, target, header, message } = parseGitObject(raw);
    // The tag being pushed is the ref's tag, not the header name: `git tag new old`
    // pushes `refs/tags/new` pointing at an object headed `old`. The remedy recreates a
    // LOCAL tag, so prefer the local ref, then the remote one. Deeper chain objects have no ref of their own.
    const pushedRef = depth === 0 ? [update.localRef, update.remoteRef].find((ref) => ref.startsWith("refs/tags/")) : undefined;
    const name = pushedRef ? pushedRef.slice("refs/tags/".length) : headerName;
    const subject = name ? `tag ${scrubGitHubEgressText(name).text}` : "annotated tag";

    // The header is published with the object like a commit's author line; it is a deny-list (only `object`/`type` are skipped), so `tag`, `tagger` and any other line are scanned.
    const headerScrub = scrubGitHubEgressNulText(header);
    if (headerScrub.redacted) {
      findings.push({ commit: sha, shortCommit, subject, where: "tag-header", classes: headerScrub.classes });
    }

    if (message) {
      const scrubbed = scrubGitHubEgressNulText(message);
      if (scrubbed.redacted) {
        findings.push({
          commit: sha,
          shortCommit,
          // Scrubbed for the same reason a commit subject is: a tag name is
          // author-chosen free text that ends up in the refusal, and in the
          // `git tag -f -a <name>` remedy line.
          subject,
          where: "tag-message",
          classes: scrubbed.classes,
        });
      }
    }

    // Follow `object` to whatever this tag points at; a commit ends the walk on
    // the next iteration's type check.
    // No target means the rest of the chain cannot be read, so it would be
    // published unscanned. git rejects such a tag on write (mktag/fsck) but
    // `hash-object --literally` can forge one. Refuse.
    if (!target) throw GitEgressScanError.tagWithoutTarget(sha);
    if (target === sha) break;
    sha = target;
  }

  return findings;
}

/**
 * Split a raw tag object into its tag name and its message.
 *
 * The object is a header block (`object`, `type`, `tag`, `tagger`) terminated by
 * ONE blank line, then the free-form message. Splitting on the first blank line
 * rather than counting headers keeps this correct if git ever adds a header, and
 * keeps header text out of the scanned body. The header is returned for scanning as
 * a deny-list: only the `object` and `type` lines are skipped; `tag`, `tagger` and any
 * other line are scanned, since a hand-built tag object can carry free text in any of them.
 */
function parseGitObject(raw: string): { name: string | null; target: string | undefined; header: string; message: string } {
  const separator = raw.indexOf("\n\n");
  const header = separator === -1 ? raw : raw.slice(0, separator);
  const message = separator === -1 ? "" : raw.slice(separator + 2);
  // A deny-list, as for commit headers: only the `object <hex>` and `type <word>` lines are known
  // inert, so `tag`, `tagger` and any other line of a hand-built object (`hash-object --literally`) is scanned.
  const freeText = header.split("\n").filter((line) => !/^object [0-9a-f]{40,64}$/.test(line) && !/^type (commit|tree|blob|tag)$/.test(line))
    .map((line) => line.replace(/^ /, "")) // continuation line: strip the space so line-anchored detectors apply
    .join("\n");
  // Header only: an `object <hex>` line in the free-form message must not redirect the walk.
  const target = /^object ([0-9a-f]{40,64})$/m.exec(header)?.[1];
  return { name: /^tag (.+)$/m.exec(header)?.[1]?.trim() ?? null, target, header: freeText, message };
}

export function scanPrePushUpdates(
  updates: readonly PrePushRefUpdate[],
  runGit: GitReader,
): GitPushFinding[] {
  const findings: GitPushFinding[] = [];
  const seen = new Set<string>();
  for (const update of updates) {
    // Tag objects first: the annotated-tag leg is about the object the ref
    // names, which `commitsForRefUpdate` peels away before the commit leg ever
    // sees it.
    for (const finding of scanAnnotatedTags(update, runGit)) {
      // A tag pushed under two refs is one problem, not two.
      if (seen.has(finding.commit)) continue;
      seen.add(finding.commit);
      findings.push(finding);
    }
    for (const commit of commitsForRefUpdate(update, runGit)) {
      // A commit reachable from two pushed refs is one problem, not two.
      if (seen.has(commit)) continue;
      seen.add(commit);
      findings.push(...scanCommit(commit, runGit));
    }
  }
  return findings;
}

/**
 * The refusal text.
 *
 * It names the object and the class because a bare rejection is not actionable:
 * the author cannot amend what they cannot locate. The oldest offending commit
 * is called out separately because that is the one an interactive rebase has to
 * reach, and it is the single most common thing to get wrong when the material
 * is several commits back.
 *
 * Tag findings get their OWN remedy line, and the commit remedy is emitted only
 * when a commit is actually implicated. An annotated tag is not reachable by
 * `--amend` or `rebase -i` — it is a separate object that has to be recreated —
 * so printing the commit advice for a tag-only refusal would send the author to
 * a command that cannot fix what was found.
 */
export function formatRefusal(findings: readonly GitPushFinding[]): string {
  const lines: string[] = [
    "paperclip-github-egress: refusing to publish — credential-shaped material found in objects this push would make public.",
    "",
    "Git objects are content-addressed, so this cannot be redacted in flight the way an issue comment or a pull-request body is; the object itself has to change.",
    "",
  ];

  const WHERE_LABEL = {
    message: "commit message",
    header: "commit header",
    content: "file content",
    "tag-message": "annotated tag message",
    "tag-header": "annotated tag name/tagger line",
  } as const;

  // `subject` arrives scrubbed (see {@link GitPushFinding.subject}); re-applying
  // it here is a second barrier, not a duplicate. This function is the one thing
  // on this path that writes to a human-visible sink, so it must not depend on
  // every present and future construction site having remembered. The scrubber
  // carries an existing marker through untouched, so a twice-scrubbed subject
  // renders identically to a once-scrubbed one.
  const displaySubject = (finding: GitPushFinding): string =>
    scrubGitHubEgressText(finding.subject).text;

  for (const finding of findings) {
    const subject = displaySubject(finding);
    lines.push(
      `  ${finding.shortCommit}  ${WHERE_LABEL[finding.where]}: ${finding.classes.join(", ")}${subject ? `  (${subject})` : ""}`,
    );
  }

  const isTag = (finding: GitPushFinding) => finding.where === "tag-message" || finding.where === "tag-header";
  const commitFindings = findings.filter((finding) => !isTag(finding));
  const tagFindings = findings.filter(isTag);
  const oldest = commitFindings.length > 0 ? commitFindings[commitFindings.length - 1]! : null;
  lines.push("");
  if (oldest && new Set(commitFindings.map((finding) => finding.commit)).size === 1) {
    if (commitFindings.every((finding) => finding.where === "header")) {
      lines.push("To fix: see the `header` note below; the message is not the problem.");
    } else {
      lines.push("To fix: remove the material, then `git commit --amend` if it is the tip commit,");
      lines.push(`or \`git rebase -i ${oldest.shortCommit}~1\` to reach it if it is not.`);
    }
  } else if (oldest) {
    lines.push(
      `To fix: remove the material from each commit above. The oldest is ${oldest.shortCommit}, so \`git rebase -i ${oldest.shortCommit}~1\` reaches all of them.`,
    );
  }
  if (commitFindings.some((finding) => finding.where === "header")) {
    lines.push(
      "A `header` finding is in the commit's author, committer or merge-tag lines, which `git commit --amend` keeps: use `git commit --amend --reset-author` after fixing `user.name`/`user.email` (or `git rebase -i <oldest>~1 --exec 'git commit --amend --reset-author --no-edit'` for older commits), and redo a merge whose merge-tag message carries the material.",
    );
  }
  if (commitFindings.some((finding) => finding.merge)) {
    lines.push(
      "A merge commit above carries the material in its own conflict resolution — content either branch already had is not reported. Fix the file and `git commit --amend` if the merge is the tip; otherwise use `git rebase -i --rebase-merges`, because a plain `rebase -i` drops the merge instead of reaching it.",
    );
  }
  if (tagFindings.length > 0) {
    const names = tagFindings
      .map((finding) => displaySubject(finding).replace(/^tag /, ""))
      .filter((name) => name && name !== "annotated tag");
    // The remedy is copy-pasted into a shell: a tag name may hold `;`, `$(...)` or `|`,
    // so only a name made of shell-inert characters, and not starting with `-` (git would read it as an option), is printed verbatim.
    const tagRemedyName = names[0] !== undefined && /^[A-Za-z0-9._/][A-Za-z0-9._/-]*$/.test(names[0]) ? names[0] : "<tag>";
    lines.push(
      `To fix the annotated tag${tagFindings.length === 1 ? "" : "s"}: the message lives in the tag object, not in any commit, so \`--amend\` and \`rebase\` cannot reach it. Recreate with \`git tag -f -a ${tagRemedyName} <commit> -m '<clean message>'\`${names.length > 0 ? "" : " for each tag above"}.`,
    );
  }
  if (tagFindings.some((finding) => finding.where === "tag-header")) {
    lines.push(
      "A `tag-header` finding is in the tag's name or tagger line (or another header line of a hand-built tag). `git tag -f -a` re-stamps the tagger from the current identity, so fix `user.name`/`user.email` first. If the name carries the material, the command above recreates the same name and is refused again: `git tag -d` the tag and create it under a clean name instead.",
    );
  }
  lines.push("");
  // PEN-3920 (D6): this block is the ONLY false-positive advice on this door,
  // and until that row it named exactly one route — derive the value at
  // runtime — which is unavailable for the dominant real false positive. A
  // Prometheus label literal inside a rules file HAS to be in the blob, so an
  // author hitting that class was told to do something they cannot do, with no
  // allowlist and no escape hatch behind it. Telling someone to do the
  // impossible is what gets a control switched off, so the fix is to name a
  // route that exists — NOT to lower the bar. Deliberately still no bypass
  // here: the env-backed overrides that once existed were removed BECAUSE they
  // were one, and that removal stands (PEN-3920 section 5.3).
  //
  // PEN-4428: what this asks the reporter to SEND is part of the control. The
  // only person who reaches this sentence is someone who has judged a refused
  // value harmless; the detector disagreed. So the one reader who can cause
  // harm by complying is the one most likely to comply, and an issue tracker
  // is more durable, more indexed and more widely read than the push that was
  // just refused. Ask for the two things every narrowing decision in this
  // family was actually derived from — the binding name and the value's shape
  // (BLO-41153, BLO-41262, BLO-44747, BLO-46448, BLO-47509, PEN-3920 D4/D5)
  // — and say plainly not to paste the value. None of those decisions needed
  // the literal, so the weaker ask is also the complete one.
  lines.push(
    "If this is a false positive: when the value is a test fixture, derive it at runtime instead of embedding a literal — that is what the existing fixtures in this repository do, and it closes the finding permanently rather than suppressing it.",
  );
  // PEN-4939: the pointer is an ABSOLUTE URL and must stay one. This door runs
  // inside an agent container and refuses a push to an ARBITRARY repository,
  // while `docs/security/` exists only in the detector's own repository — so
  // the repo-relative path this used to print 404ed for the reader standing in
  // the repository they were pushing to, which is how PEN-4939 was filed. The
  // surrounding sentences say "this repository" meaning the AUTHOR'S, so the
  // message also has to say whose repository the record is in.
  // PEN-6123: everything from here down was written for the VALUE-level rule
  // — it asks for "the binding name and the value's shape", and exoneration
  // under a binding name is the only route it describes. An `environment-dump`
  // finding has neither: it is a property of the LAYOUT of a region, matched on
  // a run of consecutive assignment lines whatever the values are, so a
  // reporter who follows these sentences literally cannot describe what was
  // refused and lands on the wrong rule. Route each class to advice that fits.
  const firedClasses = new Set<GitHubEgressScrubClass>(
    findings.flatMap((finding) => finding.classes),
  );

  if (firedClasses.has("environment-dump")) {
    lines.push(
      `An \`environment-dump\` finding is about SHAPE, not about any one value: ${ENVIRONMENT_DUMP_MIN_RUN} or more consecutive \`NAME=VALUE\` lines are read as a dump whatever they hold, because the material this catches — short, low-entropy, human-chosen secrets in bulk — is invisible to every value-level rule. There is no binding name to report and no single value to describe, so the binding-name-and-shape report this door asks for on value-level findings does not apply to it. Report instead how many assignment lines the run has and what kind of file it is in, and do not paste the run.`,
    );
    // Deliberately NOT naming the layout edit that clears this rule. It is a
    // one-line change indistinguishable from ordinary style, so printing it
    // here would retire the detector in practice while leaving it switched on,
    // and the author would never learn whether the finding was real. PEN-6123
    // measured that same edit clearing a secret-bearing sectioned `.env`.
  }

  // PEN-6123 review: the two value-level blocks below are gated on
  // `high-entropy-assignment` because the route they name — exoneration under a
  // binding name, so the rule can be narrowed — is that rule's route and no
  // other's. But the don't-paste sentence inside them is NOT a property of that
  // rule: PEN-4428 added it because the one reader who reaches any of these
  // sentences is someone who has judged a refused value harmless, and an issue
  // tracker is more durable and more widely read than the push just refused.
  // That argument holds for every class. So gate the ROUTE, never the warning —
  // a push refused solely for `vendor-key`, `jwt`, `credentialed-uri` or
  // `private-key-block` must still be told not to quote what was refused.
  if (!firedClasses.has("high-entropy-assignment") && !firedClasses.has("environment-dump")) {
    lines.push(
      "Do not paste the refused value into an issue, a comment or a commit message. If the detector is right rather than you, quoting it would publish a live credential somewhere more durable and more widely read than the push this door just refused. Report the class that fired and the kind of file it is in; that is enough to look into it.",
    );
  }

  if (firedClasses.has("high-entropy-assignment")) {
    lines.push(
      "When the value cannot leave the blob — a Prometheus label matcher, a Kubernetes object name, any identifier a config file has to spell out — deriving it at runtime is not available, and there is no allowlist or override by design. That case is a known class with a home, recorded in the detector's own repository rather than the one you are pushing to: see " +
        IDENTIFIER_CLASS_DECISION_URL +
        ", and file against the detector so the rule can be narrowed. Identifiers are exonerated under the label name that binds them, so a refusal here usually means a name or a shape the rule does not cover yet.",
    );
    lines.push(
      "Report the binding name — the label or key the value sits under — and the value's shape: its length, which character classes it mixes, and how long its longest digit run is. Do not paste the refused value. The name is what decides exoneration and the shape is what the rule is measured on, so those two are enough to narrow it; and if the detector is right rather than you, quoting the value would publish a live credential somewhere more durable and more widely read than the push this door just refused.",
    );
  }

  return lines.join("\n");
}

/**
 * The refusal text for a scan that could not be completed.
 *
 * Deliberately distinct from {@link formatRefusal}: nothing was found, so
 * telling the author to amend a commit would send them looking for material
 * that may not exist. What they need to know is that this is a refusal rather
 * than a detection, and what to do about the read that failed.
 */
export function formatScanFailure(error: unknown): string {
  // An unparsable ref update is quoted whole, and a ref name can be secret-shaped.
  const detail = scrubGitHubEgressText(error instanceof Error ? error.message : String(error)).text;
  return [
    "paperclip-github-egress: refusing to publish — the credential scan could not be completed.",
    "",
    `  ${detail}`,
    "",
    "This is a refusal, not a detection: nothing was found because nothing could be read.",
    "A scan that cannot inspect the commits it is meant to check cannot report them clean,",
    "so the push is stopped rather than allowed through unscanned.",
    "",
    "If git cannot read the repository, fix that and re-run. If the push is very large, the",
    "read may have exceeded the scanner's buffer — push in smaller batches.",
  ].join("\n");
}
