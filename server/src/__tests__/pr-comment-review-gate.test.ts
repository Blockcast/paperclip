import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

// @ts-expect-error -- plain-JS census script; imported for its own predicate so
// the retirement description is checked against the real thing, not a copy.
import { admitsNothingEvaluated } from "../../../scripts/check-comment-review-gate-census.mjs";

import {
  extractAllyPriorFindingDispositions,
  extractAllyReportedFindingRefs,
  extractAllyReviewedHeadSha,
  hasActionablePrReviewFeedback,
  hasAllyConsolidatedReviewHeading,
  isPublishableToken,
  parseAllyVerdictBlock,
} from "../services/ally-review-detection.js";
import {
  commentReviewGateCheckConclusion,
  commentReviewGateCheckTitle,
  commentReviewGateRetirementDescription,
  commentReviewGateRetirementStatus,
  commentReviewGateVerdictIsMisreadable,
  evaluateCommentReviewGate,
  retiredCommentReviewGateContexts,
} from "../services/pr-comment-review-gate.js";

const OLD_HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CURRENT_HEAD = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const INTERMEDIATE_HEAD = "cccccccccccccccccccccccccccccccccccccccc";
const ALLY_BOT_LOGIN = "allyblockcast[bot]";
// A PR author who is NOT the reviewer identity. Required to reach `clean`
// (BLO-34316): the gate's positive claim is that someone other than the author
// examined this head, so every fixture asserting `clean` has to name a distinct
// author. Those fixtures double as the control showing the gate was narrowed
// rather than switched off.
const DISTINCT_PR_AUTHOR = "some-contributor";

function reviewBody(headSha: string, lines: string[]): string {
  return ["## Ally — Consolidated PR Review", `Reviewed head: ${headSha}`, ...lines].join("\n");
}

function blockingReview(headSha: string): string {
  return reviewBody(headSha, [
    "### Critical Issues (0)",
    "### Important Issues (1)",
    "- The queue can merge this head before its review finding is resolved.",
    "### Recommended Action",
    "Fix the gate before merge.",
  ]);
}

function cleanReview(headSha: string): string {
  return reviewBody(headSha, ["### Critical Issues (0)", "### Important Issues (0)", "No findings."]);
}

function allyComment(body: string, createdAt: string) {
  // Defaults to the review surface because that is what Ally actually files:
  // measured 2026-10-20 on `Blockcast/paperclip`, 83 of 83 consolidated-review
  // bodies across the 40 most recent PRs and all 5 open ones were review
  // submissions and 0 were issue comments (PEN-4431). `allyIssueComment` below
  // is the explicit opt-out for the cases that test the surface rule itself.
  return { authorLogin: ALLY_BOT_LOGIN, body, createdAt, surface: "pull_request_review" as const };
}

/**
 * The same body, carried as a plain `POST /issues/{n}/comments` instead of a
 * review submission. The surface is the only axis that differs from
 * `allyComment`, which is what makes the PEN-4431 cases below one-variable
 * tests rather than two.
 */
function allyIssueComment(body: string, createdAt: string) {
  return { authorLogin: ALLY_BOT_LOGIN, body, createdAt, surface: "issue_comment" as const };
}

/**
 * A clean review that also carries a prior-findings ledger entry, in the shape
 * Ally emits: `- **prior:<short sha> <severity> <n>** — <verb> — <detail>`.
 */
function dispositioningReview(headSha: string, priorHeadSha: string, disposition: string): string {
  return reviewBody(headSha, [
    "### Prior Findings Dispositioned (1)",
    `- **prior:${priorHeadSha.slice(0, 7)} important 1** — ${disposition} — re-checked against this head.`,
    "### Critical Issues (0)",
    "### Important Issues (0)",
  ]);
}

/**
 * A blocking review raising `findingCount` findings, so a later ledger can
 * carry a distinct unrecognized verb against each one.
 */
function blockingReviewWithFindings(headSha: string, findingCount: number): string {
  return reviewBody(headSha, [
    "### Critical Issues (0)",
    `### Important Issues (${findingCount})`,
    ...Array.from({ length: findingCount }, (_, i) => `- Finding ${i + 1} on this head.`),
    "### Recommended Action",
    "Fix the gate before merge.",
  ]);
}

/** A clean review whose ledger dispositions finding `i` with `verbs[i]`. */
function multiDispositionReview(headSha: string, priorHeadSha: string, verbs: string[]): string {
  return reviewBody(headSha, [
    `### Prior Findings Dispositioned (${verbs.length})`,
    ...verbs.map(
      (verb, i) =>
        `- **prior:${priorHeadSha.slice(0, 7)} important ${i + 1}** — ${verb} — re-checked against this head.`,
    ),
    "### Critical Issues (0)",
    "### Important Issues (0)",
  ]);
}

describe("evaluateCommentReviewGate", () => {
  it("fails the #1022 shape: an Ally comment finding for the current head", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [allyComment(blockingReview(CURRENT_HEAD), "2026-08-04T20:09:19Z")],
    });

    expect(verdict.state).toBe("failure");
    if (verdict.state === "failure") {
      expect(verdict.commentCreatedAt).toBe("2026-08-04T20:09:19.000Z");
    }
  });

  it("lets a later clean review of the same head clear an earlier finding", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(blockingReview(CURRENT_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "success" });
  });

  it("carries an undispositioned finding forward across a replacement head", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z")],
    });

    // Replacing the head does not disposition the finding, so the gate must not
    // go green on it (BLO-29711).
    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    if (verdict.outcome === "carried_finding") {
      expect(verdict.carriedFromHeadSha).toBe(OLD_HEAD);
    }
  });

  it("clears a carried finding once Ally attests the replacement head", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "clean" });
  });

  it("does not carry forward when the newest attestation of an earlier head is clean", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(cleanReview(OLD_HEAD), "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
  });

  it("keeps carrying a finding when the clean review attests a different head", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(cleanReview(INTERMEDIATE_HEAD), "2026-08-04T21:09:19Z"),
      ],
    });

    // A(blocking) -> B(clean) -> C(unattested). B's clean review examined a
    // different tree, so it does not disposition A's finding: comment
    // chronology is not commit ancestry. Reading only the globally newest
    // attestation dropped A silently.
    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    if (verdict.outcome === "carried_finding") {
      expect(verdict.carriedFromHeadSha).toBe(OLD_HEAD);
      expect(verdict.commentCreatedAt).toBe("2026-08-04T20:09:19.000Z");
    }
  });

  it("carries the newest of several undispositioned heads", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(blockingReview(INTERMEDIATE_HEAD), "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    if (verdict.outcome === "carried_finding") {
      expect(verdict.carriedFromHeadSha).toBe(INTERMEDIATE_HEAD);
    }
  });

  it("still clears when every attested head was re-reviewed clean", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(blockingReview(INTERMEDIATE_HEAD), "2026-08-04T20:39:19Z"),
        allyComment(cleanReview(OLD_HEAD), "2026-08-04T21:09:19Z"),
        allyComment(cleanReview(INTERMEDIATE_HEAD), "2026-08-04T21:39:19Z"),
      ],
    });

    // Per-head disposition must not become a ratchet that no clean review can
    // release: each head's own newest attestation is clean here.
    expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
  });

  it("lets a clean review of the current head disposition every earlier finding", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(blockingReview(INTERMEDIATE_HEAD), "2026-08-04T20:39:19Z"),
        allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T21:09:19Z"),
      ],
    });

    // Ally examined the exact tree being merged and found nothing. That is the
    // strongest evidence available, so it releases the carry.
    expect(verdict).toMatchObject({ state: "success", outcome: "clean" });
  });

  it("does not mistake a prior-head disposition ledger for a new finding", () => {
    // Shape taken from a real Ally re-review (PR #1441 @d7cdeb75): the body
    // dispositions earlier findings by head and severity while reporting zero
    // open issues. Counting those bullets as findings would make every
    // re-review permanently blocking.
    const body = reviewBody(CURRENT_HEAD, [
      `- **prior:${OLD_HEAD.slice(0, 7)} critical 1** — fixed — the terminator is gone.`,
      `- **prior:${OLD_HEAD.slice(0, 7)} important 1** — fixed — the assertion is back.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);

    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      comments: [allyComment(body, "2026-08-04T21:09:19Z")],
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "clean" });
  });

  it("lets a later review's ledger disposition a finding from a head it replaced", () => {
    // The Blockcast/libmmt#362 shape. Ally found a Critical on OLD_HEAD, the
    // author fixed it, Ally reviewed INTERMEDIATE_HEAD clean and recorded
    // `prior:<old> — fixed`, then the author pushed once more. Ally's ledger is
    // a direct assertion that it re-checked that finding, which is exactly the
    // evidence a merely-clean review of an unrelated head lacks. Without this,
    // #362 sat red on a finding its own reviewer had already closed.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "fixed"), "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
  });

  it("does not let a still-present disposition clear the finding it reports", () => {
    // `still-present` asserts the opposite of `fixed`; the sibling consistency
    // guard treats it as a blocking verdict (I2c). Reading the ledger without
    // reading the verb would invert its meaning.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(
          dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "still-present"),
          "2026-08-04T21:09:19Z",
        ),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    if (verdict.outcome === "carried_finding") {
      expect(verdict.carriedFromHeadSha).toBe(OLD_HEAD);
    }
  });

  it("does not let an unrecognized disposition verb clear a finding", () => {
    // Fail closed on vocabulary we have not seen: a new word in Ally's ledger
    // must not silently unblock a merge before anyone decides that it should.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(
          dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "acknowledged"),
          "2026-08-04T21:09:19Z",
        ),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
  });

  // BLO-36903. Before `tracked`, a finding the reviewer accepted onto a
  // follow-up had no truthful ledger verb: `fixed` and `no-longer-applicable`
  // are both false of a live defect, and `still-present` — the only honest
  // option left — blocks. So Ally's own recommended landing path was
  // unreachable through the ledger and the residual had to be demoted to prose.
  it("reports a tracked residual at this head as deferred, not clean", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(
          dispositioningReview(CURRENT_HEAD, OLD_HEAD, "tracked"),
          "2026-08-04T21:09:19Z",
        ),
      ],
    });

    // Non-blocking is the point of the verb...
    expect(verdict.state).toBe("success");
    // ...and saying so out loud is the other half: a human approver must be
    // able to see that a residual was accepted rather than fixed.
    expect(verdict.outcome).toBe("deferred_finding");
    expect(verdict.reason).toMatch(/tracked on a follow-up/i);
    expect(verdict.reason).not.toMatch(/no unresolved findings/i);
  });

  it("still reports a review with no deferral as clean", () => {
    // Control for the case above: the deferred branch must be reached by the
    // ledger verb, not by merely having any ledger or any prior head.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(dispositioningReview(CURRENT_HEAD, OLD_HEAD, "fixed"), "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "clean" });
  });

  it("does not let an unbalanced fence above the ledger downgrade a deferral to clean", () => {
    // Ally's template attests the head in its opening lines and puts the ledger
    // after the buckets, so a fence left open between them blanks the ledger on
    // the emitted-only reading while the attestation and the 0/0 survive. Read
    // that way the head went `clean` / `success`: a false claim that an accepted
    // residual was fixed. Moving the fence below the ledger holds the body
    // otherwise fixed, so fence position alone cannot be what decides it.
    const buckets = ["### Critical Issues (0)", "### Important Issues (0)"];
    const ledger = [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} important 1** - tracked - accepted onto the follow-up.`,
    ];
    const unterminatedFence = ["```ts", "const unterminated = true;"];

    for (const lines of [
      [...buckets, ...unterminatedFence, ...ledger],
      [...buckets, ...ledger, ...unterminatedFence],
    ]) {
      const verdict = evaluateCommentReviewGate({
        prAuthorLane: null,
        headSha: CURRENT_HEAD,
        prAuthorLogin: DISTINCT_PR_AUTHOR,
        comments: [
          allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
          allyComment(reviewBody(CURRENT_HEAD, lines), "2026-08-04T21:09:19Z"),
        ],
      });

      expect(verdict).toMatchObject({ state: "success", outcome: "deferred_finding" });
      expect(verdict.reason).toMatch(/accepts 1 prior finding as tracked/);
    }
  });

  it("does not let a tracked entry clear a head that still carries a finding", () => {
    // Precedence: a `tracked` ledger entry is a statement about one prior
    // finding, not about the review carrying it. A current head that raises its
    // own finding still blocks.
    const body = reviewBody(CURRENT_HEAD, [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} important 1** — tracked — accepted onto the follow-up.`,
      "### Critical Issues (0)",
      "### Important Issues (1)",
      "- A separate defect this head introduced.",
      "### Recommended Action",
      "Fix Critical issues before merge.",
    ]);
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: null,
      comments: [allyComment(body, "2026-08-04T21:09:19Z")],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "blocking_finding" });
  });

  it("stops carrying an earlier head's finding once it is tracked", () => {
    // The carry-forward half. `tracked` disposes the finding for the purpose of
    // holding the PR red, exactly as `fixed` does — the difference between them
    // is reported, not enforced.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: null,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(
          dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "tracked"),
          "2026-08-04T21:09:19Z",
        ),
      ],
    });

    expect(verdict.state).toBe("success");
    expect(verdict.outcome).not.toBe("carried_finding");
  });

  it("reads Ally's emphasised ledger verb, the libmmt#524 shape (BLO-42492)", () => {
    // Ally emits the verb bolded as well as bare: `— **fixed** —`. The prose
    // ledger pattern required a bare verb, so the whole bullet dropped and the
    // gate reported the prior head undispositioned 9 seconds after the at-head
    // review dispositioned it `fixed`. Both of libmmt#524's ledger bullets are
    // this shape, and its reviews carry no structured verdict block, so the
    // prose path is the only reader.
    //
    // The author IS the reviewer identity here, as on every Ally-authored PR,
    // which is what produced the observed tail "the only comment attesting it
    // is the PR author's own". Post-fix the carry is gone and the verdict falls
    // back to the documented self-attestation fail-open — non-blocking, and
    // deliberately not `clean`.
    const ledgerLine =
      `- **prior:${OLD_HEAD.slice(0, 7)} important 1** — **fixed** — ` +
      "`packages/container/src/__tests__/fec-track-coverage-invariants.test.ts:8` — all three " +
      "requested sentences landed, and the diff is comment-only.";
    const atHead = reviewBody(INTERMEDIATE_HEAD, [
      "### Prior Findings Dispositioned (1)",
      ledgerLine,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);

    expect(extractAllyPriorFindingDispositions(atHead)).toEqual([
      {
        shortSha: OLD_HEAD.slice(0, 7),
        severity: "important",
        index: 1,
        disposition: "fixed",
        kind: "retires",
      },
    ]);

    const verdict = evaluateCommentReviewGate({
      headSha: INTERMEDIATE_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      prAuthorLane: null,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-10-09T02:10:07Z"),
        allyComment(atHead, "2026-10-09T16:34:27Z"),
      ],
    });

    expect(verdict.state).toBe("success");
    expect(verdict.outcome).not.toBe("carried_finding");
  });

  it("emphasis does not widen the ledger vocabulary (BLO-42492)", () => {
    // The negative control for the widening above: `[*_]{0,3}` admits the
    // emphasis, never a verb. An unknown verb still fails closed whether or not
    // it is bolded, so this cannot retire a finding Ally did not retire.
    const unknownVerb = reviewBody(INTERMEDIATE_HEAD, [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} important 1** — **wibble** — re-checked against this head.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);

    expect(extractAllyPriorFindingDispositions(unknownVerb)).toMatchObject([
      { disposition: "wibble", kind: "unrecognized" },
    ]);

    const verdict = evaluateCommentReviewGate({
      headSha: INTERMEDIATE_HEAD,
      prAuthorLogin: null,
      prAuthorLane: null,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-10-09T02:10:07Z"),
        allyComment(unknownVerb, "2026-10-09T16:34:27Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
  });

  it("keeps carrying a head whose findings are only partly tracked", () => {
    // One entry must not clear a review that reported several findings — the
    // `isFullyDispositioned` invariant, re-pinned for the new verb because
    // widening the disposing set is exactly the change that could break it.
    const twoFindings = reviewBody(OLD_HEAD, [
      "### Critical Issues (0)",
      "### Important Issues (2)",
      "- The first defect.",
      "- The second defect.",
      "### Recommended Action",
      "Fix Critical issues before merge.",
    ]);
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: null,
      comments: [
        allyComment(twoFindings, "2026-08-04T20:09:19Z"),
        allyComment(
          dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "tracked"),
          "2026-08-04T21:09:19Z",
        ),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
  });

  it("does not let a ledger entry disposition a finding raised after it", () => {
    // Ally re-raising a finding on a head it previously cleared is the newer
    // fact. A ledger entry can only speak to findings that existed when it was
    // written.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "fixed"), "2026-08-04T20:09:19Z"),
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    if (verdict.outcome === "carried_finding") {
      expect(verdict.carriedFromHeadSha).toBe(OLD_HEAD);
    }
  });

  it("matches the ledger's abbreviated SHA as a prefix, not a substring", () => {
    // SUFFIX_MATCH_HEAD contains `d4d4d4d` seven characters in. Matching the
    // abbreviated SHA anywhere in the head would clear a finding the ledger
    // never named — git abbreviations identify a commit by its leading
    // characters, so only a prefix match means "this commit".
    const suffixMatchHead = `eeeeeee${"d4d4d4d"}${"f".repeat(26)}`;

    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(blockingReview(suffixMatchHead), "2026-08-04T20:09:19Z"),
        allyComment(
          dispositioningReview(INTERMEDIATE_HEAD, "d4d4d4d4d4d4d4d4", "fixed"),
          "2026-08-04T21:09:19Z",
        ),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    if (verdict.outcome === "carried_finding") {
      expect(verdict.carriedFromHeadSha).toBe(suffixMatchHead);
    }
  });

  it("keeps a head carried when its ledger retires only some of its findings", () => {
    // A head can raise several findings, and Ally numbers them within their
    // severity bucket. Matching the ledger on the head alone would let a single
    // `fixed` entry clear all of them, dropping an unresolved Important finding
    // out of a merge gate.
    const twoFindings = reviewBody(OLD_HEAD, [
      "### Critical Issues (1)",
      "- The terminator is missing.",
      "### Important Issues (1)",
      "- The assertion was deleted.",
    ]);
    const partialLedger = reviewBody(INTERMEDIATE_HEAD, [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} critical 1** — fixed — the terminator is back.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);

    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(twoFindings, "2026-08-04T20:09:19Z"),
        allyComment(partialLedger, "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    if (verdict.outcome === "carried_finding") {
      expect(verdict.carriedFromHeadSha).toBe(OLD_HEAD);
    }
  });

  it("clears a head once its ledger retires every finding it raised", () => {
    const twoFindings = reviewBody(OLD_HEAD, [
      "### Critical Issues (1)",
      "- The terminator is missing.",
      "### Important Issues (1)",
      "- The assertion was deleted.",
    ]);
    const fullLedger = reviewBody(INTERMEDIATE_HEAD, [
      "### Prior Findings Dispositioned (2)",
      `- **prior:${OLD_HEAD.slice(0, 7)} critical 1** — fixed — the terminator is back.`,
      `- **prior:${OLD_HEAD.slice(0, 7)} important 1** — fixed — the assertion is back.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);

    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(twoFindings, "2026-08-04T20:09:19Z"),
        allyComment(fullLedger, "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
  });

  it("does not disposition a head whose findings cannot be enumerated", () => {
    // Blocking feedback from prose rather than a counted bucket yields no
    // finding identities for a ledger to name, so the head stays carried
    // rather than being cleared by an unrelated entry.
    const uncounted = reviewBody(OLD_HEAD, [
      "### Recommended Action",
      "Fix the gate before merge.",
    ]);
    const ledger = reviewBody(INTERMEDIATE_HEAD, [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} critical 1** — fixed — re-checked.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);

    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(uncounted, "2026-08-04T20:09:19Z"),
        allyComment(ledger, "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
  });

  it("retires a prior finding marked no-longer-applicable", () => {
    // The third verb in Ally's vocabulary: the finding does not apply to this
    // code, often because it was incorrect as filed. It retires without
    // implying anything changed. Observed in Blockcast/onprem-k8s#2881,
    // Blockcast/paperclip#1126 and Blockcast/go-amt#93.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(
          dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "no-longer-applicable"),
          "2026-08-04T21:09:19Z",
        ),
      ],
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
  });

  it("keeps unrelated findings when no-longer-applicable retires only one", () => {
    // The retiring verbs must stay per-finding. `no-longer-applicable` gets the
    // same identity matching as `fixed`, so it cannot clear a sibling finding
    // the ledger never named.
    const twoFindings = reviewBody(OLD_HEAD, [
      "### Critical Issues (1)",
      "- The selector is inverted.",
      "### Important Issues (1)",
      "- The assertion was deleted.",
    ]);
    const partialLedger = reviewBody(INTERMEDIATE_HEAD, [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} critical 1** — no-longer-applicable — the policy does not select that target.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);

    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(twoFindings, "2026-08-04T20:09:19Z"),
        allyComment(partialLedger, "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    if (verdict.outcome === "carried_finding") {
      expect(verdict.carriedFromHeadSha).toBe(OLD_HEAD);
    }
  });

  it("names the unrecognized verb that left a finding unretired", () => {
    // Failing closed on an unknown verb is correct, but the ordinary reason
    // says the finding is "undispositioned" while Ally's ledger visibly
    // dispositions it — leaving a reader no way to tell vocabulary drift from
    // a genuinely open finding. The missing `no-longer-applicable` verb was
    // expensive to diagnose for exactly this reason.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "deferred"), "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    expect(verdict.reason).toContain('unrecognized ledger verb "deferred"');
    expect(verdict.reason).toContain(OLD_HEAD.slice(0, 7));
  });

  // BLO-34742. Each clause was covered alone, and only the combination reaches
  // the branch that dropped one. An author who is both ledger-malformed and
  // self-attested was told about the verb and nothing about why the comment
  // they just posted did not count — the half they are least placed to guess.
  it("renders both the unrecognized verb and why the attestation did not count", () => {
    const comments = [
      allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
      allyComment(
        dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "deferred"),
        "2026-08-04T21:09:19Z",
      ),
      allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T22:09:19Z"),
    ];

    const cases = [
      [
        evaluateCommentReviewGate({
          prAuthorLane: null,
          headSha: CURRENT_HEAD,
          prAuthorLogin: ALLY_BOT_LOGIN,
          comments,
        }),
        /the only comment attesting it is the PR author's own/i,
      ],
      [
        evaluateCommentReviewGate({ prAuthorLane: null, headSha: CURRENT_HEAD, prAuthorLogin: null, comments }),
        /its only attestation is not known to be independent/i,
      ],
    ] as const;

    for (const [verdict, tail] of cases) {
      expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
      expect(verdict.reason).toContain('unrecognized ledger verb "deferred"');
      expect(verdict.reason).toMatch(tail);
      // The sentence this branch used to end on, and the one that invites the
      // author to repeat the action that cannot clear a carried finding.
      expect(verdict.reason).not.toMatch(/no comment attests the current head/i);
      // `verdict.reason` is written to the commit-status description verbatim,
      // and GitHub truncates at 140 — an overflow silently cuts the tail, which
      // is the defect rather than a cosmetic issue.
      expect(verdict.reason.length).toBeLessThanOrEqual(140);
    }
  });

  it("drops a whole verb rather than cutting one in half when the list overflows", () => {
    // Plural lead (64) + self-attested tail (55) leaves the verb list 21
    // characters. `"deferred", "pendings"` is 22, so it cannot be rendered
    // whole — and slicing the JOINED string at 21 yields `"deferred",
    // "pendings`, which names a verb that is not in the ledger and leaves the
    // quote open. The author cannot act on either.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      comments: [
        allyComment(blockingReviewWithFindings(OLD_HEAD, 2), "2026-08-04T20:09:19Z"),
        allyComment(
          multiDispositionReview(INTERMEDIATE_HEAD, OLD_HEAD, ["deferred", "pendings"]),
          "2026-08-04T21:09:19Z",
        ),
        allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T22:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    expect(verdict.reason.length).toBeLessThanOrEqual(140);
    // The verb that fits is rendered whole, and the one that does not is
    // marked — an author who fixed only what was shown would otherwise
    // re-push into this same red, which is the loop the tail exists to close.
    expect(verdict.reason).toContain('"deferred", …');
    // Every quote closes. This is the invariant, independent of which verbs
    // the fixture happens to use: a cut inside a token leaves an odd count.
    expect((verdict.reason.match(/"/g) ?? []).length % 2).toBe(0);
    // The tail still survives the trim — that is what the budget is for.
    expect(verdict.reason).toMatch(/the only comment attesting it is the PR author's own/i);
  });

  it("returns a first verb that fits whole instead of slicing through its closing quote", () => {
    // Budget 21 (plural lead + self-attested tail). `"not-yet-evaluated"` is
    // exactly 19 characters = budget - 2: the elide fallback's guard fires
    // (19 + 3 > 21) and its slice(0, budget - 2) takes the whole entry INCLUDING
    // its closing quote, then appends `…"` -- three quotes, and a complete
    // name marked as truncated while the second verb vanishes unmarked. The
    // entry fits the budget on its own, so it is rendered whole.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      comments: [
        allyComment(blockingReviewWithFindings(OLD_HEAD, 2), "2026-08-04T20:09:19Z"),
        allyComment(
          multiDispositionReview(INTERMEDIATE_HEAD, OLD_HEAD, ["not-yet-evaluated", "pending"]),
          "2026-08-04T21:09:19Z",
        ),
        allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T22:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    expect(verdict.reason.length).toBeLessThanOrEqual(140);
    expect(verdict.reason).toContain('"not-yet-evaluated"');
    expect(verdict.reason).not.toContain('not-yet-evaluated"…"');
    expect((verdict.reason.match(/"/g) ?? []).length % 2).toBe(0);
    expect(verdict.reason).toMatch(/the only comment attesting it is the PR author's own/i);
  });

  it("renders both verbs whole when the list fits the budget exactly", () => {
    // The control for the case above: `"deferred", "pending"` is exactly the
    // 21 characters available, so nothing is dropped and no marker appears.
    // Without this, a fix that always elided would pass the overflow test.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      comments: [
        allyComment(blockingReviewWithFindings(OLD_HEAD, 2), "2026-08-04T20:09:19Z"),
        allyComment(
          multiDispositionReview(INTERMEDIATE_HEAD, OLD_HEAD, ["deferred", "pending"]),
          "2026-08-04T21:09:19Z",
        ),
        allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T22:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    expect(verdict.reason).toContain('"deferred", "pending"');
    expect(verdict.reason).not.toContain("…");
    expect(verdict.reason.length).toBeLessThanOrEqual(140);
  });

  it("trims the verb list rather than letting the tail overflow the 140-char cap", () => {
    // The ledger verb is unbounded in length (`[a-z][a-z-]*`), so the fixed
    // prose plus the longest tail is what the verb list has to be budgeted
    // against — not the standalone verb cap, which on its own overflows here.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(
          dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "d".repeat(80)),
          "2026-08-04T21:09:19Z",
        ),
        allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T22:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    expect(verdict.reason.length).toBeLessThanOrEqual(140);
    // Trimmed, not dropped: both clauses still reach the author.
    expect(verdict.reason).toContain('unrecognized ledger verb "dddd');
    // A single verb longer than the whole budget cannot be cut at an entry
    // boundary, so it is elided INSIDE its quotes — it still reads as
    // truncated and still closes, rather than the lead rendering bare.
    expect(verdict.reason).toContain('…"');
    expect((verdict.reason.match(/"/g) ?? []).length % 2).toBe(0);
    expect(verdict.reason).toMatch(/the only comment attesting it is the PR author's own/i);
  });

  it("never publishes an unsupported severity key verbatim (PEN-3157)", () => {
    // Sibling of the ledger-verb case below, one JSON object over: an
    // unsupported `findings` key is model-authored, and asSeverityCounts quotes
    // it into the `unreadable` reason, which becomes the commit-status
    // description and the *uncapped* check-run summary. The verb guard did not
    // cover it, and the verb test would not have caught it — the leak was the
    // same token one field away from the one that was fixtured.
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const verdictFor = (severityKey: string) =>
      evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: CURRENT_HEAD,
        comments: [
          allyComment(
            [
              "## Ally — Consolidated PR Review",
              "<!-- ally-verdict:1",
              JSON.stringify({
                head: CURRENT_HEAD,
                findings: { critical: 0, important: 0, [severityKey]: 1 },
              }),
              "-->",
              `Reviewed head: ${CURRENT_HEAD}`,
            ].join("\n"),
            "2026-08-04T21:09:19Z",
          ),
        ],
      });

    const leaked = verdictFor(token);
    expect(leaked.reason ?? "").not.toContain(token);
    expect(leaked.reason ?? "").not.toContain("ghp_");
    // A URL is alphabet-conforming nowhere near the verb alphabet, so it must
    // be withheld too — `.toLowerCase()` mangles case but is not a guard.
    expect(verdictFor("https://hooks.example.io/s3cr3t-9f2a").reason ?? "").not.toContain("s3cr3t");
    // Withheld, not dropped: the reader must still learn which defect this is.
    expect(leaked.reason ?? "").toContain("unsupported severity");

    // Positive control. A conforming typo is still named, or the assertions
    // above would pass on a guard that simply stopped reporting the key — and
    // naming the rejected key is the whole point of this reason string.
    expect(verdictFor("critcal").reason ?? "").toContain("critcal");
  });

  it("never publishes a ledger verb outside the prose parser's alphabet (PEN-3157)", () => {
    // An unrecognized verb is quoted verbatim into the commit-status
    // description, and githubPostCommitStatusDetailed POSTs that description
    // unscrubbed — github-egress-outbound-coverage.test.ts classifies it so.
    // PRIOR_FINDING_DISPOSITION_PATTERN's `[a-z][a-z-]*` bounded what
    // model-authored text could reach that boundary. Typing the structured
    // field as a non-empty string dropped the bound, so a credential-shaped
    // token in the JSON ledger was published where the identical token in
    // prose was refused. Measured on this fixture before the bound:
    //   structured -> ...unrecognized ledger verb "ghp_abcdef...0123456789".
    //   prose      -> ...is still undispositioned; no comment attests...
    // Guarded at the publisher rather than the parser: an unknown verb already
    // fails closed as `unrecognized`, so rejecting the block would only
    // manufacture a red — and would put the gate out of step with the two peer
    // readers that accept any non-empty string.
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const structuredLedger = (verb: string) =>
      [
        "## Ally — Consolidated PR Review",
        "<!-- ally-verdict:1",
        JSON.stringify({
          head: INTERMEDIATE_HEAD,
          findings: { critical: 0, important: 0, suggestions: 0 },
          dispositions: [{ head: OLD_HEAD.slice(0, 7), severity: "important", index: 1, verb }],
        }),
        "-->",
        `Reviewed head: ${INTERMEDIATE_HEAD}`,
        "### Critical Issues (0)",
        "### Important Issues (0)",
      ].join("\n");

    const carriedFor = (verb: string) =>
      evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: CURRENT_HEAD,
        comments: [
          allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
          allyComment(structuredLedger(verb), "2026-08-04T21:09:19Z"),
        ],
      });

    const leaked = carriedFor(token);
    expect(leaked).toMatchObject({ state: "failure", outcome: "carried_finding" });
    expect(leaked.reason).not.toContain(token);
    expect(leaked.reason).not.toContain("ghp_");
    // Withheld, not dropped: the reader must still learn that the red is
    // vocabulary drift rather than a genuinely open finding.
    expect(leaked.reason).toContain("unrecognized ledger verb");

    // Positive control. Without it the assertions above would also pass on a
    // fixture the block parser never read at all — a false all-clear.
    expect(carriedFor("deferred").reason).toContain('unrecognized ledger verb "deferred"');
  });

  it("the publisher's alphabet is the parser's alphabet", () => {
    // `[a-z][a-z-]*` appears TWICE in ally-review-detection.ts: as
    // PUBLISHABLE_TOKEN_ALPHABET behind isPublishableToken, and as a literal
    // verb group inside PRIOR_FINDING_DISPOSITION_PATTERN. The duplication is
    // deliberate — the PEN-3157 pin in master's github-write-egress-scrub.test
    // reads that group out of the pattern's own source text, so interpolating
    // the constant there reads as a widening of a security bound. THIS TEST IS
    // WHAT MAKES THE DUPLICATION SAFE, so it is load-bearing rather than
    // belt-and-braces: it drives both copies and pins that they agree, which is
    // non-trivial because they embed the alphabet differently — one anchored
    // `^…$`, one inside a larger bold-list-item match.
    //
    // The bound only holds if the publisher's copy is no WIDER than the
    // parser's: a verb the parser will extract from prose and the publisher
    // then refuses is merely withheld, but the reverse is the PEN-3157 leak.
    const verbs = [
      "fixed",
      "wontfix",
      "not-reproducible",
      "a",
      "fixed (partially)",
      "Fixed",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "AKIAIOSFODNN7EXAMPLE",
      "eyJhbGciOiJIUzI1NiJ9",
      "-leading",
      "fixed1",
      "fixed_ok",
      "",
    ];

    for (const verb of verbs) {
      // Drive the real prose parser rather than re-spelling its regex here.
      const body = [
        "## Ally — Consolidated PR Review",
        `- **prior:731ced5 important 1** — ${verb} — note.`,
      ].join("\n");
      const parserAdmits = extractAllyPriorFindingDispositions(body).some(
        (entry) => entry.disposition === verb,
      );
      expect(
        isPublishableToken(verb),
        `publisher vs parser disagree on ${JSON.stringify(verb)}`,
      ).toBe(parserAdmits);
    }

    // Positive control: the corpus must actually exercise both answers, or the
    // loop above passes on a corpus that is entirely one-sided.
    expect(verbs.filter((v) => isPublishableToken(v)).length).toBeGreaterThan(0);
    expect(verbs.filter((v) => !isPublishableToken(v)).length).toBeGreaterThan(0);
  });

  it("names the findings no ledger entry mentions when no unrecognized verb is involved", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z")],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    // The identity, by the same head and `<severity> <index>` a ledger entry is
    // written with, so the reader can transcribe it instead of deriving it from
    // the review (BLO-42525).
    expect(verdict.reason).toContain(`No ledger entry names prior:${OLD_HEAD.slice(0, 7)} "important 1"`);
    expect(verdict.reason).not.toContain("unrecognized");
    expect(verdict.reason.length).toBeLessThanOrEqual(140);
  });

  it("names the un-named mirror link rather than leaving the author tail as the only explanation", () => {
    // The BLO-42525 shape, reproduced from moq#4: OLD_HEAD raises a finding,
    // INTERMEDIATE_HEAD re-reports it as a mirror, and the ledger names only
    // the ORIGINAL. Under #1707 every link in the chain needs its own entry, so
    // INTERMEDIATE_HEAD stays carried — correctly. The defect was the message:
    // the conditional tail about the attesting author was the only explanation
    // on screen, so it read as the cause. Three independent readers took it
    // that way, including Ally's own note on NOP#1269.
    const original = allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z");
    const mirror = allyComment(
      reviewBody(INTERMEDIATE_HEAD, [
        "### Prior Findings Dispositioned (0)",
        "### Critical Issues (0)",
        "### Important Issues (1)",
        `- **prior:${OLD_HEAD.slice(0, 7)} important 1** — carried forward, still unresolved.`,
      ]),
      "2026-08-04T21:09:19Z",
    );
    // Retires the original by name, and says nothing about the mirror.
    const ledger = allyComment(
      dispositioningReview(CURRENT_HEAD, OLD_HEAD, "fixed"),
      "2026-08-04T22:09:19Z",
    );

    const verdict = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      // The author IS the reviewer identity, which is what appends the
      // misleading tail. Without this the fixture cannot exercise the defect.
      prAuthorLogin: ALLY_BOT_LOGIN,
      prAuthorLane: null,
      comments: [original, mirror, ledger],
    });

    expect(verdict).toMatchObject({
      state: "failure",
      outcome: "carried_finding",
      carriedFromHeadSha: INTERMEDIATE_HEAD,
    });
    // The real gap: the entry Ally still owes, at the MIRRORING head.
    expect(verdict.reason).toContain(
      `No ledger entry names prior:${INTERMEDIATE_HEAD.slice(0, 7)} "important 1"`,
    );
    // The tail is still true and still earns its place — it is the only thing
    // that says why the attestation the author just posted did not count — but
    // it is no longer the whole message.
    expect(verdict.reason).toMatch(/the only comment attesting it is the PR author's own/i);
    expect(verdict.reason.length).toBeLessThanOrEqual(140);

    // Positive control, and the reason this fixture is not just the previous
    // test with extra comments: the assertions above would hold just as well
    // with no ledger entry at all, since INTERMEDIATE_HEAD is the newest
    // carrier either way. So point the SAME entry at the mirroring head
    // instead of the original. The carry does not clear — it RELOCATES:
    // INTERMEDIATE_HEAD is retired, but now no entry names OLD_HEAD, so
    // OLD_HEAD carries and the message has to follow it. That is what pins the
    // message to the carrying head's own identity rather than to whichever
    // head happens to be newest.
    const mirrorRetired = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      prAuthorLane: null,
      comments: [
        original,
        mirror,
        allyComment(dispositioningReview(CURRENT_HEAD, INTERMEDIATE_HEAD, "fixed"), "2026-08-04T22:09:19Z"),
      ],
    });
    expect(mirrorRetired).toMatchObject({
      state: "failure",
      outcome: "carried_finding",
      carriedFromHeadSha: OLD_HEAD,
    });
    expect(mirrorRetired.reason).toContain(`No ledger entry names prior:${OLD_HEAD.slice(0, 7)} "important 1"`);
    expect(mirrorRetired.reason).not.toContain(`prior:${INTERMEDIATE_HEAD.slice(0, 7)}`);

    // And it clears only once every link in the chain has its own entry
    // (#1707). With the reviewer as author that lands on the withheld
    // positive rather than `clean` — the same author as every red above, so
    // those reds were the ledger's, not the author's.
    const chainRetired = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      prAuthorLane: null,
      comments: [
        original,
        mirror,
        allyComment(
          reviewBody(CURRENT_HEAD, [
            "### Prior Findings Dispositioned (2)",
            `- **prior:${OLD_HEAD.slice(0, 7)} important 1** — fixed — re-checked against this head.`,
            `- **prior:${INTERMEDIATE_HEAD.slice(0, 7)} important 1** — fixed — re-checked against this head.`,
            "### Critical Issues (0)",
            "### Important Issues (0)",
          ]),
          "2026-08-04T22:09:19Z",
        ),
      ],
    });
    expect(chainRetired).toMatchObject({ state: "success", outcome: "not_evaluated" });
  });

  it("does not claim ledger silence about a finding the ledger explicitly names", () => {
    // `still-present` leaves the head carried, but Ally did speak about that
    // finding by name. Saying "no ledger entry names it" there would be a false
    // statement about the producer, so this branch must stand down.
    const blocking = allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z");
    const ledger = allyComment(
      dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "still-present"),
      "2026-08-04T21:09:19Z",
    );

    const verdict = evaluateCommentReviewGate({
      prAuthorLogin: null,
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      comments: [blocking, ledger],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    expect(verdict.reason).not.toContain("No ledger entry names");
    expect(verdict.reason).toContain("is still undispositioned");
    expect(verdict.reason.length).toBeLessThanOrEqual(140);
  });

  it("trims the unnamed-finding list rather than letting the tail overflow the 140-char cap", () => {
    // The identity list is budgeted against whatever the tail leaves, the same
    // way the verb list is. A bucket big enough to overrun it must lose
    // identities from the list, never characters from the tail — the tail is
    // the part the author is least likely to guess.
    const verdict = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      prAuthorLane: null,
      comments: [
        allyComment(blockingReviewWithFindings(OLD_HEAD, 9), "2026-08-04T20:09:19Z"),
        allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    expect(verdict.reason.length).toBeLessThanOrEqual(140);
    expect(verdict.reason).toContain(`No ledger entry names prior:${OLD_HEAD.slice(0, 7)} "important 1"`);
    // Elided, not silently cut: an author who adds only the entries shown would
    // re-push straight back into this same red.
    expect(verdict.reason).toContain("…");
    expect(verdict.reason).toMatch(/the only comment attesting it is the PR author's own/i);
  });

  it("does not blame an unrecognized verb for a finding it never named", () => {
    // `still-present` is a known verb, and the head is also held by a second,
    // unmentioned finding. Neither is vocabulary drift, so the diagnostic must
    // stay quiet rather than attach itself to any unretired finding it can see.
    const twoFindings = reviewBody(OLD_HEAD, [
      "### Critical Issues (1)",
      "- The terminator is missing.",
      "### Important Issues (1)",
      "- The assertion was deleted.",
    ]);
    const ledger = reviewBody(INTERMEDIATE_HEAD, [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} critical 1** — still-present — the terminator is still gone.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);

    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [allyComment(twoFindings, "2026-08-04T20:09:19Z"), allyComment(ledger, "2026-08-04T21:09:19Z")],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    expect(verdict.reason).not.toContain("unrecognized");
  });

  it("keeps every carried reason inside GitHub's 140-character status cap", () => {
    // The reason becomes the commit-status description, which GitHub truncates
    // at 140 characters. A diagnostic that gets cut off is the failure this
    // branch exists to fix, so pin the budget with a maximal verb.
    const longVerb = "superseded-by-a-later-architectural-decision-recorded-elsewhere";
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, longVerb), "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    expect(verdict.reason.length).toBeLessThanOrEqual(140);
    // Truncating the verb must not cost the reader the head it applies to.
    expect(verdict.reason).toContain(OLD_HEAD.slice(0, 7));
  });

  it("does not blame an unrecognized verb that names a finding this head never raised", () => {
    // `blockingReview` reports Important (1) and Critical (0), so the ledger's
    // `critical 1` entry corresponds to no finding here. The head is carried
    // because of the Important finding, which the ledger never mentions — so
    // the unknown verb is not the reason and must not be offered as one.
    const ledger = reviewBody(INTERMEDIATE_HEAD, [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} critical 1** — deferred — names a finding this head never raised.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);

    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(ledger, "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    expect(verdict.reason).not.toContain("unrecognized");
  });

  it("prefers an explicit still-present over an unrecognized verb for the same finding", () => {
    // Two later reviews disposition the same finding differently: one says it
    // still stands, one uses a verb this parser does not know. `still-present`
    // is an explicit answer, so it is the real reason the head is blocked.
    // Naming the unknown verb here would blame vocabulary drift for a finding
    // Ally deliberately left open — a wrong explanation, which is worse than
    // the bare one this diagnostic replaces.
    const stillPresent = reviewBody(INTERMEDIATE_HEAD, [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} important 1** — still-present — the assertion is still missing.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);
    const unknownVerb = reviewBody("d".repeat(40), [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} important 1** — deferred — revisit next cycle.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);

    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(stillPresent, "2026-08-04T21:09:19Z"),
        allyComment(unknownVerb, "2026-08-04T22:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    expect(verdict.reason).not.toContain("unrecognized");
    expect(verdict.reason).not.toContain("deferred");
  });

  it("reports not_evaluated rather than clean when nothing attests the head", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [],
    });

    // A green status must not be mistakable for review evidence. Under a
    // review/-prefixed context that reading is false (BLO-29711).
    expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
    expect(commentReviewGateVerdictIsMisreadable(verdict, "review/ally-comment")).toBe(true);
    expect(commentReviewGateVerdictIsMisreadable(verdict, "gate/ally-comment-findings")).toBe(false);
  });

  it("distinguishes a reviewed-and-clean head from a not-evaluated one", () => {
    const clean = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      comments: [allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T21:09:19Z")],
    });

    expect(clean).toMatchObject({ state: "success", outcome: "clean" });
    expect(commentReviewGateVerdictIsMisreadable(clean, "review/ally-comment")).toBe(false);
  });

  it("requires the configured GitHub App identity, not a same-shaped contributor comment", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        {
          authorLogin: "allyblockcast",
          surface: "pull_request_review" as const,
          body: blockingReview(CURRENT_HEAD),
          createdAt: "2026-08-04T20:09:19Z",
        },
      ],
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
  });

  it("requires one unambiguous exact-head attestation", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(
          [
            "## Ally — Consolidated PR Review",
            `Reviewed head: ${CURRENT_HEAD}`,
            `Reviewed head: ${OLD_HEAD}`,
            "### Important Issues (1)",
          ].join("\n"),
          "2026-08-04T20:09:19Z",
        ),
      ],
    });

    // An ambiguous attestation cannot be tied to any head, so it neither
    // establishes a review nor carries forward.
    expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
  });

  it("uses comment chronology rather than contributor-controlled commit metadata", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [allyComment(blockingReview(CURRENT_HEAD), "2020-01-01T00:00:00Z")],
    });

    expect(verdict).toMatchObject({ state: "failure" });
  });
});

/**
 * Quoting a review must never be mistaken for emitting one.
 *
 * The gate's only identity check is the author login, and every agent in the
 * fleet comments as that same App. So before this suite existed, an agent
 * pasting the review it was replying to published a merge-visible verdict
 * about a head nothing had examined — in both directions.
 */
/**
 * Self-attestation (BLO-34316).
 *
 * The gate's only identity test is an inclusion test against the reviewer bot,
 * and on this fleet the PR author IS that identity, so before this suite the
 * author's own comment reached `clean` — the gate's strongest positive — for a
 * head nothing independent had examined.
 */
describe("evaluateCommentReviewGate — self-attestation", () => {
  it("refuses clean when the PR author is the attesting identity", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      comments: [allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T21:09:19Z")],
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
    expect(commentReviewGateCheckConclusion(verdict)).toBe("neutral");
    // AC5: a reader who sees only the string must not be told the head was
    // reviewed. `success`/`neutral` keep it non-blocking (BLO-29711).
    expect(verdict.reason).toMatch(/PR author/i);
    // GitHub truncates a commit-status description at 140 characters, and the
    // PR-author clause is the whole point of this string.
    expect(verdict.reason.length).toBeLessThanOrEqual(140);
    expect(commentReviewGateCheckConclusion(verdict)).not.toBe("failure");
  });

  it("matches the App identity by form, not by literal string", () => {
    // `app/<slug>` and `<slug>[bot]` are the same principal on different API
    // surfaces. Comparing the raw logins would let the other spelling through.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: "app/allyblockcast",
      comments: [allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T21:09:19Z")],
    });

    expect(verdict).toMatchObject({ outcome: "not_evaluated" });
  });

  it("refuses clean when the PR author is unknown", () => {
    // Fail closed on absence: the caller silently not supplying the author is
    // exactly how this defect shipped, so an omission must not read as green.
    // `null`, not an omitted key — that is what the production caller sends,
    // and only `tsconfig`'s `exclude` of `src/__tests__` lets a call site here
    // omit a required field at all.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: null,
      comments: [allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T21:09:19Z")],
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
    expect(commentReviewGateCheckConclusion(verdict)).toBe("neutral");
    // Pinned against the census's own predicate, not a copy of its regex: the
    // alternatives quote this sentence, so rewording it here without updating
    // the census would otherwise let the reason escape the audit silently.
    expect(admitsNothingEvaluated(verdict.reason)).toBe(true);
  });

  it("still reports clean for an attestation from someone other than the author", () => {
    // The gate is narrowed, not switched off.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      comments: [allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T21:09:19Z")],
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "clean" });
    expect(commentReviewGateCheckConclusion(verdict)).toBe("success");
  });

  it("keeps blocking and carried findings author-blind", () => {
    // A finding is a finding whoever wrote it. Only the POSITIVE claim is
    // withdrawn for a self-attestation; the fail-closed direction is unchanged.
    const atHead = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      comments: [allyComment(blockingReview(CURRENT_HEAD), "2026-08-04T20:09:19Z")],
    });
    const carried = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      comments: [allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z")],
    });

    expect(atHead).toMatchObject({ state: "failure", outcome: "blocking_finding" });
    expect(carried).toMatchObject({ state: "failure", outcome: "carried_finding" });
    // Nothing attests the current head here, so the original tail is the
    // accurate one. Pinned alongside the two withheld-positive variants so the
    // three cannot be collapsed back into a single unconditional string.
    expect(carried.reason).toMatch(/no comment attests the current head/i);
  });

  it("does not let a self-attestation cancel a finding carried from an earlier head", () => {
    // Each half of this pair was already covered; the combination was not, and
    // only the combination reaches the branch. Withholding the positive is not
    // an all-clear, so the carried check must still run — otherwise the author
    // is strictly BETTER OFF posting a self-attestation than posting nothing,
    // which turns the whole gate into an opt-out.
    const comments = [
      allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
      allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T21:09:19Z"),
    ];

    const selfAttested = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      comments,
    });
    // The other route to the same suppression: an unreadable `GET /pulls/{n}`
    // must not be able to hide the red either. This one carries `authorUnknown`
    // because the author can still change the verdict here — a DISTINCT author's
    // at-head attestation dispositions the carry (the control below) — so the
    // caller must fetch rather than pin this red on the author-blind pass. The
    // safety property moves to the caller: on a failed fetch it publishes the
    // red in hand instead of withholding, asserted in the check-level suite.
    const authorUnknown = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: null,
      comments,
    });

    expect(selfAttested).toMatchObject({ state: "failure", outcome: "carried_finding" });
    expect(commentReviewGateCheckConclusion(selfAttested)).toBe("failure");
    expect(authorUnknown).toMatchObject({
      state: "failure",
      outcome: "carried_finding",
      authorUnknown: true,
    });
    // The settled verdict must NOT re-request the author: it would loop.
    // `authorUnknown` is conditionally spread, so absence -- not an undefined
    // value -- is the contract; assert absence rather than `toBeUndefined`,
    // which would also pass on a present-but-undefined property.
    expect(selfAttested).not.toHaveProperty("authorUnknown");

    // The red must not tell the author "no comment attests the current head":
    // on both these routes one does, and the action that sentence invites is
    // the one they just took and the one that cannot clear a carried finding.
    // Assert the replacement text too — `not.toMatch` alone passes on any
    // rewording, including one that drops the explanation entirely.
    expect(selfAttested.reason).not.toMatch(/no comment attests the current head/i);
    expect(selfAttested.reason).toMatch(/the only comment attesting it is the PR author's own/i);
    expect(authorUnknown.reason).not.toMatch(/no comment attests the current head/i);
    expect(authorUnknown.reason).toMatch(/its only attestation is not known to be independent/i);
    // GitHub truncates a commit-status description at 140 characters, and
    // `verdict.reason` is written to it verbatim.
    expect(selfAttested.reason.length).toBeLessThanOrEqual(140);
    expect(authorUnknown.reason.length).toBeLessThanOrEqual(140);

    // Control: an INDEPENDENT attestation of the current head still dispositions
    // the earlier head's finding. That is pre-existing BLO-29711 behaviour and
    // this change must not tighten it.
    expect(
      evaluateCommentReviewGate({ prAuthorLane: null, headSha: CURRENT_HEAD, prAuthorLogin: DISTINCT_PR_AUTHOR, comments }),
    ).toMatchObject({ state: "success", outcome: "clean" });
  });

  it("marks the self-attested withheld positive authorIsReviewer, and the authorUnknown sibling NOT (PEN-4265)", () => {
    // The two withheld positives are indistinguishable on `state`, `outcome`
    // and `headAttested`, and they mean different things: one is "the author
    // IS the reviewer" — a property of the estate that no agent behaviour can
    // move — and the other is "we could not read the author", which is a
    // failed read. The evidence probe suppresses an evidence-gate escalation
    // on the first and must never do so on the second, so the discriminator
    // has to be carried, not inferred from the pair.
    const comments = [allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T21:09:19Z")];
    const selfAttested = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      comments,
    });
    const authorUnknown = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: null,
      comments,
    });

    expect(selfAttested).toMatchObject({
      state: "success",
      outcome: "not_evaluated",
      headAttested: true,
      authorIsReviewer: true,
    });
    // Conditionally spread, like `authorUnknown`: absence is the contract, so
    // assert absence rather than `toBeUndefined`, which also passes on a
    // present-but-undefined property.
    expect(selfAttested).not.toHaveProperty("authorUnknown");
    expect(authorUnknown).toMatchObject({
      state: "success",
      outcome: "not_evaluated",
      headAttested: true,
      authorUnknown: true,
    });
    expect(authorUnknown).not.toHaveProperty("authorIsReviewer");

    // The control that makes the marker mean "the author is the reviewer"
    // rather than "a positive was withheld": a DISTINCT author on the same
    // comments reaches `clean` and carries no marker at all.
    const independent = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      comments,
    });
    expect(independent).toMatchObject({ state: "success", outcome: "clean" });
    expect(independent).not.toHaveProperty("authorIsReviewer");

    // The merge-facing surfaces must be unmoved by the new marker: it is
    // evidence-plane only, and nothing deciding a merge may read it.
    expect(commentReviewGateCheckConclusion(selfAttested)).toBe(
      commentReviewGateCheckConclusion(authorUnknown),
    );
  });

  it("keeps authorUnknown on the withheld positive when nothing carries", () => {
    // The caller keys its one PR-author fetch on this flag, so falling through
    // to the carried check must not drop it on the way past.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: null,
      comments: [allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T21:09:19Z")],
    });

    expect(verdict).toMatchObject({ outcome: "not_evaluated", authorUnknown: true });
    // And the reason must not claim nothing attests this head — one does.
    expect(verdict.reason).not.toMatch(/No Ally consolidated-review comment attests/i);
  });

  it("treats the bare user seat as the same agent when it authored the PR", () => {
    // Inverted fail direction: the strict predicate excludes the `<slug>` user
    // seat so it can never be CREDITED as the reviewer. Detecting a
    // self-attestation wants the opposite — seat and App are one agent in two
    // hats, so a seat-authored PR attested by the App is not independent.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: "allyblockcast",
      comments: [allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T21:09:19Z")],
    });

    expect(verdict).toMatchObject({ outcome: "not_evaluated" });
    expect(commentReviewGateCheckConclusion(verdict)).toBe("neutral");
  });

  it("is flagged by the census predicate under a review/ context", () => {
    // A self-attested green is as misreadable under `review/` as a plain
    // not-evaluated one, and the census must see the description as admitting
    // nothing was established — otherwise the new reason strings escape it.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      comments: [allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T21:09:19Z")],
    });

    expect(commentReviewGateVerdictIsMisreadable(verdict, "review/ally-comment")).toBe(true);
    expect(admitsNothingEvaluated(verdict.reason)).toBe(true);
  });
});

/**
 * Hazard fixtures for the disposition ledger's missing author exclusion
 * (BLO-34389). The defect is real and still open: an author-written `## Ally`
 * comment can retire its own carried finding, turning this gate's `failure`
 * into a pass.
 *
 * Both fixtures use a SINGLE shared login, because that is the only shape that
 * occurs in production: on an agent PR the author and the reviewer are both
 * `allyblockcast[bot]`. A fixture that varies the login instead tests a case
 * this fleet never produces, and passes while the shipped gate is broken —
 * which is exactly how a login-equality exclusion gets mistaken for a working
 * fix. The lane, not the login, is the discriminator this needs, and no such
 * discriminator exists yet.
 *
 * `prAuthorLogin` is INERT on the path both fixtures exercise, and that is
 * deliberate rather than an oversight: it is read only inside the
 * `if (forHead)` branch of `evaluateCommentReviewGate`, and neither fixture
 * attests CURRENT_HEAD, so control reaches
 * `headsWithUndispositionedFinding(comments, reviewerBotLogin)` — which takes
 * no author argument at all. Setting it here encodes the assumption these
 * fixtures exist to fence: it becomes load-bearing only once a fix threads an
 * identity into one of those two functions.
 *
 * WHAT IS NOT FENCED HERE, and must be when the lane field lands: the
 * anti-deadlock AC — "a retirement written by a DIFFERENT LANE still retires".
 * It is not expressible today, because expressing it requires a lane field
 * that does not exist yet (BLO-32695 / #1721's `reviewer: <agent-uuid>`). An
 * attempt at it on login-only inputs is not merely weak, it is contradictory:
 * it would assert `outcome !== "carried_finding"` on the exact input the
 * open-defect witness below asserts IS eventually carried, so no single
 * implementation could satisfy both and the likelier repair would be deleting
 * the anti-fail-open guard — the direction this block exists to prevent.
 * Placement (2) is meanwhile PARTLY fenced without it, and the qualifier is
 * load-bearing: the pre-existing retirement test above feeds the same two
 * comments and asserts the stronger `{ state: "success", outcome:
 * "not_evaluated" }`, so it catches an unconditional ledger exclusion — but
 * it passes `prAuthorLogin: null`, which no comment author can equal, so it
 * does NOT catch an author-threaded form that credits an unknown author as
 * independent. Only the witness below does; see the per-mutant counts next.
 *
 * WHAT EACH FIXTURE ACTUALLY DETECTS, because "runtime-identical to an
 * existing test" and "detects nothing new" are NOT the same claim and the
 * difference decides whether this block may be deleted. Unmutated, both are
 * indeed identical to tests that already existed, since `prAuthorLogin` is
 * inert — the anti-fail-open one to "carries an undispositioned finding
 * forward across a replacement head" (which is strictly stronger, asserting
 * `carriedFromHeadSha` too), the witness to "lets a later review's ledger
 * disposition a finding from a head it replaced", down to the same two
 * comments and timestamps. But a mutant that READS the author is exactly
 * where they stop being identical, because those pre-existing twins pass
 * `prAuthorLogin: null` while both fixtures here pass `ALLY_BOT_LOGIN`, and an
 * author-reading exclusion can only fire on a login a comment author actually
 * carries, never on `null`, PROVIDED the exclusion credits an unknown author as
 * independent. That distinction, not the mere presence of the argument, is
 * what the counts below rest on: the twins carried no argument at all when
 * these counts were taken, and BLO-38582 later gave them the explicit `null`,
 * which is inert at the same sites for the same reason. The fail-closed form
 * the attestation path already uses (the `!prAuthorLogin` arm of
 * `evaluateCommentReviewGate`, `authorUnknown: true`) treats `null` as
 * self-attested instead, so it would fire on the twins too and a run taken
 * under it shows the witness red alongside them. That does not make the
 * witness redundant: the credits-unknown form still reaches it alone. The
 * counts below are for the credits-unknown form. Measured at the BLO-34389
 * head that wrote this block (113 tests there; vitest reports 151 for this
 * file at BLO-38582's head), one mutation per run:
 *
 *   placement (1), always-exclude   24 fail — incl. this block's first; the
 *                                   pre-existing twin catches it too
 *   placement (2), always-exclude    5 fail — incl. the witness; 4 pre-existing
 *                                   ledger tests catch it too
 *   placement (1), author-threaded   3 fail — incl. this block's first; 2
 *                                   pre-existing author-identity tests catch it
 *   placement (2), author-threaded   1 fail — THE WITNESS ALONE
 *
 * ⚠ Re-taking placement (1) requires care, and getting it wrong reads as a
 * REASSURING result rather than an error. The mutated line —
 * `if (!isAllyConsolidatedReviewComment(comment, reviewerBotLogin)) continue;`
 * — appears TWICE in pr-comment-review-gate.ts, byte-identical: once in
 * `latestAttestingAllyComment` and once in `headsWithUndispositionedFinding`.
 * Only the second is placement (1). A naive first-occurrence substitution
 * mutates the attestation path instead, which leaves the carry path intact, so
 * this block's first fixture PASSES and the run looks like evidence that the
 * fixture is worthless — the opposite of what placement (1) actually does to
 * it. Anchor on the occurrence inside `headsWithUndispositionedFinding`, and
 * treat "the anti-fail-open fixture stayed green under placement (1)" as proof
 * the mutant missed, never as a measurement.
 *
 * So the first fixture is redundant for detection and earns its place as a
 * NAMED ANCHOR: it records at the site which hazard those general-looking
 * tests guard, so neither can be deleted as redundant without stepping over
 * the reason. The witness is NOT redundant — it is the only test in the file
 * that goes red on the deadlocking shape this row exists to prevent, and
 * deleting it would leave placement (2) unfenced against the author-threaded
 * form a fix reaches for first.
 *
 * Read the witness's red carefully rather than as a verdict: a correct lane
 * fix turns it red in the SAME direction as the deadlock does. It says an
 * author-reading ledger exclusion landed, not that the right one did.
 */
describe("evaluateCommentReviewGate — ledger author exclusion hazards", () => {
  // Placement (1): excluding the author inside `isAllyConsolidatedReviewComment`
  // — the smallest diff, and the worse one. That filter feeds the carried-head
  // map as well as the ledger, so on an agent PR no head is ever carried and
  // the red path disappears entirely.
  it("still carries an unretired finding when author and reviewer share one login", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      comments: [allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z")],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
  });

  // The open defect, asserted POSITIVELY as the behavior it actually produces
  // today rather than via `it.fails`. Both forms retire themselves the moment a
  // real lane discriminator lands — this one goes red because the outcome stops
  // matching — but `it.fails` is satisfied by ANY throw, so a later rename or
  // signature change would turn it green-by-crash and it would silently stop
  // watching the defect. A guard that cannot tell its own subject from an
  // unrelated crash is a comment (BLO-34263).
  it("accepts an author-lane retirement today — the open BLO-34389 defect", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "fixed"), "2026-08-04T21:09:19Z"),
      ],
    });

    // When the lane exclusion lands this becomes
    // `{ state: "failure", outcome: "carried_finding" }`, and this assertion is
    // the prompt to say so here.
    expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
  });
});

/**
 * The lane exclusion itself (BLO-34389). The hazard block above fences the two
 * wrong shapes; this one pins the right one.
 *
 * The discriminator is the lane a review DECLARES in its `ally-verdict` block,
 * compared against the lane that opened the PR. Every fixture here uses the
 * SINGLE shared `allyblockcast[bot]` login on both sides, because that is the
 * only shape this fleet produces — a fixture varying the login tests a case
 * that never occurs and passes while the gate is broken.
 *
 * ⚠ READ THE CEILING BEFORE READING THE CASES. This is a SELF-DECLARATION, not
 * a trust boundary, and the honest statement of what it buys is narrow: it
 * disambiguates which lane authored a review-shaped comment. It does NOT
 * prevent a determined author from retiring its own finding — such an author
 * writes the whole block, counts included, and need only omit `reviewer` or
 * misspell it to be credited exactly as before. "the author declared itself"
 * is the only thing refused here. The prose-bypass case below is in this file
 * precisely so that ceiling is pinned rather than inferred.
 */
describe("evaluateCommentReviewGate — ledger author-lane exclusion", () => {
  const AUTHOR_LANE = "staff-engineer";
  const REVIEWER_LANE = "ally";

  /**
   * `dispositioningReview`'s body plus the structured block Ally would emit
   * for it, declaring `lane` as its author.
   *
   * The block has to AGREE with the prose it accompanies — head, counts and
   * ledger alike — or `parseAllyVerdictBlock` fails closed on the
   * disagreement and the fixture would be measuring that instead.
   */
  const laneDispositioningReview = (headSha: string, priorHeadSha: string, lane: string | null) =>
    [
      "## Ally — Consolidated PR Review",
      "",
      "<!-- ally-verdict:1",
      JSON.stringify({
        head: headSha,
        findings: { critical: 0, important: 0 },
        dispositions: [{ head: priorHeadSha.slice(0, 7), severity: "important", index: 1, verb: "fixed" }],
        ...(lane === null ? {} : { reviewer: lane }),
      }),
      "-->",
      "",
      `Reviewed head: ${headSha}`,
      "### Prior Findings Dispositioned (1)",
      `- **prior:${priorHeadSha.slice(0, 7)} important 1** — fixed — re-checked against this head.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ].join("\n");

  const carryThenRetire = (lane: string | null, prAuthorLane: string | null) =>
    evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      prAuthorLane,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(laneDispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, lane), "2026-08-04T21:09:19Z"),
      ],
    });

  // AC3, and the defect this row exists to close. The author's own lane says so
  // in its own block, so the retirement is refused and OLD_HEAD stays carried.
  it("refuses a retirement whose review declares the PR author's own lane", () => {
    expect(carryThenRetire(AUTHOR_LANE, AUTHOR_LANE)).toMatchObject({
      state: "failure",
      outcome: "carried_finding",
      carriedFromHeadSha: OLD_HEAD,
    });
  });

  // THE ANTI-DEADLOCK AC, and the reason a login-equality exclusion is wrong.
  // Identical input to the case above but for the declared lane — same login on
  // both sides, same comments, same timestamps. A fix that matches on the login
  // reds this too, and a gate that reds this has no route to green at all.
  it("still retires when the declaring lane differs from the PR author's", () => {
    expect(carryThenRetire(REVIEWER_LANE, AUTHOR_LANE)).toMatchObject({
      state: "success",
      outcome: "not_evaluated",
    });
  });

  // Case-insensitive on both sides: the field is model-authored prose, and
  // `Staff-Engineer` naming the same lane must not read as a different one.
  it("compares the declared lane case-insensitively", () => {
    expect(carryThenRetire("Staff-Engineer", "STAFF-ENGINEER")).toMatchObject({
      state: "failure",
      outcome: "carried_finding",
    });
  });

  // Unknown author is CREDITED, which is the opposite of the `prAuthorLogin`
  // arm and is the anti-deadlock constraint, not an oversight: the production
  // caller supplies `null` today, so refusing on an unknown author would red
  // every open PR whose finding Ally has already retired.
  it("credits the retirement when the PR author's lane is unknown", () => {
    expect(carryThenRetire(AUTHOR_LANE, null)).toMatchObject({
      state: "success",
      outcome: "not_evaluated",
    });
  });

  // THE CEILING, pinned rather than inferred. A review that declares no lane is
  // credited however the author is known — so an author retiring its own
  // finding is still accepted whenever it omits the field, which every review
  // ever posted does. Not a gap to close by refusing undeclared retirements:
  // that is the deadlock the case above describes, arriving from the other side.
  it("credits an author-lane retirement that declares no lane at all", () => {
    expect(carryThenRetire(null, AUTHOR_LANE)).toMatchObject({
      state: "success",
      outcome: "not_evaluated",
    });
  });

  // Same ceiling via the other route: the prose ledger carries no block at all,
  // so there is nothing to declare and nothing to refuse. Runtime-identical to
  // the witness in the hazard block above, and kept separate because it asserts
  // a different thing — that one watches an open defect, this one states a
  // deliberate boundary of the fix.
  it("credits a prose-only retirement, which declares no lane by construction", () => {
    const verdict = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      prAuthorLane: AUTHOR_LANE,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "fixed"), "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
  });

  // AC5: RAISING stays author-blind. The exclusion sits on the ledger push and
  // nowhere else, so a finding written by the author's own lane still reds the
  // gate — a finding is a finding whoever wrote it. This is what placement (1)
  // destroys, measured through the lane path rather than the login one.
  it("still raises a finding from a review declaring the PR author's own lane", () => {
    const blockingFromAuthorLane = [
      "## Ally — Consolidated PR Review",
      "",
      "<!-- ally-verdict:1",
      JSON.stringify({ head: OLD_HEAD, findings: { critical: 0, important: 1 }, reviewer: AUTHOR_LANE }),
      "-->",
      "",
      `Reviewed head: ${OLD_HEAD}`,
      "### Critical Issues (0)",
      "### Important Issues (1)",
      "- The queue can merge this head before its review finding is resolved.",
    ].join("\n");

    expect(
      evaluateCommentReviewGate({
        headSha: CURRENT_HEAD,
        prAuthorLogin: ALLY_BOT_LOGIN,
        prAuthorLane: AUTHOR_LANE,
        comments: [allyComment(blockingFromAuthorLane, "2026-08-04T20:09:19Z")],
      }),
    ).toMatchObject({ state: "failure", outcome: "carried_finding" });
  });

  // AC8. The three pre-existing tails all describe a MISSING attestation, and
  // every one of them is false about this cause: a comment does attest, it does
  // retire the finding on its face, and it was refused. A reader given "no
  // comment attests the current head" is routed to post another comment, which
  // is the loop the conditional tail exists to avoid.
  it("names the refused retirement in the commit-status description", () => {
    const verdict = carryThenRetire(AUTHOR_LANE, AUTHOR_LANE);

    expect(verdict.reason).toContain("its retirement came from the PR author's own lane");
    // Still inside GitHub's commit-status cap, which the tail budget turns on.
    expect(verdict.reason.length).toBeLessThanOrEqual(140);
    // And it must not claim a reviewer looked at this tree.
    expect(verdict.reason).not.toContain("no comment attests");
    // Nor that no entry names the finding: the refused entry named it, and a
    // lead saying otherwise sends the author to add an entry that exists.
    expect(verdict.reason).not.toContain("No ledger entry names");
  });

  // The explanation may only ever cite a refusal that was actually load-bearing
  // — the discipline `unrecognizedVerbs` already follows. With a second finding
  // genuinely open, the honest cause is that finding, so the ordinary tail
  // stands and the refusal is not named.
  it("does not blame the refusal when another finding is open regardless", () => {
    const twoFindings = blockingReviewWithFindings(OLD_HEAD, 2);
    const verdict = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      prAuthorLane: AUTHOR_LANE,
      comments: [
        allyComment(twoFindings, "2026-08-04T20:09:19Z"),
        // Retires only finding 1 of the 2 raised.
        allyComment(laneDispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, AUTHOR_LANE), "2026-08-04T21:09:19Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    expect(verdict.reason).not.toContain("own lane");
    // Only the finding no entry names is listed. The refused entry named
    // finding 1, so listing it would ask for an entry that already exists.
    expect(verdict.reason).toContain('"important 2"');
    expect(verdict.reason).not.toContain('"important 1"');
  });

  // The refusal is named for RETIREMENT, and must stay that narrow. `blocks`
  // (`still-present`) is the author's own lane saying a finding stands — the
  // fail-closed direction, which this exclusion has no business swallowing.
  //
  // Measured through the one place a diverted `blocks` is observable: an
  // explicit `still-present` suppresses the unrecognized-verb diagnostic,
  // because blaming vocabulary drift for a finding Ally deliberately left open
  // names the wrong cause. Divert it with the retirements and that suppression
  // stops working, so the status blames `deferred` for a finding that carries a
  // perfectly recognized verb. Same discipline as "prefers an explicit
  // still-present over an unrecognized verb" above, reached through the lane
  // path. Found by Ally reviewing #2457 at c7fb915b.
  it("does not divert a still-present entry from the PR author's own lane", () => {
    const stillPresentFromAuthorLane = [
      "## Ally — Consolidated PR Review",
      "",
      "<!-- ally-verdict:1",
      JSON.stringify({
        head: INTERMEDIATE_HEAD,
        findings: { critical: 0, important: 0 },
        dispositions: [{ head: OLD_HEAD.slice(0, 7), severity: "important", index: 1, verb: "still-present" }],
        reviewer: AUTHOR_LANE,
      }),
      "-->",
      "",
      `Reviewed head: ${INTERMEDIATE_HEAD}`,
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} important 1** — still-present — the assertion is still missing.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ].join("\n");
    const unknownVerb = reviewBody("d".repeat(40), [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} important 1** — deferred — revisit next cycle.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);

    const verdict = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      prAuthorLane: AUTHOR_LANE,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
        allyComment(stillPresentFromAuthorLane, "2026-08-04T21:09:19Z"),
        allyComment(unknownVerb, "2026-08-04T22:09:19Z"),
      ],
    });

    // Still red — `still-present` is not a retirement, so nothing clears.
    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    expect(verdict.reason).not.toContain("unrecognized");
    expect(verdict.reason).not.toContain("deferred");
  });
});

describe("evaluateCommentReviewGate — quoted review bodies", () => {
  const fenced = (body: string, info = ""): string =>
    ["Quoting the review I am replying to:", "", `\`\`\`${info}`, body, "```", "", "Nothing addressed yet."].join("\n");

  it("does not let a fenced paste of a clean review attest the head", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [allyComment(fenced(cleanReview(CURRENT_HEAD)), "2026-09-05T00:00:00Z")],
    });

    // Not merely "not clean": `clean` is the one outcome that asserts positive
    // evidence of review, which is exactly what a quote is not.
    expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
  });

  it("does not let a fenced paste of a finding redden a head Ally never reviewed", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [allyComment(fenced(blockingReview(CURRENT_HEAD), "markdown"), "2026-09-05T00:00:00Z")],
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
  });

  it("does not let a quoted ledger entry retire a live finding", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-09-05T00:00:00Z"),
        allyComment(fenced(dispositioningReview(CURRENT_HEAD, OLD_HEAD, "fixed")), "2026-09-05T01:00:00Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
  });

  it("still reads a genuine review that itself contains a fenced code block", () => {
    const withSuggestion = reviewBody(CURRENT_HEAD, [
      "### Critical Issues (0)",
      "### Important Issues (1)",
      "- Prefer the guarded form:",
      "```ts",
      "if (!ok) return;",
      "```",
      "### Recommended Action",
      "Fix the guard before merge.",
    ]);

    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [allyComment(withSuggestion, "2026-09-05T00:00:00Z")],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "blocking_finding" });
  });

  it("keeps a finding visible when an unbalanced fence would blank the rest of the body", () => {
    // Fail-closed guard: hasActionablePrReviewFeedback reads the raw body too,
    // so a malformed fence cannot silently clear a PR.
    const unbalanced = reviewBody(CURRENT_HEAD, [
      "### Critical Issues (0)",
      "```ts",
      "const oops = true;",
      "### Important Issues (1)",
      "- The unterminated fence above swallows this line when rendered.",
    ]);

    expect(hasActionablePrReviewFeedback(unbalanced)).toBe(true);
  });

  /**
   * The unit assertion above passes while the gate still goes green, because
   * detecting a finding and enumerating which findings exist are separate
   * predicates. Enumerating from fence-stripped text alone dropped the bucket
   * that followed an unbalanced fence, so retiring the surviving one retired
   * the whole head — a silent green with a live finding on it.
   */
  it("does not drop a finding bucket that an unbalanced fence swallows", () => {
    const swallowed = reviewBody(OLD_HEAD, [
      "### Critical Issues (1)",
      "- **[code]** the terminator is missing.",
      "```ts",
      "const unterminated = true;",
      "### Important Issues (1)",
      "- **[code]** this bucket follows the unbalanced fence.",
    ]);

    // Both buckets are enumerated, so a ledger must name both to retire the head.
    expect(extractAllyReportedFindingRefs(swallowed)).toEqual([
      { severity: "critical", index: 1 },
      { severity: "important", index: 1 },
    ]);

    const retiresOnlyTheFirst = reviewBody(INTERMEDIATE_HEAD, [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} critical 1** — fixed — the terminator is back.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);

    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(swallowed, "2026-09-05T00:00:00Z"),
        allyComment(retiresOnlyTheFirst, "2026-09-05T01:00:00Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
  });

  it("does not let a 4-space-indented ledger entry retire a live finding", () => {
    // Indentation is the other way to quote a ledger, and stripping fenced
    // spans alone left it readable as emitted structure.
    const quotesLedgerByIndent = reviewBody(CURRENT_HEAD, [
      "The earlier review's ledger read:",
      "",
      `    - **prior:${OLD_HEAD.slice(0, 7)} important 1** — fixed — re-checked.`,
      "",
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);

    expect(extractAllyPriorFindingDispositions(quotesLedgerByIndent)).toEqual([]);

    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: INTERMEDIATE_HEAD,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-09-05T00:00:00Z"),
        allyComment(quotesLedgerByIndent, "2026-09-05T01:00:00Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
  });

  it("still reads the unindented ledger entry Ally actually emits", () => {
    // The guard above must not cost a real retirement: every ledger entry in
    // the sampled corpus is unindented.
    expect(
      extractAllyPriorFindingDispositions(dispositioningReview(CURRENT_HEAD, OLD_HEAD, "fixed")),
    ).toMatchObject([{ shortSha: OLD_HEAD.slice(0, 7), disposition: "fixed", kind: "retires" }]);
  });

  it("ignores a 4-space-indented paste, which the heading and attestation once disagreed about", () => {
    const indented = [
      "For reference, the earlier review said:",
      "",
      "    ## Ally — Consolidated PR Review",
      `    Reviewed head: ${CURRENT_HEAD}`,
      "    ### Critical Issues (0)",
      "    ### Important Issues (0)",
    ].join("\n");

    expect(extractAllyReviewedHeadSha(indented)).toBeNull();
    expect(
      evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: CURRENT_HEAD,
        comments: [allyComment(indented, "2026-09-05T00:00:00Z")],
      }),
    ).toMatchObject({ state: "success", outcome: "not_evaluated" });
  });
});

/**
 * A counted bucket heading is a verdict only where a verdict can appear: at
 * the start of a line. Quoted inline, it is a reviewer naming the format, and
 * on a parser whose own reviews must quote that format to say anything useful
 * that distinction gates the fix for itself (BLO-32443).
 */
describe("hasActionablePrReviewFeedback — counted buckets are line-anchored", () => {
  // Verbatim from paperclip#1681's `c57fafa` review, which declares 0
  // Critical / 0 Important and whose gate went red 11 seconds later. This is
  // the negative control: it fails before the anchor, so a green here cannot
  // be produced by a blanket relaxation.
  const PR1681_REVIEW = readFileSync(
    path.join(import.meta.dirname, "fixtures", "ally-review-pr1681-2026-09-06T112146Z.md"),
    "utf8",
  );

  it("does not read a bucket quoted inside an inline-code span as a finding", () => {
    // The body carries four bucket matches: the two real 0/0 headings, plus
    // two inline-code illustrations of a truncation failure mode, one of them
    // `### Important Issues (1)`. Only the headings are verdicts.
    expect(PR1681_REVIEW).toContain("`### Important Issues (1)` is cut");
    expect(hasActionablePrReviewFeedback(PR1681_REVIEW)).toBe(false);
  });

  it("still enumerates the real 0/0 buckets, so the head is not unenumerable", () => {
    // Anchoring must narrow what counts as a verdict without blinding the
    // carry-forward enumeration — a null here would read as "no buckets
    // declared", which is a different and worse verdict than clean.
    expect(extractAllyReportedFindingRefs(PR1681_REVIEW)).toEqual([]);
  });

  it.each([
    ["markdown heading", "### Critical Issues (1)"],
    ["bold run", "**Important Issues (2)**"],
    ["list item", "- Critical Issues (1)"],
    ["blockquoted heading", "> ### Important Issues (1)"],
  ])("still blocks on a bucket in canonical position: %s", (_shape, heading) => {
    expect(hasActionablePrReviewFeedback(reviewBody(CURRENT_HEAD, [heading]))).toBe(true);
  });

  it.each([
    ["decision line", "decision: changes_requested"],
    ["bare phrase", "The reviewer left changes requested on this head."],
    ["uncounted heading", "### Critical Issues"],
  ])("leaves the other blocking clauses intact: %s", (_shape, line) => {
    expect(hasActionablePrReviewFeedback(reviewBody(CURRENT_HEAD, [line]))).toBe(true);
  });

  // Anchoring the start of the match is only half of line-local: every
  // separator inside it has to be horizontal too. With `\s+` the pattern
  // walked off the end of its own anchored line and read the next one.
  it("does not join a severity word to an `Issues (n)` on the following line", () => {
    expect(hasActionablePrReviewFeedback(reviewBody(CURRENT_HEAD, ["### Critical", "Issues (1)"]))).toBe(
      false,
    );
  });

  // The subtler half: a split count used to make the two patterns contradict
  // each other. This one saw a zero bucket and cleared, while the uncounted
  // heading regex — whose lookahead cannot see a paren across a newline — saw
  // a bare heading and blocked. They must agree, and on an ambiguous split
  // this module's stated asymmetry says agree the fail-closed way: it blocks,
  // and declares no enumerable bucket (null, "none declared" — not [], which
  // would assert the head genuinely reported zero findings).
  it("classifies a bucket whose count is on the next line as an uncounted heading", () => {
    const split = reviewBody(CURRENT_HEAD, ["### Critical Issues", "(0)"]);
    expect(hasActionablePrReviewFeedback(split)).toBe(true);
    expect(extractAllyReportedFindingRefs(split)).toBeNull();
  });

  // The anchor's marker run must consume one `#`/`>` per iteration. Written as
  // `(?:[#>]+[ \t]*)*` it is `(x+)*`, and a leading marker run that then fails
  // the rest of the pattern costs 2^(n-1) — 757ms at n=40, doubling every two
  // characters. The body reaching this is raw webhook input on a
  // single-threaded API, so the blowup stalls the event loop, not one request.
  // n=64 is ~10^7x the n=40 cost, so any wall-clock bound separates the two.
  it("matches a long leading marker run in linear time", () => {
    const started = performance.now();
    expect(hasActionablePrReviewFeedback("#".repeat(64) + "x")).toBe(false);
    expect(hasActionablePrReviewFeedback(">".repeat(64) + "x")).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  // Same run, but a shape that genuinely is a bucket: collapsing the nested
  // quantifier must not narrow the accepted language.
  it("still blocks on a bucket behind a mixed marker run", () => {
    expect(hasActionablePrReviewFeedback("> > ### Critical Issues (1)")).toBe(true);
  });

  // Adopting NOT_INDENTED_CODE moved this case: the unanchored pattern used to
  // block on it. Four-space indentation is a code block, so this reads as
  // quoted — consistent with every other pattern in the file. But it is a
  // move in the fail-open direction on a module whose header says never to
  // take that direction unexamined, so it is pinned rather than incidental.
  // UNCOUNTED_FINDINGS_HEADING_REGEX does not catch the fallthrough either:
  // its `(?![*_]*[ \t]*\()` lookahead sees the `(1)` and declines.
  it("treats a bucket in an indented code block as quoted, not as a verdict", () => {
    const indented = reviewBody(CURRENT_HEAD, ["    ### Critical Issues (1)"]);
    expect(hasActionablePrReviewFeedback(indented)).toBe(false);
    // Fail-closed on the enumeration side: "none declared", never a claimed [].
    expect(extractAllyReportedFindingRefs(indented)).toBeNull();
  });
});

/**
 * Ally wraps the attested SHA in whatever emphasis it happens to choose. The
 * suite previously built every fixture with a bare SHA, so it asserted the
 * parser correct only on the one shape it already handled (BLO-31730).
 */
describe("extractAllyReviewedHeadSha — attestation delimiters", () => {
  // Verbatim from paperclip#1637's `cce8d6b0` review, the review whose
  // invisibility carried a resolved finding forward against a dead head.
  it("parses the backticked form that made a real review invisible", () => {
    expect(
      extractAllyReviewedHeadSha(
        ["## Ally — Consolidated PR Review", `Reviewed head: \`${CURRENT_HEAD}\``, ""].join("\n"),
      ),
    ).toBe(CURRENT_HEAD);
  });

  it.each([
    ["bare", `Reviewed head: ${CURRENT_HEAD}`],
    ["backticked sha", `Reviewed head: \`${CURRENT_HEAD}\``],
    ["bold sha", `Reviewed head: **${CURRENT_HEAD}**`],
    ["bold and backticked", `Reviewed head: **\`${CURRENT_HEAD}\`**`],
    ["italicized line", `_Reviewed head: ${CURRENT_HEAD}_`],
  ])("accepts the %s attestation", (_label, line) => {
    expect(extractAllyReviewedHeadSha(`## Ally — Consolidated PR Review\n${line}\n`)).toBe(CURRENT_HEAD);
  });

  it("preserves the ambiguity guard that keeps a check from being set on a guess", () => {
    expect(
      extractAllyReviewedHeadSha(
        [`Reviewed head: \`${CURRENT_HEAD}\``, `Reviewed head: **${OLD_HEAD}**`].join("\n"),
      ),
    ).toBeNull();
    expect(extractAllyReviewedHeadSha("## Ally — Consolidated PR Review\nno attestation\n")).toBeNull();
  });

  it("does not treat a mid-line prose mention as an attestation", () => {
    expect(extractAllyReviewedHeadSha(`The status says Reviewed head: ${CURRENT_HEAD} which is stale.`)).toBeNull();
  });

  it("does not treat a fenced SHA as an attestation", () => {
    expect(
      extractAllyReviewedHeadSha(["```", `Reviewed head: ${CURRENT_HEAD}`, "```"].join("\n")),
    ).toBeNull();
  });

  /**
   * A tab advances to the next four-column stop, so it starts an indented code
   * block however few spaces precede it. The heading pattern already rejected
   * this shape; the attestation accepted it, which is the same two-parsers
   * disagreement in miniature.
   */
  it.each([
    ["four spaces", "    "],
    ["a tab", "\t"],
    ["spaces then a tab", "   \t"],
  ])("rejects an attestation indented by %s", (_label, indent) => {
    expect(extractAllyReviewedHeadSha(`context\n${indent}Reviewed head: ${CURRENT_HEAD}\n`)).toBeNull();
  });

  it("still accepts the up-to-three-space indentation Markdown treats as a paragraph", () => {
    expect(extractAllyReviewedHeadSha(`context\n   Reviewed head: ${CURRENT_HEAD}\n`)).toBe(CURRENT_HEAD);
  });

  /**
   * The converse of the quoting tests above, and the one direction that fails
   * open: blanking can also remove a *genuine* attestation. A review whose
   * attestation is swallowed attests no head, so it is never an attesting
   * comment and its findings go untracked.
   *
   * This is the residual the module header accepts rather than closes — Ally's
   * template leaves nothing fenceable above these lines, so reaching it needs a
   * malformed body. Pinning it keeps the residual executable instead of merely
   * described, and fails loudly if the attestation is ever moved below a
   * fenceable region.
   */
  it.each([
    ["an unbalanced backtick fence", "```ts"],
    ["a stray tilde fence", "~~~ts"],
  ])("loses a genuine attestation to %s above it", (_label, fence) => {
    const body = ["## Ally — Consolidated PR Review", fence, "", `Reviewed head: ${CURRENT_HEAD}`].join(
      "\n",
    );
    expect(extractAllyReviewedHeadSha(body)).toBeNull();
    // The body still reads as an actionable Ally review — only the attestation
    // is lost, which is precisely what makes this direction fail open.
    expect(hasAllyConsolidatedReviewHeading(body)).toBe(true);
  });
});

// BLO-29711 AC#1. The deployed context moved out of the `review/` namespace so
// a green can no longer be misread as review evidence. Because commit statuses
// cannot be deleted, the pre-rename rows have to be superseded in place.
describe("retired context supersede", () => {
  const LIVE = "gate/ally-comment-findings";
  // The retirement row is rendered from the whole verdict, not just its state:
  // `clean` and `not_evaluated` share `success` and must not share wording
  // (BLO-34742).
  const CLEAN_VERDICT = { state: "success", outcome: "clean" } as const;
  const NOT_EVALUATED_VERDICT = { state: "success", outcome: "not_evaluated" } as const;
  const BLOCKING_VERDICT = { state: "failure", outcome: "blocking_finding" } as const;

  it("excludes the live context so a retirement pointer cannot overwrite a real verdict", () => {
    expect(retiredCommentReviewGateContexts(["review/ally-comment", LIVE], LIVE)).toEqual([
      "review/ally-comment",
    ]);
    // Case and padding are how an operator typo actually looks.
    expect(retiredCommentReviewGateContexts([" Gate/Ally-Comment-Findings "], LIVE)).toEqual([]);
  });

  it("drops blanks and duplicates", () => {
    expect(
      retiredCommentReviewGateContexts(
        ["review/ally-comment", "  ", "review/ally-comment", ""],
        LIVE,
      ),
    ).toEqual(["review/ally-comment"]);
    expect(retiredCommentReviewGateContexts(undefined, LIVE)).toEqual([]);
  });

  it("points at the live context without claiming anything about review", () => {
    const description = commentReviewGateRetirementDescription(LIVE, CLEAN_VERDICT);

    expect(description).toContain(LIVE);
    // Asserted against the census's own predicate rather than a copy of its
    // regex, so the two cannot drift apart: if the census ever broadens what it
    // treats as a not-evaluated admission, this fails instead of silently
    // leaving AC#1 failing under the retired context name.
    expect(admitsNothingEvaluated(description)).toBe(false);
  });

  // The retired context may still be a *required* check on a deployment that
  // has not yet switched the requirement to the live context — BLO-26602 is
  // that migration, and this code cannot read branch protection to find out.
  // A fixed green here would satisfy the required legacy check while the live
  // context reports a blocking finding, letting a PR merge with unresolved
  // Critical/Important findings: the fail-open of this very issue, restored
  // through the cleanup path.
  it("never writes a green retirement row while the live verdict is blocking", () => {
    for (const verdict of [
      { state: "failure", outcome: "blocking_finding" },
      { state: "failure", outcome: "carried_finding" },
    ] as const) {
      const retirement = commentReviewGateRetirementStatus(LIVE, verdict);

      expect(retirement.state).toBe("failure");
      expect(retirement.description).toContain(LIVE);
      // Still a pointer, and still no not-evaluated claim under the retired
      // `review/`-prefixed name.
      expect(admitsNothingEvaluated(retirement.description)).toBe(false);
    }
  });

  it("mirrors a clean live verdict rather than inventing a state", () => {
    const retirement = commentReviewGateRetirementStatus(LIVE, CLEAN_VERDICT);

    expect(retirement.state).toBe("success");
    expect(admitsNothingEvaluated(retirement.description)).toBe(false);
  });

  // BLO-34742. `clean` and `not_evaluated` both publish `success`, so a
  // retirement row rendered from the state alone said "findings now publish
  // elsewhere" on a head nothing reviewed — green, `review/`-namespaced, and
  // worded past the one predicate that would have counted it. The row always
  // was a fail-open green; the census simply could not see it. Note the mirror
  // stays `success`: this makes the row visible to the audit, it does not block
  // anything (BLO-29711).
  it("admits nothing was evaluated when the live verdict is not-evaluated", () => {
    const retirement = commentReviewGateRetirementStatus(LIVE, NOT_EVALUATED_VERDICT);

    expect(retirement.state).toBe("success");
    // Against the census's own predicate, not a copy of its regex — and
    // deliberately without a new alternative for the retirement pointer being
    // added there (BLO-32695: the gate owns the wording, so the gate is where
    // it is made honest). The census's existing "no … comment attests"
    // alternative does gain an optional `independent`, but that tracks the
    // wording of a LIVE reason string the census already matched; it is not a
    // pattern taught to recognise retirement prose.
    expect(admitsNothingEvaluated(retirement.description)).toBe(true);
    expect(retirement.description).toContain(LIVE);
    // The qualifier is load-bearing, not decoration: `not_evaluated` covers the
    // self-attested and author-unknown routes, where a comment DOES attest this
    // head. An unqualified "no comment attests" is false there and invites the
    // author to post another one.
    expect(retirement.description).toContain("No independent");
  });

  it("keeps the pointer intact within GitHub's 140-character description limit", () => {
    // GitHub truncates at 140. The context name is the whole point of the
    // pointer, so it must survive rather than being cut mid-name.
    const longContext = `gate/${"x".repeat(120)}`;
    const verdicts = [CLEAN_VERDICT, BLOCKING_VERDICT, NOT_EVALUATED_VERDICT] as const;

    for (const verdict of verdicts) {
      expect(commentReviewGateRetirementDescription(LIVE, verdict).length).toBeLessThanOrEqual(140);
    }

    // Length alone was the weaker half of this promise: slicing the rendered
    // sentence also satisfies it, while severing the name and dropping the
    // closing quote — the exact "cut in half" outcome the fallback exists to
    // prevent. Assert the sentence stays well-formed: the name is elided with
    // an ellipsis and the quoted pointer still closes.
    for (const verdict of verdicts) {
      const description = commentReviewGateRetirementDescription(longContext, verdict);
      expect(description.length).toBeLessThanOrEqual(140);
      expect(description).toMatch(/"[^"]*…"\.$/);
      expect(description.split('"').length - 1).toBe(2);
    }

    // Elision must not cost the not-evaluated admission: the census predicate
    // is the entire point of that phrasing, and it lives in the part of the
    // sentence the fallback shortens.
    expect(
      admitsNothingEvaluated(
        commentReviewGateRetirementDescription(longContext, NOT_EVALUATED_VERDICT),
      ),
    ).toBe(true);
  });
});

describe("commentReviewGateCheckConclusion", () => {
  const notEvaluated = evaluateCommentReviewGate({
    prAuthorLane: null,
    prAuthorLogin: null,
    headSha: CURRENT_HEAD,
    comments: [],
  });
  const clean = evaluateCommentReviewGate({
      prAuthorLane: null,
    headSha: CURRENT_HEAD,
    prAuthorLogin: DISTINCT_PR_AUTHOR,
    comments: [allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T21:09:19Z")],
  });
  const blocking = evaluateCommentReviewGate({
      prAuthorLane: null,
    prAuthorLogin: null,
    headSha: CURRENT_HEAD,
    comments: [allyComment(blockingReview(CURRENT_HEAD), "2026-08-04T20:09:19Z")],
  });
  const carried = evaluateCommentReviewGate({
      prAuthorLane: null,
    prAuthorLogin: null,
    headSha: CURRENT_HEAD,
    comments: [allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z")],
  });
  const deferred = evaluateCommentReviewGate({
      prAuthorLane: null,
    headSha: CURRENT_HEAD,
    // Independent author, for the same reason `clean` above needs one: a
    // deferral is a POSITIVE claim about what a review decided, so it sits
    // behind the BLO-34316 independence gate. Without this the fixture reads
    // `not_evaluated` and every assertion below passes for the wrong reason.
    prAuthorLogin: DISTINCT_PR_AUTHOR,
    comments: [
      allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z"),
      allyComment(dispositioningReview(CURRENT_HEAD, OLD_HEAD, "tracked"), "2026-08-04T21:09:19Z"),
    ],
  });

  it("renders not-evaluated differently from reviewed-and-clean without reading the description", () => {
    // The defect this exists to close: on the commit-status surface both of
    // these are `success`, so the only thing separating "reviewed, clean" from
    // "nothing reviewed this head" is prose nobody reads (BLO-33657).
    expect(notEvaluated.state).toBe(clean.state);

    expect(commentReviewGateCheckConclusion(clean)).toBe("success");
    expect(commentReviewGateCheckConclusion(notEvaluated)).toBe("neutral");
    expect(commentReviewGateCheckConclusion(notEvaluated)).not.toBe(
      commentReviewGateCheckConclusion(clean),
    );
  });

  it("keeps the not-evaluated conclusion non-blocking", () => {
    // BLO-29711's constraint, pinned so a later change cannot answer the
    // distinguishability requirement by reintroducing pending/failure-on-absence
    // and deadlocking every formally-reviewed PR.
    expect(["success", "neutral"]).toContain(commentReviewGateCheckConclusion(notEvaluated));
  });

  it("still blocks on a finding, at this head or carried from an earlier one", () => {
    expect(commentReviewGateCheckConclusion(blocking)).toBe("failure");
    expect(commentReviewGateCheckConclusion(carried)).toBe("failure");
  });

  it("covers every not-established shape, not just the empty-comment one", () => {
    const cases = [
      // No head supplied to evaluate against.
      evaluateCommentReviewGate({ prAuthorLane: null, prAuthorLogin: null, headSha: "", comments: [] }),
      // An Ally review that attests some other head.
      evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: CURRENT_HEAD,
        comments: [allyComment(cleanReview(INTERMEDIATE_HEAD), "2026-08-04T21:09:19Z")],
      }),
      // A clean review of this head from someone who is not the reviewer.
      evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: CURRENT_HEAD,
        comments: [
          {
            authorLogin: "someone-else",
            body: cleanReview(CURRENT_HEAD),
            createdAt: "2026-08-04T21:09:19Z",
            surface: "pull_request_review" as const,
          },
        ],
      }),
    ];

    for (const verdict of cases) {
      expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
      expect(commentReviewGateCheckConclusion(verdict)).toBe("neutral");
      // The two older reasons had no pin, so rewording either dropped it from
      // the census with nothing failing. These shapes emit both: the first case
      // the no-head-SHA reason, the rest the nothing-attests one.
      expect(admitsNothingEvaluated(verdict.reason)).toBe(true);
    }
  });

  it("renders a deferred residual as neither a pass nor a block", () => {
    // BLO-36903. `success` would assert the head is clean, which is the one
    // thing a tracked residual is not; `failure` would block the landing path
    // the reviewer explicitly recommended. `neutral` is exactly "did not pass,
    // does not block", and the title is what separates it from not-evaluated.
    expect(deferred.state).toBe("success");
    expect(commentReviewGateCheckConclusion(deferred)).toBe("neutral");
    expect(commentReviewGateCheckConclusion(deferred)).not.toBe(
      commentReviewGateCheckConclusion(clean),
    );
    expect(commentReviewGateCheckTitle(deferred)).not.toBe(
      commentReviewGateCheckTitle(notEvaluated),
    );
  });

  it("gives each outcome its own title so the conclusion is legible unopened", () => {
    const titles = [notEvaluated, clean, blocking, carried, deferred].map(
      commentReviewGateCheckTitle,
    );

    expect(new Set(titles).size).toBe(titles.length);
    expect(commentReviewGateCheckTitle(notEvaluated)).toMatch(/not evaluated/i);
  });
});

/**
 * BLO-31446 — Ally's clean-review boilerplate must not read as a blocking
 * finding.
 *
 * `hasActionablePrReviewFeedback` ended with an unguarded `Recommended Action`
 * … `fix` … `before merge` prose fallback. Ally's own 0-findings closing lines
 * supply all three tokens, so the cleaner the review, the likelier the red.
 *
 * Two distinct costs, and they are not equally severe — an earlier draft of
 * this comment called the whole thing permanent, which is wrong for the first:
 *
 *   - Carried case (an older head is the one misread): self-clears as soon as
 *     any clean attestation of the *current* head lands, because
 *     `evaluateCommentReviewGate` short-circuits on a current-head attestation
 *     before it ever consults the carry-forward. Cost is one review cycle of
 *     red. Observed at ~22 minutes on paperclip#1651.
 *   - Same-head case (the head being merged is the one misread): genuinely
 *     unclearable. A 0/0 body yields no finding identities, so no
 *     `Prior Findings Dispositioned` entry can name the finding to retire it,
 *     and the only exit is a fresh commit.
 *
 * The corpus measurement behind the narrowing, and the two candidate fixes it
 * rules out, live with the clause itself in
 * `ally-review-detection.ts:hasActionablePrReviewFeedback`. Kept in one place
 * deliberately: both copies were accurate, which is exactly why they would
 * drift.
 *
 * The bodies below are the load-bearing lines of five real reviews, verbatim.
 * They are trimmed to the counted buckets plus the exact `Recommended Action`
 * lines rather than reproducing several KB of prose; the full verbatim
 * multicast#589 and paperclip#1651 bodies were executed against both the pre-
 * and post-fix module and classify identically to their trimmed forms here, so
 * the trim is measured, not assumed.
 */
describe("clean-review precedence over the Recommended Action prose fallback", () => {
  const CLEAN_BUCKETS = ["### Critical Issues (0)", "### Important Issues (0)"];

  // Each of the five differs in where and how the negation is phrased, which is
  // why the fix is precedence rather than another regex: `hasNonNegatedMatch`
  // only inspects the words *preceding* a match within its sentence, so the
  // paperclip#1605 body's trailing `_(None.)_` is invisible to any look-back
  // guard however its cue list is tuned.
  //
  // The paperclip#1651 body is the shape that rules out the other candidate
  // narrowing — confining the fallback's `[\s\S]{0,400}` spans to a single
  // paragraph. There the three trigger tokens are three *unrelated* list items:
  // the heading, then `fix` as a **noun naming the PR**, then a `before
  // merging` that belongs to a rebase instruction. Nothing about that span is
  // an instruction to fix anything, and no lexical guard can tell, because
  // every token is used in good faith. Only the reviewer's own 0/0 tally
  // settles it.
  const realCleanReviews: Array<[string, string[]]> = [
    ["paperclip#1618 @999cc70", ["1. No Critical issues to fix before merge."]],
    ["paperclip#1612 @383f074", ["1. No Critical issues — nothing to fix before merge."]],
    ["multicast#589 @ef7a43a", ["1. No Critical or Important issues — nothing to fix before merge."]],
    ["paperclip#1605 @123e1d2", ["1. Fix Critical issues before merge. _(None.)_"]],
    [
      "paperclip#1651 @2b6763f6",
      [
        "1. Nothing blocks merge on correctness. Zero Critical, zero Important, and the one prior blocker is withdrawn by me.",
        "2. With BLO-31836 cancelled as not-a-defect, this PR is the whole fix and BLO-23197 can close on it.",
        "3. The branch is `mergeable_state: behind` — update it before merging.",
      ],
    ],
  ];

  for (const [source, recommendedAction] of realCleanReviews) {
    it(`does not treat a 0/0 review as blocking: ${source}`, () => {
      const body = reviewBody(CURRENT_HEAD, [
        ...CLEAN_BUCKETS,
        "### Recommended Action",
        ...recommendedAction,
      ]);

      expect(hasActionablePrReviewFeedback(body)).toBe(false);
    });
  }

  // The fix must narrow only the prose fallback. Every other blocking signal
  // stays live at 0/0, so a reviewer who explicitly asks for changes is still
  // heard even when both buckets are empty.
  const explicitChangeRequests: Array<[string, string[], string | undefined]> = [
    ["decision: changes_requested", ["decision: changes_requested"], undefined],
    ["a bare `changes requested`", ["Changes requested on this head."], undefined],
    ["a bare `request changes`", ["I request changes here."], undefined],
    ["a formal CHANGES_REQUESTED state", [], "changes_requested"],
  ];

  for (const [label, lines, state] of explicitChangeRequests) {
    it(`still blocks a 0/0 review carrying ${label}`, () => {
      const body = reviewBody(CURRENT_HEAD, [...CLEAN_BUCKETS, ...lines]);

      expect(hasActionablePrReviewFeedback(body, state)).toBe(true);
    });
  }

  it("still blocks an uncounted findings heading at 0/0", () => {
    // An uncounted heading is not a count, so a body can carry both. The
    // heading wins: it is a finding the reviewer did not tally.
    const body = reviewBody(CURRENT_HEAD, [...CLEAN_BUCKETS, "### Critical Issues", "- a real one"]);

    expect(hasActionablePrReviewFeedback(body)).toBe(true);
  });

  it("keeps the prose fallback live when only one bucket is declared", () => {
    // Precedence requires an explicit statement about *both* severities. One
    // bucket at zero says nothing about the other, so this is not a 0/0
    // declaration and the fallback must still apply.
    const body = reviewBody(CURRENT_HEAD, [
      "### Critical Issues (0)",
      "### Recommended Action",
      "Fix it before merge.",
    ]);

    expect(hasActionablePrReviewFeedback(body)).toBe(true);
  });

  it("keeps the prose fallback live when no bucket is declared", () => {
    // Pins the same contract as the prose-only case further up this file: the
    // fallback is load-bearing precisely where no counted bucket exists.
    const body = reviewBody(CURRENT_HEAD, ["### Recommended Action", "Fix the gate before merge."]);

    expect(hasActionablePrReviewFeedback(body)).toBe(true);
  });

  // `still-present` is the ledger verb for "this prior finding still stands",
  // and `classifyPriorDisposition` already returns `blocks` for it. The
  // contract says such a finding is mirrored into the current buckets, which
  // would make a count non-zero and block before this signal is ever reached —
  // and across the whole measured corpus that mirroring did hold, so the cases
  // below never fire on a real body today. They pin the defence for the one
  // occasion it would matter: a review that asserts a live finding and forgets
  // to tally it. That is a contract violation, so the guard has to be a
  // positive signal rather than something the surrounding prose can veto.
  it("still blocks a 0/0 review whose ledger asserts a prior finding is still-present", () => {
    const body = [
      dispositioningReview(CURRENT_HEAD, OLD_HEAD, "still-present"),
      "### Recommended Action",
      "1. No Critical issues to fix before merge.",
    ].join("\n");

    expect(hasActionablePrReviewFeedback(body)).toBe(true);
  });

  // The case above passes for the wrong reason if `still-present` is only a
  // carve-out inside the clean-declaration test: that shape suppresses the
  // early `return false` and then lets the prose fallback decide, and the
  // boilerplate it uses happens to supply the fallback's own trigger tokens.
  // These strip the tokens away, so nothing but a positive `blocks` signal can
  // carry them. All three returned `false` before that promotion.
  const inertShapes: Array<[string, string[]]> = [
    [
      "a Recommended Action carrying none of the fallback's tokens",
      ["### Recommended Action", "1. Nothing to address.", "2. Merge when CI is green."],
    ],
    ["no Recommended Action section at all", []],
  ];

  for (const [label, trailer] of inertShapes) {
    it(`still blocks a still-present ledger entry under ${label}`, () => {
      const body = [
        dispositioningReview(CURRENT_HEAD, OLD_HEAD, "still-present"),
        ...trailer,
      ].join("\n");

      expect(hasActionablePrReviewFeedback(body)).toBe(true);
    });
  }

  it("still blocks a still-present ledger entry when no counted bucket is declared", () => {
    // The widest of the inert shapes, and the worst: with no bucket at all
    // `extractAllyReportedFindingRefs` returns null — "identities unknown" — so
    // the carry-forward cannot enumerate what to retire either. The assertion
    // in the ledger is the only signal the body carries.
    const body = reviewBody(CURRENT_HEAD, [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} important 1** — still-present — re-checked against this head.`,
    ]);

    expect(hasActionablePrReviewFeedback(body)).toBe(true);
  });

  it("still blocks a still-present ledger entry sitting under an unbalanced fence", () => {
    // The one shape that separates reading the ledger from the text in hand
    // from delegating to the emitted-only extractor. An unbalanced fence blanks
    // to end of body, so a fence opened *above* the ledger takes the entry with
    // it on the fence-stripped pass and the raw pass is the only reader left
    // that can see it; control then reaches the clean declaration, which the
    // raw pass's intact 0/0 satisfies, and the gate clears. `:708`/`:729` pin
    // exactly this hazard for the bucket signal, which reads the text in hand.
    //
    // Fence *position* alone must not decide the verdict, which is what the
    // second assertion holds fixed: identical body, fence moved below the
    // ledger, where stripping cannot reach it.
    const ledger = [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} important 1** — still-present — re-checked against this head.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
      "### Recommended Action",
      "1. No Critical issues to fix before merge.",
    ];
    const unterminatedFence = ["```ts", "const unterminated = true;"];

    expect(hasActionablePrReviewFeedback(reviewBody(CURRENT_HEAD, [...unterminatedFence, ...ledger]))).toBe(
      true,
    );
    expect(hasActionablePrReviewFeedback(reviewBody(CURRENT_HEAD, [...ledger, ...unterminatedFence]))).toBe(
      true,
    );
  });

  // The same assertion, carried by the STRUCTURED block instead of prose.
  //
  // Every block-carrying still-present fixture above attests INTERMEDIATE_HEAD
  // while evaluating CURRENT_HEAD, so all of them exercise the carried path and
  // none placed the entry at the head under evaluation — the case one head over
  // from the one written. That gap hid a fail-open: the `ok` branch of
  // hasActionablePrReviewFeedback decided from `verdict.findings` alone, so a
  // block stating `{"critical":0,"important":0}` beside a ledger entry saying a
  // prior Critical is `still-present` returned false. evaluateCommentReviewGate
  // short-circuits on a current-head attestation before consulting the
  // carry-forward, so nothing downstream re-examined it and the gate published
  // `success`/`clean`. A regression against master, where the identical body
  // without a block blocks via the prose clause. Found by Ally in review of
  // #1721 at 8e6e84bd.
  const blockCarryingStillPresent = (headSha: string, verb: string) =>
    [
      "## Ally — Consolidated PR Review",
      "",
      "<!-- ally-verdict:1",
      JSON.stringify({
        head: headSha,
        findings: { critical: 0, important: 0, suggestions: 0 },
        dispositions: [{ head: OLD_HEAD.slice(0, 7), severity: "critical", index: 1, verb }],
      }),
      "-->",
      "",
      `Reviewed head: ${headSha}`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
      "### Recommended Action",
      "1. No Critical issues to fix before merge.",
    ].join("\n");

  it("still blocks a structured 0/0 block whose ledger asserts still-present at this head", () => {
    expect(hasActionablePrReviewFeedback(blockCarryingStillPresent(CURRENT_HEAD, "still-present"))).toBe(
      true,
    );
  });

  it("does not clear the head when a structured still-present block is evaluated end to end", () => {
    // Driven through the real evaluator, because the unit above passes while
    // the gate still goes green if the short-circuit ordering is what leaks.
    // This is the assertion that would have caught the regression.
    expect(
      evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: CURRENT_HEAD,
        comments: [allyComment(blockCarryingStillPresent(CURRENT_HEAD, "still-present"), "2026-08-04T21:09:19Z")],
      }),
    ).not.toMatchObject({ state: "success" });
  });

  it("clears a structured block whose ledger only retires prior findings", () => {
    // Control for both cases above: `fixed` classifies as `retires`. Without
    // it the new guard could be satisfied by any ledger entry at all, which
    // would red-wedge every review that correctly reports a fix.
    expect(hasActionablePrReviewFeedback(blockCarryingStillPresent(CURRENT_HEAD, "fixed"))).toBe(false);
  });

  // The last uncovered quadrant of the block/prose drift matrix. The counts
  // axis fails a block closed when prose contradicts it (proseCountContradicting);
  // the ledger axis had no twin, so a block whose `dispositions` are absent,
  // `[]`, or merely missing the entry took the `ok` branch, found zero counts,
  // found an empty ledger, and returned false -- while the identical body
  // *without* a block blocks via the prose ledger clause in
  // carriesBlockingFeedback. The producer
  // template mandates emitting both the block and the prose ledger, which is
  // exactly how the two come to disagree on this field. Found by Ally in
  // review of #1721 at 1d6f3785.
  // `readonly unknown[]`, not `unknown[]`: the table below is `as const`, and
  // this only reads the value into JSON.stringify.
  const proseLedgerAgainstBlock = (verb: string, dispositions?: readonly unknown[]) =>
    [
      "## Ally — Consolidated PR Review",
      "",
      "<!-- ally-verdict:1",
      JSON.stringify({
        head: CURRENT_HEAD,
        findings: { critical: 0, important: 0, suggestions: 0 },
        ...(dispositions === undefined ? {} : { dispositions }),
      }),
      "-->",
      "",
      `Reviewed head: ${CURRENT_HEAD}`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} critical 1** — ${verb} — the guard is unchanged.`,
      "### Recommended Action",
      "1. No Critical issues to fix before merge.",
    ].join("\n");

  for (const [label, dispositions] of [
    ["omits `dispositions`", undefined],
    ["states `dispositions: []`", []],
    ["names only a retired entry", [{ head: OLD_HEAD.slice(0, 7), severity: "important", index: 1, verb: "fixed" }]],
  ] as const) {
    it(`fails a block closed when it ${label} and the prose ledger still stands`, () => {
      // Both shapes matter: absence is legitimately "this review retires
      // nothing", and a partially-drifted ledger is the same hole one entry in.
      const body = proseLedgerAgainstBlock("still-present", dispositions);
      expect(parseAllyVerdictBlock(body)).toMatchObject({ kind: "unreadable" });
      expect(hasActionablePrReviewFeedback(body)).toBe(true);
    });
  }

  it("does not clear the head when a block contradicting its prose ledger is evaluated end to end", () => {
    // The load-bearing assertion. The unit above passes while the gate still
    // goes green if evaluateCommentReviewGate reaches `success` by another
    // route, which is how this family of fail-opens has escaped every time.
    expect(
      evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: CURRENT_HEAD,
        comments: [allyComment(proseLedgerAgainstBlock("still-present", []), "2026-08-04T21:09:19Z")],
      }),
    ).not.toMatchObject({ state: "success" });
  });

  it("reports a block contradicting its prose ledger as unreadable, never as carrying a finding", () => {
    // The acceptance criterion this row exists for: `blocking_finding` must be
    // reachable only from a structured finding. A body the parser cannot
    // reconcile is unreadable, which is a distinguishable red.
    expect(parseAllyVerdictBlock(proseLedgerAgainstBlock("still-present", []))).toMatchObject({
      reason: expect.stringContaining("prose ledger"),
    });
  });

  it("clears a block whose prose ledger only retires prior findings", () => {
    // Control, and the one that keeps this from being a widening: a prose
    // `fixed` entry the block omits clears either way, so failing closed on it
    // would be a false red with no fail-open behind it -- the #1675 direction.
    expect(parseAllyVerdictBlock(proseLedgerAgainstBlock("fixed", []))).toMatchObject({ kind: "ok" });
    expect(hasActionablePrReviewFeedback(proseLedgerAgainstBlock("fixed", []))).toBe(false);
  });

  it("stays readable when the block's ledger agrees with its prose ledger", () => {
    // The real contract-compliant shape: both state the same standing entry.
    // It must block, but as a *structured* finding rather than as an
    // unreadable verdict, or every genuine still-present review reads broken.
    const agreeing = proseLedgerAgainstBlock("still-present", [
      { head: OLD_HEAD.slice(0, 7), severity: "critical", index: 1, verb: "still-present" },
    ]);
    expect(parseAllyVerdictBlock(agreeing)).toMatchObject({ kind: "ok" });
    expect(hasActionablePrReviewFeedback(agreeing)).toBe(true);
  });

  it("does not count a structured still-present entry when the caller asks the narrower question", () => {    // The carry-forward enumeration asks "which findings did *this head*
    // raise?" and passes false, for the reason ActionableFeedbackOptions
    // documents. The structured clause is gated on the same option as its
    // prose twin, so the two cannot drift on which question they answer.
    expect(
      hasActionablePrReviewFeedback(blockCarryingStillPresent(CURRENT_HEAD, "still-present"), undefined, {
        countInheritedLedgerAssertion: false,
      }),
    ).toBe(false);
  });

  it("clears a 0/0 review whose ledger only retires prior findings", () => {
    // The control for the case above: `fixed` classifies as `retires`, so it
    // must not block. Without this, the still-present guard could be satisfied
    // by any ledger entry at all and the fix would silently stop working.
    const body = [
      dispositioningReview(CURRENT_HEAD, OLD_HEAD, "fixed"),
      "### Recommended Action",
      "1. No Critical issues to fix before merge.",
    ].join("\n");

    expect(hasActionablePrReviewFeedback(body)).toBe(false);
  });

  it("clears a 0/0 review whose ledger carries a verb this parser does not know", () => {
    // Deliberate, and the asymmetry with the carry-forward path is the point.
    // There the question is "was this prior finding retired?", so an
    // `unrecognized` verb fails closed — `isRetired` demands `retires`. Here the
    // question is "does this review report findings against *this* head?", and
    // the 0/0 answers it directly. Only `still-present` is excluded, because it
    // is the one verb that positively asserts a finding still stands and so
    // contradicts the tally beside it. Widening this to `unrecognized` would
    // block on a typo, which is why it is pinned rather than left ambiguous.
    const body = [
      dispositioningReview(CURRENT_HEAD, OLD_HEAD, "deferred"),
      "### Recommended Action",
      "1. No Critical issues to fix before merge.",
    ].join("\n");

    expect(hasActionablePrReviewFeedback(body)).toBe(false);
  });

  it("fails the gate at the current head when a still-present ledger entry rides a 0/0 body", () => {
    // The unit assertions above cannot reach this. `evaluateCommentReviewGate`
    // short-circuits on a current-head attestation before it consults the
    // carry-forward, so the still-present entry is never re-examined there —
    // the existing still-present test in this file attests INTERMEDIATE_HEAD
    // and therefore exercises the carry-forward path instead.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: CURRENT_HEAD,
      comments: [
        allyComment(
          [
            dispositioningReview(CURRENT_HEAD, OLD_HEAD, "still-present"),
            "### Recommended Action",
            "1. No Critical issues to fix before merge.",
          ].join("\n"),
          "2026-09-05T20:00:00Z",
        ),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "blocking_finding" });
  });

  it("still counts a non-zero bucket alongside clean prose", () => {
    const body = reviewBody(CURRENT_HEAD, [
      "### Critical Issues (0)",
      "### Important Issues (1)",
      "- a real finding",
      "### Recommended Action",
      "1. No Critical issues to fix before merge.",
    ]);

    expect(hasActionablePrReviewFeedback(body)).toBe(true);
  });

  it("reports a clean verdict end to end for a boilerplate-carrying review", () => {
    // The user-visible outcome, not just the predicate: before the fix this
    // head was carried forward as `carried_finding` with no ledger entry able
    // to retire it.
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      headSha: CURRENT_HEAD,
      // Master added this case (BLO-31446) while this branch was narrowing
      // `clean` to require a known, distinct author. It is about ledger
      // parsing, not identity, so it gets a distinct author rather than a
      // relaxed assertion — with the author omitted it would now correctly
      // return `not_evaluated` and stop exercising the boilerplate path.
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      comments: [
        allyComment(
          reviewBody(CURRENT_HEAD, [
            ...CLEAN_BUCKETS,
            "### Recommended Action",
            "1. No Critical or Important issues — nothing to fix before merge.",
          ]),
          "2026-09-04T03:11:21Z",
        ),
      ],
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "clean" });
  });
});

describe("commit-status description budget", () => {
  // GitHub caps a commit-status description at 140 characters and
  // `githubPostCommitStatusDetailed` slices to that before the POST, so an
  // overlong reason is never rejected — it is silently cut. What gets cut is
  // the tail, and the tail of the clean reason is the source attribution, the
  // one field that says whether the structured block or the prose fallback
  // produced the green (BLO-32695). Losing it is exactly the silent regression
  // the attribution exists to make visible.
  const MAX = 140;

  // Both branches of the `source` ternary, driven through the real evaluator
  // rather than re-rendered here: a copy of the sentence would keep passing
  // after the real one grew.
  const structured = evaluateCommentReviewGate({
      prAuthorLane: null,
    headSha: CURRENT_HEAD,
    prAuthorLogin: DISTINCT_PR_AUTHOR,
    comments: [
      allyComment(
        [
          "## Ally — Consolidated PR Review",
          "",
          "<!-- ally-verdict:1",
          JSON.stringify({
            head: CURRENT_HEAD,
            findings: { critical: 0, important: 0, suggestions: 0 },
            dispositions: [],
          }),
          "-->",
          "",
          `Reviewed head: ${CURRENT_HEAD}`,
        ].join("\n"),
        "2026-08-04T21:09:19Z",
      ),
    ],
  });
  const prose = evaluateCommentReviewGate({
      prAuthorLane: null,
    headSha: CURRENT_HEAD,
    prAuthorLogin: DISTINCT_PR_AUTHOR,
    comments: [allyComment(cleanReview(CURRENT_HEAD), "2026-08-04T21:09:19Z")],
  });

  it("keeps both clean descriptions inside GitHub's cap", () => {
    // Positive control: assert we actually exercised both branches, so a
    // regression that collapses them to one phrasing cannot pass vacuously.
    expect(structured).toMatchObject({ state: "success", outcome: "clean" });
    expect(prose).toMatchObject({ state: "success", outcome: "clean" });
    expect(structured.reason).not.toBe(prose.reason);

    for (const verdict of [structured, prose]) {
      expect(verdict.reason.length).toBeLessThanOrEqual(MAX);
    }
  });
});

/**
 * Equal-timestamp ties at each of the three newest-wins scans.
 *
 * GitHub's created_at is second-resolution and
 * executeCommentReviewGateCheck concatenates two independently-ordered
 * surfaces, so nothing makes the array order meaningful. Each scan used to end
 * in `time >= best`, so a tie handed the verdict to whichever comment the array
 * happened to list last — and all three flipped *open*. Every case asserts both
 * orders, because a case aimed at one site cannot reach the others: the
 * pre-existing multi-comment cases all use distinct timestamps, and the one at
 * "an unattested newer review does not displace" pins the attested/unattested
 * axis with a 12-hour gap.
 */
describe("equal-timestamp ties resolve to the conservative verdict", () => {
  const TIE = "2026-08-04T20:09:19Z";
  const LATER = "2026-08-04T20:09:20Z";

  const bothOrders = (a: ReturnType<typeof allyComment>, b: ReturnType<typeof allyComment>) =>
    [
      [a, b],
      [b, a],
    ].map((comments) =>
      evaluateCommentReviewGate({ prAuthorLane: null, headSha: CURRENT_HEAD, prAuthorLogin: DISTINCT_PR_AUTHOR, comments }),
    );

  it("latestAttestingAllyComment: a finding at this head beats a clean review of the same second", () => {
    for (const verdict of bothOrders(
      allyComment(blockingReview(CURRENT_HEAD), TIE),
      allyComment(cleanReview(CURRENT_HEAD), TIE),
    )) {
      expect(verdict).toMatchObject({ state: "failure", outcome: "blocking_finding" });
    }
  });

  it("latestAttestingAllyComment: a strictly later clean review still clears it", () => {
    // Control. The tie rule must not turn "newest wins" into "a finding always
    // wins", which would wedge every PR whose finding was later cleared.
    for (const verdict of bothOrders(
      allyComment(blockingReview(CURRENT_HEAD), TIE),
      allyComment(cleanReview(CURRENT_HEAD), LATER),
    )) {
      expect(verdict).toMatchObject({ state: "success", outcome: "clean" });
    }
  });

  it("headsWithUndispositionedFinding: a carried finding beats a clean review of the same second", () => {
    for (const verdict of bothOrders(
      allyComment(blockingReview(OLD_HEAD), TIE),
      allyComment(cleanReview(OLD_HEAD), TIE),
    )) {
      expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    }
  });

  it("headsWithUndispositionedFinding: a strictly later clean review of that head still clears it", () => {
    for (const verdict of bothOrders(
      allyComment(blockingReview(OLD_HEAD), TIE),
      allyComment(cleanReview(OLD_HEAD), LATER),
    )) {
      expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
    }
  });

  it("headsWithUndispositionedFinding: a tied finding the ledger retires loses nothing", () => {
    // The reason the tie is resolved on the final verdict rather than by
    // preferring the blocking body inside the loop: preferring it there hands
    // the slot to a body isFullyDispositioned filters back out, and the head
    // goes green off a candidate that was never consulted. Here the tied
    // blocking body is retired by name, so the head clears on its own terms
    // rather than because the clean body happened to take the slot.
    const comments = [
      allyComment(blockingReview(OLD_HEAD), TIE),
      allyComment(cleanReview(OLD_HEAD), TIE),
      allyComment(dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "fixed"), LATER),
    ];

    for (const order of [comments, [...comments].reverse()]) {
      expect(
        evaluateCommentReviewGate({
          prAuthorLane: null,
          prAuthorLogin: null,
          headSha: CURRENT_HEAD,
          comments: order,
        }),
      ).toMatchObject({
        state: "success",
        outcome: "not_evaluated",
      });
    }
  });

  /** An unreadable verdict block, claiming `headSha` in prose, or no head. */
  const unreadableReview = (headSha: string | null) =>
    [
      "## Ally — Consolidated PR Review",
      "<!-- ally-verdict:1",
      "{ this is not json",
      "-->",
      ...(headSha ? [`Reviewed head: ${headSha}`] : []),
    ].join("\n");

  it("newestAllyConsolidatedReviewComments: an unreadable block beats a clean review of the same second", () => {
    for (const verdict of bothOrders(
      allyComment(unreadableReview(CURRENT_HEAD), TIE),
      allyComment(cleanReview(CURRENT_HEAD), TIE),
    )) {
      expect(verdict).toMatchObject({ state: "failure", outcome: "unreadable_verdict" });
    }
  });

  /**
   * The tie-break must be the caller's *whole* predicate, not a subset of it.
   *
   * newestAllyConsolidatedReviewComments picked one unreadable review out of the
   * tied set, but evaluateCommentReviewGate then requires that review to also
   * be in scope for this head. Where two unreadable reviews tie, the subset
   * predicate could hand the slot to the out-of-scope one, whose claim the
   * caller discards — and the in-scope unreadable review is never examined.
   * Both flips fail open, which is the BLO-29711 direction (Ally, #1721 at
   * 9fd4b499). A null claim is in scope: "cannot tell which head this
   * examined" is an ambiguity, not an exemption.
   */
  it("newestAllyConsolidatedReviewComments: an out-of-scope unreadable review cannot take the slot", () => {
    for (const inScope of [unreadableReview(CURRENT_HEAD), unreadableReview(null)]) {
      for (const verdict of bothOrders(
        allyComment(unreadableReview(OLD_HEAD), TIE),
        allyComment(inScope, TIE),
      )) {
        expect(verdict).toMatchObject({ state: "failure", outcome: "unreadable_verdict" });
      }
    }
  });

  it("newestAllyConsolidatedReviewComments: two unreadable reviews of other heads stay out of scope", () => {
    for (const verdict of bothOrders(
      allyComment(unreadableReview(OLD_HEAD), TIE),
      allyComment(unreadableReview(INTERMEDIATE_HEAD), TIE),
    )) {
      expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
    }
  });

  /** An unreadable block of an unsupported version — a *different* reason. */
  const unsupportedVersionReview = (headSha: string) =>
    [
      "## Ally — Consolidated PR Review",
      "<!-- ally-verdict:2",
      '{ "head": "x" }',
      "-->",
      `Reviewed head: ${headSha}`,
    ].join("\n");

  /**
   * The last place array order was visible in output. Two in-scope unreadable
   * reviews tied at one second agree on {state, outcome} but not on
   * `block.reason`, and that string is the commit-status description and the
   * check-run summary — so the same input named a different cause on each run
   * (Ally, #1721 at 31532b48). Asserts the *property* (order-independence)
   * rather than a chosen string, so reversing the comparator's sense cannot
   * silently keep this green.
   */
  it("the unreadable cause is named deterministically", () => {
    const reasons = bothOrders(
      allyComment(unreadableReview(CURRENT_HEAD), TIE),
      allyComment(unsupportedVersionReview(CURRENT_HEAD), TIE),
    ).map((verdict) => {
      expect(verdict).toMatchObject({ state: "failure", outcome: "unreadable_verdict" });
      return verdict.reason;
    });

    expect(reasons[0]).toBe(reasons[1]);
    // Both causes are genuinely reachable from this input, so the assertion
    // above is not vacuously satisfied by one of them never being produced.
    expect(reasons[0]).toMatch(/not valid JSON|unsupported ally-verdict version/);
  });

  /**
   * The cross-head sort is not a verdict, but it is output. Both entries carry
   * a finding, so `failure/carried_finding` is stable either way — the head
   * named in the commit-status text was not (Ally, #1721 at 9fd4b499).
   */
  it("headsWithUndispositionedFinding: the carried head is named deterministically", () => {
    const named = bothOrders(
      allyComment(blockingReview(OLD_HEAD), TIE),
      allyComment(blockingReview(INTERMEDIATE_HEAD), TIE),
    ).map((verdict) => {
      expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
      return verdict.outcome === "carried_finding" ? verdict.carriedFromHeadSha : null;
    });

    expect(named[0]).toBe(named[1]);
  });
});

/**
 * A finding's identity is `(head, severity, index)`, so a review that MIRRORS
 * an earlier finding — re-stating it in its own counts — gives it a second,
 * independent identity at the mirroring head. Nothing in the block links the
 * two: extractAllyReportedFindingRefs mints refs from the counts alone. So a
 * ledger that retires only the original leaves the mirroring head carrying a
 * ref no verb ever names, and isFullyDispositioned carries the whole head.
 *
 * Reconstructed from Blockcast/trafficcontrol#1707 (BLO-34249): the ebae10f
 * review mirrored `prior:195e6e2 important 1` as its own Important 1, the
 * 78107bf4 review retired `195e6e2 important 1` and `ebae10f important 2`, and
 * ebae10f stayed red on the mirror it had no way to name.
 *
 * The fix is producer-side and needs no schema change — the consumer already
 * retires per (head, severity, index), so a second entry under the mirroring
 * head retires the mirror exactly. These cases pin that, in the structured
 * block, at `ally-verdict:1`.
 */
describe("mirrored findings retire under both identities (#1707)", () => {
  const RAISED = "195e6e2".padEnd(40, "0");
  const MIRRORING = "ebae10fe77bd".padEnd(40, "0");
  // A second mirroring head, spliced in only by the `mirroredAgain` knob, so a
  // chain can be longer than the two heads #1707 itself had.
  const MIRRORED_AGAIN = "c0ffee1".padEnd(40, "0");
  const DISPOSITIONING = "78107bf4".padEnd(40, "0");
  // Ally has not reviewed this one yet — the gap between reviews where a
  // carried finding is the only thing the gate has to go on.
  const UNATTESTED = "e".repeat(40);

  function verdictReview(
    headSha: string,
    findings: { critical?: number; important?: number },
    dispositions: { head: string; severity: string; index: number; verb: string }[],
  ): string {
    return [
      "## Ally — Consolidated PR Review",
      "",
      "<!-- ally-verdict:1",
      JSON.stringify({
        head: headSha,
        findings: { critical: 0, important: 0, suggestions: 0, ...findings },
        dispositions,
      }),
      "-->",
      "",
      `Reviewed head: ${headSha}`,
    ].join("\n");
  }

  const fixed = (headSha: string, index: number, severity = "important") => ({
    head: headSha.slice(0, 7),
    severity,
    index,
    verb: "fixed",
  });

  /**
   * The #1707 sequence, with whatever ledger the final review carried.
   *
   * `counts` fixes how many findings each of the first two reviews reports,
   * which is what decides whether the mirror's two ordinals coincide. The
   * default is #1707 itself: RAISED reports one Important, MIRRORING mirrors
   * it as its own Important 1 and adds a new Important 2.
   *
   * `mirroredAgain` splices a THIRD reporting head between MIRRORING and
   * DISPOSITIONING, so the chain is longer than the two heads #1707 had.
   * Default `0` omits it, leaving every pre-existing case a 2-head sequence.
   */
  function history(
    dispositions: ReturnType<typeof fixed>[],
    counts: {
      raised?: number;
      mirroring?: number;
      mirroringCritical?: number;
      mirroredAgain?: number;
    } = {},
  ) {
    const { raised = 1, mirroring = 2, mirroringCritical = 0, mirroredAgain = 0 } = counts;
    return [
      allyComment(verdictReview(RAISED, { important: raised }, []), "2026-09-10T10:00:00Z"),
      allyComment(
        verdictReview(MIRRORING, { important: mirroring, critical: mirroringCritical }, []),
        "2026-09-11T10:00:00Z",
      ),
      ...(mirroredAgain
        ? [
            allyComment(
              verdictReview(MIRRORED_AGAIN, { important: mirroredAgain }, []),
              "2026-09-11T22:00:00Z",
            ),
          ]
        : []),
      allyComment(verdictReview(DISPOSITIONING, {}, dispositions), "2026-09-12T10:00:00Z"),
    ];
  }

  it("negative control: retiring only the original leaves the mirroring head carried", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: UNATTESTED,
      reviewerBotLogin: ALLY_BOT_LOGIN,
      comments: history([fixed(RAISED, 1), fixed(MIRRORING, 2)]),
    });

    expect(verdict).toMatchObject({
      state: "failure",
      outcome: "carried_finding",
      carriedFromHeadSha: MIRRORING,
    });
  });

  it("clears once the mirror is also dispositioned under the mirroring head", () => {
    const verdict = evaluateCommentReviewGate({
      prAuthorLane: null,
      prAuthorLogin: null,
      headSha: UNATTESTED,
      reviewerBotLogin: ALLY_BOT_LOGIN,
      comments: history([fixed(RAISED, 1), fixed(MIRRORING, 2), fixed(MIRRORING, 1)]),
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
  });

  /**
   * #1707 is DEGENERATE for the rule's ordinal clause: the mirror is Important
   * 1 at both heads, so `fixed(MIRRORING, 1)` above is what a correct producer
   * emits AND what one that wrongly reuses the original's ordinal emits. The
   * pair above therefore pins the mechanism (two entries, one per identity)
   * but not the clause "recover the mirror's ordinal from the review that
   * minted it rather than reusing the original's".
   *
   * Diverging the two ordinals makes that clause testable: RAISED reports two
   * Importants and MIRRORING mirrors RAISED's SECOND as its own FIRST. The
   * direction matters — mirroring first-as-second would leave both ordinals
   * retired under either ledger, and would not discriminate.
   *
   * SCOPE: these controls fail by naming an index the head never reported, so
   * what they pin is "one distinct IN-RANGE index per resolved finding, per
   * head" — the most the consumer can enforce. A within-range mis-assignment
   * (mirror at important 2, ledger says important 1, a sibling at important 1)
   * is undetectable by construction: refs are minted from counts alone and
   * carry no content, so retirement is a set-cover over 1..N and any
   * permutation of in-range indices produces the same verdict. The ordinal
   * discipline above that is for ledger readability and for a consumer that
   * later attaches content — don't read a swapped-index case going green as
   * the consumer being broken.
   */
  describe("the mirror's index is its ordinal at its OWN head", () => {
    const diverged = (dispositions: ReturnType<typeof fixed>[]) =>
      history(dispositions, { raised: 2, mirroring: 1 });

    it("clears when the mirror is retired at the ordinal its own head gave it", () => {
      const verdict = evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: UNATTESTED,
        reviewerBotLogin: ALLY_BOT_LOGIN,
        comments: diverged([fixed(RAISED, 1), fixed(RAISED, 2), fixed(MIRRORING, 1)]),
      });

      expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
    });

    it("negative control: reusing the original's ordinal leaves the mirror carried", () => {
      const verdict = evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: UNATTESTED,
        reviewerBotLogin: ALLY_BOT_LOGIN,
        // `fixed(MIRRORING, 2)` names an index MIRRORING never reported, so the
        // mirror it actually carries — MIRRORING important 1 — stays unretired.
        comments: diverged([fixed(RAISED, 1), fixed(RAISED, 2), fixed(MIRRORING, 2)]),
      });

      expect(verdict).toMatchObject({
        state: "failure",
        outcome: "carried_finding",
        carriedFromHeadSha: MIRRORING,
      });
    });
  });

  /**
   * Ordinals are namespaced PER SEVERITY: `extractAllyReportedFindingRefs`
   * numbers `1..count` inside a per-severity loop, and `namesFinding` matches
   * on severity AND index. So a Critical ahead of the mirror does not shift
   * the mirror's Important ordinal — only another Important does.
   *
   * MIRRORING reports one new Critical plus the mirror as its own Important 1.
   * A producer reading the rule's divergence clause as "any earlier finding
   * shifts the ordinal" emits `important 2` and dangles.
   */
  describe("a higher-severity finding does not shift the mirror's ordinal", () => {
    const acrossSeverities = (dispositions: ReturnType<typeof fixed>[]) =>
      history(dispositions, { raised: 1, mirroring: 1, mirroringCritical: 1 });

    it("clears when the mirror keeps important 1 despite a Critical ahead of it", () => {
      const verdict = evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: UNATTESTED,
        reviewerBotLogin: ALLY_BOT_LOGIN,
        comments: acrossSeverities([
          fixed(RAISED, 1),
          fixed(MIRRORING, 1, "critical"),
          fixed(MIRRORING, 1),
        ]),
      });

      expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
    });

    it("negative control: counting the Critical against the Important ordinal dangles", () => {
      const verdict = evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: UNATTESTED,
        reviewerBotLogin: ALLY_BOT_LOGIN,
        // `fixed(MIRRORING, 2)` names an Important index MIRRORING never
        // reported — its Critical does not occupy the Important bucket.
        comments: acrossSeverities([
          fixed(RAISED, 1),
          fixed(MIRRORING, 1, "critical"),
          fixed(MIRRORING, 2),
        ]),
      });

      expect(verdict).toMatchObject({
        state: "failure",
        outcome: "carried_finding",
        carriedFromHeadSha: MIRRORING,
      });
    });

    // Retirement is per-(head, severity, index), not per-head: clearing the
    // Important mirror does not clear the head while its Critical dangles.
    it("negative control: one severity retired at a head does not clear the other", () => {
      const verdict = evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: UNATTESTED,
        reviewerBotLogin: ALLY_BOT_LOGIN,
        comments: acrossSeverities([fixed(RAISED, 1), fixed(MIRRORING, 1)]),
      });

      expect(verdict).toMatchObject({
        state: "failure",
        outcome: "carried_finding",
        carriedFromHeadSha: MIRRORING,
      });
    });
  });

  /**
   * A chain is the steady state: a finding survives every push until it is
   * fixed, and each surviving review re-states it. #1707 is only the shortest
   * such chain, so every case above is a 2-head sequence — and at two heads
   * "the intermediate link" does not exist to be got wrong.
   *
   * These extend it to H1 -> H2 -> H3 -> H4-disposes, which is what makes
   * the rule's "three, not two" clause testable. `headsWithUndispositionedFinding`
   * filters each attesting head through `isFullyDispositioned` independently,
   * so H2 is carried by its own unretired ref regardless of H1 and H3 being
   * clean — a consumer that treated a chain as endpoints-only, or let H3's
   * retirement cascade backwards, goes green here.
   *
   * BOTH controls are needed, and for different regressions. Skipping the
   * INTERMEDIATE head pins the consumer; skipping the NEWEST one pins the
   * FIXTURE. Neither of the other two cases requires `MIRRORED_AGAIN` to
   * exist at all — drop the `mirroredAgain` splice and the clearing case's
   * third ledger entry dangles harmlessly while the intermediate control
   * carries `MIRRORING` either way, so both stay green over a fixture that
   * has silently collapsed back to the 2-head sequence covered above. Only a
   * case asserting `MIRRORED_AGAIN` itself is carried reds on that.
   */
  describe("every link in a chain needs its own entry", () => {
    const chained = (dispositions: ReturnType<typeof fixed>[]) =>
      history(dispositions, { raised: 1, mirroring: 1, mirroredAgain: 1 });

    it("clears when all three reporting heads are retired", () => {
      const verdict = evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: UNATTESTED,
        reviewerBotLogin: ALLY_BOT_LOGIN,
        comments: chained([fixed(RAISED, 1), fixed(MIRRORING, 1), fixed(MIRRORED_AGAIN, 1)]),
      });

      expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
    });

    it("negative control: skipping the INTERMEDIATE head carries it alone", () => {
      const verdict = evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: UNATTESTED,
        reviewerBotLogin: ALLY_BOT_LOGIN,
        // Both ends of the chain retired, the middle link forgotten — the
        // shape a producer reaches by dispositioning "the original and the
        // mirror" when there were two mirrors.
        comments: chained([fixed(RAISED, 1), fixed(MIRRORED_AGAIN, 1)]),
      });

      expect(verdict).toMatchObject({
        state: "failure",
        outcome: "carried_finding",
        carriedFromHeadSha: MIRRORING,
      });
    });

    // The one case that makes the third head load-bearing: it is the only
    // assertion in the block that names MIRRORED_AGAIN as carried, so it is
    // the only one that reds if the `mirroredAgain` splice regresses.
    it("negative control: skipping the NEWEST mirror carries it", () => {
      const verdict = evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: UNATTESTED,
        reviewerBotLogin: ALLY_BOT_LOGIN,
        comments: chained([fixed(RAISED, 1), fixed(MIRRORING, 1)]),
      });

      expect(verdict).toMatchObject({
        state: "failure",
        outcome: "carried_finding",
        carriedFromHeadSha: MIRRORED_AGAIN,
      });
    });
  });

  /**
   * A re-grade is the mirror MOVING buckets, not gaining a sibling: MIRRORING
   * reports the finding as Critical and no Important at all. That is what the
   * rule's "`severity` varies per entry too" clause is about, and it is a
   * different shape from `acrossSeverities` above, where both severities
   * coexist at the mirroring head.
   */
  describe("a re-graded mirror is dispositioned under its NEW severity", () => {
    const regraded = (dispositions: ReturnType<typeof fixed>[]) =>
      history(dispositions, { raised: 1, mirroring: 0, mirroringCritical: 1 });

    it("clears when the mirror's entry carries the escalated severity", () => {
      const verdict = evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: UNATTESTED,
        reviewerBotLogin: ALLY_BOT_LOGIN,
        comments: regraded([fixed(RAISED, 1), fixed(MIRRORING, 1, "critical")]),
      });

      expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated" });
    });

    it("negative control: carrying the original's severity over names nothing", () => {
      const verdict = evaluateCommentReviewGate({
        prAuthorLane: null,
        prAuthorLogin: null,
        headSha: UNATTESTED,
        reviewerBotLogin: ALLY_BOT_LOGIN,
        // `important 1` is the identity it had at RAISED; MIRRORING never
        // reported an Important, so the entry dangles and the Critical stands.
        comments: regraded([fixed(RAISED, 1), fixed(MIRRORING, 1)]),
      });

      expect(verdict).toMatchObject({
        state: "failure",
        outcome: "carried_finding",
        carriedFromHeadSha: MIRRORING,
      });
    });
  });
});

describe("PEN-4431 — what may CREDIT a head", () => {
  // Board card 6ed159df ask (C). The row's stated worry is that the gate
  // trusts a review comment because of WHO WROTE IT, so a PR author holding
  // the reviewer identity could clear their own gate.
  //
  // Two separate properties are pinned here, because they have separate
  // mechanisms and separate failure modes:
  //
  //   1. IDENTITY. The author's own attestation never reaches a positive
  //      claim. This already held when the row was filed (BLO-34316's
  //      independence check) and was only incidentally covered; these cases
  //      make it a named, regression-proof property rather than a side effect
  //      of fixtures written for other reasons.
  //   2. SURFACE. A positive claim now additionally requires a review
  //      SUBMISSION. Posting an issue comment needs `issues: write`; posting a
  //      review needs `pull_requests: write`. The second is a strictly smaller
  //      set of principals, and it is the evidence class Done-when 1 names.
  //
  // What these do NOT claim, said plainly so no later reader reads more into
  // them: neither property makes the evidence unproducible by the PR author
  // while every agent seat holds the reviewer App credential. An author who
  // can comment as the reviewer can submit a review as the reviewer. That
  // residual closes by re-scoping the credential (ask (A)), not here, and
  // "P2b" below is its live witness — kept deliberately as a characterization
  // test so that re-scoping, when it lands, has something to flip.

  const selfAuthoredClean = (headSha: string) =>
    reviewBody(headSha, ["### Critical Issues (0)", "### Important Issues (0)", "No findings."]);

  it("does not clear the gate for an author-written comment copying the heading and the Reviewed head line", () => {
    // Done-when 2, literally: the author writes a body carrying both of the
    // two conditions they control — the `## Ally — Consolidated PR Review`
    // heading and a `Reviewed head:` line naming the real head — while holding
    // the reviewer identity. The only condition they do not control is being
    // someone else, and that is the one that decides it.
    const verdict = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      prAuthorLane: null,
      comments: [allyComment(selfAuthoredClean(CURRENT_HEAD), "2026-10-20T10:00:00Z")],
    });

    expect(verdict.outcome).not.toBe("clean");
    expect(verdict.outcome).toBe("not_evaluated");
    expect(verdict).toMatchObject({ authorIsReviewer: true });
  });

  it("still credits the identical body when an independent reviewer wrote it", () => {
    // The control that keeps the case above honest. Same body, same surface,
    // same head — only the author differs — so the test above cannot pass by
    // the gate having been switched off, or by the fixture failing to parse.
    const verdict = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      prAuthorLane: null,
      comments: [allyComment(selfAuthoredClean(CURRENT_HEAD), "2026-10-20T10:00:00Z")],
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "clean" });
  });

  it("does not credit a head whose only attestation is a plain issue comment", () => {
    // One variable against the control above: an independent author, the same
    // body, carried on the issue-comment surface.
    const verdict = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      prAuthorLane: null,
      comments: [allyIssueComment(selfAuthoredClean(CURRENT_HEAD), "2026-10-20T10:00:00Z")],
    });

    expect(verdict.outcome).not.toBe("clean");
    expect(verdict).toMatchObject({ state: "success", outcome: "not_evaluated", headAttested: true });
    // Not the identity marker: this head was refused for a SURFACE reason, and
    // the evidence probe reads `authorIsReviewer` as the identity claim.
    expect(verdict).not.toHaveProperty("authorIsReviewer");
    // Pinned against the census's own predicate, exactly as the other
    // `not_evaluated` reasons are. A new description that the census cannot
    // recognise does not fail anything — the audit just stops seeing that
    // population — so each reason has to be pinned as it is added.
    expect(admitsNothingEvaluated(verdict.reason)).toBe(true);
  });

  it("hears a deferral from EITHER surface, because a deferral can only lower the claim", () => {
    // The deliberate exception to the surface rule, and the one place where
    // applying it would fail OPEN.
    //
    // `deferred_finding` reads as positive against `carried_finding`, but
    // against `clean` it is a downgrade: it is the only thing that tells a
    // reader a residual was ACCEPTED rather than fixed, and the evidence probe
    // reads it as a veto on a clean vouch. Refuse to hear it on the
    // issue-comment surface and nothing vetoes — so a clean vouch lands on a
    // head whose review accepted a residual. Strictly more permissive than
    // before the change, which is the direction this module must not take.
    //
    // So the rule is not "positive routes need a review". It is "anything that
    // can only make the verdict LESS positive stays surface-blind", which is
    // the same discipline the blocking and carried branches already follow.
    const body = dispositioningReview(CURRENT_HEAD, OLD_HEAD, "tracked");

    for (const comment of [allyComment(body, "2026-10-20T10:00:00Z"), allyIssueComment(body, "2026-10-20T10:00:00Z")]) {
      expect(
        evaluateCommentReviewGate({
          headSha: CURRENT_HEAD,
          prAuthorLogin: DISTINCT_PR_AUTHOR,
          prAuthorLane: null,
          comments: [comment],
        }),
      ).toMatchObject({ state: "success", outcome: "deferred_finding" });
    }
  });

  it("hears a NEWER issue-comment deferral over an older clean review submission", () => {
    // The chronological twin of the case above, and the direction the surface
    // rank got wrong when it was introduced.
    //
    // A clean review submission lands at T1; an issue comment attesting the
    // SAME head lands at T2 carrying a `tracked` ledger line. The surface rank
    // makes the review the winner, and a `tracked` body counts 0 critical and
    // 0 important — so it is invisible to `hasActionablePrReviewFeedback` and
    // used to be dropped. The deferral was then read off the review's empty
    // ledger as 0 and the gate published `clean` over an accepted residual:
    // the BLO-36903 class, reached through a fail-OPEN this PR introduced.
    //
    // The ordering is the whole point — reverse the two timestamps and the
    // clean review legitimately wins, because a later clean attestation of the
    // same head means Ally re-examined that exact tree.
    const verdict = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      prAuthorLane: null,
      comments: [
        allyComment(cleanReview(CURRENT_HEAD), "2026-10-20T10:00:00Z"),
        allyIssueComment(dispositioningReview(CURRENT_HEAD, OLD_HEAD, "tracked"), "2026-10-20T11:00:00Z"),
      ],
    });

    expect(verdict.outcome).not.toBe("clean");
    expect(verdict).toMatchObject({ state: "success", outcome: "deferred_finding" });
  });

  it("still lets an OLDER issue-comment deferral lose to a later clean review of the same head", () => {
    // The control that keeps the case above from passing for the wrong reason.
    // Only the two timestamps are swapped. A later clean attestation of this
    // exact head disposes the residual, so `clean` is correct here — the
    // eligible set admits issue comments at least as new as the winner, and
    // this one is strictly older.
    const verdict = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      prAuthorLane: null,
      comments: [
        allyIssueComment(dispositioningReview(CURRENT_HEAD, OLD_HEAD, "tracked"), "2026-10-20T10:00:00Z"),
        allyComment(cleanReview(CURRENT_HEAD), "2026-10-20T11:00:00Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "success", outcome: "clean" });
  });

  it("keeps a carried red ahead of a newer issue-comment deferral", () => {
    // The promotion direction, pinned. Choosing the issue comment as `forHead`
    // must not let a `tracked` line outrank a finding carried from an earlier
    // head: off the review surface the deferral is HELD, and the carry-forward
    // ledger runs first.
    const verdict = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      prAuthorLane: null,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-10-20T09:00:00Z"),
        allyComment(cleanReview(CURRENT_HEAD), "2026-10-20T10:00:00Z"),
        allyIssueComment(dispositioningReview(CURRENT_HEAD, OLD_HEAD, "tracked"), "2026-10-20T11:00:00Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
  });

  it("refuses a ledger retirement written as an issue comment, and names that as the cause", () => {
    // The merge-facing one. A finding carried from an earlier head is a
    // `failure`; a ledger entry retiring it turns that red green. Restricting
    // the retiring direction to review submissions is what stops the
    // issue-comment write population from performing that flip.
    const raised = blockingReview(OLD_HEAD);
    const ledger = reviewBody(CURRENT_HEAD, [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} important 1** — fixed — re-checked against this head.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);

    const refused = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      prAuthorLane: null,
      comments: [allyComment(raised, "2026-10-20T09:00:00Z"), allyIssueComment(ledger, "2026-10-20T10:00:00Z")],
    });
    expect(refused).toMatchObject({ state: "failure", outcome: "carried_finding" });
    // The red has to name the refusal, not a missing attestation: an author
    // told "no comment attests the current head" posts another comment, which
    // is the routing loop the conditional tail exists to close.
    expect(refused.reason).toContain("its retirement was a comment, not a review.");
    // And it must not also list the finding as one nobody named — the entry
    // exists, it was refused.
    expect(refused.reason).not.toContain("No ledger entry names");
    expect(refused.reason.length).toBeLessThanOrEqual(140);
  });

  it("still credits the same retirement when it arrives as a review submission", () => {
    // The anti-deadlock control. BLO-29711 forbids a change that leaves an
    // agent PR permanently red, so the refusal above has to be about the
    // surface and nothing else: identical bodies, identical timestamps, one
    // axis changed.
    const raised = blockingReview(OLD_HEAD);
    const ledger = reviewBody(CURRENT_HEAD, [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} important 1** — fixed — re-checked against this head.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);

    const credited = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      prAuthorLane: null,
      comments: [allyComment(raised, "2026-10-20T09:00:00Z"), allyComment(ledger, "2026-10-20T10:00:00Z")],
    });
    expect(credited.state).toBe("success");
    expect(credited.outcome).not.toBe("carried_finding");
  });

  it("names submission order as the cause when a retirement predates the review it retires", () => {
    // PEN-5188. `timeMs` for a review is GitHub's `submitted_at`, which does
    // not order the same way reviews were created: a review drafted earlier
    // and submitted later lands with a timestamp AFTER one that already
    // retired its finding. Observed live on #3199 (`5727086521` created first,
    // submitted 09:09:40Z; `5727314727` created second, submitted 09:06:16Z).
    //
    // Same fixture shape as "does not let a ledger entry disposition a finding
    // raised after it" above, which pins the refusal itself; this pins what the
    // refusal SAYS. Only the two timestamps differ from the control below.
    const refused = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLane: null,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      comments: [
        allyComment(dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "fixed"), "2026-10-20T09:00:00Z"),
        allyComment(blockingReview(OLD_HEAD), "2026-10-20T10:00:00Z"),
      ],
    });

    // The refusal itself stands: the `>=` is load-bearing. A head can be
    // reviewed more than once, so "important 1" of a head is not one identity
    // over time, and crediting an entry written before the review it names
    // would retire a finding that did not exist when it was written.
    expect(refused).toMatchObject({ state: "failure", outcome: "carried_finding" });

    // What changes is the explanation. Before this tail the same input read
    // `No ledger entry names prior:aaaaaaa "important 1"; no comment attests
    // the current head.` — both halves true of the head and false about the
    // cause, which routes the author at a push and the reviewer at nothing.
    expect(refused.reason).toContain("its retirement predates the review it names.");
    expect(refused.reason).not.toContain("no comment attests the current head");
    expect(refused.reason).not.toContain("the only comment attesting it is the PR author's own");
    // And it must not tell Ally to write an entry it has already written: the
    // entry names this finding, it was refused on time alone.
    expect(refused.reason).not.toContain("No ledger entry names");
    expect(refused.reason.length).toBeLessThanOrEqual(140);
  });

  it("still credits the same retirement when it is submitted after the review it retires", () => {
    // The anti-deadlock control for the case above: identical bodies, the two
    // timestamps swapped and nothing else. Without this the test above would
    // pass just as well against a gate that refused the retirement always.
    const credited = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLane: null,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      comments: [
        allyComment(blockingReview(OLD_HEAD), "2026-10-20T10:00:00Z"),
        allyComment(dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "fixed"), "2026-10-20T11:00:00Z"),
      ],
    });

    expect(credited.state).toBe("success");
    expect(credited.outcome).not.toBe("carried_finding");
  });

  it("prefers a genuinely open finding over the ordering tail", () => {
    // The "every finding, not any" discipline the two sibling refusals already
    // follow. Head OLD raises two findings and the out-of-order ledger names
    // only the first, so the honest cause is the second, still-open one.
    // Naming the ordering refusal here would route the reader at a timestamp
    // when what is actually missing is an entry.
    const verdict = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLane: null,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      comments: [
        allyComment(dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "fixed"), "2026-10-20T09:00:00Z"),
        allyComment(blockingReviewWithFindings(OLD_HEAD, 2), "2026-10-20T10:00:00Z"),
      ],
    });

    expect(verdict).toMatchObject({ state: "failure", outcome: "carried_finding" });
    expect(verdict.reason).not.toContain("its retirement predates the review it names");
    // Finding 2 is the one nobody named and is still reported as such, while
    // finding 1 — which the out-of-order entry DOES name — is no longer listed
    // beside it. Before this change the list read `"important 1", "important
    // 2"`, telling Ally to rewrite an entry it had already written.
    expect(verdict.reason).toContain("important 2");
    expect(verdict.reason).not.toContain("important 1");
    expect(verdict.reason.length).toBeLessThanOrEqual(140);
  });

  it("keeps the RED direction surface-blind: an issue comment still raises and still carries", () => {
    // The fail-closed half, and the reason the issue-comment reader stays. A
    // finding is a finding wherever it is written. Narrowing this direction
    // too would be the fail-open the whole change exists to avoid, and it is
    // the mistake the narrowing is one line away from.
    const atHead = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      prAuthorLane: null,
      comments: [allyIssueComment(blockingReview(CURRENT_HEAD), "2026-10-20T10:00:00Z")],
    });
    expect(atHead).toMatchObject({ state: "failure", outcome: "blocking_finding" });

    const carried = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: DISTINCT_PR_AUTHOR,
      prAuthorLane: null,
      comments: [allyIssueComment(blockingReview(OLD_HEAD), "2026-10-20T09:00:00Z")],
    });
    expect(carried).toMatchObject({ state: "failure", outcome: "carried_finding" });
  });

  it("characterizes the residual that only re-scoping the credential closes", () => {
    // NOT an endorsement. On an Ally-authored PR the author holds the reviewer
    // App credential, so they can submit the retiring review themselves — and
    // a carried red goes green on their own say-so. This is the live state the
    // row describes, and the one thing in it that code here cannot fix:
    // requiring independence for a retirement makes an agent PR permanently
    // red once any finding is raised, because on such a PR nothing independent
    // ever writes a ledger (BLO-29711's anti-deadlock constraint).
    //
    // Pinned as a characterization test so that when ask (A) re-scopes the
    // agent credential, whoever does it has an assertion that fails and points
    // at this paragraph, instead of a silent behaviour nobody re-checks.
    const raised = blockingReview(OLD_HEAD);
    const selfRetiring = reviewBody(CURRENT_HEAD, [
      "### Prior Findings Dispositioned (1)",
      `- **prior:${OLD_HEAD.slice(0, 7)} important 1** — fixed — re-checked against this head.`,
      "### Critical Issues (0)",
      "### Important Issues (0)",
    ]);

    const withoutLedger = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      prAuthorLane: null,
      comments: [allyComment(raised, "2026-10-20T09:00:00Z")],
    });
    const withSelfLedger = evaluateCommentReviewGate({
      headSha: CURRENT_HEAD,
      prAuthorLogin: ALLY_BOT_LOGIN,
      prAuthorLane: null,
      comments: [allyComment(raised, "2026-10-20T09:00:00Z"), allyComment(selfRetiring, "2026-10-20T10:00:00Z")],
    });

    expect(withoutLedger.state).toBe("failure");
    expect(withSelfLedger.state).toBe("success");
    // The positive is still withheld, which is the part that IS closed: the
    // author flips the red, but never earns `clean`.
    expect(withSelfLedger.outcome).not.toBe("clean");
  });
});

describe("approvals dismissed by the stale-approval sweep (BLO-64489)", () => {
  const finding = allyComment(blockingReview(OLD_HEAD), "2026-08-04T20:09:19Z");
  const dismissed = (body: string) => ({
    ...allyComment(body, "2026-08-04T21:09:19Z"),
    sweepDismissed: true as const,
  });
  const evaluate = (headSha: string, ...comments: Parameters<typeof evaluateCommentReviewGate>[0]["comments"]) =>
    evaluateCommentReviewGate({ comments, headSha, prAuthorLogin: DISTINCT_PR_AUTHOR, prAuthorLane: null });

  it.each([
    ["a ledger retirement", dispositioningReview(INTERMEDIATE_HEAD, OLD_HEAD, "fixed")],
    ["a clean re-review of the finding's head", cleanReview(OLD_HEAD)],
  ])("still credits %s", (_name, body) => {
    expect(evaluate(CURRENT_HEAD, finding)).toMatchObject({ outcome: "carried_finding" });
    expect(evaluate(CURRENT_HEAD, finding, dismissed(body))).toMatchObject({ outcome: "not_evaluated" });
  });

  it("never attests the current head", () => {
    expect(evaluate(CURRENT_HEAD, dismissed(cleanReview(CURRENT_HEAD)))).toMatchObject({
      outcome: "not_evaluated",
    });
  });
});
