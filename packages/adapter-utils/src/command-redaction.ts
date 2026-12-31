export const REDACTED_COMMAND_TEXT_VALUE = "***REDACTED***";

// A run of name characters that holds a secret word. The lookahead finds the word once and the run is
// then taken whole, so a run of many words or hyphens is not rescanned (BLO-66856). Both rules below
// start it only once per run, for the same reason.
const SECRET_NAME_PATTERN =
  String.raw`(?=[A-Za-z0-9_-]*?(?:api[-_]?key|(?:access[-_]?|auth[-_]?)?token|token|authorization|bearer|secret|passwd|password|credential|jwt|private[-_]?key|cookie|connectionstring))[A-Za-z0-9_-]+`;

// An unquoted value stops at a private-key header, which COMMAND_PEM_PRIVATE_KEY_RE must see whole.
// Not `(?:(?!header)char)+`: a group repeated per character overflows the regex stack on a long value.
const KEY_HEADER = "-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----";
const VALUE_CHAR = String.raw`[^\s"'` + "`" + "]";
// How a quoted value opens in serialized or repr'd text. An odd run of up to 63 backslashes always
// escapes the quote. An even or longer run may not, so a delimiter after the quote means it closed a string.
const ESCAPED_OPENER = String.raw`(?:\\\\){0,31}\\["']|(?:(?:\\\\){1,31}|\\{64,})["'](?![\s,\]}:])`;
// Fails an escaped-quoted value that is really a second secret name whose own value opens on an
// escaped quote: only the escaped rules can mask that one, and they need its name.
const NOT_A_NEXT_SECRET =
  String.raw`(?!\\+["'](?:-{1,2}${SECRET_NAME_PATTERN}\s+|${SECRET_NAME_PATTERN}\s*=\s*)\\+["']\\*[^\s"'\\,\]}:` + "`])";
const UNQUOTED_VALUE = `(?!${KEY_HEADER})(?:${VALUE_CHAR}+?(?=${KEY_HEADER})|${VALUE_CHAR}+)`;

// The env name starts only where a run of name characters does, so each run is scanned once.
const secretNameRules = (value: string, quoteSlashes: string) => ({
  // The second group stops at the run's first hyphen that can open an option; a lookahead is not retried.
  cli: new RegExp(
    String.raw`((?:(?<![A-Za-z0-9_-])|(?<=\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z]))(?=([A-Za-z0-9_-]*?(?:\B|(?<=\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z]))-))\2${SECRET_NAME_PATTERN}(?:\s+|=)(["']?))${value}(\3)`,
    "gi",
  ),
  env: new RegExp(
    String.raw`((?<![A-Za-z0-9_-])${SECRET_NAME_PATTERN}\s*=\s*)(?:(${quoteSlashes}["'])([^"'` + "`" + String.raw`\r\n]*)\2|(${value}))`,
    "gi",
  ),
  bearer: new RegExp(String.raw`((?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z])Authorization\s*:\s*Bearer\s+)${value}`, "gi"),
});
const QUOTED_RULES = {
  // A value in plain quotes holds anything but its own quote, up to the closing quote or the end of the
  // line, so a space, the other quote or a chunk cut inside the value is all masked. One class per quote:
  // a group repeated per character would overflow the regex stack on a long value.
  cliq: new RegExp(
    String.raw`((?:(?<![A-Za-z0-9_-])|(?<=\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z]))(?=([A-Za-z0-9_-]*?(?:\B|(?<=\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z]))-))\2${SECRET_NAME_PATTERN}(?:\s+|=))(?:"([^"\r\n]+)|'([^'\r\n]+))`,
    "gi",
  ),
  envq: new RegExp(
    String.raw`((?<![A-Za-z0-9_-])${SECRET_NAME_PATTERN}\s*=\s*)(?:"([^"\r\n]+)|'([^'\r\n]+))`,
    "gi",
  ),
};
// Both sets are needed: an escaped-opener value can swallow the next name, which the plain set still sees.
const PLAIN_RULES = secretNameRules(UNQUOTED_VALUE, "");
const ESCAPED_RULES = secretNameRules(
  `${NOT_A_NEXT_SECRET}(?:${ESCAPED_OPENER})?${UNQUOTED_VALUE}`,
  String.raw`\\{0,63}`,
);

// Takes spans sorted by start, in one pass: a long line can hold many values.
function replaceSpans(text: string, spans: [number, number][], mask: (length: number) => string) {
  let output = "";
  let done = 0;
  for (const [start, end] of spans) {
    if (start >= done) output += text.slice(done, start) + mask(end - start);
    done = Math.max(done, end);
  }
  return output + text.slice(done);
}

// Each rule set is scanned twice and the union of their values is masked: once on the original text, so
// no rule can remove a name another rule needs, and once with earlier rules' values overwritten by `*`
// (same length, as the old sequential pass saw them), so a value that is itself a secret name does not
// hide the next name from the later rules. Values hold no quote, so masking them cannot close a string.
const JSON_STRUCTURE = /^[\s,:[\]{}]*$/;
// The quotes that close a string: every second one of its kind on a line, the kind being the quote and an odd
// run of backslashes before it (an even run is escaped backslashes before a plain quote). An odd count holds a
// stray quote, so no pair of that kind on the line is sure, and the value is masked.
// shortcut: two stray quotes on a line still turn the pairs around; it only decides about JSON signs, so no
// real secret hangs on it. Read the JSON properly if the signs ever matter.
function closingQuotes(text: string) {
  const closing = new Set<number>();
  let lineStart = 0;
  for (const line of text.split("\n")) {
    const quotes = new Map<string, number[]>();
    for (const { 0: quote, index } of line.matchAll(/(?<!\\)\\*["']/g)) {
      const kind = quote.length % 2 ? quote.slice(-1) : quote;
      const places = quotes.get(kind) ?? [];
      quotes.set(kind, places);
      places.push(lineStart + index + quote.length - 1);
    }
    for (const places of quotes.values()) {
      if (places.length % 2 === 0) places.forEach((place, i) => i % 2 && closing.add(place));
    }
    lineStart += line.length + 1;
  }
  return closing;
}
function maskNamedValues(text: string, redactedValue: string) {
  const spans: [number, number][] = [];
  let closing: Set<number> | undefined;
  // Backslashes around an unquoted value escape the quotes there, so they stay.
  const add = (start: number, value: string): [number, number] | undefined => {
    const open = /^\\+["']/.exec(value)?.[0] ?? "";
    let end = value.length;
    while (end > open.length && value[end - 1] === "\\") end--;
    if (end <= open.length) return undefined;
    const span: [number, number] = [start + open.length, start + end];
    // JSON after the closing quote of a string that ends in the name: no value, and masking it eats the comma.
    // After an opening quote the same signs are a secret.
    if (JSON_STRUCTURE.test(text.slice(...span)) && (closing ??= closingQuotes(text)).has(span[0] - 1)) return undefined;
    spans.push(span);
    return span;
  };
  // Without an escaped quote the two sets match the same text.
  for (const rules of /\\["']/.test(text) ? [PLAIN_RULES, ESCAPED_RULES] : [PLAIN_RULES]) {
    for (const sequential of [false, true]) {
      let scan = text;
      for (const rule of ["bearer", "cli", "env", "cliq", "envq"] as const) {
        // They read no escaped quote, so the second set would only repeat the first.
        if (rules === ESCAPED_RULES && (rule === "cliq" || rule === "envq")) continue;
        const found: [number, number][] = [];
        for (const match of scan.matchAll(rule === "cliq" || rule === "envq" ? QUOTED_RULES[rule] : rules[rule])) {
          let start: number;
          let value: string;
          if (rule === "bearer") {
            start = match.index + match[1].length;
            value = match[0].slice(match[1].length);
          } else if (rule === "cli") {
            start = match.index + match[1].length;
            value = match[0].slice(match[1].length, match[0].length - match[4].length);
          } else if (rule === "cliq" || rule === "envq") {
            // The opening quote follows the prefix; the value is whichever quote's group matched.
            start = match.index + match[1].length + 1;
            value = rule === "cliq" ? (match[3] ?? match[4]) : (match[2] ?? match[3]);
          } else {
            // Group 2 is the opening quote of a quoted value (group 3); group 4 is an unquoted one.
            start = match.index + match[1].length + (match[2]?.length ?? 0);
            value = match[3] ?? match[4];
          }
          const span = add(start, value);
          if (span) found.push(span);
        }
        if (sequential) scan = replaceSpans(scan, found, (length) => "*".repeat(length));
      }
    }
  }
  return replaceSpans(text, spans.sort((a, b) => a[0] - b[0]), () => redactedValue);
}

/**
 * PEN-3139: vendor credential shapes matched by *value*, with no secret-shaped
 * key, flag or `Authorization:` header beside them.
 *
 * Every other pattern in this file is *name*-anchored — it needs a
 * `SECRET_KEY=`, a `--secret-flag`, or a `"secret_field":` to fire. Free text
 * carries none of those: a run-log chunk is a tool-result summary, and the
 * credential sits bare in prose. This list is the only thing that can catch it,
 * and it was the shortest of the three credential-shape lists this repo owns
 * (`KNOWN_SECRET_PREFIX_RE` in `server/src/redaction.ts` and
 * `CREDENTIAL_VALUE_RES` in `@paperclipai/shared` are both longer), so five
 * major vendor formats reached the run-log store in the clear.
 *
 * Parity with `CREDENTIAL_VALUE_RES` is enforced by a test, not by convention —
 * see `server/src/__tests__/pen3139-transcript-credential-shapes.test.ts`. Add a
 * shape there and here together.
 *
 * Deliberately NOT covered here: the generic high-entropy heuristic that
 * `isPlausiblySensitiveEnvValue` applies to env *values*. On a bounded value it
 * is safe; over free text it blanks commit SHAs, UUIDs, and base64 evidence —
 * the exact over-redaction the #943 review removed from `redaction.ts`. Named
 * shapes only. This is defence in depth, not a boundary: it cannot be complete
 * over unstructured text, so nothing may rely on it to decide who reads a
 * transcript.
 */
const COMMAND_OPENAI_KEY_RE = /(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z])sk-[A-Za-z0-9_-]{12,}\b/g;
// SELF-SUFFICIENT (BLO-29553). The `(?:\.…)*` tail means this rule consumes a
// whole composite `ghs_<seg>.<b64>.<b64>` on its own, without depending on
// COMMAND_JWT_RE to cover the dotted remainder. That dependency was the leak:
// JWT requires every segment to be >=8 chars, so a composite with a short
// middle segment, or a 2-segment composite, has no JWT match at all and the
// tail went out in the clear. The tail class admits `-` because base64url
// payloads do; the prefix class does not, matching GitHub's own token alphabet.
//
// "Self-sufficient" is CONDITIONAL, not unconditional: it holds only while the
// token body stays inside `[A-Za-z0-9_]`. If GitHub ever issues a `gh*_` token
// containing a character outside that class (a `-`, or a second `.`), the
// `{20,}` run stops early and the damage depends on WHERE that character falls.
// At or after the 20th body character, this rule reverts to matching a PREFIX
// of the value, and the 2-of-3-segment leak this fix closed is back — a prefix
// replacement inserts `*` and destroys the structure the later rules match on.
// INSIDE the first 20 body characters it is strictly worse: `{20,}` fails
// outright, this rule matches NOTHING, and the `gh*_` head goes out in the clear
// alongside the whole tail. Measured — nothing in the chain redacts
// `ghs_NOTAREAL-TOKEN0123456789abcdef.ab.<sig>`, because JWT cannot cover it
// either (its `ab` segment is under 8 chars).
// Widen the body class in step with any such change, and re-run
// blo29553-composite-token-redaction.test.ts.
const COMMAND_GITHUB_TOKEN_RE = /(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z])gh[pousr]_[A-Za-z0-9_]{20,}(?:\.[A-Za-z0-9_-]+)*\b/g;
/**
 * Fine-grained PAT. Deliberately its own rule rather than widening the class in
 * COMMAND_GITHUB_TOKEN_RE: that pattern is `gh[pousr]_`, and `github_pat_` has
 * `i` in the third position, so it matches nothing there and the prefix went out
 * in the clear (BLO-29553). Same self-sufficient tail, same conditional caveat.
 *
 * Landed ahead of this change by PEN-3139 (#1736), which copied it from the
 * BLO-29553 branch; the two are byte-identical here.
 */
const COMMAND_GITHUB_FINE_GRAINED_PAT_RE = /(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z])github_pat_[A-Za-z0-9_]{20,}(?:\.[A-Za-z0-9_-]+)*\b/g;
/**
 * `AKIA` (long-lived) and `ASIA` (STS session) are the two AWS prefixes that
 * denote an *access key ID*. The other `A…A` prefixes (`AIDA`, `AROA`, …) are
 * unique IDs for users and roles — identifiers, not credentials — and blanking
 * them would be the benign-identifier over-redaction this file warns about.
 */
const COMMAND_AWS_ACCESS_KEY_ID_RE = /(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z])(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const COMMAND_GOOGLE_API_KEY_RE = /(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z])AIza[0-9A-Za-z_-]{20,}/g;
const COMMAND_SLACK_TOKEN_RE = /(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z])xox[baprs]-[A-Za-z0-9-]{10,}/g;
// GitLab PAT and Stripe/Groq-style keys; AFTER the PEM rule, because the dash in this class could eat a glued BEGIN line.
const COMMAND_PREFIXED_TOKEN_RE = /(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z])(?:glpat-[A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]+)*|(?:[prs]k_live_|gsk_)[A-Za-z0-9]{16,}(?:\.[A-Za-z0-9_-]+)*)/g;
/**
 * Matches the header, the base64 body, and the footer when one is present.
 *
 * The footer is optional on purpose: run-log chunks are truncated
 * (`compactRunLogChunk`), so a key body can be split mid-block, and a pattern
 * requiring `-----END` would pass the leading half of the key straight through.
 *
 * Body segments tolerate literal `\n` / `\r` escapes because a PEM block
 * reaching a log inside a JSON tool result arrives escaped rather than as real
 * newlines, once per level of nesting. A chunk may also be cut inside an escape.
 *
 * Two branches, tried in order, because "footer present" and "footer absent"
 * want opposite things:
 *
 * 1. Footer present: consume everything between the markers. Whatever the body
 *    is wrapped at, all of it goes. The lazy quantifier is bounded by the
 *    required `-----END` literal, so it cannot run past the block it belongs to.
 * 2. Footer absent (truncated mid-block): fall back to walking 16+ base64
 *    segments, so the scan stops at ordinary prose instead of swallowing it —
 *    plus up to three shorter trailing pieces (short line, checksum, partial
 *    `-----END`), only at end of chunk, before a truncation marker or dotted
 *    suffix, or before closing punctuation (a cut key inside an unparsed JSON
 *    line or a code fence).
 *
 * Branch 1 exists because requiring 16+ chars of *every* segment left the final
 * line of a real key in the clear: PEM bodies wrap at 64 characters, so the last
 * line is a short remainder for all but exact multiples, and that line plus the
 * footer survived redaction. The 16+ floor is still right mid-chunk in branch 2,
 * where there is no footer to bound the scan — it is only wrong when applied to
 * a block whose end is already known, or to the final fragment of a cut key.
 *
 * The anchored pieces do mean short ordinary words ahead of that anchor, after a
 * PEM header, are redacted too. That is deliberate: over-redacting
 * <=45 characters of prose inside a chunk already carrying a private-key header
 * is strictly preferable to emitting that many characters of real key material.
 *
 * Groups repeat per backslash or per line, never per character, or a long value overflows the regex stack.
 * shortcut: a multi-megabyte key body (or millions of escaped newlines) still overflows; no real key is that big.
 *
 * A dotted remainder attached where the walk ends goes too: the walk may have taken a token's first
 * segment, which hides the rest from COMMAND_JWT_RE. It stops before a run of five dashes, which may open the next BEGIN. A line prefix is fewer dashes or one of `> # | $ *`, `// `, or a line number (`12:`, `cat -n` tab, real or escaped), so a bullet like `- ok` ending the text is masked as well.
 * Only a glued `+` (diff-added) is a body character; `+ ` and `+>` prefixes are not covered, as on master (a `+` prefix class made the walk super-linear).
 * shortcut: context lines like `12-AAAA`, `12 | AAAA` and `;`/`%` comments are not prefixes; add them if seen.
 *
 * A header that starts a real line owns the whole line, backslashes included. Otherwise:
 * a header value ends at a repeatedly escaped newline only when a blank line, another header or a
 * closing quote follows, since the same characters also spell a literal backslash-n inside the value.
 *
 * A BEGIN may share some or all of its dashes with the END of the block before
 * it, which that END's match has already consumed, hence the lookbehind.
 */
// Branch 2 is reached through the capture, which takes the rest of the text once no footer follows,
// so later headers are not each scanned to the end.
const COMMAND_PEM_PRIVATE_KEY_RE =
  /(?:-----|(?<=PRIVATE KEY(?: BLOCK)?-----)-{0,4})BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----|([\s\S]*$))/g;
// Branch 2, run over that rest. `^` admits its first header, whose shared dashes are out of view.
const COMMAND_PEM_CUT_KEY_RE =
  /(?:^-{0,4}|-----|(?<=PRIVATE KEY(?: BLOCK)?-----)-{0,4})BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----(?:(?=\s|\\+[rn])\s*(?:\\+[rn]\s*)*(?:Version|Comment|MessageID|Hash|Charset|Proc-Type|DEK-Info):(?:(?<=\n[ \t]*[A-Za-z-]+:)[^\r\n]*(?![^\r\n])|[^\r\n\\]*(?:(?:\\+(?![rn\\])|\\{2,}[rn](?!\s*(?:\\+[rn]|(?:Version|Comment|MessageID|Hash|Charset|Proc-Type|DEK-Info):|")))[^\r\n\\]*)*))*(?:(?:(?!-----)(?:[->#|$*]|(?<=^|[^A-Za-z0-9+/=]|\\[rn])(?:\/\/(?=[ \t])|\d{1,6}(?::|\t|\\+t)))[ \t]*)*[A-Za-z0-9+/=]{16,})?(?:(?:(?=\s|\\+[rn])\s*(?:\\+[rn]\s*)*(?:(?!-----)(?:[->#|$*]|(?<=^|[^A-Za-z0-9+/=]|\\[rn])(?:\/\/(?=[ \t])|\d{1,6}(?::|\t|\\+t)))[ \t]*)*|(?:(?!-----)(?:[->#|$*]|(?<=^|[^A-Za-z0-9+/=]|\\[rn])(?:\/\/(?=[ \t])|\d{1,6}(?::|\t|\\+t)))[ \t]*)+)[A-Za-z0-9+/=]{16,})*(?:(?:(?:(?=\s|\\+[rn])\s*(?:\\+[rn]\s*)*(?:(?:(?!-----)(?:[->#|$*]|(?<=^|[^A-Za-z0-9+/=]|\\[rn])(?:\/\/(?=[ \t])|\d{1,6}(?::|\t|\\+t)))[ \t]*)+(?!\/\/[ \t]|\d{1,6}(?::|\t|\\+t))[A-Za-z0-9+/=]{1,15}|(?!\/\/[ \t]|\d{1,6}(?::|\t|\\+t))[A-Za-z0-9+/=]{1,15}|-{1,5}(?:E(?:N(?:D(?: [A-Z0-9]+)* ?-{0,5})?)?)?))|(?:(?!-----)(?:[->#|$*]|(?<=^|[^A-Za-z0-9+/=]|\\[rn])(?:\/\/(?=[ \t])|\d{1,6}(?::|\t|\\+t)))[ \t]*)+(?!\/\/[ \t]|\d{1,6}(?::|\t|\\+t))[A-Za-z0-9+/=]{1,15}){1,3}(?:\s*(?:\\+[rn]\s*)*\\*$|(?=\s*(?:\\+[rn]\s*)*\\*(?:["'\x60}\])<>\[(…]|\.{3}))|(?=\.[A-Za-z0-9_-])))?(?:(?![A-Za-z0-9_-]*-----)[A-Za-z0-9_-]*\.[A-Za-z0-9_.-]*?(?=-----|[^A-Za-z0-9_.-]|$))?/g;
// The tail repetition is unbounded (`*`, not `?`). A 4-segment cap made JWT
// greedily consume the leftmost four segments of a longer dotted run and strand
// whatever followed, which in a run containing a token is a surviving token
// segment (BLO-29553).
//
// It starts once per run of name characters (hyphens before the first letter are kept), and has no
// closing `\b`: backtracking for one made a dotted run of hyphen-ended segments quadratic (BLO-66856).
const COMMAND_JWT_RE =
  /(?:(?<![A-Za-z0-9_-]|\\(?=[bfnrt]|u[0-9a-fA-F]{4}))(-*)\b|(?<=\\[bfnrt]|\\u[0-9a-fA-F]{4}|\[[0-9;:?]*[A-Za-z]))[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,})*/g;
// A JWE with an empty encrypted key (`header..iv.ciphertext.tag`), plus any dotted segments before it,
// which JWT could no longer match once this rule took the rest. The lookbehind keeps it linear.
const COMMAND_EMPTY_KEY_JWE_RE =
  /(?<![A-Za-z0-9_.-])(?:[A-Za-z0-9_-]*\.)*?[A-Za-z0-9_-]{8,}\.\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{22,}(?:\.+[A-Za-z0-9_-]+)*/g;
export { COMMAND_EMPTY_KEY_JWE_RE };
const COMMAND_SECRET_HINTS = [
  "api",
  "key",
  "token",
  "auth",
  "bearer",
  "secret",
  "pass",
  "credential",
  "jwt",
  "private",
  "cookie",
  "connectionstring",
  "sk-",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  // PEN-3139: without these the value-shaped patterns above never run on a
  // chunk that carries a bare credential and no other secret-ish word. The
  // `command.includes(".")` fallback below rescues most real text, but not all
  // of it — a periodless tool-result line is exactly the carrier that leaked.
  // Hints only admit text to the matchers; they never redact on their own, so
  // a loose hint costs a regex pass, not a false positive.
  "akia",
  "asia",
  "aiza",
  "xox",
  "github_pat_",
  "glpat-",
  "sk_live_",
  "pk_live_",
  "rk_live_",
  "gsk_",
] as const;

function maybeContainsSecretText(command: string) {
  const lower = command.toLowerCase();
  return COMMAND_SECRET_HINTS.some((hint) => lower.includes(hint)) || command.includes(".");
}

export function redactCommandText(command: string, redactedValue = REDACTED_COMMAND_TEXT_VALUE): string {
  if (!maybeContainsSecretText(command)) return command;
  return maskNamedValues(command, redactedValue)
    // ORDERING INVARIANT (BLO-29553) — self-sufficient prefix-anchored rules,
    // then JWT, then prefix rules that cover no dotted tail. `redactedValue`
    // contains `*`, which is outside `[A-Za-z0-9_-]`, so any replacement made
    // here can destroy a LATER rule's match. The three rules above each consume
    // their whole value, so they are safe in any order; the value-shape rules
    // below are not.
    //
    // The token `gh auth status` emits is a composite — `ghs_<seg>.<b64>.<b64>`.
    // Originally the prefix rules ran first and replaced only the `ghs_` head,
    // breaking the three-segment structure COMMAND_JWT_RE needed; payload and
    // signature persisted verbatim (2 of 3 segments surviving). Putting JWT
    // first fixed that case and opened two others, because JWT is shape-only: it
    // requires every segment to be >=8 chars and so stops mid-composite on a
    // short segment, and it cannot start on a 2-segment composite at all — in
    // both cases it strands the tail. Only a rule that knows where the token
    // begins AND carries its own dotted tail can own the whole run, which is why
    // the two GitHub rules are self-sufficient and sit ahead of JWT.
    //
    // COMMAND_OPENAI_KEY_RE stays LAST precisely because it is prefix-anchored
    // and NOT self-sufficient: ahead of JWT it would reintroduce the original
    // bug on a dotted value. `sk-` keys are not dotted, so it strands nothing.
    //
    // FOUR of the five PEN-3139 rules keep their relative position — AWS,
    // Google, Slack and PEM, before JWT and after the GitHub rules — exactly as
    // #1736 asked for on conflict. The fifth it shipped,
    // COMMAND_GITHUB_FINE_GRAINED_PAT_RE, moves up to sit beside
    // COMMAND_GITHUB_TOKEN_RE and is covered by "the two GitHub rules" above:
    // it is prefix-anchored and self-sufficient, and the two never compete for
    // the same run, because `gh[pousr]_` cannot match a prefix of `github_pat_`
    // (`i` is not in `[pousr]`), so their order relative to each other is free.
    // The four are self-sufficient too: the value each matches carries no dotted
    // tail (AWS, Google and Slack keys are undotted; a PEM body is base64, which
    // excludes `.`), so none strands a remainder for JWT and none is stranded by
    // it — which is why their order among themselves is free as well. The only
    // load-bearing positions are the two GitHub rules,
    // COMMAND_PREFIXED_TOKEN_RE (dotted tail, BLO-67685) and
    // COMMAND_EMPTY_KEY_JWE_RE AHEAD of JWT, and COMMAND_OPENAI_KEY_RE AFTER it;
    // all are pinned executably by the suites.
    //
    // Measured over the enumerated composite family (2-6 segments x short middle
    // segment x 0-2 context segments each side, 90 cases): this order leaves 0
    // surviving token segments; JWT first leaves 3. Do not reorder these without
    // re-running blo29553-composite-token-redaction.test.ts, which asserts the
    // invariant executably — a deliberately wrong order must leak.
    .replace(COMMAND_GITHUB_FINE_GRAINED_PAT_RE, redactedValue)
    .replace(COMMAND_GITHUB_TOKEN_RE, redactedValue)
    .replace(COMMAND_AWS_ACCESS_KEY_ID_RE, redactedValue)
    .replace(COMMAND_GOOGLE_API_KEY_RE, redactedValue)
    .replace(COMMAND_SLACK_TOKEN_RE, redactedValue)
    .replace(COMMAND_PEM_PRIVATE_KEY_RE, (block, rest?: string) =>
      rest === undefined ? redactedValue : block.replace(COMMAND_PEM_CUT_KEY_RE, redactedValue),
    )
    .replace(COMMAND_PREFIXED_TOKEN_RE, redactedValue)
    // Ahead of JWT, which would take `iv.ciphertext.tag` and strand the header.
    // In serialized JSON the match can start on the letter of an escape such as `\n`; keep the escape.
    .replace(COMMAND_EMPTY_KEY_JWE_RE, (match, offset: number, input: string) => {
      const escape = input[offset - 1] === "\\" ? /^(?:[bfnrt]|u[0-9a-fA-F]{4})/.exec(match)?.[0] : "";
      return (escape ?? "") + redactedValue;
    })
    .replace(COMMAND_JWT_RE, `$1${redactedValue}`)
    .replace(COMMAND_OPENAI_KEY_RE, redactedValue);
}
