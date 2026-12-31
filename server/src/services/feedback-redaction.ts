import { createHash } from "node:crypto";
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

// A quoted value is taken whole; an unquoted one stops before a quote that closes a serialized string, so that
// quote stays, while a quote inside the value does not end it (BLO-69995). An opening quote followed by a newline, or
// by , } ] : and then text that continues serialized text (`,"`, `}` then `,`), is the closing quote of an empty
// value; `,hunter2` is masked. A value that itself looks like a continuation is left unmasked, the cost of
// never breaking the serialized text around it. A backtick opens a quoted value too (BLO-70078). An unclosed escaped quote stops at the next bare quote.
// shortcut: a doubly escaped inner quote (\\\") in serialized text still ends the value early.
// `Bearer <tok>` is left to bearer_token.
const SECRET_ASSIGNMENT_RE =
  /\b(api[-_]?key|access[-_]?token|auth(?:_?token)?|authorization|bearer|secret|passwd|password|credential|jwt|private[-_]?key|cookie|connectionstring)\s*[:=]\s*(?!bearer\s)(?:(\\*["'`])(?![,}\]:](?:[\s"'{\[\\\d,}\]-]|$)|[\r\n]|$)(?:(?:\\[^\r\n]|[^\r\n\\])*?\2|(?<=\\["'])[^\r\n"]*|[^\r\n]*)|\\*(?!\\)(?:["'](?=[^\s,;"'`}\]).:]))?(?:[^\s,;"']|["'](?=[^\s,;"'`}\]).:]))+)/gi;

// A `kept` group marks text a rule consumes only so it is not scanned again. It is put back as it was.
const unlessKept = (replacement: string) => (match: string, kept?: string) =>
  kept === undefined ? replacement : match;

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
    regex: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
    replacement: "[REDACTED_GITHUB_TOKEN]",
  },
  {
    kind: "provider_api_key",
    regex: /\bsk-(?:ant-)?[A-Za-z0-9_-]{12,}\b/g,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    kind: "jwt",
    // When no token starts a run, the second branch takes the whole run, so it is not retried from
    // every hyphen in it (BLO-66950). A run with no hyphen is only tried once. `email` does the same.
    // A run right after a serialized escape (`\n`) starts after the escape letter, so the escape stays parseable (BLO-69438).
    regex: /(?:\b(?<!\\(?=[nrtbf]))|(?<=\\[nrtbf]))(?:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?\b|[A-Za-z0-9_]*-[A-Za-z0-9_-]*(?<kept>))/g,
    replacement: unlessKept("[REDACTED_JWT]"),
  },
  {
    kind: "dsn",
    regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|kafka|nats|mssql):\/\/[^\s<>'")]+/gi,
    replacement: "[REDACTED_CONNECTION_STRING]",
  },
  {
    kind: "email",
    regex: /\b(?:[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b|[A-Z0-9_]*[.%+-][A-Z0-9._%+-]*(?<kept>))/gi,
    replacement: unlessKept("[REDACTED_EMAIL]"),
  },
  {
    kind: "phone",
    regex: /(?:(?<!\w)|(?<=\\[nrtbf]))(?:\+?\d[\d ()-]{7,}\d)(?!\w)/g,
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

function applyPattern(input: string, pattern: RedactionPattern) {
  const matches = Array.from(input.matchAll(pattern.regex)).filter(
    (match) => match.groups?.kept === undefined,
  ).length;
  if (matches === 0) {
    pattern.regex.lastIndex = 0;
    return { output: input, matches: 0 };
  }
  const output = input.replace(pattern.regex, pattern.replacement as never);
  pattern.regex.lastIndex = 0;
  return { output, matches };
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

  for (const pattern of FREE_TEXT_PATTERNS) {
    const result = applyPattern(output, pattern);
    if (result.matches > 0) {
      output = result.output;
      recordField(state, fieldPath);
      increment(state, pattern.kind, result.matches);
    }
  }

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
