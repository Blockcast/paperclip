import { createHash } from "node:crypto";
import { COMMAND_EMPTY_KEY_JWE_RE } from "@paperclipai/adapter-utils";
import { redactCurrentUserText } from "../log-redaction.js";
import { sanitizeRecord } from "../redaction.js";
import { assignRecordKey } from "../record-keys.js";

export type FeedbackRedactionState = {
  redactedFields: Set<string>;
  truncatedFields: Set<string>;
  omittedFields: Set<string>;
  notes: Set<string>;
  counts: Map<string, number>;
};

type PatternReplacement = string | ((match: string, ...args: string[]) => string);

type RedactionPattern = {
  kind: string;
  regex: RegExp;
  replacement: PatternReplacement;
};

const SECRET_KEYS =
  "api[-_]?key|access[-_]?token|auth(?:_?token)?|authorization|bearer|secret|passwd|password|credential|jwt|private[-_]?key|cookie|connectionstring";
// The tail of an ANSI colour code (`\x1b[31m`): a key glued to it has no word boundary before it.
const ANSI_TAIL = String.raw`\[[0-9;:?]*[A-Za-z]`;
// Where a label may start: a word start, or right after a serialized escape such as `\n` or an ANSI code.
const LABEL_START = String.raw`(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4}|${ANSI_TAIL})`;
const DSN_SCHEME = String.raw`(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|kafka|nats|mssql):\/\/`;
// A connection string's user info may hold `,` or `;`, so a value takes it through the `@`. A quoted string or a
// `{...}` / `[...]` value that opens on a quote, brace or bracket (nested one level deeper, may span lines) is taken whole, so a space or comma inside it does not end the match.
const SECRET_ASSIGNMENT_RE = new RegExp(
  String.raw`${LABEL_START}(${SECRET_KEYS})\s*[:=]\s*((?:bearer\s+)*(?=[^\s,;])(?:"(?:[^"\\]|\\.){0,4096}"[^\s,;]*|\{(?=\s*(?:["']|\w+\s*:))(?:[^{}]|\{[^{}]*\}){0,4096}\}|\[(?=\s*(?:["'{\[\d]|\w+\s*[,\]]))(?:[^\[\]]|\[[^\[\]]*\]){0,4096}\]|(?:[^\s,;]*?${DSN_SCHEME}[^\s\/\\<>'"]*@)?[^\s,;]*))`,
  "gi",
);
const LABEL_RE = new RegExp(String.raw`${LABEL_START}(?:${SECRET_KEYS})\s*[:=]`, "i");
const OPEN_LABEL_RE = new RegExp(String.raw`${LABEL_START}(?:(?:${SECRET_KEYS})\s*[:=]|bearer)\s*$`, "i");
// An object's edge, a string with the colon that makes it a key, or a number.
const JSON_TOKEN_RE = /[{}]|("[^"\\]*(?:\\.[^"\\]*)*")(\s*:)?|-?\d[\d.eE+-]*/g;
// The letters of a serialized escape such as `\n`: a backslash not itself escaped comes right before.
const ESCAPE_LETTERS_RE = /(?<=(?<!\\)(?:\\\\)*\\)(?:[bfnrt]|u[0-9a-fA-F]{4})/y;
// Longer than any secret label with its `:` or `=`.
const MATCH_RESCAN = 32;

// A `kept` group marks text a rule consumes only so it is not scanned again. It is put back as it was.
const unlessKept = (replacement: string) => (match: string, kept?: string) =>
  kept === undefined ? replacement : match;

// Where a token or an email may start: after a serialized escape (`\n`, `\u000a`), not inside it, so the escape
// stays parseable (BLO-69438). Only an odd backslash run is an escape: in `\\nick` the `n` is a letter
// (BLO-70136). Case-sensitive: `\F` is a literal backslash (BLO-70127).
const RUN_START = String.raw`(?:\b(?<!(?<!\\)(?:\\\\)*\\(?=[nrtbf]|u[0-9a-fA-F]{4}))|(?<=(?<!\\)(?:\\\\)*\\(?:[nrtbf]|u[0-9a-fA-F]{4}))|(?<=${ANSI_TAIL}))`;

const FREE_TEXT_PATTERNS: RedactionPattern[] = [
  {
    kind: "pem_block",
    // With no end line the second branch takes the rest once, so later headers are not each scanned to
    // the end (BLO-66856).
    regex: /-----BEGIN [^-]+-----(?:[\s\S]+?-----END [^-]+-----|(?<kept>[\s\S]*$))/g,
    replacement: unlessKept("[REDACTED_PEM_BLOCK]"),
  },
  {
    kind: "secret_assignment",
    regex: SECRET_ASSIGNMENT_RE,
    replacement: (_match, key: string) => `${key}=[REDACTED]`,
  },
  {
    kind: "bearer_token",
    regex: /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
    replacement: "Bearer [REDACTED_TOKEN]",
  },
  {
    kind: "github_token",
    regex: /(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z])gh[pousr]_[A-Za-z0-9_]{20,}(?:\.[A-Za-z0-9_-]+)*\b/g,
    replacement: "[REDACTED_GITHUB_TOKEN]",
  },
  {
    kind: "provider_api_key",
    // GitLab PAT and Stripe/Groq-style keys, as COMMAND_PREFIXED_TOKEN_RE does for run logs.
    regex: /(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z])(?:glpat-[A-Za-z0-9_-]{16,}|[prs]k_live_[A-Za-z0-9]{16,}|gsk_[A-Za-z0-9]{16,})(?:\.[A-Za-z0-9_-]+)*/g,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    kind: "provider_api_key",
    regex: /(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z])sk-(?:ant-)?[A-Za-z0-9_-]{12,}(?:\.[A-Za-z0-9_-]+)*\b/g,
    replacement: "[REDACTED_API_KEY]",
  },
  { kind: "jwt", regex: COMMAND_EMPTY_KEY_JWE_RE, replacement: "[REDACTED_JWT]" },
  {
    kind: "jwt",
    // When no token starts a run, the second branch takes the whole run, so it is not retried from
    // every hyphen in it (BLO-66950). A run with no hyphen is only tried once. `email` does the same.
    regex: new RegExp(String.raw`${RUN_START}(?:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\b|[A-Za-z0-9_]*-[A-Za-z0-9_-]*(?<kept>))`, "g"),
    replacement: unlessKept("[REDACTED_JWT]"),
  },
  {
    kind: "dsn",
    regex: new RegExp(String.raw`(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4}|${ANSI_TAIL})${DSN_SCHEME}[^\s<>'")]+`, "gi"),
    replacement: "[REDACTED_CONNECTION_STRING]",
  },
  {
    kind: "email",
    regex: new RegExp(String.raw`${RUN_START}(?:[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b|[A-Za-z0-9_]*[.%+-][A-Za-z0-9._%+-]*(?<kept>))`, "g"),
    replacement: unlessKept("[REDACTED_EMAIL]"),
  },
  {
    kind: "phone",
    regex: /(?:(?<!\w)|(?<=\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z]))(?:\+?\d[\d ()-]{7,}\d)(?!\w)/g,
    replacement: "[REDACTED_PHONE]",
  },
];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function increment(state: FeedbackRedactionState, kind: string, count: number) {
  if (count <= 0) return;
  state.counts.set(kind, (state.counts.get(kind) ?? 0) + count);
}

function recordField(state: FeedbackRedactionState, fieldPath: string) {
  if (fieldPath.trim().length === 0) return;
  state.redactedFields.add(fieldPath);
}

export function createFeedbackRedactionState(): FeedbackRedactionState {
  return {
    redactedFields: new Set<string>(),
    truncatedFields: new Set<string>(),
    omittedFields: new Set<string>(),
    notes: new Set<string>(),
    counts: new Map<string, number>(),
  };
}

type Span = { kind: string; start: number; end: number; text: string };

function findSpans(input: string, patterns: RedactionPattern[]) {
  const spans: Span[] = [];
  for (const { kind, regex, replacement } of patterns) {
    regex.lastIndex = 0;
    for (let match = regex.exec(input); match; match = regex.exec(input)) {
      const end = match.index + match[0].length;
      // A `kept` match is text a rule only consumes so it is not scanned again.
      if (match.groups?.kept !== undefined) {
        regex.lastIndex = Math.max(match.index + 1, end);
        continue;
      }
      const text = typeof replacement === "string" ? replacement : replacement(match[0], ...match.slice(1));
      spans.push({ kind, start: match.index, end, text });
      // A rule can hide its own later match, as in `password: token: x`, so look again from near the end.
      regex.lastIndex = Math.max(match.index + 1, end - MATCH_RESCAN);
    }
  }
  return spans;
}

/** Joins overlapping spans. The sort is stable, so of two with one start the earlier one names the placeholder. */
function mergeSpans(spans: Span[]) {
  const merged: Span[] = [];
  for (const span of spans.sort((left, right) => left.start - right.start)) {
    const last = merged.at(-1);
    if (last && span.start < last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  return merged;
}

function replaceSpans(input: string, spans: Span[], replacement: (span: Span) => string) {
  let output = "";
  let copiedTo = 0;
  for (const span of spans) {
    output += input.slice(copiedTo, span.start) + replacement(span);
    copiedTo = span.end;
  }
  return output + input.slice(copiedTo);
}

// Every rule matches the same text and the union is masked, so no rule can hide another's match.
function applyPatterns(
  input: string,
  patterns: RedactionPattern[],
  state: FeedbackRedactionState,
  fieldPath: string,
) {
  const first = mergeSpans(findSpans(input, patterns));
  // A connection string runs on once a space or quote inside it is masked, so look again without those.
  const filled = replaceSpans(input, first, (span) => input.slice(span.start, span.end).replace(/[\s<>'")]/g, "~"));
  const spans = mergeSpans([...first, ...findSpans(filled, patterns)]);
  for (const span of spans) {
    recordField(state, fieldPath);
    increment(state, span.kind, 1);
    // A letter after a backslash may be an escape or part of the value, so a placeholder takes
    // both: that keeps no part of a value and leaves no lone backslash.
    ESCAPE_LETTERS_RE.lastIndex = span.start;
    if (span.text.startsWith("[") && ESCAPE_LETTERS_RE.test(input)) span.start -= 1;
  }
  return replaceSpans(input, spans, (span) => span.text);
}

type RedactedKeys = { names: Map<string, string>; suffixes: Map<string, number> };

/** Two keys that redact to one name stay apart; a key that is repeated in the input stays repeated. */
function redactJsonKey(key: string, { names, suffixes }: RedactedKeys, redact: (text: string) => string): string {
  const known = names.get(key);
  if (known !== undefined) return known;
  const name = redact(key);
  let unique = name;
  let suffix = suffixes.get(name) ?? 2;
  while (suffixes.has(unique)) unique = `${name}_${suffix++}`;
  suffixes.set(unique, 2).set(name, suffix);
  names.set(key, unique);
  return unique;
}

/** Returns null when `text` is not a JSON object or array. */
function redactJsonText(text: string, state: FeedbackRedactionState, fieldPath: string): string | null {
  if (!/^\s*[[{]/.test(text)) return null;
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  const redact = (value: string) => redactText(value, state, fieldPath);
  const objects: RedactedKeys[] = [];
  // Token by token: a parse would rewrite clean numbers and escapes, and hide all but the last of repeated keys.
  return text.replace(JSON_TOKEN_RE, (token: string, literal: string | undefined, colon = "") => {
    if (token === "{") objects.push({ names: new Map(), suffixes: new Map() });
    if (token === "}") objects.pop();
    if (token === "{" || token === "}") return token;
    let value = token;
    if (literal !== undefined) value = JSON.parse(literal);
    // An exponent hides the digits of a phone number, as in `4.155550123E9`.
    else if (/e/i.test(token)) value = String(Number(token));
    const redacted = colon ? redactJsonKey(value, objects.at(-1)!, redact) : redact(value);
    return redacted === value ? token : JSON.stringify(redacted) + colon;
  });
}

const MAX_EMBEDDED_MISSES = 100;

/** JSON objects and arrays inside a line that is not JSON, as [start, end) spans with the redacted text. */
function redactEmbeddedJson(line: string, state: FeedbackRedactionState, fieldPath: string): string | null {
  // shortcut: brackets are matched without regard to strings, so a bracket inside a string value leaves
  // that fragment to the plain rules; upgrade if such lines show up.
  const stack: number[] = [];
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "{" || c === "[") stack.push(i);
    else if (c === "}" || c === "]") {
      const start = stack.pop();
      if (start === undefined) continue;
      if (line[start] === (c === "}" ? "{" : "[")) pairs.push([start, i + 1]);
      else stack.length = 0;
    }
  }
  pairs.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const output: string[] = [];
  let copiedTo = 0;
  let labelledTo = 0;
  // Each failed attempt slices and parses up to the whole line; the cap keeps `[[[[x]]]]` linear.
  let misses = 0;
  for (const [start, end] of pairs) {
    if (start < Math.max(copiedTo, labelledTo)) continue;
    if (misses >= MAX_EMBEDDED_MISSES) break;
    // A label right before it, or before the word that it is glued to (`password=Ab[1]cd`), takes the fragment as
    // its value, so the parts inside are not looked at on their own.
    let word = start;
    while (word > copiedTo && !/[\s,;]/.test(line[word - 1]!)) word--;
    const labelled = LABEL_RE.test(line.slice(word, start)) || OPEN_LABEL_RE.test(line.slice(copiedTo, word));
    if (labelled) labelledTo = end;
    const json = labelled ? null : redactJsonText(line.slice(start, end), state, fieldPath);
    if (json === null) {
      misses++;
      continue;
    }
    output.push(applyPatterns(line.slice(copiedTo, start), FREE_TEXT_PATTERNS, state, fieldPath), json);
    copiedTo = end;
  }
  if (copiedTo === 0) return null;
  output.push(applyPatterns(line.slice(copiedTo), FREE_TEXT_PATTERNS, state, fieldPath));
  return output.join("");
}

// JSON is redacted value by value, so a match cannot take the closing quotes and braces with it.
function redactText(input: string, state: FeedbackRedactionState, fieldPath: string): string {
  // PEM blocks go first, over the whole text, because one can span several serialized lines.
  const text = applyPatterns(input, FREE_TEXT_PATTERNS.slice(0, 1), state, fieldPath);
  const document = redactJsonText(text, state, fieldPath);
  if (document !== null) return document;

  const output: string[] = [];
  let plain: string[] = [];
  const flush = () => {
    if (plain.length === 0) return;
    output.push(applyPatterns(plain.join("\n"), FREE_TEXT_PATTERNS, state, fieldPath));
    plain = [];
  };
  // A label at the end of a line takes its value from the next one, so those two stay together.
  let openLabel = false;
  for (const line of text.split("\n")) {
    const json = openLabel ? null : redactJsonText(line, state, fieldPath) ?? redactEmbeddedJson(line, state, fieldPath);
    if (line.trim()) openLabel = OPEN_LABEL_RE.test(line);
    if (json === null) {
      plain.push(line);
    } else {
      flush();
      output.push(json);
    }
  }
  flush();
  return output.join("\n");
}

export function sanitizeFeedbackText(
  input: string,
  state: FeedbackRedactionState,
  fieldPath: string,
  maxLength: number,
) {
  let output = redactCurrentUserText(input);
  if (output !== input) {
    recordField(state, fieldPath);
    increment(state, "current_user", 1);
  }

  output = redactText(output, state, fieldPath);

  if (output.length > maxLength) {
    output = `${output.slice(0, Math.max(0, maxLength - 1))}...`;
    state.truncatedFields.add(fieldPath);
  }

  return output;
}

export function sanitizeFeedbackValue(
  value: unknown,
  state: FeedbackRedactionState,
  fieldPath: string,
  maxStringLength: number,
): unknown {
  if (typeof value === "string") {
    return sanitizeFeedbackText(value, state, fieldPath, maxStringLength);
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) =>
      sanitizeFeedbackValue(entry, state, `${fieldPath}[${index}]`, maxStringLength));
  }
  if (!isPlainRecord(value)) {
    return value;
  }

  const structurallySanitized = sanitizeRecord(value);
  if (stableStringify(structurallySanitized) !== stableStringify(value)) {
    recordField(state, fieldPath);
    increment(state, "structured_secret", 1);
  }

  // `assignRecordKey` (PEN-4240). `sanitizeRecord` above drops a `__proto__` key at
  // every depth today, so this walk cannot receive one -- until PEN-3288 lands in
  // `redaction.ts`, at which point it would. Guarded now so that merge does not
  // silently re-open the defect here; pinned structurally in the PEN-4240 test.
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(structurallySanitized)) {
    assignRecordKey(output, key, sanitizeFeedbackValue(entry, state, `${fieldPath}.${key}`, maxStringLength));
  }
  return output;
}

export function finalizeFeedbackRedactionSummary(state: FeedbackRedactionState) {
  return {
    strategy: "deterministic_feedback_v2",
    redactedFields: Array.from(state.redactedFields).sort(),
    truncatedFields: Array.from(state.truncatedFields).sort(),
    omittedFields: Array.from(state.omittedFields).sort(),
    notes: Array.from(state.notes).sort(),
    counts: Object.fromEntries(Array.from(state.counts.entries()).sort(([left], [right]) => left.localeCompare(right))),
  } satisfies Record<string, unknown>;
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`);
  return `{${entries.join(",")}}`;
}

export function sha256Digest(value: unknown) {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}
