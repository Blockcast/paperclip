/**
 * Reconciler tests for the open-PR review-state poller (BLO-30259).
 *
 * These cover the two behaviours where a bug is silent and destructive rather
 * than merely wrong:
 *
 *  1. **Readability is never defaulted.** A failed probe must persist
 *     `requestsReadable: false`, not an empty array. `[]` is indistinguishable
 *     downstream from "GitHub says nobody is requested", and the digest would
 *     then render a queue of unanswered requests as a clean section — the false
 *     all-clear this whole issue exists to refuse.
 *  2. **A truncated enumeration must not prune.** Rows are deleted for PRs no
 *     longer in the open set; if a partial read were allowed to drive that, the
 *     unseen PRs would be deleted as though they had closed, silently shrinking
 *     the digest population.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const ghFetchMock = vi.fn();
vi.mock("../services/github-fetch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/github-fetch.js")>()),
  ghFetch: (...args: unknown[]) => ghFetchMock(...args),
  gitHubApiBase: () => "https://api.github.com",
}));

// Spread the real module and override only the token: the tick refuses to sweep
// without one, and that is its first statement. Everything else in here stays
// real so the mock cannot drift into asserting against a stub of itself.
vi.mock("../services/github-app-auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/github-app-auth.js")>();
  return { ...actual, getInstallationTokenResult: async () => ({ ok: true, token: "t" }) };
});

const { and, eq } = await import("drizzle-orm");
const { companies, createDb, pullRequestReviewState } = await import("@paperclipai/db");
const { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } = await import(
  "./helpers/embedded-postgres.js"
);
const { reconcileRepoReviewState, listOpenPullRequests, selectReviewStateTargets, prReviewStateReconcilerTick } =
  await import("../services/pr-review-state-reconciler.js");

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres PR review-state reconciler tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const REPO = "Blockcast/onprem-k8s";
const NOW = new Date("2026-08-25T12:00:00.000Z");

function jsonResponse(body: unknown, ok = true) {
  return { ok, status: ok ? 200 : 502, json: async () => body };
}

/**
 * PEN-6341 item 2: the reviews pager is GraphQL now, so it arrives as a POST to
 * `/graphql` carrying its PR number in the variables rather than in the path,
 * and is told apart from any other document by the query text. The rows these
 * handlers return stay REST-shaped for legibility and are translated here --
 * including GitHub's bare-slug rule for a Bot actor, which is what the reader
 * under test has to put back.
 */
function isReviewsQuery(init?: unknown): boolean {
  const body = (init as { body?: unknown } | undefined)?.body;
  return typeof body === "string" && body.includes("reviews(first:");
}

function graphQlVariables(init?: unknown): Record<string, unknown> {
  const body = (init as { body?: unknown } | undefined)?.body;
  if (typeof body !== "string") return {};
  try {
    return (JSON.parse(body) as { variables?: Record<string, unknown> }).variables ?? {};
  } catch {
    return {};
  }
}

/**
 * PEN-6341 item 2: the open-PR enumeration is GraphQL now too, so it arrives as
 * a POST to `/graphql` and pages by CURSOR rather than by `&page=N`. Told apart
 * from the reviews document by its own field name.
 */
function isPullRequestsQuery(init?: unknown): boolean {
  const body = (init as { body?: unknown } | undefined)?.body;
  return typeof body === "string" && body.includes("pullRequests(");
}

/**
 * Rows stay REST-shaped for legibility and are translated here -- including
 * GitHub's bare-slug rule for a Bot actor, which is exactly what the reader
 * under test has to put back. A fixture emitting `allyblockcast[bot]` directly
 * would make the assertion a tautology about itself rather than a test of the
 * re-attachment.
 */
function graphQlPullRequestsEnvelope(
  rows: unknown[],
  hasNextPage: boolean,
  endCursor: string | null,
  handlers: GithubHandlers = {},
): unknown {
  return {
    data: {
      repository: {
        pullRequests: {
          pageInfo: { hasNextPage, endCursor },
          nodes: rows.map((row) => {
            const r = row as {
              number?: unknown;
              title?: unknown;
              html_url?: unknown;
              draft?: unknown;
              created_at?: unknown;
              user?: { login?: string | null } | null;
              head?: { sha?: string | null } | null;
            };
            const login = r.user?.login ?? null;
            const isBot = typeof login === "string" && login.endsWith("[bot]");
            const prNumber = Number(r.number);
            const requests = handlers.requests?.(prNumber);
            const events = handlers.timeline?.(prNumber) as
              | Array<{ event: string; created_at: string; login?: string }>
              | null
              | undefined;
            const statusAt = handlers.statusAt?.(prNumber);
            return {
              reviewRequests: requests === null ? null : { totalCount: requests ?? 0 },
              timelineItems:
                events === null
                  ? null
                  : {
                      nodes: (events ?? []).map((event) => ({
                        __typename:
                          event.event === "review_request_removed" ? "ReviewRequestRemovedEvent" : "ReviewRequestedEvent",
                        createdAt: event.created_at,
                        requestedReviewer: !event.login
                          ? null
                          : event.login.endsWith("[bot]")
                            ? { login: event.login.slice(0, -"[bot]".length), __typename: "Bot" }
                            : { login: event.login, __typename: "User" },
                      })),
                    },
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: handlers.statusOid?.(prNumber) ?? r.head?.sha ?? null,
                      status: statusAt ? { context: { createdAt: statusAt } } : null,
                    },
                  },
                ],
              },
              number: r.number ?? null,
              title: r.title ?? null,
              url: r.html_url ?? null,
              isDraft: r.draft === true,
              createdAt: r.created_at ?? null,
              state: "OPEN",
              mergedAt: null,
              headRefName: null,
              headRefOid: r.head?.sha ?? null,
              headRepositoryOwner: { login: "Blockcast" },
              mergeCommit: null,
              author:
                typeof login === "string"
                  ? { login: isBot ? login.slice(0, -"[bot]".length) : login, __typename: isBot ? "Bot" : "User" }
                  : null,
            };
          }),
        },
      },
    },
  };
}

function graphQlReviewsEnvelope(rows: unknown[]): unknown {
  return {
    data: {
      repository: {
        pullRequest: {
          reviews: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: rows.map((row) => {
              const r = row as {
                user?: { login?: string | null } | null;
                state?: string | null;
                submitted_at?: string | null;
              };
              const login = r.user?.login ?? null;
              const isBot = typeof login === "string" && login.endsWith("[bot]");
              return {
                state: r.state ?? null,
                body: "",
                submittedAt: r.submitted_at ?? null,
                author:
                  typeof login === "string"
                    ? { login: isBot ? login.slice(0, -"[bot]".length) : login, __typename: isBot ? "Bot" : "User" }
                    : null,
                commit: null,
              };
            }),
          },
        },
      },
    },
  };
}

type GithubHandlers = {
  openPrPages?: unknown[][];
  /** Pending-request count; `null` = unreadable. */
  requests?: (prNumber: number) => number | null;
  reviews?: (prNumber: number) => unknown;
  timeline?: (prNumber: number) => unknown;
  statusAt?: (prNumber: number) => string | null;
  /** The commit the status hangs off, when it is not the head. */
  statusOid?: (prNumber: number) => string;
  /** Fail this many enumerations that ask for the review-state fields. */
  reviewStateErrors?: number;
};

/** Route a mocked GitHub call. Everything the sweep reads is GraphQL. */
function routeGithub(handlers: GithubHandlers) {
  let reviewStateFailures = handlers.reviewStateErrors ?? 0;
  ghFetchMock.mockImplementation(async (url: string, init?: unknown) => {
    if (url.endsWith("/graphql") && isReviewsQuery(init)) {
      const number = Number(graphQlVariables(init).number ?? 0);
      const result = handlers.reviews?.(number);
      return result === null ? jsonResponse(null, false) : jsonResponse(graphQlReviewsEnvelope((result as unknown[]) ?? []));
    }
    // Open-PR enumeration. Cursor-paged: the reader sends `cursor: null` for
    // the first page and whatever `endCursor` it was handed thereafter, so the
    // page INDEX is carried in the cursor rather than in a query parameter.
    if (url.endsWith("/graphql") && isPullRequestsQuery(init)) {
      const rawCursor = graphQlVariables(init).cursor;
      const index = typeof rawCursor === "string" ? Number(rawCursor) : 0;
      const pages = handlers.openPrPages ?? [[]];
      const body = pages[index];
      if (body === undefined) return jsonResponse(graphQlPullRequestsEnvelope([], false, null));
      if (body === null) return jsonResponse(null, false);
      if (reviewStateFailures > 0 && graphQlVariables(init).withReviewState === true) {
        reviewStateFailures -= 1;
        return jsonResponse({ data: null, errors: [{ type: "FORBIDDEN" }] });
      }
      const hasNextPage = index + 1 < pages.length;
      return jsonResponse(
        graphQlPullRequestsEnvelope(body, hasNextPage, hasNextPage ? String(index + 1) : null, handlers),
      );
    }
    return jsonResponse(null, false);
  });
}

function openPr(number: number, overrides: Record<string, unknown> = {}) {
  return {
    number,
    title: `PR ${number}`,
    html_url: `https://github.com/${REPO}/pull/${number}`,
    draft: false,
    created_at: "2026-08-05T00:00:00.000Z",
    user: { login: "allyblockcast[bot]" },
    ...overrides,
  };
}

describe("open-PR enumeration: head sha capture (BLO-39871)", () => {
  // The gate re-drive probes the commit status at the head, so it needs a sha
  // the enumeration is already being handed for free. The second case is the
  // one with teeth: head sha must NOT be a required field, because `malformed`
  // suppresses the prune — making a field only the re-drive reads able to stop
  // rows being pruned would be a destructive coupling.
  beforeEach(() => {
    // Braces matter: a `beforeEach` that RETURNS a value has that value treated
    // as a cleanup hook, and `mockReset()` returns the mock itself — vitest then
    // calls the mock with no arguments during teardown.
    ghFetchMock.mockReset();
  });

  it("captures the head sha from the list payload", async () => {
    routeGithub({ openPrPages: [[openPr(2022, { head: { sha: "0ad8773c" } })]] });
    const listed = await listOpenPullRequests({ repoFullName: REPO, token: "t", maxPullRequests: 10 });
    expect(listed?.pullRequests[0]?.headSha).toBe("0ad8773c");
  });

  // PEN-6341 item 2. GraphQL returns the BARE slug for an App actor where REST
  // returned `<slug>[bot]`, and this value is PERSISTED to
  // `pull_request_review_state.author_login`. Nothing asserted it before, so
  // dropping the re-attachment would have changed the spelling of a stored
  // identity with no test, no error and no metric -- the same silent failure
  // this migration has now hit three times, in `author`, in `mergedBy` and here.
  it("re-attaches the [bot] suffix GraphQL strips, so the persisted login keeps REST's spelling", async () => {
    routeGithub({ openPrPages: [[openPr(2024)]] });
    const listed = await listOpenPullRequests({ repoFullName: REPO, token: "t", maxPullRequests: 10 });
    expect(listed?.pullRequests[0]?.authorLogin).toBe("allyblockcast[bot]");
  });

  it("leaves a human login alone, because the rule is __typename and not the name", async () => {
    // The mutation this catches is re-attaching unconditionally, which would
    // mint `kkroo[bot]` -- a principal that does not exist.
    routeGithub({ openPrPages: [[openPr(2025, { user: { login: "kkroo" } })]] });
    const listed = await listOpenPullRequests({ repoFullName: REPO, token: "t", maxPullRequests: 10 });
    expect(listed?.pullRequests[0]?.authorLogin).toBe("kkroo");
  });

  it("carries the gate status time at the head, and null when there is none", async () => {
    routeGithub({
      openPrPages: [[openPr(1, { head: { sha: "a" } }), openPr(2, { head: { sha: "b" } })]],
      statusAt: (n) => (n === 1 ? "2026-08-20T00:00:00Z" : null),
    });
    const listed = await listOpenPullRequests({ repoFullName: REPO, token: "t", maxPullRequests: 10 });
    expect(listed?.pullRequests.map((pr) => pr.reviewState.statusCreatedAt)).toEqual(["2026-08-20T00:00:00Z", null]);
  });

  it("does not trust a status that hangs off a commit other than the head", async () => {
    routeGithub({
      openPrPages: [[openPr(1, { head: { sha: "a" } })]],
      statusAt: () => "2026-08-20T00:00:00Z",
      statusOid: () => "older",
    });
    const listed = await listOpenPullRequests({ repoFullName: REPO, token: "t", maxPullRequests: 10 });
    // `undefined`, not the stale time: the gate re-drive must still read over REST.
    expect(listed?.pullRequests[0]?.reviewState.statusCreatedAt).toBeUndefined();
  });

  it.each([
    ["a field error", jsonResponse({ data: null, errors: [{ type: "FORBIDDEN" }] })],
    ["an HTTP error", jsonResponse(null, false)],
  ])("falls back when the full query fails with %s and the retry fails too", async (_name, first) => {
    routeGithub({ openPrPages: [[openPr(1)]], requests: () => 1 });
    ghFetchMock
      .mockImplementationOnce(async () => first)
      .mockImplementationOnce(async () => jsonResponse(null, false));
    const listed = await listOpenPullRequests({ repoFullName: REPO, token: "t", maxPullRequests: 10 });
    expect(listed?.pullRequests[0]?.reviewState.pendingRequestCount).toBeNull();
    expect(ghFetchMock).toHaveBeenCalledTimes(3);
  });

  it("re-reads a page without review state when those fields error, marking it unreadable", async () => {
    routeGithub({ openPrPages: [[openPr(1)]], requests: () => 1, reviewStateErrors: Infinity });
    const warn = vi.fn();
    const listed = await listOpenPullRequests({
      repoFullName: REPO,
      token: "t",
      maxPullRequests: 10,
      logger: { info: () => {}, warn },
    });
    expect(listed?.pullRequests[0]?.reviewState).toEqual({
      pendingRequestCount: null,
      requestEvents: null,
      statusCreatedAt: undefined,
    });
    expect(warn).toHaveBeenCalledWith(
      { repoFullName: REPO, reason: "graphql_errors", errorTypes: ["FORBIDDEN"] },
      expect.any(String),
    );
  });

  it("retries the full query once, so a one-off error loses no review state", async () => {
    routeGithub({ openPrPages: [[openPr(1)]], requests: () => 1, reviewStateErrors: 1 });
    const warn = vi.fn();
    const listed = await listOpenPullRequests({
      repoFullName: REPO,
      token: "t",
      maxPullRequests: 10,
      logger: { info: () => {}, warn },
    });
    expect(listed?.pullRequests[0]?.reviewState.pendingRequestCount).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps a PR with no readable head sha, and does not call it malformed", async () => {
    routeGithub({ openPrPages: [[openPr(2023, { head: null })]] });
    const listed = await listOpenPullRequests({ repoFullName: REPO, token: "t", maxPullRequests: 10 });
    expect(listed?.malformed).toBe(0);
    expect(listed?.pullRequests).toHaveLength(1);
    expect(listed?.pullRequests[0]?.headSha).toBeNull();
  });
});

describeEmbeddedPostgres("pr-review-state reconciler", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-pr-review-state-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  beforeEach(async () => {
    companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Reconciler company",
      issuePrefix: `R${Math.floor(Math.random() * 9000) + 1000}`,
      requireBoardApprovalForNewAgents: false,
    });
    ghFetchMock.mockReset();
  });

  afterEach(async () => {
    await db.delete(pullRequestReviewState);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function storedRows() {
    return db
      .select()
      .from(pullRequestReviewState)
      .where(eq(pullRequestReviewState.companyId, companyId));
  }

  it("persists a live request and dates it, with no REST call", async () => {
    routeGithub({
      openPrPages: [[openPr(2478)]],
      requests: () => 1,
      reviews: () => [],
      timeline: () => [{ event: "review_requested", created_at: "2026-08-11T00:00:00.000Z" }],
    });

    const result = await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });

    expect(result).toMatchObject({ enumerated: 1, written: 1, unreadable: 0, truncated: false });
    const rows = await storedRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.requestsReadable).toBe(true);
    expect(rows[0]?.reviewsReadable).toBe(true);
    expect(rows[0]?.pendingReviewRequests).toEqual([{ requestedAt: "2026-08-11T00:00:00.000Z" }]);
    expect(ghFetchMock.mock.calls.map(([url]) => url).filter((url) => !String(url).endsWith("/graphql"))).toEqual([]);
    // The clock is dated from the timeline, not from PR creation.
    expect(rows[0]?.prCreatedAt.toISOString()).toBe("2026-08-05T00:00:00.000Z");
  });

  it("records an unreadable request count as unreadable, never as an empty request list", async () => {
    routeGithub({
      openPrPages: [[openPr(2500)]],
      requests: () => null,
      reviews: () => [],
    });

    const result = await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });

    expect(result.unreadable).toBe(1);
    const rows = await storedRows();
    expect(rows[0]?.requestsReadable).toBe(false);
    expect(rows[0]?.unreadableReason).toContain("review request read failed");
  });

  it("records a failed reviews probe as unreadable", async () => {
    routeGithub({
      openPrPages: [[openPr(2501)]],
      requests: () => 1,
      reviews: () => null,
      timeline: () => [],
    });

    await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });

    const rows = await storedRows();
    expect(rows[0]?.reviewsReadable).toBe(false);
    expect(rows[0]?.unreadableReason).toContain("reviews probe failed");
  });

  it("prunes rows for PRs that have left the open set", async () => {
    routeGithub({ openPrPages: [[openPr(1), openPr(2)]], requests: () => 0 });
    await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });
    expect(await storedRows()).toHaveLength(2);

    // #2 merged; only #1 is still open.
    routeGithub({ openPrPages: [[openPr(1)]], requests: () => 0 });
    const result = await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });

    expect(result.pruned).toBe(1);
    const rows = await storedRows();
    expect(rows.map((row) => row.prNumber)).toEqual([1]);
  });

  it("does NOT prune when the enumeration was truncated", async () => {
    routeGithub({ openPrPages: [[openPr(1), openPr(2)]], requests: () => 0 });
    await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });
    expect(await storedRows()).toHaveLength(2);

    // A budget of 1 sees only #1. #2 has not closed — it was simply not reached,
    // so deleting it here would silently shrink the digest population.
    routeGithub({ openPrPages: [[openPr(1), openPr(2)]], requests: () => 0 });
    const result = await reconcileRepoReviewState(db, {
      companyId,
      repoFullName: REPO,
      token: "t",
      now: NOW,
      maxPullRequests: 1,
      logger: { info: () => {}, warn: () => {} },
    });

    expect(result.truncated).toBe(true);
    expect(result.pruned).toBe(0);
    expect((await storedRows()).map((row) => row.prNumber).sort()).toEqual([1, 2]);
  });

  it("throws rather than pruning when the open-PR enumeration itself fails", async () => {
    routeGithub({ openPrPages: [[openPr(1)]], requests: () => 0 });
    await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });
    expect(await storedRows()).toHaveLength(1);

    routeGithub({ openPrPages: [null] });
    await expect(
      reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW }),
    ).rejects.toThrow(/open-PR enumeration failed/);
    // The prior row survived: an unreadable repo is not an empty repo.
    expect(await storedRows()).toHaveLength(1);
  });

  it("ages a re-request from the OLDEST standing request, so stacking cannot reset the clock", async () => {
    routeGithub({
      openPrPages: [[openPr(2600)]],
      requests: () => 1,
      reviews: () => [],
      timeline: () => [
        { event: "review_requested", created_at: "2026-08-01T00:00:00.000Z" },
        { event: "review_requested", created_at: "2026-08-20T00:00:00.000Z" },
      ],
    });

    await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });

    const rows = await storedRows();
    expect(rows[0]?.pendingReviewRequests[0]?.requestedAt).toBe("2026-08-01T00:00:00.000Z");
  });

  it("ages a re-request after a submitted review from the re-request, not the answered one", async () => {
    routeGithub({
      openPrPages: [[openPr(2603)]],
      requests: () => 1,
      // A dismissed approval still answered the request, and emits no removal.
      reviews: () => [{ user: { login: "kkroo" }, state: "DISMISSED", submitted_at: "2026-08-02T00:00:00.000Z" }],
      timeline: () => [
        { event: "review_requested", created_at: "2026-08-01T00:00:00.000Z", login: "kkroo" },
        { event: "review_requested", created_at: "2026-08-20T00:00:00.000Z", login: "kkroo" },
      ],
    });

    await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });

    expect((await storedRows())[0]?.pendingReviewRequests[0]?.requestedAt).toBe("2026-08-20T00:00:00.000Z");
  });

  it("keeps a team request and another reviewer's request standing when one reviewer answers", async () => {
    routeGithub({
      openPrPages: [[openPr(2604)]],
      requests: () => 2,
      reviews: () => [{ user: { login: "kkroo" }, state: "COMMENTED", submitted_at: "2026-08-12T00:00:00.000Z" }],
      timeline: () => [
        { event: "review_requested", created_at: "2026-08-10T00:00:00.000Z", login: "kkroo" },
        { event: "review_requested", created_at: "2026-08-11T00:00:00.000Z" },
        { event: "review_requested", created_at: "2026-08-13T00:00:00.000Z", login: "other" },
      ],
    });

    await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });

    expect((await storedRows())[0]?.pendingReviewRequests[0]?.requestedAt).toBe("2026-08-11T00:00:00.000Z");
  });

  it("cancels the removed reviewer's request, not the oldest one", async () => {
    routeGithub({
      openPrPages: [[openPr(2605)]],
      requests: () => 1,
      reviews: () => [{ user: { login: "other" }, state: "DISMISSED", submitted_at: "2026-08-23T00:00:00.000Z" }],
      timeline: () => [
        { event: "review_requested", created_at: "2026-08-20T00:00:00.000Z" },
        { event: "review_requested", created_at: "2026-08-21T00:00:00.000Z", login: "other" },
        { event: "review_request_removed", created_at: "2026-08-22T00:00:00.000Z", login: "other" },
        // Its request fell outside the window: nothing to cancel.
        { event: "review_request_removed", created_at: "2026-08-24T00:00:00.000Z", login: "gone" },
      ],
    });

    await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });

    expect((await storedRows())[0]?.pendingReviewRequests[0]?.requestedAt).toBe("2026-08-20T00:00:00.000Z");
  });

  it("clears a Bot reviewer's answered request, so a re-request is aged from itself", async () => {
    routeGithub({
      openPrPages: [[openPr(2607)]],
      requests: () => 1,
      // DISMISSED: the one review state that still leaves the PR on the ageing clock.
      reviews: () => [{ user: { login: "copilot[bot]" }, state: "DISMISSED", submitted_at: "2026-08-02T00:00:00.000Z" }],
      timeline: () => [
        { event: "review_requested", created_at: "2026-08-01T00:00:00.000Z", login: "copilot[bot]" },
        { event: "review_requested", created_at: "2026-08-20T00:00:00.000Z", login: "copilot[bot]" },
      ],
    });

    await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });

    expect((await storedRows())[0]?.pendingReviewRequests[0]?.requestedAt).toBe("2026-08-20T00:00:00.000Z");
  });

  it("cancels every entry of a removed reviewer, not only one", async () => {
    routeGithub({
      openPrPages: [[openPr(2608)]],
      requests: () => 1,
      reviews: () => [],
      timeline: () => [
        { event: "review_requested", created_at: "2026-08-01T00:00:00.000Z", login: "allyblockcast" },
        { event: "review_requested", created_at: "2026-08-02T00:00:00.000Z", login: "allyblockcast" },
        { event: "review_request_removed", created_at: "2026-08-03T00:00:00.000Z", login: "allyblockcast" },
        { event: "review_requested", created_at: "2026-08-20T00:00:00.000Z" },
      ],
    });

    await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });

    expect((await storedRows())[0]?.pendingReviewRequests[0]?.requestedAt).toBe("2026-08-20T00:00:00.000Z");
  });

  it("does not let an ally review restart the clock on the ally seat's request", async () => {
    routeGithub({
      openPrPages: [[openPr(2606)]],
      requests: () => 1,
      reviews: () => [
        { user: { login: "allyblockcast" }, state: "COMMENTED", submitted_at: "2026-08-02T00:00:00.000Z" },
      ],
      timeline: () => [
        { event: "review_requested", created_at: "2026-08-01T00:00:00.000Z", login: "allyblockcast" },
        { event: "review_requested", created_at: "2026-08-20T00:00:00.000Z", login: "allyblockcast" },
      ],
    });

    await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });

    expect((await storedRows())[0]?.pendingReviewRequests[0]?.requestedAt).toBe("2026-08-01T00:00:00.000Z");
  });

  it("drops the request a removal cancelled before dating the standing one", async () => {
    routeGithub({
      openPrPages: [[openPr(2601)]],
      requests: () => 1,
      timeline: () => [
        { event: "review_requested", created_at: "2026-08-01T00:00:00.000Z" },
        { event: "review_request_removed", created_at: "2026-08-02T00:00:00.000Z" },
        { event: "review_requested", created_at: "2026-08-20T00:00:00.000Z" },
      ],
    });

    await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });

    expect((await storedRows())[0]?.pendingReviewRequests[0]?.requestedAt).toBe("2026-08-20T00:00:00.000Z");
  });

  it("ignores a removal whose request fell outside the newest-100 window", async () => {
    routeGithub({
      openPrPages: [[openPr(2602)]],
      requests: () => 1,
      reviews: () => [],
      // Churn cut mid-pair: one removal per request, then the standing one.
      timeline: () => [
        { event: "review_request_removed", created_at: "2026-08-01T00:00:00.000Z" },
        { event: "review_requested", created_at: "2026-08-02T00:00:00.000Z" },
        { event: "review_request_removed", created_at: "2026-08-03T00:00:00.000Z" },
        { event: "review_requested", created_at: "2026-08-20T00:00:00.000Z" },
      ],
    });

    await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });

    expect((await storedRows())[0]?.pendingReviewRequests[0]?.requestedAt).toBe("2026-08-20T00:00:00.000Z");
  });

  // Review finding, head a47830df #2. A skipped list entry is still an open PR;
  // it is simply absent from what we managed to read. Pruning on that reads it as
  // closed and deletes a live row.
  it("does NOT prune when a list entry was malformed, because that PR is still open", async () => {
    routeGithub({
      openPrPages: [[openPr(1), openPr(2)]],
      requests: () => 0,
    });
    await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });
    expect(await storedRows()).toHaveLength(2);

    // #2 comes back unparseable — no `created_at`. It has NOT closed.
    routeGithub({
      openPrPages: [[openPr(1), { ...openPr(2), created_at: null }]],
      requests: () => 0,
    });
    const result = await reconcileRepoReviewState(db, {
      companyId,
      repoFullName: REPO,
      token: "t",
      now: NOW,
      logger: { info: () => {}, warn: () => {} },
    });

    expect(result.malformed).toBe(1);
    expect(result.pruned).toBe(0);
    expect((await storedRows()).map((row) => row.prNumber).sort((a, b) => a - b)).toEqual([1, 2]);
  });

  it("treats a non-array open-PR page as unreadable rather than as zero open PRs", async () => {
    routeGithub({ openPrPages: [[openPr(1)]], requests: () => 0 });
    await reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW });
    expect(await storedRows()).toHaveLength(1);

    // An object body would iterate as empty and report a complete enumeration of
    // zero — pruning the entire repo.
    ghFetchMock.mockImplementation(async (url: string, init?: unknown) => {
      if (url.endsWith("/graphql") && isPullRequestsQuery(init)) {
        // A 200 whose `nodes` is not an array would iterate as empty and report
        // a complete enumeration of zero -- pruning the entire repo.
        return jsonResponse({
          data: {
            repository: {
              pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: { message: "Bad credentials" } },
            },
          },
        });
      }
      return jsonResponse([]);
    });
    await expect(
      reconcileRepoReviewState(db, { companyId, repoFullName: REPO, token: "t", now: NOW }),
    ).rejects.toThrow(/open-PR enumeration failed/);
    expect(await storedRows()).toHaveLength(1);
  });

  it("discovers targets from work products, so a repo with only OPEN PRs is visible", async () => {
    const { issueWorkProducts, issues } = await import("@paperclipai/db");
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      issueNumber: 1,
      identifier: "RWP-1",
      title: "carrier issue",
      status: "in_progress",
      priority: "medium",
      originKind: "manual",
      originFingerprint: "default",
    });
    await db.insert(issueWorkProducts).values({
      companyId,
      issueId,
      type: "pull_request",
      provider: "github",
      externalId: `${REPO}#77`,
      title: "an OPEN pr",
      status: "ready_for_review",
      metadata: { repoFullName: REPO, prNumber: 77 },
    });

    const targets = await selectReviewStateTargets(db);

    expect(targets).toContainEqual({ companyId, repoFullName: REPO });
    await db.delete(issueWorkProducts).where(and(eq(issueWorkProducts.companyId, companyId)));
    await db.delete(issues).where(eq(issues.companyId, companyId));
  });

  // The tick accumulates the whole result through one keys-driven merge. A field
  // that is never accumulated is NOT a type error: `totals` is initialised with
  // every field present and zeroed, so the omission compiles clean and reports a
  // healthy zero fleet-wide. Nothing else in this suite drives the tick, so this
  // is the only place that class is observable at the call site — the helper's
  // own suite pins `mergeSweepCounters`, not the fact that the tick calls it.
  it("sums every field across two repos, so a counter dropped at the call site cannot read as zero", async () => {
    const { issueWorkProducts, issues } = await import("@paperclipai/db");
    const REPO_B = "Blockcast/trafficcontrol";
    // The gate re-drive returns an empty result unless a status context is
    // configured, which would leave `gateRedrive` zero on both repos and make
    // the one field this PR added unobservable here.
    const priorContext = process.env.PAPERCLIP_PR_COMMENT_REVIEW_GATE_STATUS_CONTEXT;
    process.env.PAPERCLIP_PR_COMMENT_REVIEW_GATE_STATUS_CONTEXT = "gate/ally-comment-findings";

    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      issueNumber: 1,
      identifier: "RWP-1",
      title: "carrier issue",
      status: "in_progress",
      priority: "medium",
      originKind: "manual",
      originFingerprint: "default",
    });
    for (const [repo, prNumber] of [
      [REPO, 1],
      [REPO_B, 2],
    ] as const) {
      await db.insert(issueWorkProducts).values({
        companyId,
        issueId,
        type: "pull_request",
        provider: "github",
        externalId: `${repo}#${prNumber}`,
        title: "an OPEN pr",
        status: "ready_for_review",
        metadata: { repoFullName: repo, prNumber },
      });
    }

    // Deliberately asymmetric where it discriminates, and symmetric where the
    // previous shape did not. BOTH repos contribute one headless candidate, so
    // `headless` is 2 summed and 1 overwritten *whichever repo comes last* —
    // `selectReviewStateTargets` returns no guaranteed order, and with only B
    // headless an overwrite-by-last-repo bug still yields 1 and the assertion
    // passes. Reviews stay empty, which makes every candidate skip before the
    // status read — `considered` is counted up front, so the aggregation is
    // observable without driving a gate evaluation or a single extra fetch.
    ghFetchMock.mockImplementation(async (url: string, init?: unknown) => {
      // PEN-6341 item 2: the repository moved OUT of the URL and into the
      // GraphQL variables, so a double that keys on `url.includes(repo)` routes
      // every repo to the same branch and the asymmetry above stops
      // discriminating. Read the variables.
      if (url.endsWith("/graphql") && isPullRequestsQuery(init)) {
        const repo = `Blockcast/${String(graphQlVariables(init).name ?? "")}`;
        return jsonResponse(graphQlPullRequestsEnvelope(
          repo === REPO
            ? [openPr(11, { head: { sha: "aaa1" } }), openPr(12, { head: null })]
            : [openPr(21, { head: { sha: "bbb1" } }), openPr(22, { head: null })],
          false,
          null,
        ));
      }
      if (url.endsWith("/graphql")) return jsonResponse(graphQlReviewsEnvelope([]));
      return jsonResponse(null, false);
    });

    try {
      const sweep = await prReviewStateReconcilerTick(db, { maxPullRequests: 10 });

      expect(sweep.targets).toBe(2);
      expect(sweep.ok).toBe(2);
      expect(sweep.failed).toBe(0);
      expect(sweep.totals.enumerated).toBe(4);
      expect(sweep.totals.written).toBe(4);
      // `considered` proves the nested result is summed at all (4 summed, 2
      // overwritten). `headless` proves it is summed FIELD-WISE rather than
      // overwritten by the last repo — 2 summed against 1 under an overwrite,
      // under either target ordering, which is why both repos carry one.
      expect(sweep.totals.gateRedrive.considered).toBe(4);
      expect(sweep.totals.gateRedrive.headless).toBe(2);
    } finally {
      if (priorContext === undefined) delete process.env.PAPERCLIP_PR_COMMENT_REVIEW_GATE_STATUS_CONTEXT;
      else process.env.PAPERCLIP_PR_COMMENT_REVIEW_GATE_STATUS_CONTEXT = priorContext;
      await db.delete(issueWorkProducts).where(and(eq(issueWorkProducts.companyId, companyId)));
      await db.delete(issues).where(eq(issues.companyId, companyId));
    }
  });
});
