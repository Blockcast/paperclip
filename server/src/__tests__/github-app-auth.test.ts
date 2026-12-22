import { generateKeyPairSync, createVerify } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mutable fake config the module reads via loadConfig(). vi.hoisted so the
// vi.mock factory (hoisted above imports) can reference it.
const h = vi.hoisted(() => ({
  cfg: {
    githubAppId: "",
    githubAppInstallationId: "",
    githubAppPrivateKey: "",
    prReviewerBotLogin: "allyblockcast[bot]",
  } as Record<string, string>,
}));

vi.mock("../config.js", () => ({ loadConfig: () => h.cfg }));

import {
  mintAppJwt,
  getInstallationToken,
  getInstallationTokenResult,
  githubFetchPrAuthorLogin,
  githubFetchPrHeadSha,
  githubGetPullRequestGate,
  githubGetWorkflowRun,
  githubHasCommitEvidence,
  githubHasReviewerEvidenceForPr,
  ghGraphQlQuery,
  githubHeadChecksSettlement,
  githubListReviewerSurfacesAtPr,
  githubGetLatestCommitStatusForContext,
  githubGetPrRequiredStatusContext,
  githubListIssueCommentsWithTimestamps,
  githubListPrReviewsWithTimestamps,
  githubListPullRequestCommits,
  githubListOpenPullRequestsForHeadSha,
  GITHUB_PR_COMMITS_ENDPOINT_LIMIT,
  githubPostCommitStatus,
  githubPostCommitStatusDetailed,
  githubResolveBranchState,
  githubReviewerAppSlug,
  githubReviewerIdentityMatches,
  githubDismissStaleReviewerApprovals,
  normalizeGithubLogin,
  _resetInstallationTokenCache,
} from "../services/github-app-auth.js";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_KEY_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const PUBLIC_KEY_PEM = publicKey.export({ type: "spki", format: "pem" }).toString();

function decodeB64UrlJson(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf-8"));
}

function jsonResponse(data: unknown, ok = true, status = 200, headers: Record<string, string> = {}): Response {
  return { ok, status, headers: new Headers(headers), json: async () => data } as unknown as Response;
}

const FUTURE_ISO = "2999-01-01T00:00:00Z";

/**
 * PEN-6341 item 2: model GitHub's GraphQL `reviews` connection from the
 * REST-shaped rows these fixtures are written in.
 *
 * The translation lives in ONE audited place because it is not cosmetic. A Bot
 * actor's `login` is the BARE slug over GraphQL where REST returns
 * `<slug>[bot]` -- measured first-party on Blockcast/paperclip#3694 on
 * 2026-11-13, where REST `merged_by.login` read `allyblockcast[bot]` against
 * GraphQL `mergedBy.login` `allyblockcast`, every other field agreeing. So this
 * helper STRIPS the suffix on the way out and tags `__typename: "Bot"`, and an
 * assertion that expects `allyblockcast[bot]` BACK is therefore testing the
 * reader's re-attachment rather than echoing its own fixture.
 */
function graphQlReviewsEnvelope(
  restRows: unknown[],
  opts: { hasNextPage?: boolean; endCursor?: string | null } = {},
): unknown {
  const nodes = restRows.map((row) => {
    const r = row as {
      id?: number;
      user?: { login?: string | null } | null;
      body?: string | null;
      state?: string | null;
      commit_id?: string | null;
      submitted_at?: string | null;
    };
    const login = r.user?.login ?? null;
    const isBot = typeof login === "string" && login.endsWith("[bot]");
    return {
      fullDatabaseId: r.id === undefined ? null : String(r.id),
      state: r.state ?? null,
      body: r.body ?? null,
      submittedAt: r.submitted_at ?? null,
      author:
        typeof login === "string"
          ? { login: isBot ? login.slice(0, -"[bot]".length) : login, __typename: isBot ? "Bot" : "User" }
          : null,
      commit: typeof r.commit_id === "string" ? { oid: r.commit_id } : null,
    };
  });
  return {
    data: {
      repository: {
        pullRequest: {
          reviews: {
            pageInfo: { hasNextPage: opts.hasNextPage ?? false, endCursor: opts.endCursor ?? null },
            nodes,
          },
        },
      },
    },
  };
}

/** True when this GraphQL POST is the reviews pager rather than a field read. */
function isReviewsQuery(init?: unknown): boolean {
  const body = (init as { body?: unknown } | undefined)?.body;
  return typeof body === "string" && body.includes("reviews(first:");
}

function setCreds() {
  h.cfg.githubAppId = "3966421";
  h.cfg.githubAppInstallationId = "12345678";
  h.cfg.githubAppPrivateKey = PRIVATE_KEY_PEM;
  h.cfg.prReviewerBotLogin = "allyblockcast[bot]";
}

function clearCreds() {
  h.cfg.githubAppId = "";
  h.cfg.githubAppInstallationId = "";
  h.cfg.githubAppPrivateKey = "";
  h.cfg.prReviewerBotLogin = "allyblockcast[bot]";
}

beforeEach(() => {
  _resetInstallationTokenCache();
  clearCreds();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("normalizeGithubLogin", () => {
  it("strips @, app/, and [bot], lowercasing", () => {
    expect(normalizeGithubLogin("allyblockcast[bot]")).toBe("allyblockcast");
    expect(normalizeGithubLogin("app/AllyBlockcast")).toBe("allyblockcast");
    expect(normalizeGithubLogin("@Ally")).toBe("ally");
  });
});

describe("githubReviewerIdentityMatches", () => {
  it("extracts only unambiguous App-form reviewer configuration", () => {
    expect(githubReviewerAppSlug("allyblockcast[bot]")).toBe("allyblockcast");
    expect(githubReviewerAppSlug("app/AllyBlockcast")).toBe("allyblockcast");
    expect(githubReviewerAppSlug("allyblockcast")).toBeNull();
    expect(githubReviewerAppSlug("")).toBeNull();
  });

  it("accepts the App API variants but rejects the same-slug user seat", () => {
    expect(githubReviewerIdentityMatches("allyblockcast[bot]", "allyblockcast[bot]")).toBe(true);
    expect(githubReviewerIdentityMatches("app/AllyBlockcast", "allyblockcast[bot]")).toBe(true);
    expect(githubReviewerIdentityMatches("allyblockcast", "allyblockcast[bot]")).toBe(false);
    expect(githubReviewerIdentityMatches("allyblockcast", "allyblockcast")).toBe(false);
  });
});

describe("mintAppJwt", () => {
  it("returns null when app id / private key are unconfigured", () => {
    expect(mintAppJwt()).toBeNull();
  });

  it("mints a verifiable RS256 JWT with iss=appId and a forward exp", () => {
    setCreds();
    const nowMs = 1_700_000_000_000;
    const jwt = mintAppJwt(nowMs);
    expect(jwt).not.toBeNull();
    const [header, payload, signature] = jwt!.split(".");
    expect(decodeB64UrlJson(header)).toEqual({ alg: "RS256", typ: "JWT" });
    const claims = decodeB64UrlJson(payload);
    expect(claims.iss).toBe("3966421");
    expect(claims.iat).toBe(Math.floor(nowMs / 1000) - 30);
    expect(claims.exp).toBe(Math.floor(nowMs / 1000) + 540);

    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${header}.${payload}`);
    verifier.end();
    const sig = Buffer.from(signature.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    expect(verifier.verify(PUBLIC_KEY_PEM, sig)).toBe(true);
  });
});

describe("getInstallationToken", () => {
  it("returns null without creds", async () => {
    await expect(getInstallationToken()).resolves.toBeNull();
  });

  it("mints, returns, and caches the installation token", async () => {
    setCreds();
    const fetchMock = vi.fn(async (url: string | URL) => {
      expect(String(url)).toContain("/app/installations/12345678/access_tokens");
      return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(getInstallationToken()).resolves.toBe("ghs_test");
    // Second call is served from cache — no extra fetch.
    await expect(getInstallationToken()).resolves.toBe("ghs_test");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns null on a non-OK token response", async () => {
    setCreds();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "bad" }, false, 401)));
    await expect(getInstallationToken()).resolves.toBeNull();
  });

  it("classifies GitHub App token 403 rate limits as retryable", async () => {
    setCreds();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          { message: "API rate limit exceeded for installation" },
          false,
          403,
          { "retry-after": "30" },
        ),
      ),
    );
    await expect(getInstallationTokenResult()).resolves.toMatchObject({
      ok: false,
      retryable: true,
      reason: "github_app_token_rate_limited",
      statusCode: 403,
    });
  });
});

/**
 * PEN-6341 item 2 moved this reader from `GET /repos/{o}/{r}/pulls/{n}` to a
 * GraphQL `issueOrPullRequest` read, so every double below is GRAPHQL-shaped.
 *
 * ⚠ That is the point of rewriting them rather than translating them. A double
 * left in the OLD transport's shape makes the assertion a tautology about its own
 * fixture: the stub supplies the input and the assertion checks the output, so it
 * agrees with the migration instead of testing it. The previous slice of this
 * migration shipped exactly that and a real bug reached review behind it.
 */
const GRAPHQL_URL = "https://api.github.com/graphql";

function stubGateFetch(opts: {
  node?: unknown;
  errors?: unknown[];
  graphqlOk?: boolean;
  graphqlStatus?: number;
  graphqlThrows?: boolean;
  repoStatus?: number;
  repoBody?: unknown;
}) {
  const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("/access_tokens")) {
      return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
    }
    if (u.startsWith(GRAPHQL_URL)) {
      if (opts.graphqlThrows) throw new Error("socket");
      const status = opts.graphqlStatus ?? 200;
      const ok = opts.graphqlOk ?? (status >= 200 && status < 300);
      const body: Record<string, unknown> = {
        data: { repository: { issueOrPullRequest: opts.node ?? null } },
      };
      if (opts.errors) body.errors = opts.errors;
      return jsonResponse(body, ok, status);
    }
    const repoStatus = opts.repoStatus ?? 200;
    return jsonResponse(
      opts.repoBody ?? { full_name: "Blockcast/paperclip" },
      repoStatus >= 200 && repoStatus < 300,
      repoStatus,
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const NOT_FOUND_ERRORS = [{
  type: "NOT_FOUND",
  path: ["repository", "issueOrPullRequest"],
  message: "Could not resolve to an issue or pull request with the number of 999999.",
}];

const graphQlCalls = (mock: ReturnType<typeof stubGateFetch>) =>
  mock.mock.calls.filter(([url]) => String(url).startsWith(GRAPHQL_URL));
const repoProbeCalls = (mock: ReturnType<typeof stubGateFetch>) =>
  mock.mock.calls.filter(([url]) => /\/repos\/[^/]+\/[^/]+$/.test(String(url)));

describe("githubGetPullRequestGate", () => {
  it.each([
    {
      name: "open",
      node: { __typename: "PullRequest", state: "OPEN", merged: false, closedAt: null, mergedBy: null },
      expected: { state: "open", merged: false, closedAt: null, mergedBy: null },
    },
    {
      name: "closed unmerged",
      node: {
        __typename: "PullRequest",
        state: "CLOSED",
        merged: false,
        closedAt: "2026-11-05T08:37:27Z",
        mergedBy: null,
      },
      expected: {
        state: "closed",
        merged: false,
        closedAt: "2026-11-05T08:37:27Z",
        mergedBy: null,
      },
    },
    {
      // ⛔ THE FOLD. GraphQL has no `closed` for a merged pull request -- it
      // reports `MERGED`, a member REST has no equivalent of -- so a reader that
      // handed the lower-cased enum value on would bail on exactly the merged
      // pull requests this gate exists to classify. Measured on both surfaces,
      // one pull request, 2026-11-13: REST `{state: "closed", merged: true}`
      // against GraphQL `{state: "MERGED", merged: true}`.
      name: "merged, folded back to REST's closed+merged pair",
      node: {
        __typename: "PullRequest",
        state: "MERGED",
        merged: true,
        closedAt: "2026-10-30T11:02:04Z",
        mergedBy: { __typename: "User", login: "kkroo", databaseId: 1845185 },
      },
      expected: {
        state: "closed",
        merged: true,
        closedAt: "2026-10-30T11:02:04Z",
        mergedBy: { login: "kkroo", id: 1845185, type: "User" },
      },
    },
  ] as const)("returns the authoritative PR gate state: $name", async ({ node, expected }) => {
    setCreds();
    const fetchMock = stubGateFetch({ node });

    await expect(githubGetPullRequestGate({
      repoFullName: "Blockcast/paperclip",
      prNumber: 847,
    })).resolves.toEqual(expected);

    // One GraphQL read and no REST read of the pull request at all: the whole
    // point of the migration is that this call no longer draws the `core` budget.
    expect(graphQlCalls(fetchMock)).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/pulls/"))).toBe(false);
  });

  it("re-attaches the [bot] suffix GraphQL drops from an App merger (PEN-6341)", async () => {
    // ⛔ THE SAME TRAP THE PREVIOUS SLICE SHIPPED, in a different field. Measured
    // first-party on `Blockcast/paperclip#3694`, 2026-11-13, BOTH surfaces:
    // REST `merged_by.login` is `allyblockcast[bot]` where GraphQL
    // `mergedBy.login` is the bare `allyblockcast` with `__typename: "Bot"`, and
    // both report id 290875700. Every other field agrees, the value is a
    // non-empty string either way, and the difference is a five-character
    // suffix -- so no type, null or truthiness check can see it.
    setCreds();
    stubGateFetch({
      node: {
        __typename: "PullRequest",
        state: "MERGED",
        merged: true,
        closedAt: "2026-11-13T05:17:44Z",
        mergedBy: { __typename: "Bot", login: "allyblockcast", databaseId: 290875700 },
      },
    });

    await expect(githubGetPullRequestGate({
      repoFullName: "Blockcast/paperclip",
      prNumber: 3694,
    })).resolves.toEqual({
      state: "closed",
      merged: true,
      closedAt: "2026-11-13T05:17:44Z",
      mergedBy: { login: "allyblockcast[bot]", id: 290875700, type: "Bot" },
    });
  });

  it("does not double-suffix a login that already carries [bot]", async () => {
    setCreds();
    stubGateFetch({
      node: {
        __typename: "PullRequest",
        state: "MERGED",
        merged: true,
        closedAt: null,
        mergedBy: { __typename: "Bot", login: "allyblockcast[bot]", databaseId: 290875700 },
      },
    });

    await expect(githubGetPullRequestGate({
      repoFullName: "Blockcast/paperclip",
      prNumber: 847,
    })).resolves.toMatchObject({
      mergedBy: { login: "allyblockcast[bot]", id: 290875700, type: "Bot" },
    });
  });

  it.each([
    { name: "MERGED without merged:true", state: "MERGED", merged: false },
    { name: "CLOSED with merged:true", state: "CLOSED", merged: true },
    { name: "OPEN with merged:true", state: "OPEN", merged: true },
    { name: "a state this reader has never seen", state: "LOCKED", merged: false },
    { name: "an absent state", state: undefined, merged: false },
  ])("fails closed on $name (PEN-6341)", async ({ state, merged }) => {
    // GitHub sets `MERGED` if and only if `merged` is true, so a payload where
    // the two disagree is one this reader could not understand. BOTH directions
    // of that disagreement are harmful and neither is merely conservative:
    // reporting merged retires an approval card against a merge that never
    // happened, and reporting closed-unmerged routes a merged PR into the
    // closed-unmerged retirement, which is a different wrong disposition rather
    // than a safe wait.
    setCreds();
    stubGateFetch({
      node: { __typename: "PullRequest", state, merged, closedAt: null, mergedBy: null },
    });

    await expect(githubGetPullRequestGate({
      repoFullName: "Blockcast/paperclip",
      prNumber: 847,
    })).resolves.toEqual({ error: "pull_request_state_missing" });
  });

  it("keeps a partial merger rather than discarding the readable half (PEN-6055)", async () => {
    // GitHub substitutes a `ghost` account for a deleted user, `databaseId` is
    // reachable only through the inline fragments on the concrete actor types, and
    // a proxy could drop fields. Each is independently nullable, so a partial
    // actor still records what is known instead of collapsing to "unknown".
    setCreds();
    stubGateFetch({
      node: {
        __typename: "PullRequest",
        state: "MERGED",
        merged: true,
        closedAt: null,
        mergedBy: { databaseId: 1845185 },
      },
    });

    await expect(githubGetPullRequestGate({
      repoFullName: "Blockcast/paperclip",
      prNumber: 847,
    })).resolves.toEqual({
      state: "closed",
      merged: true,
      closedAt: null,
      mergedBy: { login: null, id: 1845185, type: null },
    });
  });

  it("reports an unreadable merger as absent rather than as a row of nulls (PEN-6055)", async () => {
    // Reading the merger must never fail the lookup: the gate verdict does not
    // depend on who merged, only on whether it merged.
    setCreds();
    stubGateFetch({
      node: {
        __typename: "PullRequest",
        state: "MERGED",
        merged: true,
        closedAt: null,
        mergedBy: "ghost",
      },
    });

    await expect(githubGetPullRequestGate({
      repoFullName: "Blockcast/paperclip",
      prNumber: 847,
    })).resolves.toEqual({ state: "closed", merged: true, closedAt: null, mergedBy: null });
  });

  it("normalises a missing closedAt to null rather than undefined", async () => {
    setCreds();
    stubGateFetch({ node: { __typename: "PullRequest", state: "CLOSED", merged: false } });

    await expect(githubGetPullRequestGate({
      repoFullName: "Blockcast/paperclip",
      prNumber: 847,
    })).resolves.toEqual({
      state: "closed",
      merged: false,
      closedAt: null,
      mergedBy: null,
    });
  });

  it("threads the caller's signal into the installation-token mint, not just the GraphQL read (BLO-38257)", async () => {
    setCreds();
    // The token mint is the FIRST of two network calls. Stubbing only the second
    // cannot see that hop, which is why this asserts on call [0]: an unthreaded
    // mint carries only ghFetch's own default and reads NOT aborted.
    const signalsByCall: Array<AbortSignal | null | undefined> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      signalsByCall.push(init?.signal);
      return String(url).includes("/access_tokens")
        ? jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO })
        : jsonResponse({
            data: {
              repository: {
                issueOrPullRequest: { __typename: "PullRequest", state: "OPEN", merged: false },
              },
            },
          });
    }));

    await githubGetPullRequestGate({
      repoFullName: "Blockcast/paperclip",
      prNumber: 847,
      signal: AbortSignal.abort(new Error("already-aborted")),
    });

    expect(signalsByCall.length).toBeGreaterThan(0);
    expect(signalsByCall.every((signal) => signal?.aborted === true)).toBe(true);
  });

  it("fails open to an explicit error when GitHub is unavailable", async () => {
    setCreds();
    stubGateFetch({ graphqlStatus: 503, graphqlOk: false });

    await expect(githubGetPullRequestGate({
      repoFullName: "Blockcast/paperclip",
      prNumber: 847,
    })).resolves.toEqual({ error: "pull_request_http_503" });
  });

  it("fails open to an explicit error when the GraphQL hop throws", async () => {
    setCreds();
    stubGateFetch({ graphqlThrows: true });

    await expect(githubGetPullRequestGate({
      repoFullName: "Blockcast/paperclip",
      prNumber: 847,
    })).resolves.toEqual({ error: "pull_request_fetch_failed" });
  });

  it("refuses a repo name it cannot split rather than querying with a guess", async () => {
    setCreds();
    const fetchMock = stubGateFetch({ node: null });

    await expect(githubGetPullRequestGate({
      repoFullName: "not-a-repo-full-name",
      prNumber: 847,
    })).resolves.toEqual({ error: "pull_request_repo_full_name_invalid" });
    expect(graphQlCalls(fetchMock)).toHaveLength(0);
  });
});

/**
 * PEN-5254 — an unresolvable pull-request lookup has two opposite causes and only
 * one of them is the caller's fault.
 *
 * `notFound` is the single result that reaches the file-time refusal, so it must be
 * set ONLY when the repository is confirmed readable. The alternative — an App that
 * is not installed, mid-reinstall, or whose access was revoked — is reported
 * identically, and refusing that card would tell an agent its PR number is wrong
 * when it is not.
 *
 * ⭐ PEN-6341 item 2 made ONE of the two causes resolvable in the SAME call.
 * `issueOrPullRequest` answers an ISSUE number with `__typename: "Issue"` rather
 * than with the null-plus-NOT_FOUND an absent number produces — verified
 * first-party 2026-11-13 — and that is the likeliest way this fires in practice,
 * since an agent has the issue number to hand when it files a card. The repo probe
 * survives, narrower: it now runs only for the answer GraphQL still collapses.
 */
describe("githubGetPullRequestGate not-found disambiguation", () => {
  it("resolves an ISSUE number in one call, with no repo probe at all", async () => {
    setCreds();
    const fetchMock = stubGateFetch({ node: { __typename: "Issue" } });

    await expect(githubGetPullRequestGate({
      repoFullName: "Blockcast/paperclip",
      prNumber: 3041,
    })).resolves.toEqual({ error: "pull_request_not_found", notFound: true });

    // Reaching the `Issue` answer at all means `repository` resolved, so the
    // repository is demonstrably readable and the absence is positive evidence
    // without a second call. The REST reader needed one.
    expect(repoProbeCalls(fetchMock)).toHaveLength(0);
  });

  it("reports notFound for an absent number only once the repository is confirmed readable", async () => {
    setCreds();
    const fetchMock = stubGateFetch({
      node: null,
      errors: NOT_FOUND_ERRORS,
      repoStatus: 200,
      repoBody: { full_name: "Blockcast/paperclip" },
    });

    await expect(githubGetPullRequestGate({
      repoFullName: "Blockcast/paperclip",
      prNumber: 999999,
    })).resolves.toEqual({ error: "pull_request_not_found", notFound: true });

    expect(repoProbeCalls(fetchMock)).toHaveLength(1);
  });

  it.each([404, 403, 401])(
    "withholds notFound when the repository answers %i",
    async (repoStatus) => {
      setCreds();
      stubGateFetch({ node: null, errors: NOT_FOUND_ERRORS, repoStatus });

      const result = await githubGetPullRequestGate({
        repoFullName: "Blockcast/private-repo",
        prNumber: 1,
      });

      // Still an error, so every existing caller keeps deferring — but WITHOUT
      // `notFound`, so the file-time guard lets the card through.
      expect(result).toEqual({ error: `pull_request_repo_inaccessible_${repoStatus}` });
      expect(result).not.toHaveProperty("notFound");
    },
  );

  it("withholds notFound when the repository probe itself fails transiently", async () => {
    setCreds();
    stubGateFetch({ node: null, errors: NOT_FOUND_ERRORS, repoStatus: 503 });

    const result = await githubGetPullRequestGate({
      repoFullName: "Blockcast/paperclip",
      prNumber: 1,
    });
    expect(result).not.toHaveProperty("notFound");
    expect(result).toMatchObject({ error: expect.stringContaining("pull_request_repo") });
  });

  it.each([401, 403, 429, 500, 503])(
    "never sets notFound for a %i, which says nothing about whether the PR exists",
    async (graphqlStatus) => {
      setCreds();
      // No repo probe should even be attempted: only the collapsed NOT_FOUND
      // answer is ambiguous. A transport-level status is not a statement about
      // the pull request at all.
      const fetchMock = stubGateFetch({ graphqlStatus, graphqlOk: false });

      const result = await githubGetPullRequestGate({
        repoFullName: "Blockcast/paperclip",
        prNumber: 847,
      });

      expect(result).not.toHaveProperty("notFound");
      expect(repoProbeCalls(fetchMock)).toHaveLength(0);
    },
  );

  it.each([
    { name: "a FORBIDDEN field", errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }] },
    { name: "a RATE_LIMITED read", errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] },
    {
      name: "a type-less query timeout",
      errors: [{ message: "Something went wrong while executing your query." }],
    },
    {
      name: "a NOT_FOUND mixed with anything else",
      errors: [{ type: "NOT_FOUND" }, { type: "FORBIDDEN" }],
    },
  ])("never sets notFound for $name, even with a readable repository", async ({ errors }) => {
    // ⛔ THE FAIL-OPEN THIS GUARD EXISTS FOR. `ghGraphQlQuery` folds EVERY
    // `errors` entry into one `graphql_errors` reason, and the repo probe can
    // separate out only an INVISIBLE REPOSITORY -- so routing a FORBIDDEN, a
    // RATE_LIMITED or a timeout to it would hand back `notFound: true` for a
    // pull request that exists and is merely unreadable right now, off a probe
    // on a DIFFERENT budget that typically answers 200. `notFound` is the one
    // result that reaches a file-time refusal, and before this reader moved to
    // GraphQL it required a real REST 404.
    setCreds();
    const fetchMock = stubGateFetch({ node: null, errors, repoStatus: 200 });

    const result = await githubGetPullRequestGate({
      repoFullName: "Blockcast/paperclip",
      prNumber: 847,
    });

    expect(result).not.toHaveProperty("notFound");
    expect(result).toEqual({ error: "pull_request_graphql_errors" });
    // And it must not spend the probe call either: there is nothing for it to
    // disambiguate when the error says nothing about existence.
    expect(repoProbeCalls(fetchMock)).toHaveLength(0);
  });

  it.each([
    { name: "an unrecognised __typename", node: { __typename: "Repository" } },
    { name: "a missing __typename", node: { state: "OPEN", merged: false } },
  ])("reports $name as unreadable rather than as notFound", async ({ node }) => {
    // `__typename` is tested POSITIVELY against "Issue". The negated form
    // (`!== "PullRequest"`) would hand `notFound` to a payload this reader could
    // not understand, and `notFound` must rest on positive evidence only.
    setCreds();
    const fetchMock = stubGateFetch({ node });

    const result = await githubGetPullRequestGate({
      repoFullName: "Blockcast/paperclip",
      prNumber: 847,
    });

    expect(result).not.toHaveProperty("notFound");
    expect(result).toEqual({ error: "pull_request_state_missing" });
    expect(repoProbeCalls(fetchMock)).toHaveLength(0);
  });

  it("threads the caller's signal into the repo probe as well as the GraphQL read", async () => {
    setCreds();
    const signals: Array<AbortSignal | null | undefined> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      signals.push(init?.signal);
      if (u.includes("/access_tokens")) {
        return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
      }
      if (u.startsWith(GRAPHQL_URL)) {
        return jsonResponse({
          data: { repository: { issueOrPullRequest: null } },
          errors: NOT_FOUND_ERRORS,
        });
      }
      return jsonResponse({ full_name: "Blockcast/paperclip" });
    }));

    await githubGetPullRequestGate({
      repoFullName: "Blockcast/paperclip",
      prNumber: 999999,
      signal: AbortSignal.abort(new Error("already-aborted")),
    });

    // Three hops: mint, GraphQL read, repo probe.
    expect(signals).toHaveLength(3);
    expect(signals.every((signal) => signal?.aborted === true)).toBe(true);
  });
});

/**
 * PEN-3487: whether a status context blocks the merge is per-repository, and a
 * reader of a red gate cannot derive it. Measured 2026-09-24,
 * `review/ally-complete` is one of ten required contexts on
 * Blockcast/penstock-llm-proxy-core, is required on nothing in
 * Blockcast/paperclip (whose `master` requires exactly `verify`), and
 * Blockcast/onprem-k8s requires no contexts at all.
 *
 * The outcome that carries the most weight here is `unknown`. It must never
 * degrade to `not_required`: "we could not read branch protection" and "we read
 * it and this context is absent" are opposite facts, and collapsing them puts a
 * confident all-clear on an unread gate.
 *
 * There are two surfaces that can require a check, and `branches/{b}` reports
 * only one of them. `Blockcast/hang-mmt-fec` is the worked case (measured
 * 2026-09-26): empty classic `required_status_checks`, while org ruleset
 * `19274071` requires `review/ally-complete` on `main`. Absence is therefore
 * only asserted once BOTH surfaces have been read.
 */
describe("githubGetPrRequiredStatusContext", () => {
  const stubFetch = (input: {
    pull?: { status?: number; body?: unknown };
    branch?: { status?: number; body?: unknown };
    rules?: { status?: number; body?: unknown };
  }) => {
    const seen: string[] = [];
    const fetchMock = vi.fn(async (url: string | URL) => {
      const href = String(url);
      seen.push(href);
      if (href.includes("/access_tokens")) {
        return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
      }
      // PEN-6341: the PR read is GraphQL now. The `pull` input keeps its REST
      // shape so no CASE in the table below had to change -- only the transport
      // moved, which is the whole claim this migration makes.
      if (href.endsWith("/graphql")) {
        const status = input.pull?.status ?? 200;
        if (status >= 400) return jsonResponse({ message: "refused" }, false, status);
        const body = (input.pull?.body ?? { base: { ref: "master" } }) as { base?: { ref?: string } };
        return jsonResponse({
          data: { repository: { pullRequest: { baseRefName: body.base?.ref ?? null } } },
        });
      }
      // Reaching the REST pull-request route again would mean the saving had
      // silently been given back, so fail loudly rather than answering.
      if (href.includes("/pulls/")) throw new Error(`REST pull-request read regressed: ${href}`);
      // Must precede the branch arm: `/rules/branches/{ref}` also contains
      // `/branches/`, and matching it as the classic read would make every
      // ruleset assertion below silently test the wrong endpoint.
      if (href.includes("/rules/branches/")) {
        const status = input.rules?.status ?? 200;
        return jsonResponse(input.rules?.body ?? [], status < 400, status);
      }
      const status = input.branch?.status ?? 200;
      return jsonResponse(input.branch?.body ?? {}, status < 400, status);
    });
    vi.stubGlobal("fetch", fetchMock);
    return seen;
  };

  it("reports required when the PR's base branch requires the context", async () => {
    setCreds();
    const seen = stubFetch({
      branch: {
        body: {
          protected: true,
          protection: { enabled: true, required_status_checks: { contexts: ["verify", "review/ally-complete"] } },
        },
      },
    });

    await expect(githubGetPrRequiredStatusContext({
      repoFullName: "Blockcast/penstock-llm-proxy-core",
      prNumber: 1867,
      context: "review/ally-complete",
    })).resolves.toEqual({
      outcome: "required",
      baseRef: "master",
      requiredContexts: ["review/ally-complete", "verify"],
      source: "branch_protection",
    });
    // Protection is read off the PR's OWN base, not the repo default, so a PR
    // stacked onto a release branch is answered about the branch it targets.
    expect(seen.some((url) => url.endsWith("/repos/Blockcast/penstock-llm-proxy-core/branches/master"))).toBe(true);
    // Presence needs one surface only — a ruleset cannot un-require what classic
    // protection requires, so the second call is skipped.
    expect(seen.some((url) => url.includes("/rules/branches/"))).toBe(false);
  });

  it("reports required from a ruleset that classic branch protection cannot see", async () => {
    // The Blockcast/hang-mmt-fec shape: classic protection holds nothing, an org
    // ruleset supplies the context. Reading `branches/{b}` alone answers
    // `not_required` here — a confident "does not block merge" about a gate that
    // does, and the empty union is a 200, so no `unknown` guard catches it.
    setCreds();
    const seen = stubFetch({
      branch: {
        body: {
          protected: true,
          protection: {
            enabled: false,
            required_status_checks: { checks: [], contexts: [], enforcement_level: "off" },
          },
        },
      },
      rules: {
        body: [
          { type: "pull_request", parameters: { required_approving_review_count: 1 } },
          {
            type: "required_status_checks",
            ruleset_id: 19274071,
            ruleset_source_type: "Organization",
            parameters: {
              required_status_checks: [
                { context: "review/ally-complete" },
                { context: "Check" },
                { context: "Runner policy" },
              ],
            },
          },
        ],
      },
    });

    await expect(githubGetPrRequiredStatusContext({
      repoFullName: "Blockcast/hang-mmt-fec",
      prNumber: 593,
      context: "review/ally-complete",
    })).resolves.toEqual({
      outcome: "required",
      baseRef: "master",
      requiredContexts: ["Check", "Runner policy", "review/ally-complete"],
      source: "ruleset",
    });
    expect(seen.some((url) => url.endsWith("/repos/Blockcast/hang-mmt-fec/rules/branches/master"))).toBe(true);
  });

  it("reports not_required and names what IS required there", async () => {
    setCreds();
    stubFetch({
      branch: {
        body: { protected: true, protection: { enabled: true, required_status_checks: { contexts: ["verify"] } } },
      },
    });

    await expect(githubGetPrRequiredStatusContext({
      repoFullName: "Blockcast/paperclip",
      prNumber: 1867,
      context: "review/ally-complete",
    })).resolves.toEqual({
      outcome: "not_required",
      baseRef: "master",
      branchProtected: true,
      requiredContexts: ["verify"],
    });
  });

  it("unions the legacy contexts array with the current checks array", async () => {
    // A repo configured only through the newer API can come back with an empty
    // `contexts`. Reading `contexts` alone would report a genuinely required
    // check as unrequired — the one error direction that matters here.
    setCreds();
    stubFetch({
      branch: {
        body: {
          protected: true,
          protection: {
            enabled: true,
            required_status_checks: { contexts: [], checks: [{ context: "review/ally-complete", app_id: 1 }] },
          },
        },
      },
    });

    await expect(githubGetPrRequiredStatusContext({
      repoFullName: "Blockcast/penstock-llm-proxy-core",
      prNumber: 42,
      context: "review/ally-complete",
    })).resolves.toMatchObject({ outcome: "required" });
  });

  it("reports not_required with branchProtected false on an unprotected base", async () => {
    setCreds();
    stubFetch({ branch: { body: { protected: false } } });

    await expect(githubGetPrRequiredStatusContext({
      repoFullName: "Blockcast/onprem-k8s",
      prNumber: 9,
      context: "review/ally-complete",
    })).resolves.toEqual({
      outcome: "not_required",
      baseRef: "master",
      branchProtected: false,
      requiredContexts: [],
    });
  });

  it("unions both surfaces into requiredContexts when neither carries the context", async () => {
    setCreds();
    stubFetch({
      branch: {
        body: { protected: true, protection: { enabled: true, required_status_checks: { contexts: ["verify"] } } },
      },
      rules: {
        body: [{
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "Runner policy" }, { context: "verify" }] },
        }],
      },
    });

    await expect(githubGetPrRequiredStatusContext({
      repoFullName: "Blockcast/paperclip",
      prNumber: 1867,
      context: "review/ally-complete",
    })).resolves.toEqual({
      outcome: "not_required",
      baseRef: "master",
      branchProtected: true,
      requiredContexts: ["Runner policy", "verify"],
    });
  });

  it.each([
    { label: "no credentials", creds: false, stub: {}, reason: "missing_github_app_credentials", baseRef: undefined },
    {
      label: "the PR read fails",
      creds: true,
      stub: { pull: { status: 503 } },
      reason: "required_context_pull_request_http_503",
      baseRef: undefined,
    },
    {
      label: "the PR carries no base ref",
      creds: true,
      stub: { pull: { body: {} } },
      reason: "required_context_base_ref_missing",
      baseRef: undefined,
    },
    {
      label: "branch protection is unreadable",
      creds: true,
      stub: { branch: { status: 404 } },
      reason: "required_context_branch_http_404",
      baseRef: "master",
    },
    {
      // Classic said no and the second surface is unreadable, so "absent" is
      // unproven. This is the case that must not shortcut to `not_required`.
      label: "classic protection is empty and the ruleset read fails",
      creds: true,
      stub: { branch: { body: { protected: true } }, rules: { status: 500 } },
      reason: "required_context_rules_http_500",
      baseRef: "master",
    },
    {
      label: "the ruleset read returns a non-array body",
      creds: true,
      stub: { branch: { body: { protected: true } }, rules: { body: { message: "nope" } } },
      reason: "required_context_rules_body_missing",
      baseRef: "master",
    },
  ])("answers unknown, never not_required, when $label", async ({ creds, stub, reason, baseRef }) => {
    if (creds) setCreds();
    stubFetch(stub);

    await expect(githubGetPrRequiredStatusContext({
      repoFullName: "Blockcast/paperclip",
      prNumber: 1867,
      context: "review/ally-complete",
    })).resolves.toEqual(baseRef ? { outcome: "unknown", reason, baseRef } : { outcome: "unknown", reason });
  });
});

// `not_found` is the single lookup outcome that CLOSES an approval card, and closing
// is irreversible. GitHub answers 404 both for a deleted run and for a repository the
// installation cannot see, so the two must be told apart before that outcome is
// returned — otherwise revoking the App's access to a repo silently cancels every
// live deploy gate in it.
describe("githubGetWorkflowRun 404 disambiguation", () => {
  const stubFetch = (runStatus: number, repoStatus: number, repoBody: unknown = {}) => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes("/access_tokens")) {
        return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
      }
      if (u.includes("/actions/runs/")) {
        return jsonResponse({ message: "Not Found" }, false, runStatus);
      }
      return jsonResponse(repoBody, repoStatus >= 200 && repoStatus < 300, repoStatus);
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  it("reports not_found only once the repository is confirmed readable", async () => {
    setCreds();
    const fetchMock = stubFetch(404, 200, { full_name: "Blockcast/paperclip" });

    await expect(githubGetWorkflowRun({
      repoFullName: "Blockcast/paperclip",
      runId: 32372156837,
    })).resolves.toEqual({ outcome: "not_found" });

    // The repo probe is what makes the run's absence positive evidence.
    expect(fetchMock.mock.calls.some(([url]) => /\/repos\/Blockcast\/paperclip$/.test(String(url))))
      .toBe(true);
  });

  it.each([404, 403, 401])(
    "defers instead of closing when the repository answers %i",
    async (repoStatus) => {
      setCreds();
      stubFetch(404, repoStatus);

      await expect(githubGetWorkflowRun({
        repoFullName: "Blockcast/private-repo",
        runId: 1,
      })).resolves.toEqual({
        outcome: "error",
        retryable: false,
        reason: `workflow_run_repo_inaccessible_${repoStatus}`,
      });
    },
  );

  it("defers when the repository probe itself fails transiently", async () => {
    setCreds();
    stubFetch(404, 503);

    const result = await githubGetWorkflowRun({
      repoFullName: "Blockcast/paperclip",
      runId: 1,
    });
    expect(result).toMatchObject({ outcome: "error", retryable: true });
  });
});

describe("githubFetchPrHeadSha", () => {
  it("uses the installation token to resolve the complete current head", async () => {
    setCreds();
    const bodies: Array<{ variables?: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      const value = String(url);
      if (value.includes("/access_tokens")) return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
      // PEN-6341: resolved over GraphQL. The PR is still named -- as variables
      // rather than in the path -- so the identity assertion survives the move.
      expect(value).toBe("https://api.github.com/graphql");
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return jsonResponse({
        data: {
          repository: {
            pullRequest: { headRefOid: "ABCDEF1234567890ABCDEF1234567890ABCDEF12" },
          },
        },
      });
    }));

    await expect(githubFetchPrHeadSha({ repoFullName: "Blockcast/paperclip", prNumber: 1049 }))
      .resolves.toBe("abcdef1234567890abcdef1234567890abcdef12");
    expect(bodies).toHaveLength(1);
    expect(bodies[0].variables).toEqual({ owner: "Blockcast", name: "paperclip", number: 1049 });
  });
});

describe("githubHasCommitEvidence", () => {
  it("accepts a commit that exists in the configured GitHub installation", async () => {
    setCreds();
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
      if (String(url).includes("/access_tokens")) {
        return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
      }
      return jsonResponse({ sha: "abcdef1234567" });
    }));

    await expect(githubHasCommitEvidence({
      repoFullName: "Blockcast/paperclip",
      sha: "abcdef1234567",
    })).resolves.toEqual({ found: true });
  });

  it("rejects a commit URL that GitHub cannot resolve", async () => {
    setCreds();
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
      if (String(url).includes("/access_tokens")) {
        return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
      }
      return jsonResponse({ message: "No commit found for SHA" }, false, 422);
    }));

    await expect(githubHasCommitEvidence({
      repoFullName: "Blockcast/paperclip",
      sha: "abcdef1234567",
    })).resolves.toEqual({ found: false });
  });

  it("keeps transport failures retryable", async () => {
    setCreds();
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
      if (String(url).includes("/access_tokens")) {
        return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
      }
      return jsonResponse({ message: "unavailable" }, false, 503);
    }));

    await expect(githubHasCommitEvidence({
      repoFullName: "Blockcast/paperclip",
      sha: "abcdef1234567",
    })).resolves.toEqual({ error: "commit_http_503" });
  });
});

// An empty stacked-child enumeration is only trustworthy while the merged head
// branch still exists: once GitHub deletes it, it auto-retargets every child
// away from `?base=` (BLO-29856). `exists` is the one answer that lets the
// fan-out stay quiet, so no failed read may produce it.
describe("githubResolveBranchState", () => {
  const stubBranchResponse = (response: () => Response) => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).includes("/access_tokens")) {
        return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
      }
      return response();
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  it("reads a readable branch as exists, encoding a slashed branch name", async () => {
    setCreds();
    const fetchMock = stubBranchResponse(() => jsonResponse({ name: "se/base" }));

    await expect(githubResolveBranchState({
      repoFullName: "Blockcast/paperclip",
      branch: "se/base",
    })).resolves.toBe("exists");
    expect(fetchMock.mock.calls.some(([url]) =>
      String(url).endsWith("/repos/Blockcast/paperclip/branches/se%2Fbase"))).toBe(true);
  });

  it("reads a 404 as deleted, so an empty enumeration is not taken as no children", async () => {
    setCreds();
    stubBranchResponse(() => jsonResponse({ message: "Branch not found" }, false, 404));

    await expect(githubResolveBranchState({
      repoFullName: "Blockcast/paperclip",
      branch: "se/base",
    })).resolves.toBe("deleted");
  });

  it("returns unknown, never exists, when the branch cannot be read", async () => {
    setCreds();
    stubBranchResponse(() => jsonResponse({ message: "unavailable" }, false, 503));
    await expect(githubResolveBranchState({ repoFullName: "Blockcast/paperclip", branch: "se/base" }))
      .resolves.toBe("unknown");

    stubBranchResponse(() => {
      throw new Error("socket hang up");
    });
    await expect(githubResolveBranchState({ repoFullName: "Blockcast/paperclip", branch: "se/base" }))
      .resolves.toBe("unknown");

    clearCreds();
    _resetInstallationTokenCache();
    await expect(githubResolveBranchState({ repoFullName: "Blockcast/paperclip", branch: "se/base" }))
      .resolves.toBe("unknown");
  });
});

describe("githubHasReviewerEvidenceForPr", () => {
  const repoFullName = "Blockcast/trafficcontrol";
  const prNumber = 752;
  const headSha = "45eb633e348a826f43dc68b0c25fe83a96300cea";

  function stubGithub(routes: {
    reviews?: unknown[];
    /** A hand-written GraphQL envelope, for the shapes `reviews` cannot express. */
    reviewsEnvelope?: unknown;
    /** Every reviews page reports another one, to exercise the page cap. */
    reviewsAlwaysMore?: boolean;
    reviewsStatus?: number;
    reviewsBody?: unknown;
    reviewsHeaders?: Record<string, string>;
    comments?: unknown[];
    prHead?: string;
    compares?: Record<string, string>;
  }) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: unknown) => {
        const u = String(url);
        if (u.includes("/access_tokens")) return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
        if (u.includes("/compare/")) {
          const segment = decodeURIComponent(u.split("/compare/")[1]!.split("?")[0]!);
          const status = routes.compares?.[segment];
          return status ? jsonResponse({ status }) : jsonResponse({}, false, 404);
        }
        // PEN-6341 item 2: the reviews pager is GraphQL now, alongside the
        // pull-request FIELD read the previous slice moved. Both arrive on
        // `/graphql` and are told apart by the document, not the URL.
        if (u.endsWith("/graphql")) {
          if (isReviewsQuery(init)) {
            if (routes.reviewsEnvelope !== undefined) return jsonResponse(routes.reviewsEnvelope);
            if (routes.reviewsStatus && routes.reviewsStatus >= 400) {
              return jsonResponse(
                routes.reviewsBody ?? {},
                false,
                routes.reviewsStatus,
                routes.reviewsHeaders,
              );
            }
            return jsonResponse(
              graphQlReviewsEnvelope(routes.reviews ?? [], {
                hasNextPage: routes.reviewsAlwaysMore === true,
                endCursor: routes.reviewsAlwaysMore === true ? "cursor" : null,
              }),
            );
          }
          return jsonResponse({
            data: { repository: { pullRequest: { headRefOid: routes.prHead ?? null } } },
          });
        }
        if (u.includes("/pulls/")) throw new Error(`REST pull-request read regressed: ${u}`);
        if (u.includes("/issues/") && u.includes("/comments")) return jsonResponse(routes.comments ?? []);
        throw new Error(`unexpected url ${u}`);
      }),
    );
  }

  it("errors (no_token) when creds are absent so the caller falls back", async () => {
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      error: "no_token",
    });
  });

  it("rejects a bare-user reviewer configuration before querying GitHub", async () => {
    setCreds();
    h.cfg.prReviewerBotLogin = "allyblockcast";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      error: "bot_login_not_app_form",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("finds an approved bot review at the exact head commit", async () => {
    setCreds();
    stubGithub({
      reviews: [{ user: { login: "allyblockcast[bot]" }, commit_id: headSha, state: "APPROVED" }],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: true,
      via: "review",
    });
  });

  // BLO-28920: an exact-head COMMENTED review from the App IS valid run-output
  // attestation. Requiring APPROVED here was structurally unsatisfiable —
  // GitHub bars a PR author from approving its own PR, and agent PRs are
  // App-authored — so reviewer runs that had genuinely posted were failed
  // `pr_review_output_missing` and retried in a paid loop.
  it("accepts an exact-head COMMENTED App review as reviewer evidence", async () => {
    setCreds();
    stubGithub({
      reviews: [{ user: { login: "allyblockcast[bot]" }, commit_id: headSha, state: "COMMENTED" }],
    });

    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: true,
      via: "review",
    });
  });

  // BLO-29711 guard. The comment-review gate deliberately SKIPS `DISMISSED`
  // (a withdrawn verdict must not drive a merge status), and the temptation is
  // to "make these consistent". Do not: this function asks whether a review run
  // happened, and a dismissed review still happened. Tightening it here is the
  // BLO-28920 regression — reviewer runs false-failed `pr_review_output_missing`
  // and retried in a paid loop (~66 runs / 3h). The asymmetry is the design.
  it("still accepts an exact-head DISMISSED App review as run-output attestation", async () => {
    setCreds();
    stubGithub({
      reviews: [{ user: { login: "allyblockcast[bot]" }, commit_id: headSha, state: "DISMISSED" }],
    });

    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: true,
      via: "review",
    });
  });

  // BLO-35545. `reviews[].commit_id` is MUTABLE: GitHub re-anchors it forward
  // onto the new head when the branch is updated, so comparing it to the head
  // fails OPEN — it accepts a review that never saw the code being credited.
  // Real instance this is modelled on, `pim-multicast-gateway#3354` review
  // 5318980026: APPROVED, `commit_id` equal to the then-head 9ff2afac, body
  // attesting c01651f5 — six commits back — on a human-authored PR, which is
  // what puts an App APPROVED review in front of this predicate at all.
  it("BLO-35545: rejects a review whose body attests a head different from commit_id", async () => {
    setCreds();
    const attestedOther = "c01651f54681fca1a55ba93e60c36554110d3149";
    stubGithub({
      reviews: [
        {
          user: { login: "allyblockcast[bot]" },
          commit_id: headSha,
          state: "APPROVED",
          body: `## Ally — Consolidated PR Review\n\nReviewed head: ${attestedOther}\n\n0 Critical / 0 Important.`,
        },
      ],
    });

    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: false,
    });
  });

  // The other direction of the same disagreement rule: the body is immutable,
  // so it is believed when it AGREES too. A review whose commit_id lags the
  // head but which states it read the head is still evidence.
  it("BLO-35545: credits a review attesting this head even when commit_id names another", async () => {
    setCreds();
    stubGithub({
      reviews: [
        {
          user: { login: "allyblockcast[bot]" },
          commit_id: "1111111111111111111111111111111111111111",
          state: "COMMENTED",
          body: `## Ally — Consolidated PR Review\n\nReviewed head: ${headSha}\n\n0 Critical / 0 Important.`,
        },
      ],
    });

    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: true,
      via: "review",
    });
  });

  // The liveness carve-out, and the reason this is a disagreement rule rather
  // than an absence rule. A markerless review at head must keep passing:
  // requiring an attestation here is BLO-28920 (~66 paid retries in 3h).
  it("BLO-35545: still credits a markerless COMMENTED review at head (liveness carve-out)", async () => {
    setCreds();
    stubGithub({
      reviews: [
        {
          user: { login: "allyblockcast[bot]" },
          commit_id: headSha,
          state: "COMMENTED",
          body: "Looks fine to me.",
        },
      ],
    });

    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: true,
      via: "review",
    });
  });

  // Rejection is per review, never across the set. #3354 carried three honest
  // COMMENTED reviews alongside the one lying APPROVED review; one bad row must
  // not suppress a good one at the same head.
  it("BLO-35545: one mis-attesting review does not suppress an honest review at head", async () => {
    setCreds();
    stubGithub({
      reviews: [
        {
          user: { login: "allyblockcast[bot]" },
          commit_id: headSha,
          state: "APPROVED",
          body: `## Ally — Consolidated PR Review\n\nReviewed head: c01651f54681fca1a55ba93e60c36554110d3149\n`,
        },
        {
          user: { login: "allyblockcast[bot]" },
          commit_id: headSha,
          state: "COMMENTED",
          body: "No marker here.",
        },
      ],
    });

    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: true,
      via: "review",
    });
  });

  // An ambiguous body is not a verdict. `extractAllyReviewedHeadSha` returns
  // null for two attestations, so the row falls to the unchanged commit_id arm
  // rather than being rejected on a guess.
  it("BLO-35545: two attestations are ambiguous, so the commit_id arm still applies", async () => {
    setCreds();
    stubGithub({
      reviews: [
        {
          user: { login: "allyblockcast[bot]" },
          commit_id: headSha,
          state: "APPROVED",
          body:
            "## Ally — Consolidated PR Review\n\n"
            + "Reviewed head: c01651f54681fca1a55ba93e60c36554110d3149\n"
            + "Reviewed head: 1111111111111111111111111111111111111111\n",
        },
      ],
    });

    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: true,
      via: "review",
    });
  });

  it("does not let an approved same-slug user-seat review satisfy the App gate", async () => {
    setCreds();
    stubGithub({
      reviews: [
        {
          user: { login: "allyblockcast" },
          commit_id: headSha,
          state: "APPROVED",
          body: `## Ally — Consolidated PR Review\n\nReviewed head: ${headSha}\n\nNo findings.`,
        },
      ],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: false,
    });
  });

  it("BLO-22574: rejects a forged consolidated comment from a non-reviewer author at the exact head", async () => {
    setCreds();
    // The comment surface is matched on a prose heading, so identity is the
    // only thing standing between it and a forgery. An arbitrary actor who can
    // comment on the PR reproduces the canonical body and the exact-head
    // attestation verbatim; it must still not count as review evidence.
    stubGithub({
      reviews: [],
      comments: [
        {
          user: { login: "someone-else" },
          body: `## Ally — Consolidated PR Review\n\nReviewed head: ${headSha}\n\nNo findings.`,
        },
      ],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: false,
    });
  });

  it("BLO-22574: rejects a forged consolidated comment from the same-slug user seat", async () => {
    setCreds();
    // The user-seat login `allyblockcast` is a DIFFERENT actor from the App
    // `allyblockcast[bot]`, and `githubReviewerIdentityMatches` accepts only
    // `<slug>[bot]` / `app/<slug>`. So the seat is credited on NEITHER surface,
    // whatever the review state: see the sibling case above asserting that even
    // an APPROVED seat review at the exact head does not satisfy this gate.
    stubGithub({
      reviews: [],
      comments: [
        {
          user: { login: "allyblockcast" },
          body: `## Ally — Consolidated PR Review\n\nReviewed head: ${headSha}\n\nNo findings.`,
        },
      ],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: false,
    });
  });

  it("BLO-22574: rejects a canonical bot comment whose attestation is a truncated SHA", async () => {
    setCreds();
    // A malformed attestation must be distinguishable from a valid one and fail
    // closed: a short SHA does not prove which tree was reviewed, so crediting
    // it would satisfy the gate on unproven evidence.
    stubGithub({
      reviews: [],
      comments: [
        {
          user: { login: "allyblockcast[bot]" },
          body: `## Ally — Consolidated PR Review\n\nReviewed head: ${headSha.slice(0, 8)}\n\nNo findings.`,
        },
      ],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: false,
    });
  });

  // BLO-32695 cross-reader agreement. This reader and the merge gate resolve
  // the attested tree from the same body, so a body one credits the other must
  // not read as "no review at head". Before this, each carried its own prose
  // regexes and #1675 — a real clean review whose attestation line trails a
  // parenthetical — was invisible here while the gate credited its block.
  it("BLO-32695: credits a block-backed review whose prose attestation trails a parenthetical", async () => {
    setCreds();
    stubGithub({
      reviews: [],
      comments: [
        {
          user: { login: "allyblockcast[bot]" },
          body: [
            "## Ally — Consolidated PR Review",
            "",
            `Reviewed head: ${headSha} (unchanged since my last pass — no new commits)`,
            "",
            `<!-- ally-verdict:1`,
            JSON.stringify({
              head: headSha,
              findings: { critical: 0, important: 0, suggestions: 0 },
            }),
            "-->",
          ].join("\n"),
        },
      ],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: true,
      via: "comment",
    });
  });

  it("BLO-32695: still fails closed when the block and a clean prose line disagree", async () => {
    setCreds();
    // The asymmetry is the design: an unreadable prose line falls back to the
    // block, but a *readable* one naming another tree is two conflicting
    // claims and must not credit either.
    stubGithub({
      reviews: [],
      comments: [
        {
          user: { login: "allyblockcast[bot]" },
          body: [
            "## Ally — Consolidated PR Review",
            "",
            `Reviewed head: ${"1".repeat(40)}`,
            "",
            `<!-- ally-verdict:1`,
            JSON.stringify({
              head: headSha,
              findings: { critical: 0, important: 0, suggestions: 0 },
            }),
            "-->",
          ].join("\n"),
        },
      ],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: false,
    });
  });

  it("accepts the App-prefixed reviewer identity variant", async () => {
    setCreds();
    stubGithub({
      reviews: [{ user: { login: "app/allyblockcast" }, commit_id: headSha, state: "APPROVED" }],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: true,
      via: "review",
    });
  });

  // BLO-28920: Ally posts on either surface and each is individually blind to
  // the other — a comment-shaped review files no review object at all, so a PR
  // it demonstrably reviewed reports zero formal reviews.
  it("accepts a canonical exact-head App issue comment as reviewer evidence", async () => {
    setCreds();
    stubGithub({
      reviews: [],
      comments: [
        {
          user: { login: "allyblockcast[bot]" },
          body: `## Ally — Consolidated PR Review\n\nReviewed head: ${headSha}\n\nNo findings.`,
        },
      ],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: true,
      via: "comment",
    });
  });

  it("rejects a canonical App issue comment attesting to a different head", async () => {
    setCreds();
    stubGithub({
      reviews: [],
      comments: [
        {
          user: { login: "allyblockcast[bot]" },
          body: "## Ally — Consolidated PR Review\n\nReviewed head: deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n\nNo findings.",
        },
      ],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: false,
    });
  });

  it("rejects an App comment that merely quotes the head without the canonical heading", async () => {
    setCreds();
    stubGithub({
      reviews: [],
      comments: [{ user: { login: "allyblockcast[bot]" }, body: `@ally please review at head ${headSha}` }],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: false,
    });
  });

  it("resolves a missing wake head and requires an approved App review at that exact current head", async () => {
    setCreds();
    stubGithub({
      prHead: headSha,
      reviews: [{ user: { login: "allyblockcast[bot]" }, commit_id: headSha, state: "APPROVED" }],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha: null })).resolves.toEqual({
      found: true,
      via: "review",
    });
  });

  it("fails closed when neither the wake nor GitHub provides a required head", async () => {
    setCreds();
    stubGithub({
      reviews: [{ user: { login: "allyblockcast[bot]" }, commit_id: null, state: "APPROVED" }],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha: null })).resolves.toEqual({
      found: false,
    });
  });

  it("returns not-found when the resolved PR head has no approved App review", async () => {
    setCreds();
    stubGithub({
      prHead: headSha,
      reviews: [],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha: null })).resolves.toEqual({
      found: false,
    });
  });

  it("does not match a review by a different author or at a different head", async () => {
    setCreds();
    stubGithub({
      reviews: [
        { user: { login: "someone-else" }, commit_id: headSha, state: "APPROVED" },
        {
          user: { login: "allyblockcast[bot]" },
          commit_id: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
          state: "APPROVED",
        },
      ],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: false,
    });
  });

  const DESCENDANT = "aaaaaaaa1111111111111111111111111111aaaa";

  it("does not let an approved App review at a descendant head satisfy the exact-head App gate", async () => {
    setCreds();
    stubGithub({
      reviews: [{ user: { login: "allyblockcast[bot]" }, commit_id: DESCENDANT, state: "APPROVED" }],
      compares: { [`${headSha}...${DESCENDANT}`]: "ahead" },
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      found: false,
    });
  });

  it("returns an error on a non-OK reviews response (caller keeps heuristic verdict)", async () => {
    setCreds();
    stubGithub({ reviewsStatus: 500 });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      error: "reviews_http_500",
    });
  });

  // PEN-6341 item 2 narrowed this, deliberately and with nothing load-bearing
  // behind it. The REST pager told a rate-limited 403 from any other 403 by
  // reading the response headers; `ghGraphQlQuery` does not hand back the
  // `Response`, so a rate limit now records `reviews_http_403`. Nothing
  // consumed the distinction: the REST path computed a `retryable` flag beside
  // the reason and `listReviewerSurface` DISCARDED it, returning only
  // `{ error: reason }`, and every caller of this predicate fails closed on ANY
  // `{error}`. What is still asserted is the part that matters -- a refused
  // read is an error, never a `{found:false}` that reads as "nobody reviewed".
  it("reports a rate-limited review fetch as an error rather than a negative", async () => {
    setCreds();
    stubGithub({
      reviewsStatus: 403,
      reviewsBody: { message: "You have exceeded a secondary rate limit" },
      reviewsHeaders: { "retry-after": "30" },
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha })).resolves.toEqual({
      error: "reviews_http_403",
    });
  });

  // BLO-28920 replay: the exact GitHub state of run f3a02829-6322-4632-b684-
  // 564e96bc14f3 (task pr_review:Blockcast/linux-amt:178), which was failed
  // `pr_review_output_missing` 37s after the App posted a valid exact-head
  // review. Captured from the live API on 2026-08-19. The four cases below are
  // the acceptance matrix: only (a) may pass.
  describe("BLO-28920 replay — Blockcast/linux-amt#178", () => {
    const AMT_REPO = "Blockcast/linux-amt";
    const AMT_PR = 178;
    const AMT_HEAD = "31559035ce8297a2a33a0e541288e198d19fb166";
    const AMT_STALE_HEAD = "b599c8f3aa1f4a0f9d2b6c7e8a5d4c3b2a1f0e9d";

    it("(a) accepts the Bot COMMENTED review at the exact head", async () => {
      setCreds();
      stubGithub({
        reviews: [
          { user: { login: "allyblockcast[bot]" }, commit_id: AMT_STALE_HEAD, state: "COMMENTED" },
          { user: { login: "allyblockcast[bot]" }, commit_id: AMT_HEAD, state: "COMMENTED" },
        ],
      });
      await expect(
        githubHasReviewerEvidenceForPr({ repoFullName: AMT_REPO, prNumber: AMT_PR, headSha: AMT_HEAD }),
      ).resolves.toEqual({ found: true, via: "review" });
    });

    it("(b) rejects a Bot COMMENTED review only at a stale head", async () => {
      setCreds();
      stubGithub({
        reviews: [{ user: { login: "allyblockcast[bot]" }, commit_id: AMT_STALE_HEAD, state: "COMMENTED" }],
      });
      await expect(
        githubHasReviewerEvidenceForPr({ repoFullName: AMT_REPO, prNumber: AMT_PR, headSha: AMT_HEAD }),
      ).resolves.toEqual({ found: false });
    });

    it("(c) rejects a User-hat review from the same slug at the exact head", async () => {
      setCreds();
      stubGithub({
        reviews: [
          {
            user: { login: "allyblockcast" },
            commit_id: AMT_HEAD,
            state: "APPROVED",
            body: `## Ally — Consolidated PR Review\n\nReviewed head: ${AMT_HEAD}\n`,
          },
        ],
      });
      await expect(
        githubHasReviewerEvidenceForPr({ repoFullName: AMT_REPO, prNumber: AMT_PR, headSha: AMT_HEAD }),
      ).resolves.toEqual({ found: false });
    });

    it("(d) rejects a PR with no review on either surface", async () => {
      setCreds();
      stubGithub({ reviews: [], comments: [] });
      await expect(
        githubHasReviewerEvidenceForPr({ repoFullName: AMT_REPO, prNumber: AMT_PR, headSha: AMT_HEAD }),
      ).resolves.toEqual({ found: false });
    });

    // (e) A PENDING review is an unsubmitted draft, returned by GitHub only to
    // the identity that created it — this App — and it already carries a
    // commit_id. The MCP flow is `create pending` -> `add comments` -> `submit`,
    // so a run that dies mid-flow leaves exactly this shape. Accepting it would
    // let that run self-attest and defeat (d) on the one path that matters.
    it("(e) rejects a PENDING (unsubmitted draft) Bot review at the exact head", async () => {
      setCreds();
      stubGithub({
        reviews: [{ user: { login: "allyblockcast[bot]" }, commit_id: AMT_HEAD, state: "PENDING" }],
        comments: [],
      });
      await expect(
        githubHasReviewerEvidenceForPr({ repoFullName: AMT_REPO, prNumber: AMT_PR, headSha: AMT_HEAD }),
      ).resolves.toEqual({ found: false });
    });

    // A DISMISSED review still happened; it was only disposed of afterwards. It
    // is real run output and must keep attesting, so the PENDING guard above
    // must not be widened into a general "only these states" allowlist.
    it("(e2) still accepts a DISMISSED Bot review at the exact head", async () => {
      setCreds();
      stubGithub({
        reviews: [{ user: { login: "allyblockcast[bot]" }, commit_id: AMT_HEAD, state: "DISMISSED" }],
      });
      await expect(
        githubHasReviewerEvidenceForPr({ repoFullName: AMT_REPO, prNumber: AMT_PR, headSha: AMT_HEAD }),
      ).resolves.toEqual({ found: true, via: "review" });
    });

    // (f) Exhausting the page cap must surface an error, never a truncated
    // `{found:false}`. A silent truncation would re-raise
    // pr_review_output_missing and post a false "reviewer never finished"
    // status — reproducing BLO-28920, gated on thread length instead of state.
    it("(f) errors rather than reporting a truncated negative when reviews paginate past the cap", async () => {
      setCreds();
      // GraphQL reports another page through `pageInfo.hasNextPage` rather than
      // by returning a full one, so the cap is exercised by a connection that
      // never says it is finished.
      stubGithub({
        reviews: [{ user: { login: "someone-else" }, commit_id: AMT_STALE_HEAD, state: "COMMENTED" }],
        reviewsAlwaysMore: true,
        comments: [],
      });
      await expect(
        githubHasReviewerEvidenceForPr({ repoFullName: AMT_REPO, prNumber: AMT_PR, headSha: AMT_HEAD }),
      ).resolves.toEqual({ error: "reviews_pagination_exhausted" });
    });

    // (f3)-(f5) PEN-6341 item 2. The GraphQL pager has three ways to hand back
    // nothing that are NOT "this pull request has no reviews", and every one of
    // them must reach the caller as `{error}`. An `{found:false}` here is the
    // BLO-28920 shape again: it reads as "the reviewer never finished" and
    // re-raises `pr_review_output_missing` on a PR that may well be reviewed.
    // Each was confirmed reachable by inverting the production branch and
    // watching exactly these tests red.
    it("(f3) errors when the pull request node is absent rather than reporting no reviews", async () => {
      setCreds();
      stubGithub({
        reviewsEnvelope: { data: { repository: { pullRequest: null } } },
        comments: [],
      });
      await expect(
        githubHasReviewerEvidenceForPr({ repoFullName: AMT_REPO, prNumber: AMT_PR, headSha: AMT_HEAD }),
      ).resolves.toEqual({ error: "reviews_pull_request_absent" });
    });

    it("(f4) errors when the connection carries no node array", async () => {
      setCreds();
      stubGithub({
        reviewsEnvelope: {
          data: { repository: { pullRequest: { reviews: { pageInfo: { hasNextPage: false }, nodes: null } } } },
        },
        comments: [],
      });
      await expect(
        githubHasReviewerEvidenceForPr({ repoFullName: AMT_REPO, prNumber: AMT_PR, headSha: AMT_HEAD }),
      ).resolves.toEqual({ error: "reviews_payload_malformed" });
    });

    // PEN-6341 item 2 (deferred nit, `#3768`). An unknown PR number answers
    // HTTP 200 with an `errors` entry, so it never reaches the `http_*` arms;
    // `ghGraphQlQuery` folds every entry into one `graphql_errors` reason. An
    // all-`NOT_FOUND` set is the one shape that means what REST's 404 meant.
    it("(f6) names an all-NOT_FOUND error set rather than folding it into graphql_errors", async () => {
      setCreds();
      stubGithub({
        reviewsEnvelope: {
          data: null,
          errors: [{ type: "NOT_FOUND", message: "Could not resolve to a PullRequest with the number of 1." }],
        },
        comments: [],
      });
      await expect(
        githubHasReviewerEvidenceForPr({ repoFullName: AMT_REPO, prNumber: AMT_PR, headSha: AMT_HEAD }),
      ).resolves.toEqual({ error: "reviews_not_found" });
    });

    it("(f7) does NOT name a MIXED error set, where NOT_FOUND is only part of the story", async () => {
      // A FORBIDDEN field alongside it means the repository may well exist and
      // simply not be fully readable. Calling that `not_found` would be a
      // confident claim built out of a partial one.
      setCreds();
      stubGithub({
        reviewsEnvelope: {
          data: null,
          errors: [{ type: "NOT_FOUND", message: "nope" }, { type: "FORBIDDEN", message: "nope" }],
        },
        comments: [],
      });
      await expect(
        githubHasReviewerEvidenceForPr({ repoFullName: AMT_REPO, prNumber: AMT_PR, headSha: AMT_HEAD }),
      ).resolves.toEqual({ error: "reviews_graphql_errors" });
    });

    it("(f8) does NOT name a set carrying a type it could not read", async () => {
      // `ghGraphQlQuery` keeps a `null` for a row with no readable `type` —
      // GitHub's query-timeout error is one — and "a type we could not read"
      // is not "no such pull request". This is the positive-assertion arm.
      setCreds();
      stubGithub({
        reviewsEnvelope: {
          data: null,
          errors: [{ type: "NOT_FOUND", message: "nope" }, { message: "timed out" }],
        },
        comments: [],
      });
      await expect(
        githubHasReviewerEvidenceForPr({ repoFullName: AMT_REPO, prNumber: AMT_PR, headSha: AMT_HEAD }),
      ).resolves.toEqual({ error: "reviews_graphql_errors" });
    });

    it("(f5) errors when another page is promised but no cursor can reach it", async () => {
      setCreds();
      stubGithub({
        reviewsEnvelope: {
          data: {
            repository: {
              pullRequest: { reviews: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] } },
            },
          },
        },
        comments: [],
      });
      await expect(
        githubHasReviewerEvidenceForPr({ repoFullName: AMT_REPO, prNumber: AMT_PR, headSha: AMT_HEAD }),
      ).resolves.toEqual({ error: "reviews_cursor_missing" });
    });

    it("(f2) errors rather than reporting a truncated negative when comments paginate past the cap", async () => {
      setCreds();
      const fullPage = Array.from({ length: 100 }, () => ({
        user: { login: "someone-else" },
        body: "not a review",
      }));
      stubGithub({ reviews: [], comments: fullPage });
      await expect(
        githubHasReviewerEvidenceForPr({ repoFullName: AMT_REPO, prNumber: AMT_PR, headSha: AMT_HEAD }),
      ).resolves.toEqual({ error: "comments_pagination_exhausted" });
    });

    // Ally emits the bare 40-hex form today, but AGENTS.md documents a
    // backticked variant; tolerate both so a formatting change cannot make
    // comment-mode reviews silently invisible.
    it("(g) accepts a backticked `Reviewed head:` attestation", async () => {
      setCreds();
      stubGithub({
        reviews: [],
        comments: [
          {
            user: { login: "allyblockcast[bot]" },
            body: `## Ally — Consolidated PR Review\n\nReviewed head: \`${AMT_HEAD}\`\n`,
          },
        ],
      });
      await expect(
        githubHasReviewerEvidenceForPr({ repoFullName: AMT_REPO, prNumber: AMT_PR, headSha: AMT_HEAD }),
      ).resolves.toEqual({ found: true, via: "comment" });
    });
  });
});

/**
 * PEN-6341 item 2 slice 4: the SHA-scoped peer enumeration pages, and its
 * resolve-shortfall arm has to be computed against the rows NOT YET READ.
 *
 * Caught by Ally on `#3804` as an Important finding, and only a MULTI-PAGE
 * case can find it: comparing `totalCount` against one page's rows is exactly
 * right on page 1 and scores every later page short, so every single-page
 * fixture agrees with the broken form. It fails CLOSED -- the gate withholds
 * its green rather than publishing a false one -- which is what keeps it
 * invisible: a head with more than one page of associated pull requests could
 * never enumerate, and every webhook returned the same refusal.
 */
describe("githubListOpenPullRequestsForHeadSha paging (PEN-6341)", () => {
  const repoFullName = "Blockcast/paperclip";
  const SHA = "44d8a0abf47d975aef78620239b1e9e1f85b04d9";
  const OTHER_SHA = "0b1c2d3e4f5061728394a5b6c7d8e9f001122334";

  /**
   * Rows the filter DROPS: closed, merged, or open at a different head. The
   * connection has no `states:` filter, so this is the ordinary shape of a
   * page rather than an edge case, and it is the only shape that can tell a
   * raw offset from a filtered one.
   */
  function droppedNodes(count: number, startNumber: number) {
    return Array.from({ length: count }, (_, index) => {
      const number = startNumber + index;
      const row = { number, url: `https://github.com/${repoFullName}/pull/${number}` };
      if (index % 3 === 0) return { ...row, state: "CLOSED", headRefOid: OTHER_SHA };
      if (index % 3 === 1) return { ...row, state: "MERGED", headRefOid: SHA };
      return { ...row, state: "OPEN", headRefOid: OTHER_SHA };
    });
  }

  function peerNodes(count: number, startNumber: number) {
    return Array.from({ length: count }, (_, index) => ({
      number: startNumber + index,
      url: `https://github.com/${repoFullName}/pull/${startNumber + index}`,
      state: "OPEN",
      headRefOid: SHA,
    }));
  }

  /** Two pages: 100 then 50, over a connection of `totalCount` 150. */
  function stubPages(opts: { firstPageNodes?: unknown[]; secondPageNodes?: unknown[] } = {}) {
    setCreds();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const value = String(url);
        if (value.includes("/access_tokens")) {
          return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
        }
        if (value.includes("/commits/")) throw new Error(`REST peer enumeration regressed: ${value}`);
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          variables?: { cursor?: string | null };
        };
        const first = body.variables?.cursor === null || body.variables?.cursor === undefined;
        const nodes = first
          ? (opts.firstPageNodes ?? peerNodes(100, 1000))
          : (opts.secondPageNodes ?? peerNodes(50, 1100));
        return jsonResponse({
          data: {
            repository: {
              object: {
                associatedPullRequests: {
                  totalCount: 150,
                  pageInfo: { hasNextPage: first, endCursor: first ? "cursor-1" : null },
                  nodes,
                },
              },
            },
          },
        });
      }),
    );
  }

  it("follows the cursor and returns every peer across both pages", async () => {
    stubPages();
    const result = await githubListOpenPullRequestsForHeadSha({ repoFullName, sha: SHA });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.pullRequests).toHaveLength(150);
  });

  it("offsets page 2 by the RAW rows read, not by the ones that survived the filter", async () => {
    // Page 1 is 100 raw rows of which only 3 are OPEN at this head. Offsetting
    // by the FILTERED count tells page 2 it owes min(150 - 3, 100) = 100 rows;
    // it renders its 50 and is refused `..._malformed`. Offsetting by the raw
    // 100 asks for the 50 that are actually left. Every other fixture here has
    // all 100 rows survive the filter, which is exactly why they agree with
    // both forms.
    stubPages({ firstPageNodes: [...peerNodes(3, 1000), ...droppedNodes(97, 2000)] });
    const result = await githubListOpenPullRequestsForHeadSha({ repoFullName, sha: SHA });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.pullRequests).toHaveLength(53);
  });

  it("still refuses a page the token could not fully resolve", async () => {
    // The arm must keep firing after the arithmetic fix: page 2 owes 50 rows
    // and renders 40 plus 10 unresolvable nulls.
    stubPages({ secondPageNodes: [...peerNodes(40, 1100), ...Array.from({ length: 10 }, () => null)] });
    const result = await githubListOpenPullRequestsForHeadSha({ repoFullName, sha: SHA });
    expect(result).toEqual({ error: "open_pull_requests_at_head_malformed" });
  });
});

// BLO-19528, Ally review of #1760. Foreign-commit notification is only as good
// as the commit listing it reads, and GitHub truncates that listing at 250
// without saying so -- the page loop sees a short page and concludes it reached
// the end. A truncated read that reports itself complete turns "I could not
// check the older commits" into "there are no foreign commits", which is the
// exact silent-gap failure the notice exists to close.
describe("githubListPullRequestCommits truncation", () => {
  const repoFullName = "Blockcast/paperclip";
  const prNumber = 1760;

  function commitNodes(count: number, label: string) {
    return Array.from({ length: count }, (_, index) => ({
      commit: {
        oid: `${label}-${index}`,
        author: { email: `a${index}@blockcast.net`, name: `A${index}` },
        parents: { totalCount: 1 },
      },
    }));
  }

  /**
   * Serve `total` commits across 100-per-page GraphQL requests.
   *
   * PEN-6341 item 2 slice 4: this stubs the GRAPHQL document, not the REST
   * route, and the `/pulls/` arm below is a regression guard rather than a
   * fixture -- a transport migration's blast radius is the set of suites that
   * stub the TRANSPORT, and a double left in the old shape would make these
   * assertions a tautology about their own fixture.
   */
  function stubPages(total: number, opts: { cursorless?: boolean } = {}) {
    setCreds();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const value = String(url);
        if (value.includes("/access_tokens")) {
          return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
        }
        if (value.includes("/pulls/")) throw new Error(`REST PR-commits read regressed: ${value}`);
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          variables?: { cursor?: string | null };
        };
        const cursor = body.variables?.cursor ?? null;
        const pageIndex = cursor === null ? 0 : Number(cursor);
        const offset = pageIndex * 100;
        const count = Math.max(0, Math.min(100, total - offset));
        const hasNextPage = offset + count < total;
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                commits: {
                  totalCount: total,
                  pageInfo: {
                    hasNextPage,
                    endCursor: hasNextPage && opts.cursorless ? null : String(pageIndex + 1),
                  },
                  nodes: commitNodes(count, `p${pageIndex + 1}`),
                },
              },
            },
          },
        });
      }),
    );
  }

  it("flags a listing that lands on GitHub's 250-commit ceiling", async () => {
    // KEPT DELIBERATELY ACROSS THE TRANSPORT MOVE. Under REST this arm was
    // forced: 100, 100, 50 -- the 50 looked like a natural last page and only
    // the total gave the truncation away. GraphQL states `hasNextPage`, so the
    // inference is gone and this arm is now CONSERVATIVE rather than forced.
    // Dropping it would loosen a fail-closed input to a review-gate authorship
    // decision, and the specimen that would settle whether GraphQL caps at 250
    // too does not exist in either repo (max 16 commits over 200 recent PRs,
    // measured 2026-11-15). So behaviour stays byte-identical to REST.
    stubPages(GITHUB_PR_COMMITS_ENDPOINT_LIMIT);
    const result = await githubListPullRequestCommits({ repoFullName, prNumber });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    // The commits read are still returned -- a foreign commit among them must
    // still notify, so truncation is a diagnostic and not an error.
    expect(result.commits).toHaveLength(GITHUB_PR_COMMITS_ENDPOINT_LIMIT);
    expect(result.truncated).toBe(true);
  });

  it("does not flag a listing that ends before the ceiling", async () => {
    stubPages(150);
    const result = await githubListPullRequestCommits({ repoFullName, prNumber });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.commits).toHaveLength(150);
    expect(result.truncated).toBe(false);
  });

  it("flags a listing cut short by this reader's own page budget", async () => {
    // The arm the REST loop had to infer from a FULL last page. 301 commits
    // means page 3 comes back full with `hasNextPage` still true, so the cap
    // bites before the 250 ceiling does -- and the caller is told.
    stubPages(301);
    const result = await githubListPullRequestCommits({ repoFullName, prNumber });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.commits).toHaveLength(300);
    expect(result.truncated).toBe(true);
  });

  it("flags a 'there is more' the server gave no cursor to follow", async () => {
    // A cursorless hasNextPage cannot be paged. Stopping silently would report
    // a PREFIX as the whole listing, which is the one thing `truncated` exists
    // to stop.
    stubPages(150, { cursorless: true });
    const result = await githubListPullRequestCommits({ repoFullName, prNumber });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.commits).toHaveLength(100);
    expect(result.truncated).toBe(true);
  });

  it("fails closed on an unreadable pull request rather than reporting no commits", async () => {
    // `pullRequest: null` is REST's 404, and the REST reader made that an
    // error. An empty commit list would read as "this PR has no foreign
    // commits", which is the silent gap the notice exists to close.
    setCreds();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const value = String(url);
        if (value.includes("/access_tokens")) {
          return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
        }
        return jsonResponse({ data: { repository: { pullRequest: null } } });
      }),
    );
    const result = await githubListPullRequestCommits({ repoFullName, prNumber });
    expect(result).toEqual({ error: "pr_commits_not_found" });
  });
});

describe("githubGetLatestCommitStatusForContext (BLO-17456)", () => {
  const repoFullName = "Blockcast/hang";
  const sha = "45eb633e348a826f43dc68b0c25fe83a96300cea";
  const context = "review/ally-complete";

  it("paginates commit statuses until the target context is found", async () => {
    setCreds();
    const otherStatuses = Array.from({ length: 100 }, (_value, index) => ({
      context: `other/context-${index}`,
      state: "success",
      created_at: "2026-07-31T10:00:00Z",
    }));
    const fetchMock = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes("/access_tokens")) return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
      if (u.includes("/statuses?per_page=100&page=1")) return jsonResponse(otherStatuses);
      if (u.includes("/statuses?per_page=100&page=2")) {
        return jsonResponse([
          {
            context,
            state: "success",
            created_at: "2026-07-31T10:01:00Z",
            target_url: "https://github.com/Blockcast/hang/pull/7",
          },
        ]);
      }
      throw new Error(`unexpected url ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(githubGetLatestCommitStatusForContext({ repoFullName, sha, context })).resolves.toEqual({
      ok: true,
      status: {
        context,
        state: "success",
        createdAt: "2026-07-31T10:01:00Z",
        targetUrl: "https://github.com/Blockcast/hang/pull/7",
      },
    });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/statuses?")).length).toBe(2);
  });

  it("classifies 403 rate-limited status reads as retryable", async () => {
    setCreds();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const u = String(url);
        if (u.includes("/access_tokens")) return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
        if (u.includes("/statuses?")) {
          return jsonResponse({ message: "You have exceeded a secondary rate limit" }, false, 403);
        }
        throw new Error(`unexpected url ${u}`);
      }),
    );

    await expect(githubGetLatestCommitStatusForContext({ repoFullName, sha, context })).resolves.toMatchObject({
      ok: false,
      retryable: true,
      reason: "commit_status_read_rate_limited",
      statusCode: 403,
    });
  });
});

describe("githubPostCommitStatus (BLO-17456)", () => {
  const repoFullName = "Blockcast/hang";
  const sha = "45eb633e348a826f43dc68b0c25fe83a96300cea";
  const context = "review/ally-complete";

  function stubStatusPost(ok = true, status = 201) {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes("/access_tokens")) return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
      if (u.includes("/statuses/")) return jsonResponse({ id: 1 }, ok, status);
      throw new Error(`unexpected url ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("does not write when creds are absent, so an unmounted app never posts", async () => {
    const fetchMock = stubStatusPost();
    await expect(
      githubPostCommitStatus({ repoFullName, sha, context, state: "failure" }),
    ).resolves.toBe(false);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/statuses/"))).toBe(false);
  });

  it("POSTs state + context to the exact head SHA", async () => {
    setCreds();
    const fetchMock = stubStatusPost();
    await expect(
      githubPostCommitStatus({
        repoFullName,
        sha,
        context,
        state: "failure",
        description: "reviewer exhausted retries",
        targetUrl: "https://github.com/Blockcast/hang/pull/7",
      }),
    ).resolves.toBe(true);

    const post = fetchMock.mock.calls.find(([url]) => String(url).includes("/statuses/"));
    expect(String(post?.[0])).toContain(`/repos/${repoFullName}/statuses/${sha}`);
    const init = post?.[1] as { method?: string; body?: string };
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body ?? "{}")).toEqual({
      state: "failure",
      context,
      description: "reviewer exhausted retries",
      target_url: "https://github.com/Blockcast/hang/pull/7",
    });
  });

  it("omits description/target_url when not supplied", async () => {
    setCreds();
    const fetchMock = stubStatusPost();
    await githubPostCommitStatus({ repoFullName, sha, context, state: "failure", targetUrl: null });
    const post = fetchMock.mock.calls.find(([url]) => String(url).includes("/statuses/"));
    expect(JSON.parse((post?.[1] as { body?: string }).body ?? "{}")).toEqual({
      state: "failure",
      context,
    });
  });

  it("truncates the description to GitHub's 140-char limit", async () => {
    setCreds();
    const fetchMock = stubStatusPost();
    await githubPostCommitStatus({ repoFullName, sha, context, state: "failure", description: "x".repeat(200) });
    const post = fetchMock.mock.calls.find(([url]) => String(url).includes("/statuses/"));
    expect(JSON.parse((post?.[1] as { body?: string }).body ?? "{}").description).toHaveLength(140);
  });

  it("returns false on a non-OK write (e.g. the App lacks statuses:write)", async () => {
    setCreds();
    stubStatusPost(false, 403);
    await expect(
      githubPostCommitStatus({ repoFullName, sha, context, state: "failure" }),
    ).resolves.toBe(false);
  });

  it("classifies 403 rate-limited status writes as retryable", async () => {
    setCreds();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const u = String(url);
        if (u.includes("/access_tokens")) return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
        if (u.includes("/statuses/")) {
          return jsonResponse(
            { message: "API rate limit exceeded for installation" },
            false,
            403,
            { "x-ratelimit-remaining": "0" },
          );
        }
        throw new Error(`unexpected url ${u}`);
      }),
    );

    await expect(
      githubPostCommitStatusDetailed({ repoFullName, sha, context, state: "failure" }),
    ).resolves.toMatchObject({
      ok: false,
      retryable: true,
      reason: "commit_status_write_rate_limited",
      statusCode: 403,
    });
  });

  it("returns false rather than throwing when the write rejects", async () => {
    setCreds();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        if (String(url).includes("/access_tokens")) {
          return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
        }
        throw new Error("network down");
      }),
    );
    await expect(
      githubPostCommitStatus({ repoFullName, sha, context, state: "failure" }),
    ).resolves.toBe(false);
  });
});

describe("githubListIssueCommentsWithTimestamps", () => {
  const repoFullName = "Blockcast/paperclip";
  const prNumber = 1049;

  function commentPage(count: number, label: string) {
    return Array.from({ length: count }, (_, index) => ({
      user: { login: "allyblockcast[bot]" },
      body: `${label}-${index}`,
      created_at: "2026-08-04T20:09:19Z",
    }));
  }

  it("reads beyond the historical ten-page limit", async () => {
    setCreds();
    const pages = [
      ...Array.from({ length: 12 }, (_, index) => commentPage(100, `page-${index + 1}`)),
      commentPage(37, "page-13"),
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const value = String(url);
        if (value.includes("/access_tokens")) return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
        const page = Number(value.match(/[?&]page=(\d+)/)?.[1] ?? "1");
        return jsonResponse(pages[page - 1] ?? []);
      }),
    );

    await expect(githubListIssueCommentsWithTimestamps({ repoFullName, prNumber })).resolves.toHaveLength(1237);
  });

  it("fails closed rather than returning a partial history at the safety backstop", async () => {
    setCreds();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        if (String(url).includes("/access_tokens")) {
          return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
        }
        return jsonResponse(commentPage(100, "full"));
      }),
    );

    await expect(githubListIssueCommentsWithTimestamps({ repoFullName, prNumber })).resolves.toBeNull();
  });
});

// BLO-29711, Ally review of #1464. This function supplies the verdict the
// comment-review gate is computed from, so a review whose verdict was withdrawn
// must not reach it. Both directions were live: a dismissed *blocking* review
// wedged a PR whose only escape hatch is the dismissal being ignored, and a
// dismissed *clean* review dispositioned findings it no longer vouched for.
describe("githubListPrReviewsWithTimestamps", () => {
  const repoFullName = "Blockcast/paperclip";
  const prNumber = 937;
  const HEAD = "4f90d2926d2d3b5dcd1f3f4041459d521a86025e";

  function reviewBody(findings: "blocking" | "clean"): string {
    return findings === "blocking"
      ? `## Ally — Consolidated PR Review\nReviewed head: ${HEAD}\n### Important Issues (1)\nFix before merge.`
      : `## Ally — Consolidated PR Review\nReviewed head: ${HEAD}\n### Important Issues (0)`;
  }

  function stubReviews(reviews: unknown[]) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        if (String(url).includes("/access_tokens")) {
          return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
        }
        return jsonResponse(graphQlReviewsEnvelope(reviews));
      }),
    );
  }

  it("excludes a DISMISSED blocking review so it cannot wedge the gate", async () => {
    setCreds();
    stubReviews([
      {
        user: { login: "allyblockcast[bot]" },
        body: reviewBody("blocking"),
        state: "DISMISSED",
        submitted_at: "2026-08-02T13:39:06Z",
      },
    ]);

    await expect(githubListPrReviewsWithTimestamps({ repoFullName, prNumber })).resolves.toEqual([]);
  });

  it("excludes a DISMISSED clean review so it cannot disposition a carried finding", async () => {
    setCreds();
    stubReviews([
      {
        user: { login: "allyblockcast[bot]" },
        body: reviewBody("clean"),
        state: "DISMISSED",
        submitted_at: "2026-08-02T15:23:07Z",
      },
    ]);

    await expect(githubListPrReviewsWithTimestamps({ repoFullName, prNumber })).resolves.toEqual([]);
  });

  it("excludes PENDING drafts but keeps the COMMENTED review the gate exists to read", async () => {
    setCreds();
    stubReviews([
      {
        user: { login: "allyblockcast[bot]" },
        body: reviewBody("blocking"),
        state: "COMMENTED",
        submitted_at: "2026-08-02T15:38:57Z",
      },
      { user: { login: "allyblockcast[bot]" }, body: "draft", state: "PENDING", submitted_at: null },
      {
        user: { login: "allyblockcast[bot]" },
        body: reviewBody("clean"),
        state: "DISMISSED",
        submitted_at: "2026-08-02T15:39:28Z",
      },
    ]);

    await expect(githubListPrReviewsWithTimestamps({ repoFullName, prNumber })).resolves.toEqual([
      { login: "allyblockcast[bot]", body: reviewBody("blocking"), createdAt: "2026-08-02T15:38:57Z" },
    ]);
  });
});

// Task B4 (BLO-32239). `githubHasReviewerEvidenceForPr` no longer carries a
// private copy of the Ally grammar, and the paging loops both surfaces share are
// now one helper that the truth probe also consumes.
describe("githubListReviewerSurfacesAtPr", () => {
  const repoFullName = "Blockcast/paperclip";
  const prNumber = 1588;
  const head = "c".repeat(40);

  function stub(routes: {
    reviews?: unknown[];
    comments?: unknown[];
    reviewsStatus?: number;
    commentsStatus?: number;
    throwOn?: "reviews" | "comments";
  }) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: unknown) => {
        const u = String(url);
        if (u.includes("/access_tokens")) return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
        if (u.endsWith("/graphql") && isReviewsQuery(init)) {
          if (routes.throwOn === "reviews") throw new Error("socket hang up");
          if (routes.reviewsStatus) return jsonResponse({}, false, routes.reviewsStatus);
          return jsonResponse(graphQlReviewsEnvelope(routes.reviews ?? []));
        }
        if (u.includes("/issues/") && u.includes("/comments")) {
          if (routes.throwOn === "comments") throw new Error("socket hang up");
          if (routes.commentsStatus) return jsonResponse([], false, routes.commentsStatus);
          return jsonResponse(routes.comments ?? []);
        }
        if (u.includes("/pulls/")) throw new Error(`REST pull-request read regressed: ${u}`);
        throw new Error(`unexpected url ${u}`);
      }),
    );
  }

  const allyReview = `## Ally — Consolidated PR Review
**Reviewed head:** \`${head}\`
### Critical Issues (0)
### Important Issues (0)`;

  it("returns both surfaces, dropping PENDING drafts and non-App authors", async () => {
    setCreds();
    stub({
      reviews: [
        {
          user: { login: "allyblockcast[bot]" },
          body: allyReview,
          state: "COMMENTED",
          commit_id: head,
          submitted_at: "2026-09-06T00:00:00Z",
        },
        { user: { login: "allyblockcast[bot]" }, body: "draft", state: "PENDING", commit_id: head },
        { user: { login: "kkroo" }, body: "lgtm", state: "APPROVED", commit_id: head },
      ],
      comments: [
        { user: { login: "allyblockcast[bot]" }, body: allyReview, created_at: "2026-09-06T00:01:00Z" },
        { user: { login: "kkroo" }, body: "thanks", created_at: "2026-09-06T00:02:00Z" },
      ],
    });

    const result = await githubListReviewerSurfacesAtPr({ repoFullName, prNumber });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.reviews.map((r) => r.state)).toEqual(["COMMENTED"]);
    expect(result.reviews[0]).toMatchObject({ commitId: head, submittedAt: "2026-09-06T00:00:00Z" });
    expect(result.comments).toHaveLength(1);
    expect(result.comments[0]!.body).toBe(allyReview);
  });

  // Fails closed as a UNIT, unlike the predicate below: the probe reads these
  // bodies to decide whether a review was clean, and an unread surface is not
  // evidence that it carried no finding.
  it("returns {error} when either surface fails, and never a partial read", async () => {
    setCreds();
    stub({ reviewsStatus: 500 });
    expect(await githubListReviewerSurfacesAtPr({ repoFullName, prNumber })).toEqual({
      error: expect.stringContaining("reviews"),
    });

    stub({ reviews: [], commentsStatus: 503 });
    expect(await githubListReviewerSurfacesAtPr({ repoFullName, prNumber })).toEqual({
      error: expect.stringContaining("comments"),
    });

    stub({ throwOn: "reviews" });
    expect(await githubListReviewerSurfacesAtPr({ repoFullName, prNumber })).toEqual({
      error: "reviews_fetch_failed",
    });
  });

  it("errors without querying GitHub when no reviewer login is configured", async () => {
    setCreds();
    h.cfg.prReviewerBotLogin = "";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await githubListReviewerSurfacesAtPr({ repoFullName, prNumber })).toEqual({ error: "no_bot_login" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // A bare user-seat login matches no App row, so without this guard the helper
  // returns empty surfaces and the caller cannot tell a misconfiguration from a
  // review that carried no finding.
  it("errors without querying GitHub when the configured login is the bare user seat", async () => {
    setCreds();
    h.cfg.prReviewerBotLogin = "allyblockcast";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await githubListReviewerSurfacesAtPr({ repoFullName, prNumber })).toEqual({
      error: "bot_login_not_app_form",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("githubHasReviewerEvidenceForPr after delegating to the shared grammar", () => {
  const repoFullName = "Blockcast/paperclip";
  const prNumber = 1588;
  const head = "c".repeat(40);

  function stub(routes: { reviews?: unknown[]; comments?: unknown[]; commentsStatus?: number }) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: unknown) => {
        const u = String(url);
        if (u.includes("/access_tokens")) return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
        if (u.endsWith("/graphql") && isReviewsQuery(init)) {
          return jsonResponse(graphQlReviewsEnvelope(routes.reviews ?? []));
        }
        if (u.includes("/issues/") && u.includes("/comments")) {
          if (routes.commentsStatus) return jsonResponse([], false, routes.commentsStatus);
          return jsonResponse(routes.comments ?? []);
        }
        if (u.includes("/pulls/")) throw new Error(`REST pull-request read regressed: ${u}`);
        throw new Error(`unexpected url ${u}`);
      }),
    );
  }

  // REGRESSION GUARD. Composing this predicate out of the both-surfaces fetcher
  // would turn this case into {error}, and its callers fail completion closed on
  // {error} — a false `pr_review_output_missing` on a PR that WAS reviewed, i.e.
  // BLO-28920 gated on an unrelated surface's availability. The short-circuit is
  // load-bearing, not an optimisation.
  it("returns a review match at head even when the comments surface is failing", async () => {
    setCreds();
    stub({
      reviews: [{ user: { login: "allyblockcast[bot]" }, commit_id: head, state: "COMMENTED" }],
      commentsStatus: 500,
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha: head })).resolves.toEqual({
      found: true,
      via: "review",
    });
  });

  it("does not fetch the comments surface when a review already matched", async () => {
    setCreds();
    const fetchMock = vi.fn(async (url: string | URL, init?: unknown) => {
      const u = String(url);
      if (u.includes("/access_tokens")) return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
      if (u.endsWith("/graphql") && isReviewsQuery(init)) {
        return jsonResponse(
          graphQlReviewsEnvelope([{ user: { login: "allyblockcast[bot]" }, commit_id: head, state: "COMMENTED" }]),
        );
      }
      throw new Error(`unexpected url ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha: head })).resolves.toEqual({
      found: true,
      via: "review",
    });
    expect(fetchMock.mock.calls.every(([u]) => !String(u).includes("/issues/"))).toBe(true);
  });

  // The delegation WIDENS the comment surface: the deleted private copy required
  // a literal `## Ally — Consolidated PR Review` heading and allowed only `_`
  // around the label, so this real Ally shape attested nothing.
  it("accepts a bold heading and a bold/backticked attestation", async () => {
    setCreds();
    stub({
      reviews: [],
      comments: [
        {
          user: { login: "allyblockcast[bot]" },
          body: `**Ally — Consolidated PR Review**\n**Reviewed head:** \`${head}\``,
          created_at: "2026-09-06T00:00:00Z",
        },
      ],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha: head })).resolves.toEqual({
      found: true,
      via: "comment",
    });
  });

  // The delegation also NARROWS one form, deliberately. The deleted copy used
  // `\s*` around the label and the SHA, which crosses newlines, so an
  // attestation split over two lines parsed. The shared grammar matches
  // horizontal whitespace only. No live Ally attestation uses the split form,
  // and a newline-crossing match would let a bare `Reviewed head:` line bind to
  // an unrelated 40-hex on the next line. Pinned so the choice is visible if it
  // ever needs revisiting.
  it("no longer accepts an attestation split across two lines", async () => {
    setCreds();
    stub({
      reviews: [],
      comments: [
        {
          user: { login: "allyblockcast[bot]" },
          body: `## Ally — Consolidated PR Review\nReviewed head:\n${head}`,
          created_at: "2026-09-06T00:00:00Z",
        },
      ],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha: head })).resolves.toEqual({
      found: false,
    });
  });

  it("still rejects a request comment quoting the heading and a SHA", async () => {
    setCreds();
    stub({
      reviews: [],
      comments: [
        {
          user: { login: "allyblockcast[bot]" },
          body: `> ## Ally — Consolidated PR Review\n> Reviewed head: ${head}`,
          created_at: "2026-09-06T00:00:00Z",
        },
      ],
    });
    await expect(githubHasReviewerEvidenceForPr({ repoFullName, prNumber, headSha: head })).resolves.toEqual({
      found: false,
    });
  });
});

// PEN-6341: answered from the GraphQL `statusCheckRollup` rather than by paging
// `commits/:sha/check-runs`, to move the server's single largest REST read off
// the exhausting `core` shard.
//
// The polarity is the whole point and it is NOT symmetric. The caller does
// `ciHeadPending = settlement === "pending"`, so `settled` and `unknown` are
// the same action -- wake -- and only `pending` holds a wake back. A wrong
// `unknown` costs one duplicate run; a wrong `pending` means the assignee is
// never woken at all. So every test below that feeds a broken, refused,
// unrecognised or inconsistent read asserts `unknown`, never `pending`.
describe("githubHeadChecksSettlement (PEN-6341)", () => {
  const repoFullName = "Blockcast/paperclip";
  const headSha = "6cf6263813e0f25d1bfbb8c49cfa9399b8c26734";

  /** Counts keyed by state, rendered the way GitHub does: every state, zeroes included. */
  function rollup(counts: Record<string, number>) {
    const all = [
      "ACTION_REQUIRED", "CANCELLED", "COMPLETED", "FAILURE", "IN_PROGRESS", "NEUTRAL",
      "PENDING", "QUEUED", "SKIPPED", "STALE", "STARTUP_FAILURE", "SUCCESS", "TIMED_OUT", "WAITING",
    ];
    const checkRunCount = Object.values(counts).reduce((a, b) => a + b, 0);
    return {
      repository: {
        object: {
          statusCheckRollup: {
            contexts: {
              checkRunCount,
              checkRunCountsByState: all.map((state) => ({ state, count: counts[state] ?? 0 })),
            },
          },
        },
      },
    };
  }

  /**
   * Stub the token mint plus one GraphQL answer. `envelope` is sent verbatim,
   * so it must carry the `data` / `errors` wrapper GitHub really returns --
   * unwrapping it here would hide the very envelope handling under test.
   * Returns the recorded GraphQL requests.
   */
  function stubGraphQlEnvelope(envelope: unknown, ok = true, status = 200) {
    const calls: Array<{ url: string; body: { query?: string; variables?: Record<string, unknown> } }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      const value = String(url);
      if (value.includes("/access_tokens")) return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
      calls.push({ url: value, body: JSON.parse(String(init?.body ?? "{}")) });
      return jsonResponse(envelope, ok, status);
    }));
    return calls;
  }

  /** The common case: a successful read, wrapped the way GitHub wraps it. */
  function stubGraphQl(data: unknown, ok = true, status = 200) {
    return stubGraphQlEnvelope({ data }, ok, status);
  }

  it("asks GraphQL once, with no REST check-runs page and no pagination", async () => {
    setCreds();
    const calls = stubGraphQl(rollup({ SUCCESS: 23, SKIPPED: 11 }));

    await expect(githubHeadChecksSettlement({ repoFullName, headSha })).resolves.toBe("settled");

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.github.com/graphql");
    expect(calls[0].body.variables).toEqual({ owner: "Blockcast", name: "paperclip", sha: headSha });
    // The REST route this replaces must not be reached at all -- that is the
    // entire saving, and a silent fallback would spend the budget anyway.
    expect(calls[0].body.query).not.toContain("check-runs");
    expect(calls[0].body.query).toContain("checkRunCountsByState");
  });

  it("settles when every non-zero state is terminal, conclusions included", async () => {
    setCreds();
    stubGraphQl(rollup({ SUCCESS: 4, FAILURE: 2, NEUTRAL: 2, SKIPPED: 12, CANCELLED: 1, TIMED_OUT: 1 }));
    // A red head is still SETTLED: the question is whether CI finished, not
    // whether it passed. The caller routes red separately.
    await expect(githubHeadChecksSettlement({ repoFullName, headSha })).resolves.toBe("settled");
  });

  it.each(["QUEUED", "IN_PROGRESS", "WAITING", "PENDING"])(
    "reports pending while any run is %s",
    async (state) => {
      setCreds();
      stubGraphQl(rollup({ SUCCESS: 6, SKIPPED: 4, [state]: 15 }));
      await expect(githubHeadChecksSettlement({ repoFullName, headSha })).resolves.toBe("pending");
    },
  );

  it("does not count commit statuses as checks", async () => {
    setCreds();
    // The REST route it replaced read check-runs only. A head whose sole
    // incomplete context is a STATUS must not be reported pending.
    const payload = rollup({ SUCCESS: 3 }) as Record<string, any>;
    payload.repository.object.statusCheckRollup.contexts.statusContextCount = 1;
    payload.repository.object.statusCheckRollup.contexts.statusContextCountsByState = [{ state: "PENDING", count: 1 }];
    stubGraphQl(payload);
    await expect(githubHeadChecksSettlement({ repoFullName, headSha })).resolves.toBe("settled");
  });

  it("answers unknown for a head carrying no check-runs", async () => {
    setCreds();
    stubGraphQl(rollup({}));
    // Zero checks cannot establish that CI finished -- the REST form returned
    // unknown for an empty first page for exactly this reason.
    await expect(githubHeadChecksSettlement({ repoFullName, headSha })).resolves.toBe("unknown");
  });

  it("answers unknown when the commit does not resolve", async () => {
    setCreds();
    stubGraphQl({ repository: { object: null } });
    await expect(githubHeadChecksSettlement({ repoFullName, headSha })).resolves.toBe("unknown");
  });

  it("answers unknown when the head carries no rollup at all", async () => {
    setCreds();
    stubGraphQl({ repository: { object: { statusCheckRollup: null } } });
    await expect(githubHeadChecksSettlement({ repoFullName, headSha })).resolves.toBe("unknown");
  });

  it("answers unknown on a GraphQL field error even though data is present", async () => {
    setCreds();
    // The shape GraphQL actually returns for a FORBIDDEN field: HTTP 200, a
    // populated envelope, the failed subtree nulled. Reading `data` alone
    // makes this indistinguishable from an honest "no such commit".
    stubGraphQlEnvelope({
      data: { repository: null },
      errors: [{ type: "FORBIDDEN", path: ["repository", "object"] }],
    });
    await expect(githubHeadChecksSettlement({ repoFullName, headSha })).resolves.toBe("unknown");
  });

  it("answers unknown when the read is refused", async () => {
    setCreds();
    stubGraphQlEnvelope({ message: "API rate limit exceeded" }, false, 403);
    await expect(githubHeadChecksSettlement({ repoFullName, headSha })).resolves.toBe("unknown");
  });

  it("answers unknown, never settled, for a state it does not recognise", async () => {
    setCreds();
    // A state GitHub adds after this code ships. It may well be non-terminal,
    // so scoring it terminal would drop the wake; `unknown` only costs a run.
    stubGraphQl(rollup({ SUCCESS: 3, SOME_FUTURE_STATE: 1 }));
    await expect(githubHeadChecksSettlement({ repoFullName, headSha })).resolves.toBe("unknown");
  });

  it("answers unknown when the per-state counts do not account for every run", async () => {
    setCreds();
    // A short breakdown means an unseen run, and the unseen one could be the
    // incomplete one -- which would otherwise read as settled.
    stubGraphQl({
      repository: { object: { statusCheckRollup: { contexts: {
        checkRunCount: 9,
        checkRunCountsByState: [{ state: "SUCCESS", count: 3 }],
      } } } },
    });
    await expect(githubHeadChecksSettlement({ repoFullName, headSha })).resolves.toBe("unknown");
  });

  it("answers unknown without calling GitHub when the installation token is unavailable", async () => {
    clearCreds();
    const calls = stubGraphQl(rollup({ SUCCESS: 1 }));
    await expect(githubHeadChecksSettlement({ repoFullName, headSha })).resolves.toBe("unknown");
    expect(calls).toHaveLength(0);
  });

  it("answers unknown for a repo name that is not owner/name", async () => {
    setCreds();
    const calls = stubGraphQl(rollup({ SUCCESS: 1 }));
    await expect(githubHeadChecksSettlement({ repoFullName: "paperclip", headSha })).resolves.toBe("unknown");
    await expect(githubHeadChecksSettlement({ repoFullName: "a/b/c", headSha })).resolves.toBe("unknown");
    expect(calls).toHaveLength(0);
  });
});

// PEN-6341: the GraphQL read door. It is exported so the remaining shard-B
// readers can move through it, which is exactly why it has to refuse a write:
// the file-granular writer guard is satisfied by this file scrubbing its REST
// writes, so it is structurally unable to notice a mutation added here later.
describe("ghGraphQlQuery (PEN-6341)", () => {
  function stub() {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
      urls.push(String(url));
      return jsonResponse({ data: { viewer: { login: "allyblockcast" } } });
    }));
    return urls;
  }

  it("sends a query document and unwraps data", async () => {
    const urls = stub();
    await expect(ghGraphQlQuery({ token: "ghs_test", query: "query { viewer { login } }" }))
      .resolves.toEqual({ ok: true, data: { viewer: { login: "allyblockcast" } } });
    expect(urls).toEqual(["https://api.github.com/graphql"]);
  });

  it.each([
    ["a mutation", "mutation { addComment(input: {}) { clientMutationId } }"],
    ["a leading-whitespace mutation", "\n  mutation X { addComment(input: {}) { clientMutationId } }"],
    ["an anonymous shorthand document", "{ viewer { login } }"],
    ["a subscription", "subscription { x }"],
  ])("refuses %s before it leaves the process", async (_label, query) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const urls = stub();
    await expect(ghGraphQlQuery({ token: "ghs_test", query }))
      .resolves.toEqual({ ok: false, reason: "not_a_read_query" });
    // The point is not the verdict but that nothing was sent.
    expect(urls).toEqual([]);
    expect(errorSpy).toHaveBeenCalled();
  });
});

/**
 * PEN-6341 item 2: the plain `GET /repos/{o}/{r}/pulls/{n}` readers that want one
 * or two scalar fields now ask GraphQL instead.
 *
 * Every test here pins POLARITY as well as the happy path, because that is the
 * property the migration could silently lose: each of these sites already
 * answered a safe value when the PR could not be read, and a GraphQL refusal --
 * a rate limit, a NOT_FOUND, a nulled subtree -- has to land on that same value
 * rather than on a confident wrong one.
 */
describe("PEN-6341 pull-request field reads over GraphQL", () => {
  const repoFullName = "Blockcast/paperclip";
  const prNumber = 3669;
  const headSha = "eef8acaf063f7e064008c4b676a6bbe8ddf5bb86";

  afterEach(() => {
    vi.unstubAllGlobals();
    _resetInstallationTokenCache();
  });

  /** Token mint plus one GraphQL envelope, sent verbatim. Returns the recorded calls. */
  function stubGraphQlEnvelope(envelope: unknown, ok = true, status = 200) {
    const calls: Array<{
      url: string;
      body: { query?: string; variables?: Record<string, unknown> };
      signal?: AbortSignal | null;
    }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      const value = String(url);
      if (value.includes("/access_tokens")) return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
      calls.push({ url: value, body: JSON.parse(String(init?.body ?? "{}")), signal: init?.signal ?? null });
      return jsonResponse(envelope, ok, status);
    }));
    return calls;
  }

  const stubPr = (pullRequest: unknown) =>
    stubGraphQlEnvelope({ data: { repository: { pullRequest } } });

  describe("githubFetchPrHeadSha", () => {
    it("reads headRefOid in one GraphQL call and never touches the REST route", async () => {
      setCreds();
      const calls = stubPr({ headRefOid: headSha, baseRefName: "master", url: null, author: null });

      await expect(githubFetchPrHeadSha({ repoFullName, prNumber })).resolves.toBe(headSha);

      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe("https://api.github.com/graphql");
      expect(calls[0].body.variables).toEqual({ owner: "Blockcast", name: "paperclip", number: prNumber });
      // The saving IS the REST route not being reached; a silent fallback would
      // spend the shard-B budget anyway and the migration would buy nothing.
      expect(calls[0].body.query).not.toContain("pulls/");
      expect(calls[0].body.query).toContain("headRefOid");
    });

    it("returns null when GraphQL reports NOT_FOUND, rather than inventing a head", async () => {
      setCreds();
      // What `pullRequest(number:)` really answers for an absent number AND for
      // an ISSUE number: a null node beside an errors entry. Indistinguishable,
      // which is exactly why the sites that must tell those apart are not here.
      stubGraphQlEnvelope({
        data: { repository: { pullRequest: null } },
        errors: [{ type: "NOT_FOUND", message: "Could not resolve to a PullRequest with the number of 3669." }],
      });
      await expect(githubFetchPrHeadSha({ repoFullName, prNumber })).resolves.toBeNull();
    });

    it("returns null when the GraphQL bucket refuses the read", async () => {
      setCreds();
      stubGraphQlEnvelope({ message: "API rate limit exceeded" }, false, 403);
      await expect(githubFetchPrHeadSha({ repoFullName, prNumber })).resolves.toBeNull();
    });

    it("carries the caller's abort signal through to the request", async () => {
      setCreds();
      const calls = stubPr({ headRefOid: headSha });
      const controller = new AbortController();
      await githubFetchPrHeadSha({ repoFullName, prNumber, signal: controller.signal });
      // A GraphQL read has to be as cancellable as the REST read it replaced;
      // dropping the signal would let an aborted request outlive its caller.
      expect(calls[0].signal).toBeInstanceOf(AbortSignal);
      expect(calls[0].signal?.aborted).toBe(false);
    });

    // The assertions above are satisfied by ANY `AbortSignal`, and `ghFetch`
    // composes one of its own -- so they prove a signal ARRIVED, never that it
    // is the CALLER's. Pre-aborting is what discriminates: a composed signal is
    // aborted only if one of its inputs was, and the stub never honours abort,
    // so a DROPPED caller signal would record one un-aborted call and return
    // the head -- which neither branch below admits.
    it("propagates the caller's abort state, not merely some signal", async () => {
      setCreds();
      const calls = stubPr({ headRefOid: headSha });
      const controller = new AbortController();
      controller.abort();
      const result = await githubFetchPrHeadSha({ repoFullName, prNumber, signal: controller.signal });
      if (calls.length === 0) {
        expect(result).toBeNull();
      } else {
        expect(calls[0].signal?.aborted).toBe(true);
      }
    });
  });

  describe("githubFetchPrAuthorLogin", () => {
    // GraphQL types an App author as a `Bot` and returns the BARE slug, where
    // REST `user.login` returns `<slug>[bot]` -- measured on BOTH surfaces for
    // this PR, 2026-11-12. This double previously carried the REST-shaped
    // value, which is a shape GraphQL never emits, so it AGREED with the
    // migration instead of testing it -- which is why the regression below
    // reached review green.
    it("re-attaches the [bot] suffix GraphQL drops for an App author", async () => {
      setCreds();
      stubPr({ author: { login: "allyblockcast", __typename: "Bot" } });
      // `githubReviewerIdentityMatches` accepts ONLY `<slug>[bot]` or
      // `app/<slug>` and records the bare `<slug>` as the separate User seat
      // that must never count as the reviewer bot, so the bare form silently
      // stops crediting BLO-9293 self-review corroboration. It fails CLOSED,
      // which is exactly why nothing would have reported it.
      await expect(githubFetchPrAuthorLogin({ repoFullName, prNumber }))
        .resolves.toBe("allyblockcast[bot]");
    });

    it("keeps a User login exactly as GraphQL returns it", async () => {
      setCreds();
      stubPr({ author: { login: "kkroo", __typename: "User" } });
      await expect(githubFetchPrAuthorLogin({ repoFullName, prNumber })).resolves.toBe("kkroo");
    });

    it("does not double a suffix a Bot login already carries", async () => {
      setCreds();
      stubPr({ author: { login: "allyblockcast[bot]", __typename: "Bot" } });
      await expect(githubFetchPrAuthorLogin({ repoFullName, prNumber }))
        .resolves.toBe("allyblockcast[bot]");
    });

    it("asks for __typename, without which the suffix cannot be restored", async () => {
      setCreds();
      const calls = stubPr({ author: { login: "allyblockcast", __typename: "Bot" } });
      await githubFetchPrAuthorLogin({ repoFullName, prNumber });
      expect(calls[0].body.query).toContain("__typename");
    });

    it.each([
      ["a deleted account nulls author", { author: null }],
      ["a blank login", { author: { login: "   " } }],
    ])("returns null for %s", async (_label, pr) => {
      setCreds();
      stubPr(pr);
      await expect(githubFetchPrAuthorLogin({ repoFullName, prNumber })).resolves.toBeNull();
    });
  });

  describe("githubGetPrRequiredStatusContext", () => {
    it("fails to `unknown`, keeping the helper's reason under the REST prefix", async () => {
      setCreds();
      stubGraphQlEnvelope({ message: "API rate limit exceeded" }, false, 403);
      const result = await githubGetPrRequiredStatusContext({
        repoFullName,
        prNumber,
        context: "verify",
      });
      // OUTCOME is what this site gates on and it is unchanged -- an unreadable
      // pull request was always `unknown`. Only the diagnostic string moves,
      // from the REST classifier's to the GraphQL helper's, under the same prefix.
      expect(result.outcome).toBe("unknown");
      expect(result.reason).toBe("required_context_pull_request_http_403");
    });

    it("still reports a missing base ref distinctly from an unreadable PR", async () => {
      setCreds();
      stubPr({ baseRefName: "   " });
      const result = await githubGetPrRequiredStatusContext({
        repoFullName,
        prNumber,
        context: "verify",
      });
      expect(result.outcome).toBe("unknown");
      expect(result.reason).toBe("required_context_base_ref_missing");
    });
  });

  it("refuses a malformed repo full name without sending anything", async () => {
    setCreds();
    const calls = stubPr({ headRefOid: headSha });
    await expect(githubFetchPrHeadSha({ repoFullName: "no-slash", prNumber })).resolves.toBeNull();
    // Nothing is sent: a bad owner/name would otherwise become a GraphQL
    // variable error and spend a request to learn what we already knew.
    expect(calls).toEqual([]);
  });
});

describe("githubDismissStaleReviewerApprovals (BLO-64489)", () => {
  const OLD = "a".repeat(40);
  const HEAD = "b".repeat(40);
  const body = (sha: string) => `## Ally — Consolidated PR Review\n\nReviewed head: ${sha}\n`;
  const row = (id: number, state: string, sha: string, over: Record<string, unknown> = {}) => ({
    id,
    state,
    body: body(sha),
    user: { login: "allyblockcast[bot]" },
    submitted_at: "2026-12-17T01:00:00Z",
    ...over,
  });

  it("dismisses only the App's earlier approvals of another head", async () => {
    setCreds();
    const dismissed: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("/access_tokens")) return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
      if (isReviewsQuery(init)) {
        return jsonResponse(graphQlReviewsEnvelope([
          row(6107930724, "APPROVED", OLD),
          row(2, "APPROVED", HEAD),
          row(3, "CHANGES_REQUESTED", OLD),
          row(4, "APPROVED", OLD, { user: { login: "kkroo" } }),
          row(5, "APPROVED", OLD, { user: { login: "allyblockcast" } }),
          row(6, "APPROVED", OLD, { submitted_at: "2026-12-17T03:00:00Z" }),
          row(7, "DISMISSED", OLD),
          // No readable attestation: `commit_id` cannot vouch for it either.
          row(8, "APPROVED", HEAD, { body: "## Ally — Consolidated PR Review\n" }),
        ]));
      }
      expect(init?.method).toBe("PUT");
      dismissed.push(href);
      return jsonResponse({});
    }));

    await expect(githubDismissStaleReviewerApprovals({
      repoFullName: "Blockcast/paperclip",
      prNumber: 3890,
      headSha: HEAD,
      verdictSubmittedAt: "2026-12-17T02:00:00Z",
      reviewerLogin: "allyblockcast[bot]",
    })).resolves.toEqual({ dismissed: ["6107930724", "8"], failed: [] });
    expect(dismissed).toEqual(["6107930724", "8"].map(
      (id) => `https://api.github.com/repos/Blockcast/paperclip/pulls/3890/reviews/${id}/dismissals`,
    ));
  });

  it("flags only its own dismissals, and returns them only on request", async () => {
    setCreds();
    let message = "";
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes("/access_tokens")) {
        return jsonResponse({ token: "ghs_test", expires_at: FUTURE_ISO });
      }
      if (!isReviewsQuery(init)) {
        message = JSON.parse(String(init?.body)).message;
        return jsonResponse({});
      }
      // First call: one live approval to sweep. After the sweep: it, and ones retracted otherwise.
      const envelope = graphQlReviewsEnvelope(
        message ? [1, 2, 3, 4, 5, 6].map((id) => row(id, "DISMISSED", OLD)) : [row(1, "APPROVED", OLD)],
      );
      // The sweeping server App differs from the reviewer App that wrote the approvals.
      Object.assign(envelope.data, { viewer: { login: "server-app[bot]" } });
      const app = { login: "server-app", __typename: "Bot" };
      const event = (id: number, over: object = {}) => ({
        dismissalMessage: message,
        previousReviewState: "APPROVED",
        actor: app,
        review: { fullDatabaseId: String(id) },
        ...over,
      });
      Object.assign(envelope.data.repository.pullRequest, {
        dismissals: {
          nodes: [
            event(1),
            event(2, { dismissalMessage: "Withdrawn by hand" }),
            // The message copied by the User sharing the App's login, by another App, and onto a non-approval.
            event(3, { actor: { login: "server-app", __typename: "User" } }),
            event(4, { actor: { login: "other-app", __typename: "Bot" } }),
            event(5, { previousReviewState: "CHANGES_REQUESTED" }),
            // The approval's author, as when it swept before the server App was replaced.
            event(6, { actor: { login: "allyblockcast", __typename: "Bot" } }),
          ],
        },
      });
      return jsonResponse(envelope);
    }));
    const pr = { repoFullName: "Blockcast/paperclip", prNumber: 3890 };

    await githubDismissStaleReviewerApprovals({
      ...pr,
      headSha: HEAD,
      verdictSubmittedAt: "2026-12-17T02:00:00Z",
      reviewerLogin: "allyblockcast[bot]",
    });
    await expect(githubListPrReviewsWithTimestamps(pr)).resolves.toEqual([]);
    const history = await githubListPrReviewsWithTimestamps({ ...pr, includeSweepDismissed: true });
    const credited = expect.objectContaining({ body: body(OLD), sweepDismissed: true });
    expect(history).toEqual([credited, credited]);
  });
});
