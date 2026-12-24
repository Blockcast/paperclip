/**
 * Open-PR review-state reconciler (BLO-30259).
 *
 * Fills `pull_request_review_state` so the review-request ageing digest producer
 * can be a pure DB read. All GitHub I/O happens here, on this module's own
 * interval — never inside the digest's per-company advisory lock.
 *
 * ## Where the per-PR facts come from (BLO-64503)
 *
 * The GraphQL enumeration carries the pending-request count, the request events
 * and the gate status, so a sweep costs no per-PR REST call. Measured
 * 2026-12-23 on 95 open `Blockcast/onprem-k8s` PRs under the App token:
 * `reviewRequests.totalCount` equalled users + teams from
 * `GET /pulls/{n}/requested_reviewers` on all 95 (79 team requests). The team
 * itself reads `null`, so only presence and the request time are stored.
 *
 * ## Readability is recorded, never defaulted
 *
 * Each probe stores whether it answered. A failed probe writes
 * `requestsReadable: false` and a reason — it must never fall back to `[]`,
 * because downstream that is indistinguishable from "nobody is requested" and
 * renders as a clean queue. The pruning pass has the same discipline: rows are
 * only deleted after an enumeration that completed, so a half-read repo cannot
 * delete live rows.
 */

import { and, eq, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueWorkProducts, pullRequestReviewState } from "@paperclipai/db";
import {
  getInstallationTokenResult,
  ghGraphQlListPullRequests,
  ghGraphQlPullRequestReviews,
  type GraphQlPullRequestPage,
  type GraphQlPullRequestReviewState,
} from "./github-app-auth.js";
import { isAllyReviewIdentity } from "./pr-review-request-ageing.js";
import { loadConfig } from "../config.js";
import {
  emptyGateRedriveResult,
  mergeSweepCounters,
  redriveStaleCommentReviewGates,
  type GateRedriveCandidate,
  type GateRedriveResult,
} from "./pr-comment-review-gate-redrive.js";
import { logger as defaultLogger } from "../middleware/logger.js";

/** Pages of 100 open PRs per repo. 10 pages = 1000 PRs, well past any real repo. */
const MAX_OPEN_PR_PAGES = 10;

/** GitHub's per-page maximum, matching the `per_page=100` the REST pager sent. */
const OPEN_PR_PAGE_SIZE = 100;
/** A PR whose review state could not be read with the enumeration. */
const UNREADABLE_REVIEW_STATE: GraphQlPullRequestReviewState = {
  pendingRequestCount: null,
  requestEvents: null,
  statusCreatedAt: undefined,
};
/** Review pages read per PR. */
const MAX_REVIEW_PAGES = 10;

/**
 * PRs probed per repo per sweep.
 *
 * Each costs one GraphQL call for its reviews, so this bounds the budget. Truncation is
 * always reported by {@link reconcileRepoReviewState} and always suppresses the
 * prune — a truncated enumeration is not evidence that the unseen PRs closed.
 */
export const DEFAULT_MAX_PULL_REQUESTS_PER_REPO = 400;

export type ReviewStateTarget = { companyId: string; repoFullName: string };

type OpenPullRequest = {
  number: number;
  title: string | null;
  url: string | null;
  authorLogin: string | null;
  createdAt: string;
  isDraft: boolean;
  /**
   * Head sha, free from the list payload. Optional on purpose: a missing one
   * must NOT count as malformed, because malformed suppresses the prune and a
   * field only the gate re-drive reads has no business doing that.
   */
  headSha: string | null;
  reviewState: GraphQlPullRequestReviewState;
};

/**
 * One pass's reconcile tallies.
 *
 * Merged field-by-field by {@link mergeSweepCounters}, so it is bound by the
 * same load-bearing invariant stated on {@link GateRedriveResult}: every
 * `number` here is ADDITIVE across repos and every `boolean` is "happened in at
 * least one repo this tick". A field added here that breaks it (a ratio, an
 * echoed-back ceiling, an epoch timestamp, an AND-shaped flag) is summed or
 * OR'd into nonsense with no type error and no test failure. Every field below
 * obeys it. Add fields that obey it, or change the merge first.
 *
 * @see GateRedriveResult for the full statement of the invariant.
 */
export type ReviewStateReconcileResult = {
  enumerated: number;
  written: number;
  pruned: number;
  unreadable: number;
  /** True when the open-PR enumeration hit a cap — prune suppressed. */
  truncated: boolean;
  /** Unparseable list entries. Non-zero also suppresses the prune. */
  malformed: number;
  /** Stale comment-review gates re-driven this pass (BLO-39871). */
  gateRedrive: GateRedriveResult;
};

type Logger = { info: (o: unknown, m?: string) => void; warn: (o: unknown, m?: string) => void };

/**
 * Repos to poll, per company.
 *
 * **Not** `selectReconcilerTargets` from `pr-reconciler-sweep.ts`. That derives
 * targets from `issue_pull_requests`, which only ever holds **merged** PRs — so a
 * repo whose PRs are all still open is invisible to it, which is structurally
 * circular for an open-PR digest.
 *
 * `issue_work_products` is the right source instead: the GitHub webhook writes a
 * `pull_request` work product on `opened`, so an open PR appears there
 * immediately, and the row already carries `companyId`. That last part is why
 * this is preferred over the alternative `pr-reconciler-sweep.ts:57-58` names in
 * its own docblock — enumerating GitHub App installation repos returns repos with
 * no company attribution at all, and the digest is delivered per company.
 */
export async function selectReviewStateTargets(db: Db): Promise<ReviewStateTarget[]> {
  const rows = await db
    .selectDistinct({
      companyId: issueWorkProducts.companyId,
      repoFullName: sql<string>`${issueWorkProducts.metadata} ->> 'repoFullName'`,
    })
    .from(issueWorkProducts)
    .where(
      and(
        eq(issueWorkProducts.type, "pull_request"),
        sql`${issueWorkProducts.metadata} ->> 'repoFullName' IS NOT NULL`,
      ),
    );
  return rows
    .filter((row): row is ReviewStateTarget => typeof row.repoFullName === "string" && row.repoFullName.length > 0)
    .map((row) => ({ companyId: row.companyId, repoFullName: row.repoFullName }));
}

/**
 * Open PRs for a repo. Returns `null` on any unreadable page rather than a short
 * list — a partial enumeration that looked complete would prune live rows.
 */
export async function listOpenPullRequests(input: {
  repoFullName: string;
  token: string;
  maxPullRequests: number;
  logger?: Logger;
}): Promise<{ pullRequests: OpenPullRequest[]; truncated: boolean; malformed: number } | null> {
  const log = input.logger ?? defaultLogger;
  const pullRequests: OpenPullRequest[] = [];
  // A skipped entry makes the enumeration INCOMPLETE, not merely lossy. Counted
  // rather than ignored because the prune treats "absent from the open set" as
  // "closed" — silently dropping an unparseable entry would delete a live row.
  let malformed = 0;
  let cursor: string | null = null;

  // PEN-6341 item 2: cursor pagination replaces `&page=N`. The two caps are
  // unchanged and still independent — `MAX_OPEN_PR_PAGES` bounds the walk, and
  // `maxPullRequests` can stop it PART WAY THROUGH a page, which is why this
  // loop lives here rather than inside the shared reader.
  try {
    for (let page = 1; page <= MAX_OPEN_PR_PAGES; page += 1) {
      const query = {
        token: input.token,
        repoFullName: input.repoFullName,
        states: ["OPEN" as const],
        first: OPEN_PR_PAGE_SIZE,
        cursor,
      };
      const fullQuery = {
        ...query,
        reviewStateStatusContext: loadConfig().prCommentReviewGateStatusContext.trim(),
      };
      let result: GraphQlPullRequestPage = await ghGraphQlListPullRequests(fullQuery);
      // The review-state fields can fail or time out the whole query. Retry once
      // for a one-off; if that fails too, read the page without them, so the
      // sweep still runs and its PRs are stored as unreadable.
      if (!result.ok) {
        result = await ghGraphQlListPullRequests(fullQuery);
        if (!result.ok) {
          log.warn(
            { repoFullName: input.repoFullName, reason: result.reason, errorTypes: result.errorTypes },
            "pr-review-state: review-state fields failed; reading the page without them",
          );
          result = await ghGraphQlListPullRequests(query);
        }
      }
      // An unreadable page is not an empty one. Treating it as one would report
      // a complete enumeration of zero open PRs and prune the entire repo.
      if (!result.ok) return null;
      // Nodes the shared reader could not give a number to. Folded into this
      // module's own counter rather than dropped, for the reason above.
      malformed += result.malformed;

      for (const pr of result.pullRequests) {
        // `createdAt` is this module's own additional requirement — the row is
        // written with `new Date(pr.createdAt)` and ages from it.
        if (pr.createdAt === null) {
          malformed += 1;
          continue;
        }
        pullRequests.push({
          number: pr.number,
          title: pr.title,
          url: pr.url,
          // `[bot]` re-attached by the shared reader, so this column keeps the
          // spelling REST wrote. GraphQL returns the BARE slug for an App
          // actor, and this value is PERSISTED and compared downstream.
          authorLogin: pr.authorLogin,
          createdAt: pr.createdAt,
          isDraft: pr.isDraft,
          headSha: pr.headRefOid,
          reviewState: pr.reviewState ?? UNREADABLE_REVIEW_STATE,
        });
        if (pullRequests.length >= input.maxPullRequests) {
          return { pullRequests, truncated: true, malformed };
        }
      }

      if (!result.hasNextPage) return { pullRequests, truncated: false, malformed };
      // A further page we cannot address is an enumeration we cannot complete,
      // never a complete one — same refusal as an unreadable page.
      if (result.endCursor === null) return null;
      cursor = result.endCursor;
    }
    // Every page of the cap consumed with more still to come.
    return { pullRequests, truncated: true, malformed };
  } catch {
    // `ghGraphQlListPullRequests` documents a never-throws contract; kept so
    // that any breach of it still fails closed into "unreadable" rather than
    // propagating into a sweep whose next act is a prune.
    return null;
  }
}

/**
 * Submitted reviews, with `state` preserved.
 *
 * Deliberately not `githubListPrReviewsWithTimestamps` from `github-app-auth.ts`:
 * that helper drops `state`, and the ageing module needs it to tell an
 * `APPROVED`/`CHANGES_REQUESTED`/`COMMENTED` review (a human engaged) from a
 * `PENDING` draft or a `DISMISSED` one (nobody did).
 */
export async function fetchPullRequestReviews(input: {
  repoFullName: string;
  prNumber: number;
  token: string;
}): Promise<Array<{ authorLogin: string | null; submittedAt: string; state: string }> | null> {
  // PEN-6341 item 2: GraphQL, through the reader shared with the two
  // `github-app-auth.ts` consumers of this route. `null` still means
  // "unreadable" and is carried through as `reviewsReadable: false` rather
  // than coerced to `[]`, which this module refuses everywhere else.
  const result = await ghGraphQlPullRequestReviews({
    token: input.token,
    repoFullName: input.repoFullName,
    prNumber: input.prNumber,
    maxPages: MAX_REVIEW_PAGES,
  });
  if (!result.ok) return null;

  const reviews: Array<{ authorLogin: string | null; submittedAt: string; state: string }> = [];
  for (const review of result.reviews) {
    // No `submittedAt` means an unsubmitted PENDING draft review. Skipping it
    // is correct rather than lossy -- it is not a review anyone has given.
    if (review.submittedAt === null) continue;
    reviews.push({
      authorLogin: review.login,
      submittedAt: review.submittedAt,
      state: review.state,
    });
  }
  return reviews;
}

/**
 * Time of the oldest still-standing review request, or `null` (the caller then
 * ages from PR creation).
 *
 * Oldest, not newest: stacking a second request must not reset the age. A
 * removal cancels every standing request with its login: a reviewer is pending at
 * most once. Team requests carry no login, so team removals pair with them
 * positionally.
 *
 * A submitted review answers its author's request without emitting a removal
 * event, so it clears that request here. Ally reviews do not: they must not move
 * this clock (see `pr-review-request-ageing.ts`).
 *
 * `events` is only the newest window on a long history. A removal whose request
 * fell outside it is dropped if it has a login. Without one (a team) it can cancel
 * a different loginless request.
 */
function oldestStandingRequestAt(
  events: GraphQlPullRequestReviewState["requestEvents"],
  reviews: Array<{ authorLogin: string | null; submittedAt: string }> | null,
): string | null {
  if (events === null) return null;
  const answers = (reviews ?? [])
    .filter((review) => !isAllyReviewIdentity(review.authorLogin))
    .map((review) => ({ createdAt: review.submittedAt, answeredBy: review.authorLogin }));
  let standing: Array<{ createdAt: string; reviewerLogin: string | null }> = [];
  for (const step of [...events, ...answers].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    if ("answeredBy" in step) {
      standing = standing.filter((request) => request.reviewerLogin === null || request.reviewerLogin !== step.answeredBy);
    } else if (!step.removed) {
      standing.push(step);
    } else if (step.reviewerLogin !== null) {
      standing = standing.filter((request) => request.reviewerLogin !== step.reviewerLogin);
    } else {
      const cancelled = standing.findIndex((request) => request.reviewerLogin === null);
      if (cancelled >= 0) standing.splice(cancelled, 1);
    }
  }
  return standing[0]?.createdAt ?? null;
}

/** Probe and persist one repo's open-PR review state. */
export async function reconcileRepoReviewState(
  db: Db,
  input: {
    companyId: string;
    repoFullName: string;
    token: string;
    now?: Date;
    maxPullRequests?: number;
    logger?: Logger;
  },
): Promise<ReviewStateReconcileResult> {
  const now = input.now ?? new Date();
  const log = input.logger ?? defaultLogger;
  const maxPullRequests = input.maxPullRequests ?? DEFAULT_MAX_PULL_REQUESTS_PER_REPO;

  const listed = await listOpenPullRequests({
    repoFullName: input.repoFullName,
    token: input.token,
    maxPullRequests,
    logger: log,
  });
  if (!listed) {
    throw new Error(`open-PR enumeration failed for ${input.repoFullName}`);
  }

  let written = 0;
  let unreadable = 0;
  const observedNumbers: number[] = [];
  const gateCandidates: GateRedriveCandidate[] = [];

  for (const pr of listed.pullRequests) {
    observedNumbers.push(pr.number);

    const { pendingRequestCount, requestEvents, statusCreatedAt } = pr.reviewState;
    const reviews = await fetchPullRequestReviews({
      repoFullName: input.repoFullName,
      prNumber: pr.number,
      token: input.token,
    });

    const requestedAt = oldestStandingRequestAt(requestEvents, reviews);

    const reasons: string[] = [];
    if (pendingRequestCount === null) reasons.push("review request read failed");
    if (reviews === null) reasons.push("reviews probe failed");
    if (reasons.length > 0) unreadable += 1;

    const values = {
      companyId: input.companyId,
      repoFullName: input.repoFullName,
      prNumber: pr.number,
      prCreatedAt: new Date(pr.createdAt),
      authorLogin: pr.authorLogin,
      title: pr.title,
      url: pr.url,
      isDraft: pr.isDraft,
      requestsReadable: pendingRequestCount !== null,
      pendingReviewRequests: Array.from({ length: pendingRequestCount ?? 0 }, () => ({ requestedAt })),
      reviewsReadable: reviews !== null,
      reviews: (reviews ?? []).map((review) => ({
        authorLogin: review.authorLogin,
        submittedAt: review.submittedAt,
        state: review.state,
      })),
      unreadableReason: reasons.length > 0 ? reasons.join("; ") : null,
      observedAt: now,
      updatedAt: now,
    };

    await db
      .insert(pullRequestReviewState)
      .values(values)
      .onConflictDoUpdate({
        target: [
          pullRequestReviewState.companyId,
          pullRequestReviewState.repoFullName,
          pullRequestReviewState.prNumber,
        ],
        set: {
          prCreatedAt: values.prCreatedAt,
          authorLogin: values.authorLogin,
          title: values.title,
          url: values.url,
          isDraft: values.isDraft,
          requestsReadable: values.requestsReadable,
          pendingReviewRequests: values.pendingReviewRequests,
          reviewsReadable: values.reviewsReadable,
          reviews: values.reviews,
          unreadableReason: values.unreadableReason,
          observedAt: values.observedAt,
          updatedAt: values.updatedAt,
        },
      });
    written += 1;

    // The gate re-drive rides on this enumeration rather than repeating it: the
    // open-PR list and the per-PR reviews are the expensive calls, and both are
    // already paid for here. `reviews === null` is carried through as
    // `reviewsReadable: false` rather than `[]`, for the same reason this module
    // refuses that coercion everywhere else.
    gateCandidates.push({
      prNumber: pr.number,
      headSha: pr.headSha,
      prUrl: pr.url,
      statusCreatedAt,
      reviewsReadable: reviews !== null,
      reviews: (reviews ?? []).map((review) => ({
        authorLogin: review.authorLogin,
        submittedAt: review.submittedAt,
      })),
    });
  }
  // Prune only behind an enumeration known to be COMPLETE. Two things break
  // that, and both must suppress it:
  //
  //   - `truncated` — the budget or page cap stopped us early. The PRs we did
  //     not reach have not closed; we simply did not look.
  //   - `malformed` — an entry we could not parse. It is still an open PR, it
  //     just is not in `observedNumbers`, so pruning would read it as closed and
  //     delete a live row.
  //
  // Both are the same mistake in different clothing: treating "absent from what
  // I managed to read" as "absent from GitHub".
  let pruned = 0;
  const enumerationComplete = !listed.truncated && listed.malformed === 0;
  if (enumerationComplete) {
    const scope = and(
      eq(pullRequestReviewState.companyId, input.companyId),
      eq(pullRequestReviewState.repoFullName, input.repoFullName),
    );
    const deleted = await db
      .delete(pullRequestReviewState)
      .where(
        observedNumbers.length > 0
          ? and(scope, notInArray(pullRequestReviewState.prNumber, observedNumbers))
          : scope,
      )
      .returning({ id: pullRequestReviewState.id });
    pruned = deleted.length;
  } else {
    log.warn(
      {
        repoFullName: input.repoFullName,
        maxPullRequests,
        truncated: listed.truncated,
        malformedEntries: listed.malformed,
      },
      "pr-review-state: open-PR enumeration incomplete; prune skipped for this repo",
    );
  }

  // Independent of the prune, and deliberately after it: a truncated
  // enumeration is a reason not to DELETE rows, not a reason to leave a stale
  // red standing on the PRs we did read.
  const gateRedrive = await redriveStaleCommentReviewGates({
    db,
    repoFullName: input.repoFullName,
    candidates: gateCandidates,
    logger: log,
  });

  return {
    enumerated: listed.pullRequests.length,
    written,
    pruned,
    unreadable,
    truncated: listed.truncated,
    malformed: listed.malformed,
    gateRedrive,
  };
}

export type ReviewStateSweepResult = {
  targets: number;
  ok: number;
  failed: number;
  totals: ReviewStateReconcileResult;
};

/** One reconciler pass across every discovered (company, repo) pair. */
export async function prReviewStateReconcilerTick(
  db: Db,
  input: { now?: Date; maxPullRequests?: number; logger?: Logger } = {},
): Promise<ReviewStateSweepResult> {
  const log = input.logger ?? defaultLogger;
  const totals: ReviewStateReconcileResult = {
    enumerated: 0,
    written: 0,
    pruned: 0,
    unreadable: 0,
    truncated: false,
    malformed: 0,
    gateRedrive: emptyGateRedriveResult(),
  };

  const tokenResult = await getInstallationTokenResult();
  if (!tokenResult.ok) {
    log.warn(
      { reason: tokenResult.reason },
      "pr-review-state: no installation token; skipping sweep (review state will age, not silently empty)",
    );
    return { targets: 0, ok: 0, failed: 0, totals };
  }

  const targets = await selectReviewStateTargets(db);
  let ok = 0;
  let failed = 0;

  for (const target of targets) {
    try {
      const result = await reconcileRepoReviewState(db, {
        companyId: target.companyId,
        repoFullName: target.repoFullName,
        token: tokenResult.token,
        now: input.now,
        maxPullRequests: input.maxPullRequests,
        logger: log,
      });
      // Keys-driven for the WHOLE result, nested `gateRedrive` included. The
      // six fields this used to accumulate by hand carried the same defect as
      // the nested one: `totals` is initialised with every field zeroed above,
      // so any field added to `ReviewStateReconcileResult` and forgotten here
      // compiles clean and reports zero fleet-wide. Specialising the helper to
      // the nested type closed half the class and left this half open.
      mergeSweepCounters(totals, result);
      ok += 1;
    } catch (err) {
      failed += 1;
      log.warn({ err, ...target }, "pr-review-state: repo reconcile failed (isolated)");
    }
  }

  log.info({ targets: targets.length, ok, failed, ...totals }, "pr-review-state: sweep complete");
  return { targets: targets.length, ok, failed, totals };
}

export type ReviewStateScheduler = {
  setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (handle: ReturnType<typeof setInterval>) => void;
};

const defaultScheduler: ReviewStateScheduler = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle),
};

/** Worker-tier singleton, same skeleton as `startHumanGatedDigestSweep`. */
export function startPrReviewStateReconciler(
  db: Db,
  intervalMs: number,
  options: { maxPullRequests?: number } = {},
  scheduler: ReviewStateScheduler = defaultScheduler,
): () => void {
  let inFlight: Promise<void> | null = null;
  const runTick = () => {
    if (inFlight) return;
    inFlight = prReviewStateReconcilerTick(db, options)
      .then(() => undefined)
      .catch((err) => {
        defaultLogger.error({ err }, "pr-review-state reconciler sweep failed");
      })
      .finally(() => {
        inFlight = null;
      });
  };

  runTick();
  const timer = scheduler.setInterval(runTick, intervalMs);
  return () => scheduler.clearInterval(timer);
}
