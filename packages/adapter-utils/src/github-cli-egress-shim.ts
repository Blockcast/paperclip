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

import {
  type GitHubEgressMatchLocation,
  type GitHubEgressScrubClass,
  type GitHubEgressScrubResult,
  locateGitHubEgressMatches,
  scrubGitHubEgressText,
} from "./github-egress-scrub.js";

/** A marker with what only NULs tie to it: the rest of a secret a NUL split. */
const NUL_TIED_TAIL = /(\[paperclip-egress-scrub redacted: [a-z-]+\])[^\s\0]*(?:\0+(?!\[paperclip)[^\s\0]+)+/g;

// The END alternative leaves its dashes: a BEGIN header can share them.
const PEM_MARKERS = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|-----END [A-Z0-9 ]*PRIVATE KEY(?=-----)/g;
const pemHeaders = (text: string) => text.match(PEM_MARKERS)?.filter((m) => m.startsWith("-----BEGIN")).length ?? 0;

/** NULs hide UTF-16 from the detectors, and deleting them joins fields they separated,
 *  so scan both ways. The second pass reads the first's output, so it keeps both redactions. */
function scrubFileText(text: string): GitHubEgressScrubResult {
  const asWritten = scrubGitHubEgressText(text);
  if (!text.includes("\0")) return asWritten;
  // Only after a real hit: a marker already in the text must not hide what follows it.
  const kept = asWritten.redacted ? asWritten.text.replace(NUL_TIED_TAIL, "$1") : asWritten.text;
  // A redaction can take part of a NUL-broken key header, and the key body would stay: drop it all.
  if (pemHeaders(kept.replaceAll("\0", "")) < pemHeaders(text.replaceAll("\0", "")) - pemHeaders(text)) {
    return {
      text: "[paperclip-egress-scrub redacted: private-key-block]",
      redacted: true,
      classes: [...new Set<GitHubEgressScrubClass>([...asWritten.classes, "private-key-block"])],
    };
  }
  const joined = scrubGitHubEgressText(kept.replaceAll("\0", ""));
  const redacted = asWritten.redacted || joined.redacted;
  return {
    text: redacted ? joined.text : text,
    redacted,
    classes: [...new Set([...asWritten.classes, ...joined.classes])],
  };
}

/** Attribute every line that fired in one content value to its JSON key. */
function locateContent(key: string | null, value: string): GitHubCliContentLocation[] {
  return locateGitHubEgressMatches(value, scrubFileText).map((location) => ({ ...location, key }));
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
const FILE_TEXT_FLAGS = new Set(["--body-file", "--notes-file", "--input"]);

/** Published text only some commands take as a value (`pr review --comment` is
 *  a switch), so these stay out of LONG_VALUE_FLAGS: the command's shorthand
 *  table says whether the flag consumes the next element. */
const COMMAND_TEXT_FLAGS = new Set(["--comment", "--description", "--desc"]);

/** `gh api` fields are request payload values. Scrub every field, rather than
 *  only the conventional `body` key: nested issue/PR/comment payloads and
 *  tenant-specific text fields can all reach a public GitHub endpoint. */
const FIELD_FLAGS = new Set(["--raw-field", "--field"]);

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

/** An env file with each statement on its own line, bound as `NAME=value`. */
function dotenvView(contents: string): FileView {
  const source = contents.replace(/\r\n/g, "\n");
  let text = "";
  let line = 1;
  const lines = [line];
  const append = (chunk: string) => {
    text += chunk;
    for (let n = chunk.split("\n").length - 1; n > 0; n -= 1) lines.push((line += 1));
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
    append(`${key.replace(/\x85/g, " ").trim().replace(/^export\s+/, "")}${bound}${quote}${value.slice(lead.length)}`);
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
  "release create": "dp",
  "gist create": "pw",
  "label create": "f",
  "repo create": "c",
};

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
  "discussion comment": "--delete --edit --yes",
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

/** `gh api` paths that store an Actions, agents or environment variable exactly as sent. */
const VARIABLE_ENDPOINT = /(?:^|\/)(?:actions|agents|environments\/[^/]*)\/variables(?:[/?#]|$)/i;

// These hand what follows `--` to ssh, scp or git, and take no authored text.
const PASSTHROUGH_COMMANDS = /^((codespace|cs) (ssh|cp)|(repo|gist) clone|repo fork)$/;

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

  const shorthands = SHORTHANDS[command.join(" ")] ?? COMMON_SHORTHANDS;
  const switches = SWITCHES[command.join(" ")] ?? "";
  const longSwitches = LONG_SWITCHES[command.join(" ")]?.split(" ") ?? [];
  const passThrough = PASSTHROUGH_COMMANDS.test(command.join(" "));
  const flags: GitHubCliFlag[] = [];
  const positionals: string[] = [];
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
          break;
        }
        written = `-${arg[j]}`;
        if (j + 1 < arg.length) start = arg[j + 1] === "=" && j + 2 < arg.length ? j + 2 : j + 1;
        break;
      }
    } else {
      positionals.push(arg);
    }
    if (!name) {
      const knownSwitch = arg.startsWith("--")
        ? longSwitches.includes(arg)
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

  return { command, flags, positionals, help };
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
const CONTENT_FIELD_KEYS = new Set(["content"]);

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
  /** The `--input` body does not parse as JSON where it has to, so it could not be checked. */
  unreadable?: boolean;
  /** The variable name the value matched under, when only reading the two together fires. */
  boundName?: string;
  /** An `--input` value holds a private-key header but not the end line, so redacting it is not enough. */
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

/** `gh` publishes an upload under its file's name, so the name is checked too. */
function checkUploadName(text: string, refuse: (refusal: GitHubCliContentRefusal) => void): void {
  const scrubbed = scrubGitHubEgressText(text);
  if (!scrubbed.redacted) return;
  refuse({ field: "upload name", path: null, classes: scrubbed.classes, locations: locateContent(null, text) });
}

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * Check what `gh release create|upload` and `gh issue artifact create` publish
 * from their positionals: the files, their names, and the text after `#`.
 * Refused, not rewritten: the upload is named after the file.
 */
function checkUploads(
  { command, positionals }: GitHubCliArgv,
  io: GitHubCliScrubIo,
  refuse: (refusal: GitHubCliContentRefusal) => void,
): void {
  const name = command.join(" ");
  const release = name === "release create" || name === "release upload";
  const artifact = name === "issue artifact" && /^(create|new)$/.test(positionals[0] ?? "");
  const exists = (path: string) => {
    try {
      io.isRegularFile?.(path);
      return true;
    } catch {
      return false;
    }
  };

  // The first positionals are the tag, or `create` and the issue.
  const files = release || artifact ? positionals.slice(release ? 1 : 2) : [];
  for (const arg of files) {
    let hash = -1;
    if (release) {
      hash = arg.indexOf("#");
      // `gh` expands patterns itself, except in a labelled argument.
      if (hash < 0 && /[*?[\\]/.test(arg)) {
        throw new GitHubCliInputRefusal(`${arg}: release asset patterns cannot be checked; name each file`);
      }
    } else if (/^\s*https?:\/\//i.test(arg)) {
      const scrubbed = scrubGitHubEgressText(arg);
      if (scrubbed.redacted) {
        refuse({ field: "artifact link", path: null, classes: scrubbed.classes, locations: locateContent(null, arg) });
      }
      continue;
    } else if (!exists(arg)) {
      // As `gh` does: the longest prefix before a `#` that names a file.
      hash = arg.lastIndexOf("#");
      while (hash > 0 && !exists(arg.slice(0, hash))) hash = arg.lastIndexOf("#", hash - 1);
    }
    const path = hash > 0 ? arg.slice(0, hash) : arg;
    if (hash > 0) checkUploadName(arg.slice(hash + 1), refuse);
    checkUploadName(baseName(path), refuse);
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
  io: GitHubCliScrubIo,
): GitHubCliScrubResult {
  const out = [...argv];
  const fired = new Set<GitHubEgressScrubClass>();
  const refusals: GitHubCliContentRefusal[] = [];
  const rewrites: GitHubCliRewrite[] = [];

  const parsed = parseGitHubCliArgv(argv);
  const { command, flags } = parsed;
  // These commands store the value itself, so a rewrite would save the marker: refuse instead.
  const variablePath =
    command[0] === "api" ? parsed.positionals.find((path) => VARIABLE_ENDPOINT.test(path)) : undefined;
  const storesValue = /^(secret|variable) set$/.test(command.join(" ")) || variablePath !== undefined;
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
    const fromPath = /\/variables\/([^/?#]+)/i.exec(variablePath)?.slice(1) ?? [];
    variableNames = { fields, unrenamed: renamed ? fields : [...fields, ...fromPath] };
  }
  const refuse = (refusal: GitHubCliContentRefusal) => {
    // A stored value can hold what only its name gives away, which its excerpt would not redact.
    const locations = storesValue ? refusal.locations.map((at) => ({ ...at, excerpt: "(not shown)" })) : refusal.locations;
    refusals.push({ ...refusal, locations });
  };
  const record: RecordRewrite = (rewrite) => {
    for (const cls of rewrite.classes) fired.add(cls);
    if (storesValue) refuse(rewrite);
    else rewrites.push(rewrite);
  };

  // `gh` expands an alias itself, so the flags it adds are never checked here.
  if (command[0] === "alias" && /^(set|import)$/.test(command[1] ?? "")) {
    throw new GitHubCliInputRefusal("gh alias set and import are disabled; spell the command out");
  }
  // An alias can sit under any command group, so match it against the command and the words after it.
  const words = `${[...command, ...parsed.positionals].filter(Boolean).join(" ")} `;
  const alias = io.aliases?.().find((name) => words.startsWith(`${name} `));
  if (alias) throw new GitHubCliInputRefusal(`gh ${alias}: gh aliases are disabled; spell the command out`);

  // Here `--name` selects an existing artifact, so rewriting it would only break the download.
  const selectsByName = command.join(" ") === "run download";
  const isArtifact = command.join(" ") === "issue artifact";
  // Variables are stored readable. `secret set` input is encrypted before it leaves gh, so it is not read.
  const isVariableSet = command.join(" ") === "variable set";

  for (const { name, written, value, index, prefix } of flags) {
    if (selectsByName && name === "--name") continue;
    if (INLINE_TEXT_FLAGS.has(name) || COMMAND_TEXT_FLAGS.has(name)) {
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
      if (isArtifact) checkUploadName(baseName(value), refuse);
      const rewritten = scrubTextFile(value, written, io, record, refuse, variableNames);
      if (rewritten !== null) out[index] = `${prefix}${rewritten}`;
    } else if (isVariableSet && name === "--env-file" && value && value !== "-") {
      // Reading a pipe would leave `gh` nothing.
      if (io.isRegularFile?.(value) === false) throw new GitHubCliInputRefusal(`${value}: env files must be regular files`);
      // `gh` reads it as dotenv, where `export NAME : value` stores what `NAME=value` does.
      // The line view also reads inside quoted values; the statement view finds names that share a line.
      checkContentFile("env file", value, io, refuse, (text) => [
        { text: text.replace(DOTENV_BINDING, "$1=") },
        dotenvView(text),
      ]);
    } else if (FIELD_FLAGS.has(name)) {
      const rewritten = scrubField(value, name === "--field", io, record, refuse, variableNames);
      if (rewritten !== value) out[index] = `${prefix}${rewritten}`;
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
    checkUploadName(baseName(path), refuse);
    checkContentFile("gist file", path, io, refuse);
  }

  checkUploads(parsed, io, refuse);

  // Names `gist` publishes that are not the name of the file read.
  const gist = parsed.command.join(" ");
  if (gist === "gist rename" && parsed.positionals[2]) checkUploadName(parsed.positionals[2], refuse);
  // With no source named, `--add` is the file read, and its name is already checked.
  if (gist === "gist edit" && parsed.positionals[1] !== undefined) {
    for (const { name, value } of parsed.flags) if (name === "--add") checkUploadName(baseName(value), refuse);
  }

  return {
    argv: out,
    redacted: fired.size > 0,
    classes: orderedClasses(fired),
    refusals,
    rewrites,
  };
}

/**
 * The names a `gh api` variable write could store under: each `name=` field, and those that apply
 * when the body renames nothing. Which field wins depends on its type, so each one is checked.
 */
type VariableNames = { fields: string[]; unrenamed: string[] };

/** How a nested helper reports a value it rewrote. */
type RecordRewrite = (rewrite: GitHubCliRewrite) => void;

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
  if (scrubFileText(value).redacted) return false; // the unbound scan already refuses it
  const firstLine = value.replaceAll("\0", "").replace(/^[\s\x85]+/, "").split(/[\r\n]/, 1)[0];
  // With no name anywhere, still check the value.
  for (const stored of names.length ? names : [""]) {
    // Anything but a plain name of three or more characters, which the detector needs, binds as `value`.
    const name = /^\s*([A-Za-z_]\w*)\s*$/.exec(stored)?.[1] ?? "";
    const bound = scrubGitHubEgressText(`${name.length > 2 ? name : "value"}=${firstLine}`);
    if (!bound.redacted) continue;
    // A name can come from a file, so one that looks like a secret itself is not printed.
    const boundName = name && !scrubFileText(`name=${name}`).redacted ? name : "(name not shown)";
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
  io: GitHubCliScrubIo,
  record: RecordRewrite,
  refuse: (refusal: GitHubCliContentRefusal) => void,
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

  if (field === "--input") {
    const split = splitRequestBody(contents);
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
      });
      return io.writeTempText(split.body);
    }
  }

  const scrubbed = scrubFileText(contents);
  if (!scrubbed.redacted) return unchanged();

  // A NUL stops a request body parsing, so its repository bytes cannot be told from its prose.
  if (field === "--input" && contents.includes("\0")) {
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
    const scrubbed = scrubFileText(text);
    if (!scrubbed.redacted) continue;
    const locations = locateContent(null, text).map((at) => ({
      ...at,
      line: lines?.[at.line - 1] ?? at.line,
      // A view redacts only what it recognises, so where there are several an excerpt can leak.
      excerpt: alsoAs ? "(not shown)" : at.excerpt,
    }));
    refuse({ field, path, classes: scrubbed.classes, locations });
    break;
  }
  return contents;
}

// An unterminated string runs to the end, which keeps the match linear.
const JSON_STRING_OR_COMMENT = /"[^"\\]*(?:\\[\s\S][^"\\]*)*(?:"|\\?$)|\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*/g;

/**
 * Split a `gh api --input` request body into content-role and prose values.
 *
 * Returns null when the body is not JSON, or carries no repository bytes and no
 * detector fired; the caller then treats the whole document as prose.
 * Returns "unreadable" when GitHub may still read a body this cannot: it looks
 * like JSON, does not parse, and may hide text behind escapes.
 * Returns "split-key" when one value starts a private key that it does not end.
 * Returns "inexact-number" when the body must be rebuilt and a number would be rounded.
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
  commented: boolean;
} | "unreadable" | "split-key" | "inexact-number" | null {
  // GitHub accepts comments in a request body; JSON.parse does not.
  const uncommented = body.replace(JSON_STRING_OR_COMMENT, (match) => (match[0] === '"' ? match : " "));
  let parsed: unknown;
  let inexactNumber = false;
  try {
    parsed = JSON.parse(uncommented, (_key, value) => {
      inexactNumber ||= typeof value === "number" && !(Math.abs(value) <= Number.MAX_SAFE_INTEGER);
      return value;
    });
  } catch {
    // Without a backslash the raw-text scan sees what GitHub would publish.
    return /^[{[]/.test(uncommented.trimStart()) && body.includes("\\") ? "unreadable" : null;
  }

  let sawContent = false;
  // A PEM header whose end line is in some other string: redacting one string leaves the rest.
  let splitKey = false;
  const contentFired = new Set<GitHubEgressScrubClass>();
  const contentLocations: GitHubCliContentLocation[] = [];
  const proseFired = new Set<GitHubEgressScrubClass>();
  // PEN-5734: prose values are REWRITTEN rather than refused, so their
  // locations are what the rewrite notice reports. Same attribution the
  // refusal path already does for content values.
  const proseLocations: GitHubCliContentLocation[] = [];
  const redactedKeys: string[] = [];

  /** Scrub one string that is not repository bytes, recording what fired. */
  const scrubProse = (key: string | null, text: string) => {
    const scrubbed = scrubFileText(text);
    // Only a private key's own END line closes it.
    const markers = text.replaceAll("\0", "").match(PEM_MARKERS);
    splitKey ||= markers?.at(-1)?.startsWith("-----BEGIN") === true;
    for (const cls of scrubbed.classes) proseFired.add(cls);
    if (scrubbed.redacted) proseLocations.push(...locateContent(key, text));
    return scrubbed.text;
  };

  const walk = (node: unknown): unknown => {
    // A string reaching walk() came from an ARRAY element (object properties
    // are handled by key in the loop below, which is the only place a
    // content-role key can be recognised). An array element has no key, so it
    // is prose by construction and is always scrubbed.
    if (typeof node === "string") return scrubProse(null, node);
    if (Array.isArray(node)) return node.map(walk);
    if (node === null || typeof node !== "object") return node;

    const out = new Map<string, unknown>();
    for (const [rawKey, value] of Object.entries(node)) {
      // Keys are published too, and two redacted to one marker must both survive.
      // Locations name the scrubbed key, so the notice cannot repeat a secret.
      let key = scrubProse(null, rawKey);
      if (key !== rawKey) redactedKeys.push(rawKey);
      while (out.has(key)) key += "_";
      if (typeof value !== "string") {
        out.set(key, walk(value));
      } else if (CONTENT_FIELD_KEYS.has(rawKey)) {
        sawContent = true;
        const scrubbed = scrubFileText(value);
        for (const cls of scrubbed.classes) contentFired.add(cls);
        if (scrubbed.redacted) contentLocations.push(...locateContent(rawKey, value));
        out.set(key, value); // byte-exact, always — refuse instead of rewriting
      } else {
        out.set(key, scrubProse(key, value));
      }
    }
    return Object.fromEntries(out);
  };

  const rewritten = walk(parsed);
  // No one value holds a split key, so there is nothing safe to rewrite: refuse.
  if (splitKey) return "split-key";
  if (!sawContent && proseFired.size === 0) return null;

  // Beside file bytes a key can name the file (a gist's `files`): renaming it writes another one.
  if (sawContent) {
    for (const rawKey of redactedKeys) {
      for (const cls of scrubFileText(rawKey).classes) contentFired.add(cls);
      contentLocations.push(...locateContent(null, rawKey));
    }
  }
  if (inexactNumber && (proseFired.size > 0 || uncommented !== body)) return "inexact-number";

  return {
    // Never rescan the serialized document: one match could span fields and drop them.
    body: JSON.stringify(rewritten),
    contentClasses: orderedClasses(contentFired),
    contentLocations,
    proseClasses: orderedClasses(proseFired),
    proseLocations,
    commented: uncommented !== body,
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
  io: GitHubCliScrubIo,
  record: RecordRewrite,
  refuse: (refusal: GitHubCliContentRefusal) => void,
  variableNames?: VariableNames,
): string {
  const equals = expression.indexOf("=");
  if (equals < 0) return expression;

  const key = expression.slice(0, equals);
  const value = expression.slice(equals + 1);
  // `gh api` nests `files[a.txt][content]`, so the last segment names the field.
  const isContent = CONTENT_FIELD_KEYS.has(/\[([^\]]*)\]$/.exec(key)?.[1] ?? key);

  if (typed && value.startsWith("@") && value.length > 1) {
    const filePath = value.slice(1);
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
    const rewritten = scrubTextFile(filePath, key, io, record, refuse, key === "value" ? variableNames : undefined);
    if (rewritten !== null) return `${key}=@${rewritten}`;
    return expression;
  }

  if (variableNames !== undefined && key === "value") refuseNamedValue(key, null, variableNames.unrenamed, value, refuse);
  const scrubbed = scrubGitHubEgressText(value);
  if (!scrubbed.redacted) return expression;
  if (isContent) {
    refuse({
      field: key,
      path: null,
      classes: scrubbed.classes,
      locations: locateContent(null, value),
    });
    return expression;
  }
  record({
    field: key,
    path: null,
    classes: scrubbed.classes,
    locations: locateContent(null, value),
  });
  return `${key}=${scrubbed.text}`;
}
