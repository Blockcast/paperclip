/**
 * Merge-visible gate for Ally's comment-shaped PR reviews (BLO-21907).
 *
 * GitHub considers only APPROVED/CHANGES_REQUESTED pull_request_review objects
 * for reviewDecision. Ally reviews its own App-authored pull requests, which it
 * cannot formally approve or request changes on, so its Critical/Important
 * findings otherwise have no effect on merge eligibility.
 *
 * "Comment-shaped" is about the *review state*, not the API surface. Ally
 * carries that review as either a `COMMENTED` pull_request_review or a plain
 * issue comment, and both are read here — reading only issue comments left this
 * gate unable to observe any real review (BLO-29711).
 */
import { loadConfig } from "../config.js";
import type { Db } from "@paperclipai/db";
import {
  enqueueCoalescedGateReevaluation,
  GithubStatusKeyLost,
  withGithubStatusDeliveryLock,
  type GithubStatusFence,
} from "./github-status-delivery-outbox.js";
import {
  countAllyDeferredPriorFindings,
  extractAllyPriorFindingDispositions,
  extractAllyReportedFindingRefs,
  extractAllyReviewedHeadSha,
  allyClaimedReviewHead,
  allyVerdictReviewerLane,
  hasActionablePrReviewFeedback,
  hasAllyConsolidatedReviewHeading,
  asPublishableToken,
  parseAllyVerdictBlock,
  type AllyFindingRef,
  type AllyPriorFindingDisposition,
} from "./ally-review-detection.js";
import {
  githubFetchCommitAuthorEmail,
  githubFetchPrAuthorLogin,
  githubFetchPrHeadSha,
  githubListIssueCommentsWithTimestamps,
  githubListOpenPullRequestsForHeadSha,
  githubListPrReviewsWithTimestamps,
  githubPostCheckRun,
  githubPostCommitStatusDetailed,
  githubReviewerIdentityMatches,
  githubSharesReviewerIdentity,
  type GitHubCheckRunConclusion,
  type GitHubCommitStatusPostResult,
} from "./github-app-auth.js";

const DEFAULT_PR_REVIEWER_BOT_LOGIN = "allyblockcast[bot]";

/**
 * Join quoted tokens into at most `budget` characters, cutting BETWEEN entries.
 *
 * Slicing the joined string cuts inside a token and drops its closing quote, so
 * the author reads a name that is not the one in their ledger — the same
 * hazard `commentReviewGateRetirementDescription` refuses for the context
 * name. On the between-entries path whatever did not fit is marked with ", …",
 * because an author who fixes only the tokens shown would re-push into this
 * same red, which is the loop the carried tail exists to close. That marker is
 * scoped to that path and is NOT an invariant of this function: neither
 * fallback below can afford it, because at the worst-case budget of 21 there
 * is no room for both an entry and the 3-character reserve. There entries
 * 2..n are dropped unmarked, deliberately — spending the reserve would buy the
 * marker by losing the one token the author can actually act on.
 *
 * There is no separate standalone budget: the caller's cap is always the
 * tighter one (the unrecognized-verb lead is 63-64 characters and the shortest
 * tail is 38, so that caller hands at most 39; the unnamed-findings lead is 36,
 * so that one hands at most 66), and a second constant that never binds reads
 * as load-bearing while doing nothing.
 */
function fitQuotedTokens(quoted: string[], budget: number): string {
  const whole = quoted.join(", ");
  if (whole.length <= budget) return whole;
  const kept: string[] = [];
  let used = 0;
  for (const entry of quoted) {
    // +3 keeps room for the ", …" that marks the entries left out.
    const cost = (kept.length ? 2 : 0) + entry.length;
    if (used + cost + 3 > budget) break;
    kept.push(entry);
    used += cost;
  }
  if (kept.length) return `${kept.join(", ")}, …`;
  // The first token fits whole and was rejected only by the 3-character reserve
  // for the ", …" marker. Return it as is: eliding it would slice through its
  // closing quote when its length is exactly budget - 2 (three quotes in the
  // render, the odd-quote defect the invariant test guards) and would mark a
  // complete name as truncated while the other tokens vanish unmarked either
  // way. Below this line quoted[0].length > budget > budget - 2, so the slice
  // can no longer reach the closing quote.
  if (quoted[0].length <= budget) return quoted[0];
  // Not even the first token fits whole. Elide inside its quotes so it still
  // reads as truncated and keeps its closing quote, rather than rendering the
  // lead with no token at all.
  return budget >= 3 ? `${quoted[0].slice(0, budget - 2)}…"` : "";
}

/**
 * Which GitHub surface carried this body (PEN-4431).
 *
 * `pull_request_review` is a submitted `POST /pulls/{n}/reviews` object;
 * `issue_comment` is a plain `POST /issues/{n}/comments`. Both are read, and
 * both may RAISE a finding — a finding is a finding wherever it is written,
 * and narrowing the red direction is the one thing this module must not get
 * wrong. Only the POSITIVE routes distinguish them, because only those credit
 * a head, and crediting is where the write population matters: posting an
 * issue comment needs `issues: write`, which is a strictly larger set of
 * principals than the `pull_requests: write` a review submission needs.
 *
 * Measured before narrowing (2026-10-20, `Blockcast/paperclip`): of 83 Ally
 * consolidated-review bodies across the 40 most recent PRs and all 5 open
 * ones, 83 were review submissions and 0 were issue comments. So the credit
 * routes lose nothing real here. The issue-comment reader stays because that
 * population is a deployment fact about one repo at one time, not a property
 * of the protocol, and because it is still wanted for the red direction.
 */
export type CommentReviewGateSurface = "pull_request_review" | "issue_comment";

export interface CommentReviewGateComment {
  authorLogin: string | null | undefined;
  body: string | null | undefined;
  createdAt: string | Date;
  /**
   * Required, with no default, on purpose. A default would let a new call site
   * reach the credit routes without ever stating which surface it read, which
   * is exactly the silent re-opening this field exists to prevent.
   */
  surface: CommentReviewGateSurface;
  /**
   * An approval the stale-approval sweep dismissed (BLO-64489). Carried-finding
   * history only: it never attests the current head or raises its verdict.
   */
  sweepDismissed?: true;
}

/**
 * Why the verdict carries an `outcome` alongside `state` (BLO-29711).
 *
 * Three distinct situations previously collapsed into a bare `state: "success"`:
 * a head that was reviewed and found clean, a head nothing attests at all, and
 * a head whose review could not be established (unrecognized author, ambiguous
 * attestation). Only the first is evidence of review. Callers — and the tests
 * that pin this behavior — need to tell them apart without pattern-matching on
 * the human-readable `reason` string.
 *
 * The fail-open on "nothing attests this head" is deliberate and load-bearing:
 * this gate only observes the comment-shaped review surface, so a PR reviewed
 * via a formal `pull_request_review` legitimately has no comment to find.
 * Reporting `pending`/`failure` there would deadlock every formally-reviewed
 * PR. Proof-of-review is a separate control; this gate only makes
 * comment-shaped findings merge-visible.
 */
export type CommentReviewGateOutcome =
  /** An Ally comment attests this exact head and reports no unresolved finding. */
  | "clean"
  /**
   * An Ally comment attests this exact head, reports no finding owed a fix, and
   * its ledger accepts at least one prior finding as tracked on a follow-up.
   * Non-blocking, but deliberately not `clean`: a reader must be able to see
   * that a residual was accepted rather than fixed (BLO-36903).
   */
  | "deferred_finding"
  /** An Ally comment attests this exact head and carries an unresolved finding. */
  | "blocking_finding"
  /** No comment attests this head, but a finding from an earlier head stands undispositioned. */
  | "carried_finding"
  /**
   * The newest Ally review carries a structured verdict block this parser
   * cannot read. Distinct from every other outcome on purpose: it is neither
   * evidence of review nor evidence of a finding, and conflating it with
   * either is the misreport BLO-32695 exists to end.
   */
  | "unreadable_verdict"
  /**
   * Nothing established an *independent* comment-shaped review of this head.
   * Not evidence of review. Covers both "no comment attests it" and "the only
   * one that does is the PR author's own" (BLO-34316).
   */
  | "not_evaluated";

export type CommentReviewGateVerdict =
  | { state: "success"; outcome: "clean"; reason: string }
  | { state: "success"; outcome: "deferred_finding"; reason: string }
  | {
      state: "success";
      outcome: "not_evaluated";
      reason: string;
      /**
       * Set only on the branch that would have been `clean` had the author been
       * known. It is what lets the caller fetch the author on the one path that
       * reads it, instead of making that fetch a precondition for publishing
       * anything — see executeCommentReviewGateCheck.
       */
      authorUnknown?: true;
      /**
       * Set on exactly the two branches that WITHHOLD a positive claim, and on
       * no other `not_evaluated`: an Ally consolidated-review comment DOES
       * attest this exact head and reports no finding blocking it, and only its
       * independence from the PR author is unestablished (BLO-34316).
       *
       * It is what separates that verdict from "no comment attests this head" —
       * two `not_evaluated` outcomes that share a `state`, an `outcome` and a
       * `neutral` check-run — without anyone pattern-matching on `reason`. The
       * schedule signal `ci/ally-head-attested` reads it (see
       * `allyHeadAttestedCheckConclusion`). Nothing that decides a MERGE may
       * read it: it asserts that a comment exists, not that anyone independent
       * of the author examined the head.
       */
      headAttested?: true;
      /**
       * Set on exactly ONE of the two `headAttested` branches: the one where
       * the author IS known and shares the reviewer's identity. The sibling
       * branch (`authorUnknown`) is deliberately excluded — "we could not read
       * the author" and "the author is the reviewer" are the same verdict here
       * but not the same fact, and only the second one is a property of the
       * estate rather than of a failed read.
       *
       * Typed rather than inferred from `reason` or from the absence of
       * `authorUnknown`, for the reason `headAttested` gives: the evidence
       * probe (`evidence-truth.ts`) reads it to decide whether a missing
       * `review:ally-clean` is an actionable gap or the known App-authored
       * population (PEN-4265), and a conjunction over the other two markers
       * would silently acquire a third meaning the day another branch sets
       * them.
       *
       * Nothing that decides a MERGE may read it, for the same reason as
       * `headAttested`.
       */
      authorIsReviewer?: true;
    }
  | { state: "failure"; outcome: "blocking_finding"; reason: string; commentCreatedAt: string }
  | { state: "failure"; outcome: "unreadable_verdict"; reason: string; commentCreatedAt: string }
  | {
      state: "failure";
      outcome: "carried_finding";
      reason: string;
      commentCreatedAt: string;
      carriedFromHeadSha: string;
      /**
       * Same meaning as on `not_evaluated`, and it has to exist here too: a
       * carried finding CONSUMES the withheld positive rather than returning
       * it, so without this flag the author-blind first pass pins the verdict
       * and the caller never fetches the author — making `clean` unreachable
       * for a distinct author whose at-head attestation should have cleared
       * the carry, and leaving the self-attested tail below unrenderable.
       */
      authorUnknown?: true;
    };

function toEpochMs(value: string | Date): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

/**
 * Every candidate tied at the top of a newest-wins scan, by a lexicographic
 * numeric precedence key.
 *
 * Shared by all three scans below, which is the point of it (CTO ruling on
 * BLO-32695). Each of them used to end in `time >= best`, and each therefore
 * let array order decide the verdict whenever two comments shared a second:
 * latestAttestingAllyComment flipped clean/blocking_finding,
 * headsWithUndispositionedFinding flipped not_evaluated/carried_finding,
 * newestInScopeAllyReviewComments flipped clean/unreadable_verdict -- all
 * three reproduced in both orders, all three fail *open*. Nothing establishes
 * that order: executeCommentReviewGateCheck concatenates two independently
 * ordered GitHub surfaces, and GitHub's created_at is second-resolution, so a
 * tie is not a corner case of the data, it is the expected collision.
 *
 * A precedence tuple is order-independent only while its final axis is a strict
 * total order, and a second-resolution timestamp is not one. So the comparison
 * is strict (`>`) and the tie is not resolved here at all: this returns the
 * whole tied set and each caller then picks the more conservative candidate —
 * `unreadable` > `finding` > `clean`, which is order-independent by
 * construction and is what AC-5 already requires. Resolving it here instead
 * would need a per-site notion of "conservative" threaded through as a
 * parameter, which is the three-comparators-that-drift shape this replaces.
 *
 * A stable sort is not an alternative: executeCommentReviewGateCheck's `.map()`
 * keeps only authorLogin/body/createdAt, so no comment id reaches these scans.
 */
function topTiedBy<T>(items: T[], key: (item: T) => number[]): T[] {
  let best: number[] | null = null;
  let tied: T[] = [];
  for (const item of items) {
    const candidate = key(item);
    const cmp = best === null ? 1 : compareKeys(candidate, best);
    if (cmp > 0) {
      best = candidate;
      tied = [item];
    } else if (cmp === 0) {
      tied.push(item);
    }
  }
  return tied;
}

function compareKeys(a: number[], b: number[]): number {
  // Equal length is the invariant, not an assumption: this loop runs to
  // `a.length`, so a shorter key with an equal prefix reports a *tie* against a
  // longer one that outranks it, while the reverse order compares `undefined`
  // and reports `-1`. Both are silent — in a helper whose whole purpose is
  // making a tie decidable.
  //
  // Exactly one shape reaches this throw: a `key` whose output length is
  // *data-dependent*, e.g. `(c) => c.attested ? [1, c.timeMs] : [c.timeMs]`.
  // That is one edit away from the live key at :412, which keeps its ternary
  // *inside* the tuple precisely so the length cannot vary with the item.
  //
  // Lengthening one call site's key does NOT reach it, and believing otherwise
  // misreads the helper: compareKeys has a single caller (:136), where both
  // arguments are outputs of the same `key` within the same topTiedBy
  // invocation. Keys from different call sites are never compared, so a longer
  // tuple changes that site's own comparisons uniformly and meets no other.
  // topTiedBy does not relate its call sites to one another (Ally, #1721 at
  // 31532b48). Unreachable today: all three keys return unconditional array
  // literals.
  if (a.length !== b.length) {
    throw new Error(`compareKeys requires equal-length keys, got ${a.length} and ${b.length}`);
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! > b[i]! ? 1 : -1;
  }
  return 0;
}

function isAllyConsolidatedReviewComment(
  comment: CommentReviewGateComment,
  reviewerBotLogin: string,
): boolean {
  const authorLogin = comment.authorLogin?.trim();
  return Boolean(
    authorLogin &&
      githubReviewerIdentityMatches(authorLogin, reviewerBotLogin) &&
      hasAllyConsolidatedReviewHeading(comment.body),
  );
}

/**
 * May this body CREDIT a head — claim it clean, accept a residual on it, or
 * retire an earlier finding (PEN-4431)?
 *
 * Strictly narrower than `isAllyConsolidatedReviewComment`, and deliberately
 * NOT a replacement for it: that predicate still governs every route that can
 * turn this gate red, so a finding raised in a plain issue comment keeps
 * blocking exactly as before. Only the positive direction is narrowed.
 *
 * What this does and does not buy, stated honestly because the obvious reading
 * overclaims. It does NOT make the evidence unproducible by the PR author:
 * while every agent seat holds the reviewer App credential (PEN-4431 ask (A),
 * PEN-4222), an author who can post a comment as the reviewer can submit a
 * review as the reviewer too. What it does buy is removing the `issues: write`
 * population from every credit route, which is a real and strictly smaller
 * attack surface, and it is the shape Done-when 1 names first. The residual is
 * closed by re-scoping the credential, not here.
 */
function isCreditableAllyReviewSubmission(
  comment: CommentReviewGateComment,
  reviewerBotLogin: string,
): boolean {
  return (
    comment.surface === "pull_request_review" &&
    isAllyConsolidatedReviewComment(comment, reviewerBotLogin)
  );
}

/**
 * Credit-surface rank for the per-head tie-breaks (PEN-4431): a review
 * submission outranks a plain issue comment.
 *
 * This exists because narrowing the credit ROUTES was not enough on its own.
 * A route decides who may state a positive; the tie-breaks decide whose
 * statement about a head is read at all, and those were ordered on recency
 * alone. So a clean issue comment posted after a blocking review submission at
 * the same head simply became the head's statement, the blocking branch never
 * ran, and an `issues: write` principal still turned the merge-facing status
 * from `failure` to `success` -- only the label moved. Displacing is retiring
 * by another name, which is the same reasoning the attested/unattested axis in
 * `headsWithUndispositionedFinding` already carries (Ally, #2875 at 5359c08e,
 * Important 1).
 *
 * Ranking decides only who may make the POSITIVE claim. Both tie-breaks pair
 * it with an eligible-set expansion that keeps a non-displacing issue comment
 * able to ADD a finding, because a finding blocks from either surface and
 * narrowing THAT would be the fail-open this module must not get wrong.
 */
function creditSurfaceRank(comment: CommentReviewGateComment): number {
  return comment.surface === "pull_request_review" ? 1 : 0;
}

interface AttestingComment {
  comment: CommentReviewGateComment;
  attestedHeadSha: string;
}

interface CarriedFinding extends AttestingComment {
  /**
   * Ledger verbs that named a still-unretired finding on this head but that
   * the parser does not recognize. Empty in the ordinary case; non-empty means
   * the red is explainable by vocabulary drift rather than by an open finding.
   */
  unrecognizedVerbs: string[];
  /**
   * Findings this head raised that NO ledger entry names at all, rendered as
   * `<severity> <index>` — i.e. the entries Ally still has to write for this
   * head to stop carrying. Empty when the body reports no counted identities
   * (prose-only feedback), or when every undispositioned finding is already
   * named by an entry this parser could not act on (`still-present`, or an
   * unrecognized verb, which the diagnostic above reports instead).
   */
  unnamedFindings: string[];
  /**
   * True when this head would have been retired but for a ledger entry refused
   * because the review retiring it declared the PR author's own lane
   * (BLO-34389). Reported so the commit-status description can say *why* the
   * red stands: a reader who sees only the string must not be told a reviewer
   * looked at this tree when one did not.
   */
  selfRetiredByAuthorLane: boolean;
  /**
   * True when this head would have been retired but for a ledger entry refused
   * for arriving as a plain issue comment rather than a review submission
   * (PEN-4431). Separate from `selfRetiredByAuthorLane` rather than folded into
   * it: the two refusals have different remedies — re-post as a review, versus
   * get someone else to retire it — and a tail that names the wrong one routes
   * the author into the loop the conditional tail exists to avoid.
   */
  retirementRefusedOffReviewSurface: boolean;
  /**
   * True when this head would have been retired but for a ledger entry refused
   * for predating the attestation it names (PEN-5188). Distinct from the two
   * refusals above rather than folded into them because the remedy is
   * different again: the entry is on the right surface and the right lane and
   * needs neither re-posting nor a different author — the reviewer re-submits
   * the same verdict so it carries a current timestamp. A tail naming either
   * of the others here sends the reader at a surface or an identity, and the
   * author at a push, none of which move it.
   */
  retirementPredatesAttestation: boolean;
}

/**
 * Latest Ally consolidated-review comment attesting exactly one head, matching
 * the requested head. Comments with an absent or ambiguous attestation are
 * skipped: a required check must not be set from a guess about which head was
 * examined.
 */
function latestAttestingAllyComment(
  comments: CommentReviewGateComment[],
  reviewerBotLogin: string,
  matchHeadSha: string,
): AttestingComment | null {
  const candidates: { attesting: AttestingComment; timeMs: number }[] = [];

  for (const comment of comments) {
    if (!isAllyConsolidatedReviewComment(comment, reviewerBotLogin)) continue;
    const attestedHeadSha = extractAllyReviewedHeadSha(comment.body);
    if (!attestedHeadSha) continue;
    if (attestedHeadSha !== matchHeadSha) continue;

    const commentTime = toEpochMs(comment.createdAt);
    if (!Number.isFinite(commentTime)) continue;
    candidates.push({ attesting: { comment, attestedHeadSha }, timeMs: commentTime });
  }

  // Credit surface first, then recency; on an exact tie the finding wins over
  // the clean review. Two comments at the same second, one carrying a finding
  // and one clean, used to go green with the finding open whenever the finding
  // happened to come first in the array.
  //
  // Surface outranks recency so that an issue comment cannot DISPLACE a review
  // submission at this head (PEN-4431, see `creditSurfaceRank`). Every
  // candidate here is attested by construction -- an unextractable or
  // mismatched head was skipped above -- so surface is the only precedence
  // axis this tie-break needs.
  const tied = topTiedBy(candidates, (candidate) => [
    creditSurfaceRank(candidate.attesting.comment),
    candidate.timeMs,
  ]);
  const winner = tied[0];
  if (!winner) return null;

  // ...but it may still ADD. An issue comment at least as new as the winning
  // review submission stays eligible to carry a finding, exactly as an
  // unreadable review does in `headsWithUndispositionedFinding`: the blocking
  // branch reads whatever this function returns, so dropping a newer
  // issue-comment finding here would hide a red behind an older clean review.
  // Strictly older issue comments are NOT eligible, which is what preserves
  // the disposition rule -- a later clean review of the same head means Ally
  // re-examined that exact tree and found nothing.
  //
  // When the winner is itself an issue comment there is no review submission
  // at this head at all, so there is nothing to displace and the set is just
  // the newest tied candidates, as before.
  const eligible =
    creditSurfaceRank(winner.attesting.comment) === 1
      ? [
          ...tied,
          ...candidates.filter(
            (candidate) =>
              creditSurfaceRank(candidate.attesting.comment) === 0 &&
              candidate.timeMs >= winner.timeMs,
          ),
        ]
      : tied;

  // A finding first, then a deferral, then the winner. Both of the preferred
  // shapes can only make the verdict LESS positive, which is the same rule the
  // eligible set itself is built on -- an issue comment may ADD a downgrade,
  // never take a credit.
  //
  // The deferral pass is NOT redundant with the finding pass: a `tracked`
  // ledger line sits in a body that counts 0 critical and 0 important, so
  // `hasActionablePrReviewFeedback` does not match it. Without this pass a
  // newer issue-comment deferral lost to an older clean review submission,
  // `countAllyDeferredPriorFindings` read the review's empty ledger, and the
  // gate published `clean` over an accepted residual -- the BLO-36903 class,
  // and a fail-OPEN introduced by the surface rank above (Ally, #2875 at
  // 79949bbe). The deferral is the only thing that tells a reader a residual
  // was accepted rather than fixed, and the evidence probe reads it as a veto
  // on a clean vouch, so dropping it is strictly more permissive.
  //
  // Choosing an issue comment here cannot PROMOTE anything: off the review
  // surface the deferral goes through the `heldDeferral` path below, so it
  // still loses to a carried red and is only returned once nothing carries.
  const chosen =
    eligible.find((candidate) => hasActionablePrReviewFeedback(candidate.attesting.comment.body)) ??
    eligible.find((candidate) => countAllyDeferredPriorFindings(candidate.attesting.comment.body) > 0) ??
    winner;
  return chosen.attesting;
}

/**
 * Heads whose own newest attestation still carries an unresolved finding,
 * newest attestation first.
 *
 * Disposition is tracked per attested head, not by global comment recency.
 * Two things dispose a finding raised against head H:
 *
 *   - A later clean attestation of H itself: Ally re-examined that exact tree
 *     and found nothing.
 *   - A later review retiring *every* finding H raised, by name, under "Prior
 *     Findings Dispositioned": Ally asserting directly that it re-checked those
 *     specific findings and they are gone. Retiring only some of them leaves H
 *     carried — one `fixed` entry must not clear a review that reported several
 *     findings.
 *
 * A clean attestation of some *other* head disposes nothing by itself, because
 * nothing in that alone establishes that the other head contains the fix —
 * comment chronology is not commit ancestry, and reviews can land out of order
 * relative to pushes. The ledger is what supplies that missing link, and
 * reading only the first rule wedged PRs whose finding Ally had already marked
 * resolved: on Blockcast/libmmt#362 the review of c9a1765 recorded
 * `prior:731ced5 critical 1 — fixed`, and this gate still reported 731ced5
 * undispositioned once the head moved on again.
 *
 * Reading only the globally newest attestation instead let A(blocking) ->
 * B(clean) -> C(unattested) drop A's finding silently (BLO-29711, Ally review
 * of #1464).
 */
function headsWithUndispositionedFinding(
  comments: CommentReviewGateComment[],
  reviewerBotLogin: string,
  prAuthorLane: string | null,
): CarriedFinding[] {
  const byHead = new Map<string, { attesting: AttestingComment; timeMs: number; attested: boolean }[]>();
  const ledger: { entry: AllyPriorFindingDisposition; timeMs: number; attestedHeadSha: string }[] = [];
  // Entries refused by the author-lane exclusion, kept rather than dropped so
  // the red can name its own cause. Same shape, same `namesFinding` predicate,
  // so an explanation can only ever cite an entry that would otherwise have
  // retired the finding — the discipline `unrecognizedVerbs` already follows.
  const refusedByAuthorLane: typeof ledger = [];
  // Entries refused for arriving on the issue-comment surface (PEN-4431), kept
  // for the same reason as the lane bucket: the red has to be able to name its
  // own cause, and an entry that named the finding must not also be listed as
  // one the author still owes.
  const refusedOffReviewSurface: typeof ledger = [];

  for (const comment of comments) {
    if (!isAllyConsolidatedReviewComment(comment, reviewerBotLogin)) continue;
    const attestedHeadSha = extractAllyReviewedHeadSha(comment.body);
    // A review whose verdict block we cannot read still says which tree it
    // examined, and it may still *raise* a finding here — it just may never
    // retire one. Without this the whole comment was skipped at the `continue`
    // below, so a finding its prose carried vanished the moment the author
    // pushed past the reviewed head: master red that head, this branch greened
    // it (peer review of #1721 at 97b4ddd1, TrafficOpsEngineer). The unreadable
    // branch in evaluateCommentReviewGate catches it only at its own head.
    //
    // Scoped to `unreadable` deliberately. allyClaimedReviewHead is laxer than
    // the attestation parser by design, and letting it stand in for every body
    // that fails to attest would newly carry findings off ambiguous prose — a
    // change to the block-less population this row never measured. Only the
    // population the block created gets the new path.
    const claimedHeadSha =
      attestedHeadSha ??
      (parseAllyVerdictBlock(comment.body).kind === "unreadable"
        ? allyClaimedReviewHead(comment.body)
        : null);
    if (!claimedHeadSha) continue;
    const commentTime = toEpochMs(comment.createdAt);
    if (!Number.isFinite(commentTime)) continue;

    // Computed out here, one scope above the only place it is READ, so that
    // moving the refusal up to the `continue` is a one-line mutation that
    // compiles. A mutant that fails to build is not a measurement — it reads as
    // "the fixture did not fire" while the suite never ran at all (BLO-34263).
    const declaredLane = allyVerdictReviewerLane(comment.body);
    const refusedByLane = Boolean(prAuthorLane && declaredLane && declaredLane === prAuthorLane);

    // Ledger authority requires a real attestation, which is the asymmetry this
    // whole path turns on: an unreadable verdict may carry a finding forward
    // and may not dispose of one. Retiring is the direction that loses
    // information, so it stays gated on a body we could actually parse.
    //
    // Belt and braces today rather than the mechanism: the extractor already
    // returns `[]` for an unreadable block, so this guard changes nothing on
    // its own. It is here because the loop now admits comments on a *claimed*
    // head, and without it the code would read as though a claimed head
    // conferred ledger authority — which it must not, and which would become
    // true the moment that extractor grew a prose fallback of its own.
    if (attestedHeadSha) {
      // The author-lane exclusion sits HERE, on the ledger push, and nowhere
      // else (BLO-34389). Two neighbouring placements are both wrong, in
      // opposite directions, and both look right at the call site:
      //
      //   - inside `isAllyConsolidatedReviewComment`: that filter also feeds
      //     `byHead`, so on an agent PR no head is ever carried and the whole
      //     red path disappears — fail-OPEN.
      //   - on the `continue` above: same, it drops the CARRY as well as the
      //     retirement.
      //
      // Refusing only the retirement keeps raising author-blind: a finding is
      // a finding whoever wrote it, so the comment still reaches `byHead`
      // below and can still turn this gate red.
      //
      // The discriminator is the declared LANE, never the login. On this fleet
      // author and reviewer are both `allyblockcast[bot]`, so a login-equality
      // test matches every comment and empties the ledger outright — no
      // retirement by anyone ever lands and the head goes permanently red,
      // which is the deadlock BLO-29711's anti-deadlock constraint forbids.
      //
      // Both sides must be known for the exclusion to fire. An undeclared lane
      // or an unknown author is today's behaviour — credited — because every
      // review posted before this field existed declares nothing, and refusing
      // those would wedge the open-PR population on arrival.
      //
      // Narrow to the RETIRING directions, matching what the paragraph above
      // claims. `blocks` (`still-present`) is the author's own lane saying a
      // finding stands — the fail-closed direction, which this refusal is not
      // named for and must not swallow. Diverting it too would leave
      // `isExplicitlyBlocked` unable to see it, so the gate would report an
      // unrecognized verb for a finding that carries a perfectly recognized one.
      // The surface refusal sits beside the lane refusal and under the same
      // discipline (PEN-4431): it narrows RETIRING only, so `byHead` below is
      // untouched and a finding raised in an issue comment still reds this
      // head. Checked after the lane so an entry refused on both reports the
      // lane — the older, better-understood cause, and the one whose remedy
      // ("someone else has to retire it") subsumes the other's.
      const refusedOffSurface = !isCreditableAllyReviewSubmission(comment, reviewerBotLogin);
      for (const entry of extractAllyPriorFindingDispositions(comment.body)) {
        const retiring = entry.kind === "retires" || entry.kind === "defers";
        const target = !retiring
          ? ledger
          : refusedByLane
            ? refusedByAuthorLane
            : refusedOffSurface
              ? refusedOffReviewSurface
              : ledger;
        target.push({ entry, timeMs: commentTime, attestedHeadSha });
      }
    }

    const perHead = byHead.get(claimedHeadSha);
    const candidate = {
      attesting: { comment, attestedHeadSha: claimedHeadSha },
      timeMs: commentTime,
      attested: Boolean(attestedHeadSha),
    };
    if (perHead) perHead.push(candidate);
    else byHead.set(claimedHeadSha, [candidate]);
  }

  // A ledger entry speaks only to findings that already existed when it was
  // written, so it must be at least as new as the attestation it names, and it
  // must come from a review of a different head — a review cannot disposition
  // its own finding. That second condition is what makes `>=` safe against the
  // second-resolution timestamps.
  //
  // Shared by the retirement check and the unrecognized-verb diagnostic so the
  // explanation can only ever name an entry that would otherwise have retired
  // the finding.
  //
  // Split in two so the ordering conjunct can be reported on as well as acted
  // on (PEN-5188). `identifies` is every axis of the match EXCEPT time: it
  // answers "does this entry speak about that finding at all?", which is the
  // question the diagnostics below need and the one `namesFinding` cannot
  // answer once it has folded the refusal in.
  const identifies = (
    prior: { entry: AllyPriorFindingDisposition; attestedHeadSha: string },
    headSha: string,
    finding: AllyFindingRef,
  ): boolean =>
    prior.attestedHeadSha !== headSha &&
    headSha.startsWith(prior.entry.shortSha) &&
    prior.entry.severity === finding.severity &&
    prior.entry.index === finding.index;

  const namesFinding = (
    prior: { entry: AllyPriorFindingDisposition; timeMs: number; attestedHeadSha: string },
    headSha: string,
    attestedAtMs: number,
    finding: AllyFindingRef,
  ): boolean => identifies(prior, headSha, finding) && prior.timeMs >= attestedAtMs;

  // An entry that identifies the finding on every axis and is refused ONLY for
  // predating the attestation it names — the fourth way a retirement that
  // exists fails to land (PEN-5188).
  //
  // `timeMs` for a review is GitHub's `submitted_at`, and GitHub does not
  // guarantee that orders the same way reviews were created: a review drafted
  // earlier and submitted later lands with a timestamp AFTER one that already
  // retired its finding. Observed live on #3199, where review `5727086521`
  // (created first) carries `submitted_at` 09:09:40Z against `5727314727`
  // (created second) at 09:06:16Z.
  //
  // The `>=` itself is deliberately NOT relaxed here. It is load-bearing: a
  // head can be reviewed more than once, so "important 1" of head X is not one
  // identity over time, and an entry written before a later review of X would
  // otherwise retire a finding that did not exist when it was written. That is
  // the fail-open the conjunct exists to close, and it is a worse failure than
  // the stall. What is wrong is not the refusal but its silence — so this is
  // reported, not credited.
  const refusedOnSubmissionOrder = (
    prior: { entry: AllyPriorFindingDisposition; timeMs: number; attestedHeadSha: string },
    headSha: string,
    attestedAtMs: number,
    finding: AllyFindingRef,
  ): boolean => identifies(prior, headSha, finding) && prior.timeMs < attestedAtMs;

  // A finding stops holding its head red when the ledger either retires it
  // (`fixed`/`no-longer-applicable` — the defect is gone) or defers it
  // (`tracked` — the defect stands and was accepted onto a follow-up). Both are
  // positive assertions by the reviewer about that exact finding, which is what
  // separates them from silence; the difference between them is reported to the
  // reader rather than acted on here (BLO-36903).
  const isDisposed = (headSha: string, attestedAtMs: number, finding: AllyFindingRef): boolean =>
    ledger.some(
      (prior) =>
        (prior.entry.kind === "retires" || prior.entry.kind === "defers") &&
        namesFinding(prior, headSha, attestedAtMs, finding),
    );

  // Ally saying a finding still stands is an explicit answer, not a gap in this
  // parser's vocabulary. When both dispositions name one finding, the known one
  // is the true reason it is still blocking.
  const isExplicitlyBlocked = (
    headSha: string,
    attestedAtMs: number,
    finding: AllyFindingRef,
  ): boolean =>
    ledger.some(
      (prior) => prior.entry.kind === "blocks" && namesFinding(prior, headSha, attestedAtMs, finding),
    );

  // A head is dispositioned only once *every* finding it raised has been
  // retired or deferred by name. Matching on the head alone would let one
  // `fixed` entry clear a review that reported several findings, dropping the
  // ones the ledger never mentioned. `null` means the blocking feedback came
  // from prose or an uncounted heading, so no finding identities exist to match
  // against and the head stays carried.
  const isFullyDispositioned = (entry: { attesting: AttestingComment; timeMs: number }): boolean => {
    const reported = extractAllyReportedFindingRefs(entry.attesting.comment.body);
    if (!reported || reported.length === 0) return false;
    return reported.every((finding) =>
      isDisposed(entry.attesting.attestedHeadSha, entry.timeMs, finding),
    );
  };

  // Verbs that named a still-unretired finding on this head but that this
  // parser does not know. Failing closed on those is correct, but leaving the
  // red unexplained is not: without this the status says a finding is
  // undispositioned while Ally's ledger visibly dispositions it, and nothing
  // tells a reader that the verb is the reason. A finding Ally has explicitly
  // marked `still-present` is excluded — reporting drift there would name the
  // wrong cause, which is worse than saying nothing.
  const unrecognizedVerbsBlocking = (entry: {
    attesting: AttestingComment;
    timeMs: number;
  }): string[] => {
    const headSha = entry.attesting.attestedHeadSha;
    const reported = extractAllyReportedFindingRefs(entry.attesting.comment.body);
    if (!reported) return [];
    const verbs = new Set<string>();
    for (const finding of reported) {
      if (isDisposed(headSha, entry.timeMs, finding)) continue;
      if (isExplicitlyBlocked(headSha, entry.timeMs, finding)) continue;
      for (const prior of ledger) {
        if (prior.entry.kind !== "unrecognized") continue;
        if (namesFinding(prior, headSha, entry.timeMs, finding)) {
          // Name the drift, not its payload. This set is quoted verbatim into
          // the commit-status description below, which is POSTed unscrubbed
          // (PEN-3157) — see asPublishableToken.
          verbs.add(asPublishableToken(prior.entry.disposition));
        }
      }
    }
    return [...verbs];
  };

  // The findings holding this head red that the ledger never mentions — the
  // exact entries Ally has to add. Naming them is the whole diagnostic: a head
  // that re-reports an earlier finding as a mirror needs its OWN ledger entry
  // under #1707's "every link in a chain needs its own entry", and when Ally
  // names only the original the gate's only remaining explanation was the
  // conditional tail about the attesting author — which is a true statement
  // about a different thing, and read as the cause by three separate readers
  // (BLO-42525: Ally's own note on NOP#1269, the filing, and this fix's
  // author).
  //
  // `namesFinding` subsumes `isDisposed`, so one predicate covers both: a
  // retired or deferred finding is by definition one the ledger names, and the
  // two entry kinds this does NOT want to report — `still-present` and an
  // unrecognized verb — are named too, which is what keeps the message from
  // claiming silence where Ally actually spoke.
  //
  // Unlike the verb above this needs no asPublishableToken (PEN-3157): a ref's
  // severity is one of COUNTED_SEVERITIES ("critical"/"important") on the prose
  // path and of BLOCKING_SEVERITIES on the structured one, and its index is an
  // integer bounded by MAX_VERDICT_FINDING_COUNT. The verb needs the scrub
  // because its pattern admits an arbitrarily long name; this is a closed set.
  const unnamedFindingsBlocking = (entry: {
    attesting: AttestingComment;
    timeMs: number;
  }): string[] => {
    const headSha = entry.attesting.attestedHeadSha;
    const reported = extractAllyReportedFindingRefs(entry.attesting.comment.body);
    if (!reported) return [];
    // A refused author-lane entry DID name the finding; it was only refused.
    // Listing it here would tell the author to add an entry that already
    // exists while `carriedTail` says it was refused, which is the routing
    // loop that tail exists to close.
    //
    // An entry refused on submission order is the same case and is excluded on
    // the same grounds (PEN-5188). It sits in `ledger` rather than a refusal
    // bucket — it passed the lane and surface checks and was refused later, at
    // comparison time — so `namesFinding` alone would report it as silence and
    // tell Ally to write an entry it has already written, verbatim, on this PR.
    //
    // That exclusion has a routing cost in the mixed case — one order-refused
    // entry alongside one genuinely open finding. Ally is prompted toward the
    // open one alone, adds it, and the head re-reds with the ordering tail:
    // two rounds where one would have done. The remedy belongs in the ask
    // rather than here, because widening this list would re-open the loop
    // above: a re-submitted review should re-disposition EVERY active finding
    // at this head against the current head, not only the ones named here as
    // unnamed. `AGENTS.md` states it that way for authors (PEN-5207).
    const named = (finding: AllyFindingRef) =>
      [...ledger, ...refusedByAuthorLane, ...refusedOffReviewSurface].some(
        (prior) =>
          namesFinding(prior, headSha, entry.timeMs, finding) ||
          refusedOnSubmissionOrder(prior, headSha, entry.timeMs, finding),
      );
    return reported.filter((finding) => !named(finding)).map((finding) => `${finding.severity} ${finding.index}`);
  };

  // True when this head is red *because* a retirement was refused for naming
  // the PR author's own lane — i.e. every finding it still carries would have
  // been disposed had the refused entries been credited. Used only to explain
  // the red; it changes no verdict.
  //
  // "Every finding", not "any": with a second finding genuinely open, the
  // honest cause is that open finding, and naming the refusal instead would
  // route the author at the wrong thing. Same discipline as the
  // `still-present` exclusion directly above.
  const retiredOnlyByAuthorLane = (entry: {
    attesting: AttestingComment;
    timeMs: number;
  }): boolean => {
    if (refusedByAuthorLane.length === 0) return false;
    const headSha = entry.attesting.attestedHeadSha;
    const reported = extractAllyReportedFindingRefs(entry.attesting.comment.body);
    if (!reported || reported.length === 0) return false;
    return reported.every(
      (finding) =>
        isDisposed(headSha, entry.timeMs, finding) ||
        refusedByAuthorLane.some(
          (prior) =>
            (prior.entry.kind === "retires" || prior.entry.kind === "defers") &&
            namesFinding(prior, headSha, entry.timeMs, finding),
        ),
    );
  };

  // The surface twin of `retiredOnlyByAuthorLane`, same shape and same
  // "every finding, not any" discipline: with a second finding genuinely open,
  // that open finding is the honest cause and naming the refusal would route
  // the author at the wrong thing. Explains the red; changes no verdict.
  const retiredOnlyOffReviewSurface = (entry: {
    attesting: AttestingComment;
    timeMs: number;
  }): boolean => {
    if (refusedOffReviewSurface.length === 0) return false;
    const headSha = entry.attesting.attestedHeadSha;
    const reported = extractAllyReportedFindingRefs(entry.attesting.comment.body);
    if (!reported || reported.length === 0) return false;
    return reported.every(
      (finding) =>
        isDisposed(headSha, entry.timeMs, finding) ||
        refusedOffReviewSurface.some(
          (prior) =>
            (prior.entry.kind === "retires" || prior.entry.kind === "defers") &&
            namesFinding(prior, headSha, entry.timeMs, finding),
        ),
    );
  };

  // The ordering twin of the two refusals above, same shape and same "every
  // finding, not any" discipline (PEN-5188). Unlike them it reads `ledger`
  // rather than a refusal bucket, because this refusal happens at comparison
  // time: the entry is on the right surface and the right lane, and is turned
  // away only for predating the attestation it names. Explains the red;
  // changes no verdict.
  const retiredOnlyOutOfOrder = (entry: { attesting: AttestingComment; timeMs: number }): boolean => {
    if (ledger.length === 0) return false;
    const headSha = entry.attesting.attestedHeadSha;
    const reported = extractAllyReportedFindingRefs(entry.attesting.comment.body);
    if (!reported || reported.length === 0) return false;
    return reported.every(
      (finding) =>
        isDisposed(headSha, entry.timeMs, finding) ||
        ledger.some(
          (prior) =>
            (prior.entry.kind === "retires" || prior.entry.kind === "defers") &&
            refusedOnSubmissionOrder(prior, headSha, entry.timeMs, finding),
        ),
    );
  };

  // Newest statement per head wins, with one precedence above recency: an
  // unreadable review may not *displace* an attested one, however much newer it
  // is, because displacing is retiring by another name. "Newest per head" means
  // the newest statement about that tree, and a verdict we could not read makes
  // no statement. Letting it win drops the older review's finding on the
  // strength of prose that merely happens not to mention one — the same
  // fail-open this branch exists to close, arriving through the fix for it
  // (peer review of #1721 at bbe6d640, TrafficOpsEngineer). Caught by the
  // pre-existing case at "leaves a finding carried from the head it names".
  // The same holds between two unreadable reviews. Neither attests, but either
  // may still carry a finding, because hasActionablePrReviewFeedback falls
  // through to prose for an unreadable body. So with no attested candidate,
  // every candidate at the head is eligible, not only the newest (Ally, #1721
  // at 2dfdfafe, Important 2).
  //
  // The remaining tie — same head, same attestation class, same second — is
  // resolved here on the *final* verdict rather than on a mid-loop proxy, which
  // is what keeps it from trading one fail-open for a quieter one. Preferring
  // the blocking body up in the loop would have handed the slot to a body that
  // isFullyDispositioned then filters straight back out, losing the tied
  // candidate that would have carried. Asking "does any tied candidate still
  // carry a finding?" is order-independent and cannot lose one.
  //
  // `countInheritedLedgerAssertion: false` keeps this enumeration answering
  // "which findings did *this head* raise?". A `still-present` entry names an
  // earlier head's finding, and that head is enumerated in its own right, so
  // counting it here would name a review whose own buckets are empty — and
  // permanently, since a 0/0 body reports no identities for any later ledger
  // entry to retire. The current-head branch deliberately does count it. That
  // asymmetry is BLO-31446's, and it survives the tied-set rewrite unchanged:
  // the option narrows what each candidate *asserts*, the tie-break decides
  // *which* candidates are eligible to assert it, and neither reads the other.
  //
  // The precedence stops unreadable reviews *displacing* an attested one, not
  // *adding* to it. An unreadable review at least as new as the attested winner
  // may still carry a finding, or an older attested clean review would hide a
  // newer unreadable one that counts a finding -- exactly what every review
  // becomes on a SUPPORTED_ALLY_VERDICT_VERSION bump (Ally, #1721 at 5f4d5302,
  // Critical 2).
  //
  // Credit surface joins the same precedence, one rank BELOW `attested`
  // (PEN-4431). It closes the twin of the displacement above: a clean issue
  // comment attesting head H, newer than H's blocking review submission, used
  // to win H's slot here and drop that review out of `byHead` entirely -- so
  // the finding stopped carrying forward and the red became `success`. The
  // same mechanism reached back a head: a later clean issue comment attesting
  // OLD retired OLD's blocking review by displacing it.
  //
  // Ally's note suggested the surface axis ahead of `attested`; it sits below
  // instead, and the difference is deliberate. Above `attested`, an UNREADABLE
  // review submission would outrank an ATTESTED issue comment, which is the
  // precedence the paragraph above exists to forbid -- an unreadable body
  // makes no statement, so it must not displace one on any axis. Below it,
  // both invariants hold at once and neither leans on the eligible-set
  // expansion to stay safe. The defect Ally reported is between two ATTESTED
  // bodies, where `attested` ties and surface decides, so it is fixed either
  // way.
  const carried: { attesting: AttestingComment; timeMs: number }[] = [];
  for (const candidates of byHead.values()) {
    const tied = topTiedBy(candidates, (candidate) => [
      candidate.attested ? 1 : 0,
      creditSurfaceRank(candidate.attesting.comment),
      candidate.timeMs,
    ]);
    const winner = tied[0]!;
    // An issue comment joins the eligible set on the same terms as an
    // unreadable review, and for the same reason: it may not displace, but it
    // may still carry a finding, and a finding blocks from either surface.
    const eligible = winner.attested
      ? [
          ...tied,
          ...candidates.filter(
            (c) =>
              !tied.includes(c) &&
              c.timeMs >= winner.timeMs &&
              (!c.attested || creditSurfaceRank(c.attesting.comment) < creditSurfaceRank(winner.attesting.comment)),
          ),
        ]
      : candidates;
    const blocking = eligible.find(
      (entry) =>
        hasActionablePrReviewFeedback(entry.attesting.comment.body, undefined, {
          countInheritedLedgerAssertion: false,
        }) && !isFullyDispositioned(entry),
    );
    if (blocking) carried.push(blocking);
  }

  // Cross-head, and the last `timeMs`-only comparison left. The verdict does
  // not turn on it — every entry here already carries a finding — but
  // evaluateCommentReviewGate takes `[carried]` and puts that head's short SHA
  // in the commit-status text, so two heads carrying at the same second named
  // a different one on each run. The head is the final axis because it is a
  // strict total order and a second-resolution timestamp is not.
  //
  // Compared by code unit, not localeCompare: ICU collation is locale- and
  // build-sensitive and may report 0 for distinct strings, which would restore
  // the array-order dependence this axis exists to remove (Ally, #1721 at
  // 1aaf72ac).
  return carried
    .sort(
      (a, b) =>
        b.timeMs - a.timeMs ||
        (a.attesting.attestedHeadSha < b.attesting.attestedHeadSha
          ? -1
          : a.attesting.attestedHeadSha > b.attesting.attestedHeadSha
            ? 1
            : 0),
    )
    .map((entry) => ({
      ...entry.attesting,
      unrecognizedVerbs: unrecognizedVerbsBlocking(entry),
      unnamedFindings: unnamedFindingsBlocking(entry),
      selfRetiredByAuthorLane: retiredOnlyByAuthorLane(entry),
      retirementRefusedOffReviewSurface: retiredOnlyOffReviewSurface(entry),
      retirementPredatesAttestation: retiredOnlyOutOfOrder(entry),
    }));
}

/**
 * The newest Ally consolidated-review comments *in scope for this head* -- the
 * whole set tied at that second, not a winner among them.
 *
 * In scope means the comment makes a statement about this tree: an unreadable
 * verdict whose claimed head is this one or cannot be told (null fails closed,
 * see the caller), or a readable review that attests this exact head. Nothing
 * else may take the newest slot. Picking the globally newest first and scoping
 * afterwards let any later Ally comment displace the unreadable review of this
 * head -- a reply that merely quotes the heading, or a clean review of some
 * other tree -- and the gate flipped red to green off a comment that says
 * nothing about this head (Ally, #1721 at 5f4d5302, Critical 1). That is the
 * same bucket-by-head rule headsWithUndispositionedFinding already applies.
 *
 * Deliberately not filtered by attestation alone: the point is to reach a
 * review whose head could not be established, which is precisely the case
 * latestAttestingAllyComment skips.
 *
 * The tie is returned rather than resolved: the caller asks "does any tied
 * candidate carry an unreadable verdict?", which is order-independent. A
 * tie-break is order-independent only when its predicate is the caller's whole
 * predicate (Ally, peer review of #1721 at 9fd4b499).
 */
function newestInScopeAllyReviewComments(
  comments: CommentReviewGateComment[],
  reviewerBotLogin: string,
  normalizedHead: string,
): CommentReviewGateComment[] {
  const candidates: { comment: CommentReviewGateComment; timeMs: number }[] = [];
  for (const comment of comments) {
    if (!isAllyConsolidatedReviewComment(comment, reviewerBotLogin)) continue;
    const commentTime = toEpochMs(comment.createdAt);
    if (!Number.isFinite(commentTime)) continue;
    const inScope =
      parseAllyVerdictBlock(comment.body).kind === "unreadable"
        ? [null, normalizedHead].includes(allyClaimedReviewHead(comment.body))
        : extractAllyReviewedHeadSha(comment.body) === normalizedHead;
    if (inScope) candidates.push({ comment, timeMs: commentTime });
  }
  return topTiedBy(candidates, (candidate) => [candidate.timeMs]).map(
    (candidate) => candidate.comment,
  );
}

/**
 * Evaluate only the comment-shaped review surface for one exact PR head.
 * Formal reviews remain owned by GitHub's normal reviewDecision path.
 */
export function evaluateCommentReviewGate(input: {
  comments: CommentReviewGateComment[];
  headSha: string;
  reviewerBotLogin?: string | null;
  /**
   * The login that opened the PR. Required to reach `clean` (BLO-34316).
   *
   * Every attesting comment has already been established to come from the
   * reviewer identity, so "this attestation is the author's own" reduces to
   * "the PR author IS that identity" — which is the case on every agent PR
   * here, where both sides are `allyblockcast[bot]`. Null is treated the same
   * as self-attested: the positive claim is that someone other than the author
   * examined this head, and an absent author cannot establish it. Required and
   * explicitly nullable rather than optional, so a new call site has to state
   * which it means instead of silently downgrading every `clean` to `neutral`.
   */
  prAuthorLogin: string | null;
  /**
   * The lane that opened the PR, in the same token space a review declares in
   * its `ally-verdict` `reviewer` field. Refuses a retirement written by the
   * PR author's own lane (BLO-34389).
   *
   * Explicitly nullable rather than optional, for the reason `prAuthorLogin`
   * is: a new call site has to say which it means. `null` is "unknown", and
   * unknown is CREDITED here — the opposite of the `prAuthorLogin` arm above,
   * which treats null as self-attested. The asymmetry is the anti-deadlock
   * constraint: withholding a positive on an unknown author is recoverable,
   * whereas refusing every retirement wedges the head red with no route out.
   *
   * A SELF-DECLARATION, NOT A TRUST BOUNDARY. It disambiguates which lane
   * authored a review-shaped comment; it does not stop a determined author
   * retiring its own finding, who need only omit the field.
   */
  prAuthorLane: string | null;
}): CommentReviewGateVerdict {
  const reviewerBotLogin = input.reviewerBotLogin?.trim() || DEFAULT_PR_REVIEWER_BOT_LOGIN;
  const headSha = input.headSha?.trim();
  if (!headSha) {
    return {
      state: "success",
      outcome: "not_evaluated",
      reason: "No head SHA was supplied to evaluate against.",
    };
  }

  const history = input.comments ?? [];
  const comments = history.filter((comment) => !comment.sweepDismissed);
  const normalizedHead = headSha.toLowerCase();

  // Checked before anything else, scoped to the newest review, and scoped to
  // this head.
  //
  // Scoped to the newest review, because an unreadable block anywhere in
  // history would wedge the PR permanently with no route out — the same
  // unretirable trap BLO-31446 and BLO-31947 document.
  //
  // Checked first, because the alternative is silence: an unreadable block
  // attests no head, so without this branch the newest review is invisible and
  // an *older* review of the same head stays authoritative. That is not
  // hypothetical — it is exactly how paperclip#1675 reported a finding Ally
  // had withdrawn. The 15:41:42Z clean review failed to attest, so the
  // 03:46:19Z review of the same head kept its `Important Issues (1)`, and the
  // gate published `blocking_finding` against a superseded verdict.
  //
  // Scoped to this head, because "newest" is not "at this head" and the
  // difference is a real red on a tree nobody reviewed.
  // Unscoped, the newest-review pick has no head filter, so this
  // branch lets a malformed block from three pushes ago decide the current
  // head — where the same PR with no comments at all is `not_evaluated`, i.e.
  // green. A stale broken block must not be worse for an author than no review
  // (found in peer review of #1721 at 11a52e9a). It matters most on the
  // designed upgrade path: SUPPORTED_ALLY_VERDICT_VERSION is bumped by a
  // server rollout, but the producer is a prompt that takes effect the moment
  // it merges, so between those two moments an unscoped branch reds every open
  // PR at once — including PRs whose current head was never reviewed.
  //
  // The scoping test is asymmetric and fails closed, which is what keeps AC-5:
  // the branch is skipped only when the review *positively* names some other
  // tree. allyClaimedReviewHead returning null means "cannot tell which head
  // this examined", and that is an ambiguity, not an exemption — a review of
  // this head whose verdict we could not read is precisely the case that must
  // not resolve to success. Only a head we can read, and that is not this one,
  // makes the unreadable verdict somebody else's problem.
  // Applied as one predicate over the whole tied set, because scope and
  // readability are both parts of the question and splitting them across the
  // helper and here is what let a tie go green (see
  // newestInScopeAllyReviewComments). Among reviews we cannot order,
  // "does any of them make this claim?" is order-independent.
  //
  // The verdict is settled by that existential, but the *cause* is not: every
  // tied candidate yields the same {state, outcome} while `block.reason`
  // differs between them, and that string becomes the commit-status
  // description and the check-run summary. Returning on the first match let
  // array order name a different cause on each run. So the scan is exhaustive
  // and the reason is the final axis — lexicographically smallest, mirroring
  // the cross-head tie-break at :429, which is a strict total order where a
  // second-resolution timestamp is not. commentCreatedAt travels with the
  // chosen candidate so the two can never describe different comments
  // (Ally, #1721 at 31532b48). Compared by code unit for the same reason as
  // that tie-break: localeCompare is ICU- and locale-sensitive and may report
  // 0 for distinct strings, which is not a total order.
  let unreadable: { reason: string; commentCreatedAt: string } | null = null;
  for (const review of newestInScopeAllyReviewComments(comments, reviewerBotLogin, normalizedHead)) {
    const block = parseAllyVerdictBlock(review.body);
    if (block.kind !== "unreadable") continue;
    if (unreadable === null || block.reason < unreadable.reason) {
      unreadable = {
        reason: block.reason,
        commentCreatedAt: new Date(toEpochMs(review.createdAt)).toISOString(),
      };
    }
  }
  if (unreadable) {
    return {
      state: "failure",
      outcome: "unreadable_verdict",
      reason: `Ally's newest review carries an unreadable verdict block: ${unreadable.reason}.`,
      commentCreatedAt: unreadable.commentCreatedAt,
    };
  }

  const forHead = latestAttestingAllyComment(comments, reviewerBotLogin, normalizedHead);

  // Set when an attestation for this head exists but its positive claim is
  // withheld. HELD rather than returned: withholding a positive is not an
  // all-clear, so the carried-finding check below still has to run. Returning
  // here made the author better off posting a self-attestation that carries NO
  // disposition ledger than posting nothing — either withheld positive silently
  // converted a red carried from an earlier head into `neutral`, because
  // `headsWithUndispositionedFinding` is only reached when NOTHING attests the
  // current head. The `clean` return below is deliberately not held: an
  // independent attestation of the current head does disposition an earlier
  // head's finding, which is the pre-existing BLO-29711 behaviour.
  //
  // The LEDGER route is deliberately still author-blind and is not closed here:
  // `headsWithUndispositionedFinding` credits a `prior:<A> critical 1 — fixed`
  // entry from any comment passing `isAllyConsolidatedReviewComment`, so on an
  // agent PR — where the reviewer identity IS the author — a self-authored
  // ledger still retires a carried finding. Requiring independence there would
  // make an agent PR permanently red once any finding is raised, because only
  // the reviewer ever writes ledgers: the BLO-29711 deadlock this module exists
  // to avoid. What this branch closes is the malformed-ledger shape, where the
  // section parses as absent and the bare attestation was the whole claim.
  let withheldPositive: Extract<CommentReviewGateVerdict, { outcome: "not_evaluated" }> | null = null;
  // Held for the same reason `withheldPositive` is, on the surface axis rather
  // than the author one (PEN-4431). See the deferral branch below.
  let heldDeferral: Extract<CommentReviewGateVerdict, { outcome: "deferred_finding" }> | null = null;

  if (forHead) {
    if (hasActionablePrReviewFeedback(forHead.comment.body)) {
      return {
        state: "failure",
        outcome: "blocking_finding",
        reason:
          "Ally's most recent consolidated-review comment for this head carries an unresolved finding.",
        commentCreatedAt: new Date(toEpochMs(forHead.comment.createdAt)).toISOString(),
      };
    }
    // Only the POSITIVE claim is withheld for a self-attestation. The blocking
    // branch above stays author-blind on purpose: a finding is a finding
    // whoever wrote it, and failing closed there is the direction this module
    // must not get wrong.
    const prAuthorLogin = input.prAuthorLogin?.trim();
    if (!prAuthorLogin) {
      withheldPositive = {
        state: "success",
        outcome: "not_evaluated",
        authorUnknown: true,
        // `forHead` exists, so a comment attests this head; only the author is
        // unknown. Typed rather than inferred from `reason`, because the
        // schedule signal reads it (see `headAttested` on the verdict type).
        headAttested: true,
        reason: "The PR author is unknown, so this head's attestation cannot be shown to be independent.",
      };
      // `githubSharesReviewerIdentity`, not `githubReviewerIdentityMatches`: the
      // strict predicate exists to keep the bare `<slug>` user seat from being
      // CREDITED as the reviewer, and that fail direction is inverted here. The
      // seat and the App are one agent wearing two hats, so a PR opened by the
      // seat and attested by the App is still a self-attestation.
    } else if (githubSharesReviewerIdentity(prAuthorLogin, reviewerBotLogin)) {
      // The attesting body's own deferral count, read here ONLY to withhold the
      // marker below — the verdict this branch returns is byte-identical either
      // way (BLO-34316 is untouched: a self-attested deferral is still not
      // credited as `deferred_finding`, and still falls through to the
      // carry-forward ledger). The `else` branch's reason for gating the count
      // behind the independence check does not reach this use, because this use
      // can only ever make a positive claim SMALLER.
      //
      // Needed because the marker's whole meaning is "the shape is unreachable
      // for an identity reason and for no other". An at-head body that accepts
      // a residual is an actionable gap — somebody should look at it — and the
      // same body under an independent author yields `deferred_finding`, which
      // the evidence probe vetoes. Without this the self-attested copy would be
      // suppressed while its independent twin was not: the asymmetry would fail
      // OPEN, and in favour of the author.
      const selfAttestedDeferrals = countAllyDeferredPriorFindings(forHead.comment.body);
      withheldPositive = {
        state: "success",
        outcome: "not_evaluated",
        // The App-authored population: the review is attested, the merge-facing
        // positive is withheld, and the schedule signal `ci/ally-head-attested`
        // is the one surface that still says "an Ally comment attests this
        // head" for it. Without this marker that signal would read the same as
        // "nothing attests", and heavy CI would starve on every PR the App
        // authors, because `gate/ally-comment-findings` is `neutral` for all of
        // them.
        headAttested: true,
        // The marker the evidence probe keys on. See `authorIsReviewer` on the
        // verdict type: this is the branch where the shape `review:ally-clean`
        // is unreachable as a property of WHO WE ARE rather than of what was
        // reviewed, and the only branch that may be read that way. Conditional,
        // so a body carrying a residual is simply not claimed as identity-only.
        ...(selfAttestedDeferrals === 0 ? { authorIsReviewer: true as const } : {}),
        reason: "The only comment attesting this head is the PR author's own; nothing independent reviewed it.",
      };
    } else {
      // Non-blocking, but not clean. A `tracked` ledger entry says the reviewer
      // looked at a real defect and accepted it onto a follow-up, so reporting
      // "no unresolved findings" here would state the opposite of what happened
      // to a human deciding whether to approve (BLO-36903 AC2).
      //
      // This is the branch that matters. `evaluateCommentReviewGate`
      // short-circuits on a current-head attestation before it ever consults the
      // carry-forward ledger below, so a head whose own review is non-blocking
      // reaches its verdict here — and the ledger is the only place the deferral
      // is written down.
      //
      // Read off the attesting body alone, not the whole comment history: the
      // claim being made is "the review of THIS head accepted a residual", which
      // only that body can support. Entries naming other heads' findings are
      // still counted, because a ledger entry is by construction about an earlier
      // head; what is scoped is which review is speaking.
      //
      // Counted from the raw body, not through the emitted-only
      // extractAllyPriorFindingDispositions: here `defers` retires nothing, it
      // downgrades `clean`, so an unbalanced fence above the ledger must not be
      // able to erase it and publish a false `success`. The carry-forward's
      // `isDisposed` is a retiring use and correctly stays emitted-only.
      //
      // Gated behind the independence check above, not in front of it: a
      // deferral is a POSITIVE claim about what a review decided, so crediting a
      // self-attested one would let an author launder their own residual into a
      // non-blocking gate — the same fail-open the `clean` branch is guarded
      // against (BLO-34316). A self-attested deferral falls through to the
      // carry-forward ledger instead.
      const deferred = countAllyDeferredPriorFindings(forHead.comment.body);
      if (deferred > 0) {
        const deferral = {
          state: "success",
          outcome: "deferred_finding",
          reason:
            `Ally's review of this head accepts ${deferred} prior ` +
            `${deferred === 1 ? "finding" : "findings"} as tracked on a follow-up, not fixed.`,
        } as const;
        if (isCreditableAllyReviewSubmission(forHead.comment, reviewerBotLogin)) return deferral;
        // Off the review surface the deferral is HELD, not returned
        // (PEN-4431). `deferred_finding` is only less positive than `clean`;
        // against a `carried_finding` red it is a PROMOTION, and returning it
        // here skipped `headsWithUndispositionedFinding` entirely. That let an
        // `issues: write` principal clear a carried red with one issue comment
        // attesting the current head and carrying a single `tracked` ledger
        // line -- `countAllyDeferredPriorFindings` counts the line whether or
        // not it names a real finding, and the same entry is correctly refused
        // into `refusedOffReviewSurface` by the ledger that this return never
        // reached (Ally, #2875 at 5359c08e, Important 2).
        //
        // Held rather than suppressed, because the deferral must still be
        // HEARD: the evidence probe reads it as a veto on a clean vouch, so
        // dropping it off this surface would be the fail-OPEN the surface
        // check below is explicitly written not to cause. It is returned
        // unchanged once no red carries, which keeps that veto and the
        // `ci/ally-head-attested` schedule signal (`deferred_finding` is
        // `success` there) exactly as they were.
        heldDeferral = deferral;
      }
      // Name the source that decided this, because "clean" from a counted
      // structured block and "clean" from the prose fallback are different
      // claims with different failure modes, and the whole point of BLO-32695
      // is being able to tell which one you are looking at. Without this the
      // gate description is identical either way, so a silent regression back
      // onto the prose path — the exact thing this change retires — would be
      // invisible on the PR.
      // Both phrasings are kept inside MAX_COMMIT_STATUS_DESCRIPTION. The writer
      // in github-app-auth.ts slices at 140 before the POST, so an overlong
      // description is never rejected — it is silently cut, and what it cuts is
      // the tail, which is where the source attribution lives. Pinned by test.
      // The SURFACE check sits here, on `clean` alone, and deliberately NOT on
      // the deferral above (PEN-4431). The two look like one rule and are not:
      //
      //   - `clean` is the gate's strongest positive. Requiring a review
      //     submission narrows who can produce it, which is the whole point.
      //   - `deferred_finding` reads as positive against `carried_finding`,
      //     but against `clean` it is a DOWNGRADE — it is the only thing that
      //     tells a reader a residual was accepted rather than fixed, and the
      //     evidence probe reads it as a veto on `clean`. Gating it on the
      //     surface therefore makes the probe MORE permissive: the deferral
      //     stops being heard, nothing vetoes, and a clean vouch lands on a
      //     head whose review accepted a residual. That is a fail-OPEN, and it
      //     is the direction this module must not get wrong.
      //
      // So the deferral is heard from either surface, under the same reasoning
      // as the blocking branch above: anything that can only make the verdict
      // less positive stays surface-blind. Caught by
      // "a tracked deferral on either surface beats a clean one on the other"
      // in `evidence-truth.test.ts`, which fails if this check moves back up.
      if (!isCreditableAllyReviewSubmission(forHead.comment, reviewerBotLogin)) {
        // Held rather than returned, like every other withheld positive: the
        // carry-forward ledger below still has to run.
        withheldPositive = {
          state: "success",
          outcome: "not_evaluated",
          // A comment does attest this head and reports nothing blocking,
          // which is exactly what this marker asserts. `authorIsReviewer` is
          // deliberately absent: the shape is unreachable for a SURFACE reason
          // and the evidence probe reads that marker as the identity claim.
          headAttested: true,
          reason:
            "The only comment attesting this head is a plain issue comment, not a review submission.",
        };
      } else {
        const source =
          parseAllyVerdictBlock(forHead.comment.body).kind === "ok"
            ? "its structured ally-verdict block"
            : "prose fallback (no ally-verdict block)";
        return {
          state: "success",
          outcome: "clean",
          reason: `Ally's most recent consolidated-review comment for this head reports no unresolved findings, per ${source}.`,
        };
      }
    }
  }

  // Nothing attests this head, or what does cannot make the positive claim. A
  // finding raised against an earlier head is not dispositioned by replacing
  // that head, so it carries forward rather than going green (BLO-29711). It is
  // disposed by a later clean review of that same earlier head, or by a later
  // review that names it as resolved in its prior-findings ledger — see
  // headsWithUndispositionedFinding. It also clears the moment an INDEPENDENT
  // review attests the current head; the author's own attestation does not,
  // which is why `withheldPositive` falls through to here rather than returning.
  // Note that none of those routes exists while the reviewer itself is failing
  // to run, which is the state that strands a PR here.
  const [carried] = headsWithUndispositionedFinding(
    history,
    reviewerBotLogin,
    input.prAuthorLane?.trim().toLowerCase() || null,
  );
  if (carried) {
    const shortHead = carried.attestedHeadSha.slice(0, 7);
    // The tail is conditional because `withheldPositive` is exactly the state
    // in which a comment DOES attest the current head. Saying "no comment
    // attests the current head" there invites the author to post one — which
    // they just did, and which cannot clear a carried finding. Naming why the
    // attestation did not count is the difference between a red that routes
    // the author to the reviewer and a red that routes them into a loop.
    // Tails measure 38 / 52 / 54 / 55. That 55 bounds the LAST branch below to
    // 131 (its 76-character lead plus the tail), inside the 140 cap. It does
    // not bound the two list branches: each budgets its list against whatever
    // the tail leaves and cuts between entries, so neither can exceed 140
    // however long the list — the cap the list-branch tests pin with `<= 140`.
    // 131 is that one branch's ceiling, not the file's, and the 52-character
    // refusal tail added below does not move it.
    //
    // The refusal is checked FIRST because it is the most specific cause and
    // the only one the author cannot guess: the other three tails all describe
    // a missing attestation, whereas this one describes an attestation that
    // exists, retires the finding on its face, and was refused. Saying "no
    // comment attests the current head" there is true of the head and false
    // about the cause, and it routes the author to post another comment — the
    // exact loop the conditional tail exists to avoid.
    // The surface refusal joins the same ordering and for the same reason: it
    // too describes an attestation that EXISTS and retires the finding on its
    // face, so the three "missing attestation" tails below would all be true
    // of the head and false about the cause. At 49 characters it is inside the
    // 55 the budget arithmetic below is written against, so it does not move
    // the 131-character ceiling.
    // The ordering refusal joins the group on the same grounds (PEN-5188) and
    // sits last within it. No single ENTRY can reach two of these three — the
    // lane and surface refusals divert an entry out of `ledger` at collection
    // time and this one can only refuse an entry still in it — but a head
    // carrying several findings can reach two causes by different entries, and
    // there the existing order decides. Last is the right slot for it: the
    // other two name a refusal that stands until someone else acts, whereas
    // this one clears on a re-submission, so reporting either of those first
    // never understates what the reader has to do. It is checked ahead of the
    // "missing attestation" tails because its remedy is neither a comment nor
    // a push — the reviewer re-submits the same verdict with a current
    // timestamp — and on the measured instance (#3199) two readers concluded
    // from the inherited author-identity tail that no action was needed and
    // the red would clear itself, which it does not. At 46 characters it is
    // inside the same 55.
    const carriedTail = carried.selfRetiredByAuthorLane
      ? "; its retirement came from the PR author's own lane."
      : carried.retirementRefusedOffReviewSurface
        ? "; its retirement was a comment, not a review."
      : carried.retirementPredatesAttestation
        ? "; its retirement predates the review it names."
      : !withheldPositive
        ? "; no comment attests the current head."
        : withheldPositive.authorUnknown
          ? "; its only attestation is not known to be independent."
          : "; the only comment attesting it is the PR author's own.";
    // Both clauses have to reach the author, and GitHub caps a commit-status
    // description at 140 characters. The tail is the one an author is least
    // likely to guess — it is the only thing that says why the attestation
    // they just posted did not count — so it is never the part that gets cut.
    //
    // That forces two things. This lead is terser than the no-verb branch's:
    // the ordinary "A finding from Ally's review of <head> is undispositioned:
    // unrecognized ledger verbs " lead is 86 characters and leaves 0 and -1 for
    // the two longest tails, i.e. the verb list it exists to introduce cannot be
    // rendered at all. And the verb list is budgeted against what the tail
    // actually leaves rather than against a standalone cap, because the regex
    // behind `disposition` accepts an arbitrarily long verb. Worst case (plural
    // lead, longest tail) still leaves 21 characters for it; the `Math.max(0,
    // …)` floor is there because a negative budget would otherwise reach
    // `fitQuotedTokens` and elide against it, so a future longer tail would
    // overflow the cap silently instead of dropping the verb list.
    //
    // PEN-3157 asked whether this republishes model-authored text to a public
    // commit status without a scrub, since the verb is lifted verbatim out of
    // an Ally review comment body. It does not, and the reason is worth having
    // in writing because the interpolation looks unbounded here: the verb is
    // unbounded in LENGTH but not in ALPHABET. It reaches this line through the
    // single capture group `([a-z][a-z-]*)` in
    // `PRIOR_FINDING_DISPOSITION_PATTERN` (ally-review-detection.ts), the only
    // writer of `disposition`, so it is lowercase letters and hyphens and
    // nothing else. That admits no credential this codebase is exposed to — an
    // AWS key id, a bearer token, a JWT and a PEM all carry uppercase, digits,
    // or punctuation outside that class. See the invariant test in
    // `github-write-egress-scrub.test.ts`, which fails if the class widens.
    // Defence in depth still applies: `githubPostCommitStatusDetailed` scrubs
    // every description on the way out, so widening the class would be caught
    // by the boundary even if that test were deleted.
    const verbLead =
      `Undispositioned finding from ${shortHead}: unrecognized ledger ` +
      `${carried.unrecognizedVerbs.length === 1 ? "verb" : "verbs"} `;
    const verbList = fitQuotedTokens(
      carried.unrecognizedVerbs.map((verb) => `"${verb}"`),
      Math.max(0, MAX_COMMIT_STATUS_DESCRIPTION - verbLead.length - carriedTail.length),
    );
    // Names the ledger entries Ally still owes for this head by the same
    // `prior:<sha>` and `<severity> <index>` an entry is written with, so the
    // reader can transcribe them rather than reverse-engineer them from the
    // review. Each `<severity> <index>` is quoted so a multi-entry list stays
    // legible, which means the rendered text is not a literal copy of an entry
    // bullet. It is deliberately terser than the no-verb lead below (36
    // characters against 76) because the identities are the payload here, not
    // the prose: 36 plus the longest tail at 55 leaves 49, enough for two
    // identities whole.
    //
    // Message only. The red is already correct under #1707 and nothing here
    // reads back into the verdict — crediting a mirror relation as a ledger
    // alias is the separate design call BLO-42525 reserves to the owner.
    const unnamedLead = `No ledger entry names prior:${shortHead} `;
    const unnamedList = fitQuotedTokens(
      carried.unnamedFindings.map((finding) => `"${finding}"`),
      Math.max(0, MAX_COMMIT_STATUS_DESCRIPTION - unnamedLead.length - carriedTail.length),
    );
    const reason = carried.unrecognizedVerbs.length
      ? verbLead + verbList + carriedTail
      : carried.unnamedFindings.length
        ? unnamedLead + unnamedList + carriedTail
        : `An unresolved finding from Ally's review of ${shortHead} is still undispositioned` +
          carriedTail;
    return {
      state: "failure",
      outcome: "carried_finding",
      reason,
      commentCreatedAt: new Date(toEpochMs(carried.comment.createdAt)).toISOString(),
      carriedFromHeadSha: carried.attestedHeadSha,
      // Carried forward so the caller still fetches the author on this route.
      // A distinct author's at-head attestation clears the carry outright (the
      // `clean` return above), so pinning this red on the author-blind pass
      // would publish a red the evidence does not support.
      ...(withheldPositive?.authorUnknown ? { authorUnknown: true as const } : {}),
    };
  }

  // The withheld positive is the accurate verdict only once no red carries: a
  // comment DOES attest this head, so the generic "no comment attests" reason
  // below would be false, and `authorUnknown` has to survive for the caller to
  // know this is the one outcome worth a PR-author fetch.
  // The held deferral outranks `withheldPositive` here. Both can be set at
  // once -- an issue comment carrying a deferral is held by the branch above
  // and then also trips the surface check below it -- and of the two only
  // `deferred_finding` still says a residual was accepted, which is the claim
  // the evidence probe vetoes on. `not_evaluated` would silently drop it.
  // (The author-withheld shapes are set in branches the deferral cannot
  // reach, so this choice is only ever between the surface-withheld pair.)
  return (
    heldDeferral ??
    withheldPositive ?? {
      state: "success",
      outcome: "not_evaluated",
      reason: "No Ally consolidated-review comment attests to reviewing this head.",
    }
  );
}

/**
 * Check-run conclusion for a verdict.
 *
 * This is the whole point of publishing a check-run alongside the commit
 * status (BLO-33657). The status surface collapses `clean` and `not_evaluated`
 * into one green `success`, because a legacy status has only four states and
 * none of the other three is both honest and non-blocking: `pending` deadlocks
 * every formally-reviewed PR (the constraint BLO-29711 pinned), and
 * `failure`/`error` assert a finding that does not exist.
 *
 * `neutral` is the state that was missing. It renders distinctly from green in
 * the UI and in `check-runs` API reads, and it does not block merge — so a
 * reader can tell "reviewed and clean" from "nothing reviewed this head" by the
 * conclusion alone, without parsing the human-readable description.
 *
 * `deferred_finding` takes `neutral` for the same reason it exists: it is
 * non-blocking but is not a clean pass, and `success` is the one conclusion
 * that would assert otherwise. It shares the conclusion with `not_evaluated`
 * and is separated from it by the title — both are "did not pass, does not
 * block", which is precisely what `neutral` means.
 */
export function commentReviewGateCheckConclusion(
  verdict: Pick<CommentReviewGateVerdict, "state" | "outcome">,
): GitHubCheckRunConclusion {
  if (verdict.state === "failure") return "failure";
  return verdict.outcome === "clean" ? "success" : "neutral";
}

/** Short check-run title, so the conclusion is legible without opening it. */
export function commentReviewGateCheckTitle(
  verdict: Pick<CommentReviewGateVerdict, "state" | "outcome">,
): string {
  switch (verdict.outcome) {
    case "clean":
      return "Reviewed at this head — no unresolved findings";
    case "deferred_finding":
      return "Accepted finding tracked on a follow-up — not fixed";
    case "blocking_finding":
      return "Unresolved finding at this head";
    case "carried_finding":
      return "Unresolved finding carried from an earlier head";
    // Deliberately does not say "finding": this outcome is neither evidence of
    // review nor evidence of a finding, and the title is the surface a reader
    // sees before opening the check. Calling it a finding here would re-commit
    // the misreport BLO-32695 exists to end, on the one line most likely to be
    // read in isolation.
    case "unreadable_verdict":
      return "Verdict block unreadable — no finding asserted";
    case "not_evaluated":
      // "independent" carries the self-attested case (BLO-34316), where a
      // comment DOES attest this head — the author's own. Saying "no
      // comment-shaped review attests this head" there would be false, which is
      // the same laundering one level down from the green it replaces. The
      // summary (`verdict.reason`) names which of the two it was.
      return "Not evaluated — no independent comment-shaped review attests this head";
  }
}

/**
 * Name of the schedule-signal check-run (ally-gated heavy CI, design 4.0b).
 *
 * A literal and not configuration, on purpose. The dispatchers that read this
 * signal key on this exact string and on this App's id, so a chart value that
 * could rename it would let an operator point the signal at a name some branch
 * rule already requires. The deployment test pins that no env var and no chart
 * value reaches it.
 */
export const ALLY_HEAD_ATTESTED_CHECK_NAME = "ci/ally-head-attested";

/**
 * Conclusions the schedule signal may carry. `failure` is excluded by the TYPE
 * rather than by a branch someone could edit: this signal has no way to block
 * anything, because the gate's own check-run already carries every finding.
 */
export type AllyHeadAttestedConclusion = Exclude<GitHubCheckRunConclusion, "failure">;

/**
 * Conclusion of the `ci/ally-head-attested` schedule signal.
 *
 * `success` iff an Ally consolidated-review comment attests THIS exact head and
 * nothing at that head blocks it: the verdict is `clean`, `deferred_finding`, or
 * the withheld positive of a self-attestation (the branches that set
 * `withheldPositive` in evaluateCommentReviewGate). Otherwise `neutral`. Never
 * `failure`.
 *
 * Why this exists. The gate's own check-run is `success` only for `clean`, and
 * BLO-34316 withholds `clean` whenever the PR author shares the reviewer's
 * identity, which is every PR the App opens. A heavy-CI dispatcher that waits
 * for "Ally attested this head" would starve on that whole population, and this
 * is the typed surface that still says it. It deliberately does NOT ask for
 * independence from the author, which is exactly why it is a schedule signal
 * and never review evidence: it decides WHEN heavy CI may run, never WHETHER a
 * change may merge.
 *
 * "Attests this exact head" needs no separate lookup here. Every verdict that
 * can reach `success` is built inside the `forHead` branch of
 * evaluateCommentReviewGate, whose comment was matched on
 * `extractAllyReviewedHeadSha` equal to the evaluated head, and the one
 * `not_evaluated` that is NOT built there (no comment attests the head) does not
 * carry `headAttested`.
 *
 * A finding at this head, a finding carried from an earlier head and an
 * unreadable verdict are all `neutral`, not `failure`. They are blocking states,
 * but the gate's own check-run reports them; this one carries no findings of its
 * own, so a second red here would be a duplicate nobody can clear separately.
 *
 * The switch is exhaustive on purpose: a new outcome fails to compile until
 * someone decides what it means for scheduling.
 */
export function allyHeadAttestedCheckConclusion(
  verdict: CommentReviewGateVerdict,
): AllyHeadAttestedConclusion {
  switch (verdict.outcome) {
    case "clean":
    case "deferred_finding":
      return "success";
    case "not_evaluated":
      return verdict.headAttested === true ? "success" : "neutral";
    case "blocking_finding":
    case "carried_finding":
    case "unreadable_verdict":
      return "neutral";
  }
}

/** Short title for the schedule signal, so its meaning is legible before it is opened. */
export function allyHeadAttestedCheckTitle(conclusion: AllyHeadAttestedConclusion): string {
  return conclusion === "success"
    ? "Schedule signal: Ally attested this head, nothing blocking"
    : "Schedule signal: no non-blocking Ally attestation of this head";
}

/**
 * Why the schedule signal landed where it did. Written from the typed verdict,
 * never by re-reading `verdict.reason`: that string describes the MERGE gate's
 * reading ("nothing independent reviewed it") and would contradict a `success`
 * here.
 */
function allyHeadAttestedWhy(verdict: CommentReviewGateVerdict): string {
  switch (verdict.outcome) {
    case "clean":
      return "An Ally consolidated-review comment attests this exact head and reports no unresolved finding.";
    case "deferred_finding":
      return (
        "An Ally consolidated-review comment attests this exact head; the findings it leaves open " +
        "were accepted as tracked on a follow-up, not fixed."
      );
    case "not_evaluated":
      return verdict.headAttested === true
        ? "An Ally consolidated-review comment attests this exact head and reports no unresolved finding. " +
            "Its independence from the PR author is not established, so the review gate withholds its " +
            "clean claim; this signal does not depend on authorship."
        : "No Ally consolidated-review comment attests this exact head.";
    case "blocking_finding":
      return "Ally's review of this exact head carries an unresolved finding.";
    case "carried_finding":
      return "A finding from an earlier head is still undispositioned.";
    case "unreadable_verdict":
      return "Ally's newest review of this head carries a verdict block that could not be read.";
  }
}

/**
 * Check-run summary for the schedule signal.
 *
 * Says in so many words that the check is never a required context. That
 * sentence is not decoration: this check is `success` for a PR the review gate
 * deliberately reports `neutral`, and `neutral` or absent on a head that is
 * perfectly mergeable, so requiring it would either authorize a merge the gate
 * withheld or block one it allowed. The deployment test pins the sentence for
 * every verdict, and the check test pins that the egress scrub leaves it
 * intact, so neither a reword nor a redaction can quietly drop it.
 */
export function allyHeadAttestedCheckSummary(
  verdict: CommentReviewGateVerdict,
  gateContext: string,
): string {
  return (
    `${allyHeadAttestedWhy(verdict)}\n\n` +
    "Schedule signal only. It says WHEN heavy CI may run at this head, never WHETHER the change may " +
    "merge, and it is not review evidence. It must never be added to required contexts (branch " +
    "protection, rulesets or the merge queue): a success here authorizes nothing, and a neutral or " +
    `missing result must block nothing. Findings are reported by "${gateContext.trim()}".`
  );
}

/**
 * A green status published under a `review/`-prefixed context reads as "this
 * head was reviewed and was clean". For the `not_evaluated` outcome that
 * reading is false, and no state can fix it: `pending`/`failure` on absence
 * would deadlock every formally-reviewed PR. The remedy is to publish outside
 * the `review/` namespace — done for the Blockcast deployment, whose live
 * context is now `gate/ally-comment-findings`. This predicate stays as the
 * assertion point so a future config change cannot silently move the gate back
 * under `review/` (BLO-29711).
 *
 * Note this only ever described the *status* surface. Renaming stopped the
 * misreading for a reader who inspects the namespace, not for one who reads the
 * colour; the check-run's `neutral` conclusion is what addresses the colour
 * (BLO-33657).
 */
export function commentReviewGateVerdictIsMisreadable(
  verdict: CommentReviewGateVerdict,
  context: string,
): boolean {
  return (
    verdict.outcome === "not_evaluated" &&
    verdict.state === "success" &&
    context.trim().toLowerCase().startsWith("review/")
  );
}

/**
 * Contexts to supersede with a retirement pointer, given the live context.
 *
 * The live context is excluded even if an operator also lists it as retired:
 * writing a retirement pointer over the verdict we just published would
 * replace a real `failure` with a green, which is the exact fail-open this
 * issue exists to remove.
 */
export function retiredCommentReviewGateContexts(
  retired: readonly string[] | null | undefined,
  liveContext: string,
): string[] {
  const live = liveContext.trim().toLowerCase();
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of retired ?? []) {
    const context = raw?.trim();
    if (!context) continue;
    const key = context.toLowerCase();
    if (key === live || seen.has(key)) continue;
    seen.add(key);
    result.push(context);
  }
  return result;
}

// GitHub truncates commit-status descriptions at 140 characters. The pointer to
// the live context is the entire value of a retirement write, so fall back to a
// shorter phrasing rather than letting the context name be cut in half.
const MAX_COMMIT_STATUS_DESCRIPTION = 140;

/**
 * Description for a superseded context, given the live verdict.
 *
 * Takes the whole verdict rather than just its state, because the state alone
 * cannot distinguish the two greens. `clean` and `not_evaluated` both publish
 * `success` — that collapse is deliberate and load-bearing (BLO-29711: no other
 * legacy state is both honest and non-blocking) — so a retirement row rendered
 * from the state alone says "findings now publish elsewhere" for a head nothing
 * reviewed. Green, `review/`-namespaced, and claiming more than the gate knows:
 * the exact shape `scripts/check-comment-review-gate-census.mjs` exists to
 * count, and worded so that the census skipped it (BLO-34742).
 *
 * So the not-evaluated phrasing deliberately DOES trip the census's
 * `admitsNothingEvaluated` pattern, and the other two deliberately do not. That
 * is not a widening of what counts as a violation — the retired mirror of a
 * not-evaluated verdict always was one — it is the row becoming visible to the
 * audit. Fixed here rather than by adding a fourth alternative to the census
 * regex, per BLO-32695: the gate owns the wording, so the gate is where the
 * wording is made honest.
 *
 * "No INDEPENDENT … comment attests" rather than "no … comment attests": on the
 * self-attested and author-unknown routes a comment does attest this head, and
 * the objection is that its author wrote it. Saying nothing attests there is
 * false, and invites the author to post another (the same reason
 * `commentReviewGateCheckTitle` carries the qualifier, and the same loop the
 * `carriedTail` above exists to close).
 *
 * The blocking phrasing exists because the retirement write mirrors the live
 * state (see `supersedeRetiredContexts`). A red row whose description only said
 * "retired" would read as the retirement itself having failed.
 */
export function commentReviewGateRetirementDescription(
  liveContext: string,
  verdict: Pick<CommentReviewGateVerdict, "state" | "outcome">,
): string {
  const target = liveContext.trim();
  // Both phrasings per case, so the overflow fallback below can shorten
  // without changing which claim the row makes.
  const phrasings = (name: string): { full: string; short: string } => {
    if (verdict.state === "failure") {
      return {
        full: `Retired. Unresolved finding stands; "${name}" carries the verdict.`,
        short: `Retired. Unresolved finding; see "${name}".`,
      };
    }
    if (verdict.outcome === "not_evaluated") {
      return {
        full: `Retired. No independent Ally consolidated-review comment attests this head; "${name}" carries the verdict.`,
        short: `Retired. No independent Ally consolidated-review comment attests this head; see "${name}".`,
      };
    }
    return {
      full: `Retired. Comment-shaped review findings now publish to "${name}".`,
      short: `Retired. Findings now publish to "${name}".`,
    };
  };
  const { full, short } = phrasings(target);
  if (full.length <= MAX_COMMIT_STATUS_DESCRIPTION) return full;
  if (short.length <= MAX_COMMIT_STATUS_DESCRIPTION) return short;
  // Both phrasings overflow, so the context name itself is what is long.
  // Elide the NAME rather than slicing the rendered sentence: a blind slice
  // cuts the name mid-token and drops the closing quote, which is exactly the
  // "cut in half" outcome the fallback exists to avoid. Unreachable with
  // today's names; pinned by test so it stays true if a name grows.
  const budget = MAX_COMMIT_STATUS_DESCRIPTION - phrasings("").short.length - 1;
  if (budget <= 0) return short.slice(0, MAX_COMMIT_STATUS_DESCRIPTION);
  return phrasings(`${target.slice(0, budget)}…`).short;
}

/**
 * The status row to write over a retired context, given the live verdict.
 *
 * Split out as a pure function so the mirroring invariant is testable without
 * standing up the GitHub client: "a blocking live verdict never produces a
 * green retirement row" is the property that keeps a still-required legacy
 * context from being satisfied while the live one blocks. See
 * `supersedeRetiredContexts` for why that case is reachable.
 */
export function commentReviewGateRetirementStatus(
  liveContext: string,
  verdict: Pick<CommentReviewGateVerdict, "state" | "outcome">,
): { state: CommentReviewGateVerdict["state"]; description: string } {
  return {
    state: verdict.state,
    description: commentReviewGateRetirementDescription(liveContext, verdict),
  };
}

export type PrCommentReviewGateCheckResult =
  | { posted: true; verdict: CommentReviewGateVerdict }
  | {
      posted: false;
      reason: "not_configured" | "fetch_failed" | "post_failed" | "retirement_failed" | "coalesced";
      postFailure?: string;
      retirementDeliveries?: Array<{
        sha: string;
        context: string;
        state: CommentReviewGateVerdict["state"];
        description: string;
        targetUrl: string | null;
      }>;
    };

export interface PrCommentReviewGateCheckInput {
  repoFullName: string;
  prNumber: number;
  headSha?: string | null;
  prUrl?: string | null;
  // Required, not optional. This handle is the only cross-process boundary
  // serializing evaluations of one head: the in-process `gateEvaluationChains`
  // map below does not span API pods. When it was optional, any caller that
  // forgot it silently got the unsynchronized path and re-opened the
  // out-of-order-verdict race. Test injection passes a stub.
  db: Db;
}

const TRANSIENT_RETRY_DELAYS_MS = [250, 1000];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withBoundedRetry<T>(attempt: () => Promise<T>, shouldRetry: (result: T) => boolean): Promise<T> {
  let result = await attempt();
  for (const delayMs of TRANSIENT_RETRY_DELAYS_MS) {
    if (!shouldRetry(result)) break;
    await sleep(delayMs);
    result = await attempt();
  }
  return result;
}

// GitHub accepts the most recently written status for a context as
// authoritative. Serialize evaluations for the same PR/context and fetch
// fresh state inside each turn, so a delayed older snapshot cannot overwrite a
// verdict computed by a newer webhook delivery.
//
// ⚠ This is the IN-PROCESS chain and it is keyed per PULL REQUEST, which is a
// different key from the cross-process lock `executeCommentReviewGateCheck`
// takes (`repo#headSha`). Both statements are accurate about their own lock,
// and reading them as one claim is a documented trap: PEN-3818 took the `db`
// handle's "serializing evaluations of one head" for a contradiction of this
// line and filed the missing `headSha` HERE as the root cause of a merge-gate
// bypass. It is not. The SHA lock already orders every evaluation of a head,
// across pull requests; this key cannot be SHA-scoped anyway, since the head is
// not resolved until inside the executor. What the bypass actually needed was
// for the VERDICT to be SHA-scoped rather than PR-scoped — see the sweep in
// `publish`, which is where that fix lives.
const gateEvaluationChains = new Map<string, Promise<unknown>>();

function serializeGateEvaluation<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = gateEvaluationChains.get(key) ?? Promise.resolve();
  const settled = previous.then(run, run);
  const tracked = settled.then(
    () => undefined,
    () => undefined,
  );
  gateEvaluationChains.set(key, tracked);
  void tracked.then(() => {
    if (gateEvaluationChains.get(key) === tracked) gateEvaluationChains.delete(key);
  });
  return settled;
}

/**
 * Fetch comment history and publish the opt-in commit status. A missing
 * context makes this a strict no-op, so deployments retain current behavior
 * until their branch rules explicitly require the new status.
 */
export async function runPrCommentReviewGateCheck(
  input: PrCommentReviewGateCheckInput,
): Promise<PrCommentReviewGateCheckResult> {
  const config = loadConfig();
  const context = config.prCommentReviewGateStatusContext.trim();
  if (!context) return { posted: false, reason: "not_configured" };

  // Fail closed rather than evaluating unsynchronized. `db` is required by the
  // type, but this module is reachable from JS callers and from tests that are
  // excluded from `tsc`, so the invariant needs a runtime edge too. Publishing
  // a verdict without the cross-process lock is the out-of-order-write bug this
  // gate already had once; refusing to publish is the recoverable direction,
  // because the next webhook for this head re-evaluates.
  if (!input.db) {
    throw new Error(
      "runPrCommentReviewGateCheck requires `db`: it is the cross-process lock that keeps a " +
        "stale verdict from overwriting a newer one. Pass the request's database handle.",
    );
  }

  const key = `${input.repoFullName}#${input.prNumber}#${context}`;
  return serializeGateEvaluation(key, () => executeCommentReviewGateCheck(input, context, config));
}

/**
 * One warning per repo when the SHA-scoped peer enumeration cannot be read.
 *
 * Separate set from the check-run writers' for the reason theirs are separate
 * from each other: the failures are independent and each names a different
 * consequence. This one is the only warning in this module that fires on a
 * path where NOTHING was published — a silent "still evaluating" is otherwise
 * indistinguishable from a healthy quiet head, and the most likely cause is a
 * missing grant rather than a transient, so it needs to be diagnosable.
 */
const peerEnumerationWarnings = new Set<string>();

function warnOnceOnPeerEnumerationFailure(
  repoFullName: string,
  headSha: string,
  reason: string,
  context: string,
): void {
  if (peerEnumerationWarnings.has(repoFullName)) return;
  peerEnumerationWarnings.add(repoFullName);
  console.warn(
    `[pr-comment-review-gate] Could not enumerate the open pull requests at ` +
      `${repoFullName}@${headSha.slice(0, 7)}: ${reason}. Withholding a "${context}" green rather ` +
      "than publishing one that cannot be shown to hold for every PR at this head (PEN-3818); the " +
      "next webhook for this head re-evaluates. A 403 here means the installation is missing " +
      "`pull_requests: read`.",
  );
}

const misreadableContextWarnings = new Set<string>();

function warnOnceIfMisreadableContext(verdict: CommentReviewGateVerdict, context: string): void {
  if (!commentReviewGateVerdictIsMisreadable(verdict, context)) return;
  if (misreadableContextWarnings.has(context)) return;
  misreadableContextWarnings.add(context);
  console.warn(
    `[pr-comment-review-gate] Publishing a green not-evaluated verdict under "${context}". ` +
      "A review/-prefixed context reads as review evidence, which this fail-open gate cannot " +
      "provide. Move it outside the review/ namespace once branch protection is updated (BLO-29711).",
  );
}

async function executeCommentReviewGateCheck(
  input: PrCommentReviewGateCheckInput,
  context: string,
  config: ReturnType<typeof loadConfig>,
): Promise<PrCommentReviewGateCheckResult> {
  const reviewerBotLogin = config.prReviewerBotLogin.trim() || DEFAULT_PR_REVIEWER_BOT_LOGIN;
  const headSha =
    input.headSha?.trim() ||
    (await withBoundedRetry(
      () => githubFetchPrHeadSha({ repoFullName: input.repoFullName, prNumber: input.prNumber }),
      (sha) => sha == null,
    ));
  if (!headSha) return { posted: false, reason: "fetch_failed" };

  // Both surfaces, because Ally uses whichever is available to it: a
  // `COMMENTED` pull_request_review on `/pulls/{n}/reviews`, or a plain issue
  // comment. Called inside the shared lock. Otherwise two API pods can compute
  // against different snapshots and publish an older verdict after a newer one
  // (BLO-29711).
  //
  // Takes a PR number rather than closing over `input.prNumber`, because the
  // SHA-scoped sweep below reads the review history of the OTHER pull requests
  // at this head too (PEN-3818).
  //
  // `null` is "unreadable", never "no comments". Every caller must leave the
  // prior status untouched on `null` rather than publish a verdict computed
  // from partial history.
  const loadComments = async (prNumber: number): Promise<CommentReviewGateComment[] | null> => {
    const [issueComments, prReviews] = await Promise.all([
      withBoundedRetry(
        () => githubListIssueCommentsWithTimestamps({ repoFullName: input.repoFullName, prNumber }),
        (result) => result == null,
      ),
      withBoundedRetry(
        () =>
          githubListPrReviewsWithTimestamps({
            repoFullName: input.repoFullName,
            prNumber,
            includeSweepDismissed: true,
          }),
        (result) => result == null,
      ),
    ]);
    if (issueComments == null || prReviews == null) return null;

    // Tagged at the only place that knows, which is here: downstream both
    // arrays are the same shape and the distinction is unrecoverable once they
    // are concatenated (PEN-4431). Tag before the concat, never after.
    return [
      ...issueComments.map((comment) => ({
        authorLogin: comment.login,
        body: comment.body,
        createdAt: comment.createdAt,
        surface: "issue_comment" as const,
      })),
      ...prReviews.map((review) => ({
        authorLogin: review.login,
        body: review.body,
        createdAt: review.createdAt,
        surface: "pull_request_review" as const,
        sweepDismissed: review.sweepDismissed,
      })),
    ];
  };

  // The git author email on THIS commit, memoized. It is a property of the
  // head, not of the pull request, so every PR at this SHA shares one answer
  // and one fetch — which is what keeps the sweep below from re-reading it per
  // peer. `null` means unknown, and unknown CREDITS a retirement, matching the
  // contract `githubFetchCommitAuthorEmail` documents.
  let authorLaneResolved = false;
  let authorLaneValue: string | null = null;
  const resolveAuthorLane = async (): Promise<string | null> => {
    if (authorLaneResolved) return authorLaneValue;
    authorLaneResolved = true;
    authorLaneValue = await withBoundedRetry(
      () => githubFetchCommitAuthorEmail({ repoFullName: input.repoFullName, sha: headSha }),
      (email) => email == null,
    );
    return authorLaneValue;
  };

  // `fence` must run before every GitHub write: it throws once this evaluation
  // no longer owns the head, and the lock helper turns that into a coalesced
  // re-evaluation rather than a write without exclusivity.
  const publish = async (fence: GithubStatusFence): Promise<PrCommentReviewGateCheckResult> => {
    const comments = await loadComments(input.prNumber);
    if (comments == null) return { posted: false, reason: "fetch_failed" };

    // Evaluate author-blind FIRST. Only `clean` reads the author, and both red
    // outcomes stand on the comment surfaces alone — so fetching the author up
    // front made an unreadable `GET /pulls/{n}` suppress a `blocking_finding`
    // or `carried_finding` that was already fully justified, leaving the merge
    // surface showing that finding as absent rather than red. A red going
    // silent is the direction this module must not get wrong.
    // The same ordering governs the LANE read added below, for the same
    // reason: both are facts about the author, and neither may silence a red
    // the comment surfaces already justify.
    //
    // The TOKEN SPACE is settled: BLO-32695's owner ruled on 2026-10-10 that
    // `reviewer` carries the lane's full git author email, lowercased and
    // compared verbatim (`ally@paperclip.blockcast.net`), overturning that
    // row's earlier agent-uuid wording. GitHub carries no agent uuid anywhere,
    // so a uuid is this same string plus a join; an agent's stored `urlKey` is
    // already the email's local-part, and the email additionally keeps a human
    // author or the App from colliding with a lane slug. Both sides already
    // lowercase (`ally-review-detection.ts` on parse, the
    // `prAuthorLane?.trim().toLowerCase()` feeding
    // `headsWithUndispositionedFinding` here), so no normalization is owed and
    // `githubFetchCommitAuthorEmail` deliberately does none of its own.
    let verdict = evaluateCommentReviewGate({
      comments,
      headSha,
      reviewerBotLogin,
      prAuthorLogin: null,
      prAuthorLane: null,
    });

    // The author LANE (BLO-43550), supplying what BLO-34389 shipped exercised
    // by tests and hardcoded `null` in production.
    //
    // Gated on a DECLARED lane rather than on the verdict outcome. While no
    // comment in a PR's corpus carries `reviewer` this costs zero extra GitHub
    // calls, and it goes live by itself the day a producer emits one — no
    // ordering constraint against `.planning/ally-agent/AGENTS.md`'s emitter in
    // either direction. Gating on the outcome instead would skip exactly the
    // route the exclusion exists to red: a retirement that has already turned
    // the verdict green is not distinguishable, from the outcome alone, from
    // one that never existed.
    //
    // The predicate is one honest question — does any body here declare a lane
    // at all — rather than a partial replay of the consumer's filter chain
    // (`isAllyConsolidatedReviewComment` → attested head → ledger entries).
    // Mirroring one link of that chain would read as a complete mirror while
    // being none, and a predicate STRICTER than the consumer's would skip a
    // fetch the exclusion needed, leaving it silently inert again. Looser is
    // the safe direction: its whole cost is one wasted GET on a corpus that
    // quotes a verdict block without being one, and it cannot move a verdict.
    //
    // Placed AFTER the author-blind pass, and `null` on failure, so an
    // unreadable `GET /repos/{o}/{r}/commits/{sha}` can only ever leave this
    // verdict where the author-blind pass already put it. A null lane CREDITS
    // the retirement — today's behaviour — so this read can make the verdict
    // redder and never quieter.
    //
    // ⚠ `reviewer` is a SELF-DECLARATION, not a trust boundary. This read
    // disambiguates which lane authored a review-shaped comment, on the honest
    // case that is the one actually measured. A lane set on retiring its own
    // finding writes the whole block itself and need only omit the field to be
    // credited exactly as before. Nothing here prevents that, and no
    // description this gate publishes may imply otherwise.
    let prAuthorLane: string | null = null;
    if (comments.some((comment) => allyVerdictReviewerLane(comment.body) !== null)) {
      prAuthorLane = await resolveAuthorLane();
      if (prAuthorLane) {
        verdict = evaluateCommentReviewGate({
          comments,
          headSha,
          reviewerBotLogin,
          prAuthorLogin: null,
          prAuthorLane,
        });
      }
    }

    // `authorUnknown` marks every outcome the author could still change, which
    // is both the withheld positive and the carried finding that consumed it —
    // gating on the OUTCOME instead would never fetch on the carried route, and
    // `clean` is unreachable on the author-blind pass by construction.
    //
    // Read off the lane-informed verdict above, which is safe because the flag
    // is INVARIANT under that re-evaluation: it is carried from
    // `withheldPositive`, which is computed from the at-head attestation and
    // `prAuthorLogin` alone and never consults the lane, while the lane can
    // only add carried findings. Reading the later verdict is also the
    // conservative choice if that ever stopped holding — it reflects strictly
    // more evidence than the author-blind one.
    if ("authorUnknown" in verdict && verdict.authorUnknown) {
      const prAuthorLogin = await withBoundedRetry(
        () => githubFetchPrAuthorLogin({ repoFullName: input.repoFullName, prNumber: input.prNumber }),
        (login) => login == null,
      );
      if (prAuthorLogin) {
        verdict = evaluateCommentReviewGate({
          comments,
          headSha,
          reviewerBotLogin,
          prAuthorLogin,
          prAuthorLane,
        });
      } else if (verdict.state === "success") {
        // Publishing `neutral` on incomplete evidence would overwrite a correct
        // earlier verdict with a weaker one on a transient 5xx. Not publishing
        // leaves it standing, and the next webhook re-evaluates.
        return { posted: false, reason: "fetch_failed" };
      }
      // A `failure` stands on the comment surfaces alone — the author can only
      // ever soften it — so it publishes even with the author unread. Going
      // silent there is the direction this module must not get wrong.
    }

    // ── The verdict is a property of the SHA, not of this pull request ──
    //
    // Everything above computed `verdict` from ONE pull request's review
    // history. Every artifact below publishes it at `headSha`, which GitHub
    // shares with every other pull request whose head is this commit. Those two
    // scopes were never reconciled, and the gap is directly exploitable
    // (PEN-3818): open any pull request at a victim PR's head SHA and it
    // evaluates on its own empty review history, legitimately reaches the
    // fail-open "no Ally consolidated-review comment attests to reviewing this
    // head", and publishes `success` over the victim's red findings gate.
    // Reproduced against production on 2026-10-05 with one `gh pr create` —
    // no force-push, no review, no elevated permission, no interaction with the
    // victim at all. It does not self-heal: closing the probe PR and deleting
    // its branch left the false green standing, pointing at a closed PR.
    //
    // ⚠ This is NOT the serialization fix that row proposed first, and that one
    // would not have closed it. Evaluations of one head are ALREADY serialized
    // cross-process by `withGithubStatusDeliveryLock`, keyed `repo#headSha`
    // below. (The row read the `db` handle's comment — "serializing evaluations
    // of one head" — against `gateEvaluationChains`' — "the same PR/context" —
    // and took them for a contradiction. They describe two different locks, and
    // each is accurate about its own.) Ordering was never the defect: with
    // perfect serialization the wrong PR still wins, it just wins last.
    //
    // So: ask the SHA-scoped question. Enumerate every OPEN pull request at this
    // head and take the STRICTEST verdict — a green must mean no PR at this head
    // is red, which is the claim a SHA-keyed status actually makes.
    //
    // Only on `success`. A `failure` is already the strictest outcome this gate
    // has, so a peer could not change it, and skipping the sweep there keeps the
    // red path at exactly its current cost — the direction this module must not
    // get slower or more failure-prone, since a red going silent is the one
    // outcome it must never produce.
    //
    // Known residual, deliberately not papered over: `GET /commits/{sha}/pulls`
    // is index-backed and the association of a BRAND-NEW pull request can lag.
    // That lag does not run in the attack's direction — the victim is the
    // long-open PR, whose association indexed long ago, and the probe's own row
    // is skipped here regardless — so it does not reopen the demonstrated hole.
    // The row's option 3 (refuse to overwrite an existing `failure` written for
    // another PR) was considered as a lag-free second layer and NOT taken: the
    // existing red names its PR only by `target_url`, and honouring it blindly
    // wedges the legitimate case where that PR has since been closed, trading a
    // narrow residual for a merge-blocking one with no lever.
    let targetUrl = input.prUrl ?? null;
    if (verdict.state === "success") {
      const peers = await withBoundedRetry(
        () => githubListOpenPullRequestsForHeadSha({ repoFullName: input.repoFullName, sha: headSha }),
        (result) => "error" in result,
      );
      if ("error" in peers) {
        // Fail closed, and note WHICH way that points: we are about to publish a
        // green, and an unreadable enumeration cannot support it. Coercing the
        // failed read to "no peers" would restore the exact bypass this exists to
        // close, on the quiet path where no status changes state. Not publishing
        // leaves the prior verdict standing and the next webhook re-evaluates —
        // the same recoverable direction the author-login read takes directly
        // above.
        warnOnceOnPeerEnumerationFailure(input.repoFullName, headSha, peers.error, context);
        return { posted: false, reason: "fetch_failed" };
      }

      for (const peer of peers.pullRequests) {
        if (peer.number === input.prNumber) continue;
        const peerComments = await loadComments(peer.number);
        // Same refusal, same reason: an unreadable peer is not a clean one.
        if (peerComments == null) return { posted: false, reason: "fetch_failed" };

        // Author-blind FIRST, mirroring the main path's ordering and for the
        // same reason. It is NOT sufficient on its own, and the cheap-looking
        // claim that it is — "every red stands on the comment surfaces alone" —
        // is false for exactly one outcome: `carried_finding` can come back
        // with `authorUnknown`, and a DISTINCT author's at-head attestation
        // clears that carry outright (`evaluateCommentReviewGate` says so where
        // it sets the flag). Adopting such a red would publish, onto a shared
        // head, a verdict the peer's own evaluation would never publish — the
        // mirror image of the bypass this sweep exists to close, and reachable
        // the same cheap way. So the author is read on precisely that route,
        // below, and nowhere else.
        let peerLane: string | null = null;
        let peerVerdict = evaluateCommentReviewGate({
          comments: peerComments,
          headSha,
          reviewerBotLogin,
          prAuthorLogin: null,
          prAuthorLane: null,
        });
        // The lane read can only ever make a verdict REDDER (it adds carried
        // findings; a null lane credits the retirement), so it is worth taking
        // on a peer that came back green and declares a lane, and worth skipping
        // on one already red. Memoized: the lane is the commit author at this
        // SHA, identical for every PR here, so the whole sweep costs at most one
        // extra fetch however many peers there are.
        if (
          peerVerdict.state === "success" &&
          peerComments.some((comment) => allyVerdictReviewerLane(comment.body) !== null)
        ) {
          peerLane = await resolveAuthorLane();
          if (peerLane) {
            peerVerdict = evaluateCommentReviewGate({
              comments: peerComments,
              headSha,
              reviewerBotLogin,
              prAuthorLogin: null,
              prAuthorLane: peerLane,
            });
          }
        }

        // The one route where a peer's red is not yet supported by the
        // evidence. `authorUnknown` marks a verdict the author could still
        // change, and on a `failure` that means `carried_finding` whose carry a
        // distinct author's at-head attestation would clear. Resolve it before
        // adopting, with the lane the pass above actually used.
        if (peerVerdict.state === "failure" && "authorUnknown" in peerVerdict && peerVerdict.authorUnknown) {
          const peerAuthorLogin = await withBoundedRetry(
            () => githubFetchPrAuthorLogin({ repoFullName: input.repoFullName, prNumber: peer.number }),
            (login) => login == null,
          );
          // Refuse rather than adopt, and note this is the OPPOSITE call from
          // the main path's on the same flag. There, an unresolved author
          // leaves a PR's own red standing, because the author can only soften
          // it and a red going silent is the worse outcome. Here the red is not
          // ours: adopting it on an unread author paints THIS pull request —
          // and the shared head — red on evidence we could not confirm, with
          // the peer's own evaluation free to disagree on its next webhook. The
          // peer still publishes its own red if it genuinely has one, so
          // withholding loses no signal and the next webhook re-evaluates.
          if (!peerAuthorLogin) return { posted: false, reason: "fetch_failed" };
          peerVerdict = evaluateCommentReviewGate({
            comments: peerComments,
            headSha,
            reviewerBotLogin,
            prAuthorLogin: peerAuthorLogin,
            prAuthorLane: peerLane,
          });
        }

        if (peerVerdict.state === "failure") {
          verdict = peerVerdict;
          // Retarget at the peer. `verdict.reason` is left exactly as computed —
          // it is a true statement about this HEAD, which is what a SHA-keyed
          // status describes — and the target URL is what carries the provenance,
          // so a reader following the red lands on the pull request whose review
          // justifies it rather than on the one that happened to evaluate last.
          targetUrl = peer.url ?? targetUrl;
          break;
        }
      }
    }

    warnOnceIfMisreadableContext(verdict, context);
    // Every downstream write takes the retargeted input, so the four artifacts
    // at this SHA agree on both the verdict and the pull request that justifies
    // it. Identical to `input` whenever the sweep adopted nothing, which is the
    // overwhelmingly common case.
    const publishInput = targetUrl === (input.prUrl ?? null) ? input : { ...input, prUrl: targetUrl };
    const posted = await withBoundedRetry<GitHubCommitStatusPostResult>(
      async () => {
        await fence();
        return githubPostCommitStatusDetailed({
          repoFullName: input.repoFullName,
          sha: headSha,
          context,
          state: verdict.state,
          description: verdict.reason,
          targetUrl,
        });
      },
      (result) => !result.ok && result.retryable,
    );
    if (!posted.ok) return { posted: false, reason: "post_failed", postFailure: posted.reason };

    await publishCheckRunMirror(publishInput, headSha, context, verdict, fence);

    // The retirement write is merge-facing and the signal is not, so retirement
    // goes first and the signal is written LAST, after every write that decides
    // anything. A retired context mirrors a blocking verdict onto a legacy
    // context that may still be a required check (BLO-26602), and all of this
    // runs under the status key's bounded hold, which a degraded Checks API can
    // spend: three 30s hangs and their backoff cost the mirror 91s, and a
    // signal written ahead of retirement cost it another 91s, so the retirement
    // landed at 182s, past the 120s cap the hold had when this was measured.
    //
    // The signal also stays AFTER the mirror. Its `success` is an event a
    // dispatcher wakes on, and the dispatcher then reads the gate's own
    // check-run at this head. Written first, a `success` here could wake it
    // while that check-run still showed an earlier evaluation's `failure`; the
    // dispatcher would read "blocked", and nothing would wake it again, because
    // its verdict arm wakes only on a `success` conclusion (ally-gated CI design
    // 3.4) and a `neutral` mirror, the self-attested population's, is not one.
    //
    // `finally`, so the signal is written even when a retirement throws: that
    // rejects the publish, and the signal has still been written. It contains
    // its own failures, so it never masks the retirement's. Pinned by test.
    // The one exception is a lost status key, which skips it: the coalesced
    // re-evaluation that loss queues republishes it.
    let retirementFailures: Awaited<ReturnType<typeof supersedeRetiredContexts>>;
    try {
      retirementFailures = await supersedeRetiredContexts(publishInput, headSha, context, config, verdict, fence);
    } finally {
      await publishAllyHeadAttestedCheckRun(publishInput, headSha, context, verdict, fence);
    }
    if (retirementFailures.length > 0) {
      // NOT "post_failed": the live status published successfully at line 643
      // above, and only the retired-context cleanup did not. Reporting this as
      // a post failure states the opposite of what happened for the field that
      // matters most. `retirementDeliveries` used to be the sole discriminator
      // between the two, which is easy to get wrong from outside — a distinct
      // reason makes both states self-describing.
      return {
        posted: false,
        reason: "retirement_failed",
        postFailure: retirementFailures.map((failure) => `${failure.context}: ${failure.reason}`).join(", "),
        retirementDeliveries: retirementFailures.map((failure) => ({
          sha: headSha,
          context: failure.context,
          state: failure.state,
          description: failure.description,
          targetUrl,
        })),
      };
    }

    return { posted: true, verdict };
  };

  // Serialize evidence reads, verdict computation, and all status writes with
  // forced retries. The status key lease is the cross-process boundary,
  // and it is unconditional: `db` is required precisely so there is no
  // unsynchronized fall-through for a caller to reach by omission.
  const published = await withGithubStatusDeliveryLock(input.db, `${input.repoFullName}#${headSha}`, publish);
  if (published) return published;
  // Another evaluation of this head holds the key, and its reads may predate
  // this trigger. Queue a re-evaluation behind it rather than wait for it on a
  // pooled connection (BLO-52499). Triggers that arrive during one hold
  // collapse into this single row.
  await enqueueCoalescedGateReevaluation(input.db, {
    repoFullName: input.repoFullName,
    sha: headSha,
    context,
    prNumber: input.prNumber,
    prUrl: input.prUrl,
  });
  return { posted: false, reason: "coalesced" };
}

/**
 * Publish the same verdict as a check-run, alongside the commit status.
 *
 * Dual-emit, not a replacement. The status context may still be a required
 * check somewhere, and this code cannot read branch protection to find out —
 * the App gets 403 on that endpoint — so dropping it could strand every PR in a
 * repo that requires it. The status keeps its existing states; the check-run
 * adds the `neutral` conclusion that the status surface cannot express.
 *
 * Best-effort, and deliberately so: the verdict is already published on the
 * status surface by the time this runs, and the added value here is legibility,
 * not enforcement. Failing the whole check because the check-run write was
 * refused would turn a *better* signal into an outage of the working one — most
 * likely on exactly the deployments whose installation lacks `checks: write`,
 * since that permission is independent of `statuses: write`. Logged once per
 * repo so a missing grant is diagnosable without a log flood.
 */
const checkRunWriteWarnings = new Set<string>();

async function publishCheckRunMirror(
  input: PrCommentReviewGateCheckInput,
  headSha: string,
  context: string,
  verdict: CommentReviewGateVerdict,
  fence: GithubStatusFence,
): Promise<void> {
  let reason: string;
  try {
    const result = await withBoundedRetry<GitHubCommitStatusPostResult>(
      async () => {
        await fence();
        return githubPostCheckRun({
          repoFullName: input.repoFullName,
          sha: headSha,
          name: context,
          conclusion: commentReviewGateCheckConclusion(verdict),
          title: commentReviewGateCheckTitle(verdict),
          summary: verdict.reason,
          detailsUrl: input.prUrl ?? null,
        });
      },
      (attempt) => !attempt.ok && attempt.retryable,
    );
    if (result.ok) return;
    reason = result.reason;
  } catch (error) {
    // Not a write failure: the evaluation lost the head, and the caller
    // re-queues it. Swallowing it here would let the publish write on.
    if (error instanceof GithubStatusKeyLost) throw error;
    // "Best-effort" has to mean it too. `githubPostCheckRun` returns a
    // classified result rather than throwing, but it can still throw for
    // reasons outside its own error handling — an unmocked export under test,
    // a module that failed to load. Letting that escape would reject the whole
    // publish and lose the commit status that was already written, which is the
    // exact "a better signal takes out the working one" outcome this function
    // is structured to avoid.
    reason = error instanceof Error ? error.message : String(error);
  }
  if (checkRunWriteWarnings.has(input.repoFullName)) return;
  checkRunWriteWarnings.add(input.repoFullName);
  console.warn(
    `[pr-comment-review-gate] Could not publish the "${context}" check-run on ${input.repoFullName}: ` +
      `${reason}. The commit status is still authoritative, but "not evaluated" and ` +
      `"reviewed clean" both render green there — the check-run is what separates them. ` +
      "A 403 here means the installation is missing `checks: write` (BLO-33657).",
  );
}

/**
 * Publish the `ci/ally-head-attested` schedule signal for one head.
 *
 * Written on EVERY evaluation, `neutral` included, and not only when it is
 * `success`. A consumer takes the newest check-run of a name, so a later
 * evaluation that no longer attests the head (a review dismissed after it
 * attested, a blocking review landing at the same head) has to be able to
 * supersede an earlier `success`; staying silent would leave the earlier one
 * standing for a dispatcher to act on.
 *
 * Best-effort, for the reason `publishCheckRunMirror` is, with a weaker
 * consequence still: this signal is never a required context and never merge
 * authority, so a refused or thrown write costs heavy CI some latency, not
 * safety. Failing the check over it would let the schedule signal take out the
 * commit status that does gate.
 *
 * ONE attempt, unlike the status and the mirror, which are retried. It runs
 * inside the status key's bounded hold, which a degraded Checks API can spend
 * (a retried hung write costs 91s of it), it is written after every write that
 * decides anything, and it is rewritten by the next evaluation of the head.
 *
 * What a lost write costs is NOT recovered by anything yet. The outbox backstop
 * (`processGateReevaluation`) and the redrive sweep both key on the gate's
 * commit STATUS, which this evaluation did publish, so neither re-drives a head
 * whose only missing write is this check-run, and Ally's review is normally the
 * last event at a head, so no later webhook re-evaluates it either. For the
 * App-authored population this is the only positive signal, so one lost write
 * leaves that head waiting on a human (a rerun, or the bypass lever). No
 * consumer reads this signal in this change, so nothing waits on it yet; making
 * the write durable (a distinct result the redrive sweep and the outbox
 * freshness guard honour) is a prerequisite of the first consumer, not of this
 * change.
 *
 * Logged once per repo so a missing `checks: write` grant is diagnosable
 * without a log flood. A separate set from the mirror's, because the two writes
 * can fail independently and each failure names a different consequence.
 */
const allyHeadAttestedWriteWarnings = new Set<string>();

async function publishAllyHeadAttestedCheckRun(
  input: PrCommentReviewGateCheckInput,
  headSha: string,
  gateContext: string,
  verdict: CommentReviewGateVerdict,
  fence: GithubStatusFence,
): Promise<void> {
  let reason: string;
  try {
    await fence();
    const conclusion = allyHeadAttestedCheckConclusion(verdict);
    const result = await githubPostCheckRun({
      repoFullName: input.repoFullName,
      sha: headSha,
      name: ALLY_HEAD_ATTESTED_CHECK_NAME,
      conclusion,
      title: allyHeadAttestedCheckTitle(conclusion),
      summary: allyHeadAttestedCheckSummary(verdict, gateContext),
      detailsUrl: input.prUrl ?? null,
    });
    if (result.ok) return;
    reason = result.reason;
  } catch (error) {
    if (error instanceof GithubStatusKeyLost) throw error;
    // Same reasoning as the mirror's catch: a classified failure comes back as a
    // result, but an unmocked export or a module that failed to load throws, and
    // letting that escape would reject the publish and lose the commit status
    // that was already written.
    reason = error instanceof Error ? error.message : String(error);
  }
  if (allyHeadAttestedWriteWarnings.has(input.repoFullName)) return;
  allyHeadAttestedWriteWarnings.add(input.repoFullName);
  console.warn(
    `[pr-comment-review-gate] Could not publish the "${ALLY_HEAD_ATTESTED_CHECK_NAME}" schedule-signal ` +
      `check-run on ${input.repoFullName}: ${reason}. Heavy CI that waits on it stays queued until a ` +
      `later evaluation of this head republishes it (nothing re-drives it on its own); "${gateContext}" ` +
      "and the commit status are unaffected. A 403 here means the installation is missing `checks: write`.",
  );
}

/**
 * Overwrite each retired context with a pointer to the live one.
 *
 * Why this is code in the gate rather than a one-shot sweep. GitHub's Commit
 * Statuses API has create and list but no delete, so renaming the context
 * cannot retract what was already written under the old name: every head that
 * carries the old fail-open green keeps carrying it. Measured 2026-08-22, 42 of
 * 43 open PRs in Blockcast/penstock-llm-proxy-core were in exactly that state.
 * Only the credential that wrote those rows can overwrite them — the App's own
 * installation token, the one used here — so an operator script cannot do it.
 * Riding the gate's existing evaluations reaches each PR the next time it is
 * evaluated, with no sweep and no human chore.
 *
 * State mirrors the live verdict rather than being a fixed `success`. A retired
 * context is not necessarily a powerless one: an operator may still have it in
 * required checks while the new context is not yet required (BLO-26602 is
 * exactly that migration), and this code cannot see branch protection to find
 * out — the App gets 403 on that endpoint. An unconditional green would then
 * satisfy the still-required legacy check while the live context reports a
 * blocking finding, letting a PR with unresolved Critical/Important findings
 * merge: the same fail-open this issue exists to remove, reintroduced through
 * the cleanup path. Mirroring costs nothing where the context is already
 * non-required (the row is informational either way) and preserves the block
 * where it is not. It also never paints a PR red that the live context is not
 * already painting red, which was the original argument for a fixed `success`.
 *
 * Best-effort by construction: the live verdict is already published, and
 * failing the check over cleanup of a superseded row would let a retired
 * context break the live one.
 */
async function supersedeRetiredContexts(
  input: PrCommentReviewGateCheckInput,
  headSha: string,
  liveContext: string,
  config: ReturnType<typeof loadConfig>,
  verdict: CommentReviewGateVerdict,
  fence: GithubStatusFence,
): Promise<Array<{ context: string; reason: string; state: CommentReviewGateVerdict["state"]; description: string }>> {
  const retiredContexts = retiredCommentReviewGateContexts(
    config.prCommentReviewGateRetiredStatusContexts,
    liveContext,
  );
  if (retiredContexts.length === 0) return [];

  const retirement = commentReviewGateRetirementStatus(liveContext, verdict);
  // allSettled, not all: the publish must not settle while a sibling POST is
  // still in flight, or the caller would free the status key under it.
  const settled = await Promise.allSettled(
    retiredContexts.map(async (retiredContext) => {
      const post = () =>
        withBoundedRetry<GitHubCommitStatusPostResult>(
          async () => {
            await fence();
            return githubPostCommitStatusDetailed({
              repoFullName: input.repoFullName,
              sha: headSha,
              context: retiredContext,
              state: retirement.state,
              description: retirement.description,
              targetUrl: input.prUrl ?? null,
            });
          },
          (attempt) => !attempt.ok && attempt.retryable,
        );
      const result = await post();
      if (!result.ok) {
        console.warn(
          `[pr-comment-review-gate] Could not supersede retired context "${retiredContext}" on ` +
            `${input.repoFullName}@${headSha.slice(0, 7)}: ${result.reason}. Queuing a durable retry.`,
        );
        return {
          context: retiredContext,
          reason: result.reason,
          state: retirement.state,
          description: retirement.description,
        };
      }
      return null;
    }),
  );
  const rejected = settled.filter((result): result is PromiseRejectedResult => result.status === "rejected");
  if (rejected.length > 0) {
    // A lost key outranks any other throw: it must reach the caller as a lost
    // key, never as a retirement failure queued for a forced replay.
    throw (rejected.find((result) => result.reason instanceof GithubStatusKeyLost) ?? rejected[0]!).reason;
  }
  return settled.flatMap((result) => (result.status === "fulfilled" && result.value ? [result.value] : []));
}
