/**
 * Shared parsing for Ally's consolidated PR-review output.
 *
 * The webhook uses these predicates to route actionable review feedback, and
 * the comment-review gate uses the same parsing to publish a merge-visible
 * status. Keeping the detection in one dependency-free module avoids subtle
 * differences in which comments wake an author versus block a PR.
 *
 * The distinction between *emitted* review structure and *quoted* text is
 * load-bearing because the only identity check upstream is the author login,
 * and every agent in the fleet comments as that same App
 * (`allyblockcast[bot]`). So an agent quoting a review it is replying to was
 * previously indistinguishable from Ally emitting that review: the quote set
 * the merge-visible status, in either direction.
 *
 * The invariant is *not* that every predicate ignores quoted text, and it is
 * not unconditional. It is directional, and it holds only *once a review has
 * been recognised*:
 *
 *   Quoted text may never *reduce* what the gate blocks on; only emitted text
 *   may retire a finding.
 *
 * That asymmetry decides which side each predicate reads, and the three groups
 * are not interchangeable:
 *
 *   - Retiring (extractAllyPriorFindingDispositions) reads only emitted text.
 *     A quote that reached it would clear a live finding.
 *   - Detecting and enumerating findings (hasActionablePrReviewFeedback,
 *     extractAllyReportedFindingRefs) read emitted *and* raw text and keep
 *     whichever blocks more. Ignoring quotes there would fail open, because an
 *     unbalanced fence blanks the rest of the body and would drop the findings
 *     after it.
 *   - Deciding whether a review exists at all (hasAllyConsolidatedReviewHeading,
 *     extractAllyReviewedHeadSha) reads only emitted text — and here blanking
 *     fails *open*, not closed. A review whose heading or attestation is
 *     swallowed attests no head, so it is never an attesting comment and its
 *     findings are never tracked: the gate reaches not_evaluated instead of
 *     blocking, even though the body still reads as actionable.
 *
 * So for the first two groups quoted text costs at most a false red, which is
 * visible and recoverable. For the third it can cost a false green. That
 * direction is accepted rather than closed, for two reasons: Ally's template
 * puts the heading and `Reviewed head:` in the opening lines with nothing
 * fenceable above them, so reaching it needs Ally to emit a malformed body;
 * and the resulting state is the already-known fail-open that
 * commentReviewGateVerdictIsMisreadable (pr-comment-review-gate.ts) reports
 * under BLO-29711, not a novel silent green. A discriminator does exist — an
 * emitted heading with no emitted attestation but exactly one raw attestation
 * separates a malformed genuine review from a fenced paste, which blanks both
 * lines together — but it is subtle enough to become its own footgun, so it is
 * deliberately not used.
 *
 * The rule for a predicate added later: emitted-only is the safe default for
 * anything that retires or dispositions, and the *wrong* default for anything
 * that decides whether a review is recognised at all.
 */

// A fenced span is quoted content, not emitted structure. Blank the lines
// rather than deleting them so line geometry is preserved exactly: every
// pattern below is line-anchored, and hasNonNegatedMatch's lookback walks
// back to the previous newline, so collapsing lines here would silently
// re-point those anchors at unrelated text.
// The info string is `[^\n]*`, never `.`: JS's `.` excludes `\r`, U+2028 and
// U+2029 as well as `\n`, while Python's -- and CommonMark's line definition --
// exclude only `\n`. So a fence opener whose info string carries U+2028 opened a
// fence for the sweep and opened nothing here, and the sweep then read a head as
// reviewed while this gate reddened it over a bucket the sweep could not see:
// the same deadlock as the `m` flag above, re-entered through the character
// class. `\r` is normalised away at entry by reviewBody, and these patterns run
// per line after a split on `\n`, so the class can never actually meet a `\n` --
// it is spelled this way to match Python exactly rather than approximately.
const FENCE_DELIMITER_PATTERN = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;
const FENCE_CLOSE_PATTERN = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

// `keepUnterminated` leaves a fence that never closes as emitted text. Only the
// fail-closed cross-checks in parseAllyVerdictBlock read that way: a closed
// fence is a deliberate quote, but an unterminated one is not evidence of
// quoting, and blanking it hid the counted bucket below it from the check that
// stands between that bucket and a block stating fewer (Ally, #1721 at
// 5f4d5302, Important 1). Restored verbatim, so a fence nested inside the
// unterminated span reads as text too.
function withoutFencedCodeBlocks(body: string, keepUnterminated = false): string {
  if (!body.includes("```") && !body.includes("~~~")) return body;
  const lines = body.split("\n");
  let openedAt = -1;
  let open: { char: string; length: number } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (open) {
      const close = FENCE_CLOSE_PATTERN.exec(line);
      const closes = close && close[1]![0] === open.char && close[1]!.length >= open.length;
      lines[i] = "";
      if (closes) open = null;
      continue;
    }
    const fence = FENCE_DELIMITER_PATTERN.exec(line);
    // Per CommonMark a backtick fence's info string may not itself contain a
    // backtick. Honoring that keeps an inline span from opening a phantom
    // fence that would blank the rest of a genuine review.
    if (fence && !(fence[1]![0] === "`" && fence[2]!.includes("`"))) {
      open = { char: fence[1]![0]!, length: fence[1]!.length };
      openedAt = i;
      lines[i] = "";
    }
  }
  // An unclosed fence blanks to end of body, matching how GitHub renders it.
  if (open && keepUnterminated) {
    return [...lines.slice(0, openedAt), ...body.split("\n").slice(openedAt)].join("\n");
  }
  return lines.join("\n");
}

/**
 * The review body with every line ending normalized to `\n`, or null for a
 * non-string. The single entry point for every reader in this module.
 *
 * GitHub stores whatever line endings the client sent, and the readers do not
 * agree on what `\r` is: JS `.` excludes it while Python's matches it, and JS
 * `$` under `m` stops before it while the gate's `(?=\n|$)` does not. On a CRLF
 * body that split one review into three verdicts (gate unreadable, auditor
 * null, sweep the head) and made fence-stripping a no-op here (Ally, #1721 at
 * 5f4d5302, Critical 3). Normalizing once, in all three readers, makes the
 * line the same thing to every pattern.
 */
function reviewBody(body: string | null | undefined): string | null {
  return typeof body === "string" ? body.replace(/\r\n?/g, "\n") : null;
}

/** Review text with quoted (fenced) spans removed, or null for a non-string. */
export function emittedReviewText(body: string | null | undefined): string | null {
  const raw = reviewBody(body);
  return raw === null ? null : withoutFencedCodeBlocks(raw);
}

// CommonMark starts an indented code block at four columns, and a tab always
// advances to the next multiple of four — so a tab anywhere in the leading run
// reaches column four regardless of how few spaces precede it. Both shapes are
// rejected by one lookahead, shared by every line-anchored pattern below,
// because two of them disagreeing about what counts as code is exactly how a
// 4-space paste attested a head while not registering as a review at all. The
// bound is a lookahead rather than a counted run because the emphasis and
// spacing that follow would otherwise absorb the fourth space and re-open the
// hole.
// Line anchors here are spelled `(?:^|\n)` and `(?=\n|$)`, no pattern in this
// file carries the `m` flag, and no pattern uses a wildcard `.`. U+2028/U+2029
// reach a pattern through either: JS's `m` stops at `\r`, U+2028 and U+2029,
// and JS's `.` excludes the same three, while Python's re.MULTILINE and `.` --
// and CommonMark -- recognise only `\n`. `\r` is normalised away at entry by
// `reviewBody`. Either one is therefore a silent divergence from the sweep, and
// the loop it opens is the one this row exists to close: the gate counts a
// bucket the sweep cannot see and reds the head, while the sweep reads the head
// as attested and suppresses the re-request that would clear the red (Ally,
// #1721 at 1bc85198 and 068806d6, Important 1 both times -- the second arrived
// through the character class after the flag axis was closed).
//
// Pinned for patterns added later by "no reader pattern may treat U+2028/U+2029
// as a line break" in scripts/check-ally-review-consistency.test.mjs, which
// scans both axes. That guard states its own reach; it is not a promise about
// an axis nobody has named yet.
const NOT_INDENTED_CODE = String.raw`(?! *\t)(?! {4})`;

// Ally's own output has this heading on its own line, as a Markdown heading
// or bold run — optionally indented up to three spaces (still a paragraph,
// rather than a code block). A prose mention or quoted heading must not count
// as the review itself.
const ALLY_CONSOLIDATED_REVIEW_HEADING_PATTERN = new RegExp(
  String.raw`(?:^|\n)${NOT_INDENTED_CODE} {0,3}(?:#{1,6}[ \t]+|\*\*[ \t]*)?Ally[ \t]*(?:—|–|-|:)[ \t]*Consolidated[ \t]+PR[ \t]+Review\b`,
  "i",
);

export function hasAllyConsolidatedReviewHeading(body: string | null | undefined): boolean {
  const text = emittedReviewText(body);
  return text !== null && ALLY_CONSOLIDATED_REVIEW_HEADING_PATTERN.test(text);
}

// A comment-shaped review attests to the exact head it examined. Require one
// complete standalone SHA: an absent or ambiguous attestation must not be
// guessed at when a required check is being set.
//
// Ally wraps this line's SHA in whatever emphasis it happens to choose, and a
// strict bare-SHA match made an entire real review invisible when it chose
// backticks (BLO-31730) — the review that *resolved* a finding, so the finding
// carried forward against a head that no longer existed and could never be
// re-reviewed. Delimiters are matched as an unbalanced run rather than as
// pairs: what protects a required check from being set on a guess is the
// exactly-one rule below, not delimiter symmetry, and demanding symmetry only
// reintroduces the brittleness this is widening away from.
const MARKDOWN_EMPHASIS_RUN = String.raw`[*_\`]{0,3}`;

// Emphasis and whitespace interleave freely around the SHA, so they are matched
// as one bounded run rather than as an emphasis run that may be followed by
// spaces. Allowing only the latter still dropped the form that closes the label
// and wraps the SHA separately — `**Reviewed head:** \`<sha>\`` — because the
// single permitted run was consumed by `**` and could not then cross the space
// to reach the backtick. That is the same failure mode as BLO-31730 (a real
// review made invisible by its own delimiters), one delimiter combination
// further out, so the run is widened here instead of being enumerated.
//
// The run is length-bounded and the line is anchored at both ends, which is
// what keeps this from reading a prose mention: widening the wrapper cannot
// admit trailing text after the SHA, and the exactly-one rule below — not the
// wrapper's tightness — is what stops a required check being set on a guess.
const ATTESTATION_WRAPPER_RUN = String.raw`[*_\`\t ]{0,6}`;

// Indentation is bounded to agree with the heading pattern above — see
// NOT_INDENTED_CODE.
//
// The unbounded `[ \t]*` on either side of the bounded wrapper run is
// load-bearing, not redundant with it. Bounding the wrapper is what lets
// emphasis and whitespace interleave; leaving the plain-whitespace runs
// unbounded is what stops that bound from truncating a long run of ordinary
// spaces. Without them, seven or more spaces after the colon — or nine after
// the SHA — overflow `{0,6}` and the attestation stops parsing, which this
// module's header explains is a fail-OPEN: an unattested review is never
// recognised, so the gate reaches not_evaluated rather than blocking. That is
// the BLO-31730 bug class the widening exists to close, so a widening must not
// reintroduce it one delimiter out. Regression cases for all three forms are
// pinned in ally-review-detection.test.ts.
const REVIEWED_HEAD_ATTESTATION_PATTERN = new RegExp(
  String.raw`(?:^|\n)${NOT_INDENTED_CODE} {0,3}${MARKDOWN_EMPHASIS_RUN}[ \t]{0,3}reviewed head:[ \t]*` +
    String.raw`${ATTESTATION_WRAPPER_RUN}([0-9a-f]{40})${ATTESTATION_WRAPPER_RUN}[ \t]*(?=\n|$)`,
  "gi",
);

// The prose attestation, when the body states exactly one. Ambiguity — none,
// or several — is not an answer, because this decides which tree a required
// check is set against.
function soleProseAttestedHead(text: string): string | null {
  const attestations = Array.from(
    text.matchAll(REVIEWED_HEAD_ATTESTATION_PATTERN),
    (match) => match[1]!.toLowerCase(),
  );
  return attestations.length === 1 ? attestations[0]! : null;
}

export function extractAllyReviewedHeadSha(body: string | null | undefined): string | null {
  // The structured block wins outright when present: it says which tree was
  // examined as a field, so no amount of prose around it can move the answer.
  const block = parseAllyVerdictBlock(body);
  if (block.kind === "ok") return block.verdict.head;
  // An unreadable block attests nothing, and unlike its two sibling readers
  // this one does *not* fall through to prose. Attesting is how a review
  // retires a prior head's finding, so reading prose here would let a body we
  // failed to parse dispose of a live finding — the one direction that loses
  // information. Carrying is the opposite trade and falls through; see
  // hasActionablePrReviewFeedback.
  if (block.kind === "unreadable") return null;
  const text = emittedReviewText(body);
  if (text === null) return null;
  return soleProseAttestedHead(text);
}

/**
 * Ally's structured verdict block — the primary source, with the prose parsers
 * below retained only as the fallback for a body that carries no block.
 *
 * Why a block at all (BLO-32695). Every prose pattern in this file was widened
 * in response to a real review it could not read, each widening was correct,
 * and the family still grew: BLO-29711, BLO-31730, BLO-31947, BLO-31446. The
 * measurement that ended it was a single clean review — paperclip#1675 at
 * 2026-09-07T15:41:42Z, 0 Critical / 0 Important — failing *four* independent
 * patterns at once, for four unrelated reasons: a parenthetical after the
 * attested SHA, a bolded ledger verb, a comma where a dash was required, and a
 * hyphenated severity. Two separate clearing paths existed and prose
 * formatting closed both, so the gate reported a finding Ally had already
 * withdrawn. The space of English an author might write is unbounded; the
 * space this file can enumerate is not.
 *
 * An HTML comment rather than a fenced block, deliberately. A fenced
 * ```ally-verdict payload would be blanked by withoutFencedCodeBlocks before
 * any parser saw it — the block would be invisible to exactly the predicates
 * it exists to serve. The marker is read from *emitted* text for the same
 * reason the retiring predicates are: a review quoted inside a fence must
 * never retire a live finding, and fencing is how a body gets quoted.
 *
 * `ally-verdict:` is not a new token. The bundled github-pr-workflow skill
 * already reserves it to the reviewer service and forbids ordinary agents from
 * posting one (SKILL.md), so the marker namespace this reads was spoken for
 * before it was parsed.
 *
 * ⚠ THE BLOCK MUST BE ADDITIVE, NOT A REPLACEMENT — and the reason is the
 * out-of-repo consumer, not the in-repo ones. All four in-repo readers parse
 * the block, including on a body carrying no prose `Reviewed head:` line:
 *
 *   1. this module
 *   2. `commentAttestsHead` in server/src/services/github-app-auth.ts —
 *      delegates to `extractAllyReviewedHeadSha` outright
 *   3. `VERDICT_BLOCK_RE` in scripts/check-ally-review-consistency.mjs
 *   4. `VERDICT_BLOCK_PATTERN` in .github/scripts/sweep-stalled-ally-reviews.py
 *
 * The prose line is retained for the reader that is not in this repo. Ally's
 * one-review-per-head guard ships in a managed bundle, matches the consolidated
 * heading at the first byte, and reads the prose attestation. Drop the prose on
 * the strength of readers 1-4 and that guard stops recognising its own prior
 * review, so it posts a second one at the same head — and a `COMMENTED` review
 * cannot be dismissed, so each duplicate is permanent until the head moves.
 * `.planning/ally-agent/AGENTS.md` records that exact failure (4 of 17 reviews
 * across 2 heads). BLO-31730 was an earlier instance of two of these parsers
 * disagreeing; the copies are now aligned in-repo and the seam is the bundle.
 *
 * Spelled out because the premise an earlier revision gave here — that only
 * this module understood the block — was checkable, false, and load-bearing: a
 * maintainer who checked it, as that text invited, would find the stated
 * precondition met and conclude the prose line was retirable. A correct
 * instruction resting on a falsified reason is one verification away from being
 * discarded. The `unreadable` rule below records the same alignment.
 *
 * Line-anchored and guarded like every prose pattern in this file, and for a
 * sharper reason than they have. Fencing is not the only way to quote: an
 * indented example, an inline-code mention, and a blockquoted prior review all
 * survive withoutFencedCodeBlocks, and an unanchored opener reads each of them
 * as a *second* block — which is the fail-closed two-blocks red. So the
 * quoting forms this pattern must reject are the ones a reviewer reaches for
 * when discussing the block format itself, on a parser whose own reviews are
 * the likeliest place that discussion happens. Left unanchored, a review of
 * this file wedges its own gate.
 *
 * Recoverable rather than a wedge — it fails closed and the unreadable check
 * is scoped to the newest review, so one more readable review clears it — but
 * the round trip would be a confusing one to debug, and the anchor is free.
 *
 * ⚠ A payload may not contain `-->`: the capture is non-greedy, so an
 * embedded terminator truncates the JSON and the block reads `unreadable`. No
 * current field can carry one; a future free-text field (a `reason`, a `file`
 * holding a diff hunk or a regex) could, and would have to encode it.
 *
 * Known ceiling, recorded so it is not rediscovered: `([\s\S]*?)-->` is
 * quadratic in the number of *unterminated* openers, because each line-anchored
 * start position rescans to end-of-body looking for a terminator. Measured on a
 * body that is nothing but unterminated openers: 8 KB 2.0 ms · 16 KB 2.5 ms ·
 * 33 KB 6.9 ms · 65 KB 28.8 ms · 131 KB 128.4 ms — a clean 4x per doubling.
 * Left as-is deliberately: the review-body size limit bounds the reachable
 * worst case at the 65 KB row, where the full three-function pass measured
 * 79 ms, roughly an order of magnitude under the 757 ms ReDoS this file already
 * fixed below. Revisit only if that bound moves or an input escapes it.
 */
const ALLY_VERDICT_BLOCK_PATTERN = new RegExp(
  String.raw`(?:^|\n)${NOT_INDENTED_CODE}(?![ \t]*>) {0,3}<!--[ \t]*ally-verdict:[ \t]*(\d+)([\s\S]*?)-->`,
  "g",
);

// The opener alone, anchored identically to the block above so the two agree
// on what they are looking at. Counting openers is what distinguishes "Ally
// tried to state a verdict and the payload is broken" from "this review
// predates the block" — the pattern above cannot tell them apart, because an
// unterminated marker simply fails to match and reads as `absent`.
//
// It matters because `absent` falls through to the prose parser. A body whose
// block is truncated but whose prose happens to read clean would clear the
// gate on the strength of the very prose the block exists to stop trusting,
// which is a fail-open path through the fail-closed branch.
//
// So the opener is deliberately laxer than the block: everything after
// `ally-verdict` is dropped, including the version and its colon. The block
// pattern is the strict reader, and every way of garbling the prefix that the
// opener still recognizes — `ally-verdict:v1`, a version-less
// `ally-verdict {…}` — lands on `openers > blocks` and fails closed, rather
// than missing both patterns and vanishing into `absent`. That matters because
// the emitter is a model transcribing a template out of a fenced example, so
// prefix drift is the likeliest drift there is; the two patterns previously
// shared the `:(\d+)` prefix, which meant any drift in it moved them together
// and the guard could not fire.
//
// Still anchored to the line start, and that bound is kept: an inline
// `… prose. <!-- ally-verdict:1 … -->` reads `absent`. Un-anchoring would let
// a review *of this file* mint a phantom opener out of a quoted marker and
// wedge its own gate, which is the worse failure.
const ALLY_VERDICT_OPENER_PATTERN = new RegExp(
  String.raw`(?:^|\n)${NOT_INDENTED_CODE}(?![ \t]*>) {0,3}<!--[ \t]*ally-verdict\b`,
  "g",
);

/** The block schema this parser understands. A future shape must bump this. */
const SUPPORTED_ALLY_VERDICT_VERSION = 1;

export interface AllyStructuredDisposition extends AllyFindingRef {
  /** As written by Ally — abbreviated, so callers compare by prefix. */
  head: string;
  /** The verb as a discrete field, not a token cut out of a sentence. */
  verb: string;
}

export interface AllyStructuredVerdict {
  /** The full 40-hex head this review examined. */
  head: string;
  /** Per-severity finding counts, lowercased keys. */
  findings: Map<string, number>;
  dispositions: AllyStructuredDisposition[];
  /**
   * The lane that wrote this review, as the review declares itself, or `null`
   * when it declares nothing. Lowercased and trimmed; otherwise opaque.
   *
   * A SELF-DECLARATION, NOT A TRUST BOUNDARY (BLO-34389). It disambiguates
   * which lane authored a review-shaped comment on a fleet where every lane
   * posts under one shared `allyblockcast[bot]` login, so the GitHub author is
   * useless for telling the reviewer apart from the PR author. It buys nothing
   * against a lane that sets out to retire its own finding: such a lane writes
   * the whole block, counts included, and can simply omit this field or spell
   * it wrong. What it discriminates is the honest case, which is the one
   * actually measured.
   *
   * `null` therefore means "today's behaviour", not "refused" — see the
   * exclusion in pr-comment-review-gate.ts.
   */
  reviewer: string | null;
}

/**
 * The outcome of looking for a structured block.
 *
 * `unreadable` is the fail-closed branch and is kept distinct from `absent`
 * because the two must not be treated alike: `absent` means "no block, use the
 * prose fallback", while `unreadable` means "Ally tried to tell us something
 * machine-readable and we could not read it". Collapsing them would make a
 * malformed block silently indistinguishable from a body that never carried
 * one, which is the "no review exists" confusion BLO-32695 asks to end.
 */
export type AllyVerdictBlockParse =
  | { kind: "absent" }
  | { kind: "ok"; verdict: AllyStructuredVerdict }
  | { kind: "unreadable"; reason: string };

/**
 * The JSON shape a value arrived as, or `null` when it has no name worth
 * publishing.
 *
 * Names the SHAPE, never the payload. A malformed `findings` is model-authored
 * and its reason reaches the same unscrubbed publication boundary as the
 * severity key (PEN-3157), so the value itself is never quoted; the words below
 * come from this closed set rather than from the input, which is what makes
 * them safe to publish without asPublishableToken.
 */
function describeJsonShape(raw: unknown): string | null {
  if (raw === null) return "null";
  if (Array.isArray(raw)) return "an array";
  if (typeof raw === "string") return "a string";
  if (typeof raw === "number") return "a number";
  if (typeof raw === "boolean") return "a boolean";
  return null;
}

/**
 * Note there is deliberately no `undefined` branch here, unlike
 * `asDispositions`. A missing `findings` is rejected by the caller rather than
 * defaulted to an empty map: defaulting is a fail-open path, because zero
 * counts read as a clean verdict, so a block that never stated its counts
 * would clear a head. The same reason makes the blocking keys mandatory *within*
 * a present object — see the loop at the end. The asymmetry is the contract's —
 * `findings` is mandatory, `dispositions` is genuinely absent on a review that
 * retires nothing.
 *
 * Returns the counts, or the reason they could not be read — the caller turns
 * that string into `unreadable`. A reason rather than a bare `null` because an
 * unsupported severity key is worth naming: it is almost always a typo, and
 * the gate description is the only place Ally will see which key we rejected.
 *
 * That applies to EVERY branch here, not only the unsupported-key one. Two
 * paths used to answer the bare "findings are not severity counts": a
 * non-object `findings`, and a non-integer or negative count. Neither named
 * what it saw, and the second actively misdirected — `findings` is
 * severity-counts-shaped in that branch and only one entry's value is wrong, so
 * the reader was sent back to re-read a structurally fine block (PEN-5565). The
 * one branch that still declines to name its key is the duplicate-severity
 * check, and it says why: there the defect is the repetition, not the key.
 */
function asSeverityCounts(raw: unknown): Map<string, number> | string {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    // Name what arrived. `findings` is the one mandatory field, so this branch
    // is the first thing a malformed block hits, and "are not severity counts"
    // alone leaves Ally re-reading a block whose defect is visible in one word.
    const shape = describeJsonShape(raw);
    return shape === null
      ? "ally-verdict findings are not severity counts"
      : `ally-verdict findings are ${shape}, not severity counts`;
  }
  const counts = new Map<string, number>();
  for (const [severity, value] of Object.entries(raw as Record<string, unknown>)) {
    const key = severity.trim().toLowerCase();
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      // `findings` IS a severity-counts-shaped object here — one entry's value
      // is wrong — so the whole-object wording above named the wrong defect and
      // sent the reader back to re-read a block that is structurally fine.
      //
      // Scrubbed, unlike the `exceeds` message below: that one is reached only
      // after VERDICT_SEVERITIES.has(key), so its key is from a closed set,
      // while this branch runs BEFORE that check and `key` is still arbitrary
      // model-authored text (PEN-3157). The value is named by category and
      // never quoted, for the same reason.
      return `ally-verdict findings count \`${asPublishableToken(key)}\` is not a non-negative integer`;
    }
    // An unrecognized key must make the whole block unreadable, not be dropped.
    // Dropping it is a fail-open: no blocking check ever consults a severity
    // outside BLOCKING_SEVERITIES, so `{"critcal": 1}` parses as a readable
    // verdict that is byte-indistinguishable from a clean one — a verdict
    // stating it found a Critical would clear the head. That is the BLO-29711
    // direction arriving through the structured path, so it fails closed here.
    //
    // Checked before the ceiling below, though both fail closed, because only
    // one of the two reasons is actionable: `{"critcal": 5000}` is a typo, and
    // the gate description is the only place Ally sees which key we rejected.
    // Reporting `exceeds 1000` for it names the wrong defect.
    if (!VERDICT_SEVERITIES.has(key)) {
      // Named, not quoted: `key` is model-authored and this reason reaches the
      // same unscrubbed boundary as the ledger verb (PEN-3157) — see
      // asPublishableToken.
      return `ally-verdict findings name unsupported severity \`${asPublishableToken(key)}\``;
    }
    // `Number.isInteger(1e100)` is true, and the ref loops in
    // extractAllyReportedFindingRefs enumerate 1..count. Without a ceiling a
    // single malformed block hangs the gate worker instead of failing it.
    if (value > MAX_VERDICT_FINDING_COUNT) {
      return `ally-verdict findings count \`${key}\` exceeds ${MAX_VERDICT_FINDING_COUNT}`;
    }
    // Two JSON keys that normalize to the same severity are distinct until the
    // `toLowerCase` above, so `JSON.parse` keeps both and an unconditional set
    // would let the last one win: `{"critical":1,"Critical":0}` would parse ok
    // with `critical: 0` and clear the head. This is the BLO-29711 hole the
    // unsupported-key guard at :368 was written to close, arriving through a
    // key that *is* recognized — `{"critcal":1}` already fails closed,
    // `{"Critical":1}` did not. Unlike an exact duplicate key, which JSON.parse
    // collapses before we see it, this is reachable. The key is not quoted for
    // the PEN-3157 reason above, and naming it is not needed: the defect is the
    // repetition, not which severity repeated.
    if (counts.has(key)) {
      return "ally-verdict findings state the same severity twice";
    }
    counts.set(key, value);
  }
  // Absent counts are not zero counts — the same rule the caller applies to a
  // missing `findings` object, applied one level down. `{}` and
  // `{"suggestions": 0}` are both a block that never stated what it found, and
  // both read as 0 Critical / 0 Important to the blocking loop, so a partial
  // payload would clear a head it made no claim about. Only the blocking keys
  // are required: `suggestions` cannot fail open, so demanding it would reject
  // honest verdicts for nothing.
  for (const severity of BLOCKING_SEVERITIES) {
    if (!counts.has(severity)) {
      return `ally-verdict findings omit the \`${severity}\` count`;
    }
  }
  return counts;
}

function asDispositions(raw: unknown): AllyStructuredDisposition[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const entries: AllyStructuredDisposition[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
    const { head, severity, index, verb } = item as Record<string, unknown>;
    if (typeof head !== "string" || !/^[0-9a-f]{7,40}$/i.test(head.trim())) return null;
    if (typeof severity !== "string" || !severity.trim()) return null;
    if (typeof verb !== "string" || !verb.trim()) return null;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 1) return null;
    entries.push({
      head: head.trim().toLowerCase(),
      severity: severity.trim().toLowerCase(),
      index,
      verb: verb.trim().toLowerCase(),
    });
  }
  return entries;
}

/**
 * Ally's structured verdict for this body, if it carries one.
 *
 * Fails closed on every ambiguity AC-5 names, and for one reason each:
 *
 *   - Two or more blocks. Nothing picks a winner between conflicting verdicts,
 *     and choosing by position would let an appended block override the real
 *     one.
 *   - An unsupported version. A shape this parser does not know cannot be
 *     trusted field-by-field; reading it optimistically is how a schema change
 *     turns into a silent green.
 *   - Malformed JSON, or a missing/short `head`. A verdict that does not say
 *     which tree it examined attests nothing, so it must not be able to clear
 *     a head by default.
 *   - A missing `findings` object, or one that omits a blocking count. Absent
 *     counts are not zero counts: zero is a clean verdict, so defaulting would
 *     let a partial payload clear a head it never made a claim about. `{}` and
 *     `{"suggestions": 0}` are both omissions by that rule — only an explicit
 *     `critical` and `important` state what was found.
 *   - A prose `Reviewed head:` line that reads cleanly and names a *different*
 *     head. The block would win here and the three prose-only readers would
 *     not, so the same review would attest two different trees depending on
 *     who asked. Only disagreement is fatal; prose that is absent or that this
 *     file cannot parse is the #1675 case the block exists to survive.
 *   - A counted prose bucket naming a *positive* number of a blocking severity
 *     the block states zero of. Same rule, same reason, applied to the field
 *     that decides `blocking_finding` — see proseCountContradicting.
 *   - An opener with no readable version, or no `-->` terminator. A payload
 *     Ally failed to serialize is not the same fact as a review that predates
 *     the block — and only the latter may use the prose path.
 *
 * Note the asymmetry with the prose fallback: an unreadable *block* is red,
 * whereas an unreadable *body* with no block keeps the historical behavior.
 * That is intentional. Every review posted before this shipped carries no
 * block, so `absent` must stay non-blocking or the gate would red-wedge the
 * whole open-PR population on arrival.
 */
export function parseAllyVerdictBlock(body: string | null | undefined): AllyVerdictBlockParse {
  const text = emittedReviewText(body);
  if (text === null) return { kind: "absent" };
  const blocks = [...text.matchAll(ALLY_VERDICT_BLOCK_PATTERN)];
  // Openers without a matching complete block mean Ally tried to state a
  // verdict and the payload did not survive — a missing `-->`, or a version
  // the strict pattern rejects (`:v1`, or none at all). Not an older review.
  // Checked before the `absent` return so a broken block can never fall
  // through to the prose parser it exists to replace.
  const openers = [...text.matchAll(ALLY_VERDICT_OPENER_PATTERN)];
  if (openers.length > blocks.length) {
    return {
      kind: "unreadable",
      reason: `${openers.length - blocks.length} ally-verdict opener(s) state no readable version or have no \`-->\` terminator`,
    };
  }
  if (blocks.length === 0) return { kind: "absent" };
  if (blocks.length > 1) {
    return { kind: "unreadable", reason: `${blocks.length} ally-verdict blocks; expected exactly one` };
  }

  const [, rawVersion, rawPayload] = blocks[0]!;
  if (Number(rawVersion) !== SUPPORTED_ALLY_VERDICT_VERSION) {
    // Digits only, so it cannot carry a credential — but it is unbounded in
    // length and lands in the uncapped check-run summary with everything else.
    return {
      kind: "unreadable",
      reason: `unsupported ally-verdict version ${rawVersion!.slice(0, PUBLISHABLE_TOKEN_BUDGET)}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayload!.trim());
  } catch {
    return { kind: "unreadable", reason: "ally-verdict payload is not valid JSON" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "unreadable", reason: "ally-verdict payload is not a JSON object" };
  }

  const { head, findings, dispositions, reviewer } = parsed as Record<string, unknown>;
  if (typeof head !== "string" || !/^[0-9a-f]{40}$/i.test(head.trim())) {
    return { kind: "unreadable", reason: "ally-verdict block attests no complete head SHA" };
  }
  if (findings === undefined) {
    return { kind: "unreadable", reason: "ally-verdict block states no findings counts" };
  }
  const counts = asSeverityCounts(findings);
  if (typeof counts === "string") return { kind: "unreadable", reason: counts };
  const ledger = asDispositions(dispositions);
  if (!ledger) return { kind: "unreadable", reason: "ally-verdict dispositions are malformed" };

  // Optional, and its ABSENCE is the permissive direction — the one shape the
  // other optional field does not have. `asDispositions(undefined)` is `[]`,
  // which retires nothing; an absent `reviewer` instead leaves every retirement
  // credited, exactly as before this field existed (BLO-34389).
  //
  // That is deliberate and it is the anti-deadlock constraint, not an
  // oversight: every review ever posted carries no `reviewer`, so refusing
  // those retirements would wedge the whole open-PR population red with no
  // route out. The honest invariant is therefore NOT "every optional field
  // fails closed" — it is the weaker one that still holds: an absent optional
  // field can never make a head *more* retired than the pre-field code made it.
  //
  // PRESENT-but-malformed is a different fact and does fail closed. A field
  // Ally tried to state and we could not read is not the same as a review that
  // predates it, which is the same asymmetry the opener check above draws.
  let reviewerLane: string | null = null;
  if (reviewer !== undefined) {
    if (typeof reviewer !== "string" || !reviewer.trim()) {
      return { kind: "unreadable", reason: "ally-verdict reviewer is not a lane identifier" };
    }
    reviewerLane = reviewer.trim().toLowerCase();
  }

  // A readable prose attestation naming a *different* head is two claims about
  // which tree was examined. Fail closed instead of silently picking one.
  //
  // Asymmetric on purpose: only a *disagreement* is fatal. An unreadable or
  // absent prose line is not, because that is the #1675 case this block exists
  // to survive — requiring the prose to parse would put the retired regex back
  // on the critical path and undo the whole change. The measurement is in this
  // repo: `extractAllyReviewedHeadSha` on the verbatim #1675 body is `null`
  // (ally-review-verdict-block.test.ts), so under a stricter rule here a review
  // carrying a block *and* a #1675-shaped prose line would read `unreadable` —
  // the exact false red this row retires, reintroduced one layer down.
  //
  // This rule is no longer this module's alone. All four readers of an Ally
  // body now apply it, so none of them can attest a tree the others do not:
  // `commentAttestsHead` in github-app-auth.ts delegates here outright,
  // and `attestedHead`/`canonicalReviewHead` in
  // scripts/check-ally-review-consistency.mjs plus `parse_reviewed_head` in
  // .github/scripts/sweep-stalled-ally-reviews.py mirror it in their own
  // languages, pinned by tests alongside each. Block additivity stays a
  // producer invariant ("the verdict block is additive, never a replacement
  // for the prose line", scripts/ally-agent-idempotency-contract.test.mjs),
  // but the readers no longer *depend* on the producer honouring it — which
  // matters, because the producer is a model following a prompt rather than a
  // serializer, and #1675 is the existence proof that its prose drifts.
  const attestedHead = head.trim().toLowerCase();
  const proseHead = soleProseAttestedHead(text);
  if (proseHead !== null && proseHead !== attestedHead) {
    return {
      kind: "unreadable",
      reason:
        `ally-verdict head ${attestedHead.slice(0, 7)} disagrees with the prose ` +
        `attestation ${proseHead.slice(0, 7)}`,
    };
  }

  // Closed fences blanked, an unterminated one kept: emitted-only let an
  // unclosed fence blank the counted bucket below it, so a block stating zero
  // read `ok` on a body that blocks without the block (Ally, #1721 at
  // 5f4d5302, Important 1). A superset of the emitted text's lines, so nothing
  // the emitted reading catches is lost.
  const crossCheckText = withoutFencedCodeBlocks(reviewBody(body)!, true);
  const countDisagreement = proseCountContradicting(crossCheckText, counts);
  if (countDisagreement !== null) return { kind: "unreadable", reason: countDisagreement };

  const ledgerDisagreement = proseDispositionContradicting(crossCheckText, ledger);
  if (ledgerDisagreement !== null) return { kind: "unreadable", reason: ledgerDisagreement };

  return {
    kind: "ok",
    verdict: { head: attestedHead, findings: counts, dispositions: ledger, reviewer: reviewerLane },
  };
}

/**
 * The lane a review declares as its author, or `null` when it declares none.
 *
 * `null` for a body with no block, an unreadable one, or a readable one that
 * omits the field — three different facts that are alike for every caller
 * here, because all three mean "this review says nothing about which lane
 * wrote it" and the only consumer treats that as today's behaviour.
 *
 * See `AllyStructuredVerdict.reviewer`: a self-declaration, not a trust
 * boundary.
 */
export function allyVerdictReviewerLane(body: string | null | undefined): string | null {
  const block = parseAllyVerdictBlock(body);
  return block.kind === "ok" ? block.verdict.reviewer : null;
}

/**
 * Best-effort: the head a body *claims* to have examined, even when its
 * verdict block is unreadable.
 *
 * Deliberately not `extractAllyReviewedHeadSha`, which returns null for an
 * unreadable block and must keep doing so — an unreadable verdict attests
 * nothing, and letting one attest a head would let a broken block clear or
 * carry findings. This answers a different, weaker question: *which tree was
 * this review looking at*, for the sole purpose of deciding whether an
 * unreadable verdict is relevant to the head being evaluated.
 *
 * Weaker on purpose, so the two cannot be confused at a call site: the result
 * is never used as an attestation, only to establish that a review is about
 * some *other* tree. A null answer therefore means "cannot tell", and the
 * caller must fail closed on it.
 *
 * Reads every head claim the body makes — each block's `head` field, plus the
 * prose line — and answers only when they agree. Unanimity rather than
 * first-wins because two of the `unreadable` reasons above literally *are*
 * "this body makes more than one head claim" (a block disagreeing with the
 * prose line, and two blocks), and picking a winner among claims the parse
 * deliberately declined to pick among invents an answer the body never gave.
 * When the invented answer is some other head, the caller stands down and a
 * review carrying a structured Critical goes invisible at the head it
 * concerns — #1675 again, in the fail-open direction.
 *
 * A disagreeing body therefore reds every head, including ones it has nothing
 * to do with. That is the same rule already applied to a body that claims no
 * head at all, and for the same reason: a review that will not say which tree
 * it examined might have examined this one.
 */
export function allyClaimedReviewHead(body: string | null | undefined): string | null {
  const text = emittedReviewText(body);
  if (text === null) return null;
  const claims = new Set<string>();
  for (const [, , rawPayload] of text.matchAll(ALLY_VERDICT_BLOCK_PATTERN)) {
    try {
      const parsed: unknown = JSON.parse(rawPayload!.trim());
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const { head } = parsed as Record<string, unknown>;
        if (typeof head === "string" && /^[0-9a-f]{40}$/i.test(head.trim())) {
          claims.add(head.trim().toLowerCase());
        }
      }
    } catch {
      // A payload that does not parse states no head. The claims it does not
      // make cannot disagree with anything; the rest of the body still decides.
    }
  }
  const proseHead = soleProseAttestedHead(text);
  if (proseHead !== null) claims.add(proseHead);
  return claims.size === 1 ? claims.values().next().value! : null;
}

/**
 * The head rule above, applied to the field that actually decides
 * `blocking_finding`.
 *
 * The counts outrank every prose clause in `hasActionablePrReviewFeedback` —
 * that is the point of the block — so without this a body whose block states
 * zero while its own prose enumerates `### Critical Issues (2)` resolves
 * `clean`/`success`. That is the BLO-29711 direction arriving through the
 * structured path, and it arrives silently: a green, not a red.
 *
 * The premise is the same one the head rule rests on. The producer is a model
 * following a prompt rather than a serializer, so a prompt edit that renumbers
 * or renames a count field lands before the parser that understands it does
 * (the prompt is `.planning/ally-agent/AGENTS.md`, which takes effect on
 * merge; this file ships on the server's own rollout). Disagreement between
 * the two things the same review says is the only signal available in that
 * window.
 *
 * Asymmetric exactly like the head rule, and for the same reason: only a
 * prose count *above* the block's is fatal. An absent or unparseable bucket is
 * the #1675 case the block exists to survive, and a block reporting more than
 * the prose does cannot fail open. The #1675 body reads `Critical Issues (0)`
 * / `Important Issues (0)`, so this never fires on it -- the fixture is the
 * control.
 *
 * Reads closed fences as quotes, so a quoted example bucket cannot fail a
 * block closed, but reads an unterminated fence as emitted text: blanked, it
 * hides every bucket below it, and this cross-check is the only thing standing
 * between those buckets and a block that states fewer.
 *
 * Partial: it reads only the emitted bucket form. The forms it does not read,
 * and why it is not widened, are listed at EMITTED_COUNTED_FINDINGS_BUCKET_PATTERN.
 */
function proseCountContradicting(text: string, counts: Map<string, number>): string | null {
  for (const [, severity, count] of text.matchAll(EMITTED_COUNTED_FINDINGS_BUCKET_PATTERN)) {
    const key = severity!.toLowerCase();
    if (!BLOCKING_SEVERITIES.has(key)) continue;
    // Any shortfall, not only a stated zero. A block under-counting a
    // `### Critical Issues (3)` as `1` mints one finding identity, so one
    // `fixed` entry retired the head with two Criticals still open (Ally,
    // #1721 at 5f4d5302, Important 2). A block reporting *more* than the prose
    // still cannot fail open.
    const stated = counts.get(key)!;
    if (Number(count) > stated) {
      // `count` is the `(\d+)` capture over model-authored review text, so it
      // is digits-only but unbounded in length, and this reason reaches the
      // check-run summary, which has no cap of its own. A noise bound, not a
      // security one — digits cannot carry a credential — so it is the same
      // call already made for `rawVersion` at :495 and for token length in
      // asPublishableToken, applied here for the symmetry.
      return `ally-verdict states ${stated} \`${key}\` but the review enumerates ${count!.slice(0, PUBLISHABLE_TOKEN_BUDGET)}`;
    }
  }
  return null;
}

/**
 * The count rule above, applied to the other field the gate decides from.
 *
 * `carriesBlockingFeedback` reads `dispositions` for a `blocks` verb exactly as
 * it reads `findings` for a non-zero count, so the same block/prose drift fails
 * open one axis over. A block whose ledger is absent, `[]`, or merely missing
 * the entry takes the `ok` branch, finds zero counts, finds no blocking
 * disposition, and returns `false` — while the identical body *without* a block
 * blocks via the prose ledger clause in carriesBlockingFeedback. Found in
 * peer review of #1721 at
 * 1d6f3785; the producer template mandates emitting both the block and the
 * prose ledger (`.planning/ally-agent/AGENTS.md`), which is precisely how the
 * two come to disagree on this field.
 *
 * Asymmetric exactly like the count rule, and narrower than the reported shape
 * on purpose: only a prose entry classifying as `blocks` can fail a block
 * closed. A prose `fixed` entry the block omits clears either way, so failing
 * on it would be a false red with no fail-open behind it — the #1675 direction.
 * Symmetrically, a block already carrying a `blocks` entry cannot fail open, so
 * the prose is not consulted at all.
 *
 * Shares PRIOR_FINDING_DISPOSITION_PATTERN and classifyPriorDisposition with
 * the prose clause it defends, so by construction it fires exactly when that
 * clause would have blocked — the two cannot drift into disagreeing about what
 * "still stands" means.
 *
 * Quotes nothing. The severity and index captures are model-authored, and the
 * reason reaches the uncapped check-run summary; there is no information in
 * them the operator needs that "the prose ledger retains one" does not carry.
 */
function proseDispositionContradicting(
  text: string,
  ledger: AllyStructuredDisposition[],
): string | null {
  if (ledger.some((entry) => classifyPriorDisposition(entry.verb) === "blocks")) return null;
  for (const match of text.matchAll(PRIOR_FINDING_DISPOSITION_PATTERN)) {
    if (classifyPriorDisposition(match[4]!) === "blocks") {
      return "ally-verdict retires every prior finding but the review's prose ledger retains one";
    }
  }
  return null;
}

// Negation cues flip an otherwise-actionable bare phrase into a confirmation
// that no follow-up is required. Limit the lookback to the local sentence so
// an unrelated earlier negation does not mask a real later finding.
const NEGATION_CUE_REGEX =
  /\b(?:no|not|zero|none|never|without|isn't|aren't|doesn't|didn't|won't|cannot)\b/i;
const NEGATION_LOOKBACK_WORDS = 8;

// Uncounted findings must begin a heading/list line. An unanchored pattern
// would incorrectly flag prose such as "No Critical or Important issues".
const UNCOUNTED_FINDINGS_HEADING_REGEX =
  /(?:^|\n)[ \t]*(?:[#>]+[ \t]*)?(?:(?:[-*+]|\d+[.)])[ \t]+)?[*_]*(?:Critical|Important)[ \t]+Issues\b(?![*_]*[ \t]*\()/i;

function hasNonNegatedMatch(text: string, pattern: RegExp): boolean {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const regex = new RegExp(pattern.source, flags);
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const preceding = text.slice(0, match.index);
    const sentenceStart = Math.max(preceding.lastIndexOf("."), preceding.lastIndexOf("\n")) + 1;
    const lookback = preceding
      .slice(sentenceStart)
      .trim()
      .split(/\s+/)
      .slice(-NEGATION_LOOKBACK_WORDS)
      .join(" ");
    if (!NEGATION_CUE_REGEX.test(lookback)) return true;
    if (regex.lastIndex === match.index) regex.lastIndex += 1;
  }
  return false;
}

// The alphabet a prose ledger entry may spell its verb in, and — because it is
// the same question — the alphabet any model-authored token may be quoted in
// when the gate names it publicly. Deliberately NOT interpolated into the verb
// group of PRIOR_FINDING_DISPOSITION_PATTERN below: that group must stay a
// literal for the PEN-3157 source-text pin, for the reason set out there. The
// two copies are held equal by "the publisher's alphabet is the parser's
// alphabet" in pr-comment-review-gate.test.ts, which drives both and is
// non-trivial because they embed the alphabet differently — anchored here,
// inside the list-item match there.
//
// The structured block deliberately does NOT enforce it. An unknown verb
// already fails closed as `unrecognized`, so rejecting the whole block over a
// cosmetic one (`fixed (partially)`) would only manufacture a red, and it would
// put the gate out of step with the two peer readers that type `verb` as any
// non-empty string (`dispositions_ok` in sweep-stalled-ally-reviews.py,
// `stillPresentIn` in check-ally-review-consistency.mjs) — gate red, peers
// silent.
//
// What the alphabet is needed for is publication: see asPublishableToken.
const PUBLISHABLE_TOKEN_ALPHABET = String.raw`[a-z][a-z-]*`;
const PUBLISHABLE_TOKEN_PATTERN = new RegExp(String.raw`^${PUBLISHABLE_TOKEN_ALPHABET}$`);

// Characters of a single model-authored token the gate will quote. The
// alphabet already rules out a credential; this only keeps one token from
// crowding out the phrase that makes the red actionable, in the check-run
// summary that — unlike the commit status — has no cap of its own.
const PUBLISHABLE_TOKEN_BUDGET = 48;

// Stands in for a token that must not be published verbatim. It is not a value
// the alphabet admits — `<` is outside it — so it cannot be mistaken for one,
// and it keeps the drift visible while withholding its text.
export const NON_CONFORMING_TOKEN = "<non-conforming>";

/**
 * May this model-authored token be quoted into a public commit-status
 * description?
 *
 * The gate names an unrecognized ledger verb, and an unsupported severity key,
 * verbatim so a reader can tell drift from a genuinely open finding. That
 * description is POSTed by githubPostCommitStatusDetailed, which
 * github-egress-outbound-coverage.test.ts classifies `unscrubbed` under
 * PEN-3157 — so the text it carries is bounded only by whatever produced it.
 * Prose was bounded by the pattern above; the same token arriving as a JSON
 * field or object key is bounded by nothing, so it was published where the
 * identical token in prose was refused. Callers name the drift, not its payload.
 */
export function isPublishableToken(token: string): boolean {
  return PUBLISHABLE_TOKEN_PATTERN.test(token);
}

/** The token itself when that is safe, otherwise a stand-in naming the drift. */
export function asPublishableToken(token: string): string {
  return isPublishableToken(token)
    ? token.slice(0, PUBLISHABLE_TOKEN_BUDGET)
    : NON_CONFORMING_TOKEN;
}

// A "Prior Findings Dispositioned" ledger entry, e.g.
//   - **prior:731ced5 critical 1** — fixed — the terminator is gone.
// Anchored to the bold list-item form Ally emits, matching the shape
// scripts/check-ally-review-consistency.mjs already parses. The mirrored
// `[prior:...]` references inside a Critical/Important bucket use bracket
// syntax and deliberately do not match: those are open findings, not
// dispositions.
//
// Indentation is bounded like the heading and attestation patterns. Stripping
// fenced spans alone left this predicate reading a 4-space-indented paste as
// emitted structure, so quoting an earlier ledger retired a live finding —
// fail-open, and the one direction this module must not fail in. All 90
// ledger entries across the 40 most recent PRs' Ally reviews are unindented,
// so the bound excludes no observed real entry; and an entry it did exclude
// would leave a visible red rather than a silent green.
//
// The verb group is a deliberate SECOND literal copy of
// PUBLISHABLE_TOKEN_ALPHABET, not an interpolation of it. The PEN-3157 pin in
// server/src/__tests__/github-write-egress-scrub.test.ts (master, added by
// 1a895b2f8, last touched 43c3875de) reads `([a-z][a-z-]*)` out of this
// pattern's own SOURCE TEXT, so interpolating the constant here makes a
// refactor that widens nothing read to that test as a widening of a security
// bound. The file is absent from this branch — it landed on master after this
// branch diverged, and CI builds `refs/pull/N/merge` — so `grep` in a worktree
// reports it missing. Commit 8e6e84bd0 made exactly that measurement and
// concluded the reference was false, which re-opened this red; the file exists
// and has never been deleted.
//
// The two copies cannot drift: "the publisher's alphabet is the parser's
// alphabet" in pr-comment-review-gate.test.ts drives the real parser over a
// verb corpus and asserts isPublishableToken agrees on every one.
//
// Anchored on `(?:^|\n)` with no `m` flag, not `^` under `m`: JS's multiline
// `^` also starts a line after U+2028/U+2029, which Python's re.MULTILINE (the
// sweep's mirror) does not, so a ledger entry introduced by U+2028 read as
// still-present here and as nothing in the sweep (Ally, #1721 at 1bc85198,
// Important 1). Same anchors as REVIEWED_HEAD_ATTESTATION_PATTERN; the group is
// non-capturing, so no capture index moves.
//
// The `[*_]{0,3}` runs around the verb admit Ally's emphasised spelling,
// `— **fixed** —` (BLO-42492). The structured-block comment in
// extractAllyPriorFindingDispositions already named "bolded verb" as a shape
// that silently drops a whole bullet, but the block is what was fixed and this
// prose fallback was left blind to it — and the fallback is the live path for
// every body that carries no block. Measured on Blockcast/libmmt#524: both
// ledger bullets (846d831 at head 9b972d7d, 9b972d7 at head 70b43628) use the
// emphasised verb and neither parsed, so the gate reported 9b972d7 as
// undispositioned 9 seconds after Ally's at-head review dispositioned it
// `fixed`. The bare form stays dominant — 8 of 8 bullets sampled across four
// repos' recent PRs — so this adds a shape rather than replacing one.
//
// Emphasis around a word does not change the word, so this cannot retire a
// finding Ally did not retire. The capture group is untouched: the alphabet
// stays `[a-z][a-z-]*`, which is the PEN-3157 bound that
// github-write-egress-scrub.test.ts reads out of this pattern's own source
// text. Widening is kept to the verb for the same reason the comma, hyphenated
// severity and trailing-parenthetical shapes are NOT handled here: those are
// unmeasured on the prose path, and admitting an unobserved shape in the
// retiring direction is the one direction this module must not fail in.
const PRIOR_FINDING_DISPOSITION_PATTERN = new RegExp(
  String.raw`(?:^|\n)${NOT_INDENTED_CODE} {0,3}-[ \t]*\*\*[ \t]*prior:([0-9a-f]{7,40})[ \t]+([a-z]+)[ \t]+(\d+)[ \t]*\*\*[ \t]*(?:—|–|-)[ \t]*[*_]{0,3}([a-z][a-z-]*)[*_]{0,3}[ \t]*(?:—|–|-)`,
  "gi",
);

// The severities Ally tallies in a counted bucket. Single source for both the
// pattern below and the "declared clean" test in
// hasActionablePrReviewFeedback, which are 140 lines apart and were otherwise
// silently coupled: adding a third bucket to the alternation without widening
// that test would keep precedence applying on a two-of-three declaration.
// Lowercase because the test compares lowercased captures; the pattern is
// case-insensitive, so the alternation is unaffected.
//
// Deliberately NOT covered: UNCOUNTED_FINDINGS_HEADING_REGEX spells the same
// alternation out literally. It is declared above this constant, so referencing
// it there would read a temporal-dead-zone binding at module load. Adding a
// severity here therefore widens the counted-bucket pattern and the clean
// declaration test but leaves the uncounted-heading detector blind to it —
// update that regex in the same change.
const COUNTED_SEVERITIES = ["critical", "important"] as const;

// The counted finding buckets a review reports, e.g. `### Important Issues (2)`.
// Ally numbers findings within a bucket from 1, and its ledger entries name
// that same (severity, index) pair, so these counts enumerate exactly which
// finding identities a head raised.
//
// Line-anchored and indentation-bounded like every other structural pattern
// here, which this one was missing (BLO-32443). Unanchored it read a bucket
// heading quoted mid-sentence inside an inline-code span as a verdict, and
// withoutFencedCodeBlocks cannot help: it strips *fenced* spans only, and
// hasActionablePrReviewFeedback unions the raw and stripped readings anyway,
// so an inline span is scanned on both passes. Measured on paperclip#1681
// `c57fafa`, where Ally declared 0 Critical / 0 Important and the gate went
// red 11 seconds later on `### Important Issues (1)` typed as an illustration
// of a truncation failure mode.
//
// That makes this the one pattern whose false positive is self-referential: a
// review of this file must quote bucket headings to say anything useful, so
// unanchored it gates its own PR — and the PR fixing it, and BLO-31446's.
//
// Anchoring narrows on *position*, which is the property that separates a
// verdict from a quotation. Stripping inline code before scanning would not:
// it would also drop a real finding a reviewer happened to format as code,
// which is the fail-open direction this module must never take (BLO-29711).
//
// The marker group repeats so a blockquoted heading
// (`> ### Important Issues (1)`) still reads — quoting for emphasis is not
// quoting as an example. UNCOUNTED_FINDINGS_HEADING_REGEX permits one such
// run only, and the two therefore leave a gap: `> ### Critical Issues`,
// blockquoted *and* uncounted, is matched by neither. That is pre-existing
// and deliberately unchanged here, but it is the case a future unification
// would silently alter, so weigh it before merging the two patterns.
//
// Every separator is horizontal (`[ \t]`), never `\s`, because `\s` crosses a
// newline and an anchor that only pins the *start* of the match is not
// line-local: `### Critical\nIssues (1)` read as a counted bucket. Worse, the
// two patterns then disagreed — on `### Critical Issues\n(0)` this one saw a
// zero bucket while UNCOUNTED_FINDINGS_HEADING_REGEX, whose
// `(?![*_]*[ \t]*\()` lookahead cannot see a paren across a newline, saw an
// uncounted heading and blocked. That contradiction is the exact failure the
// header above warns about, so both now read horizontal whitespace only and
// classify such a body the same way.
//
// The marker run is `(?:[#>][ \t]*)*` — one `[#>]` per iteration — and not
// `(?:[#>]+[ \t]*)*`. The latter is `(x+)*`, a nested quantifier over a
// non-empty group: a line opening with a run of `#`/`>` that then fails the
// rest of the pattern drives the engine through all 2^(n-1) ways of splitting
// that run, so `"#".repeat(40) + "x"` took 757ms here against 0.1ms for this
// form. That is reachable from unclamped webhook input on a single-threaded
// API, so it stalls the event loop rather than one request. Consuming exactly
// one marker per iteration removes the ambiguity; the accepted language is
// unchanged, since a run of markers is still matched one character at a time.
const COUNTED_FINDINGS_BUCKET_PATTERN = new RegExp(
  String.raw`(?:^|\n)${NOT_INDENTED_CODE} {0,3}(?:[#>][ \t]*)*(?:(?:[-*+]|\d+[.)])[ \t]+)?[*_]*(${COUNTED_SEVERITIES.join("|")})[ \t]+Issues\b[*_]*[ \t]*\((\d+)\)`,
  "gi",
);

// The same buckets, but only where the review *emits* one as a heading of its
// own — the form that states what this review found, as opposed to a sentence
// mentioning what some earlier pass found.
//
// proseCountContradicting must not share the unanchored pattern above.
// `extractAllyReportedFindingRefs` wants a superset and over-matching there
// only carries extra findings forward; here over-matching fails a *clean*
// review closed, which is the false red this row exists to retire. A sentence
// such as "the previous pass reported Critical Issues (2)" reads as a
// contradiction of a block stating zero, and so does a blockquoted or
// inline-code bucket — which is why every sibling pattern in this file carries
// its own `(?![ \t]*>)` and indentation bound, and this one now does too.
//
// Strict because the emitted form measured strict: across six recent PRs'
// Ally bodies, all 64 genuinely emitted buckets are `### <Severity> Issues
// (N)` — heading, line-anchored, bucket ending the line — and every match that
// was not one of those was prose, a fenced example, a blockquote, or inline
// code. Emphasis is allowed around the heading because Ally has chosen it
// elsewhere.
//
// The backstop is therefore partial, and the cost is more than "the rule stops
// firing". A readable block stating zero is trusted over every form this does
// not read, and each form below blocks the same body *without* a block. So the
// block makes such a body less blocking than no block at all (Ally, #1721 at
// 2dfdfafe, supplementary Important):
//   - a list-item bucket: `- Critical Issues (2)`, `1. Critical Issues (2)`
//   - a bucket with trailing text: `### Critical Issues (2) — see inline comments`
//   - an uncounted heading: `### Critical Issues`, `**Critical Issues**`
//   - a blockquoted bucket: `> ### Critical Issues (2)`
// The first two are in COUNTED_FINDINGS_BUCKET_PATTERN's language and the third
// is in UNCOUNTED_FINDINGS_HEADING_REGEX's. Each needs the producer to
// contradict itself, so this is defence in depth behind the block, not the
// primary control. It is not widened here, for two reasons. The false-red rate
// of these forms on emitted clean reviews has not been measured the way the
// 64-bucket sample above was, and the blockquote form is a measured false red.
// Also, this is not one pattern: the sweep's EMITTED_BUCKET_PATTERN and the
// auditor's EMITTED_BUCKET_RE mirror it, and a gate that reds a body the sweep
// reads as attested suppresses the re-request that would clear it. Widen all
// three together or none. "states its uncovered bucket form" in
// server/src/__tests__/ally-review-verdict-block.test.ts pins this list.
//
// `(?:^|\n)` ... `(?=\n|$)` with no `m` flag, for the reason given at
// PRIOR_FINDING_DISPOSITION_PATTERN: under `m` a bucket terminated by U+2028
// counted here and not in the sweep, so the gate went red on a contradiction the
// sweep could not see and never re-requested the review that would clear it.
const EMITTED_COUNTED_FINDINGS_BUCKET_PATTERN = new RegExp(
  String.raw`(?:^|\n)${NOT_INDENTED_CODE}(?![ \t]*>) {0,3}(?:#{1,6}[ \t]*)?[*_]{0,3}` +
    String.raw`(Critical|Important)[ \t]+Issues[ \t]*[*_]{0,3}[ \t]*\((\d+)\)[*_]{0,3}[ \t]*(?=\n|$)`,
  "gi",
);

// The severities that block a merge, named once so the structured path and the
// prose path cannot disagree about the vocabulary. The prose readers get this
// bound for free from COUNTED_FINDINGS_BUCKET_PATTERN's alternation, which
// enumerates the two blocking buckets and no others; the block reader has no
// such pattern to inherit it from, so it consults this set explicitly.
//
// Naming it matters because the two paths acquire the bound by different
// means. Ally's template mandates a third count, `suggestions`, so a block
// reader that blocks on "any positive count" reds the *most common* review
// shape — clean, with suggestions — while the prose reader it replaces calls
// the same review clean. The divergence also reaches extractAllyReportedFindingRefs:
// a `suggestions` ref can never be retired, because the ledger vocabulary only
// ever dispositions Critical/Important, so the head would carry forever. That
// is the unretirable trap BLO-31446/BLO-31947 exist for, and reintroducing it
// through the new path would make this replacement worse than the prose
// parsing it retires.
//
// A severity added here must be one Ally's ledger can name in a disposition,
// or it re-opens the unretirable carry from the other direction.
const BLOCKING_SEVERITIES: ReadonlySet<string> = new Set(["critical", "important"]);

// A finding count is a review's tally of one bucket, not an arbitrary integer.
// Both ref loops in extractAllyReportedFindingRefs enumerate 1..count, so an
// unbounded count is a hang: `1e100` from a structured block, `(99999999999)`
// from a prose bucket heading. The structured path rejects anything past this
// (fail closed, the producer is ours); the prose path clamps, because there the
// refs are already a deliberate superset and a review with 1000 open findings
// in one bucket is not a shape worth reddening a PR over.
const MAX_VERDICT_FINDING_COUNT = 1000;

// The full vocabulary a structured `findings` object may name. Derived from
// BLOCKING_SEVERITIES so the subset relation cannot drift: adding a blocking
// severity above automatically makes it readable here, and the only extra is
// `suggestions`, which reads but never blocks.
//
// Anything outside this set makes the block `unreadable` — see asSeverityCounts
// for why dropping an unknown key is a fail-open rather than a nicety.
const VERDICT_SEVERITIES: ReadonlySet<string> = new Set([...BLOCKING_SEVERITIES, "suggestions"]);

// Ally's disposition vocabulary is three words: `fixed` and
// `no-longer-applicable` retire a prior finding, `still-present` asserts it
// stands. That matches scripts/check-ally-review-consistency.mjs, which treats
// `still-present` alone as a blocking verdict (I2c). `no-longer-applicable`
// means the finding does not apply to this code — often that it was incorrect
// as filed — so it retires without implying anything changed.
//
// An unrecognized verb deliberately does NOT retire. The failure modes are
// asymmetric: failing closed on a new verb leaves a PR visibly red until
// someone updates this set, while failing open would silently clear a live
// finding, which is the outcome this gate exists to prevent. The omission of
// `no-longer-applicable` here was itself caught that way — as a red gate,
// rather than as a merged regression.
const RESOLVED_PRIOR_DISPOSITIONS = new Set(["fixed", "no-longer-applicable"]);

// The verb that asserts a prior finding still stands. Kept separate from the
// unrecognized case so callers can tell them apart: a head held red by
// `still-present` is self-explanatory, whereas one held red by a verb nobody
// taught this parser is a mystery worth naming.
const BLOCKING_PRIOR_DISPOSITIONS = new Set(["still-present"]);

// The verb for a finding the reviewer accepts as real and has deliberately
// deferred to a follow-up issue (BLO-36903). Before it existed, that state had
// no truthful spelling: `fixed` and `no-longer-applicable` are both false of a
// live defect, and `still-present` — the only honest option left — blocks. So
// Ally's own recommended landing path ("track it on a follow-up and land") was
// unreachable through the ledger, and the residual had to be demoted to prose,
// which is exactly where a record stops being auditable.
//
// It is a THIRD kind rather than a member of RESOLVED_PRIOR_DISPOSITIONS, and
// that distinction is the whole point: `retires` means the defect is gone,
// `defers` means it is still there and someone decided to ship anyway. Both
// stop holding a PR red; only one of them is clean. Callers that collapse the
// two lose the ability to tell a human approver which happened, which AC2 of
// BLO-36903 exists to prevent.
//
// Companion contract change, in Ally's own instructions: a `tracked` item is
// NOT mirrored into the current head's counted bucket, where `still-present`
// is. That mirroring is what actually holds a current head red — the gate
// short-circuits on a non-zero bucket before it ever reads the ledger — so the
// verb alone would have changed nothing on the shape that motivated it. The
// ledger keeps the record; the bucket stops asserting a fix is owed.
const DEFERRED_PRIOR_DISPOSITIONS = new Set(["tracked"]);

/** One finding, identified the way Ally's ledger identifies it. */
export interface AllyFindingRef {
  severity: string;
  /** 1-based position within its severity bucket. */
  index: number;
}

export interface AllyDispositionedPriorFinding extends AllyFindingRef {
  /** As written by Ally — abbreviated, so callers must compare by prefix. */
  shortSha: string;
}

/**
 * What a ledger verb does to the finding it names.
 *
 * `unrecognized` is not an error state — it is the fail-closed branch. It
 * exists as its own kind purely so a gate can say *why* a finding was not
 * retired instead of leaving a silently unexplained red.
 *
 * `defers` and `retires` both stop a finding holding a PR red, and are
 * deliberately not merged: `retires` asserts the defect is gone, `defers`
 * asserts it is still there and was accepted. A caller that treats them alike
 * reports a deferral as clean, which is the misstatement BLO-36903 filed.
 */
export type PriorDispositionKind = "retires" | "defers" | "blocks" | "unrecognized";

export interface AllyPriorFindingDisposition extends AllyDispositionedPriorFinding {
  /** The verb exactly as written, lowercased. */
  disposition: string;
  kind: PriorDispositionKind;
}

export function classifyPriorDisposition(disposition: string): PriorDispositionKind {
  const verb = disposition.trim().toLowerCase();
  if (RESOLVED_PRIOR_DISPOSITIONS.has(verb)) return "retires";
  if (DEFERRED_PRIOR_DISPOSITIONS.has(verb)) return "defers";
  if (BLOCKING_PRIOR_DISPOSITIONS.has(verb)) return "blocks";
  return "unrecognized";
}

/**
 * Every prior-finding ledger entry in this review, classified.
 *
 * The single parse point for the ledger. Callers filter by `kind` rather than
 * calling separate extractors, so the retiring and non-retiring views cannot
 * drift on what counts as an entry.
 *
 * Ally re-states each earlier finding it has re-examined under a "Prior
 * Findings Dispositioned" heading, naming the head the finding was raised
 * against plus its severity and index. That is a direct assertion about a
 * specific earlier finding, which is why a `retires` entry can disposition one
 * that a merely clean review of an unrelated head cannot. Severity and index
 * are carried because a head can raise several findings and a ledger may
 * retire only some of them.
 */
export function extractAllyPriorFindingDispositions(
  body: string | null | undefined,
): AllyPriorFindingDisposition[] {
  // Structured dispositions carry head/severity/index/verb as discrete fields,
  // so the four prose shapes that silently dropped whole ledger bullets
  // (bolded verb, comma instead of a dash, hyphenated severity, a trailing
  // parenthetical) cannot arise. The prose fallback below now reads the bolded
  // verb too (BLO-42492); the other three still drop their bullet there, which
  // is why a block remains the only shape with no reader gap. The verb
  // vocabulary is unchanged: a verb arriving as a field is still classified by
  // classifyPriorDisposition, so an unknown one still fails closed rather than
  // retiring anything.
  const block = parseAllyVerdictBlock(body);
  if (block.kind === "ok") {
    return block.verdict.dispositions.map((entry) => ({
      shortSha: entry.head,
      severity: entry.severity,
      index: entry.index,
      disposition: entry.verb,
      kind: classifyPriorDisposition(entry.verb),
    }));
  }
  if (block.kind === "unreadable") return [];
  const text = emittedReviewText(body);
  if (text === null) return [];
  const entries: AllyPriorFindingDisposition[] = [];
  for (const [, shortSha, severity, index, disposition] of text.matchAll(
    PRIOR_FINDING_DISPOSITION_PATTERN,
  )) {
    const verb = disposition!.toLowerCase();
    entries.push({
      shortSha: shortSha!.toLowerCase(),
      severity: severity!.toLowerCase(),
      index: Number(index),
      disposition: verb,
      kind: classifyPriorDisposition(verb),
    });
  }
  return entries;
}

/**
 * How many prior findings this review accepts as tracked on a follow-up.
 *
 * Deliberately NOT a filter over extractAllyPriorFindingDispositions. On a
 * current-head review a `defers` entry retires nothing; it downgrades a clean
 * verdict to a deferred one, so it is a *detecting* predicate (see the file
 * header). Emitted-only would fail open: Ally's template puts `Reviewed head:`
 * above the findings and the ledger below them, so an unbalanced fence opened
 * in between blanks the ledger while the attestation survives, and a head whose
 * residual was accepted reads as `clean` -- the misstatement BLO-36903 exists
 * to prevent. The cost is a false deferral for a fenced example ledger:
 * visible and recoverable, where a false clean is neither. Same trade the
 * `blocks` clause in carriesBlockingFeedback makes.
 *
 * Reads the raw body alone because, for this pattern, raw already is the more
 * conservative reading: PRIOR_FINDING_DISPOSITION_PATTERN is line-anchored and
 * uses horizontal separators only, so blanking fenced lines can remove a match
 * but never create one. Revisit that if the pattern ever gains a `\s`.
 */
export function countAllyDeferredPriorFindings(body: string | null | undefined): number {
  if (typeof body !== "string") return 0;
  return Array.from(body.matchAll(PRIOR_FINDING_DISPOSITION_PATTERN)).filter(
    (match) => classifyPriorDisposition(match[4]!) === "defers",
  ).length;
}

/**
 * The findings a review reports, as the identities Ally's ledger would use, or
 * `null` when they cannot be enumerated.
 *
 * `null` is returned when the body carries no counted bucket at all — its
 * blocking feedback came from an uncounted heading or from prose such as
 * `changes requested`, neither of which yields identities a ledger could name.
 * A caller deciding whether every finding has been retired must treat that as
 * "unknown", not as "none".
 *
 * Reads the raw body as well as the fence-stripped one and keeps whichever
 * bucket is larger, for the same reason hasActionablePrReviewFeedback does.
 * Enumerating from stripped text alone fails open: an unbalanced fence blanks
 * everything after it, so a bucket *following* one disappears, and
 * isFullyDispositioned then retires the whole head once the surviving subset is
 * retired — silently clearing the findings the fence swallowed.
 *
 * Neither source subsumes the other, so both are read rather than just the raw
 * one. Blanking a line can only remove a bucket, but the pattern's `\s+` spans
 * newlines, so blanking an interposed line can also *join* two lines into a
 * bucket that the raw text does not contain:
 *
 *     Critical
 *     ```ts        <- blanked, along with its closing fence
 *     x
 *     ```
 *     Issues (2)
 *
 * Raw finds no bucket there; stripped finds `Critical Issues (2)`. The fence
 * has to be *closed* for this: left open it swallows `Issues (2)` as well and
 * both readings find nothing, which is why the open-fence version of this
 * example does not demonstrate the join it was meant to.
 */
export function extractAllyReportedFindingRefs(
  body: string | null | undefined,
): AllyFindingRef[] | null {
  // Counts as fields, so the raw/stripped max below — which exists purely to
  // stop a fence from swallowing a bucket — has nothing to guard against.
  const block = parseAllyVerdictBlock(body);
  if (block.kind === "ok") {
    const refs: AllyFindingRef[] = [];
    for (const [severity, count] of block.verdict.findings) {
      // Only the blocking severities have finding identities a ledger entry
      // can retire. Minting a ref for `suggestions` would carry the head
      // forever, since no disposition verb ever names one.
      if (!BLOCKING_SEVERITIES.has(severity)) continue;
      for (let index = 1; index <= count; index += 1) refs.push({ severity, index });
    }
    return refs;
  }
  // `unreadable` deliberately falls through to the prose enumeration below, for
  // the reason spelled out in hasActionablePrReviewFeedback: a block we cannot
  // read must not reduce what the gate blocks on. These two have to move
  // together — the carried-finding path asks *both* whether a review blocks and
  // which identities it raised, so a body that blocks here while enumerating
  // `null` there would carry a head no ledger entry could ever retire.
  const raw = reviewBody(body);
  if (raw === null) return null;

  // Highest count seen per severity, across both readings. Findings are
  // identified by (severity, index), so a bucket of N contributes indices
  // 1..N; taking the maximum yields a superset of either reading alone.
  const highestCount = new Map<string, number>();
  for (const text of [raw, withoutFencedCodeBlocks(raw)]) {
    for (const [, severity, count] of text.matchAll(COUNTED_FINDINGS_BUCKET_PATTERN)) {
      const key = severity!.toLowerCase();
      highestCount.set(
        key,
        Math.min(Math.max(highestCount.get(key) ?? 0, Number(count)), MAX_VERDICT_FINDING_COUNT),
      );
    }
  }
  if (highestCount.size === 0) return null;

  const refs: AllyFindingRef[] = [];
  for (const [severity, count] of highestCount) {
    for (let index = 1; index <= count; index += 1) refs.push({ severity, index });
  }
  return refs;
}

export interface ActionableFeedbackOptions {
  /**
   * Whether a `still-present` ledger entry counts as blocking feedback.
   *
   * Defaults to true, which is the question every live caller asks: "does this
   * review say a finding is unresolved right now?" — and an assertion that a
   * prior finding still stands says exactly that.
   *
   * The carry-forward enumeration asks a narrower question, "which findings did
   * *this head* raise?", and passes false. A ledger entry names a finding from
   * an earlier head, and that head is enumerated on its own account, so
   * counting it here would attribute the block to a review whose own buckets
   * are empty. That misattribution is not merely cosmetic: a 0/0 body yields no
   * finding identities, so `isFullyDispositioned` is permanently false for it
   * and no later ledger entry could ever retire the head this named — the
   * unretirable carry-forward BLO-31446 exists to remove.
   */
  readonly countInheritedLedgerAssertion?: boolean;
}

function carriesBlockingFeedback(text: string, options?: ActionableFeedbackOptions): boolean {
  // Shares COUNTED_FINDINGS_BUCKET_PATTERN with extractAllyReportedFindingRefs
  // so the two cannot drift: a body this function reads as "no findings" is
  // exactly one that yields no finding identities there.
  const zeroedSeverities = new Set<string>();
  for (const [, severity, count] of text.matchAll(COUNTED_FINDINGS_BUCKET_PATTERN)) {
    if (Number(count) > 0) return true;
    zeroedSeverities.add(severity!.toLowerCase());
  }
  const declaresNoFindings = COUNTED_SEVERITIES.every((severity) => zeroedSeverities.has(severity));

  if (UNCOUNTED_FINDINGS_HEADING_REGEX.test(text)) return true;
  if (/(?:^|\n)[ \t]*decision[ \t]*:[ \t]*changes_requested[ \t]*(?=\n|$)/i.test(text)) return true;
  if (hasNonNegatedMatch(text, /\bchanges\s+requested\b/i)) return true;
  if (hasNonNegatedMatch(text, /\brequest(?:ed|s)?\s+changes\b/i)) return true;
  // A `still-present` ledger entry positively asserts that a prior finding
  // stands, which is a statement about this head exactly as a non-zero bucket
  // is — so it belongs here among the hard signals rather than as a carve-out
  // in `declaresNoFindings`. As a carve-out it only ever suppressed the
  // `return false` below, leaving the prose fallback to decide; on any body
  // whose prose lacks the fallback's trigger tokens the assertion was silently
  // ignored. Measured against the three shapes: `still-present` alongside the
  // usual "No Critical issues to fix before merge." boilerplate blocked, but
  // the same entry under a `Recommended Action` reading "Nothing to address."
  // — or under no `Recommended Action` at all, or in a body declaring no
  // counted bucket — read clean. Only `blocks` is consulted, so an
  // unrecognized verb still clears here (see RESOLVED_PRIOR_DISPOSITIONS for
  // why that asymmetry with the carry-forward path is deliberate).
  //
  // The contract says a still-standing finding is mirrored into the current
  // buckets, which would make a count non-zero and return true above; this is
  // the defence for when that mirroring is omitted. It matters because
  // evaluateCommentReviewGate short-circuits on a current-head attestation
  // before consulting the carry-forward, so nothing else re-examines the entry.
  //
  // Matched against the `text` passed in rather than delegated to
  // extractAllyPriorFindingDispositions, which re-applies emittedReviewText
  // internally. Delegating made both passes of hasActionablePrReviewFeedback
  // read stripped text, so the raw pass bought nothing here while the bucket
  // signal beside it genuinely read raw — and an unbalanced fence anywhere
  // above the ledger blanks it to end of body, dropping the entry and letting
  // the raw pass's intact 0/0 clear the gate. This clause is a *blocking*
  // predicate, so it belongs to the detecting group (emitted and raw), not the
  // retiring group (emitted only); see the header at :26-32. The cost is that
  // a fenced paste of a ledger now blocks, which is the false red :486-492
  // already accepts and which the bucket clause already pays.
  if (
    options?.countInheritedLedgerAssertion !== false &&
    Array.from(text.matchAll(PRIOR_FINDING_DISPOSITION_PATTERN)).some(
      (match) => classifyPriorDisposition(match[4]!) === "blocks",
    )
  ) {
    return true;
  }

  // The prose fallback below is a heuristic for reviews that carry no counted
  // bucket at all. Ally's own clean-review boilerplate supplies its exact
  // trigger tokens, so running it against a review that has already declared
  // both buckets zero misreads an approval as a blocking finding -- observed on
  // five real bodies across two repos, each phrasing the negation differently:
  //
  //   "1. No Critical issues to fix before merge."                    paperclip#1618
  //   "1. No Critical or Important issues -- nothing to fix before merge."
  //                                                                   multicast#589
  //   "1. Fix Critical issues before merge. _(None.)_"                paperclip#1605
  //
  // Two candidate narrowings were considered and both fail on a real body.
  // A negation guard cannot fix this: hasNonNegatedMatch only inspects the
  // preceding words within a sentence, so the paperclip#1605 body's trailing
  // "(None.)" is invisible to it however the cue list is tuned. Confining the
  // [\s\S]{0,400} spans to one paragraph fails on paperclip#1651, where the
  // three tokens are three unrelated list items -- the heading, then "fix" as a
  // noun naming the PR, then a "before merging" belonging to a rebase
  // instruction. Every token there is used in good faith, so no lexical rule
  // can separate them.
  //
  // Precedence is the fix: an explicit 0/0 is a definitive statement by the
  // reviewer and outranks a guess made from prose. Every signal above stays
  // live, so a review that explicitly requests changes still blocks at 0/0.
  //
  // Measured twice against the Ally consolidated reviews on the 25 most recent
  // Blockcast/paperclip pull requests. The window slides, so the counts are
  // dated rather than fixed: 7 of 68 flipped when the clause was written, 5 of
  // 62 on re-measurement. Every flip in both runs was true -> false and yielded
  // zero finding identities; none flipped the other way, and every review
  // carrying a counted finding still blocked.
  //
  // The durable form of that result, which does not slide: over the whole
  // corpus this function's verdict is exactly "the body declares at least one
  // counted finding" -- no review is actionable without one, and none carrying
  // one clears. See BLO-31446.
  if (declaresNoFindings) return false;

  return /\bRecommended\s+Action\b[\s\S]{0,400}\bfix\b[\s\S]{0,400}\bbefore\s+merg(?:e|es|ed|ing)\b/i.test(text);
}

/**
 * Why a review was NOT routed as actionable feedback.
 *
 * These names are a diagnostic contract, not free text: they are logged and
 * returned on the webhook's review-delivery path so a no-wake can be read off
 * a named reason instead of inferred from the ABSENCE of a
 * `github_pr_review_feedback` comment (BLO-30420). Inference-by-absence is
 * what made frr#61 undiagnosable for weeks — silence looks identical whether
 * the classifier declined the review, the issue was in a suppressing status,
 * or the delivery never arrived.
 *
 * The Ally-specific reasons exist because the two of them fail in opposite
 * directions and must not be collapsed:
 *
 *   - `ally_review_findings_all_zero` is the HEALTHY no-op. Ally emitted its
 *     buckets and every one of them is zero, so there is genuinely nothing to
 *     route. Named for the predicate and not for a history: the commonest
 *     emission is a first-ever clean review that never raised a finding at
 *     all, so a name like `all_retired` would imply a disposition that did not
 *     happen on the majority of the lines it labels. Both the structured
 *     verdict block and the prose headings report it, distinguished by
 *     `predicate` rather than by a second reason — the reason is the taxonomy,
 *     the predicate is the deciding code.
 *   - `ally_review_findings_unenumerable` is a SUSPECT no-op. Ally's heading
 *     was recognised but the body carries no counted bucket at all, which a
 *     complete Ally review never does. It is the signature of a body that was
 *     truncated before classification — exactly frr#61, whose
 *     `Critical Issues (0)`/`Important Issues (1)` headings sit at bytes
 *     4248/4273, past the old 4096-byte clamp. Seeing this reason on a review
 *     that also dispositions prior findings means the classifier read a
 *     fragment, not that the review was clean.
 *
 *     frr#61 itself no longer lands here: its first disposition is
 *     `still-present` and survives the clamp, and BLO-31446 made a
 *     still-present ledger entry a hard blocking signal, so the specimen now
 *     routes as actionable before reaching this branch. The reason stays for
 *     the same truncation carrying no such assertion — the shape above with
 *     every prior finding retired.
 *
 * The runtime value is the source of truth and the type is derived from it, so
 * a test can enumerate the taxonomy instead of hand-copying it.
 *
 * Spelled this way rather than as a hand-written union because the delegation
 * guard in github-webhook.test.ts asserts that its body set reaches every
 * reason. Against a copied five-element literal that assertion matched the
 * union by coincidence: adding a sixth member left it green with the new
 * reason unreachable from any body — the "guard with no failing mutation"
 * shape (BLO-34263) the guard itself exists to remove, recurring one level up.
 * Derived from the const, a new member reds that test until a body selects it.
 *
 * So do not collapse this back into a bare union. Order is irrelevant (the
 * assertion sorts); membership is the contract.
 */
export const PR_REVIEW_NON_ACTIONABLE_REASONS = [
  "review_body_absent",
  "review_body_empty",
  "ally_review_findings_unenumerable",
  "ally_review_findings_all_zero",
  "review_no_blocking_feedback",
] as const;

/** See {@link PR_REVIEW_NON_ACTIONABLE_REASONS} for the taxonomy. */
export type PrReviewNonActionableReason = (typeof PR_REVIEW_NON_ACTIONABLE_REASONS)[number];

/**
 * The actionability verdict plus the exact predicate that selected it.
 *
 * `predicate` names the code that decided, so a log line answers "why" without
 * a reader re-deriving the classifier by hand.
 */
export type PrReviewActionabilityDecision =
  | { actionable: true; predicate: string }
  | { actionable: false; reason: PrReviewNonActionableReason; predicate: string };

/**
 * Classify a formal or comment-shaped review, naming the deciding predicate.
 *
 * `hasActionablePrReviewFeedback` delegates here so the boolean the wake path
 * routes on and the reason the diagnostic reports are computed once, from the
 * same branches. Duplicating the predicate to "just add logging" is how the
 * two drift into disagreeing about the same body.
 */
export function classifyPrReviewActionability(
  body: string | null | undefined,
  state?: string | null,
  options?: ActionableFeedbackOptions,
): PrReviewActionabilityDecision {
  const normalizedState = state?.trim().toLowerCase();
  if (normalizedState === "changes_requested" || normalizedState === "changes-requested") {
    return { actionable: true, predicate: "reviewState=changes_requested" };
  }
  if (typeof body !== "string") {
    return { actionable: false, reason: "review_body_absent", predicate: "typeof body !== 'string'" };
  }

  // With a structured block, the counts and the ledger decide and nothing else
  // is consulted. This is the AC-3 half of BLO-32695: `blocking_finding`
  // becomes reachable only from a finding Ally actually counted or a ledger
  // entry Ally actually wrote, never from prose that merely reads as
  // actionable. The clauses below stay for block-less bodies, where dropping
  // them would fail open.
  const block = parseAllyVerdictBlock(body);
  if (block.kind === "ok") {
    for (const [severity, count] of block.verdict.findings) {
      if (BLOCKING_SEVERITIES.has(severity) && count > 0) {
        return { actionable: true, predicate: `allyVerdictBlock.findings.${severity} > 0` };
      }
    }
    // The structured twin of the prose ledger clause at :1102, and it is load
    // bearing for the same reason that one is: the contract says a
    // still-standing finding is mirrored into the current buckets, and this is
    // the defence for when that mirroring is omitted. Deciding from `findings`
    // alone made a block stating `{"critical":0}` beside a ledger entry saying
    // a prior Critical is `still-present` return false, and
    // `evaluateCommentReviewGate` short-circuits on a current-head attestation
    // before consulting the carry-forward, so nothing downstream re-examined
    // it: `pr-comment-review-gate.ts:596` forHead truthy -> here -> false ->
    // `success`/`clean`. That was a fail-open regression against master, where
    // the identical body without a block blocks via :1102, and a live reader
    // disagreement besides — `check-ally-review-consistency.mjs` reads the
    // same block as blocking and raises I2c. Found in peer review of #1721 at
    // 8e6e84bd. Gated on the same option as the prose clause so the
    // carry-forward enumeration keeps asking its narrower question.
    if (
      options?.countInheritedLedgerAssertion !== false &&
      block.verdict.dispositions.some((entry) => classifyPriorDisposition(entry.verb) === "blocks")
    ) {
      return { actionable: true, predicate: "allyVerdictBlock.dispositions has a verb classifying as blocks" };
    }
    // The structured surface's healthy no-op. It reports the same reason as the
    // prose surface below rather than a block-specific name, because the reason
    // is the taxonomy ("Ally counted its findings and none of them block") and
    // `predicate` is where the deciding code is named — that split is why the
    // reason set does not have to grow every time a new surface learns to
    // answer the same question. It cannot be `unenumerable`: that reason exists
    // for a body whose buckets could not be read at all, which a parsed block
    // rules out. Reached without consulting prose by design: the block
    // short-circuits, so the `hasAllyConsolidatedReviewHeading` naming below is
    // for block-less bodies only.
    return {
      actionable: false,
      reason: "ally_review_findings_all_zero",
      predicate: "allyVerdictBlock parsed && every blocking-severity count === 0 && no blocking ledger entry",
    };
  }
  // An unreadable block falls through to prose rather than answering "no
  // finding". Returning false here was a fail-open regression against master,
  // found in peer review of #1721 at 97b4ddd1: `evaluateCommentReviewGate`
  // catches an unreadable block under its own outcome, but that branch is
  // head-scoped, so a review of an *earlier* head became invisible and the
  // finding it carried was not carried. Same body, same prose, same finding,
  // with only the block varying:
  //
  //     prose only (master)        -> failure/carried_finding
  //     prose + well-formed block  -> failure/carried_finding
  //     prose + malformed block    -> success/not_evaluated   <- the hole
  //
  // The trigger is the upgrade path this file documents, not contrived damage:
  // a version bump makes every body unreadable until the rollout catches up,
  // and then one push past the reviewed head turns the red green with the
  // Critical still open — BLO-29711's direction, in the direction the author
  // benefits from. So this is the module's own rule ("quoted text may never
  // reduce what the gate blocks on") one layer out: an unreadable block may not
  // reduce it either. Falling through costs at most a false red, which is
  // visible and recoverable, and it is what master already does with the same
  // prose.
  //
  // Asymmetric with extractAllyReviewedHeadSha, which still returns null here,
  // and the asymmetry is the point: an unreadable verdict may still *carry* a
  // finding, but it may never *retire* one. Attesting is how a review disposes
  // of a prior head, so a body we could not parse must not be able to.
  //
  // AC-3 is intact. It forbids reaching `blocking_finding` from a failure to
  // parse *prose* — a clean body the regex could not read. This path is the
  // opposite: prose that positively states a count, on a body whose structured
  // block is the part that failed. At the head under evaluation the
  // unreadable_verdict branch still runs first and still wins.
  const text = reviewBody(body)!.trim();
  if (!text) {
    return { actionable: false, reason: "review_body_empty", predicate: "reviewBody(body).trim() === ''" };
  }

  // Deliberately the one predicate that reads the raw body as well as the
  // fence-stripped one, and blocks if *either* says so. Everywhere else,
  // ignoring quoted text fails safe; here it would fail open — an unbalanced
  // fence blanks the rest of the body, and a dropped finding silently clears a
  // PR. A quoted finding costs a false red, which is visible and recoverable;
  // a missed one is neither. Same asymmetry that keeps an unrecognized ledger
  // verb from retiring a finding.
  if (carriesBlockingFeedback(text, options)) {
    return { actionable: true, predicate: "carriesBlockingFeedback(rawBody)" };
  }
  if (carriesBlockingFeedback(withoutFencedCodeBlocks(text), options)) {
    return { actionable: true, predicate: "carriesBlockingFeedback(withoutFencedCodeBlocks(body))" };
  }

  // Not actionable. Name which shape of not-actionable it is. Only reachable
  // when no bucket exceeded zero, so extractAllyReportedFindingRefs is either
  // null (no bucket parsed at all) or empty (every bucket was zero) — it reads
  // the same two texts and the same pattern as carriesBlockingFeedback.
  if (hasAllyConsolidatedReviewHeading(text)) {
    const refs = extractAllyReportedFindingRefs(text);
    if (refs === null) {
      return {
        actionable: false,
        reason: "ally_review_findings_unenumerable",
        predicate: "hasAllyConsolidatedReviewHeading && extractAllyReportedFindingRefs === null",
      };
    }
    return {
      actionable: false,
      reason: "ally_review_findings_all_zero",
      predicate: "hasAllyConsolidatedReviewHeading && every counted findings bucket === 0",
    };
  }
  return {
    actionable: false,
    reason: "review_no_blocking_feedback",
    predicate: "!carriesBlockingFeedback(rawBody | strippedBody)",
  };
}

/** Return whether a formal or comment-shaped review contains blocking feedback. */
export function hasActionablePrReviewFeedback(
  body: string | null | undefined,
  state?: string | null,
  options?: ActionableFeedbackOptions,
): boolean {
  return classifyPrReviewActionability(body, state, options).actionable;
}
