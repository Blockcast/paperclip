// PEN-2527: the egress choke point for agent-authored text bound for GitHub.
//
// Where the choke point is, and why it is here.
//
// Agent-authored review bodies, PR bodies and comments never touch server/
// TypeScript. Agents shell out to `gh`, which the runtime replaces with a
// wrapper (deploy/helm/paperclip/templates/statefulset.yaml) that execs this
// runtime before the image's `/usr/bin/gh` token wrapper. That generated
// launcher is the single interposition point in front of the GitHub CLI in the
// sandbox, so it is where a scrub has to live. There is no HTTP layer of ours
// to hook: the calls leave the pod from `gh` itself.
//
// This module holds the pure part — argv in, argv out — so the shell shim
// stays a few lines and every rule below is unit-testable without a sandbox.

import { basename } from "node:path";

import {
  type GitHubEgressMatchLocation,
  type GitHubEgressScrubClass,
  type GitHubEgressScrubResult,
  hasSplitPrivateKey,
  locateGitHubEgressMatches,
  scrubGitHubEgressNulText,
  scrubGitHubEgressText,
  sentNameScrubClasses,
} from "./github-egress-scrub.js";

/** Attribute every line that fired in one content value to its JSON key. */
function locateContent(key: string | null, value: string): GitHubCliContentLocation[] {
  return locateGitHubEgressMatches(value, scrubGitHubEgressNulText).map((location) => ({ ...location, key }));
}

/** Flags whose value is agent-authored text carried inline in argv. Long names
 *  only: parseGitHubCliArgv resolves every short spelling to one of these. */
const INLINE_TEXT_FLAGS = new Set([
  "--body",
  "--title",
  "--message",
  "--notes",
  "--subject",
  // `gh project edit` and `item-edit`.
  "--readme",
  "--text",
  "--value",
  // `gh project field-create`; `--name` is also `gh label edit`'s new name.
  "--name",
  "--single-select-options",
]);

/** Flags whose value is a path to a file holding agent-authored text. This is
 *  the form that carried the PEN-2526 review body: `gh pr review --body-file`.
 *  `gh api --input` is the generic request-body equivalent. */
const FILE_TEXT_FLAGS = new Set(["--body-file", "--notes-file", "--input", "--from-file"]);

/** Published text only some commands take as a value (`pr review --comment` is
 *  a switch), so these stay out of LONG_VALUE_FLAGS: the command's shorthand
 *  table says whether the flag consumes the next element. */
const COMMAND_TEXT_FLAGS = new Set(["--comment", "--description", "--desc", "--homepage"]);

/** `gh api` fields are request payload values. Scrub every field, rather than
 *  only the conventional `body` key: nested issue/PR/comment payloads and
 *  tenant-specific text fields can all reach a public GitHub endpoint. */
const FIELD_FLAGS = new Set(["--raw-field", "--field"]);

/** Values sent as written where a ref, SHA or category belongs. */
const REF_FLAGS = new Set(["--discussion-category", "--match-head-commit", "--notes-start-tag", "--target"]);

/** Flag values not checked as sent: text, file and field flags have their own checks, `--add` and
 *  `--env-file` are paths checked above, and `--jq` runs here. */
const UNSENT_VALUE_FLAGS = new Set([
  ...INLINE_TEXT_FLAGS,
  ...COMMAND_TEXT_FLAGS,
  ...FILE_TEXT_FLAGS,
  ...FIELD_FLAGS,
  "--add",
  "--env-file",
  "--jq",
]);

/** The `export NAME : ` part of a dotenv line, on any line, inside a quoted value too. Never spans
 *  lines. `://` is left alone, and `\r` is not leading space: `^` matches after it, so that is quadratic. */
const DOTENV_BINDING = /^(?:[^\S\n\r\u2028\u2029]|\x85)*(?:export(?:[^\S\n]|\x85)+)?([A-Za-z0-9_.]+)(?:[^\S\n]|\x85)*(?:=|:(?!\/\/))(?:[^\S\n]|\x85)*/gm;

/** One statement as godotenv, which `gh` uses, splits them: blank and comment lines, `[export ]KEY`,
 *  `=` or `:`, then a value ending at its closing quote or at the end of the line. A lone `\r` is
 *  space, except that it ends an unquoted value. Linear: sticky, and the lookahead stops the leading
 *  run from backtracking. */
const DOTENV_STATEMENT =
  /(?=((?:[\s\x85]|#[^\n]*(?![^\n]))*))\1([^=:\n]*)([=:])[\t\v\f\r \x85\xa0]*("[\s\S]*?(?<!\\)"|'[\s\S]*?(?<!\\)'|[^\r\n]*)/gy;

/** A scanned rendering of a file; `lines[n]` is the file line behind its line `n + 1`. */
interface FileView {
  text: string;
  lines?: number[];
}

/** An env file with each statement on its own line, bound as `NAME=value`. With `decoded`, a
 *  double-quoted value is read as `gh` stores it: `\n` and `\r` break the line, any other backslash
 *  drops. `$NAME` is not expanded: that takes deliberate assembly. */
function dotenvView(contents: string, decoded = false): FileView {
  const source = contents.replace(/\r\n/g, "\n");
  let text = "";
  let line = 1;
  const lines = [line];
  // `step` is 0 for a line break that decoding added, which is on the same file line.
  const append = (chunk: string, step = 1) => {
    text += chunk;
    for (let n = chunk.split("\n").length - 1; n > 0; n -= 1) lines.push((line += step));
  };
  let end = 0;
  for (const match of source.matchAll(DOTENV_STATEMENT)) {
    const [statement, gap = "", key = "", separator = "", value = ""] = match;
    // Keep newlines and comments only: other leading space would hide the name from the detectors.
    const kept = (gap.match(/\n|#[^\n]*/g) ?? []).map((part) => (part === "\n" ? part : ` ${part}`)).join("");
    if (end > 0 && !kept.includes("\n")) {
      text += "\n";
      lines.push(line);
    }
    append(kept);
    // As above, a URL is left as written.
    const bound = separator === ":" && statement.endsWith(`:${value}`) && value.startsWith("//") ? ":" : "=";
    // What `gh` stores may open with blank space, which would hide it from the name: scan it without,
    // moving the newlines ahead of the name so the line map holds.
    const [lead = "", quote = "", blank = ""] = /^(["']?)((?:[\s\x85]|\\[nr\s\x85])+)/.exec(value) ?? [];
    append(blank.replace(/[^\n]/g, ""));
    append(`${key.replace(/\x85/g, " ").trim().replace(/^export\s+/, "")}${bound}${quote}`);
    const rest = value.slice(lead.length);
    if (!decoded || !value.startsWith('"')) append(rest);
    else {
      rest.split("\n").forEach((part, index) => {
        if (index > 0) append("\n");
        append(part.replace(/\\([\s\S]|$)/g, (_, char: string) => (char === "n" || char === "r" ? "\n" : char)), 0);
      });
    }
    end = match.index + statement.length;
  }
  append(source.slice(end));
  // The detectors end a line at `\r`, so none may be left inside one.
  return { text: text.replaceAll("\r", " "), lines };
}

/** Long flags that consume the next argv element when no `=` is attached. */
const LONG_VALUE_FLAGS = new Set([
  ...INLINE_TEXT_FLAGS,
  ...FILE_TEXT_FLAGS,
  ...FIELD_FLAGS,
  "--repo",
  "--method",
  "--header",
  "--hostname",
  "--cache",
  "--jq",
  "--preview",
  "--template",
  // `gh repo fork`.
  "--fork-name",
  // `issue`/`pr` `create`/`edit`. Unlisted, `-b` or `--` as their value reads as a flag.
  "--add-assignee",
  "--add-blocked-by",
  "--add-blocking",
  "--add-label",
  "--add-project",
  "--add-reviewer",
  "--add-sub-issue",
  "--assignee",
  "--attach",
  "--base",
  "--blocked-by",
  "--blocking",
  // Unlisted, the value reads as an operand: a release's tag, or a `pr` command's selector.
  ...REF_FLAGS,
  "--head",
  "--label",
  "--milestone",
  "--parent",
  "--project",
  "--recover",
  "--remove-assignee",
  "--remove-blocked-by",
  "--remove-blocking",
  "--remove-label",
  "--remove-project",
  "--remove-reviewer",
  "--remove-sub-issue",
  "--reviewer",
  "--type",
]);

/** Long value flags that only some commands take, so `gh`'s reading of the
 *  positionals that follow them matches ours. */
const COMMAND_VALUE_FLAGS: Record<string, string[]> = {
  "release create": ["--target", "--discussion-category", "--notes-start-tag"],
  "issue artifact": ["--name", "--type"],
  // Unlisted, the value reads as an operand, and this pass-through command's operands go unchecked.
  "repo fork": ["--fork-name", "--org", "--remote-name"],
};

// Shorthands per command, from `gh <command> --help` (2.104). The same letter
// differs between commands (`-F` is a file, a typed field or a notes file; `-m`
// is a switch in `pr merge`). In a group, a letter that is neither listed here
// nor a switch takes the rest of the group as its value, so parsing stops.
const COMMON_SHORTHANDS: Record<string, string> = {
  F: "--body-file",
  b: "--body",
  t: "--title",
  m: "--message",
  R: "--repo",
};
const RELEASE_SHORTHANDS = { F: "--notes-file", n: "--notes", t: "--title", R: "--repo" };
const CLOSE_SHORTHANDS = { c: "--comment", R: "--repo" };
const SHORTHANDS: Record<string, Record<string, string>> = {
  "agent-task create": { b: "--base", a: "--custom-agent", F: "--from-file", R: "--repo" },
  api: { F: "--field", f: "--raw-field", H: "--header", q: "--jq", X: "--method", p: "--preview", t: "--template" },
  "workflow run": { F: "--field", f: "--raw-field", r: "--ref", R: "--repo" },
  "pr create": {
    ...COMMON_SHORTHANDS,
    a: "--assignee",
    B: "--base",
    H: "--head",
    l: "--label",
    p: "--project",
    r: "--reviewer",
    T: "--template",
  },
  "pr edit": { ...COMMON_SHORTHANDS, B: "--base" },
  "pr merge": { F: "--body-file", b: "--body", t: "--subject", A: "--author-email", R: "--repo" },
  "issue create": { ...COMMON_SHORTHANDS, a: "--assignee", l: "--label", p: "--project", T: "--template" },
  "discussion create": { ...COMMON_SHORTHANDS, c: "--category", l: "--label" },
  "discussion edit": { ...COMMON_SHORTHANDS, c: "--category" },
  "release create": RELEASE_SHORTHANDS,
  "release edit": RELEASE_SHORTHANDS,
  "issue close": { ...CLOSE_SHORTHANDS, r: "--reason" },
  "issue reopen": CLOSE_SHORTHANDS,
  "pr close": CLOSE_SHORTHANDS,
  "pr reopen": CLOSE_SHORTHANDS,
  "gist create": { d: "--desc", f: "--filename" },
  "gist edit": { a: "--add", d: "--desc", f: "--filename", r: "--remove" },
  "label create": { c: "--color", d: "--description", R: "--repo" },
  "label edit": { c: "--color", d: "--description", n: "--name", R: "--repo" },
  "project edit": { d: "--description", q: "--jq", t: "--template" },
  "repo create": {
    d: "--description",
    g: "--gitignore",
    h: "--homepage",
    l: "--license",
    p: "--template",
    r: "--remote",
    s: "--source",
    t: "--team",
  },
  "repo edit": { d: "--description", h: "--homepage" },
  "variable set": {
    b: "--body",
    e: "--env",
    f: "--env-file",
    o: "--org",
    r: "--repos",
    R: "--repo",
    v: "--visibility",
  },
};

const SWITCHES: Record<string, string> = {
  api: "i",
  "pr create": "defw",
  "pr comment": "ew",
  "pr review": "acr",
  "pr merge": "dmrs",
  "pr close": "d",
  "pr revert": "d",
  "issue create": "ew",
  "issue comment": "ew",
  "issue develop": "cl",
  "release create": "dp",
  "gist create": "pw",
  "label create": "f",
  "repo create": "c",
};

// Commands whose entry above names every short switch `gh` gives them.
const COMPLETE_SWITCHES = new Set(["issue develop"]);

// Their long spellings, per command: `--comment` takes a value on `issue close`,
// and `--template` is a switch on `repo edit` alone.
const LONG_SWITCHES: Record<string, string> = {
  api: "--allow-escape-sequences --include --paginate --silent --slurp --verbose",
  "pr create": "--draft --dry-run --editor --fill --fill-first --fill-verbose --no-maintainer-edit --web",
  "pr edit": "--remove-milestone",
  "pr comment": "--create-if-none --delete-last --edit-last --editor --web --yes",
  "pr review": "--approve --comment --request-changes",
  "pr merge": "--admin --auto --delete-branch --disable-auto --merge --rebase --squash",
  "pr close": "--delete-branch",
  "pr revert": "--draft",
  "issue create": "--editor --web",
  "issue edit": "--remove-milestone --remove-parent --remove-type",
  "issue comment": "--create-if-none --delete-last --edit-last --editor --web --yes",
  "release create": "--draft --fail-on-no-commits --generate-notes --latest --notes-from-tag --prerelease --verify-tag",
  "release edit": "--draft --latest --prerelease --verify-tag",
  "release upload": "--clobber",
  "repo fork": "--clone --default-branch-only --remote",
  "discussion comment": "--delete --edit --yes",
  "agent-task create": "--follow",
  "gist create": "--public --web",
  "label create": "--force",
  "repo create":
    "--add-readme --clone --disable-issues --disable-wiki --include-all-branches --internal --private --public --push",
  "repo edit":
    "--accept-visibility-change-consequences --allow-forking --allow-update-branch --delete-branch-on-merge " +
    "--enable-advanced-security --enable-auto-merge --enable-discussions --enable-issues --enable-merge-commit " +
    "--enable-projects --enable-rebase-merge --enable-secret-scanning --enable-secret-scanning-push-protection " +
    "--enable-squash-merge --enable-wiki --template",
};

/** The GraphQL mutations that take a label's name. GraphQL skips commas and `#` comments before `(`. */
const LABEL_MUTATION = /(create|update)Label(?:[\s,]|#[^\n\r]*[\n\r])*\(/;

/** `gh api` paths that store an Actions, agents or environment variable exactly as sent. */
const VARIABLE_ENDPOINT = /(?:^|\/)(?:actions|agents|environments\/[^/]*)\/variables(?:[/?#]|$)/i;
const VARIABLE_NAME = /^(?:.*\/)?(?:actions|agents|environments\/[^/]*)\/variables\/([^/]+)/i;
const BRANCH_PLACEHOLDER = /\{branch\}|:branch\b/;
// `gh` also fills `{owner}`/`{repo}` in, from the checkout's names, so one can supply a `labels` or `variables` segment.
// Only the leading `repos/{owner}/{repo}` is exempt; anything left that holds one is a stored-value endpoint.
const OWNER_REPO_PLACEHOLDER = /\{(?:owner|repo)\}|:(?:owner|repo)\b/;
const REPO_PREFIX = /^\/?repos\/(?:\{owner\}|:owner)\/(?:\{repo\}|:repo)(?=\/|$)/;
// The path as the server resolves it: percent-decoded once, dot segments applied, query dropped.
function canonicalApiPath(path: string): string {
  const raw = path.split(/[?#]/)[0];
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // Go's unescape takes any %XX, so one invalid UTF-8 escape must not leave the others undecoded.
    decoded = raw.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
  const out: string[] = [];
  for (const part of decoded.split("/")) {
    if (part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

/** The resolved path with an encoded slash read as a separator, and as part of a name (an environment's can hold one). */
function resolvedApiPaths(path: string): string[] {
  return [path, path.replace(/%2f/gi, "%252F")].map(canonicalApiPath);
}

// A repository file can sit under such a directory name, or `labels`. Tested on the raw path: dot segments get no
// exemption, whatever they resolve to, nor does a branch placeholder anywhere in the path or host: `gh` fills it in
// with any `/`, `#` and `%2e` the branch name has.
const CONTENTS_ENDPOINT =
  /^(?![^?#]*(?:\{|:)branch)(?:https?:\/\/[^/]+(?:\/api\/v3)?\/|\/)?repos\/(?!(?:\.|%2e){1,2}\/)[^/]+\/(?!(?:\.|%2e){1,2}\/)[^/]+\/contents\/(?![^?#]*(?:\.\.|%2e))/i;

// These hand what follows `--` to ssh, scp or git, and take no authored text.
const PASSTHROUGH_COMMANDS = /^((codespace|cs) (ssh|cp)|(repo|gist) clone|repo fork)$/;

// These only read or delete what exists, or take the old name (`label edit`), so their operands
// publish nothing new. A value of a flag we do not list parses as an operand too.
const SELECTING_COMMANDS =
  /^((pr|issue|release|repo|gist|run|workflow|ruleset|label|cache|secret|variable) (view|list|delete)|pr (checkout|diff|checks)|release (delete-asset|download)|run (download|watch)|label edit)$/;

// The first operand of these only picks the pull request, by number, URL or branch.
const PR_SELECTOR_COMMANDS = /^pr (close|comment|edit|merge|ready|reopen|revert|review|update-branch)$/;

// gh's short names for command groups; an alias can be stored or typed under either.
const GROUP_NAMES = new Map(
  Object.entries({
    agent: "agent-task",
    agents: "agent-task",
    "agent-tasks": "agent-task",
    at: "attestation",
    cs: "codespace",
    ext: "extension",
    extensions: "extension",
    rs: "ruleset",
    skills: "skill",
  }),
);
const withFullGroupName = (text: string) => text.replace(/^\S+/, (group) => GROUP_NAMES.get(group) ?? group);

/** One value-taking flag occurrence, under its long name. */
export interface GitHubCliFlag {
  name: string;
  /** As the caller spelled it: `-F` or `--body-file`. */
  written: string;
  value: string;
  /** The argv element holding the value, and what precedes the value in it. */
  index: number;
  prefix: string;
}

export interface GitHubCliArgv {
  command: string[];
  flags: GitHubCliFlag[];
  positionals: string[];
  /** Text attached to a short flag the command's tables do not list: `-nTEXT`. */
  unlisted: Array<{ written: string; value: string }>;
  /** The argv element holding each positional. */
  positionalIndexes: number[];
  /** `--help` or `-h` was given as a flag, not as another flag's value. */
  help: boolean;
}

/** An invocation whose input cannot be checked; the runtime exits 64. */
export class GitHubCliInputRefusal extends Error {}

/**
 * Read a `gh` argv the way cobra/pflag does: flags may precede the subcommand,
 * short flags group (`-cF body.md`) and take attached values (`-F-`).
 *
 * Every consumer of argv goes through this, so they agree on what a flag is.
 */
export function parseGitHubCliArgv(argv: readonly string[]): GitHubCliArgv {
  const command: string[] = [];
  const commandIndexes = new Set<number>();
  for (let i = 0; i < argv.length && command.length < 2 && argv[i] !== "--"; i += 1) {
    const arg = argv[i] as string;
    if (arg === "") continue; // cobra ignores it when finding the subcommand
    if (!arg.startsWith("-")) {
      command.push(arg);
      commandIndexes.add(i);
      if (arg === "api") break;
    } else if (arg.length === 2 || (arg.startsWith("--") && arg !== "--help" && !arg.includes("="))) {
      // Before the subcommand is known, cobra assumes such a flag takes a value; gh's `--help` is a bool.
      i += 1;
    }
  }
  if (command[1] === "new") command[1] = "create";
  if (command[1] === "create" && /^(agent|agents|agent-tasks)$/.test(command[0] as string)) command[0] = "agent-task";

  const shorthands = SHORTHANDS[command.join(" ")] ?? COMMON_SHORTHANDS;
  const switches = SWITCHES[command.join(" ")] ?? "";
  const longSwitches = LONG_SWITCHES[command.join(" ")]?.split(" ") ?? [];
  const passThrough = PASSTHROUGH_COMMANDS.test(command.join(" "));
  const flags: GitHubCliFlag[] = [];
  const positionals: string[] = [];
  const unlisted: GitHubCliArgv["unlisted"] = [];
  const positionalIndexes: number[] = [];
  let help = false;
  const rest = [...argv.keys()].filter((index) => !commandIndexes.has(index));

  // The last element was a flag we do not know: `gh` may take the next as its value.
  let afterUnknownFlag = false;
  for (let r = 0; r < rest.length; r += 1) {
    const mayBeValue = afterUnknownFlag;
    afterUnknownFlag = false;
    let index = rest[r] as number;
    const arg = argv[index] as string;
    let name: string | undefined;
    let written = arg;
    /** Where an attached value starts, or -1 when it is the next element. */
    let start = -1;

    if (arg === "--") {
      if (mayBeValue && !passThrough) continue; // ending here would leave a later --body unread
      positionalIndexes.push(...rest.slice(r + 1));
      positionals.push(...rest.slice(r + 1).map((i) => argv[i] as string));
      break;
    } else if (arg.startsWith("--")) {
      // The last one wins, as in pflag; anything but a true value is not help.
      if (arg === "--help" || arg.startsWith("--help=")) help = /^--help(=(1|t|true))?$/i.test(arg);
      const equals = arg.indexOf("=");
      if (equals >= 0) {
        name = written = arg.slice(0, equals);
        start = equals + 1;
      } else if (
        (!longSwitches.includes(arg) && (LONG_VALUE_FLAGS.has(arg) || Object.values(shorthands).includes(arg))) ||
        COMMAND_VALUE_FLAGS[command.join(" ")]?.includes(arg)
      ) {
        name = arg;
      }
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length && arg[j] !== "="; j += 1) {
        const letter = arg[j] as string;
        if (switches.includes(letter)) continue;
        name = shorthands[letter];
        // An alias for `api` hides the command, so still read `-f key=value` there as a field.
        if (!name && letter === "f") {
          const value = arg.slice(j + 1).replace(/^=/, "") || (argv[rest[r + 1] as number] ?? "");
          if (/^\w[^=\s]*=/.test(value)) name = "--raw-field";
        }
        if (!name) {
          help ||= letter === "h";
          if (j + 1 < arg.length) unlisted.push({ written: `-${letter}`, value: arg.slice(j + 1) });
          break;
        }
        written = `-${arg[j]}`;
        if (j + 1 < arg.length) start = arg[j + 1] === "=" && j + 2 < arg.length ? j + 2 : j + 1;
        break;
      }
    } else {
      positionalIndexes.push(index);
      positionals.push(arg);
    }
    if (!name) {
      const knownSwitch = arg.startsWith("--")
        ? arg === "--help" || longSwitches.includes(arg) // gh inherits `--help` everywhere, as a bool
        : [...arg.slice(1)].every((letter) => switches.includes(letter));
      afterUnknownFlag = !knownSwitch && arg.length > 1 && arg.startsWith("-") && !arg.includes("=");
      continue;
    }

    if (start < 0) {
      if (r + 1 >= rest.length) break;
      index = rest[r + 1] as number;
      const next = argv[index] as string;
      // If `gh` took this flag as the unknown one's value, `next` is a flag of its own.
      if (mayBeValue && next.length > 1 && next.startsWith("-")) afterUnknownFlag = true;
      else r += 1;
    }
    const element = argv[index] as string;
    const from = Math.max(start, 0);
    flags.push({ name, written, index, prefix: element.slice(0, from), value: element.slice(from) });
  }

  return { command, flags, positionals, positionalIndexes, unlisted, help };
}

/** BLO-33171: request fields that carry REPOSITORY FILE BYTES rather than
 *  authored prose. `content` is GitHub's field name for file bytes on every
 *  endpoint that writes them — `POST /git/blobs`, `PUT /repos/{o}/{r}/contents/{path}`,
 *  the `tree[].content` entries of `POST /git/trees`, and gist files.
 *
 *  These are never scrubbed IN PLACE. A scrub rewrites the bytes that get
 *  committed, so a credential-shaped string literal in source — say the input
 *  fixture of a redaction regression test — is silently replaced and the commit
 *  still looks deliberate on review. That is how #1542 landed with 9 `sk-`
 *  literals eaten and the diff reading as an intentional test weakening.
 *
 *  Exempting them from the scrubber is NOT the fix: a blob in a public repo is
 *  exactly as public as a PR comment, so an exemption is a credential
 *  exfiltration bypass on the highest-bandwidth path. Corruption is loud on
 *  review; a leak is silent forever. So: pass through byte-exact when nothing
 *  fires, and REFUSE the call when something does.
 *
 *  Keying on the field NAME does not violate this module's "structural, never
 *  name-based" doctrine (github-egress-scrub.ts:9). That doctrine forbids
 *  inferring whether a VALUE IS SECRET from its name. Identifying the ROLE of a
 *  request field is a different question, answered by a fixed GitHub API
 *  schema rather than by model-authored prose.
 *
 *  Deliberately endpoint-AGNOSTIC: the rule keys on the field, not on the URL.
 *  An endpoint allowlist would have to enumerate every GitHub API that writes
 *  bytes, and the cost of the two mistakes is asymmetric — an endpoint missing
 *  from the list silently corrupts (the #1542 failure), whereas an unrelated
 *  API that happens to use `content` for prose gets a loud refusal the operator
 *  can see and route around. Fail toward the visible error. */
// `contents` is GraphQL `createCommitOnBranch`.
const CONTENT_FIELD_KEYS = new Set(["content", "contents"]);

/** Scan file bytes as sent and, when they read as base64, as GitHub will store them.
 *  Never rewrites; returns null when nothing fires. */
function scanContent(
  key: string | null,
  value: string,
): { classes: GitHubEgressScrubClass[]; locations: GitHubCliContentLocation[] } | null {
  const { redacted, classes } = scrubGitHubEgressNulText(value);
  return redacted ? { classes, locations: locateContent(key, value) } : scanBase64(key, value);
}

/** Scan what GitHub would store if `value` is base64. */
function scanBase64(
  key: string | null,
  value: string,
): { classes: GitHubEgressScrubClass[]; locations: GitHubCliContentLocation[] } | null {
  const packed = value.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(packed)) return null;
  const text = Buffer.from(packed, "base64").toString("utf8");
  const { redacted, classes } = scrubGitHubEgressNulText(text);
  return redacted ? { classes, locations: locateContent(key, text) } : null;
}

/** Fields that name the file beside the bytes: rewriting one writes a different file. */
const FILE_NAME_KEYS = new Set(["path", "filename"]);

/** BLO-65798: GitHub also decodes base64 under other names: a GraphQL variable,
 *  or a string literal inside `query`. */
function scanEncoded(key: string | null, value: string, isQuery = false) {
  // GraphQL string literals take escapes, so a query is also read as GitHub reads it. What the plain
  // scan redacts is dropped first, so that stays a rewrite and only what it missed refuses. A plain
  // match that runs past an escape refuses too, since the decoded scan then redacts less.
  const read = isQuery && value.includes("\\") ? unescapeLiterals(scrubGitHubEgressNulText(value).text) : null;
  let found = scanBase64(key, value) ?? (read === null ? null : scanContent(key, read));
  if (read !== null) {
    // An escape can end a match early, so decoding first must leave nothing more to redact.
    const decoded = unescapeLiterals(value);
    const { text, redacted, classes } = scrubGitHubEgressText(decoded);
    if (redacted && text !== read) found ??= { classes, locations: locateContent(key, decoded) };
  }
  // The lookahead leaves the closing quote free to open the next match.
  for (const text of [value, read ?? ""]) {
    for (const match of text.matchAll(/"([A-Za-z0-9+/=\s]+)(?=")/g)) found ??= scanBase64(key, match[1] as string);
  }
  return found;
}

const ESCAPED_CONTROLS: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

const unescapeLiterals = (value: string) =>
  value.replace(
    /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|([\s\S]))/g,
    (_match, braced?: string, fixed?: string, other = "") => {
      const hex = braced ?? fixed;
      if (hex === undefined) return ESCAPED_CONTROLS[other] ?? other;
      return String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff));
    },
  );

/** Report order for scrub classes: severity-ish, stable across calls. */
const CLASS_ORDER: readonly GitHubEgressScrubClass[] = [
  "private-key-block",
  "credentialed-uri",
  "jwt",
  "vendor-key",
  "environment-dump",
  "high-entropy-assignment",
];

const orderedClasses = (fired: ReadonlySet<GitHubEgressScrubClass>): GitHubEgressScrubClass[] =>
  CLASS_ORDER.filter((cls) => fired.has(cls));

export interface GitHubCliScrubIo {
  /** Read a request-text file. Throw if unreadable — the caller decides the policy. */
  readText(path: string): string;
  /** Persist scrubbed content somewhere `gh` can read it; return the new path. */
  writeTempText(contents: string, source?: string): string;
  /** False for a pipe or device, which `gh` cannot read again after us. */
  isRegularFile?(path: string): boolean;
  /** True when the file starts with non-text bytes. */
  isBinaryFile?(path: string): boolean;
  /** Names of the aliases `gh` would expand. */
  aliases?(): string[];
}

/** `noteQuery` takes each text GitHub may run as a GraphQL document. */
type QueryScrubIo = GitHubCliScrubIo & { noteQuery(text: string): void };

/** Where inside a refused content value a detector fired. `key` is the JSON
 *  key the bytes sat under, so a body carrying several content fields stays
 *  unambiguous. */
export interface GitHubCliContentLocation extends GitHubEgressMatchLocation {
  /** The content-role JSON key, or null when the bytes were the whole value. */
  key: string | null;
}

/** A content-bearing field that tripped a detector. The caller refuses the
 *  invocation; this carries what the operator needs to fix it. */
export interface GitHubCliContentRefusal {
  /** The request field, or the `--input` flag whose body carried one. */
  field: string;
  /** Path, when the bytes came from a file rather than inline argv. */
  path: string | null;
  classes: GitHubEgressScrubClass[];
  /**
   * Lines that fired, so the author does not have to bisect the file.
   *
   * May be empty even though `classes` is not: a class that only fires across
   * lines has no single line. Report `classes` regardless; this narrows, it
   * does not replace.
   */
  locations: GitHubCliContentLocation[];
  /** A name or URL `gh` sends as written, so the remedy is to change it. */
  sentAsWritten?: true;
  /** The `--input` body does not parse as JSON where it has to, so it could not be checked. */
  unreadable?: boolean;
  /** The variable name the value matched under, when only reading the two together fires. */
  boundName?: string;
  /** A field, text flag or file holds a private-key header but not the end line, so redacting it is not enough. */
  splitKey?: boolean;
  /** Sending the `--input` body would mean rebuilding it, and a number in it would not survive. */
  inexactNumber?: boolean;
}

/**
 * A text value this shim REWROTE on its way to GitHub.
 *
 * PEN-5734: the result used to carry `redacted` and `classes` and nothing
 * else, and the runtime discarded both — so a `gh pr edit --body-file` whose
 * body had been rewritten in place ran, exited 0, and printed nothing. The
 * author's only way to learn that the published artifact was not what they
 * wrote was to read it back, and the measured instance published a force-push
 * recipe with a redaction marker where the branch name belonged.
 *
 * Deliberately the same shape as {@link GitHubCliContentRefusal}, because the
 * two carry the same evidence and differ only in what the runtime does with
 * it. Refusals stop the call; rewrites announce it.
 */
export interface GitHubCliRewrite {
  /** The flag or request field whose value was rewritten. */
  field: string;
  /** Path, when the bytes came from a file rather than inline argv. */
  path: string | null;
  classes: GitHubEgressScrubClass[];
  /**
   * Lines that fired, so the author does not have to bisect the artifact.
   *
   * May be empty even though `classes` is not: a class that only fires across
   * lines has no single line. Report `classes` regardless.
   */
  locations: GitHubCliContentLocation[];
}

export interface GitHubCliScrubResult {
  argv: string[];
  redacted: boolean;
  classes: GitHubEgressScrubClass[];
  /** Non-empty when the invocation must be refused rather than run. */
  refusals: GitHubCliContentRefusal[];
  /**
   * Every value that WAS rewritten and will still be sent. The caller must
   * surface these; a rewrite the author never hears about is the PEN-5734
   * defect.
   */
  rewrites: GitHubCliRewrite[];
}

/**
 * Return true when a GitHub CLI text/request flag asks `gh` to read from
 * stdin, in any spelling.
 *
 * The runtime wrapper rejects this form before starting `gh`: stdin is an
 * agent-authored egress channel too, but a child process cannot be safely
 * scrubbed after it has already consumed the stream. Keeping this predicate
 * next to the argv rewrite prevents the shell wrapper and the pure transform
 * from drifting on which flags carry authored text.
 */
export function hasGitHubCliStdinTextFile(argv: readonly string[]): boolean {
  const parsed = parseGitHubCliArgv(argv);
  const { command, flags, help } = parsed;
  // `gh workflow run --json` reads the workflow inputs from stdin.
  if (command.join(" ") === "workflow run" && argv.some((arg) => /^--json(=|$)/.test(arg))) return true;
  if (gistUploads(parsed).includes("-") && !parsed.help) return true;
  if (command.join(" ") === "variable set" && !parsed.help) {
    const last = (name: string) => flags.filter((flag) => flag.name === name).pop()?.value;
    const envFile = last("--env-file");
    // gh reads stdin for `-f -`, or with neither an env file nor a non-empty body.
    if (envFile === "-" || (!envFile && !last("--body"))) return true;
  }
  return flags.some(({ name, value }) =>
    FILE_TEXT_FLAGS.has(name) ? value === "-" : name === "--field" && typedFieldUsesStdin(value),
  );
}

/** Commands whose input is meant to arrive on stdin. Any other `gh` run gets none, so a command
 *  we misread, or an alias, has nothing unchecked to publish.
 *  shortcut: extensions get no stdin either; list one here if it turns out to need it. */
const STDIN_COMMANDS =
  /^(secret set|auth (login|git-credential)|(ssh|gpg)-key add|repo deploy-key|(codespace|cs) (ssh|cp))$/;

export function gitHubCliReadsStdin(argv: readonly string[]): boolean {
  return STDIN_COMMANDS.test(parseGitHubCliArgv(argv).command.join(" "));
}

/** `--attach` uploads a file, plus alt text from its `#` suffix, neither of
 *  which can be scrubbed. The runtime refuses it on every command. */
export function hasGitHubCliAttachment(argv: readonly string[]): boolean {
  return argv.some((arg) => arg === "--attach" || arg.startsWith("--attach="));
}

/** The local files `gh gist create` and `gist edit` upload; `-` is stdin. */
function gistUploads({ command, flags, positionals }: GitHubCliArgv): string[] {
  const name = command.join(" ");
  // With no file named, `gist create` reads stdin.
  if (name === "gist create") return positionals.length > 0 ? positionals : ["-"];
  if (name !== "gist edit") return [];
  // `edit <id> [<source>]`; `--add <name>` alone uploads the local file of that name.
  const source = positionals[1] ?? flags.filter((flag) => flag.name === "--add").pop()?.value;
  return source === undefined ? [] : [source];
}

/** Names and endpoints are sent as written, and a rewrite would name something else: refuse. */
function checkSent(
  field: string,
  text: string,
  refuse: (refusal: GitHubCliContentRefusal) => void,
  ignored?: GitHubEgressScrubClass,
): boolean {
  const classes = sentNameScrubClasses(text).filter((cls) => cls !== ignored);
  if (classes.length > 0) {
    refuse({ field, path: null, classes, locations: locateContent(null, text), sentAsWritten: true });
  }
  return classes.length > 0;
}

/** `gh` names an artifact after its file with other characters removed (`nameFromFile`): check that too. */
function checkFileName(path: string, artifact: boolean, refuse: (refusal: GitHubCliContentRefusal) => void): void {
  const name = basename(path);
  checkSent("upload name", name, refuse);
  if (!artifact) return;
  const published = name
    .replace(/[^\p{L}\p{N}\p{M} ._-]/gu, "")
    .replace(/^[^\p{L}\p{N}]+|(?<=[\p{L}\p{N}])[^\p{L}\p{N}]+$/gu, ""); // the lookbehind keeps it linear
  if (published !== name) checkSent("upload name", published, refuse);
}

/** Where the uploaded files start in the positionals, after the tag or `create` and the issue. */
function uploadFileStart({ command, positionals }: GitHubCliArgv): number | undefined {
  const name = command.join(" ");
  if (name === "release create" || name === "release upload") return 1;
  return name === "issue artifact" && /^(create|new)$/.test(positionals[0] ?? "") ? 2 : undefined;
}

/**
 * Check what `gh release create|upload` and `gh issue artifact create` publish
 * from their positionals: the files, their names, and the text after `#`.
 * Refused, not rewritten: the upload is named after the file.
 */
function checkUploads(
  parsed: GitHubCliArgv,
  io: GitHubCliScrubIo,
  refuse: (refusal: GitHubCliContentRefusal) => void,
): void {
  const start = uploadFileStart(parsed);
  if (start === undefined) return;
  const release = start === 1;
  const exists = (path: string) => {
    try {
      io.isRegularFile?.(path);
      return true;
    } catch {
      return false;
    }
  };

  for (const arg of parsed.positionals.slice(start)) {
    let hash = -1;
    if (release) {
      hash = arg.indexOf("#");
      // `gh` expands patterns itself, except in a labelled argument.
      if (hash < 0 && /[*?[\\]/.test(arg)) {
        throw new GitHubCliInputRefusal(`${arg}: release asset patterns cannot be checked; name each file`);
      }
    } else if (/^\s*https?:\/\//i.test(arg)) {
      checkSent("artifact link", arg, refuse);
      continue;
    } else if (!exists(arg)) {
      // As `gh` does: the longest prefix before a `#` that names a file.
      hash = arg.lastIndexOf("#");
      while (hash > 0 && !exists(arg.slice(0, hash))) hash = arg.lastIndexOf("#", hash - 1);
    }
    const path = hash > 0 ? arg.slice(0, hash) : arg;
    if (hash > 0) checkSent("upload name", arg.slice(hash + 1), refuse);
    checkFileName(path, !release, refuse);
    if (io.isRegularFile?.(path) === false) {
      throw new GitHubCliInputRefusal(`${path}: uploads must be regular files`);
    }
    // shortcut: binary assets (archives, executables) go unread; unpack and scan if that must be covered.
    if (release && io.isBinaryFile?.(path)) continue;
    checkContentFile(release ? "release asset" : "artifact file", path, io, refuse);
  }
}

/**
 * Rewrite a `gh` argv so every agent-authored text value has been scrubbed.
 *
 * Returns the original argv array contents unchanged when nothing matched, so
 * an invocation carrying no credential-shaped material is passed through
 * byte-for-byte.
 */
export function scrubGitHubCliInvocation(
  argv: readonly string[],
  files: GitHubCliScrubIo,
): GitHubCliScrubResult {
  // Only GraphQL documents are searched, so prose quoting a label mutation is still rewritten.
  let labelMutation = false;
  const io: QueryScrubIo = {
    ...files,
    noteQuery: (text) => {
      labelMutation ||= LABEL_MUTATION.test(text);
    },
  };
  const out = [...argv];
  const fired = new Set<GitHubEgressScrubClass>();
  const refusals: GitHubCliContentRefusal[] = [];
  const rewrites: GitHubCliRewrite[] = [];

  const parsed = parseGitHubCliArgv(argv);
  const { command, flags, positionals } = parsed;
  // These commands store the value itself, so a rewrite would save the marker: refuse instead.
  const commandName = command.join(" ");
  // The value of a flag we do not list parses as a positional and may precede the endpoint, so
  // `gh api` reads every positional, as the variable path below does.
  const endpoints = commandName === "api" ? positionals : [];
  for (const target of endpoints) {
    io.noteQuery(target); // a `graphql?query=` endpoint
    // The same query may be percent-encoded, so test it decoded too.
    for (const query of new URLSearchParams(target.slice(target.indexOf("?") + 1)).getAll("query")) io.noteQuery(query);
  }
  // `gh api` stores some values as label names: refuse those too. A `labels` list is one on any
  // endpoint; `name`, `new_name` and a bare list ("") are on a label endpoint.
  const labelEndpoint = endpoints.some(
    (path) => !CONTENTS_ENDPOINT.test(path) && resolvedApiPaths(path).some((read) => /(^|\/)labels(\/|$)/i.test(read)),
  );
  const isLabelName = (key: string) =>
    (commandName === "api" && /^labels(\[|$)/.test(key)) || (labelEndpoint && /^((new_)?name)?$/.test(key));
  const variablePath = endpoints.find(
    (path) => [path, ...resolvedApiPaths(path)].some((read) => VARIABLE_ENDPOINT.test(read)) && !CONTENTS_ENDPOINT.test(path),
  );
  const storesValue =
    /^(secret|variable) set$/.test(commandName) ||
    variablePath !== undefined ||
    // `gh` fills in `{branch}` or `:branch` after this check, so a placeholder anywhere in the path can supply a `labels` or `variables` segment.
    endpoints.some((path) => {
      const bare = path.split(/[?#]/)[0];
      return (BRANCH_PLACEHOLDER.test(bare) || OWNER_REPO_PLACEHOLDER.test(bare.replace(REPO_PREFIX, ""))) && !CONTENTS_ENDPOINT.test(path);
    });
  let variableNames: VariableNames | undefined;
  if (variablePath !== undefined) {
    const fields: string[] = [];
    for (const { name, value } of flags) {
      if (!FIELD_FLAGS.has(name) || !value.startsWith("name=")) continue;
      const stored = value.slice(5);
      const fromFile = name === "--field" && stored.startsWith("@") && stored.length > 1 && stored !== "@-";
      fields.push(fromFile ? io.readText(stored.slice(1)) : stored);
    }
    // The path's name is stored only when nothing renames the variable. With `--input`, fields go to
    // the query, so only the body's `name` does.
    const renamed = fields.length > 0 && !flags.some(({ name }) => name === "--input");
    // `gh` fills a branch placeholder in later, with any `/` and `%2e` the name has, which can lead to
    // another variable: take such a path's name for a secret's.
    const fromPath = BRANCH_PLACEHOLDER.test(variablePath)
      ? ["API_TOKEN"]
      : resolvedApiPaths(variablePath).flatMap((path) => VARIABLE_NAME.exec(path)?.slice(1) ?? []);
    variableNames = { fields, unrenamed: renamed ? fields : [...fields, ...fromPath] };
  }
  const refuse = (refusal: GitHubCliContentRefusal) => {
    // A stored value can hold what only its name gives away, which its excerpt would not redact.
    const locations = storesValue ? refusal.locations.map((at) => ({ ...at, excerpt: "(not shown)" })) : refusal.locations;
    refusals.push({ ...refusal, locations });
  };
  const record: RecordRewrite = (rewrite, bodyKeys = []) => {
    for (const cls of rewrite.classes) fired.add(cls);
    // A field is named by `field`; an `--input` body passes its keys, as some classes have no location.
    const stored = storesValue || isLabelName(rewrite.field) || bodyKeys.some(isLabelName);
    if (stored) refuse(rewrite);
    else rewrites.push(rewrite);
  };

  // `gh` expands an alias itself, so the flags it adds are never checked here.
  if (command[0] === "alias" && /^(set|import)$/.test(command[1] ?? "")) {
    throw new GitHubCliInputRefusal("gh alias set and import are disabled; spell the command out");
  }
  // An alias can sit under any command group, so match it against the command and the words after it.
  const words = [...command, ...parsed.positionals].filter(Boolean);
  // The parser rewrites a second word `new` to `create`, and an alias can be spelled either way.
  const spelled = [words, command[1] === "create" ? words.with(1, "new") : words].map((list) => `${list.join(" ")} `);
  const alias = io
    .aliases?.()
    .find((name) => spelled.some((text) => withFullGroupName(text).startsWith(`${withFullGroupName(name)} `)));
  if (alias) throw new GitHubCliInputRefusal(`gh ${alias}: gh aliases are disabled; spell the command out`);
  // `run download --name` selects an artifact; `label edit --name` is refused below, not rewritten.
  const keepsName = /^(run download|label edit)$/.test(commandName);
  const isArtifact = commandName === "issue artifact";
  // Variables are stored readable. `secret set` input is encrypted before it leaves gh, so it is not read.
  const isVariableSet = commandName === "variable set";

  for (const { name, written, value, index, prefix } of flags) {
    if (keepsName && name === "--name") continue;
    if (INLINE_TEXT_FLAGS.has(name) || COMMAND_TEXT_FLAGS.has(name)) {
      // A key split over `--title` and `--body` would have only its header redacted.
      if (hasSplitPrivateKey(value)) {
        refuse({ field: written, path: null, classes: [], locations: [], splitKey: true });
        continue;
      }
      if (isVariableSet && name === "--body") refuseNamedValue(written, null, [parsed.positionals[0] ?? ""], value, refuse);
      const scrubbed = scrubGitHubEgressText(value);
      if (!scrubbed.redacted) continue;
      out[index] = `${prefix}${scrubbed.text}`;
      record({
        field: written,
        path: null,
        classes: scrubbed.classes,
        locations: locateContent(null, value),
      });
    } else if (FILE_TEXT_FLAGS.has(name)) {
      // An artifact made from a body file is named after it.
      if (isArtifact) checkFileName(value, true, refuse);
      const rewritten = scrubTextFile(value, written, io, record, refuse, false, variableNames);
      if (rewritten !== null) out[index] = `${prefix}${rewritten}`;
    } else if (isVariableSet && name === "--env-file" && value && value !== "-") {
      // Reading a pipe would leave `gh` nothing.
      if (io.isRegularFile?.(value) === false) throw new GitHubCliInputRefusal(`${value}: env files must be regular files`);
      // `gh` reads it as dotenv, where `export NAME : value` stores what `NAME=value` does.
      // The line view also reads inside quoted values; the statement view finds names that share a line.
      // The last view reads what is stored, where an escape can hide a key or start a new line.
      checkContentFile("env file", value, io, refuse, (text) => {
        const stored = dotenvView(text, true);
        return [
          { text: text.replace(DOTENV_BINDING, "$1=") },
          dotenvView(text),
          { ...stored, text: stored.text.replace(DOTENV_BINDING, "$1=") },
        ];
      });
    } else if (FIELD_FLAGS.has(name)) {
      const rewritten = scrubField(value, name === "--field", io, record, refuse, variableNames);
      if (rewritten !== value) out[index] = `${prefix}${rewritten}`;
    }
  }

  // `gh agent-task create` takes its task description as a positional.
  if (parsed.command.join(" ") === "agent-task create") {
    for (const index of parsed.positionalIndexes) {
      const value = argv[index] as string;
      // As for `--body`: a cut-off key is refused, not shortened and sent.
      if (hasSplitPrivateKey(value)) {
        refuse({ field: "task description", path: null, classes: [], locations: [], splitKey: true });
        continue;
      }
      const scrubbed = scrubGitHubEgressText(value);
      if (!scrubbed.redacted) continue;
      out[index] = scrubbed.text;
      record({
        field: "task description",
        path: null,
        classes: scrubbed.classes,
        locations: locateContent(null, value),
      });
    }
  }

  for (const path of gistUploads(parsed)) {
    if (path === "-") continue; // The runtime rejects stdin before this.
    // `gist create` expands patterns itself, so the name here is not the file it reads.
    if (parsed.command[1] === "create" && /[*?[\\]/.test(path)) {
      throw new GitHubCliInputRefusal(`${path}: gist file patterns cannot be checked; name each file`);
    }
    // gh names the gist file after the path, so a pipe cannot be replayed from a copy.
    if (io.isRegularFile?.(path) === false) {
      throw new GitHubCliInputRefusal(`${path}: gist uploads must be regular files`);
    }
    checkContentFile("gist file", path, io, refuse);
  }

  // The name is published as written, and a rewrite would store a different one: refuse.
  const newLabelNames =
    commandName === "label create"
      ? parsed.positionals
      : commandName === "label edit"
        ? flags.filter((flag) => flag.name === "--name").map((flag) => flag.value)
        : [];
  for (const name of newLabelNames) {
    const { redacted, classes } = scrubGitHubEgressText(name);
    if (redacted) refuse({ field: "label name", path: null, classes, locations: locateContent(null, name) });
  }

  checkUploads(parsed, io, refuse);

  const subcommand = commandName;
  const added = flags.filter((flag) => flag.name === "--add").pop()?.value;
  // `gh` sends the base name of an uploaded path, but a rename target as written.
  const gistNames: Record<string, Array<string | undefined>> = {
    "gist create": positionals.map((path) => basename(path)), // `--filename` only names stdin, which the runtime rejects.
    "gist edit": [added && basename(added), positionals[1] && basename(positionals[1])],
    "gist rename": [positionals[2]],
  };
  // Every other positional is sent too: a name, a tag or a query. `checkUploads` covers upload files.
  const sent =
    gistNames[subcommand] ??
    (SELECTING_COMMANDS.test(subcommand) || PASSTHROUGH_COMMANDS.test(subcommand) ||
    /^(label|agent-task) create$/.test(subcommand) // checked above
      ? []
      : positionals.slice(PR_SELECTOR_COMMANDS.test(subcommand) ? 1 : 0, uploadFileStart(parsed)));
  // The subcommand is not echoed: for a one-word command its second part is an argument.
  const field = gistNames[subcommand] ? "gist file name" : subcommand === "api" ? "gh api endpoint" : "gh argument";
  for (const name of sent) {
    // shortcut: high-entropy-assignment is skipped, as it fires on `?sha=<long branch name>`;
    // apply it too if the detector learns to tell a ref from a secret.
    if (!name) continue;
    // GitHub decodes an endpoint, so check what it reads too: GraphQL escapes included, NULs dropped.
    const decoded = subcommand === "api" ? decodeEndpoint(name) : name;
    const unescaped = unescapeLiterals(decoded);
    // A NUL can also break an escape apart, so drop them before unescaping too.
    const rejoined = unescapeLiterals(decoded.replaceAll("\0", "")).replaceAll("\0", "");
    const readings =
      subcommand === "api" ? [name, decoded, unescaped, unescaped.replaceAll("\0", ""), rejoined] : [name];
    // An excerpt scrubs one reading, and can keep, still encoded, what only another sees: omit it then.
    const report = readings.every((text) => text === name)
      ? refuse
      : (refusal: GitHubCliContentRefusal) => refuse({ ...refusal, locations: [] });
    readings.some((text) => checkSent(field, text, report, gistNames[subcommand] ? undefined : "high-entropy-assignment"));
  }
  for (const { name, written, value } of flags) {
    // A `--remove…` value takes down what is already published.
    if (UNSENT_VALUE_FLAGS.has(name) || name.startsWith("--remove")) continue;
    // The credential a request signs in with is not published.
    if (name === "--header" && /^\s*authorization:/i.test(value)) continue;
    // Elsewhere `--template` is a local format string or a template's file name.
    if (name === "--template" && commandName !== "repo create") continue;
    checkSent(written, value, refuse, "high-entropy-assignment");
  }
  // Sent like the operand its spaced form parses as. The letter may be a switch grouped before the
  // flag that takes the value, and no key pattern matches with a letter glued to its front.
  // shortcut: looks past at most three such switches, unless the command's switches are all listed.
  // Slicing puts `sk-` at a boundary inside `task-…`, so the others can refuse a plain name.
  if (!SELECTING_COMMANDS.test(subcommand) && !PASSTHROUGH_COMMANDS.test(subcommand)) {
    const depth = COMPLETE_SWITCHES.has(subcommand) ? 1 : 4;
    for (const { written, value } of parsed.unlisted) {
      const before = refusals.length;
      for (let i = 0; i < depth && refusals.length === before; i += 1) {
        checkSent(written, value.slice(i), refuse, "high-entropy-assignment");
      }
    }
  }

  // GraphQL takes a label name through any variable, so a label mutation refuses every rewrite.
  if (labelMutation && endpoints.some((path) => resolvedApiPaths(path).some((read) => /(^|\/)graphql$/i.test(read)))) refusals.push(...rewrites.splice(0));

  return {
    argv: out,
    redacted: fired.size > 0,
    classes: orderedClasses(fired),
    refusals,
    rewrites,
  };
}

/** `%XX` decoded, and `+` read as a space in the query. */
function decodeEndpoint(endpoint: string): string {
  return endpoint
    .replace(/\?.*/s, (query) => query.replace(/\+/g, " "))
    // Each run is read as UTF-8: byte by byte, `%C3%A0` yields U+00A0, which `\s` matches.
    .replace(/(?:%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8"));
}

/**
 * The names a `gh api` variable write could store under: each `name=` field, and those that apply
 * when the body renames nothing. Which field wins depends on its type, so each one is checked.
 */
type VariableNames = { fields: string[]; unrenamed: string[] };

/** How a nested helper reports a value it rewrote. */
type RecordRewrite = (rewrite: GitHubCliRewrite, bodyKeys?: string[]) => void;

/**
 * A variable is stored readable under its name, so its value is also scanned bound to it. As in an
 * env file, only what directly follows the name binds. No excerpt: nothing marks the value in it.
 * Returns true when it refused.
 */
function refuseNamedValue(
  field: string,
  path: string | null,
  names: string[],
  value: string,
  refuse: (refusal: GitHubCliContentRefusal) => void,
): boolean {
  if (scrubGitHubEgressNulText(value).redacted) return false; // the unbound scan already refuses it
  const firstLine = value.replaceAll("\0", "").replace(/^[\s\x85]+/, "").split(/[\r\n]/, 1)[0];
  // With no name anywhere, still check the value.
  for (const stored of names.length ? names : [""]) {
    // Anything but a plain name of three or more characters, which the detector needs, binds as `value`.
    const name = /^\s*([A-Za-z_]\w*)\s*$/.exec(stored)?.[1] ?? "";
    const bound = scrubGitHubEgressText(`${name.length > 2 ? name : "value"}=${firstLine}`);
    if (!bound.redacted) continue;
    // A name can come from a file, so one that looks like a secret itself is not printed.
    const boundName = name && !scrubGitHubEgressNulText(`name=${name}`).redacted ? name : "(name not shown)";
    refuse({ field, path, classes: bound.classes, locations: [], boundName });
    return true;
  }
  return false;
}

/** The `name` and `value` of a variable write's JSON body, or null when it does not parse. */
function variableBody(body: string): { name?: unknown; value?: unknown } | null {
  try {
    const json = body.replace(/^\uFEFF/, "").replace(JSON_STRING_OR_COMMENT, (match) => (match[0] === '"' ? match : " "));
    return Object(JSON.parse(json));
  } catch {
    return null;
  }
}

/**
 * Scrub a text file, returning a replacement path, or null to leave argv alone.
 *
 * `-` means "read stdin"; the runtime rejects that form before `gh` starts.
 * This helper is only called after that check, so it is not a path and must
 * not be opened here.
 *
 * `gh api --input` is a whole request body rather than a prose document, so a
 * body that carries file bytes under a `content` key is handled per-value:
 * see splitRequestBody.
 */
function scrubTextFile(
  path: string,
  field: string,
  io: QueryScrubIo,
  record: RecordRewrite,
  refuse: (refusal: GitHubCliContentRefusal) => void,
  apiField = false,
  variableNames?: VariableNames,
): string | null {
  if (path === "-") return null;

  const contents = io.readText(path);
  if (variableNames !== undefined) {
    const parsed = field === "--input" ? variableBody(contents) : { name: undefined, value: contents };
    // Its value cannot be tied to its name, so it cannot be checked.
    if (parsed === null) {
      refuse({ field, path, classes: [], locations: [], unreadable: true });
      return null;
    }
    const { name, value } = parsed;
    const under = typeof name === "string" ? [name, ...variableNames.fields] : variableNames.unrenamed;
    if (typeof value === "string" && refuseNamedValue(field, path, under, value, refuse)) return null;
  }
  // Reading a pipe consumes it, so a clean one still has to be replayed.
  const unchanged = () => (io.isRegularFile?.(path) === false ? io.writeTempText(contents) : null);

  if (field === "query") io.noteQuery(contents);

  if (field === "--input") {
    const split = splitRequestBody(contents);
    // A body that is not JSON is searched whole; a string result is refused below.
    if (typeof split !== "string") io.noteQuery(split ? split.query : contents);
    if (typeof split === "string") {
      const reason = {
        unreadable: split === "unreadable",
        splitKey: split === "split-key",
        inexactNumber: split === "inexact-number",
      };
      refuse({ field, path, classes: [], locations: [], ...reason });
      return null;
    }
    if (split) {
      if (split.contentClasses.length > 0) {
        refuse({
          field,
          path,
          classes: split.contentClasses,
          locations: split.contentLocations,
        });
        return null;
      }
      // A commented body is never sent as written: its comments were not scanned.
      if (split.proseClasses.length === 0) return split.commented ? io.writeTempText(split.body) : unchanged();
      record({
        field,
        path,
        classes: split.proseClasses,
        locations: split.proseLocations,
      }, split.proseKeys);
      return io.writeTempText(split.body);
    }
  }

  // An api field's file is a value like any other; GitHub never decodes body or notes files.
  const encoded = apiField ? scanEncoded(null, contents, field === "query") : null;
  if (encoded) {
    refuse({ field, path, ...encoded });
    return null;
  }

  // The rest of the key may be in another flag or file.
  if (hasSplitPrivateKey(contents)) {
    refuse({ field, path, classes: [], locations: [], splitKey: true });
    return null;
  }

  const scrubbed = scrubGitHubEgressNulText(contents);
  if (!scrubbed.redacted) return unchanged();

  // A NUL means UTF-16 or not text, so a rewrite would send a corrupted copy. It also stops a
  // request body parsing, so its repository bytes cannot be told from its prose.
  if (contents.includes("\0")) {
    refuse({ field, path, classes: scrubbed.classes, locations: locateContent(null, contents) });
    return null;
  }

  record({
    field,
    path,
    classes: scrubbed.classes,
    locations: locateContent(null, contents),
  });
  return io.writeTempText(scrubbed.text, path);
}

/** Refuse, never rewrite, a file whose whole contents are repository bytes. */
function checkContentFile(
  field: string,
  path: string,
  io: GitHubCliScrubIo,
  refuse: (refusal: GitHubCliContentRefusal) => void,
  alsoAs?: (contents: string) => FileView[],
): string {
  const contents = io.readText(path);
  const views: FileView[] = [{ text: contents }, ...(alsoAs?.(contents) ?? [])];
  for (const { text, lines } of views) {
    const found = scanContent(null, text);
    if (!found) continue;
    const locations = found.locations.map((at) => ({
      ...at,
      line: lines?.[at.line - 1] ?? at.line,
      // A view redacts only what it recognises, so where there are several an excerpt can leak.
      excerpt: alsoAs ? "(not shown)" : at.excerpt,
    }));
    refuse({ field, path, classes: found.classes, locations });
    break;
  }
  return contents;
}

// An unterminated string runs to the end, which keeps the match linear.
const JSON_STRING_OR_COMMENT = /"[^"\\]*(?:\\[\s\S][^"\\]*)*(?:"|\\?$)|\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*/g;

/** One spelling per decimal value (sign, significant digits, exponent), so `1.50e2` equals `150`. */
function decimalValue(literal: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(literal);
  if (!match) return literal;
  const [, sign, whole, fraction = "", exponent = "0"] = match;
  const digits = `${whole}${fraction}`.replace(/^0+/, "");
  const significant = digits.replace(/(?<!0)0+$/, ""); // the lookbehind keeps a long zero run linear
  if (!significant) return "0";
  return `${sign}${significant}e${Number(exponent) - fraction.length + digits.length - significant.length}`;
}

/**
 * Split a `gh api --input` request body into content-role and prose values.
 *
 * Returns null when the body is not JSON; the caller then treats the whole
 * document as prose.
 * Returns "unreadable" when GitHub may still read a body this cannot: it looks
 * like JSON, does not parse, and may hide text behind escapes.
 * Returns "split-key" when one value starts a private key that it does not end.
 * Returns "inexact-number" when the body must be rebuilt and a number would change value.
 *
 * Every detector match is attributed to the VALUE it fired in. Refusing on
 * any-hit-anywhere would block the documented `contents/{path}` write path
 * whenever a credential-shaped string sits in the `message` beside clean
 * bytes — and that prose is exactly what the scrubber should be rewriting.
 * So content values are checked but never rewritten, and prose values beside
 * them are scrubbed as usual.
 *
 * Matching runs on the DECODED string rather than the raw JSON text, so an
 * escaped `sk-…` literal is still caught and no match can straddle a
 * string boundary into an adjacent field.
 */
function splitRequestBody(body: string): {
  body: string;
  contentClasses: GitHubEgressScrubClass[];
  contentLocations: GitHubCliContentLocation[];
  proseClasses: GitHubEgressScrubClass[];
  proseLocations: GitHubCliContentLocation[];
  proseKeys: string[];
  commented: boolean;
  /** The root `query`, or "". */
  query: string;
} | "unreadable" | "split-key" | "inexact-number" | null {
  // GitHub accepts comments in a request body; JSON.parse does not, nor a leading BOM.
  const json = body.replace(/^\uFEFF/, "");
  const uncommented = json.replace(JSON_STRING_OR_COMMENT, (match) => (match[0] === '"' ? match : " "));
  let parsed: unknown;
  try {
    parsed = JSON.parse(uncommented);
  } catch {
    // Without a backslash the raw-text scan sees what GitHub would publish.
    return /^[{[]/.test(uncommented.trimStart()) && body.includes("\\") ? "unreadable" : null;
  }
  // The body parsed, so a digit outside a string belongs to a number literal.
  const numbers = uncommented.replace(JSON_STRING_OR_COMMENT, '""').match(/-?\d[\d.eE+-]*/g) ?? [];
  const inexactNumber = numbers.some((literal) => decimalValue(literal) !== decimalValue(String(Number(literal))));

  let sawContent = false;
  // A PEM header whose end line is in some other string: redacting one string leaves the rest.
  let splitKey = false;
  const contentFired = new Set<GitHubEgressScrubClass>();
  const contentLocations: GitHubCliContentLocation[] = [];
  // Prose with a NUL can only be replaced whole, which would publish markers in place of it.
  const nulFired = new Set<GitHubEgressScrubClass>();
  const proseFired = new Set<GitHubEgressScrubClass>();
  // PEN-5734: prose values are REWRITTEN rather than refused, so their
  // locations are what the rewrite notice reports. Same attribution the
  // refusal path already does for content values.
  const proseLocations: GitHubCliContentLocation[] = [];
  const proseKeys: string[] = [];
  const renamed: [key: string, value: string][] = [];
  const renamedKeys: string[] = [];
  let renamedFile = false;

  const holdContent = (found: ReturnType<typeof scanContent>) => {
    if (!found) return;
    sawContent = true;
    for (const cls of found.classes) contentFired.add(cls);
    contentLocations.push(...found.locations);
  };

  /** Scrub one string that is not repository bytes, recording what fired. */
  const scrubProse = (key: string | null, text: string, isQuery = false) => {
    const scrubbed = scrubGitHubEgressNulText(text);
    splitKey ||= hasSplitPrivateKey(text);
    for (const cls of scrubbed.classes) proseFired.add(cls);
    if (scrubbed.redacted && text.includes("\0")) {
      for (const cls of scrubbed.classes) nulFired.add(cls);
      contentLocations.push(...locateContent(key, text));
    } else if (scrubbed.redacted) {
      proseLocations.push(...locateContent(key, text));
      if (key !== null) proseKeys.push(key);
    }
    holdContent(scanEncoded(key, text, isQuery));
    return scrubbed.text;
  };

  const walk = (node: unknown, parent?: string): unknown => {
    // A string reaching walk() came from an ARRAY element (object properties
    // are handled by key in the loop below, which is the only place a
    // content-role key can be recognised). An array element has no key, so it
    // is prose by construction and is always scrubbed.
    if (typeof node === "string") {
      const text = scrubProse(null, node);
      // A list item has no key of its own: report the list's, or "" for a bare list.
      if (text !== node) proseKeys.push(parent ?? "");
      return text;
    }
    if (Array.isArray(node)) return node.map((item) => walk(item, parent));
    if (node === null || typeof node !== "object") return node;

    const out = new Map<string, unknown>();
    for (const [rawKey, value] of Object.entries(node)) {
      // Keys are published too, and two redacted to one marker must both survive.
      // Locations name the scrubbed key, so the notice cannot repeat a secret.
      let key = scrubProse(null, rawKey);
      if (key !== rawKey) {
        renamedKeys.push(rawKey);
        renamedFile ||= parent === "files";
      }
      while (out.has(key)) key += "_";
      if (typeof value !== "string") {
        out.set(key, walk(value, rawKey));
      } else if (CONTENT_FIELD_KEYS.has(rawKey)) {
        sawContent = true;
        holdContent(scanContent(rawKey, value));
        out.set(key, value); // byte-exact, always — refuse instead of rewriting
      } else {
        // Only the root `query` is GraphQL text; `variables.query` is sent as written.
        const text = scrubProse(key, value, node === parsed && rawKey === "query");
        if (text !== value && FILE_NAME_KEYS.has(rawKey)) renamed.push([rawKey, value]);
        if (text !== value && parent === "labels" && rawKey === "name") proseKeys.push(parent);
        out.set(key, text);
      }
    }
    return Object.fromEntries(out);
  };

  const rewritten = walk(parsed);
  // A duplicate key hides its first value from walk(), but the body as written still carries it.
  // Each string alone: one scan of the document matches across fields and reads `\n` as a letter.
  if (proseFired.size === 0) {
    for (const literal of uncommented.match(JSON_STRING_OR_COMMENT) ?? []) scrubProse(null, JSON.parse(literal));
  }
  // No one value holds a split key, so there is nothing safe to rewrite: refuse.
  if (splitKey && contentFired.size === 0) return "split-key";
  if (inexactNumber && (proseFired.size > 0 || uncommented !== json)) return "inexact-number";

  // A key under a gist's `files` names the file, and beside file bytes any key may, so renaming
  // it would act on another one.
  if (sawContent || renamedFile) for (const key of renamedKeys) renamed.push(["object key", key]);
  // Checked after the walk: the content key can come after the name.
  for (const [key, value] of renamed) {
    for (const cls of scrubGitHubEgressNulText(value).classes) contentFired.add(cls);
    contentLocations.push(...locateContent(key, value));
  }

  for (const cls of nulFired) contentFired.add(cls);

  return {
    // Never rescan the serialized document: one match could span fields and drop them.
    body: JSON.stringify(rewritten),
    contentClasses: orderedClasses(contentFired),
    contentLocations,
    proseClasses: orderedClasses(proseFired),
    proseLocations,
    proseKeys,
    commented: uncommented !== json,
    query: String((parsed as { query?: unknown } | null)?.query ?? ""),
  };
}

function typedFieldUsesStdin(expression: string): boolean {
  const equals = expression.indexOf("=");
  return equals >= 0 && expression.slice(equals + 1) === "@-";
}

/** Scrub a `key=value` field expression. Typed fields additionally support
 *  `key=@file`; rewrite a credential-bearing file to a private temp copy so
 *  gh cannot read the original unsanitized contents.
 *
 *  A repository-content key is never rewritten: it passes through byte-exact,
 *  or the invocation is refused. See CONTENT_FIELD_KEYS. */
function scrubField(
  expression: string,
  typed: boolean,
  io: QueryScrubIo,
  record: RecordRewrite,
  refuse: (refusal: GitHubCliContentRefusal) => void,
  variableNames?: VariableNames,
): string {
  const equals = expression.indexOf("=");
  const key = equals < 0 ? expression : expression.slice(0, equals);
  // A field name is published too (a gist's file name), and rewriting it changes the request.
  const named = scrubGitHubEgressText(key);
  if (named.redacted) {
    refuse({ field: "field name", path: null, classes: named.classes, locations: locateContent(null, key) });
    return expression;
  }
  if (equals < 0) return expression;

  const value = expression.slice(equals + 1);
  if (key === "query") io.noteQuery(value);
  // `gh` builds `files[a][content]` into nested objects, so any bracket part counts.
  const isContent = key.split(/[[\]]/).some((part) => CONTENT_FIELD_KEYS.has(part) || FILE_NAME_KEYS.has(part));
  const filePath = typed && value.startsWith("@") && value.length > 1 ? value.slice(1) : null;

  // A key split over `lines[]` fields would have only its header redacted.
  // Content fields are never redacted, so their own refusal below covers a header.
  if (!isContent && hasSplitPrivateKey(filePath === null ? value : io.readText(filePath))) {
    refuse({ field: key, path: filePath, classes: [], locations: [], splitKey: true });
    return expression;
  }

  if (filePath !== null) {
    if (isContent) {
      // The whole file IS the committed bytes.
      let refused = false;
      const contents = checkContentFile(key, filePath, io, (refusal) => {
        refused = true;
        refuse(refusal);
      });
      // Reading a pipe consumed it, so `gh` needs a copy, unless refused content would land on disk.
      return !refused && io.isRegularFile?.(filePath) === false ? `${key}=@${io.writeTempText(contents)}` : expression;
    }
    const rewritten = scrubTextFile(filePath, key, io, record, refuse, true, key === "value" ? variableNames : undefined);
    if (rewritten !== null) return `${key}=@${rewritten}`;
    return expression;
  }

  if (isContent) {
    const found = scanContent(null, value);
    if (found) refuse({ field: key, path: null, ...found });
    return expression;
  }
  const encoded = scanEncoded(null, value, key === "query");
  if (encoded) {
    refuse({ field: key, path: null, ...encoded });
    return expression;
  }
  if (variableNames !== undefined && key === "value") refuseNamedValue(key, null, variableNames.unrenamed, value, refuse);
  const scrubbed = scrubGitHubEgressText(value);
  if (!scrubbed.redacted) return expression;
  record({
    field: key,
    path: null,
    classes: scrubbed.classes,
    locations: locateContent(null, value),
  });
  return `${key}=${scrubbed.text}`;
}
