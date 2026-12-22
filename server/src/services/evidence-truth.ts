/**
 * GitHub truth probe for the evidence gate (BLO-32239; eng review 2026-09-06:
 * D5, D6, D11, D12).
 *
 *   workProducts ─► prRefsFromWorkProducts ─► ≤5 PrRef (webhook rows trusted for `merged`)
 *        │          (minus PRs whose recorded
 *        │           `owningIdentifiers` omit this issue)
 *        │                                      │
 *        │        per PR, concurrently, under one deadline:
 *        │          deploy:landed     = webhookMerged || getPullRequestGate().merged
 *        │          review:ally-clean = head := fetchHeadSha()          <- CURRENT head
 *        │                              surfaces := listReviewerSurfaces()
 *        │                              clean if either surface attests THAT head
 *        │                              by someone who is NOT the PR author,
 *        │                              clean and NEITHER surface blocks it
 *        ▼
 *   {detections, diagnostics, probeFailed}
 *
 * Two invariants carry the whole design:
 *
 * 1. DB-first (D11/D5). A pull request exists here only because Paperclip
 *    linked it — the webhook's `pull_request` work product, or a row an
 *    operator attached. A PR URL pasted into a comment is never a PR to this
 *    module, because that is precisely the string an agent can fabricate, and
 *    fabrication is what these two shapes exist to defeat. `merged` is trusted
 *    only from a webhook-stamped row; every other row is a reference whose
 *    facts GitHub must confirm.
 *
 *    Linked is necessary and not sufficient: attachment keys on the BROAD
 *    mention set, so a PR that cites a row once in prose is attached to it.
 *    Since the shapes below are an `every`, that made an unrelated PR a
 *    precondition for the citing row's `deploy:landed`. The narrow
 *    tier-ranked set the webhook already records on the row —
 *    `metadata.owningIdentifiers` — is what says the PR is this issue's, and
 *    `prRefsFromWorkProducts` drops the rows that disclaim it (PEN-6321).
 *
 * 2. `probeFailed` is not `!detected`. "GitHub says nobody reviewed this head"
 *    and "we could not ask GitHub" produce the same empty detections, and only
 *    the first is a fact about the work. The caller blocks on the first and
 *    never on the second — otherwise a GitHub outage becomes an estate-wide
 *    in_review freeze.
 *
 * The review verdict is judged by `evaluateCommentReviewGate`, the same
 * function the merge gate publishes from. Two parsers for one grammar is how
 * a PR ends up merge-gate-clean and evidence-gate-dirty at the same instant.
 */
import type { EvidenceShape } from "./evidence-shapes.js";
import { evaluateCommentReviewGate } from "./pr-comment-review-gate.js";
import {
  allyVerdictReviewerLane,
  countAllyDeferredPriorFindings,
  extractAllyReviewedHeadSha,
  hasActionablePrReviewFeedback,
} from "./ally-review-detection.js";
import {
  PULL_REQUEST_WORK_PRODUCT_SOURCE_TRUST_ACTOR_ID,
  recordedPullRequestOwners,
} from "./pull-request-work-products.js";
import { githubSameActorLogin, type ReviewerSurfaces } from "./github-app-auth.js";

export interface TruthWorkProduct {
  type: string;
  metadata: Record<string, unknown> | null;
  sourceTrust: { promotedByActorId?: string | null } | null;
}

export interface TruthProbeInput {
  workProducts: TruthWorkProduct[];
  /**
   * The identifier of the issue being evaluated (`PEN-6181`), used to drop
   * attached PRs that recorded an owning set this issue is not in (PEN-6321).
   *
   * Optional, and `null`/absent means "do not filter" — the caller could not
   * tell us which issue this is, so every attached row stays in. That is the
   * pre-PEN-6321 behaviour, and it is the safe direction here: the filter can
   * only REMOVE conjuncts from the `every` below, so failing to apply it
   * withholds a shape rather than manufacturing one.
   */
  owningIdentifier?: string | null;
}

export interface TruthProbeResult {
  detections: Partial<Record<EvidenceShape, boolean>>;
  diagnostics: string[];
  /** True when truth could not be established. NEVER means "not detected". */
  probeFailed: boolean;
  /**
   * True when the issue has no linked pull request at all. A THIRD state,
   * distinct from `probeFailed`: the probe worked perfectly and the honest
   * answer is "there is nothing to review".
   *
   * Kept off `probeFailed` deliberately. That field is how the rollout runbook
   * separates a GitHub outage from a real evidence gap; folding PR-less issues
   * into it makes the seven-day measurement unreadable in both directions, and
   * writes `suppressed:probe-failed` into an operator-visible verdict on an
   * issue where nothing failed.
   */
  noLinkedPullRequest: boolean;
  /**
   * True when pull requests ARE attached but every one of them recorded an
   * owning set this issue is not in, so the ownership filter emptied a
   * non-empty set (PEN-6321).
   *
   * A FIFTH state, and kept off `noLinkedPullRequest` because the two differ
   * on exactly the axis `prLessUnlabeledTruthDrop` turns on: SATISFIABILITY.
   * An issue with nothing attached is the doc-only population — there is no
   * code to open a PR for, the shape is unsatisfiable forever, and the drop
   * de-requires it. An issue whose attached PRs disclaim it is NOT that: its
   * assignee can satisfy the shape, by opening a PR that declares the row or
   * by getting the ownership recorded. Reporting it as `noLinkedPullRequest`
   * would hand it a drop reserved for work nobody can ever do, and retire a
   * shape that is merely unmet.
   *
   * So this field reaches the escalation suppressor and nothing else: the
   * shape stays in `missing`, the verdict stays `warn`, and the gap stays
   * measurable — the same posture `reviewerAuthoredPr` takes, for the same
   * reason. Found by @Cto reviewing the PEN-6321 fix, before it merged.
   */
  noOwningPullRequest: boolean;
  /**
   * True when the linked set's failure to produce `review:ally-clean` is
   * attributable ENTIRELY to the reviewer identity authoring the PR — the
   * App-authored population (PEN-4265).
   *
   * A FOURTH state, and distinct from both of the above for the same reason
   * they are distinct from each other: the probe worked, there IS a linked PR,
   * a comment DOES attest its head and reports nothing blocking, and the only
   * thing unestablished is the attestation's independence from the author.
   * Every agent-opened PR in this estate is authored by the shared GitHub App
   * and Ally reviews as that same App, so no agent behaviour can move it.
   *
   * Kept off `probeFailed`, `noLinkedPullRequest` and `noOwningPullRequest`
   * deliberately — each of the four writes a different
   * `unlabeled-truth-block-suppressed:<reason>` into an operator-visible
   * verdict, and the rollout runbook's seven-day measurement reads them
   * apart. Folding this one into any of them would report a GitHub outage, a
   * PR-less issue, or a disclaimed one, on an issue that is none of those.
   */
  reviewerAuthoredPr: boolean;
}

export type TruthProbe = (input: TruthProbeInput) => Promise<TruthProbeResult>;

/**
 * One linked pull request.
 *
 * Deliberately carries no head SHA. The webhook's `headSha` is a snapshot from
 * whenever that event fired, and judging a review against it is the exact
 * defect BLO-19118 / BLO-21489 are about: a review that was clean at an older
 * head says nothing about the code that would ship now. The head is always
 * re-fetched.
 */
export interface PrRef {
  repoFullName: string;
  prNumber: number;
  webhookMerged: boolean;
}

/**
 * The attached pull requests, split by whether they own the issue being
 * evaluated (PEN-6321).
 *
 * Returned as a pair rather than a filtered array so the exclusion is
 * REPORTABLE. The cap branch below already establishes the rule: a PR dropped
 * silently reads as a PR that was never attached, and the whole debugging
 * story for a withheld shape is "which PRs did the probe actually judge?".
 */
export interface LinkedPrRefs {
  /** The set the probe judges. */
  refs: PrRef[];
  /** Attached PRs excluded because they recorded an owning set this issue is not in. */
  notOwned: PrRef[];
}

/** Read at most this many linked PRs. Beyond it the probe fails rather than answering from a subset. */
export const MAX_LINKED_PRS = 5;
/** Whole-probe budget. The gate runs inside a PATCH; a slow GitHub must not hold the request open. */
export const PROBE_DEADLINE_MS = 8000;
/**
 * Per-call budget, so one wedged socket cannot consume the whole probe deadline.
 * Sized to leave HEADROOM under `PROBE_DEADLINE_MS`, not to tie it: the pinned
 * chain models less than the real one, because `AbortSignal.timeout(perCallMs)`
 * covers the `fetch` but not the `await getInstallationToken()` that precedes it
 * in each dep (`github-app-auth.ts`). That is a cached no-op on a warm token, so
 * the tie only lost on a cold one — but a deadline loss discards every PR's
 * result, not just the slow one, so the margin is worth more than the extra
 * 200ms of per-call patience.
 */
export const PER_CALL_TIMEOUT_MS = 1800;
/**
 * Longest serial call chain in `probeOne`: gate → head → surfaces → author.
 * PRs are probed in PARALLEL, so this chain — not the PR count — is what has to
 * fit inside `PROBE_DEADLINE_MS`. At 2500ms it did not (4 x 2500 = 10000 > 8000),
 * and the overflow landed exactly where it was least affordable: the author read
 * fires only on the would-be-`clean` route, so a full-length chain threw away the
 * detection it was one call from establishing. `evidence-truth.test.ts` pins the
 * relation STRICTLY, so a fifth call cannot cross it silently and the chain has
 * somewhere to give when a cold token lands outside the per-call signal.
 */
export const MAX_SERIAL_CALLS = 4;

/**
 * Does this work-product row claim to own the issue being evaluated?
 *
 * Work-product ATTACHMENT keys on the broad mention set — a PR that names a
 * row once in narrative prose is attached to it — while
 * `metadata.owningIdentifiers` records the NARROW tier-ranked set that
 * `resolveOwningPaperclipIdentifiers` actually resolved. Reading the former
 * and not the latter is what made an unrelated PR a conjunct in a citing
 * row's landing evidence (PEN-6321).
 *
 * Three-valued, and `null` means INCLUDE. `recordedPullRequestOwners` returns
 * `null` for "not recorded, or recorded in a shape this reader cannot parse",
 * and every consumer picks its own safe direction there — the same discipline
 * `pullRequestOwnsIssue` (`productivity-review.ts`) already applies to this
 * exact question. Ours is to keep the PR: excluding on an unreadable
 * recording would turn a fail-safe false negative into a fail-open false
 * positive, which is strictly worse. An EMPTY recorded array is authoritative
 * and excludes — the PR resolved an owning set and this issue is not in it.
 */
function rowOwnsIssue(metadata: Record<string, unknown>, owningIdentifier: string): boolean {
  const recorded = recordedPullRequestOwners(metadata["owningIdentifiers"]);
  if (recorded === null) return true;
  return recorded.includes(owningIdentifier);
}

export function prRefsFromWorkProducts(
  wps: TruthWorkProduct[],
  owningIdentifier?: string | null,
): LinkedPrRefs {
  const byKey = new Map<string, PrRef & { owned: boolean }>();
  for (const wp of wps) {
    if (wp.type !== "pull_request" || !wp.metadata) continue;
    const repo = wp.metadata["repoFullName"];
    const n = wp.metadata["prNumber"];
    if (typeof repo !== "string" || !repo.trim()) continue;
    if (typeof n !== "number" || !Number.isInteger(n)) continue;
    const trusted = wp.sourceTrust?.promotedByActorId === PULL_REQUEST_WORK_PRODUCT_SOURCE_TRUST_ACTOR_ID;
    const key = `${repo.toLowerCase()}#${n}`;
    const prev = byKey.get(key);
    byKey.set(key, {
      repoFullName: repo,
      prNumber: n,
      // OR across duplicates: one webhook row saying merged is enough, and an
      // untrusted row can never contribute the claim.
      webhookMerged: (prev?.webhookMerged ?? false) || (trusted && wp.metadata["merged"] === true),
      // OR across duplicates for the same reason, and in the same safe
      // direction as the `null` arm: one PR can have several rows, written at
      // different times from different events, and an older one may predate
      // the body line that named this issue. Any row claiming ownership keeps
      // the PR; it is excluded only when EVERY row for it recorded a readable
      // owning set omitting this issue.
      owned: (prev?.owned ?? false) || !owningIdentifier || rowOwnsIssue(wp.metadata, owningIdentifier),
    });
  }
  const refs: PrRef[] = [];
  const notOwned: PrRef[] = [];
  for (const { owned, ...ref } of byKey.values()) (owned ? refs : notOwned).push(ref);
  return { refs, notOwned };
}

export interface GithubTruthDeps {
  fetchHeadSha(ref: { repoFullName: string; prNumber: number; signal?: AbortSignal }): Promise<string | null>;
  listReviewerSurfaces(ref: {
    repoFullName: string;
    prNumber: number;
    signal?: AbortSignal;
  }): Promise<ReviewerSurfaces | { error: string }>;
  getPullRequestGate(ref: {
    repoFullName: string;
    prNumber: number;
    signal?: AbortSignal;
  }): Promise<{ state: "open" | "closed"; merged: boolean } | { error: string }>;
  fetchPrAuthorLogin(ref: {
    repoFullName: string;
    prNumber: number;
    signal?: AbortSignal;
  }): Promise<string | null>;
  /**
   * The git author email on one commit (BLO-43550). Keyed on a SHA rather than
   * a PR number: it answers which lane wrote the tree being judged, which the
   * PR-level author cannot, because every agent PR here carries the same shared
   * App login.
   */
  fetchCommitAuthorEmail(ref: {
    repoFullName: string;
    sha: string;
    signal?: AbortSignal;
  }): Promise<string | null>;
  reviewerBotLogin: string;
}

interface PerPr {
  merged: boolean;
  clean: boolean;
  failed: boolean;
  /**
   * This PR's at-head attestation exists and reports nothing blocking, and the
   * ONLY reason it is not `clean` is that its author shares the reviewer's
   * identity. Read off the typed `authorIsReviewer` marker on the comment
   * verdict, never inferred from `clean === false` — "not clean" has several
   * causes and only this one is unreachable by the assignee.
   */
  authorIsReviewer: boolean;
  diagnostics: string[];
}

async function probeOne(
  deps: GithubTruthDeps,
  ref: PrRef,
  perCallMs: number,
  probeSignal: AbortSignal,
): Promise<PerPr> {
  const tag = `${ref.repoFullName}#${ref.prNumber}`;
  const out: PerPr = {
    merged: false,
    clean: false,
    failed: false,
    authorIsReviewer: false,
    diagnostics: [],
  };
  const call = { repoFullName: ref.repoFullName, prNumber: ref.prNumber };
  // Two independent cancels: this call's own budget, and the whole-probe
  // deadline. Either one ends the read.
  const sig = (): AbortSignal => AbortSignal.any([probeSignal, AbortSignal.timeout(perCallMs)]);

  // The PR author, read AT MOST ONCE and shared by both surfaces.
  //
  // Both now need it — Surface 1 to let the merge gate's author rule decide
  // `clean`, Surface 2 to refuse a self-attested review object — and both want
  // it LAZILY, because `clean` is the only verdict either surface lets the
  // author change. Fetching up front would spend a call from this probe's
  // deliberately scarce budget on every PR to change at most one verdict, and
  // would let an unreadable `GET /pulls/{n}` turn a fully justified red into a
  // failed read.
  //
  // Memoized rather than fetched per surface, and that is what keeps
  // MAX_SERIAL_CALLS at 4: the would-be-clean route reads gate, head, surfaces,
  // author — and a second author fetch would silently break the pinned
  // relation to PROBE_DEADLINE_MS. The null result is cached too; a failed read
  // is an answer, and retrying it inside one probe just spends the deadline
  // twice for the same nothing.
  //
  // The FAILURE is reported here too, not at the call sites. Both surfaces ask
  // and the memo means they share one read, so a per-caller push emitted the
  // identical string twice for one cause — and the runbook reads these
  // aggregated, one line per cause (Ally review of #1966).
  let authorRead: { login: string | null } | undefined;
  const readPrAuthor = async (): Promise<string | null> => {
    if (authorRead === undefined) {
      authorRead = { login: await deps.fetchPrAuthorLogin({ ...call, signal: sig() }) };
      if (!authorRead.login) {
        // Fail CLOSED and say so: an unread author cannot establish
        // independence, so neither surface may vouch. That is the safe
        // direction for a probe whose premise is that it never fabricates a
        // pass.
        out.failed = true;
        out.diagnostics.push(`github-truth-probe-failed:pr_author:${tag}`);
      }
    }
    return authorRead.login;
  };

  try {
    if (ref.webhookMerged) {
      // The webhook is GitHub telling us directly; re-asking buys nothing and
      // spends a call from a budget the deadline makes scarce.
      out.merged = true;
    } else {
      const gate = await deps.getPullRequestGate({ ...call, signal: sig() });
      if ("error" in gate) {
        out.failed = true;
        out.diagnostics.push(`github-truth-probe-failed:pull_request:${tag}:${gate.error}`);
      } else {
        out.merged = gate.merged;
      }
    }

    const head = await deps.fetchHeadSha({ ...call, signal: sig() });
    if (!head) {
      out.failed = true;
      out.diagnostics.push(`github-truth-probe-failed:head_sha:${tag}`);
      return out;
    }
    const surfaces = await deps.listReviewerSurfaces({ ...call, signal: sig() });
    if ("error" in surfaces) {
      out.failed = true;
      out.diagnostics.push(`github-truth-probe-failed:surfaces:${tag}:${surfaces.error}`);
      return out;
    }

    const normalizedHead = head.trim().toLowerCase();

    // Surface 1: the review GRAMMAR — the consolidated-review body, wherever it
    // was filed — judged by the same function the merge gate publishes from,
    // over the same input, including its carried-finding rules.
    //
    // Author-blind FIRST, then read the author only for the outcomes the author
    // could still change — the same order, and the same reason, as the merge
    // gate's own publish path (`pr-comment-review-gate.ts`). `clean` is the one
    // outcome that consults the author, so fetching up front would spend a call
    // from this probe's deliberately scarce budget on every PR to change at most
    // one verdict, and would let an unreadable `GET /pulls/{n}` turn a fully
    // justified red into a failed read.
    const commentInput = {
      // BOTH surfaces, because the grammar is a property of the BODY and not of
      // the object carrying it. The merge gate builds this argument as
      // `[...issueComments, ...prReviews]` (`pr-comment-review-gate.ts`), and
      // Ally files most verdicts as formal review objects — so reading
      // `surfaces.comments` alone left the carried-finding rules computed over a
      // list that is EMPTY on exactly the PRs that have a finding to carry, and
      // a red the merge gate publishes could read `clean` here. Mirror the
      // gate's own row filter: `githubListPrReviewsWithTimestamps` drops any row
      // with no `submitted_at`, and DISMISSED ones except the stale-approval
      // sweep's own (carried-finding history), and keys `createdAt` off
      // `submitted_at`. Surface 2 below keeps reading `surfaces.reviews` separately — it
      // asks a question only it can (the bodyless CHANGES_REQUESTED veto, keyed
      // on review STATE rather than on grammar).
      // Each row is tagged with the surface it came off (PEN-4431). It is not
      // cosmetic here: the gate's CREDIT routes now require a review
      // submission, so an untagged or mistagged row would make this probe
      // vouch `clean` against a gate publishing something else — the exact
      // divergence the paragraph above exists to prevent. The two sources are
      // already separate at this point, so the tag is read off the source and
      // never inferred from the body.
      comments: [
        ...surfaces.comments.map((c) => ({
          authorLogin: c.login,
          body: c.body,
          createdAt: c.createdAt,
          surface: "issue_comment" as const,
        })),
        ...surfaces.reviews
          .filter(
            (r) =>
              ((r.state ?? "").trim().toUpperCase() !== "DISMISSED" || r.sweepDismissed) &&
              typeof r.submittedAt === "string",
          )
          .map((r) => ({
            authorLogin: r.login,
            body: r.body,
            createdAt: r.submittedAt as string,
            surface: "pull_request_review" as const,
            sweepDismissed: r.sweepDismissed,
          })),
      ],
      headSha: normalizedHead,
      reviewerBotLogin: deps.reviewerBotLogin,
    };
    // Both extra author facts the gate reads, resolved in ONE step.
    //
    // `prAuthorLane` is BLO-43550, mirroring the gate's own fetch with the gate's
    // own gate — a DECLARED `reviewer` in the corpus, not the verdict outcome —
    // so that while no producer emits one this costs zero extra calls here too.
    //
    // CONCURRENT, and that is load-bearing rather than tidy. Serialized this
    // would make the would-be-`clean` chain gate → head → surfaces → lane →
    // author, a FIFTH serial call, and `MAX_SERIAL_CALLS` is pinned STRICTLY
    // against `PROBE_DEADLINE_MS` at exactly the boundary (4 x 1800 = 7200 =
    // 8000 x 0.9). A fifth would have to buy itself room by cutting per-call
    // patience, and a deadline loss discards every PR's result rather than the
    // slow one. Run together they are one step and the pinned chain is unmoved.
    //
    // Deciding BOTH conditions off the author-blind verdict is safe because
    // `authorUnknown` is INVARIANT under the lane re-evaluation: it is carried
    // from `withheldPositive`, computed from the at-head attestation and
    // `prAuthorLogin` alone, which never consults the lane — the lane can only
    // add carried findings. So this reads the same author the serial form would
    // have, and the gate's serial form and this concurrent one issue the same
    // calls for the same corpus.
    const laneDeclared = commentInput.comments.some((c) => allyVerdictReviewerLane(c.body) !== null);
    let commentVerdict = evaluateCommentReviewGate({
      ...commentInput,
      prAuthorLogin: null,
      prAuthorLane: null,
    });
    // `authorUnknown` marks every outcome the author could still change. Gating
    // on `outcome` instead would miss the carried-finding route, and `clean` is
    // unreachable author-blind by construction.
    const authorUnknown = "authorUnknown" in commentVerdict && Boolean(commentVerdict.authorUnknown);
    if (laneDeclared || authorUnknown) {
      const [prAuthorLane, prAuthorLogin] = await Promise.all([
        laneDeclared
          ? deps.fetchCommitAuthorEmail({
              repoFullName: call.repoFullName,
              sha: normalizedHead,
              signal: sig(),
            })
          : Promise.resolve(null),
        authorUnknown ? readPrAuthor() : Promise.resolve(null),
      ]);
      // Fail CLOSED on an unread lane, the same discipline as `readPrAuthor` and
      // for the mirror-image reason. A null lane CREDITS the retirement, so
      // where the corpus declares one and we could not read it this surface
      // could vouch `clean` while the gate — reading the lane successfully —
      // publishes `failure`. Over-vouching is the one direction a probe whose
      // premise is that it never fabricates a pass must not take.
      //
      // RETURN, rather than only setting `failed` — which does not withhold the
      // vouch and so did not fail closed at all (Ally review of #2498). Nothing
      // downstream reads `failed`: `out.clean` below never consults it, the
      // aggregator treats `probeFailed` as suppressing the escalation branch and
      // not the `pass` path, and `evidence-gate` reads it as "could not ask" and
      // uses it to DEMOTE an unlabeled block to a warn. So on the one route
      // where the lane changes the verdict — a retirement this lane would refuse,
      // beside a formal review attesting this head without the `## Ally` heading
      // (the Surface-2-only population below) — an unread lane left this probe
      // vouching `clean` against a gate publishing `failure`, and softened the
      // unlabeled-block gate while it did so.
      //
      // Early return costs nothing: `PerPr` carries no redder-than-clean field,
      // so the re-evaluation below can only lower `out.clean`, which is already
      // false here. Same shape as the `head_sha` and `surfaces` returns above.
      if (laneDeclared && !prAuthorLane) {
        out.failed = true;
        out.diagnostics.push(`github-truth-probe-failed:commit_author_lane:${tag}`);
        return out;
      }
      commentVerdict = evaluateCommentReviewGate({ ...commentInput, prAuthorLogin, prAuthorLane });
      // A null `prAuthorLogin` leaves the verdict at the withheld positive, so
      // this surface cannot vouch; `readPrAuthor` has already set `failed`.
    }
    const commentClean = commentVerdict.state === "success" && commentVerdict.outcome === "clean";
    // The App-authored population (PEN-4265). Read off the verdict's typed
    // marker, which only the `githubSharesReviewerIdentity` branch sets, so
    // this cannot be confused with the `authorUnknown` sibling, which is
    // otherwise identical on the success shape — that one is a failed read and
    // already sets `out.failed` via `readPrAuthor`. The third field those two
    // share is deliberately not named here: a containment test keeps that
    // identifier inside `pr-comment-review-gate.ts`, so that no module which
    // decides a merge can read a marker that only says a comment EXISTS
    // (BLO-34316).
    //
    // THIS SURFACE ONLY. It is not yet `out.authorIsReviewer`: the formal
    // surface has its own two vetoes and they are not computed until below.
    // See the assignment beside `out.clean`.
    const commentAuthorIsReviewer =
      "authorIsReviewer" in commentVerdict && commentVerdict.authorIsReviewer === true;
    // `blocking_finding` and `carried_finding` — the two outcomes that make the
    // merge-visible gate red. `not_evaluated` is silence, not a verdict.
    const commentBlocking = commentVerdict.state === "failure";

    // Surface 2: a formal review object.
    //
    // DISMISSED is dropped in BOTH directions, matching the ruling this repo
    // already made for the other verdict-supplying read
    // (`githubListPrReviewsWithTimestamps`, github-app-auth.ts). Dismissal is
    // an authorized actor withdrawing a verdict from operation — by hand or
    // via `dismiss_stale_reviews` — and GitHub keeps the body while ceasing to
    // count it. Reading it here re-animates a retraction: a dismissed CLEAN
    // review would set `review:ally-clean` off an approval nobody stands
    // behind. `githubListReviewerSurfacesAtPr` keeps them because
    // `githubHasReviewerEvidenceForPr` asks the different question "did a
    // review happen" — a dismissed review still happened. This probe supplies
    // a verdict, so it asks the other question and filters here.
    const atHead = surfaces.reviews
      .filter((r) => (r.state ?? "").trim().toUpperCase() !== "DISMISSED")
      .filter((r) => (r.commitId ?? "").trim().toLowerCase() === normalizedHead)
      // No tiebreak for a null `submittedAt`, ON PURPOSE (BLO-34808 item 2,
      // closed as not-a-defect rather than left unexplained). Equal sort keys
      // would fall back to GitHub's unsorted response order — but the state is
      // unreachable: `PENDING` is the only unsubmitted review state and
      // `githubListReviewerSurfacesAtPr` already drops it, so every row here
      // carries a real timestamp. The ordering rule itself IS covered: the two
      // multi-review fixtures in `evidence-truth.test.ts` ("only the NEWEST
      // review at head decides", "a DISMISSED review does not veto a live clean
      // one") use distinct real `submittedAt` values. Adding a tiebreak would
      // be dead code with no failing mutation.
      //
      // The `typeof r.submittedAt === "string"` filter in the comment-surface
      // merge above is NOT a second opinion on that reachability, and the two
      // sites do not disagree: `ReviewerReview.submittedAt` is `string | null`
      // while the gate row's `createdAt` is `string | Date`, so that filter is
      // what makes the `as string` beside it honest — on top of mirroring the
      // production gate's own row filter. Reachability is argued here only.
      .sort((a, b) => (b.submittedAt ?? "").localeCompare(a.submittedAt ?? ""));
    const newest = atHead[0];
    const formalBlocking = newest !== undefined && hasActionablePrReviewFeedback(newest.body, newest.state);
    // CLEAN is keyed on the body attestation, NEVER on `commit_id` alone.
    // GitHub rewrites `commit_id` when the branch is updated, so a review of a
    // tree that no longer exists can start reporting the current head. This
    // repo already made that ruling for the other head-keyed read
    // (`pr-review-head-attestation.ts:259-264`), and it bites hardest here: a
    // false CLEAN is not a missed block, it flips the verdict to `pass` at the
    // shipped default, which is the fabrication the header at :20-24 makes this
    // module's premise. `Reviewed head:` is immutable and is emitted for
    // exactly this; `extractAllyReviewedHeadSha` fails closed on zero or
    // multiple attestations, so an unattested body can never vouch.
    //
    // Only CLEAN is narrowed, deliberately. The BLOCKING veto above still keys
    // on `commit_id`, because a `CHANGES_REQUESTED` review is blocking on its
    // STATE and may carry no body at all to attest with. Narrowing both would
    // drop it from `atHead`, clear `formalBlocking`, and let the other
    // surface's clean win — a false pass arriving through the veto instead of
    // through the detection. `evidence-truth.test.ts` pins that direction with
    // a bodyless CHANGES_REQUESTED against a clean comment.
    const formalAttestingReview =
      newest !== undefined && !formalBlocking && extractAllyReviewedHeadSha(newest.body) === normalizedHead
        ? newest
        : undefined;

    // ...and the attestation must be INDEPENDENT, by the same rule Surface 1
    // applies (BLO-34969). This is option 1 of the three that row put up, and
    // the choice is recorded here so a later reader does not restore the
    // author-blind line as a simplification.
    //
    // WHY, in one sentence: before this, which GitHub object carried a body
    // decided whether the self-attestation rule applied to it — Surface 1
    // refused an author-written `clean`, and Surface 2 read the identical body
    // off the identical row and published it anyway through the OR below.
    // Surface coverage was never the justification for that OR's clean half:
    // since the surface merge above, Surface 1 reads every row Surface 2 does,
    // so the OR had stopped being redundancy and become an override.
    //
    // WHY NOT option 2 (credit a distinct LANE via the head commit's git
    // author, which is per-lane where the GitHub login is not): it does not
    // close this. The git author says who wrote the CODE; a review is not a
    // commit, so nothing on GitHub says which lane wrote the REVIEW. Against
    // the shape this guard exists for — an implementing agent writing its own
    // consolidated-review body — a per-lane code-author test returns
    // "independent" and credits the fabrication. It is a discriminator for a
    // different question.
    //
    // KNOWN CONSEQUENCE, accepted and NOT hidden: the author IS the reviewer
    // identity on every agent-authored PR here, so `review:ally-clean` is now
    // unreachable on them by either surface. That shape is required
    // (`DEFAULT_UNLABELED_REQUIRED`), so state the move precisely: this change
    // moves no verdict to `block`, and it DOES move `pass` -> `warn` on
    // essentially that whole population. `evidence-gate.ts` sets `pass` only on
    // an empty `missing`, so the shape's absence lands at `block` and is then
    // demoted by `truthOnlyGap` to a `warn` carrying `truth-gap-warn-only`
    // (`evidence-gate.test.ts` pins that demotion). The ungated transition is
    // the safety property; the gate OUTPUT changes for the population, and
    // pretending otherwise is the kind of understatement this module's premise
    // is supposed to rule out.
    //
    // EXPECTED MEASUREMENT OUTCOME, so it is not left as someone else's
    // surprise: only `PAPERCLIP_EVIDENCE_UNLABELED_BLOCK=1` promotes that warn
    // back to a block, and the flag exists for a measured rollout — which will
    // now read `review:ally-clean` absent on ~100% of agent-authored PRs. So
    // the flag is UNFLIPPABLE for that population until the shape is
    // de-required for it, and that de-requiring is the flip's own work (this
    // module's precedent for an unsatisfiable shape is to drop it from
    // `required`, not to fabricate it). A detector that invents the pass is
    // exactly what would make that measurement lie about being safe to flip.
    let formalClean = false;
    // A `tracked` ledger entry does not block (it is a supported, accepted
    // residual), so hasActionablePrReviewFeedback lets a 0/0 body carrying one
    // through. The comment surface refuses it as `deferred_finding`; the formal
    // surface must refuse it by the same helper, or an App-authored PR, whose
    // artifact of record is a formal review, reads `review:ally-clean` for a
    // head with a live accepted residual (BLO-36903).
    //
    // NARROWED, not swapped (BLO-38032). `atHead` admits `newest` on
    // `commit_id`, which GitHub re-anchors FORWARD onto the new head on a
    // branch update (BLO-27234, n=128) — so a review of a tree that no longer
    // exists can read its ledger into this veto and kill a genuine clean that
    // this head's own reviewer published. The veto therefore drops on exactly
    // one condition: the body POSITIVELY attests a DIFFERENT head.
    //
    // An UNATTESTED body keeps vetoing, and that is the whole reason this is
    // `attested !== null &&` rather than the symmetric `=== normalizedHead`
    // that `formalClean` uses one line below. As a veto the fail direction is
    // inverted, so silence must not buy a pass — and the gap is reachable, not
    // theoretical: `countAllyDeferredPriorFindings` reads the RAW body while
    // `extractAllyReviewedHeadSha` reads the fence-stripped one, so an
    // unbalanced fence can blank the attestation while the ledger survives.
    // Requiring a positive match would publish `review:ally-clean` for a head
    // with a live accepted residual on exactly that shape — reintroducing
    // BLO-36903 through its own fix. Both arms are pinned by a failing
    // mutation in `evidence-truth.test.ts` (BLO-34263).
    //
    // Enforced ONLY as the cross-surface veto on `out.clean` below, and NOT as
    // an extra condition on the `formalAttestingReview` guard. Two reasons, in
    // order of weight:
    //
    //   1. The guard cannot replace the veto, because of the keying above — so
    //      a copy there would be an ADDITIONAL arm, not a relocation.
    //   2. Two arms would mask each other under mutation. `formalClean` feeds
    //      nothing but this veto, so with a copy on the guard, deleting the
    //      veto's `!formalDeferred` leaves every assertion green and vice
    //      versa. BLO-34263: a guard with no failing mutation is a comment, and
    //      an arm whose only sibling already covers every case is how a
    //      detector ends up with N-1 decorations.
    //
    // CORRECTION, and the cost is real rather than zero (Ally review of #2076,
    // head 0394d75b0): an earlier revision of this comment justified the single
    // copy with "the comment surface reads the PR author on this same path
    // regardless". That is FALSE on exactly the population `formalClean` exists
    // for. Surface 1 reaches `readPrAuthor` only via `authorUnknown`, which is
    // set only by `withheldPositive`, which needs `isAllyConsolidatedReviewComment`
    // -> `hasAllyConsolidatedReviewHeading`; `countAllyDeferredPriorFindings`
    // and `extractAllyReviewedHeadSha` need no heading. So on a body that
    // attests this head and carries a `tracked` entry but has NO `## Ally`
    // heading, Surface 1 returns `not_evaluated` with no `authorUnknown` and
    // never fetches, while this branch does. ACCEPTED COST, stated so it is not
    // rediscovered as a bug: one call from the scarce budget above, and on a
    // failed read a `github-truth-probe-failed:pr_author` diagnostic for a
    // cause that did not decide anything. `out.clean` is false either way, so
    // the direction is safe, and the population is confined to bodies that fail
    // Surface 1's grammar. Paying it buys the mutation coverage in (2).
    const formalDeferredAttestedHead = newest === undefined ? null : extractAllyReviewedHeadSha(newest.body);
    const formalDeferred =
      newest !== undefined &&
      countAllyDeferredPriorFindings(newest.body) > 0 &&
      !(formalDeferredAttestedHead !== null && formalDeferredAttestedHead !== normalizedHead);
    // `!commentBlocking` for two reasons. COST came first; CORRECTNESS is a
    // CONSEQUENCE of this clause rather than a motive for it, and only exists
    // because the clause does.
    //
    // COST: `formalClean` reaches `out.clean` only through a conjunction that
    // `commentBlocking` has already falsified — so once Surface 1 is red this
    // read cannot change a verdict, and can only LOSE one: an unreadable
    // `GET /pulls/{n}` would set `failed`, which `evidence-gate.ts` reads as
    // "could not ask" and uses to suppress the
    // `PAPERCLIP_EVIDENCE_UNLABELED_BLOCK` promotion — demoting a fully
    // justified block to a warn and blaming an unreadable probe for a red this
    // probe was holding in its hand (Ally review of #1966).
    //
    // CORRECTNESS (Ally review of #2143): this clause SUBSUMES the
    // `!commentBlocking` conjunct in `out.clean` below, which consequently has
    // no failing mutation and cannot be given one. `commentBlocking` implies
    // `formalClean` is false (its only assignment is inside this guard) AND
    // `commentClean` is false (that needs `state === "success"` on the same
    // `commentVerdict`, both read after its last assignment), so
    // `(commentClean || formalClean)` is already false and the conjunct below
    // cannot change the result for ANY input. Unlike `formalDeferred` above —
    // whose keying asymmetry leaves its veto reachable on bodies this guard
    // never sees — no input distinguishes it, so no replacement test is
    // possible.
    //
    // It is NOT thereby inert, and the relation is 2-of-2 rather than one arm
    // winning (Ally review of #2143 again, correcting an earlier revision of
    // this paragraph): relax THIS clause alone and the veto still falsifies
    // `out.clean`; delete the veto alone and this clause still keeps
    // `formalClean` false. Either one alone holds the invariant; losing BOTH
    // is a false `review:ally-clean` on a blocking head. So neither may be
    // removed on the ground that the other covers it — and relaxing this
    // clause to compute `formalClean` anyway (the tempting form is "cheap
    // enough, keep it for telemetry") still reintroduces the COST regression
    // above, veto or no veto. That is the consequence to weigh; a false clean
    // is NOT, and claiming it was made this prohibition rest on a premise a
    // reader could disprove in thirty seconds.
    //
    // Measured, not reasoned — re-runnable mutation ladder over
    // `evidence-truth.test.ts` + `evidence-gate.test.ts` (50 cases):
    //
    //   drop `&& !commentBlocking` here  -> 2 red, both REPORTED as a call
    //                                       count ("suppresses the Surface 2
    //                                       author read entirely" /
    //                                       "author-blind CARRIED finding").
    //                                       The `probeFailed`/diagnostic
    //                                       assertions in those same two cases
    //                                       also flip, but they sit after the
    //                                       `authorCalls` one and `expect`
    //                                       throws on first failure, so the
    //                                       COST regression is MEASURED AND
    //                                       NOT PRINTED (Ally review of #2143;
    //                                       confirmed by neutralizing the
    //                                       `authorCalls` asserts, which turns
    //                                       both reds into `probeFailed`
    //                                       true-vs-false). Read "2 red, call
    //                                       counts" as the runner's output,
    //                                       NOT as the full cost. No verdict
    //                                       moves.
    //   drop `!commentBlocking` below    -> 50/50 GREEN. No failing mutation.
    //   drop BOTH                        -> the same 2, PLUS "a blocking
    //                                       verdict on either surface beats a
    //                                       clean one on the other"
    //                                       going red on a detected
    //                                       `review:ally-clean`. That third
    //                                       failure is the false clean.
    //
    // That reach asymmetry is also why reason (2) above refuses a guard copy
    // of `!formalDeferred` while this clause IS a guard copy of the veto
    // below: the same two-arms question, answered oppositely because the arms
    // differ in reach. A `formalDeferred` copy would be a strictly narrower
    // arm that could only mask the wider one; these two are coextensive, so
    // each is a real backstop for the other's mutation — and this one
    // additionally buys the COST saving above, which is its actual motive.
    //
    // The route this is REACHABLE on is `blocking_finding`, which stays
    // author-blind on purpose ("a finding is a finding whoever wrote it",
    // `pr-comment-review-gate.ts`): Surface 1 never reads the author there, so
    // this read is a genuine extra call against a deliberately scarce budget.
    // NOT the `authorUnknown`-CARRYING `carried_finding` sub-shape, which that
    // review named. `authorUnknown` rides that route only through
    // `withheldPositive`, which is assigned only inside `if (forHead)` — i.e.
    // only when a comment passing `isAllyConsolidatedReviewComment` attests
    // this head. There, Surface 1 has already read and `readPrAuthor`'s memo
    // makes this one free with its `failed` already set, so reverting this
    // clause is green on that sub-shape and a guard written against it would
    // measure nothing.
    //
    // The OTHER carried sub-shape DOES reach here, so the exclusion above is
    // not a universal (Ally review of #2143): an at-head body that attests but
    // fails the `## Ally` grammar leaves `withheldPositive` null, so the carry
    // returns author-blind exactly like `blocking_finding` while still being
    // `commentBlocking`. So do not delete this clause as redundant with
    // Surface 1, and do not re-justify it from the authorUnknown-carrying
    // route. `evidence-truth.test.ts` pins both reachable routes, and its "a
    // formal Ally review whose body lacks the consolidated heading is still
    // clean" case is the control in the OTHER direction: `commentBlocking` is
    // false there and Surface 2's read is the only thing that can set
    // `review:ally-clean`, so widening this guard turns it red. NOT the "read
    // at most once even when both surfaces ask" case, which this comment named
    // until the Ally review of #2143 — its one assertion is a call COUNT, and
    // the memo means Surface 1 has already spent the single call, so it holds
    // with this clause present, reverted, OR widened to `if (false)`. It pins
    // the memo, not this clause. The memoized carried sub-shape two paragraphs
    // up has no test and should not get one: by the argument above it would
    // measure nothing.
    if (formalAttestingReview !== undefined && !commentBlocking) {
      const prAuthorLogin = await readPrAuthor();
      // An unread author leaves this false: it cannot establish independence,
      // and `readPrAuthor` has already set `failed` and reported it.
      if (prAuthorLogin) {
        formalClean = !githubSameActorLogin(formalAttestingReview.login, prAuthorLogin);
      }
    }

    // The OR is REDUNDANCY, in both halves, and no longer an override.
    // Surface 1 reads every row Surface 2 does (the only exception is a review
    // with `submittedAt: null`, which GitHub does not produce for a submitted
    // review), but the two ask different questions of them: Surface 1 applies
    // the full review GRAMMAR — the consolidated-review heading, the
    // carried-finding ledger — while Surface 2 asks only whether an
    // independent review object attests this head.
    //
    // WHAT `formalClean` STILL BUYS, stated as the reachable population rather
    // than the intuitive one: an **Ally App** review at this head whose body
    // carries a `Reviewed head:` attestation but FAILS Surface 1's grammar —
    // no `## Ally` consolidated-review heading — on a PR someone else opened.
    // Surface 1 returns `not_evaluated` there (`isAllyConsolidatedReviewComment`
    // requires the heading), so Surface 2 is the only surface that can vouch,
    // and deleting `formalClean` rather than gating it would take that with it.
    //
    // NOT "a human reviewer", which is what this comment used to say and is
    // UNREACHABLE in production (Ally review of #1966): the wiring is
    // `githubListReviewerSurfacesAtPr` (`issues.ts`), and every row it returns
    // has already passed `githubReviewerIdentityMatches(login, botLogin)`
    // (`github-app-auth.ts`) — so `surfaces.reviews[*].login` is ALWAYS the
    // configured reviewer App, never a human and never even the bare user
    // seat. A distinct-human reviewer is a property of the injected dep only.
    //
    // A BLOCKING verdict is not silence, and it wins outright over the other
    // surface's clean. Without that veto a duplicate or concurrent review lets
    // this shape read `review:ally-clean` at the same head the merge gate is
    // publishing red from — the two-verdicts-for-one-grammar divergence this
    // module exists to avoid, arriving through the OR instead of a parser.
    // The VETO keeps its independent justification either way: `formalBlocking`
    // reads `newest.state`, so a bodyless CHANGES_REQUESTED is reachable only
    // through Surface 2.
    //
    // A deferral gets the same veto, for the same reason: it is the more
    // conservative reading, and without it a clean comment beside a formal
    // review that accepts a residual (or the mirror) still reads
    // `review:ally-clean` for a head with a live accepted residual (BLO-36903).
    const commentDeferred = commentVerdict.outcome === "deferred_finding";
    // Assigned HERE, not where the marker is read, and carrying the formal
    // surface's two vetoes — found by Ally's review of #2810, and it was a
    // fail-open.
    //
    // The field has to mean "identity is the ONLY reason this is not clean",
    // because the aggregator consumes it as `r.clean || r.authorIsReviewer`.
    // `!clean` is NOT the right conjunct to lean on: it is exactly the state a
    // veto produces. `out.clean` is false for four independent reasons, and
    // only two of them are visible to the comment verdict —
    //   - `commentBlocking` / a carried finding: excluded already, since those
    //     branches return before the marker is ever set;
    //   - `commentDeferred`: excluded in the gate, which now withholds the
    //     marker when the attesting body carries a residual;
    //   - `formalBlocking` / `formalDeferred`: INVISIBLE to the comment verdict,
    //     and vetoed here.
    //
    // Without this, a self-attested at-head comment beside a formal review that
    // blocks (or accepts a residual) yielded `clean: false, authorIsReviewer:
    // true`, so the gate suppressed its escalation and the diagnostic claimed
    // "only independence is missing" about a head carrying an actionable
    // finding. Behind the flag today, so no live verdict moved — but it is
    // precisely the fail-open the arm's own premise rules out.
    out.authorIsReviewer = commentAuthorIsReviewer && !formalBlocking && !formalDeferred;
    out.clean =
      // The `!commentBlocking` conjunct below is DEAD since the
      // `!commentBlocking` guard above subsumed it, and it cannot be given a
      // failing mutation — see the CORRECTNESS paragraph there. It is dormant
      // ENFORCEMENT, not scaffolding: it is what makes relaxing that guard
      // survivable, exactly as that guard is what makes this conjunct's
      // deletability survivable. Do not read its deletability as license to
      // drop either one.
      !commentBlocking &&
      !formalBlocking &&
      !commentDeferred &&
      !formalDeferred &&
      (commentClean || formalClean);
  } catch {
    // A throw is an inability to ask, which is exactly `probeFailed` — never
    // let it escape and turn one bad socket into a failed PATCH.
    out.failed = true;
    out.diagnostics.push(`github-truth-probe-failed:exception:${tag}`);
  }
  return out;
}

export function buildGithubTruthProbe(
  deps: GithubTruthDeps,
  timing: { deadlineMs?: number; perCallMs?: number } = {},
): TruthProbe {
  const deadlineMs = timing.deadlineMs ?? PROBE_DEADLINE_MS;
  const perCallMs = timing.perCallMs ?? PER_CALL_TIMEOUT_MS;

  return async ({ workProducts, owningIdentifier }) => {
    const { refs: all, notOwned } = prRefsFromWorkProducts(workProducts, owningIdentifier);
    // Named, never silent: an excluded PR is indistinguishable from one that
    // was never attached, and this is the only record of why a shape the
    // operator can see two PRs for was judged against one (PEN-6321).
    const ownershipDiagnostics = notOwned.length === 0
      ? []
      : [
        `linked-prs-not-owning-issue:${owningIdentifier}:${notOwned
          .map((r) => `${r.repoFullName}#${r.prNumber}`)
          .join(",")}`,
      ];
    // Not a failure: plenty of issues legitimately have no PR. The evaluator
    // records the shapes as missing and, unlabeled, only warns.
    //
    // TWO different states reach this branch, and they are reported apart
    // because a downstream consumer turns on the difference (PEN-6321).
    //
    //   - Nothing was attached at all. The doc-only / refactor population:
    //     there is no code to open a PR for, so the shape is unsatisfiable
    //     forever. `noLinkedPullRequest`, unchanged — and `prLessUnlabeled-
    //     TruthDrop` de-requires the shape for it, which is what that drop is
    //     for.
    //   - PRs ARE attached and every one recorded an owning set this issue is
    //     not in. `noOwningPullRequest`. The assignee CAN satisfy the shape
    //     here, so it must NOT take that drop: it only suppresses the
    //     escalation, leaving the shape in `missing` and the verdict at
    //     `warn`.
    //
    // Neither can CREDIT a shape — `detections` is empty on both paths, so
    // this branch can only ever withhold.
    if (all.length === 0)
      return {
        detections: {},
        diagnostics: [
          ...ownershipDiagnostics,
          notOwned.length === 0 ? "no-linked-pull-request" : "no-owning-pull-request",
        ],
        probeFailed: false,
        noLinkedPullRequest: notOwned.length === 0,
        noOwningPullRequest: notOwned.length > 0,
        reviewerAuthoredPr: false,
      };

    const diagnostics: string[] = [...ownershipDiagnostics];
    let probeFailed = false;
    const sorted = [...all].sort((a, b) => b.prNumber - a.prNumber);
    const refs = sorted.slice(0, MAX_LINKED_PRS);
    const capped = sorted.length > MAX_LINKED_PRS;
    if (capped) {
      // A skipped PR could be the unmerged or unreviewed one, so a capped read
      // cannot honestly claim the set landed clean. Name what was dropped —
      // silent truncation reads as full coverage.
      probeFailed = true;
      diagnostics.push(
        `too-many-linked-prs:${sorted.length}:skipped=${sorted
          .slice(MAX_LINKED_PRS)
          .map((r) => `${r.repoFullName}#${r.prNumber}`)
          .join(",")}`,
      );
    }

    const abort = new AbortController();
    const work = Promise.all(refs.map((r) => probeOne(deps, r, perCallMs, abort.signal)));
    // probeOne never rejects, but keep the guard so a future edit that lets one
    // through cannot become an unhandled rejection after the deadline wins.
    work.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"deadline">((res) => {
      timer = setTimeout(() => res("deadline"), deadlineMs);
    });
    const result = await Promise.race([work, deadline]).finally(() => {
      if (timer) clearTimeout(timer);
      // Returning is not finishing: without this, every read still in flight
      // keeps its socket and its share of the request's GitHub budget for up to
      // its own per-call timeout, after the PATCH has already answered. A no-op
      // when `work` won, since every call has settled by then.
      abort.abort();
    });
    if (result === "deadline") {
      return {
        detections: {},
        diagnostics: [...diagnostics, "truth-probe-deadline"],
        probeFailed: true,
        noLinkedPullRequest: false,
        noOwningPullRequest: false,
        reviewerAuthoredPr: false,
      };
    }

    for (const r of result) {
      diagnostics.push(...r.diagnostics);
      if (r.failed) probeFailed = true;
    }
    const detections: Partial<Record<EvidenceShape, boolean>> = {};
    // Every linked PR must satisfy the shape. One unmerged PR means the work
    // is not fully landed, and the issue should not read as though it were.
    //
    // Withheld entirely on a capped read, for the reason the cap guard states:
    // the top 5 landing clean says nothing about the PR that was never read.
    // `probeFailed` alone does not cover this — it suppresses the escalation
    // branch, not the `pass` path, so an empty `missing` still passes. Narrow to
    // the cap on purpose: an individual `probeOne` failure is already safe,
    // since its result stays `merged: false, clean: false` and fails `every`.
    if (!capped) {
      if (result.every((r) => r.merged)) detections["deploy:landed"] = true;
      if (result.every((r) => r.clean)) detections["review:ally-clean"] = true;
    }
    // The shape is absent for the identity reason ONLY IF that is the reason
    // for the WHOLE linked set. `every` here mirrors the `every` that decides
    // `clean` just above, and for the same reason: one PR with a real gap --
    // a blocking finding, or no attestation at all -- is actionable by the
    // assignee, so the set is not the unreachable population and must not be
    // suppressed. `some` is what makes it a positive claim rather than one
    // vacuously true of a set that is simply clean.
    //
    // Withheld on a capped read, exactly as the detections above are: a PR we
    // never read could be the one carrying the real gap, so the top 5 being
    // identity-blocked says nothing about the set.
    const reviewerAuthoredPr =
      !capped &&
      detections["review:ally-clean"] !== true &&
      result.every((r) => r.clean || r.authorIsReviewer) &&
      result.some((r) => r.authorIsReviewer);
    return {
      detections,
      diagnostics,
      probeFailed,
      noLinkedPullRequest: false,
      noOwningPullRequest: false,
      reviewerAuthoredPr,
    };
  };
}
