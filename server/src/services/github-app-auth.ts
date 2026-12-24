/**
 * Minimal GitHub App auth + PR-review evidence verification (BLO-10448).
 *
 * The PR-review completion guard (`evaluatePrReviewCompletionEvidence` in
 * heartbeat.ts) is a text heuristic over the agent's free-text summary; it
 * flags `pr_review_output_missing` whenever the summary lacks a recognized
 * posted-review / skip marker. In practice that misfires on legitimate runs
 * (an idempotency skip, or a comment-shaped review whose phrasing wasn't
 * matched) — the PR *was* reviewed. This module lets the server check
 * the authoritative source — GitHub — before keeping that `missing` verdict.
 *
 * The server has no ambient GitHub token, so we mint short-lived **installation
 * tokens** from the GitHub App creds (`paperclip-github-app-creds`, surfaced via
 * GITHUB_APP_ID / GITHUB_APP_INSTALLATION_ID / GITHUB_APP_PRIVATE_KEY). Uses only
 * node:crypto for the RS256 App JWT — no extra dependency. When creds are absent
 * every entrypoint degrades to null/`{error}`. Callers distinguish an
 * unavailable verification service from a definitive missing-evidence result,
 * but neither outcome can authorize a locally claimed review.
 */
import { createSign } from "node:crypto";

import { scrubGitHubEgressText } from "@paperclipai/adapter-utils";

import { loadConfig } from "../config.js";
import {
  extractAllyReviewedHeadSha,
  hasAllyConsolidatedReviewHeading,
} from "./ally-review-detection.js";
import { ghFetch, ghReadBody, gitHubApiBase, gitHubGraphQlUrl } from "./github-fetch.js";

const GITHUB_HOST = "github.com";
const GITHUB_API_HEADERS = { accept: "application/vnd.github+json" } as const;
// Refresh the installation token this long before its stated expiry so an
// in-flight request never races the 1h boundary.
const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;

function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * Normalize a GitHub author handle to a bare slug: strips a leading `@` or
 * `app/`, a trailing `[bot]`, and lowercases. Mirrors the heuristic guard's
 * `normalizeGithubAuthorHandle` (kept local to avoid a heartbeat.ts import cycle).
 */
export function normalizeGithubLogin(login: string): string {
  return login
    .trim()
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/^app\//, "")
    .replace(/\[bot\]$/, "")
    .trim();
}

function exactGithubLogin(login: string): string {
  return login.trim().toLowerCase().replace(/^@/, "");
}

/** Return the slug from an unambiguous GitHub App login, or null for a user login. */
export function githubReviewerAppSlug(configuredLogin: string): string | null {
  const configured = exactGithubLogin(configuredLogin);
  if (configured.startsWith("app/")) {
    return configured.slice("app/".length) || null;
  }
  if (configured.endsWith("[bot]")) {
    return configured.slice(0, -"[bot]".length) || null;
  }
  return null;
}

/**
 * Match only the configured GitHub App identity. GitHub can expose that App as
 * either `<slug>[bot]` or `app/<slug>` depending on the API surface, but the
 * bare `<slug>` user seat is a distinct principal and must never count as the
 * reviewer bot.
 */
export function githubReviewerIdentityMatches(login: string, configuredLogin: string): boolean {
  const candidate = exactGithubLogin(login);
  const appSlug = githubReviewerAppSlug(configuredLogin);
  if (!candidate || !appSlug) return false;

  // GitHub usernames cannot contain `[`/`]` or `/`, so a user account cannot
  // register either accepted App representation and collide with this match.
  return candidate === `${appSlug}[bot]` || candidate === `app/${appSlug}`;
}

/**
 * Match ANY spelling of the reviewer identity, the bare `<slug>` user seat
 * included.
 *
 * The fail direction is the inverse of `githubReviewerIdentityMatches`, so the
 * two are not interchangeable. CREDITING a review must exclude the user seat:
 * it is a distinct principal, and counting it would let a human-shaped account
 * speak as the reviewer. DETECTING a self-attestation must include it: the seat
 * and the App are one agent wearing two hats, so a PR opened by the seat and
 * attested by the App is still nothing independent examining that head.
 */
export function githubSharesReviewerIdentity(login: string, configuredLogin: string): boolean {
  const candidate = exactGithubLogin(login);
  const appSlug = githubReviewerAppSlug(configuredLogin);
  if (!candidate || !appSlug) return false;
  return candidate === appSlug || githubReviewerIdentityMatches(login, configuredLogin);
}

/**
 * Are these two logins the same actor, whichever hat each is wearing?
 *
 * `githubSharesReviewerIdentity` is directional — it derives an App slug from
 * its SECOND argument — so it returns false whenever that side is a plain user
 * login. This helper is symmetric: both orders, plus plain login equality.
 *
 * WHAT IT ACTUALLY BUYS AT ITS CALLER, stated honestly because the obvious
 * justification does not hold (Ally review of #1966). Its only caller is
 * `evidence-truth.ts`, comparing a review login against the PR author. Every
 * row on that surface has already passed `githubReviewerIdentityMatches`, so
 * the review side is ALWAYS the configured App — which collapses this call to
 * `githubSharesReviewerIdentity(prAuthor, botLogin)`, the one-liner the merge
 * gate already uses. Two spellings of one human, and a human reviewing their
 * own PR, are both UNREACHABLE through that caller today.
 *
 * So this is kept for the FORWARD-COMPAT direction, not for a live gap: it
 * reads the login the row actually carries instead of a config constant, so it
 * stays correct if that surface is ever widened to admit unfiltered reviewers.
 * The constant-based form would then fail OPEN — crediting a human's review of
 * their own PR — and this one fails closed. On a self-attestation check that
 * asymmetry is the whole reason to prefer the symmetric helper; if the surface
 * filter is ever made unconditional and provably permanent, delete this and
 * call `githubSharesReviewerIdentity` directly.
 */
export function githubSameActorLogin(a: string, b: string): boolean {
  const left = exactGithubLogin(a);
  const right = exactGithubLogin(b);
  if (!left || !right) return false;
  return left === right || githubSharesReviewerIdentity(a, b) || githubSharesReviewerIdentity(b, a);
}

/**
 * Mint an RS256 GitHub App JWT (valid ~9 min). Returns null when the App id or
 * private key is unconfigured.
 */
export function mintAppJwt(nowMs: number = Date.now()): string | null {
  const cfg = loadConfig();
  const appId = cfg.githubAppId.trim();
  const privateKey = cfg.githubAppPrivateKey;
  if (!appId || !privateKey.trim()) return null;

  const nowSec = Math.floor(nowMs / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  // iat back-dated 30s to tolerate minor clock skew; exp +9 min (GitHub caps at 10).
  const payload = base64Url(JSON.stringify({ iat: nowSec - 30, exp: nowSec + 540, iss: appId }));
  try {
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${payload}`);
    signer.end();
    return `${header}.${payload}.${base64Url(signer.sign(privateKey))}`;
  } catch {
    return null;
  }
}

let cachedInstallationToken: { token: string; expiresAtMs: number } | null = null;

/** Test-only: drop the cached installation token. */
export function _resetInstallationTokenCache(): void {
  cachedInstallationToken = null;
}

export type GitHubInstallationTokenResult =
  | { ok: true; token: string }
  | { ok: false; retryable: boolean; reason: string; statusCode?: number };

function isRetryableGithubHttpStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

type ClassifiedGithubHttpFailure = { retryable: boolean; reason: string };

async function githubRateLimitSignal(res: Response): Promise<boolean> {
  const retryAfter = res.headers?.get("retry-after");
  if (retryAfter && retryAfter.trim().length > 0) return true;
  if (res.headers?.get("x-ratelimit-remaining") === "0") return true;

  const body = await res.json().catch(() => null) as unknown;
  const bodyText = JSON.stringify(body ?? "").toLowerCase();
  return bodyText.includes("rate limit") || bodyText.includes("secondary rate limit") || bodyText.includes("abuse detection");
}

async function classifyGithubHttpFailure(prefix: string, res: Response): Promise<ClassifiedGithubHttpFailure> {
  if (res.status === 403 && await githubRateLimitSignal(res)) {
    return { retryable: true, reason: `${prefix}_rate_limited` };
  }
  const status = res.status;
  if (isRetryableGithubHttpStatus(status)) {
    return { retryable: true, reason: `${prefix}_http_${status}` };
  }
  return { retryable: false, reason: `${prefix}_http_${status}` };
}

export function githubAppCredentialsConfigured(): boolean {
  const cfg = loadConfig();
  return Boolean(
    cfg.githubAppId.trim() &&
    cfg.githubAppInstallationId.trim() &&
    cfg.githubAppPrivateKey.trim(),
  );
}

/**
 * Return a cached or freshly-minted installation access token, or null when
 * creds are absent or the GitHub API call fails.
 */
export async function getInstallationTokenResult(
  nowMs: number = Date.now(),
  options: { signal?: AbortSignal } = {},
): Promise<GitHubInstallationTokenResult> {
  if (cachedInstallationToken && cachedInstallationToken.expiresAtMs - TOKEN_REFRESH_SKEW_MS > nowMs) {
    return { ok: true, token: cachedInstallationToken.token };
  }
  const cfg = loadConfig();
  const installationId = cfg.githubAppInstallationId.trim();
  const jwt = mintAppJwt(nowMs);
  if (!githubAppCredentialsConfigured()) {
    return { ok: false, retryable: false, reason: "missing_github_app_credentials" };
  }
  if (!jwt) return { ok: false, retryable: false, reason: "invalid_github_app_private_key" };
  if (!installationId) return { ok: false, retryable: false, reason: "missing_github_app_installation_id" };

  const url = `${gitHubApiBase(GITHUB_HOST)}/app/installations/${installationId}/access_tokens`;
  let res: Response;
  try {
    res = await ghFetch(url, {
      method: "POST",
      headers: { ...GITHUB_API_HEADERS, authorization: `Bearer ${jwt}` },
      signal: options.signal,
    });
  } catch {
    return { ok: false, retryable: true, reason: "github_app_token_fetch_failed" };
  }
  if (!res.ok) {
    const classified = await classifyGithubHttpFailure("github_app_token", res);
    return { ok: false, ...classified, statusCode: res.status };
  }
  const body = (await res.json().catch(() => null)) as { token?: string; expires_at?: string } | null;
  if (!body?.token) return { ok: false, retryable: true, reason: "github_app_token_missing" };

  const parsedExpiry = body.expires_at ? Date.parse(body.expires_at) : NaN;
  cachedInstallationToken = {
    token: body.token,
    expiresAtMs: Number.isFinite(parsedExpiry) ? parsedExpiry : nowMs + 30 * 60 * 1000,
  };
  return { ok: true, token: cachedInstallationToken.token };
}

export async function getInstallationToken(
  nowMs: number = Date.now(),
  options: { signal?: AbortSignal } = {},
): Promise<string | null> {
  const result = await getInstallationTokenResult(nowMs, options);
  return result.ok ? result.token : null;
}

export type ReviewerEvidenceResult =
  | { found: true; via: "review" | "comment" }
  | { found: false }
  | { error: string };

/**
 * The result of reading a pull request's gate state.
 *
 * ## Why `notFound` refines the error arm rather than forming a third one (PEN-5254)
 *
 * A 404 here has two opposite causes — a pull request number that names nothing
 * (a typo, or an ISSUE number, which `/pulls/{n}` also 404s on), and a repository
 * this installation cannot see. `notFound` is set ONLY for the first, and only
 * after the repository has been confirmed readable; see `classifyPullRequestNotFound`.
 *
 * It is an optional refinement of `{ error }` and not a separate arm on purpose.
 * Four callers outside the approvals path discriminate on `"error" in result`
 * (`terminal-gate-reconciler`, and three sites in `heartbeat.ts`), and for every one
 * of them a PR that does not exist IS an error: do not resolve the issue, do not
 * suppress the retry, do not cancel the run. A third arm would compile-error at each
 * of those sites and invite a semantic decision where the existing one is already
 * correct. Keeping the discriminator intact means the widening changes behaviour at
 * exactly one call site — the one that asked for it — and `reason` still carries
 * `pull_request_http_404` for their logs.
 *
 * ## Why `closed_at` IS surfaced here (DECISION REVERSED, PEN-5662, 2026-11-06)
 *
 * This field was DECLINED on 2026-11-03 under PEN-5265 and that decline is now
 * OVERTURNED by @Cto, who co-proposed the original guard and signed the original
 * decline. The history is kept rather than deleted, because the reversal only makes
 * sense against it, and because a reader who finds the guard should be able to see
 * what it cost to argue for.
 *
 * ### What was declined, and on what three legs
 *
 * Ally and @Cto proposed hardening the closed-unmerged retirement in
 * `classifyPullRequestGateLookup` by requiring the pull request to have been closed
 * for longer than some threshold, so a PR closed and reopened inside one sweep tick
 * could not retire a card in the gap. The decline rested on three reasons:
 *
 *   1. ⛔ EXPIRED 2026-11-05 — was: "nothing would read it". The closed-unmerged
 *      retirement then lived in an unmerged PR, so the field would have shipped with
 *      no consumer. PEN-5254 landed that retirement on master, so a consumer exists.
 *   2. ⛔ EXPIRED 2026-11-06 — was: "it narrows a window, it does not close the hole",
 *      on the reading that a reopen is arbitrarily timed. Correct against a hand-driven
 *      reopen. NOT correct against the sweep since measured, which sits ENTIRELY inside
 *      the window a guard closes: see the evidence log below.
 *   3. ⚠ STANDS, and was the load-bearing leg at reversal time — cost lands on a shared
 *      reader with seven call sites, six of which want `{ state, merged }` and nothing
 *      more. This is ANSWERED rather than overruled, by making the field OPTIONAL:
 *      `closedAt?: string | null` leaves every existing producer, consumer and test
 *      double compiling untouched, and the one consumer that reads it treats absence as
 *      "fall back to the shipped rule". The accretion cost reason 3 named is real; the
 *      compile-and-maintenance cost it predicted is not incurred in this shape.
 *
 * ### The evidence (PEN-5662, Security Engineer, verified by @Cto 2026-11-06)
 *
 * In `Blockcast/penstock-llm-proxy-core`, `allyblockcast[bot]` closed three pull
 * requests UNMERGED and reopened each within seconds on 2026-11-05: #3144 (08:37:27Z →
 * 08:37:33Z, 6s), #3145 (08:38:53Z → 08:38:58Z, 5s), #3147 (08:39:06Z → 08:39:11Z, 5s).
 * Controls #3136 and #3149 carry no such events, so it is a selected set rather than a
 * pass over every open pull request. All five re-verified open and unmerged 2026-11-06.
 * ⚠ Note the REPO. The sweep has NOT been observed in `Blockcast/paperclip`, whose
 * #3144/#3145/#3147 merged on 2026-10-30 and were never reopened — the same numbers
 * with an innocent explanation. Check the right timeline before concluding anything.
 *
 * The race is REACHABLE. The sweep is poll-driven (`startApprovalGateReconciler` →
 * `scheduler.setInterval(runTick, intervalMs)`); nothing subscribes to
 * `pull_request.closed`. At the default 10-minute interval
 * (`approvalGateReconcilerIntervalMinutes.fallback = 10`), a ~6s window is roughly 1%
 * per sweep event on a gated pull request. Exposure is concentrated exactly where it
 * would hurt: 9 of 15 live gated cards name `penstock-llm-proxy-core` pull requests.
 *
 * ### Why this reversed on a hazard, when the trigger asked for a loss
 *
 * The trigger read: "re-open the decision on EVIDENCE — a card observed retired by a
 * close/reopen race." That asks for an actual retirement, and no retirement has
 * occurred: measured 2026-11-06, the closed-unmerged branch has NEVER fired in
 * production. Every `github_pr_merged` card ever retired company-wide went out on
 * `merged = true`. One near-miss (#3144's card `b2fb91a9` survived its sweep), zero
 * losses. On its literal terms the trigger is NOT met. It is overridden anyway, for
 * three reasons that are about the trigger rather than about the guard:
 *
 *   - THE TRIGGER IS MISCALIBRATED FOR A SILENT FAILURE. "Wait for an observed loss" is
 *     a sound rule when the loss announces itself. This one does not: a wrongly-retired
 *     card presents, much later, as "the board never answered my card" — indistinguishable
 *     from an ordinary slow queue. Nothing alerts on it; establishing even the NEGATIVE
 *     took a deliberate audit of every cancelled card company-wide. A trigger that waits
 *     for an observation nobody is positioned to make is a trigger that can accumulate
 *     losses while reading as unfired.
 *   - "NEVER FIRED" CUTS TOWARD THE GUARD, NOT AWAY FROM IT. The legitimate
 *     closed-unmerged retirement rate is measurably zero over the feature's whole life.
 *     A branch whose only demonstrated trigger in production is a 6-second transient is
 *     a branch whose first firing is likelier to be spurious than genuine. The guard's
 *     false-positive-prevention value is therefore high relative to the only cost it
 *     imposes on the legitimate path: one extra sweep tick of delay.
 *   - THE DECLINE HAD LOST TWO OF ITS THREE LEGS. A decision standing on one cost
 *     argument is not the decision that was made, and re-examining it on its merits is
 *     what the evidence clause existed to invite.
 *
 * The guard is on the `closed-unmerged` branch ONLY. `merged` is monotonic and its
 * fail-closed posture is untouched — see `classifyPullRequestGateLookup`.
 *
 * ### Clock skew, considered and accepted
 *
 * The guard compares GitHub's `closed_at` against the server's clock. The dangerous
 * direction is a server clock running AHEAD, which makes a close look older than it is
 * and retires early; a server clock behind merely defers to the next tick. Ordinary NTP
 * skew is seconds against a threshold two orders of magnitude larger, so this is
 * recorded as a design note rather than an objection.
 */
export type PullRequestGateResult =
  | {
      state: "open" | "closed";
      merged: boolean;
      closedAt?: string | null;
      mergedBy?: PullRequestMerger | null;
    }
  | { error: string; notFound?: true };

/**
 * Who merged a pull request, as GitHub names them (PEN-6055).
 *
 * All three fields are carried because no one of them answers the question on its
 * own. `login` is the human-readable name but is not stable — accounts are renamed,
 * and `allyblockcast[bot]` is a login shape, not a type. `type` (`User` / `Bot`) is
 * the discriminator that separates a human merge from an automated one, which is the
 * distinction the reconciler's note could not previously record. `id` is the only
 * stable identifier and is what an audit compares against, since every agent seat in
 * this org posts under one shared App id.
 *
 * Each field is independently nullable rather than the object being all-or-nothing: a
 * partial `merged_by` is still worth recording, and a reader that demanded all three
 * would discard the useful half of one.
 */
export type PullRequestMerger = { login: string | null; id: number | null; type: string | null };

export type GitHubCommitEvidenceResult =
  | { found: true }
  | { found: false }
  | { error: string };

export async function githubHasCommitEvidence(input: {
  repoFullName: string;
  sha: string;
}): Promise<GitHubCommitEvidenceResult> {
  const tokenResult = await getInstallationTokenResult();
  if (!tokenResult.ok) return { error: tokenResult.reason };
  try {
    const res = await ghFetch(
      `${gitHubApiBase(GITHUB_HOST)}/repos/${input.repoFullName}/commits/${input.sha}`,
      { headers: { ...GITHUB_API_HEADERS, authorization: `Bearer ${tokenResult.token}` } },
    );
    if (res.ok) return { found: true };
    const classified = await classifyGithubHttpFailure("commit", res);
    return classified.retryable ? { error: classified.reason } : { found: false };
  } catch {
    return { error: "commit_fetch_failed" };
  }
}

/**
 * Disambiguate an unresolvable pull-request lookup (PEN-5254).
 *
 * ⚠ PEN-6341 item 2 MOVED THE READER ONTO GRAPHQL AND THIS PROBE SURVIVED THAT,
 * narrower than before. The lookup is no longer a REST 404: `issueOrPullRequest`
 * resolves an ISSUE number by itself, on `__typename`, so that case never reaches
 * here. What does reach here is the one answer that survives the caller's
 * `errorTypes` filter -- a null node whose `errors` are ALL `NOT_FOUND`, which
 * cannot distinguish an absent number from a repository this installation cannot
 * see. A FORBIDDEN field, a `RATE_LIMITED` read and a query timeout are stopped
 * before this point precisely because the probe below could not tell them from a
 * real absence, and a readable repo would then stamp `notFound` on a pull request
 * that exists.
 *
 * The underlying ambiguity is the same one the REST 404 had, exactly as the
 * Actions arm's does: the pull request genuinely does not exist, or the repository
 * is invisible to this installation. Only the first is a caller error, and only the
 * first may ever reach the file-time refusal — telling an agent its PR number is
 * wrong while the App is mid-reinstall would refuse a correct card for a platform
 * fault.
 *
 * ⚠ The repo probe is what separates them, and it is why this is not implemented as
 * `retryable === false`. `isRetryableGithubHttpStatus` is `408 || 409 || 429 || >=500`,
 * so 401 and a non-rate-limit 403 are also non-retryable — a broken or revoked
 * installation token would then refuse every PR-gated escalation at the door, which
 * is the exact failure the refusal's own contract forbids. Only a 404 whose repo
 * probe came back readable sets `notFound`.
 *
 * ⭐ The most likely way this fires in practice is not a typo: `/pulls/{n}` 404s when
 * `n` is an ISSUE number rather than a pull request, and an agent has the issue
 * number to hand when it files the card.
 */
async function classifyPullRequestNotFound(input: {
  apiBase: string;
  repoFullName: string;
  token: string;
  signal?: AbortSignal;
}): Promise<PullRequestGateResult> {
  const probe = await probeRepoReadability({ ...input, reasonPrefix: "pull_request" });
  // The repo is readable, so the pull request really is absent.
  if (probe.readable) return { error: "pull_request_not_found", notFound: true };
  return { error: probe.reason };
}

export async function githubGetPullRequestGate(input: {
  repoFullName: string;
  prNumber: number;
  signal?: AbortSignal;
}): Promise<PullRequestGateResult> {
  const tokenResult = await getInstallationTokenResult(Date.now(), { signal: input.signal });
  if (!tokenResult.ok) return { error: tokenResult.reason };

  const node = await ghGraphQlPullRequestGateNode({
    token: tokenResult.token,
    repoFullName: input.repoFullName,
    prNumber: input.prNumber,
    signal: input.signal,
  });

  if (!node.ok) {
    // ⛔ ONLY an all-`NOT_FOUND` error set may reach the probe, and the reason is
    // the whole fail-safe story of this function. `ghGraphQlQuery` folds EVERY
    // `errors` entry into one `graphql_errors` reason -- correct for a caller
    // choosing a fail-closed default, and fail-OPEN here, because the probe that
    // follows can separate out only an INVISIBLE REPOSITORY. GitHub answers a
    // FORBIDDEN field, a `RATE_LIMITED` read and a query timeout with HTTP 200
    // plus `errors`, and the probe is REST `GET /repos/{o}/{r}` on a DIFFERENT
    // budget, so it typically answers 200 -- which would stamp
    // `notFound: true` on a pull request that exists and is merely unreadable
    // right now, and `notFound` is the one result that reaches a file-time
    // refusal. Before this reader moved to GraphQL that required a real REST 404
    // on `/pulls/{n}`; nothing weaker may be allowed to mean it.
    //
    // `errorTypes` carries one entry per error row with `null` for a row whose
    // `type` could not be read, so `every(... === "NOT_FOUND")` over a PRESENT,
    // NON-EMPTY array is a positive assertion: an absent channel, an empty one,
    // or a single unreadable row all fall through to the ambiguous arm.
    const notFoundOnly =
      node.reason === "graphql_errors" &&
      Array.isArray(node.errorTypes) &&
      node.errorTypes.length > 0 &&
      node.errorTypes.every((type) => type === "NOT_FOUND");
    if (notFoundOnly || node.reason === "pull_request_absent") {
      return await classifyPullRequestNotFound({
        apiBase: gitHubApiBase(GITHUB_HOST),
        repoFullName: input.repoFullName,
        token: tokenResult.token,
        signal: input.signal,
      });
    }
    // Everything else -- transport, a non-2xx (including the synthetic 403
    // `ghFetch` serves from its own rate-limit hold), an unreadable body, a null
    // `data`, and any `errors` set that is not purely NOT_FOUND -- is NOT a
    // statement about whether the pull request exists, so it must never reach
    // the probe and must never carry `notFound`.
    return { error: graphQlGateFailureReason(node.reason) };
  }

  // An ISSUE number is the likeliest way this gate's `notFound` fires in
  // practice, and GraphQL answers it in the SAME call -- `__typename`
  // discriminates issue / pull request / absent where REST needed a second repo
  // probe to tell the first two apart. Reaching here at all means `repository`
  // resolved, so the repository is demonstrably readable and the absence is
  // positive evidence.
  //
  // ⛔ Tested POSITIVELY, against `"Issue"`, never as `!== "PullRequest"`: the
  // negated form hands `notFound` to a missing or unrecognised `__typename` as
  // well, which is a payload this reader could not understand rather than
  // evidence of anything. GitHub always returns `__typename` when asked, so this
  // is defensive -- but `notFound` is exactly the flag that must rest on
  // positive evidence only, and an unreadable node falls to the same
  // `pull_request_state_missing` every other unreadable payload uses.
  if (node.data.__typename === "Issue") {
    return { error: "pull_request_not_found", notFound: true };
  }
  if (node.data.__typename !== "PullRequest") {
    return { error: "pull_request_state_missing" };
  }

  const state = readGraphQlPullRequestState(node.data);
  // Unreadable, or incoherent across the two fields -- see the helper. Reported
  // as the same reason the REST reader used for a state it could not read, so no
  // consumer gains a new string to handle.
  if (!state) return { error: "pull_request_state_missing" };
  // `closedAt` is surfaced ONLY so the closed-unmerged retirement can tell a
  // durable close from a close/reopen transient (PEN-5662). Passed through
  // verbatim rather than parsed -- the one consumer parses it, and a value this
  // reader cannot parse is not this reader's to discard.
  const closedAt = typeof node.data.closedAt === "string" ? node.data.closedAt : null;
  // `mergedBy` rides along for the same reason and on the same terms (PEN-6055).
  const mergedBy = readGraphQlPullRequestMerger(node.data.mergedBy);
  return { ...state, closedAt, mergedBy };
}

/**
 * Map a `ghGraphQlQuery` failure reason onto this reader's `pull_request_*`
 * namespace (PEN-6341 item 2).
 *
 * `http_<n>` keeps the `pull_request_http_<n>` form the REST classifier emitted,
 * so the strings a deferred gate records stay recognisable across the migration.
 *
 * ⚠ ONE DISTINCTION IS GENUINELY LOST AND IS NOT WORTH FAKING: the REST reader
 * separated a rate-limited 403 (`pull_request_rate_limited`) from any other 403
 * by reading the response headers, and `ghGraphQlQuery` does not hand back the
 * `Response`. A rate limit now records `pull_request_http_403`. No consumer
 * matches on either string -- every one of them defers on ANY `error` and the
 * reason is carried for telemetry and the retirement note -- so this costs
 * legibility, not behaviour. Inventing `rate_limited` from a bare 403 would be a
 * guess, and the synthetic 403 `ghFetch` serves from its own local hold is
 * byte-identical to GitHub's at this layer.
 */
function graphQlGateFailureReason(reason: string): string {
  if (reason === "transport") return "pull_request_fetch_failed";
  return `pull_request_${reason}`;
}

/**
 * Fold GraphQL's `PullRequestState` back into the REST-shaped `{ state, merged }`
 * pair every consumer of this reader was written against (PEN-6341 item 2).
 *
 * ## Why this is not a positional mapping
 *
 * REST reports `state` ∈ {`open`, `closed`} with `merged` as a SEPARATE boolean.
 * GraphQL FOLDS them: `PullRequestState` ∈ {`OPEN`, `CLOSED`, `MERGED`}, and
 * `MERGED` is a member REST has no equivalent of. Measured on this PR's own
 * repository, both surfaces, one pull request, 2026-11-13: REST
 * `{state: "closed", merged: true}` against GraphQL `{state: "MERGED", merged: true}`.
 * So lower-casing the GraphQL value and handing it on would make this function
 * bail on exactly the merged pull requests it exists to classify -- its caller
 * rejects anything that is neither `open` nor `closed`.
 *
 * ## Why the two fields are checked AGAINST each other
 *
 * `merged` is read from its own field rather than derived from the state, and
 * the two must agree: GitHub sets `MERGED` if and only if `merged` is true, so a
 * payload where they disagree is one this reader could not understand rather
 * than one describing an exotic pull request. Both directions of that
 * disagreement are harmful and NEITHER is merely conservative -- reporting
 * merged when it is not retires an approval card against a merge that never
 * happened, and reporting closed-unmerged when it IS merged routes it into the
 * closed-unmerged retirement, which is a different wrong disposition rather than
 * a safe wait. So an incoherent pair fails CLOSED, onto the same
 * `pull_request_state_missing` an unreadable REST body produced.
 */
function readGraphQlPullRequestState(pr: {
  state?: unknown;
  merged?: unknown;
}): { state: "open" | "closed"; merged: boolean } | null {
  const raw = typeof pr.state === "string" ? pr.state : null;
  const merged = pr.merged === true;
  if (raw === "OPEN") return merged ? null : { state: "open", merged: false };
  if (raw === "CLOSED") return merged ? null : { state: "closed", merged: false };
  if (raw === "MERGED") return merged ? { state: "closed", merged: true } : null;
  return null;
}

/**
 * Narrow GraphQL's `mergedBy` actor into the same `PullRequestMerger` the REST
 * reader produced (PEN-6055, PEN-6341 item 2).
 *
 * Three field-level differences, every one of them measured first-party on ONE
 * pull request across BOTH surfaces rather than read off documentation:
 *
 * | REST `merged_by` | GraphQL `mergedBy` |
 * |---|---|
 * | `id` (number) | `databaseId`, which lives on the CONCRETE types and not on the `Actor` interface, hence the inline fragments in the query |
 * | `type` (`User` / `Bot` / `Organization`) | `__typename`, identical for all three |
 * | `login` | the BARE slug for an App |
 *
 * ⛔ THE LOGIN IS THE ONE THAT BITES, AND IT IS THE SAME TRAP ALLY CAUGHT IN THE
 * PREVIOUS SLICE OF THIS MIGRATION. Measured on `Blockcast/paperclip#3694`,
 * 2026-11-13: REST `merged_by.login` is `allyblockcast[bot]` where GraphQL
 * `mergedBy.login` is `allyblockcast` with `__typename: "Bot"`. Both surfaces
 * report `id`/`databaseId` 290875700, so every OTHER field agrees and only the
 * login differs -- by a five-character suffix, on a value that is a non-empty
 * string either way, which is why no type, null or truthiness check can see it.
 * The suffix is re-attached from `__typename`, exactly as `githubFetchPrAuthorLogin`
 * does for `author`.
 *
 * Total over anything the API can return, like the reader it replaces: every
 * field is independently nullable, an actor with none of them readable is
 * reported as absence rather than as a row of nulls, and NOTHING here can fail
 * the lookup -- the gate verdict does not depend on who merged, only on whether
 * it merged.
 */
function readGraphQlPullRequestMerger(raw: unknown): PullRequestMerger | null {
  if (raw === null || typeof raw !== "object") return null;
  const actor = raw as { login?: unknown; databaseId?: unknown; __typename?: unknown };
  const type = typeof actor.__typename === "string" ? actor.__typename : null;
  const bare = typeof actor.login === "string" ? actor.login : null;
  const login = bare === null ? null : type === "Bot" ? withBotLoginSuffix(bare) : bare;
  const id =
    typeof actor.databaseId === "number" && Number.isFinite(actor.databaseId)
      ? actor.databaseId
      : null;
  return login === null && id === null && type === null ? null : { login, id, type };
}

/**
 * Re-attach GitHub's `[bot]` login suffix, idempotently (PEN-6341).
 *
 * GraphQL types an App actor as a `Bot` and returns the BARE slug where REST
 * returns `<slug>[bot]`. Shared by every reader migrated off REST so the
 * re-attachment rule has one home rather than one copy per call site.
 */
export function withBotLoginSuffix(login: string): string {
  return login.endsWith("[bot]") ? login : `${login}[bot]`;
}

export type OpenPullRequestOnBase = {
  number: number;
  title: string | null;
  url: string | null;
  headRef: string | null;
};

export type OpenPullRequestsOnBaseResult =
  | { pullRequests: OpenPullRequestOnBase[]; truncated: boolean }
  | { error: string };

const OPEN_PRS_ON_BASE_PAGE_SIZE = 100;

/**
 * Map a LIST reader's `ghGraphQlListPullRequests` failure onto the
 * `<surface>_*` vocabulary its REST pager emitted, so the strings already
 * recorded in tests and in the stacked-PR warn diagnostics stay recognisable
 * across the transport change (PEN-6341 item 2).
 *
 * Deliberately NOT `graphQlReviewsFailureReason`, which is the same shape and
 * a DIFFERENT mapping: that one spells a malformed payload
 * `reviews_payload_malformed`, where both REST pagers here spelled it
 * `<surface>_malformed`. Folding the two would silently re-spell a reason on
 * a reader that has already landed.
 */
function graphQlListFailureReason(surface: string, reason: string): string {
  // The REST readers' catch-all for a thrown fetch; the same condition.
  if (reason === "transport") return `${surface}_fetch_failed`;
  // Both REST readers answered a non-array body with this exact spelling.
  if (reason === "payload_malformed") return `${surface}_malformed`;
  return `${surface}_${reason}`;
}

/**
 * Pure payload parse, split from the fetch so the decision logic is testable
 * without network or credentials — the same injection-seam reasoning as
 * `ReadPullRequestGate` in the terminal-gate reconciler.
 */
export function parseOpenPullRequestsOnBasePayload(page: GraphQlPullRequestPage): OpenPullRequestsOnBaseResult {
  // An unreadable page is not an empty one. Reporting `[]` would be a
  // confident "this branch had no stacked children" for a response we could
  // not read at all — the same false all-clear `listOpenPullRequests` refuses.
  if (!page.ok) return { error: graphQlListFailureReason("open_pull_requests", page.reason) };

  // `malformed` is deliberately NOT consulted: this reader's caller warns and
  // moves on rather than pruning anything, so a node it could not read is the
  // same non-event the REST reader's `continue` made it. The reconciler, whose
  // caller DOES prune on absence, does consult it.
  return {
    pullRequests: page.pullRequests.map((pr) => ({
      number: pr.number,
      title: pr.title,
      url: pr.url,
      headRef: pr.headRefName,
    })),
    // One page is the whole answer for any real stacked chain. Surface the cap
    // anyway: "there may be more" is a different claim from "these are all of
    // them", and a silent prefix reads as the latter.
    //
    // PEN-6341: this is now `pageInfo.hasNextPage` rather than "the page came
    // back full", which is STRICTER and correct rather than a regression — a
    // chain that happens to hold exactly OPEN_PRS_ON_BASE_PAGE_SIZE children
    // is no longer reported as possibly-incomplete when it is provably whole.
    truncated: page.hasNextPage,
  };
}

/**
 * Open PRs targeting `baseRef` — the stacked children of a branch (BLO-29856).
 *
 * Uses GitHub's own `?base=` filter rather than enumerating every open PR and
 * filtering client-side. A stacked chain is a handful of PRs, so the server-side
 * filter is one request instead of one per 100 open PRs in the repo.
 *
 * Fails closed. An unreadable enumeration is NOT an empty one, and the caller
 * must be able to tell those apart: coercing a failed read to "no stacked
 * children" reproduces exactly the silent no-wake this lookup exists to break.
 */
export async function githubListOpenPullRequestsByBase(input: {
  repoFullName: string;
  baseRef: string;
  signal?: AbortSignal;
}): Promise<OpenPullRequestsOnBaseResult> {
  const tokenResult = await getInstallationTokenResult(Date.now(), { signal: input.signal });
  if (!tokenResult.ok) return { error: tokenResult.reason };

  // PEN-6341 item 2: `?base=` becomes `baseRefName`, a GraphQL VARIABLE, so
  // the `encodeURIComponent` the URL form needed is gone with the URL.
  return parseOpenPullRequestsOnBasePayload(
    await ghGraphQlListPullRequests({
      token: tokenResult.token,
      repoFullName: input.repoFullName,
      states: ["OPEN"],
      baseRefName: input.baseRef,
      first: OPEN_PRS_ON_BASE_PAGE_SIZE,
      signal: input.signal,
    }),
  );
}

export type OpenPullRequestAtHead = { number: number; url: string | null };

export type OpenPullRequestsAtHeadResult = { pullRequests: OpenPullRequestAtHead[] } | { error: string };

const OPEN_PRS_AT_HEAD_PAGE_SIZE = 100;
const OPEN_PRS_AT_HEAD_HARD_LIMIT_PAGES = 10;

/**
 * Pure page parse, split from the fetch for the same injection-seam reason as
 * `parseOpenPullRequestsOnBasePayload`.
 *
 * Named `...Page` rather than `...Payload` because it no longer takes one:
 * PEN-6341 item 2 slice 4 moved this reader to
 * {@link ghGraphQlCommitAssociatedPullRequests}, and the REST body the old
 * name described does not exist on this path any more.
 *
 * Filters on BOTH `state` and `headRefOid`, and neither predicate is
 * redundant:
 *
 * - `Commit.associatedPullRequests` returns every pull request this commit is
 *   *associated* with, which includes closed and merged ones. A verdict is only
 *   a property of the heads that can still merge, and a closed PR's stale red
 *   would pin an open sibling red forever with no lever to clear it.
 * - It also returns a PR that merely *contains* the commit somewhere in its
 *   branch, not only one whose head it is. A status is written at one SHA and
 *   read as that tree's verdict, so a review of a LATER head says nothing about
 *   this one; crediting it would let a descendant's finding redden an ancestor
 *   that nobody has reviewed, and a descendant's clean review hide a finding
 *   raised here.
 *
 * ⛔ A MALFORMED ROW IS AN ERROR HERE, WHERE THE REST PARSE SKIPPED IT, AND
 * THAT IS A DELIBERATE TIGHTENING RATHER THAN AN INHERITED DEFAULT. Under
 * REST a malformed entry was a value GitHub does not emit. Under GraphQL the
 * same counter covers an UNRESOLVABLE node -- a row the connection counted and
 * this token cannot read -- which is a routine outcome of an installation
 * token meeting a private fork, and it renders as a confident SHORTER list
 * rather than as any kind of failure. The one caller reads "no peers" as
 * licence to publish its own green, so a list that is short for a reason it
 * cannot see IS the PEN-3818 bypass. Unreadable, never fewer.
 *
 * An unreadable page is likewise an error, never an empty one.
 */
export function parseOpenPullRequestsAtHeadPage(
  page: GraphQlCommitPullRequestPage,
  sha: string,
): OpenPullRequestsAtHeadResult {
  if (!page.ok) return { error: graphQlListFailureReason("open_pull_requests_at_head", page.reason) };
  if (page.malformed > 0) return { error: "open_pull_requests_at_head_malformed" };

  const pullRequests: OpenPullRequestAtHead[] = [];
  for (const entry of page.pullRequests) {
    if (entry.state !== "OPEN") continue;
    if (typeof entry.headRefOid !== "string") continue;
    if (entry.headRefOid.toLowerCase() !== sha.toLowerCase()) continue;
    pullRequests.push({ number: entry.number, url: entry.url });
  }
  return { pullRequests };
}

/**
 * Every OPEN pull request whose head is exactly `sha` (PEN-3818).
 *
 * A commit status is keyed by SHA; a review verdict is computed from one pull
 * request's review history. Those two scopes are not the same, and nothing
 * reconciled them: opening any pull request at another PR's head SHA published
 * that new PR's verdict — legitimately fail-open, since nothing has reviewed
 * it — over the victim's red findings gate. Reproduced against production on
 * 2026-10-05 with one `gh pr create`, and it does not self-heal: closing the
 * probe PR and deleting its branch left the false green standing.
 *
 * This enumeration is what lets the publisher ask the SHA-scoped question
 * instead of the PR-scoped one. It is NOT the ordering fix that row proposed
 * first: evaluations of one head are already serialized cross-process by
 * `withGithubStatusDeliveryLock`, which is keyed `repo#headSha`. Ordering was
 * never the defect — with perfect serialization the wrong PR still wins, it
 * just wins last.
 *
 * Fails closed, and the distinction carries real weight here. An unreadable
 * enumeration is NOT an empty one: coercing a failed read to "no peers" would
 * restore exactly the fail-open this exists to close, and would do it on the
 * quiet path where no status changes state. The caller must refuse to publish
 * and let the next webhook re-evaluate.
 *
 * ⚠ Two documented limits on completeness, neither reaching a current attack
 * path, both worth knowing before treating this as an exhaustive enumeration:
 *
 * - The association index can LAG for a brand-new pull request. That lag does
 *   not run in the bypass's direction — the victim is the long-open PR, indexed
 *   long ago — and the caller skips its own row regardless.
 * - Once the commit is on the DEFAULT BRANCH, GitHub documents the REST
 *   endpoint this used to call as returning only the pull request that merged
 *   it. A victim head on the default branch is already merged, so no gate
 *   decision rides on it either way. ⚠ PEN-6341 item 2 slice 4 moved this to
 *   GraphQL `Commit.associatedPullRequests`, and NOTHING HERE ESTABLISHES that
 *   the same narrowing applies to that field -- it is documented of the REST
 *   route, and the migration did not re-measure it. Recorded as unverified
 *   rather than carried across as though it had been, and it does not change
 *   the conclusion: the reachable direction is MORE rows, not fewer, and the
 *   `headRefOid` filter drops those anyway.
 */
export async function githubListOpenPullRequestsForHeadSha(input: {
  repoFullName: string;
  sha: string;
  signal?: AbortSignal;
}): Promise<OpenPullRequestsAtHeadResult> {
  const token = await getInstallationToken(Date.now(), { signal: input.signal });
  if (!token) return { error: "open_pull_requests_at_head_no_token" };
  const pullRequests: OpenPullRequestAtHead[] = [];
  // Rows this loop has taken off the CONNECTION, which is not the same number
  // as `pullRequests.length` and must never be replaced by it. The helper's
  // resolve-shortfall arm compares `totalCount` -- a count of every associated
  // pull request -- against what THIS page should hold, so the offset it needs
  // is the RAW node count already consumed. `pullRequests` is the FILTERED
  // list: `parseOpenPullRequestsAtHeadPage` drops every row that is not OPEN
  // at this exact head, and `associatedPullRequests` has no `states:` filter,
  // so in the realistic case most rows a commit is associated with are
  // dropped. Passing the filtered count under-states what page 1 consumed,
  // which over-states what page 2 owes, and page 2 is then scored short and
  // refused. That fails CLOSED -- the gate withholds its green -- so it is a
  // liveness defect rather than a bypass, and it is invisible to any fixture
  // whose rows all survive the filter.
  let rawRead = 0;

  let cursor: string | null = null;
  for (let page = 1; page <= OPEN_PRS_AT_HEAD_HARD_LIMIT_PAGES; page += 1) {
    const result: GraphQlCommitPullRequestPage = await ghGraphQlCommitAssociatedPullRequests({
      token,
      repoFullName: input.repoFullName,
      sha: input.sha,
      first: OPEN_PRS_AT_HEAD_PAGE_SIZE,
      cursor,
      alreadyRead: rawRead,
      signal: input.signal,
    });
    const parsed = parseOpenPullRequestsAtHeadPage(result, input.sha);
    if ("error" in parsed) return parsed;
    // PEN-6341: the stop condition is now `pageInfo.hasNextPage`, an explicit
    // statement by the server, where the REST loop had to INFER it from a page
    // coming back short. Same direction as the base-list reader: it moves only
    // toward fewer false "there may be more", because a page that happens to
    // hold exactly OPEN_PRS_AT_HEAD_PAGE_SIZE rows is no longer followed by a
    // speculative request. `result.ok` is implied -- `parsed` would have
    // returned above otherwise -- but is narrowed explicitly for the compiler.
    if (!result.ok) return { error: "open_pull_requests_at_head_malformed" };
    pullRequests.push(...parsed.pullRequests);
    // The parser refuses any page carrying `malformed > 0`, so past that check
    // `result.pullRequests` IS every node the page returned.
    rawRead += result.pullRequests.length;

    if (!result.hasNextPage) return { pullRequests };
    cursor = result.endCursor;
    // A cursorless "there is more" cannot be followed, and silently stopping
    // here would report a PREFIX as the whole enumeration.
    if (cursor === null) return { error: "open_pull_requests_at_head_truncated" };
  }
  // Ran out of pages rather than running out of results. A truncated
  // enumeration cannot support "no other PR at this head is red", so it is an
  // error, not a prefix -- same reason the comment pagination hard limit
  // returns null rather than what it had.
  return { error: "open_pull_requests_at_head_truncated" };
}

export type BranchState = "exists" | "deleted" | "unknown";

/**
 * Does `branch` still exist? (BLO-29856)
 *
 * Disambiguates an empty stacked-child enumeration. When a merged PR's head
 * branch is deleted (`delete_branch_on_merge`, or the "Delete branch" button),
 * GitHub auto-retargets every PR based on it. Those children no longer match
 * `?base=<merged head>`, so the enumeration returns nothing, and the retarget
 * is bare with no rebase: the exact state a rewriting merge makes unsafe.
 *
 * 404 reads as `deleted`: callers have just read this repository's pulls with
 * the same token, so the repository itself is visible. Any other unreadable
 * answer is `unknown`, never `exists`, so a failed read cannot pass for proof
 * that the empty enumeration was the whole story.
 */
export async function githubResolveBranchState(input: {
  repoFullName: string;
  branch: string;
  signal?: AbortSignal;
}): Promise<BranchState> {
  const tokenResult = await getInstallationTokenResult(Date.now(), { signal: input.signal });
  if (!tokenResult.ok) return "unknown";
  try {
    const res = await ghFetch(
      `${gitHubApiBase(GITHUB_HOST)}/repos/${input.repoFullName}/branches/${encodeURIComponent(input.branch)}`,
      {
        headers: { ...GITHUB_API_HEADERS, authorization: `Bearer ${tokenResult.token}` },
        signal: input.signal,
      },
    );
    if (res.ok) return "exists";
    return res.status === 404 ? "deleted" : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Did the merge preserve the base PR's commit SHAs, or rewrite them? (BLO-29856)
 *
 * This decides what a stacked child must be told to do, and the two answers take
 * opposite actions:
 *
 *  - `merge_commit` — the base's commits are on the target branch under their
 *    original SHAs, so the child's base SHA is still an ancestor and a bare
 *    retarget is clean.
 *  - `rewritten` — rebase-merge and squash-merge both land the base's work under
 *    NEW SHAs. The child's old base is no longer an ancestor, so retargeting
 *    alone REPLAYS the base PR's entire diff into the child. It needs a rebase.
 *
 * Derived from the merge commit's parent count, the only signal GitHub gives:
 * `pull_request.closed` carries no `merge_method`, and a repo's enabled merge
 * methods say what was *allowed*, not what was *used*. Two parents is a true
 * merge commit; one parent is squash or rebase. Squash and rebase are
 * deliberately NOT told apart — they have the same consequence for a child.
 *
 * `unknown` on any read failure, and the caller must say so rather than guess.
 * Recommending a bare retarget after a rebase is the specific trap this exists
 * to stop, so an unverified guess in that direction is worse than no advice.
 */
export type MergeHistoryShape = "merge_commit" | "rewritten" | "unknown";

/** Pure half of `githubResolveMergeHistoryShape`, split so it is testable without network. */
export function parseMergeHistoryShape(body: unknown): MergeHistoryShape {
  const parents = (body as { parents?: unknown } | null)?.parents;
  if (!Array.isArray(parents)) return "unknown";
  return parents.length >= 2 ? "merge_commit" : "rewritten";
}

export async function githubResolveMergeHistoryShape(input: {
  repoFullName: string;
  mergeCommitSha: string;
  signal?: AbortSignal;
}): Promise<MergeHistoryShape> {
  const tokenResult = await getInstallationTokenResult(Date.now(), { signal: input.signal });
  if (!tokenResult.ok) return "unknown";
  try {
    const res = await ghFetch(
      `${gitHubApiBase(GITHUB_HOST)}/repos/${input.repoFullName}/commits/${input.mergeCommitSha}`,
      {
        headers: { ...GITHUB_API_HEADERS, authorization: `Bearer ${tokenResult.token}` },
        signal: input.signal,
      },
    );
    if (!res.ok) return "unknown";
    return parseMergeHistoryShape(await res.json().catch(() => null));
  } catch {
    return "unknown";
  }
}

/**
 * Is a named status context actually **required to merge** on the branch this
 * PR targets? (PEN-3487)
 *
 * The same context name carries opposite consequences across our repos —
 * measured 2026-09-24, `review/ally-complete` is one of ten required contexts on
 * `Blockcast/penstock-llm-proxy-core`, is not required at all on
 * `Blockcast/paperclip` (whose `master` requires exactly `verify`), and
 * `Blockcast/onprem-k8s` requires none. A reader who sees that context red has
 * no way to tell which of those they are looking at, and the cost is not
 * hypothetical: PEN-3487 was filed as a merge-pipeline blocker, escalated, and
 * absorbed hours of investigation across three agents before anyone read
 * `branches/master` and found the gate blocks nothing there.
 *
 * Three outcomes, kept distinct on purpose. `unknown` must never collapse into
 * `not_required`: "we could not read branch protection" and "we read it and the
 * context is absent" are opposite facts, and flattening them would put a
 * confident all-clear on an unread gate.
 *
 * **Two surfaces, and reading only one is how this function tells the exact lie
 * it exists to remove.** Classic branch protection and repository/organization
 * rulesets can each require a status check independently, and
 * `GET /branches/{branch}` reports only the first. `Blockcast/hang-mmt-fec` is
 * the worked case, measured 2026-09-26: `main` returns
 * `protected: true` with `required_status_checks: {checks: [], contexts: [],
 * enforcement_level: "off"}` — an empty classic set — while org ruleset
 * `19274071` requires `review/ally-complete`, `Check` and `Runner policy` there.
 * Reading classic alone would answer `not_required` about a gate that genuinely
 * blocks the merge, and the empty-union case is a `200`, so no `unknown` guard
 * catches it. `GET /repos/{repo}/rules/branches/{ref}` returns the rules *in
 * effect* — including org-level rulesets — and is readable by this token.
 *
 * Absence is therefore only asserted from BOTH surfaces. If the ruleset read
 * fails, a context missing from classic protection is `unknown`, never
 * `not_required`. Presence needs only one: a ruleset cannot un-require what
 * classic protection requires, so a hit in classic short-circuits and skips the
 * second call.
 *
 * Readability note: this uses `GET /repos/{repo}/branches/{branch}`, whose
 * `.protection` summary an ordinary installation token CAN read. The narrower
 * `branches/{branch}/protection` endpoint 403s for a non-admin App, which is the
 * read that has repeatedly been mistaken for "the required set is unknowable
 * from an agent seat". `rules/branches/{ref}` is readable from that same seat.
 */
export type PrRequiredStatusContextLookup =
  | {
    outcome: "required";
    baseRef: string;
    requiredContexts: string[];
    /** Which surface required it — a ruleset is the one readers cannot see. */
    source: "branch_protection" | "ruleset";
  }
  | {
    outcome: "not_required";
    baseRef: string;
    /**
     * CLASSIC branch protection only — deliberately not a union of both
     * surfaces. A ruleset that requires a context is already reported through
     * `requiredContexts`, so folding it in here would add nothing a reader can
     * see while making the field mean "protected by something, somewhere",
     * which is a different and weaker claim than the name suggests. Read it as
     * "`branches/{b}` reports this branch protected", and only when
     * `requiredContexts` is empty — that is the sole consumer (the merge-impact
     * notice in `heartbeat.ts`).
     */
    branchProtected: boolean;
    requiredContexts: string[];
  }
  // `baseRef` is present whenever the base ref resolved and only a later read
  // failed, so the notice can name the branch it could not read.
  | { outcome: "unknown"; reason: string; baseRef?: string };

function encodeGitRefPath(ref: string): string {
  // Branch names legitimately contain `/`, which must stay a path separator;
  // everything else gets encoded so a ref cannot escape the path.
  return ref.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

type RequiredContextsRead =
  | { ok: true; contexts: string[]; branchProtected: boolean }
  | { ok: false; reason: string };

/** Classic branch protection, via the `.protection` summary on `branches/{b}`. */
async function readClassicRequiredContexts(
  apiBase: string,
  repoFullName: string,
  baseRef: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<RequiredContextsRead> {
  try {
    const res = await ghFetch(
      `${apiBase}/repos/${repoFullName}/branches/${encodeGitRefPath(baseRef)}`,
      { headers, signal },
    );
    if (!res.ok) {
      const classified = await classifyGithubHttpFailure("required_context_branch", res);
      return { ok: false, reason: classified.reason };
    }
    const body = (await res.json().catch(() => null)) as {
      protected?: boolean;
      protection?: {
        enabled?: boolean;
        required_status_checks?: {
          contexts?: unknown;
          checks?: unknown;
        };
      };
    } | null;
    if (!body) return { ok: false, reason: "required_context_branch_body_missing" };

    const required = body.protection?.required_status_checks;
    // `contexts` is the legacy shape and `checks[].context` the current one;
    // GitHub still returns both, but a repo configured only through the newer
    // API can come back with an empty `contexts`. Union them rather than
    // trusting either alone — reading only `contexts` would report a genuinely
    // required check as unrequired, which is the one error direction that
    // matters here.
    //
    // `enforcement_level` is deliberately NOT consulted. Every repo measured
    // with checks disabled returned `"off"` alongside an empty `contexts`, so
    // the disagreeing case is unobserved; if it ever occurs, reporting a listed
    // context as `required` merely tells a reader to look, whereas honouring
    // `"off"` would print an all-clear over a gate we cannot prove is inert.
    const fromContexts = Array.isArray(required?.contexts)
      ? required.contexts.filter((value): value is string => typeof value === "string")
      : [];
    const fromChecks = Array.isArray(required?.checks)
      ? required.checks
        .map((check) =>
          check && typeof check === "object" && typeof (check as { context?: unknown }).context === "string"
            ? (check as { context: string }).context
            : null
        )
        .filter((value): value is string => value !== null)
      : [];
    return {
      ok: true,
      contexts: [...new Set([...fromContexts, ...fromChecks])],
      branchProtected: body.protected === true || body.protection?.enabled === true,
    };
  } catch {
    return { ok: false, reason: "required_context_branch_fetch_failed" };
  }
}

/**
 * Repository- and organization-level rulesets in effect for this ref, via
 * `rules/branches/{ref}`. Invisible to `branches/{b}` — see the type doc.
 *
 * Ruleset `enforcement` is not consulted, for the same reason `enforcement_level`
 * is not on the classic surface — but here it is not a choice: the payload does
 * not carry it. Re-measured 2026-09-30 against `Blockcast/hang-mmt-fec`'s `main`,
 * every rule object has exactly the keys
 * `["parameters","ruleset_id","ruleset_source","ruleset_source_type","type"]`;
 * there is no ruleset-level `enforcement`, so a dry-run (`evaluate`) ruleset is
 * indistinguishable from an active one in what we can read. Whether the endpoint
 * filters dry-run rulesets out before returning them is UNMEASURED — an open
 * question, not a known defect — and it is not settleable from this seat:
 * `GET /orgs/{org}/rulesets`, which would name each ruleset's enforcement mode,
 * returns `403 Resource not accessible by integration` to the App token.
 *
 * Shipping on the unmeasured case is deliberate, and the error direction is the
 * cautious one: if a dry-run ruleset does leak through, we over-report a context
 * as required, which tells a reader to go look at a gate that turns out to be
 * inert. Filtering on a field we cannot see would instead risk printing an
 * all-clear over a ruleset that genuinely blocks the merge — the
 * `Blockcast/hang-mmt-fec` failure this whole two-surface read exists to remove.
 */
async function readRulesetRequiredContexts(
  apiBase: string,
  repoFullName: string,
  baseRef: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ ok: true; contexts: string[] } | { ok: false; reason: string }> {
  try {
    const res = await ghFetch(
      `${apiBase}/repos/${repoFullName}/rules/branches/${encodeGitRefPath(baseRef)}`,
      { headers, signal },
    );
    if (!res.ok) {
      const classified = await classifyGithubHttpFailure("required_context_rules", res);
      return { ok: false, reason: classified.reason };
    }
    const body = await res.json().catch(() => null);
    // An empty array is the normal answer for a repo with no rulesets, so the
    // shape check must not treat `[]` as unreadable. A non-array body is.
    if (!Array.isArray(body)) return { ok: false, reason: "required_context_rules_body_missing" };

    const contexts: string[] = [];
    for (const rule of body) {
      if (!rule || typeof rule !== "object") continue;
      if ((rule as { type?: unknown }).type !== "required_status_checks") continue;
      const checks = (rule as { parameters?: { required_status_checks?: unknown } })
        .parameters?.required_status_checks;
      if (!Array.isArray(checks)) continue;
      for (const check of checks) {
        if (check && typeof check === "object" && typeof (check as { context?: unknown }).context === "string") {
          contexts.push((check as { context: string }).context);
        }
      }
    }
    return { ok: true, contexts: [...new Set(contexts)] };
  } catch {
    return { ok: false, reason: "required_context_rules_fetch_failed" };
  }
}

export async function githubGetPrRequiredStatusContext(input: {
  repoFullName: string;
  prNumber: number;
  context: string;
  signal?: AbortSignal;
}): Promise<PrRequiredStatusContextLookup> {
  const context = input.context.trim();
  if (!context) return { outcome: "unknown", reason: "status_context_empty" };

  const tokenResult = await getInstallationTokenResult(Date.now(), { signal: input.signal });
  if (!tokenResult.ok) return { outcome: "unknown", reason: tokenResult.reason };
  const headers = { ...GITHUB_API_HEADERS, authorization: `Bearer ${tokenResult.token}` };
  const apiBase = gitHubApiBase(GITHUB_HOST);

  let baseRef: string;
  {
    // PEN-6341: one GraphQL field instead of a whole REST pull-request payload.
    // `ghGraphQlPullRequestFields` never throws, so the try/catch this replaced
    // has no remaining job. The failure REASON is now the helper's own
    // (`http_403`, `graphql_errors`, `transport`, ...) under the same prefix the
    // REST classifier used, so the diagnostic stays readable while the OUTCOME
    // is unchanged: every unreadable response was already `unknown`, and still
    // is.
    const pr = await ghGraphQlPullRequestFields({
      token: tokenResult.token,
      repoFullName: input.repoFullName,
      prNumber: input.prNumber,
      signal: input.signal,
    });
    if (!pr.ok) {
      return { outcome: "unknown", reason: `required_context_pull_request_${pr.reason}` };
    }
    const ref = typeof pr.data.baseRefName === "string" ? pr.data.baseRefName.trim() : "";
    if (!ref) return { outcome: "unknown", reason: "required_context_base_ref_missing" };
    baseRef = ref;
  }

  const classic = await readClassicRequiredContexts(
    apiBase,
    input.repoFullName,
    baseRef,
    headers,
    input.signal,
  );
  if (!classic.ok) return { outcome: "unknown", reason: classic.reason, baseRef };

  // Presence needs one surface; absence needs both. A hit here is final, so the
  // ruleset call is skipped.
  if (classic.contexts.includes(context)) {
    return {
      outcome: "required",
      baseRef,
      requiredContexts: [...classic.contexts].sort(),
      source: "branch_protection",
    };
  }

  const ruleset = await readRulesetRequiredContexts(
    apiBase,
    input.repoFullName,
    baseRef,
    headers,
    input.signal,
  );
  // Classic said no and the second surface is unreadable, so "absent" is
  // unproven. Asserting `not_required` from here is the Blockcast/hang-mmt-fec
  // failure: a confident "does not block merge" over a gate that does.
  if (!ruleset.ok) return { outcome: "unknown", reason: ruleset.reason, baseRef };

  const requiredContexts = [...new Set([...classic.contexts, ...ruleset.contexts])].sort();
  if (ruleset.contexts.includes(context)) {
    return { outcome: "required", baseRef, requiredContexts, source: "ruleset" };
  }
  return {
    outcome: "not_required",
    baseRef,
    // Classic only. `|| ruleset.contexts.length > 0` was here and was dead: the
    // sole consumer reads this field only when `requiredContexts` is empty, and
    // `requiredContexts` is the union of both surfaces, so a non-empty
    // `ruleset.contexts` makes that read unreachable. See the type doc.
    branchProtected: classic.branchProtected,
    requiredContexts,
  };
}

/**
 * Which merged PR put `headRef`'s work on the target branch? (BLO-36775)
 *
 * When GitHub auto-retargets a stacked child after its base branch is deleted,
 * it fires `pull_request.edited` with `changes.base.ref.from`. That names the
 * child directly — but the PR in the payload is the CHILD, so the merge whose
 * shape decides retarget-vs-rebase is no longer in the delivery. This looks it
 * up from the old base ref.
 *
 * `none` is load-bearing and is NOT a failure: a base branch can be deleted
 * without ever being merged, and a human can retarget a PR by hand. Both fire
 * the same `edited` event, and neither is a stacked-child orphaning. Treating
 * `none` as a wake would put this path's false-positive rate back where the
 * `?base=` enumeration's warn already is.
 *
 * `error` is kept distinct from `none` for the same reason the enumeration
 * does: an unreadable answer is not "nothing merged this branch", and coercing
 * it to `none` would restore the silence this whole path exists to break.
 */
export type MergedPullRequestForHeadRef =
  | { outcome: "found"; prNumber: number; mergeCommitSha: string | null }
  | { outcome: "none" }
  | { outcome: "error"; reason: string };

/**
 * GitHub's per-page maximum, not its default of 30. Because a full page is
 * treated as unreadable (below), this number IS the frequency of the
 * permanently-suppressed-wake-plus-warn outcome: 100 costs the same single
 * request and pushes that branch ~3.3x further out. Exported so the boundary
 * test cannot drift from the fetcher.
 */
export const MERGED_PR_FOR_HEAD_REF_PAGE_SIZE = 100;

/** Pure half of {@link githubResolveMergedPullRequestForHeadRef}, testable without network. */
export function parseMergedPullRequestForHeadRef(
  page: GraphQlPullRequestPage,
  /**
   * The owner REST's `?head=owner:ref` qualification named. GraphQL's
   * `headRefName` matches a bare branch NAME, so without this a FORK carrying
   * the same branch name matches too — see the filter below.
   */
  expectedHeadOwner: string,
): MergedPullRequestForHeadRef {
  if (!page.ok) return { outcome: "error", reason: graphQlListFailureReason("merged_pull_request", page.reason) };

  // One page is fetched, so a second page is not provably absent: the merge
  // that triggered this retarget can be on it (a recycled branch name like
  // `dev` reaches a full page eventually). Scanning the prefix would report
  // `none`, or an older merge, for a read we could not complete, and `none`
  // suppresses the wake. So a further page is unreadable, exactly as the
  // invariant on `MergedPullRequestForHeadRef` requires.
  //
  // PEN-6341: `pageInfo.hasNextPage` replaces "the page came back full", and
  // it fires STRICTLY LESS OFTEN for two independent reasons — it is exact
  // rather than a proxy, and `states: [MERGED]` filters closed-but-unmerged
  // PRs out SERVER-side, so they no longer consume page slots on a recycled
  // branch name. Both move in the same direction: fewer wakes suppressed by a
  // page we could in fact have read.
  if (page.hasNextPage) {
    return { outcome: "error", reason: "merged_pull_request_truncated" };
  }

  // A branch name can be reused, so the head-ref filter can legitimately
  // return several merged PRs. The most recently merged one is the one whose
  // merge triggered this retarget; ordering is taken from `mergedAt` rather
  // than from the response order, which is `CREATED_AT` descending (a PR
  // opened earlier can merge later).
  let best: { prNumber: number; mergeCommitSha: string | null; mergedAtMs: number } | null = null;
  for (const pr of page.pullRequests) {
    // Re-impose REST's `owner:ref` qualification. A PR opened from a FORK
    // whose branch happens to share this name matches `headRefName` and is
    // NOT a stacked child of ours; taking its merge commit would wake the
    // wrong child with the wrong SHA. An unreadable owner cannot be confirmed
    // to be ours, and REST's filter would not have returned it either, so it
    // is skipped on the same terms.
    if (
      pr.headRepositoryOwnerLogin === null ||
      pr.headRepositoryOwnerLogin.toLowerCase() !== expectedHeadOwner.toLowerCase()
    ) {
      continue;
    }
    // Belt-and-braces behind `states: [MERGED]`: an entry with no readable
    // merge instant cannot be ordered, and an abandoned base is not a base
    // whose work landed anywhere.
    if (pr.mergedAt === null) continue;
    const mergedAtMs = Date.parse(pr.mergedAt);
    if (Number.isNaN(mergedAtMs)) continue;
    if (best && mergedAtMs <= best.mergedAtMs) continue;
    best = { prNumber: pr.number, mergeCommitSha: pr.mergeCommitSha, mergedAtMs };
  }
  return best
    ? { outcome: "found", prNumber: best.prNumber, mergeCommitSha: best.mergeCommitSha }
    : { outcome: "none" };
}
export async function githubResolveMergedPullRequestForHeadRef(input: {
  repoFullName: string;
  headRef: string;
  signal?: AbortSignal;
}): Promise<MergedPullRequestForHeadRef> {
  const tokenResult = await getInstallationTokenResult(Date.now(), { signal: input.signal });
  if (!tokenResult.ok) return { outcome: "error", reason: tokenResult.reason };

  // REST's `?head=` wanted `owner:ref`. The owner is this repository's, not a
  // fork's: GitHub only lets a PR target a branch in the base repository, so a
  // stacked child's old base always lived here.
  //
  // PEN-6341 item 2: GraphQL's `headRefName` takes the BARE branch name and has
  // no owner half, so the qualification moves from the query to the parse — the
  // owner is handed down and each node is checked against it there.
  const owner = input.repoFullName.split("/")[0] ?? "";
  return parseMergedPullRequestForHeadRef(
    await ghGraphQlListPullRequests({
      token: tokenResult.token,
      repoFullName: input.repoFullName,
      // NOT `[CLOSED]`. GraphQL SPLITS these two where REST's `?state=closed`
      // folds them, so `[CLOSED]` returns ZERO merged pull requests and this
      // reader would answer `none` — suppressing the wake — for every branch it
      // exists to resolve. Measured; see `GraphQlPullRequestState`.
      states: ["MERGED"],
      headRefName: input.headRef,
      first: MERGED_PR_FOR_HEAD_REF_PAGE_SIZE,
      signal: input.signal,
    }),
    owner,
  );
}

/**
 * Terminal-state lookup for a single Actions run, used to decide whether a board
 * approval card that points at that run is still worth a human's attention.
 *
 * The three outcomes are kept distinct on purpose (BLO-29359). A card must only be
 * closed on positive evidence that its gate is over: `not_found` is that evidence
 * (the run is gone), `error` explicitly is NOT — a rate-limited or 5xx lookup must
 * leave the card alone and retry, or a throttled GitHub would silently retire live
 * gates.
 *
 * A raw 404 is *not* by itself that positive evidence: GitHub returns it for an
 * inaccessible repository as readily as for a deleted run. `not_found` is therefore
 * only returned once the repository has been confirmed readable — see
 * `classifyWorkflowRunNotFound`.
 */
export type WorkflowRunLookup =
  | { outcome: "found"; status: string; conclusion: string | null; htmlUrl: string | null }
  | { outcome: "not_found" }
  | { outcome: "error"; retryable: boolean; reason: string };

/**
 * Disambiguate a 404 on a workflow-run lookup.
 *
 * GitHub returns 404 both for a run that has genuinely been deleted *and* for a
 * repository the installation token cannot see — an App that was never installed on
 * it, had its access revoked, or a private repo outside the installation. Those are
 * opposite facts with opposite consequences: `not_found` is the single outcome that
 * closes an approval card, so treating an access failure as a deleted run would
 * irreversibly cancel every live gate in that repository, which is exactly the bulk
 * retirement `githubGetWorkflowRun`'s contract forbids.
 *
 * So probe the repository itself. A readable repo makes the run's absence positive
 * evidence; anything else is ambiguous and must defer instead of closing.
 */
async function classifyWorkflowRunNotFound(input: {
  apiBase: string;
  repoFullName: string;
  token: string;
}): Promise<WorkflowRunLookup> {
  const probe = await probeRepoReadability({ ...input, reasonPrefix: "workflow_run" });
  // The repo is readable, so the run really is gone.
  if (probe.readable) return { outcome: "not_found" };
  return { outcome: "error", retryable: probe.retryable, reason: probe.reason };
}

type RepoReadabilityProbe =
  | { readable: true }
  | { readable: false; retryable: boolean; reason: string };

/**
 * Is this repository readable by the installation token right now?
 *
 * Extracted from `classifyWorkflowRunNotFound` (PEN-5254) so the pull-request arm
 * can reuse it rather than re-derive it. Nothing about the probe was run-specific
 * except its `reason` prefix, which is now a parameter — the Actions arm's reason
 * strings are byte-identical to before, so its behaviour is unchanged.
 *
 * The caller's 404 is the only interesting input: a readable repo turns that 404
 * into positive evidence the named thing is absent, and anything else leaves the
 * two causes indistinguishable and must defer.
 */
async function probeRepoReadability(input: {
  apiBase: string;
  repoFullName: string;
  token: string;
  reasonPrefix: string;
  signal?: AbortSignal;
}): Promise<RepoReadabilityProbe> {
  let res: Response;
  try {
    res = await ghFetch(`${input.apiBase}/repos/${input.repoFullName}`, {
      headers: { ...GITHUB_API_HEADERS, authorization: `Bearer ${input.token}` },
      signal: input.signal,
    });
  } catch {
    return { readable: false, retryable: true, reason: `${input.reasonPrefix}_repo_probe_failed` };
  }
  if (res.ok) return { readable: true };
  if (res.status === 404 || res.status === 403 || res.status === 401) {
    // Not retryable in the sense that waiting will not fix it — it needs an
    // installation or permission change. Deferring (never closing) is the safe
    // direction: a stale card costs a queue row, a wrongly-cancelled one costs a
    // production deploy gate that cannot be un-cancelled.
    return {
      readable: false,
      retryable: false,
      reason: `${input.reasonPrefix}_repo_inaccessible_${res.status}`,
    };
  }
  const classified = await classifyGithubHttpFailure(`${input.reasonPrefix}_repo`, res);
  return { readable: false, retryable: classified.retryable, reason: classified.reason };
}

export async function githubGetWorkflowRun(input: {
  repoFullName: string;
  runId: number;
}): Promise<WorkflowRunLookup> {
  const tokenResult = await getInstallationTokenResult();
  if (!tokenResult.ok) {
    return { outcome: "error", retryable: tokenResult.retryable, reason: tokenResult.reason };
  }

  const apiBase = gitHubApiBase(GITHUB_HOST);
  let res: Response;
  try {
    res = await ghFetch(`${apiBase}/repos/${input.repoFullName}/actions/runs/${input.runId}`, {
      headers: { ...GITHUB_API_HEADERS, authorization: `Bearer ${tokenResult.token}` },
    });
  } catch {
    return { outcome: "error", retryable: true, reason: "workflow_run_fetch_failed" };
  }
  if (res.status === 404) {
    return await classifyWorkflowRunNotFound({
      apiBase,
      repoFullName: input.repoFullName,
      token: tokenResult.token,
    });
  }
  if (!res.ok) {
    const classified = await classifyGithubHttpFailure("workflow_run", res);
    return { outcome: "error", retryable: classified.retryable, reason: classified.reason };
  }
  const body = (await res.json().catch(() => null)) as {
    status?: string;
    conclusion?: string | null;
    html_url?: string;
  } | null;
  if (typeof body?.status !== "string") {
    // A 200 without a status is not evidence of anything; treat as retryable so a
    // malformed response cannot retire a live gate.
    return { outcome: "error", retryable: true, reason: "workflow_run_status_missing" };
  }
  return {
    outcome: "found",
    status: body.status,
    conclusion: typeof body.conclusion === "string" ? body.conclusion : null,
    htmlUrl: typeof body.html_url === "string" ? body.html_url : null,
  };
}

/** Extract the leading 7-40 hex chars of a head SHA, or null. */
function headShaHex(headSha: string | null | undefined): string | null {
  if (!headSha) return null;
  return headSha.match(/^[0-9a-f]{7,40}/i)?.[0]?.toLowerCase() ?? null;
}

/**
 * Fetch the PR's current head SHA when the reviewer wake omitted one. The App
 * gate is tied to that exact commit; a missing/unreadable PR head therefore
 * fails closed rather than accepting review evidence for an arbitrary commit.
 */
async function fetchPrHeadSha(
  token: string,
  repoFullName: string,
  prNumber: number,
  signal?: AbortSignal,
): Promise<string | null> {
  // PEN-6341: takes the raw token rather than a prebuilt `apiBase`/`headers`
  // pair, because the GraphQL helper builds its own request. Both callers
  // already hold the token.
  const pr = await ghGraphQlPullRequestFields({ token, repoFullName, prNumber, signal });
  if (!pr.ok) return null;
  const sha = pr.data.headRefOid;
  return typeof sha === "string" ? headShaHex(sha) : null;
}

/** Fetch the current SHA for a pull request when a webhook payload lacks it. */
export async function githubFetchPrHeadSha(input: {
  repoFullName: string;
  prNumber: number;
  signal?: AbortSignal;
}): Promise<string | null> {
  const token = await getInstallationToken(Date.now(), { signal: input.signal });
  if (!token) return null;
  return fetchPrHeadSha(token, input.repoFullName, input.prNumber, input.signal);
}

/**
 * Fetch a pull request's author login, for wake paths that carry the PR target
 * but not the author.
 *
 * `prReviewOutputHasSelfReviewSkip` refuses to honour a self-review skip unless
 * it can corroborate the claim against a PR author it did not get from the run's
 * own text (BLO-9293). The webhook supplies that fact; assignment-sourced
 * reviewer wakes do not, and `mergeCoalescedContextSnapshot` drops it on a
 * different-PR coalesce. Resolving it from GitHub keeps the corroboration
 * trustworthy — the author still never comes from the agent's summary.
 */
export async function githubFetchPrAuthorLogin(input: {
  repoFullName: string;
  prNumber: number;
  signal?: AbortSignal;
}): Promise<string | null> {
  const token = await getInstallationToken(Date.now(), { signal: input.signal });
  if (!token) return null;
  // PEN-6341: REST `user.login` maps to GraphQL `author { login }` for a USER
  // and NOT for an App. GraphQL types an App author as a `Bot` and returns the
  // BARE slug (`allyblockcast`) where REST returns `allyblockcast[bot]`
  // -- measured on this PR, both surfaces, 2026-11-12.
  //
  // That difference is not cosmetic here. `githubReviewerIdentityMatches`
  // accepts only `<slug>[bot]` or `app/<slug>`, and its own doc records the
  // bare `<slug>` as the separate User seat that must never count as the
  // reviewer bot -- the two identities the R4 policy exists to tell apart. So
  // handing back the bare form would make every App-authored PR fail that
  // match and silently stop crediting `self_review_skipped` on
  // assignment-sourced reviewer wakes (BLO-9293). It fails CLOSED, which is
  // why nothing would have reported it.
  //
  // Re-attach the suffix from `__typename` so this helper's output stays
  // byte-identical to the REST one it replaced. `author` is nullable for a
  // deleted account, which lands on the same `null` the unreadable-response
  // branch already returned.
  const pr = await ghGraphQlPullRequestFields({
    token,
    repoFullName: input.repoFullName,
    prNumber: input.prNumber,
    signal: input.signal,
  });
  if (!pr.ok) return null;
  const author = pr.data.author;
  const login = author?.login;
  if (typeof login !== "string" || login.trim().length === 0) return null;
  if (author?.__typename !== "Bot") return login;
  return withBotLoginSuffix(login);
}

/**
 * The git author email recorded on one commit, or `null` when it cannot be read.
 *
 * One `GET /repos/{o}/{r}/commits/{sha}` — NOT `git config user.email`, which in
 * an agent worktree routinely names a different lane than the one that actually
 * authored the commits there.
 *
 * `commit.author.email` rather than the `author.login` sitting beside it in the
 * same response: on this fleet every agent PR is authored by the shared
 * `allyblockcast[bot]` App identity, so the login cannot tell two lanes apart at
 * all, while the git author is genuinely per-lane (BLO-34389 measured
 * `staff-engineer@…` against `release-engineer@…` under one login). That is the
 * whole reason this helper exists rather than a second call to
 * `githubFetchPrAuthorLogin`.
 *
 * Returned as GitHub gives it, trimmed. Case folding belongs to the one consumer
 * that compares it (`evaluateCommentReviewGate` lowercases both sides), so that
 * there is a single normalization point rather than two that can drift.
 *
 * EVERY failure answers `null` — no token, non-2xx, unparseable body, absent
 * field, thrown socket. The caller must read `null` as "unknown", never as "a
 * different lane": crediting on unknown is this field's safe direction, and
 * BLO-43550's `prAuthorLane` contract is written the same way.
 *
 * ⚠ The returned address is self-reported git metadata, not an authenticated
 * identity. It answers *which lane says it wrote this commit*, which is all its
 * consumer needs; it is not evidence against an author that set it deliberately.
 */
export async function githubFetchCommitAuthorEmail(input: {
  repoFullName: string;
  sha: string;
  signal?: AbortSignal;
}): Promise<string | null> {
  const token = await getInstallationToken(Date.now(), { signal: input.signal });
  if (!token) return null;
  try {
    const res = await ghFetch(
      `${gitHubApiBase(GITHUB_HOST)}/repos/${input.repoFullName}/commits/${encodeURIComponent(input.sha)}`,
      {
        headers: { ...GITHUB_API_HEADERS, authorization: `Bearer ${token}` },
        signal: input.signal,
      },
    );
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as
      | { commit?: { author?: { email?: string } } }
      | null;
    const email = body?.commit?.author?.email;
    return typeof email === "string" && email.trim().length > 0 ? email.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Whether a comment is Ally emitting a consolidated review that attests to this
 * exact head. Both halves are required: a request comment can quote an arbitrary
 * SHA, so a loose substring match is not durable evidence the review side effect
 * happened.
 *
 * This delegates to `ally-review-detection.ts` rather than carrying a second
 * copy of the grammar. That copy accepted `\s*` around the label and the SHA,
 * which crosses newlines; the shared grammar uses horizontal whitespace only, so
 * an attestation split across two lines no longer parses. That narrowing is
 * deliberate and is pinned by a test below: no live Ally attestation uses the
 * split form (104/104 sampled bare by Ally on PRs 1400-1440/997/1562; 2/2
 * same-line and 0 split across a 60-PR re-sample), and a newline-crossing match
 * would let a bare `Reviewed head:` line bind to an unrelated 40-hex on the
 * following line — setting a required check on a guess, which is the one thing
 * the exactly-one rule exists to prevent.
 *
 * Sharing the grammar is also what BLO-32695 needs one layer down. While this
 * file carried its own heading and attestation regexes, a block-backed review
 * could be credited by the merge gate while reading as "no review at head"
 * here — the #1675 false red, reproduced in a second parser. The shared heading
 * pattern is the wider of the two (it admits the bold and alternate-dash forms
 * Ally actually emits). That width is licensed by what Ally actually emits, NOT
 * by an identity check upstream of it. An earlier revision of this comment said
 * forgery "is not the risk it guards, because `githubHasReviewerEvidenceForPr`
 * credits a body only after matching the reviewer App identity" — that is false
 * on this fleet and is corrected here (PEN-3193). That predicate's identity
 * conjunct is `githubReviewerIdentityMatches(login, cfg.prReviewerBotLogin)`,
 * which defaults to `allyblockcast[bot]` — the same App identity every agent PR
 * author writes under, for the reason recorded on `githubFetchCommitAuthorEmail`
 * above. It is a tautology here rather than a filter, and the predicate takes
 * `{repoFullName, prNumber, headSha}`: it has no author input to check with. On
 * the comment surface this heading is therefore the ONLY conjunct separating a
 * reviewer-write from an author-write.
 *
 * Two things follow, and neither of them is "narrow the heading":
 *
 *  - The reachable failure is ACCIDENTAL, not forged: an author quoting a prior
 *    review verbatim. Indenting is no defence, because the shared pattern
 *    allows 0-3 leading spaces (BLO-21618) — quote inside a fence or behind
 *    `>`. Deliberate forgery is not a grammar problem at all: a process holding
 *    the reviewer's key can emit any body it likes, which is why PEN-3193's
 *    remedy is a credential that is not the reviewer's, not a tighter regex.
 *  - Do NOT close the gap by adding an author check inside that predicate. Its
 *    callers fail closed on `{error}`, and widening a doc-string fix into the
 *    server predicate is how BLO-28920 happened (the same warning is recorded
 *    in `packages/shared/src/validators/issue.ts`). Authorship is already
 *    checked where it authorizes a merge: `evaluateCommentReviewGate` withholds
 *    its positive claim both on `authorUnknown` and on
 *    `githubSharesReviewerIdentity(prAuthorLogin, reviewerBotLogin)`. What a
 *    miscredit costs HERE is a suppressed signal, not a merge — the callers use
 *    `found` to skip a gate-status failure delivery and to keep a reviewer run
 *    terminal.
 *
 * An unreadable verdict block yields false here, exactly as it yields a
 * non-`success` verdict in the gate: no evidence re-runs the reviewer, whereas
 * crediting a verdict nothing could parse would let a run that died mid-flow
 * self-attest.
 */
const commentAttestsHead = (body: string, head: string): boolean =>
  hasAllyConsolidatedReviewHeading(body) && extractAllyReviewedHeadSha(body) === head;

/**
 * Whether one formal review is evidence the reviewer read THIS head.
 *
 * `commitId` alone cannot answer that. GitHub re-anchors `reviews[].commit_id`
 * FORWARD onto the new head when the branch is updated, so the comparison fails
 * OPEN: it does not reject a stale review, it accepts one that never saw the
 * head being credited. Measured n=128 (BLO-27234): 8 confirmed re-anchorings,
 * all 8 APPROVED, 6 not even the latest review. Live instance at the time of
 * writing — `pim-multicast-gateway#3354` review 5318980026: `APPROVED`,
 * `commit_id` equal to the head, body attesting `c01651f5`, six commits back.
 *
 * So when the body states which head it read, that statement wins in BOTH
 * directions — it is immutable, where `commit_id` is not. This is a
 * DISAGREEMENT rule, deliberately not an absence rule:
 *
 *   - marker present, names a different head -> reject, whatever `commit_id` says
 *   - marker present, names this head        -> accept, whatever `commit_id` says
 *   - no usable marker                       -> unchanged, credit `commit_id`
 *
 * The third arm is load-bearing and must stay. Requiring a marker would be the
 * right answer for MERGE AUTHORIZATION, where an unproven review costs only a
 * wait, and the wrong one for run-output attestation, which is the only
 * question this predicate is asked: failing it closed is BLO-28920, ~66 paid
 * retries in 3h. `extractAllyReviewedHeadSha` already returns null for zero or
 * several attestations and ignores quoted text, so every ambiguous body lands
 * on the unchanged arm rather than on a guess.
 *
 * No `hasAllyConsolidatedReviewHeading` guard here, unlike `commentAttestsHead`
 * above. The asymmetry is deliberate: a review object is itself proof a review
 * happened, so the marker is read only for WHICH head, whereas a comment has no
 * such proof and needs the heading to be told apart from ordinary PR chatter.
 * Do not harmonise the two — adding the guard here would send every review whose
 * body Ally shapes differently back onto bare `commit_id`, i.e. straight back
 * into the fail-open above.
 *
 * Applied per review, never across the set: one lying review must not suppress
 * a different, honest review at the same head.
 */
const reviewAttestsHead = (review: ReviewerReview, head: string): boolean => {
  const attested = extractAllyReviewedHeadSha(review.body);
  return attested === null ? review.commitId === head : attested === head;
};

/**
 * Page cap for BOTH evidence surfaces below. Deliberately far smaller than
 * `GITHUB_COMMENT_PAGINATION_HARD_LIMIT_PAGES` (500), because this predicate runs
 * on every reviewer-run completion and so its request budget is a hot path,
 * whereas the comment-review gate that owns that constant runs rarely.
 *
 * What it DOES share with that constant is the contract that matters: reaching
 * the cap returns an `{error}`, never a silently truncated `{found:false}`. A
 * truncated negative here would re-raise `pr_review_output_missing` and post a
 * false "reviewer never finished" status — i.e. it would reproduce BLO-28920,
 * merely gated on thread length instead of review state. These threads do get
 * long (28 stacked marker requests on one PR), so the cap is reachable.
 */
const REVIEWER_EVIDENCE_MAX_PAGES = 10;

/** One SUBMITTED review by the configured reviewer App, at whatever head it names. */
export interface ReviewerReview {
  login: string;
  body: string;
  state: string;
  commitId: string | null;
  submittedAt: string | null;
  sweepDismissed?: true;
}

/** One issue comment by the configured reviewer App. */
export interface ReviewerComment {
  login: string;
  body: string;
  createdAt: string;
}

/**
 * Both surfaces Ally reviews on. Each is individually blind to the other, so a
 * consumer deciding "was this reviewed?" must read both — see the note on
 * `githubHasReviewerEvidenceForPr`.
 */
export interface ReviewerSurfaces {
  reviews: ReviewerReview[];
  comments: ReviewerComment[];
}

/**
 * Page one reviewer-evidence surface, filtered to the configured App identity.
 *
 * Reaching the cap returns an `{error}`, never a silently truncated list. A
 * truncated negative would be read as "the reviewer never finished" and re-raise
 * `pr_review_output_missing` — i.e. reproduce BLO-28920, merely gated on thread
 * length instead of review state. These threads do get long (28 stacked marker
 * requests on one PR), so the cap is reachable.
 */
async function listReviewerSurface<T>(input: {
  url: (page: number) => string;
  headers: Record<string, string>;
  botLogin: string;
  signal?: AbortSignal;
  prefix: string;
  select: (row: { user?: { login?: string } }, login: string) => T | null;
}): Promise<T[] | { error: string }> {
  const out: T[] = [];
  try {
    for (let page = 1; page <= REVIEWER_EVIDENCE_MAX_PAGES; page += 1) {
      const res = await ghFetch(input.url(page), { headers: input.headers, signal: input.signal });
      if (!res.ok) {
        const classified = await classifyGithubHttpFailure(input.prefix, res);
        return { error: classified.reason };
      }
      const batch = (await res.json()) as Array<{ user?: { login?: string } }>;
      for (const row of batch) {
        const login = row.user?.login ?? "";
        if (!githubReviewerIdentityMatches(login, input.botLogin)) continue;
        const picked = input.select(row, login);
        if (picked !== null) out.push(picked);
      }
      if (batch.length < 100) break;
      if (page === REVIEWER_EVIDENCE_MAX_PAGES) return { error: `${input.prefix}_pagination_exhausted` };
    }
  } catch {
    return { error: `${input.prefix}_fetch_failed` };
  }
  return out;
}

/**
 * PEN-6341 item 2: the formal-review surface, read over GraphQL.
 *
 * It no longer rides `listReviewerSurface`, which stays as the REST pager for
 * `/issues/{n}/comments` -- a different route, on its own migration. The
 * identity filter, the PENDING drop and the `{error}`-on-exhaustion contract
 * are unchanged; only the transport moved.
 *
 * PENDING is an unsubmitted draft, returned by GitHub only to the identity that
 * created it -- which is this App. A run that dies mid-flow leaves exactly such
 * a draft; keeping it would let that run self-attest. The filter is retained
 * whether or not the GraphQL connection surfaces one, so a difference there
 * cannot change the answer.
 */
async function listReviewerReviews(input: {
  token: string;
  repoFullName: string;
  prNumber: number;
  botLogin: string;
  signal?: AbortSignal;
}): Promise<ReviewerReview[] | { error: string }> {
  const result = await ghGraphQlPullRequestReviews({
    token: input.token,
    repoFullName: input.repoFullName,
    prNumber: input.prNumber,
    maxPages: REVIEWER_EVIDENCE_MAX_PAGES,
    signal: input.signal,
  });
  if (!result.ok) return { error: graphQlReviewsFailureReason("reviews", result.reason) };

  const out: ReviewerReview[] = [];
  for (const review of result.reviews) {
    // Matched AFTER the `[bot]` suffix is re-attached by
    // `readGraphQlPullRequestReview`: `githubReviewerIdentityMatches` accepts
    // only `<slug>[bot]` / `app/<slug>`, so a bare GraphQL slug would filter
    // every Ally review out and return empty surfaces.
    if (!githubReviewerIdentityMatches(review.login ?? "", input.botLogin)) continue;
    if (review.state === "PENDING") continue;
    out.push({
      login: review.login ?? "",
      body: review.body,
      state: review.state,
      commitId: review.commitId,
      submittedAt: review.submittedAt,
      sweepDismissed: review.sweepDismissed,
    });
  }
  return out;
}

function listReviewerComments(input: {
  apiBase: string;
  repoFullName: string;
  prNumber: number;
  headers: Record<string, string>;
  botLogin: string;
  signal?: AbortSignal;
}): Promise<ReviewerComment[] | { error: string }> {
  return listReviewerSurface<ReviewerComment>({
    ...input,
    prefix: "comments",
    url: (page) =>
      `${input.apiBase}/repos/${input.repoFullName}/issues/${input.prNumber}/comments?per_page=100&page=${page}`,
    select: (row, login) => {
      const c = row as { body?: string | null; created_at?: string };
      return { login, body: c.body ?? "", createdAt: c.created_at ?? "" };
    },
  });
}

/**
 * Both reviewer surfaces at once, for consumers that must judge the *content* of
 * a review rather than merely whether one exists — the evidence gate's truth
 * probe needs the bodies to ask whether the review was clean.
 *
 * Fails closed as a unit: either surface erroring returns `{error}`, because a
 * partial read cannot distinguish "Ally left no finding" from "we did not see
 * the comment that carries it". `githubHasReviewerEvidenceForPr` deliberately
 * does NOT use this composition — see the note there.
 */
export async function githubListReviewerSurfacesAtPr(input: {
  repoFullName: string;
  prNumber: number;
  signal?: AbortSignal;
}): Promise<ReviewerSurfaces | { error: string }> {
  const botLogin = loadConfig().prReviewerBotLogin.trim();
  if (!botLogin) return { error: "no_bot_login" };
  // A bare user-seat login (`allyblockcast`) is not the App identity, so
  // `githubReviewerIdentityMatches` would filter EVERY row out and hand back
  // empty surfaces — a misconfiguration that reads to the caller as "Ally
  // reviewed and found nothing". Fail closed, as the predicate below does.
  if (!githubReviewerAppSlug(botLogin)) return { error: "bot_login_not_app_form" };
  const token = await getInstallationToken(Date.now(), { signal: input.signal });
  if (!token) return { error: "no_token" };
  const args = {
    token,
    apiBase: gitHubApiBase(GITHUB_HOST),
    repoFullName: input.repoFullName,
    prNumber: input.prNumber,
    headers: { ...GITHUB_API_HEADERS, authorization: `Bearer ${token}` },
    botLogin,
    signal: input.signal,
  };
  const reviews = await listReviewerReviews(args);
  if ("error" in reviews) return { error: reviews.error };
  const comments = await listReviewerComments(args);
  if ("error" in comments) return { error: comments.error };
  return { reviews, comments };
}

/**
 * Authoritatively check whether the reviewer GitHub App actually REVIEWED this
 * PR's required head — a *run-output attestation*, not a *merge authorization*.
 *
 * BLO-28920 — READ THIS BEFORE TIGHTENING THE PREDICATE. These two questions
 * look alike and are not:
 *
 *  - *Merge authorization* ("may this PR merge?") legitimately demands an
 *    `APPROVED` review. That gate lives elsewhere (`githubGetPullRequestGate`).
 *  - *Run-output attestation* ("did the reviewer run do its job?") must accept
 *    `COMMENTED`, because that is Ally's correct output for a review carrying
 *    findings — and because GitHub bars a PR's author from APPROVE /
 *    REQUEST_CHANGES on its own PR. Agent PRs are authored by the App itself, so
 *    requiring `APPROVED` here is structurally unsatisfiable for the dominant
 *    case: n=1,962 App-authored PRs carry zero App approvals (BLO-24056).
 *
 * Applying the merge bar to this attestation is exactly the regression that
 * 4c7e23d9c shipped by collapsing the App-identity branch into the user-seat
 * branch: reviewer runs that had posted a valid exact-head `COMMENTED` review
 * were failed `pr_review_output_missing` and retried in a paid loop (~66 runs /
 * 3h). Every caller of this function asks the attestation question — completion
 * verification, the stale-kill double-post probe, and the gate-status outbox —
 * so state, not approval, is what it must key on.
 *
 * Found when the configured App identity left EITHER surface at the exact head,
 * because Ally posts on either and each surface is individually blind to the
 * other:
 *  - a formal SUBMITTED review that attests this head, in any submitted
 *    state (`COMMENTED` / `CHANGES_REQUESTED` / `APPROVED` / `DISMISSED` — a
 *    dismissed review still happened, it was only disposed of afterwards).
 *    "Attests" is `reviewAttestsHead`: the body's own `Reviewed head:` line
 *    when it has exactly one, else `commit_id`. The body wins because
 *    `commit_id` re-anchors FORWARD onto a new head and so fails OPEN
 *    (BLO-35545); the `commit_id` fallback stays for bodyless reviews because
 *    requiring an attestation here is the BLO-28920 paid-retry loop; or
 *  - an issue comment carrying the canonical consolidated-review heading and a
 *    single `Reviewed head:` attestation equal to that head (comment-mode
 *    reviews file no review object and so carry no `commit_id`).
 *
 * Deliberately NOT accepted, so a genuinely missing review still fails:
 *  - the same-slug bare user seat (a distinct principal — see
 *    `githubReviewerIdentityMatches`);
 *  - any review at a head other than the required one;
 *  - a `PENDING` review. That is an *unsubmitted draft*, returned by GitHub only
 *    to the identity that created it — which is this App — and it already
 *    carries a `commit_id`. The MCP review flow is `create pending` → `add
 *    comments` → `submit`, so a run that dies mid-flow leaves exactly such a
 *    draft; accepting it would let that run self-attest and would defeat the
 *    one case this predicate exists to catch.
 *
 * Returns `{error}` on invalid configuration, missing creds/token, any non-OK
 * or failed reviews/comments fetch, or an exhausted pagination cap. Callers fail
 * completion closed with a retryable verification-unavailable error. An
 * unresolved required head returns `{found:false}` and never accepts arbitrary
 * review evidence.
 */
/** One PR commit, reduced to the fields foreign-commit detection decides on (BLO-19528). */
export type GitHubPullRequestCommit = {
  sha: string;
  authorEmail: string | null;
  authorName: string | null;
  parentCount: number;
};

/**
 * `truncated` means "this listing is not provably complete" -- see
 * {@link GITHUB_PR_COMMITS_ENDPOINT_LIMIT}. It is NOT an error: the commits
 * that were read are still usable, and dropping them would notify about
 * nothing rather than about most things. Callers must surface it, because a
 * silently short list is indistinguishable from a PR with no foreign commits.
 */
export type GitHubPullRequestCommitsResult =
  | { commits: GitHubPullRequestCommit[]; truncated: boolean }
  | { error: string };

/** Cap on PR-commit pages read. GitHub's REST route truncated at 250 commits; see below. */
export const GITHUB_PR_COMMITS_MAX_PAGES = 3;

/**
 * Rows per page. 100 is the GraphQL connection maximum for `first`, and it is
 * the `per_page` the REST pager used, so the page budget means the same number
 * of commits across the transport change (PEN-6341 item 2 slice 4).
 */
export const GITHUB_PR_COMMITS_PAGE_SIZE = 100;

/**
 * GitHub's own ceiling on the REST route `/pulls/{n}/commits`: "Lists a
 * maximum of 250 commits for a pull request." It was announced nowhere in the
 * response -- the endpoint just stopped, so a 250-commit page-out looked
 * exactly like a PR that has 250 commits and no more.
 *
 * ⚠ PEN-6341 item 2 slice 4 moved this reader to GraphQL, where truncation is
 * stated by `pageInfo.hasNextPage` and nothing has to be inferred from a short
 * page. WHETHER THE 250 CEILING EXISTS ON THE GraphQL CONNECTION AT ALL IS
 * UNMEASURED -- see the comment at the use site in
 * {@link githubListPullRequestCommits} for why it could not be measured and
 * why the check is kept regardless. It is now a CONSERVATIVE arm rather than a
 * forced one: it preserves the REST reader's behaviour exactly on every input,
 * and it covers the case where GraphQL caps silently too.
 */
export const GITHUB_PR_COMMITS_ENDPOINT_LIMIT = 250;

/**
 * List a PR's commits with their **git author** identity (BLO-19528).
 *
 * Reads `commit.author.email`, not `author.login`: every agent pod pushes with
 * the same shared App credential, so the login names the App for all of them
 * alike, while the git author email is provisioned per agent (BLO-23894).
 *
 * `parents.length` is carried through so the caller can exclude merge/squash
 * commits, which the GitHub merge API creates and legitimately App-attributes.
 *
 * Returns `truncated: true` when the listing cannot be proven complete. A
 * truncated read is *unproven*, never absence -- the caller still gets every
 * commit that was read and must report the gap rather than treat the short
 * list as the whole PR.
 */
export async function githubListPullRequestCommits(input: {
  repoFullName: string;
  prNumber: number;
}): Promise<GitHubPullRequestCommitsResult> {
  const token = await getInstallationToken();
  if (!token) return { error: "no_token" };

  const commits: GitHubPullRequestCommit[] = [];
  let truncated = false;
  let cursor: string | null = null;

  for (let page = 1; page <= GITHUB_PR_COMMITS_MAX_PAGES; page += 1) {
    const result: GraphQlPullRequestCommitPage = await ghGraphQlPullRequestCommits({
      token,
      repoFullName: input.repoFullName,
      prNumber: input.prNumber,
      first: GITHUB_PR_COMMITS_PAGE_SIZE,
      cursor,
    });
    if (!result.ok) return { error: graphQlPrCommitsFailureReason(result.reason) };
    commits.push(...result.commits);

    if (!result.hasNextPage) break;
    cursor = result.endCursor;
    // "There is more" with no cursor to follow is a short read, not an end.
    if (cursor === null) {
      truncated = true;
      break;
    }
    // A further page exists and we have no budget left: our own cap cut the
    // listing short. Under REST this had to be inferred from a full last page;
    // `hasNextPage` states it.
    if (page === GITHUB_PR_COMMITS_MAX_PAGES) truncated = true;
  }

  // PEN-6341 item 2 slice 4: KEPT ON PURPOSE, and keeping it is the whole
  // decision this site turns on.
  //
  // Under REST this arm was FORCED -- GitHub's 250 ceiling announced itself
  // only as a short page, so a page-out and a PR with exactly 250 commits were
  // the same observation. Under GraphQL `hasNextPage` is explicit, so the
  // inference is gone and this arm is no longer forced. Dropping it would be a
  // LOOSENING of a fail-closed input to a review-gate authorship decision --
  // a 250-to-300-commit PR that reads `truncated: true` today would start
  // reading `false` -- and that is a behavioural change to a security control
  // which must be deliberate and measured, never inherited from a transport
  // swap.
  //
  // ⛔ IT CANNOT BE MEASURED HERE. The decisive specimen is a PR with more than
  // 250 commits, and there is none to measure against: a census of the 100
  // most-recently-updated pull requests in each of `Blockcast/paperclip` and
  // `Blockcast/penstock-llm-proxy-core` on 2026-11-15 returned a MAXIMUM of 16
  // commits (6 and 16 respectively). So the choice is between inheriting an
  // unmeasured loosening and staying conservative in a band that provably
  // contains no pull request in either repo. This stays conservative: behaviour
  // is byte-identical to the REST reader on every input, and if GraphQL turns
  // out to cap silently too, this arm still covers it.
  if (commits.length >= GITHUB_PR_COMMITS_ENDPOINT_LIMIT) truncated = true;

  return { commits, truncated };
}

export async function githubHasReviewerEvidenceForPr(input: {
  repoFullName: string;
  prNumber: number;
  headSha: string | null;
}): Promise<ReviewerEvidenceResult> {
  const cfg = loadConfig();
  const botLogin = cfg.prReviewerBotLogin.trim();
  if (!botLogin) return { error: "no_bot_login" };
  if (!githubReviewerAppSlug(botLogin)) return { error: "bot_login_not_app_form" };

  const token = await getInstallationToken();
  if (!token) return { error: "no_token" };

  const headers = { ...GITHUB_API_HEADERS, authorization: `Bearer ${token}` };
  const apiBase = gitHubApiBase(GITHUB_HOST);
  const headSha =
    headShaHex(input.headSha) ?? (await fetchPrHeadSha(token, input.repoFullName, input.prNumber));
  if (!headSha) return { found: false };

  const args = { token, apiBase, repoFullName: input.repoFullName, prNumber: input.prNumber, headers, botLogin };

  // The two surfaces are read in sequence and SHORT-CIRCUIT, rather than via
  // `githubListReviewerSurfacesAtPr`, even though that would be the tidier
  // composition. Two reasons, both regressions if you collapse them:
  //
  //  - Fetching both unconditionally would turn a review match whose comments
  //    fetch then failed into `{error}`, where this predicate used to — and must
  //    — return `{found:true}`. Its callers fail completion closed on `{error}`,
  //    so that is a false `pr_review_output_missing` on a PR that WAS reviewed:
  //    BLO-28920 again, gated on an unrelated surface's availability.
  //  - This runs on every reviewer-run completion, so its request budget is a
  //    hot path; the common case (a formal review at head) must cost one page,
  //    not two.
  //
  // Failing closed is still correct for the probe, which needs both bodies to
  // judge cleanliness and cannot treat an unread surface as "no findings".

  // 1) Formal reviews — the configured App at this exact head, in any SUBMITTED
  // state. `COMMENTED` counts: see the merge-authorization vs attestation note
  // above. `reviewAttestsHead` prefers the body's own immutable statement of
  // which head it read over the forward-re-anchoring `commit_id`.
  const reviews = await listReviewerReviews(args);
  if ("error" in reviews) return { error: reviews.error };
  if (reviews.some((review) => reviewAttestsHead(review, headSha))) return { found: true, via: "review" };

  // 2) Comment-shaped reviews — the second surface. Ally frequently reviews by
  // posting a consolidated comment and files no review object at all, so a PR it
  // demonstrably reviewed can report zero reviews on surface (1).
  const comments = await listReviewerComments(args);
  if ("error" in comments) return { error: comments.error };
  if (comments.some((comment) => commentAttestsHead(comment.body, headSha))) {
    return { found: true, via: "comment" };
  }

  return { found: false };
}

/**
 * List issue/PR comment bodies (first page, up to 100) for dedup scans.
 * Returns null when GitHub App creds are absent or the fetch fails — callers
 * treat null as "can't tell" and skip any write, so an inert app never
 * blind-posts. A PR→issue back-link is posted at PR-open time (the earliest
 * comment), so page 1 in GitHub's oldest-first order always contains its marker
 * once posted. (BLO-13353)
 */
export async function githubListIssueCommentBodies(input: {
  repoFullName: string;
  prNumber: number;
}): Promise<string[] | null> {
  const token = await getInstallationToken();
  if (!token) return null;
  const headers = { ...GITHUB_API_HEADERS, authorization: `Bearer ${token}` };
  const apiBase = gitHubApiBase(GITHUB_HOST);
  try {
    const url = `${apiBase}/repos/${input.repoFullName}/issues/${input.prNumber}/comments?per_page=100&page=1`;
    const res = await ghFetch(url, { headers });
    if (!res.ok) return null;
    const batch = (await res.json()) as Array<{ body?: string | null }>;
    return batch.map((c) => c.body ?? "");
  } catch {
    return null;
  }
}

// A comment-review gate cannot safely authorize from a prefix of a long-lived
// PR discussion: a later consolidated review may block or clear the head.
// This is only a runaway-loop backstop; reaching it returns null rather than a
// silently truncated result.
export const GITHUB_COMMENT_PAGINATION_HARD_LIMIT_PAGES = 500;

/**
 * Fetch the complete issue-comment history needed by the comment-review gate.
 * Returns null when credentials or any page cannot be read, including the
 * safety backstop, so callers can leave the prior status untouched instead of
 * publishing a verdict from partial history.
 */
export async function githubListIssueCommentsWithTimestamps(input: {
  repoFullName: string;
  prNumber: number;
}): Promise<Array<{ login: string | null; body: string; createdAt: string }> | null> {
  const token = await getInstallationToken();
  if (!token) return null;
  const headers = { ...GITHUB_API_HEADERS, authorization: `Bearer ${token}` };
  const apiBase = gitHubApiBase(GITHUB_HOST);
  const comments: Array<{ login: string | null; body: string; createdAt: string }> = [];

  try {
    for (let page = 1; page <= GITHUB_COMMENT_PAGINATION_HARD_LIMIT_PAGES; page += 1) {
      const url = `${apiBase}/repos/${input.repoFullName}/issues/${input.prNumber}/comments?per_page=100&page=${page}`;
      const response = await ghFetch(url, { headers });
      if (!response.ok) return null;
      const batch = (await response.json()) as Array<{
        user?: { login?: string | null } | null;
        body?: string | null;
        created_at?: string | null;
      }>;

      for (const comment of batch) {
        if (typeof comment.created_at !== "string") continue;
        comments.push({
          login: comment.user?.login ?? null,
          body: comment.body ?? "",
          createdAt: comment.created_at,
        });
      }

      if (batch.length < 100) return comments;
      if (page === GITHUB_COMMENT_PAGINATION_HARD_LIMIT_PAGES) return null;
    }
    return comments;
  } catch {
    return null;
  }
}

/**
 * Fetch the submitted-review history for the comment-review gate.
 *
 * Ally emits its consolidated review as a `pull_request_review` in the
 * `COMMENTED` state, not as an issue comment (BLO-29711). `COMMENTED` reviews
 * are invisible to GitHub's `reviewDecision`, which is exactly why the gate
 * exists — but they live on `/pulls/{n}/reviews`, so a gate reading only
 * `/issues/{n}/comments` never observes one. `githubHasReviewerEvidenceForPr`
 * already reads both surfaces for the same reason.
 *
 * `PENDING` reviews are skipped: an unsubmitted draft is visible only to its
 * creator and carries no `submittedAt`.
 *
 * `DISMISSED` reviews are skipped too, and the contrast with
 * `githubHasReviewerEvidenceForPr` — which deliberately *accepts* them — is the
 * point rather than an inconsistency (BLO-29711). That function asks whether a
 * review run happened; a dismissed review still happened. This one supplies the
 * verdict a merge gate is computed from, and dismissal is precisely an
 * authorized actor withdrawing a verdict from operation, by hand or via branch
 * protection's `dismiss_stale_reviews`. GitHub keeps the body but stops counting
 * it toward `reviewDecision`, so reading it here re-animates a retraction, in
 * both directions: a dismissed *blocking* review wedges a PR whose only escape
 * hatch is the dismissal being ignored, and a dismissed *clean* review
 * dispositions findings it no longer vouches for. Not theoretical —
 * `Blockcast/paperclip#937` carries six DISMISSED head-attested Ally reviews.
 *
 * `includeSweepDismissed` adds back, flagged, the approvals that
 * {@link githubDismissStaleReviewerApprovals} dismissed. They are not operative
 * verdicts; only the gate's carried-finding history may read them. GitHub cannot
 * dismiss a review twice, so to retract what one of these records, edit its body.
 *
 * Returns null on any unreadable page so callers leave the prior status
 * untouched rather than publishing a verdict from partial history.
 */
export async function githubListPrReviewsWithTimestamps(input: {
  repoFullName: string;
  prNumber: number;
  includeSweepDismissed?: boolean;
}): Promise<Array<{ login: string | null; body: string; createdAt: string; sweepDismissed?: true }> | null> {
  const token = await getInstallationToken();
  if (!token) return null;
  // PEN-6341 item 2: GraphQL, sharing `ghGraphQlPullRequestReviews` with the
  // other two readers of this route. The page cap is this reader's own, and an
  // exhausted budget stays a `null` rather than a short list.
  const result = await ghGraphQlPullRequestReviews({
    token,
    repoFullName: input.repoFullName,
    prNumber: input.prNumber,
    maxPages: GITHUB_COMMENT_PAGINATION_HARD_LIMIT_PAGES,
  });
  if (!result.ok) return null;

  const reviews: Array<{ login: string | null; body: string; createdAt: string; sweepDismissed?: true }> = [];
  for (const review of result.reviews) {
    const sweepDismissed = input.includeSweepDismissed ? review.sweepDismissed : undefined;
    if (review.state === "PENDING" || (review.state === "DISMISSED" && !sweepDismissed)) continue;
    // No `submittedAt` is an unsubmitted draft, which the PENDING guard above
    // has already dropped; kept as a second, independent refusal because the
    // timestamp is what every caller dates the verdict from.
    if (review.submittedAt === null) continue;
    reviews.push({ login: review.login, body: review.body, createdAt: review.submittedAt, sweepDismissed });
  }
  return reviews;
}

/** Dismissal-message marker by which readers recognise this sweep's own dismissals. */
const STALE_APPROVAL_DISMISSAL_PREFIX = "Stale approval (re-anchored head):";

/**
 * BLO-64489: GitHub re-anchors an `APPROVED` review onto a pushed head, and a
 * later non-approving review does not supersede it. Dismiss the reviewer App's
 * own earlier approvals whose body does not attest `headSha`. That includes a
 * body with no readable attestation, even one made on `headSha`: `commit_id`
 * cannot tell it from a re-anchored one. This can only remove approvals.
 * Returns null when the reviews could not be read.
 */
export async function githubDismissStaleReviewerApprovals(input: {
  repoFullName: string;
  prNumber: number;
  /** Head the non-approving verdict attests. */
  headSha: string;
  /** Approvals submitted after the verdict are newer than it and are kept. */
  verdictSubmittedAt: string;
  reviewerLogin: string;
}): Promise<{ dismissed: string[]; failed: string[] } | null> {
  const token = await getInstallationToken();
  if (!token) return null;
  const result = await ghGraphQlPullRequestReviews({
    token,
    repoFullName: input.repoFullName,
    prNumber: input.prNumber,
    maxPages: GITHUB_COMMENT_PAGINATION_HARD_LIMIT_PAGES,
  });
  if (!result.ok) return null;

  const stale = result.reviews.flatMap((review) =>
    review.id !== null &&
    review.state === "APPROVED" &&
    githubReviewerIdentityMatches(review.login ?? "", input.reviewerLogin) &&
    hasAllyConsolidatedReviewHeading(review.body) &&
    extractAllyReviewedHeadSha(review.body) !== input.headSha.toLowerCase() &&
    Date.parse(review.submittedAt ?? "") < Date.parse(input.verdictSubmittedAt)
      ? [review.id]
      : [],
  );
  const message = scrubOutboundGitHubText(
    `${STALE_APPROVAL_DISMISSAL_PREFIX} it does not attest ${input.headSha}, where the current review does not approve.`,
    "review-dismissal message",
  );
  const outcome: { dismissed: string[]; failed: string[] } = { dismissed: [], failed: [] };
  for (const id of stale) {
    const url = `${gitHubApiBase(GITHUB_HOST)}/repos/${input.repoFullName}/pulls/${input.prNumber}/reviews/${id}/dismissals`;
    try {
      const res = await ghFetch(url, {
        method: "PUT",
        headers: { ...GITHUB_API_HEADERS, authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ event: "DISMISS", message }),
      });
      outcome[res.ok ? "dismissed" : "failed"].push(id);
    } catch {
      outcome.failed.push(id);
    }
  }
  return outcome;
}

export type GitHubCommitStatusState = "error" | "failure" | "pending" | "success";

export type GitHubCommitStatusPostResult =
  | { ok: true; statusCode: number }
  | { ok: false; retryable: boolean; reason: string; statusCode?: number };

export type GitHubCommitStatusLookupResult =
  | {
      ok: true;
      status: {
        state: GitHubCommitStatusState;
        context: string;
        createdAt: string | null;
        targetUrl: string | null;
      } | null;
    }
  | { ok: false; retryable: boolean; reason: string; statusCode?: number };

function asCommitStatusFailure(result: Extract<GitHubInstallationTokenResult, { ok: false }>): GitHubCommitStatusPostResult {
  return {
    ok: false,
    retryable: result.retryable,
    reason: result.reason,
    ...(result.statusCode ? { statusCode: result.statusCode } : {}),
  };
}

/**
 * Read the latest commit status for a single context. The REST list is sorted
 * here by created_at so callers do not depend on GitHub response ordering.
 */
export async function githubGetLatestCommitStatusForContext(input: {
  repoFullName: string;
  sha: string;
  context: string;
}): Promise<GitHubCommitStatusLookupResult> {
  const token = await getInstallationTokenResult();
  if (!token.ok) return asCommitStatusFailure(token) as GitHubCommitStatusLookupResult;
  const headers = { ...GITHUB_API_HEADERS, authorization: `Bearer ${token.token}` };
  const apiBase = gitHubApiBase(GITHUB_HOST);
  try {
    const candidates: Array<{
      state: GitHubCommitStatusState;
      context: string;
      createdAt: string | null;
      targetUrl: string | null;
    }> = [];
    for (let page = 1; page <= 10; page += 1) {
      const url = `${apiBase}/repos/${input.repoFullName}/commits/${input.sha}/statuses?per_page=100&page=${page}`;
      const res = await ghFetch(url, { headers });
      if (!res.ok) {
        const classified = await classifyGithubHttpFailure("commit_status_read", res);
        return { ok: false, ...classified, statusCode: res.status };
      }
      const body = (await res.json().catch(() => [])) as Array<{
        context?: string;
        state?: string;
        created_at?: string | null;
        target_url?: string | null;
      }>;
      candidates.push(
        ...body
          .filter((status) => status.context === input.context)
          .map((status) => ({
            state: status.state as GitHubCommitStatusState,
            context: status.context ?? "",
            createdAt: typeof status.created_at === "string" ? status.created_at : null,
            targetUrl: typeof status.target_url === "string" ? status.target_url : null,
          }))
          .filter((status) =>
            status.state === "error" ||
            status.state === "failure" ||
            status.state === "pending" ||
            status.state === "success",
          ),
      );
      if (body.length < 100) break;
    }
    candidates.sort((left, right) => {
      const leftTime = left.createdAt ? Date.parse(left.createdAt) : 0;
      const rightTime = right.createdAt ? Date.parse(right.createdAt) : 0;
      return rightTime - leftTime;
    });
    return { ok: true, status: candidates[0] ?? null };
  } catch {
    return { ok: false, retryable: true, reason: "commit_status_read_fetch_failed" };
  }
}

/**
 * Strip credential-shaped material from one free-text field bound for GitHub
 * (PEN-3157).
 *
 * ## Why this sits in the write helpers and not at each call site
 *
 * The same gap has now been found twice — PEN-2527 covered the `gh` binary and
 * missed the MCP server; PEN-3152 covered both wrappers and missed `server/`
 * entirely. Both times the cause was the same: a scrub applied per-caller, so
 * closing it required every future caller to remember. These write helpers are
 * how `paperclip-api` puts authored text on GitHub, so scrubbing here makes the
 * control a property of the boundary rather than of the caller's diligence. A
 * new caller of any helper is covered the day it is written.
 *
 * Exported for the one writer that cannot use those helpers:
 * `github-review-gate-authority.ts` builds its own request because it carries a
 * caller-supplied token and an abort signal that `githubPostCommitStatusDetailed`
 * does not model. Rather than leave a structural exception, it calls this
 * directly — so the write set has no member outside the scrub.
 *
 * ## Why not at `ghFetch`
 *
 * `ghFetch` is the wider boundary but the wrong altitude: it sees an opaque
 * request body and cannot tell a prose field from protocol. Scrubbing a
 * serialized payload there risks rewriting GraphQL text or an id, and the
 * detectors are tuned for prose. Here the free-text fields are named by the
 * signature, so each one is scrubbed for exactly what it is.
 *
 * The scrub returns its input byte-for-byte when nothing matches, so ordinary
 * gate prose is never reformatted. When something does match we log the
 * *classes* and never the text — a log line quoting the match would re-publish
 * the secret into the very transcripts PEN-3139 is narrowing.
 */
export function scrubOutboundGitHubText(value: string, field: string): string {
  const result = scrubGitHubEgressText(value);
  if (result.redacted) {
    console.warn(
      `[github-egress] Redacted credential-shaped material from an outbound GitHub ${field}: ` +
        `${result.classes.join(", ")}. The write proceeded with redaction markers in place.`,
    );
  }
  return result.text;
}

/**
 * Guard an **identity** field bound for GitHub: refuse the write rather than
 * redact it (PEN-3391).
 *
 * ## Why identity fields are not scrubbed like prose
 *
 * `scrubOutboundGitHubText` redacts and proceeds. That is right for prose — a
 * commit-status `description`, a check-run `summary` — where a redacted string
 * is a degraded but still-serviceable version of the same message.
 *
 * It is wrong for a field that is a NAME. A commit status is addressed by
 * `(repo, sha, context)` and a check-run by `(repo, sha, name)`; those values
 * are what branch protection matches a required check against, what
 * `githubGetLatestCommitStatusForContext` filters on, and what the delivery
 * outbox keys its upsert on. Redacting one does not degrade the identity, it
 * substitutes a DIFFERENT one. The status would be published under a name
 * nothing looks up: branch protection would go on waiting for a context that
 * will never arrive, the outbox would key its row on the unredacted value it
 * was handed, and the gate would be unable to observe its own status. That is a
 * silent gate-liveness failure — the control stays green while the thing it
 * gates is stuck.
 *
 * PEN-3157 already reached this conclusion at the enqueue boundary, where it
 * declined to scrub `context` because doing so "would risk the delivery
 * identity". The same argument holds at the send boundary; it just bites later.
 * The code did both things and justified only one, which is what PEN-3391 was
 * filed to settle.
 *
 * ## Why refuse rather than simply exempt the field
 *
 * Exempting it (leaving `context` unscrubbed) would restore the leak the scrub
 * exists to prevent: commit-status contexts are public on a public repo.
 * Refusing keeps both properties at once —
 *
 * - **nothing leaks**, because a credential-bearing identity is never published; and
 * - **publish and lookup cannot disagree**, because the write proceeds only
 *   when the scrub is a byte-for-byte no-op. Callers may therefore keep using
 *   the raw value as a key, and are provably keying on what was published.
 *
 * The refusal is deterministic: the same input scrubs the same way every time,
 * so a retry cannot succeed. That is a property of this function, not a
 * guarantee that callers stop retrying. The review-gate delivery loop
 * (`github-review-gate-authority.ts`) re-queues every non-ok result with
 * backoff and has no terminal failure state, so a refused context there is
 * retried indefinitely, as `review_gate_persisted_payload_invalid` and
 * `review_gate_pull_payload_invalid` already are (PEN-3504). It is logged at
 * `error` rather than `warn` because, unlike a redaction, no write happened.
 *
 * A caller reaching this has a configuration bug — every context in this repo
 * is a fixed operator-set literal — so the refusal is a loud stop, not a
 * degradation path.
 *
 * @returns the detected classes when the write must be refused, or `null` when
 *          the field is publishable unchanged.
 */
export function gitHubIdentityFieldRedaction(value: string, field: string): string[] | null {
  const result = scrubGitHubEgressText(value);
  if (!result.redacted) return null;
  console.error(
    `[github-egress] REFUSED an outbound GitHub write: the ${field} is an identity field and ` +
      `credential-shaped material was detected in it (${result.classes.join(", ")}). Nothing was ` +
      `published — redacting it would address the status to a name no lookup can find.`,
  );
  return result.classes;
}

/**
 * Post a commit status as the GitHub App with a classified result so callers
 * can retry transient failures and surface permanent configuration/permission
 * failures separately.
 */
export async function githubPostCommitStatusDetailed(input: {
  repoFullName: string;
  sha: string;
  context: string;
  state: GitHubCommitStatusState;
  description?: string;
  targetUrl?: string | null;
}): Promise<GitHubCommitStatusPostResult> {
  const token = await getInstallationTokenResult();
  if (!token.ok) return asCommitStatusFailure(token);
  const headers = {
    ...GITHUB_API_HEADERS,
    authorization: `Bearer ${token.token}`,
    "content-type": "application/json",
  };
  const apiBase = gitHubApiBase(GITHUB_HOST);
  // GitHub truncates a description at 140 chars; trim here so the message we
  // intend is the message that lands rather than an arbitrary server-side cut.
  // Scrub BEFORE that trim, never after: trimming first can cut a vendor-key
  // prefix or a PEM header in half, and half a token matches no detector while
  // the surviving half is still most of the secret.
  const description = input.description
    ? scrubOutboundGitHubText(input.description, "commit-status description").slice(0, 140)
    : undefined;
  // `context` is the status's IDENTITY, not prose: branch protection matches a
  // required check on it and `githubGetLatestCommitStatusForContext` filters on
  // it. Refuse rather than redact, so publish and lookup cannot disagree — see
  // `gitHubIdentityFieldRedaction` (PEN-3391).
  if (gitHubIdentityFieldRedaction(input.context, "commit-status context")) {
    return { ok: false, retryable: false, reason: "commit_status_context_not_publishable" };
  }
  const context = input.context;
  const targetUrl = input.targetUrl
    ? scrubOutboundGitHubText(input.targetUrl, "commit-status target_url")
    : input.targetUrl;
  try {
    const url = `${apiBase}/repos/${input.repoFullName}/statuses/${input.sha}`;
    const res = await ghFetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        state: input.state,
        context,
        ...(description ? { description } : {}),
        ...(targetUrl ? { target_url: targetUrl } : {}),
      }),
    });
    if (res.ok) return { ok: true, statusCode: res.status };
    const classified = await classifyGithubHttpFailure("commit_status_write", res);
    return { ok: false, ...classified, statusCode: res.status };
  } catch {
    return { ok: false, retryable: true, reason: "commit_status_write_fetch_failed" };
  }
}

/**
 * Conclusions a completed check-run may carry. Only the three this codebase
 * publishes are listed; the rest of GitHub's enum is unused here.
 *
 * `neutral` is the reason check-runs exist in this file at all. A legacy commit
 * status has only success/failure/pending/error, so a verdict that is neither
 * "reviewed and clean" nor "blocking" has no honest state to occupy: `pending`
 * and `failure` block merge, and `success` is indistinguishable from a real
 * pass. `neutral` renders distinctly and does not block (BLO-33657).
 */
export type GitHubCheckRunConclusion = "success" | "failure" | "neutral";

/**
 * Publish a completed check-run as the GitHub App.
 *
 * Requires the installation's `checks: write` permission — a commit status is
 * `statuses: write` and the two are independent, so a deployment that can post
 * statuses is not thereby able to post check-runs.
 *
 * ponytail: creates a new run per call rather than looking up and PATCHing the
 * existing one for this name+sha. GitHub takes the latest per name, and commit
 * statuses already append the same way, so repeated evaluations of one head
 * leave several rows. Switch to find-then-PATCH if that noise ever matters.
 */
export async function githubPostCheckRun(input: {
  repoFullName: string;
  sha: string;
  name: string;
  conclusion: GitHubCheckRunConclusion;
  title: string;
  summary: string;
  detailsUrl?: string | null;
}): Promise<GitHubCommitStatusPostResult> {
  const token = await getInstallationTokenResult();
  if (!token.ok) return asCommitStatusFailure(token);
  const headers = {
    ...GITHUB_API_HEADERS,
    authorization: `Bearer ${token.token}`,
    "content-type": "application/json",
  };
  const apiBase = gitHubApiBase(GITHUB_HOST);
  // `summary` is the same verdict prose a commit-status description carries,
  // and a check-run has no 140-char cap — so it publishes MORE of it. Scrubbed
  // here like every other free-text field this file writes, so the helper's
  // callers inherit the control rather than each remembering it (PEN-3157).
  // `name` is the check-run's IDENTITY — it is what a required check is matched
  // on and what a `check-runs` read selects by — so it is refused, not redacted,
  // for the same reason as a commit-status `context` (PEN-3391).
  if (gitHubIdentityFieldRedaction(input.name, "check-run name")) {
    return { ok: false, retryable: false, reason: "check_run_name_not_publishable" };
  }
  const name = input.name;
  const title = scrubOutboundGitHubText(input.title, "check-run title");
  const summary = scrubOutboundGitHubText(input.summary, "check-run summary");
  const detailsUrl = input.detailsUrl
    ? scrubOutboundGitHubText(input.detailsUrl, "check-run details_url")
    : input.detailsUrl;
  try {
    const res = await ghFetch(`${apiBase}/repos/${input.repoFullName}/check-runs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name,
        head_sha: input.sha,
        status: "completed",
        conclusion: input.conclusion,
        output: { title, summary },
        ...(detailsUrl ? { details_url: detailsUrl } : {}),
      }),
    });
    if (res.ok) return { ok: true, statusCode: res.status };
    const classified = await classifyGithubHttpFailure("check_run_write", res);
    return { ok: false, ...classified, statusCode: res.status };
  } catch {
    return { ok: false, retryable: true, reason: "check_run_write_fetch_failed" };
  }
}

/**
 * Boolean compatibility wrapper for existing call sites.
 */
export async function githubPostCommitStatus(input: {
  repoFullName: string;
  sha: string;
  context: string;
  state: GitHubCommitStatusState;
  description?: string;
  targetUrl?: string | null;
}): Promise<boolean> {
  const result = await githubPostCommitStatusDetailed(input);
  return result.ok;
}

/**
 * Post an issue/PR comment as the GitHub App. Returns false when creds are
 * absent or the write fails — the caller logs and continues; a back-link post
 * failure must never break the webhook wake path. (BLO-13353)
 *
 * `body` is an arbitrary string by signature, which is what makes this the
 * widest server-side egress surface in the repo. Its only caller today passes a
 * template over an issue identifier and a URL, so the exposure is latent rather
 * than live — but "benign by its current caller" is not a property anyone can
 * rely on, and a PR comment is the highest-visibility thing this service can
 * publish. Scrubbed here so the next caller inherits the control (PEN-3157).
 */
export async function githubPostIssueComment(input: {
  repoFullName: string;
  prNumber: number;
  body: string;
}): Promise<boolean> {
  const token = await getInstallationToken();
  if (!token) return false;
  const headers = {
    ...GITHUB_API_HEADERS,
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  const apiBase = gitHubApiBase(GITHUB_HOST);
  const body = scrubOutboundGitHubText(input.body, "issue-comment body");
  try {
    const url = `${apiBase}/repos/${input.repoFullName}/issues/${input.prNumber}/comments`;
    const res = await ghFetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ body }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * BLO-46732: has every check-run on `headSha` reached a terminal state?
 * `settled` / `pending` are positive answers; `unknown` means the lookup could
 * not say, and callers must fail OPEN (wake) on it -- a dropped CI wake strands
 * the assignee, a duplicate one only costs a run.
 */
export type HeadChecksSettlement = "settled" | "pending" | "unknown";

export type GhGraphQlResult<T> =
  | { ok: true; data: T }
  /**
   * PEN-6341: `errorTypes` is present ONLY on a `graphql_errors` failure, and it
   * carries one entry per `errors[]` row -- `null` for a row with no readable
   * `type`, so the array length always equals the error count and a caller can
   * never mistake "a type we could not read" for "no such error".
   *
   * It exists because folding every `errors` entry into one reason is right for
   * a caller choosing a fail-closed DEFAULT and wrong for a caller that must
   * tell one error APART from another. `githubGetPullRequestGate` is the second
   * kind: a `NOT_FOUND` means the pull request may really be absent, while a
   * FORBIDDEN, a RATE_LIMITED or a query timeout says nothing about whether it
   * exists -- and treating those alike let a readable-repo probe stamp
   * `notFound: true` on a pull request that is simply unreadable right now.
   * Every other caller ignores this field and keeps the folded behaviour.
   */
  | { ok: false; reason: string; errorTypes?: readonly (string | null)[] };

/**
 * A GraphQL READ against GitHub. Never throws, never reports a partial success,
 * and -- by construction -- cannot carry a write.
 *
 * PEN-6341: this is the shared door for moving reads off the REST `core`
 * budget. That budget is two route-pinned shards of 9,650/h that drain
 * independently; every Paperclip-server route measured so far lands on the
 * shard that exhausts roughly 44 minutes into each window, while the `graphql`
 * resource is a separate bucket measured at 97-99% idle. Moving a read here is
 * not a micro-optimisation -- it is the only lever available, because the
 * shard holding the spare capacity cannot be reached by any REST call we get
 * to choose.
 *
 * ## Why it refuses anything but a `query`
 *
 * This file's write helpers are scrubbed individually, and
 * `github-write-egress-scrub.test.ts` asserts that no server-side GitHub
 * writer sits outside that scrub. That guard is FILE-granular: it is satisfied
 * by this file mentioning `scrubOutboundGitHubText` at all. So it is
 * structurally unable to notice a GraphQL *mutation* added through this
 * helper later -- authored text would reach GitHub through a door the guard
 * reads as already covered.
 *
 * Scrubbing here instead is not the answer, and the reasoning is already
 * recorded on `scrubOutboundGitHubText`: a serialized payload is the wrong
 * altitude, because the detectors are tuned for prose and rewriting an opaque
 * body risks mangling query text or an id. The free-text fields have to be
 * named by a signature to be scrubbed for what they are.
 *
 * So the door is held shut instead of watched. A document that is not a
 * `query` is refused before it leaves, which makes "this cannot carry authored
 * text" a checked property rather than a comment. Writing to GitHub over
 * GraphQL is still perfectly reasonable -- it just needs its own helper that
 * names its prose fields and scrubs them, exactly as the REST writers do.
 *
 * ## Why any `errors` entry is a failure
 *
 * GraphQL reports a FIELD-level failure as HTTP 200, with `data` present and
 * the failed subtree nulled -- and one FORBIDDEN field nulls every sibling
 * under its parent, not just itself. A caller that reads `data` without
 * reading `errors` is handed a well-formed object full of nulls that is
 * indistinguishable from an honest "no such thing". They are separated here,
 * where the `errors` array is still in scope, so that a caller choosing a
 * fail-closed default actually gets one.
 */
export async function ghGraphQlQuery<T>(input: {
  token: string;
  query: string;
  variables?: Record<string, unknown>;
  /**
   * PEN-6341: carried through to `ghFetch` so a GraphQL read is as cancellable
   * as the REST read it replaces. `githubHeadChecksSettlement` -- the first
   * caller -- has no signal to pass, which is why this parameter did not exist
   * until a caller that does arrived. Every `/pulls/{n}` reader moved here
   * carries one, and dropping it would make an aborted request outlive its
   * caller rather than failing with it.
   */
  signal?: AbortSignal;
}): Promise<GhGraphQlResult<T>> {
  if (!/^\s*query[\s({]/.test(input.query)) {
    // A caller bug, not a runtime condition: surfaced loudly, and still
    // returned as a failure so the never-throws contract holds.
    console.error("[github-graphql] Refused a document that is not a `query`; GraphQL writes need a scrubbing helper.");
    return { ok: false, reason: "not_a_read_query" };
  }
  const url = gitHubGraphQlUrl(GITHUB_HOST);
  let response: Response;
  try {
    response = await ghFetch(url, {
      method: "POST",
      headers: {
        ...GITHUB_API_HEADERS,
        authorization: `Bearer ${input.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ query: input.query, variables: input.variables ?? {} }),
      signal: input.signal,
    });
  } catch {
    return { ok: false, reason: "transport" };
  }
  // A rate-limited read arrives here as an ordinary refusal, including the
  // synthetic one `ghFetch` serves from its own local hold.
  if (!response.ok) return { ok: false, reason: `http_${response.status}` };
  let body: { data?: T | null; errors?: unknown } | null;
  try {
    body = (await ghReadBody(url, () => response.json())) as typeof body;
  } catch {
    return { ok: false, reason: "unreadable_body" };
  }
  if (!body || typeof body !== "object") return { ok: false, reason: "unreadable_body" };
  if (Array.isArray(body.errors) && body.errors.length > 0) {
    // One entry per error row, `null` where the row carries no readable `type`
    // (GitHub's query-timeout error is type-less). Keeping the nulls rather
    // than dropping them is what makes "every entry is NOT_FOUND" a sound test.
    const errorTypes = (body.errors as unknown[]).map((e) =>
      e && typeof e === "object" && typeof (e as { type?: unknown }).type === "string"
        ? ((e as { type: string }).type)
        : null,
    );
    return { ok: false, reason: "graphql_errors", errorTypes };
  }
  if (body.data === null || body.data === undefined) return { ok: false, reason: "no_data" };
  return { ok: true, data: body.data };
}

/**
 * PEN-6341 item 2: the GraphQL replacement for a plain `GET /repos/{o}/{r}/pulls/{n}`.
 *
 * ## Which call sites this is for, and which it is NOT for
 *
 * Only the readers that want ONE OR TWO SCALAR FIELDS off a pull request and
 * already fail to a safe value when it cannot be read. Those sites never
 * disambiguated their 404s, so folding every unreadable response into one
 * failure loses nothing they were using.
 *
 * ⛔ It is deliberately NOT for `githubGetPullRequestGate`, for two reasons this
 * query cannot reproduce. That reader needs `state` and `merged` folded back
 * apart -- GraphQL merges them into one `PullRequestState` whose `MERGED` member
 * REST has no equivalent of, so a positional mapping makes it bail on exactly
 * the merged pull requests it exists to classify. And it must tell a missing
 * pull request apart from an ISSUE number, which `pullRequest(number:)` reports
 * identically: `null` plus a NOT_FOUND error for both, same message modulo the
 * number.
 *
 * ✅ That site now has its own query, `PULL_REQUEST_GATE_QUERY`, which does both
 * -- `issueOrPullRequest` discriminates on `__typename` in one call, and the
 * fold is undone in `readGraphQlPullRequestState`. It is a SEPARATE query rather
 * than a widening of this one on purpose: the readers here want one or two
 * scalars and already answer a safe value when the pull request cannot be read,
 * so they neither need the discrimination nor should pay for it.
 *
 * ## Polarity
 *
 * `ghGraphQlQuery` already fails closed on every path -- transport, non-2xx
 * (including the synthetic 403 `ghFetch` serves from its own rate-limit hold),
 * an unreadable body, any `errors` entry, and a null `data`. A `NOT_FOUND`
 * therefore arrives as `graphql_errors` rather than as a null node, and the
 * null-node branch below is a belt-and-braces default rather than the expected
 * path. Every caller maps a failure onto the value it already used for an
 * unreadable REST response, so no caller gains a new way to read a refusal as
 * a fact.
 */
const PULL_REQUEST_FIELDS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      baseRefName
      headRefOid
      url
      author { login __typename }
    }
  }
}`;

export type GraphQlPullRequestFields = {
  baseRefName?: string | null;
  headRefOid?: string | null;
  url?: string | null;
  author?: { login?: string | null; __typename?: string | null } | null;
};

type PullRequestFieldsResponse = {
  repository?: { pullRequest?: GraphQlPullRequestFields | null } | null;
};

export async function ghGraphQlPullRequestFields(input: {
  token: string;
  repoFullName: string;
  prNumber: number;
  signal?: AbortSignal;
}): Promise<GhGraphQlResult<GraphQlPullRequestFields>> {
  const [owner, name, ...rest] = input.repoFullName.split("/");
  if (!owner || !name || rest.length > 0) {
    return { ok: false, reason: "repo_full_name_invalid" };
  }
  const result = await ghGraphQlQuery<PullRequestFieldsResponse>({
    token: input.token,
    query: PULL_REQUEST_FIELDS_QUERY,
    variables: { owner, name, number: input.prNumber },
    signal: input.signal,
  });
  if (!result.ok) return result;
  const pr = result.data.repository?.pullRequest;
  if (!pr || typeof pr !== "object") return { ok: false, reason: "pull_request_absent" };
  return { ok: true, data: pr };
}

/**
 * PEN-6341 item 2: the GraphQL replacement for paging
 * `GET /repos/{o}/{r}/pulls/{n}/reviews`.
 *
 * This moves the WHOLE `repos/pulls/reviews` route -- measured at 345.5/h of
 * demand against the REST `core` shard that exhausts roughly 44 minutes into
 * each window -- onto the separate `graphql` bucket measured at 97-99% idle.
 * Three readers shared that route and each paged it separately: the
 * reviewer-evidence surface (`listReviewerReviews`), the comment-review gate's
 * history (`githubListPrReviewsWithTimestamps`) and the review-state
 * reconciler's per-PR read (`fetchPullRequestReviews`). They now share one
 * query; the per-site semantics each of them needs stays at the site.
 *
 * ## The field map, and the one that bites
 *
 * | REST | GraphQL |
 * |---|---|
 * | `state` | `PullRequestReviewState` -- the SAME five members, already upper-case |
 * | `submitted_at` | `submittedAt`, null on an unsubmitted draft as REST omits it |
 * | `commit_id` | `commit { oid }` |
 * | `user.login` | `author { login }` -- the BARE slug for an App |
 *
 * THE LOGIN IS THE ONE THAT BITES, and it is the third field in this migration
 * to carry it. GraphQL types an App actor as a `Bot` and returns
 * `allyblockcast` where REST returns `allyblockcast[bot]`; the suffix is
 * re-attached from `__typename` through the shared `withBotLoginSuffix`.
 * Getting it wrong would have been invisible, because this repository carries
 * TWO login conventions and only one of them notices:
 * `githubReviewerIdentityMatches` REQUIRES the `[bot]` form, so a bare slug
 * filters every Ally review out and hands the caller empty surfaces -- which
 * reads as "Ally reviewed and found nothing" -- while `isAllyReviewIdentity`
 * in `pr-review-request-ageing.ts` STRIPS the suffix and would have agreed
 * with either spelling. A reader checked only against the second would pass
 * its own tests and silently disarm the reviewer-evidence gate.
 *
 * The `state` enum does NOT fold the way `PullRequestState` does: there is no
 * extra `MERGED`-shaped member, so unlike the gate reader this one needs no
 * un-folding. Said explicitly because the sibling reader's trap invites the
 * assumption that every enum on this migration carries one.
 *
 * ## Polarity: a failure is never an empty list
 *
 * All three callers read `[]` as "this pull request has no reviews" -- which
 * suppresses an ageing escalation, credits a retirement, or re-raises
 * `pr_review_output_missing`. So a null node, a malformed payload, a
 * `hasNextPage` with no cursor and an exhausted page budget are each reported
 * as a FAILURE, and every caller maps that onto the value it already used for
 * an unreadable REST response.
 */
// shortcut: only the newest 100 dismissals are read, so an older sweep dismissal
// stops being credited: its retirements are lost (gate redder), and so is any
// finding only it carried (gate greener). Paginate if a PR nears 100 dismissals.
const PULL_REQUEST_REVIEWS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviews(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          fullDatabaseId
          state
          body
          submittedAt
          author { login __typename }
          commit { oid }
        }
      }
      dismissals: timelineItems(itemTypes: [REVIEW_DISMISSED_EVENT], last: 100) {
        nodes {
          ... on ReviewDismissedEvent {
            dismissalMessage
            previousReviewState
            actor { login __typename }
            review { fullDatabaseId }
          }
        }
      }
    }
  }
}`;

/** One submitted review, in the shape the REST pager handed its callers. */
export type GraphQlPullRequestReview = {
  /** REST review id as a decimal string; ids already exceed GraphQL `Int`. */
  id: string | null;
  login: string | null;
  body: string;
  state: string;
  commitId: string | null;
  submittedAt: string | null;
  /** Dismissed by {@link githubDismissStaleReviewerApprovals}, not by a retraction. */
  sweepDismissed?: true;
};

type PullRequestReviewNode = {
  fullDatabaseId?: unknown;
  state?: unknown;
  body?: unknown;
  submittedAt?: unknown;
  author?: { login?: unknown; __typename?: unknown } | null;
  commit?: { oid?: unknown } | null;
};

type PullRequestReviewsConnection = {
  pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } | null;
  nodes?: unknown;
};

type PullRequestReviewsResponse = {
  viewer?: { login?: unknown } | null;
  repository?: {
    pullRequest?: {
      reviews?: PullRequestReviewsConnection | null;
      dismissals?: {
        nodes?: Array<{
          dismissalMessage?: unknown;
          previousReviewState?: unknown;
          actor?: { login?: unknown; __typename?: unknown } | null;
          review?: { fullDatabaseId?: unknown } | null;
        } | null> | null;
      } | null;
    } | null;
  } | null;
};

export type PullRequestReviewsResult =
  | { ok: true; reviews: GraphQlPullRequestReview[] }
  | { ok: false; reason: string };

/**
 * Total over anything the API can return: every field is independently
 * nullable, and an unreadable one falls to the value the REST reader produced
 * for a missing key rather than dropping the row. Dropping it would be a
 * silent truncation of the very list the polarity note above refuses to
 * truncate.
 *
 * PEN-6341 item 2 (deferred nit, `#3768`): `commit { oid }` is the GraphQL
 * field standing in for REST's `commit_id`, and NOTHING HERE ESTABLISHES
 * whether GraphQL re-anchors an `APPROVED` review's commit forward onto a new
 * head the way REST is measured to (BLO-27234). It is untested in this
 * direction, so do not read the migration as having settled it.
 *
 * It is a note rather than a defect because the one consumer is already
 * stricter than either answer: `reviewAttestsHead` consults `commitId` ONLY
 * when the review body carries no `Reviewed head:` marker, and on a
 * marker-less review both possible behaviours -- a pinned oid or a
 * forward-re-anchored one -- make that fallback REFUSE MORE OFTEN than REST
 * did, never less. A fail-open would need the opposite.
 */
function readGraphQlPullRequestReview(node: PullRequestReviewNode): GraphQlPullRequestReview {
  const bare = typeof node.author?.login === "string" ? node.author.login : null;
  const isBot = node.author?.__typename === "Bot";
  return {
    id: typeof node.fullDatabaseId === "string" ? node.fullDatabaseId : null,
    login: bare === null ? null : isBot ? withBotLoginSuffix(bare) : bare,
    body: typeof node.body === "string" ? node.body : "",
    state: typeof node.state === "string" ? node.state.toUpperCase() : "",
    commitId: headShaHex(typeof node.commit?.oid === "string" ? node.commit.oid : null),
    submittedAt: typeof node.submittedAt === "string" ? node.submittedAt : null,
  };
}

export async function ghGraphQlPullRequestReviews(input: {
  token: string;
  repoFullName: string;
  prNumber: number;
  /** Mirrors each caller's own REST page cap; exceeding it is a failure. */
  maxPages: number;
  signal?: AbortSignal;
}): Promise<PullRequestReviewsResult> {
  const [owner, name, ...rest] = input.repoFullName.split("/");
  if (!owner || !name || rest.length > 0) {
    return { ok: false, reason: "repo_full_name_invalid" };
  }

  const reviews: GraphQlPullRequestReview[] = [];
  let cursor: string | null = null;
  for (let page = 1; page <= input.maxPages; page += 1) {
    const result: GhGraphQlResult<PullRequestReviewsResponse> = await ghGraphQlQuery<PullRequestReviewsResponse>({
      token: input.token,
      query: PULL_REQUEST_REVIEWS_QUERY,
      variables: { owner, name, number: input.prNumber, cursor },
      signal: input.signal,
    });
    if (!result.ok) {
      // PEN-6341 item 2 (deferred nit, `#3768`): an unknown PR number answers
      // HTTP 200 with an `errors` entry, and `ghGraphQlQuery` folds that into
      // `graphql_errors` alongside a FORBIDDEN field, a RATE_LIMITED read and
      // a type-less query timeout. An ALL-`NOT_FOUND` set is the one shape
      // that means what REST's 404 meant, so it is named -- exactly as
      // `classifyPullRequestNotFound` does for the gate reader.
      //
      // A POSITIVE assertion on purpose: an absent or empty `errorTypes` must
      // NOT reach this branch, because `ghGraphQlQuery` keeps a `null` for
      // every row whose `type` it could not read, and "a type we could not
      // read" is not "no such pull request".
      //
      // Legibility, not behaviour: no consumer branches on the string, and
      // `classifyReviewerEvidenceError` defaults every unenumerated reason to
      // retryable (BLO-28968), so both spellings land identically.
      const types = result.errorTypes;
      if (
        result.reason === "graphql_errors" &&
        Array.isArray(types) &&
        types.length > 0 &&
        types.every((type) => type === "NOT_FOUND")
      ) {
        return { ok: false, reason: "not_found" };
      }
      return { ok: false, reason: result.reason };
    }

    // Both annotations below break a TypeScript inference CYCLE rather than
    // documenting anything: `cursor` is passed into `variables`, so its
    // control-flow type at the call site depends on `cursor = next`, which
    // depends on `next`, on `connection`, and so back on this call. Reproduced
    // in 17 lines, 2026-11-14 -- the cycle appears whenever `cursor` is a
    // member of the variables object and disappears when it is not, and the
    // `let cursor: string | null` declaration does not break it because what
    // the literal needs is the NARROWED type.
    const connection: PullRequestReviewsConnection | null | undefined =
      result.data.repository?.pullRequest?.reviews;
    // A null node is NOT an empty page. REST answered 404 here and every caller
    // mapped that onto "unreadable"; reporting `[]` would instead say "this
    // pull request has no reviews", which is the one answer that reads as
    // "nobody reviewed it".
    if (!connection || typeof connection !== "object") {
      return { ok: false, reason: "pull_request_absent" };
    }
    if (!Array.isArray(connection.nodes)) return { ok: false, reason: "payload_malformed" };
    // Anyone can copy the sweep's message, so only two Bot dismissers count: the querying App,
    // which need not have written the approval, and the approval's author, which covers
    // approvals swept before the querying App was replaced.
    const sweeper = result.data.viewer?.login;
    const swept = new Map<unknown, string>(
      (result.data.repository?.pullRequest?.dismissals?.nodes ?? []).flatMap((event) =>
        typeof event?.dismissalMessage === "string" &&
        event.dismissalMessage.startsWith(STALE_APPROVAL_DISMISSAL_PREFIX) &&
        event.previousReviewState === "APPROVED" &&
        event.actor?.__typename === "Bot" &&
        typeof event.actor.login === "string"
          ? [[event.review?.fullDatabaseId, withBotLoginSuffix(event.actor.login)] as const]
          : [],
      ),
    );
    for (const node of connection.nodes) {
      if (!node || typeof node !== "object") continue;
      const review = readGraphQlPullRequestReview(node as PullRequestReviewNode);
      const dismisser = review.state === "DISMISSED" && review.id !== null ? swept.get(review.id) : undefined;
      const sweepDismissed = dismisser !== undefined && (dismisser === sweeper || dismisser === review.login);
      reviews.push(sweepDismissed ? { ...review, sweepDismissed: true } : review);
    }

    if (connection.pageInfo?.hasNextPage !== true) return { ok: true, reviews };
    const next: unknown = connection.pageInfo?.endCursor;
    // `hasNextPage` with no usable cursor cannot be followed, and answering
    // with what we have would be exactly the silent truncation the page cap
    // below exists to refuse.
    if (typeof next !== "string" || next.length === 0) {
      return { ok: false, reason: "cursor_missing" };
    }
    cursor = next;
  }
  return { ok: false, reason: "pagination_exhausted" };
}

/* ------------------------------------------------------------------------ *
 * `repository.pullRequests` -- the shared pull-request LIST reader (PEN-6341)
 * ------------------------------------------------------------------------ */

/**
 * One pull request as the LIST readers need it.
 *
 * The union of what the three migrated call sites read, rather than one shape
 * per site: the nodes are the same objects and the per-site difference is
 * which fields each one happens to care about. Every field is independently
 * nullable because every field is independently nullable in the API, and a
 * reader that cannot see one must say so rather than invent a value.
 */
export type GraphQlPullRequestSummary = {
  number: number;
  title: string | null;
  url: string | null;
  isDraft: boolean;
  createdAt: string | null;
  state: string | null;
  mergedAt: string | null;
  headRefName: string | null;
  headRefOid: string | null;
  /**
   * Owner of the HEAD repository, which REST supplied through the `owner:ref`
   * qualification on its `?head=` filter and GraphQL's `headRefName` does NOT:
   * that argument matches a bare branch NAME, so a fork carrying the same
   * branch name matches too. Carried here so the one caller that filtered by
   * head ref can re-impose the qualification its REST query had for free.
   */
  headRepositoryOwnerLogin: string | null;
  mergeCommitSha: string | null;
  /** `[bot]` re-attached -- see {@link withBotLoginSuffix}. */
  authorLogin: string | null;
  /** Present only when the caller passed `reviewStateStatusContext`. */
  reviewState?: GraphQlPullRequestReviewState;
};

export type GraphQlPullRequestReviewState = {
  /** Pending user and team requests; `null` when unreadable. */
  pendingRequestCount: number | null;
  /** The newest 100 request and removal events, oldest first; `null` when unreadable. */
  requestEvents: Array<{ removed: boolean; createdAt: string; reviewerLogin: string | null }> | null;
  /** Newest status for the context at the head: `null` = none, `undefined` = unknown. */
  statusCreatedAt: string | null | undefined;
};

export type GraphQlPullRequestPage =
  | {
      ok: true;
      pullRequests: GraphQlPullRequestSummary[];
      /**
       * Nodes whose `number` was unreadable, so they are absent from
       * `pullRequests`. Counted rather than dropped: a caller that prunes on
       * "absent from the open set" must be able to tell an INCOMPLETE
       * enumeration from a complete one, and a silently short list reads as
       * the latter.
       */
      malformed: number;
      hasNextPage: boolean;
      endCursor: string | null;
    }
  | { ok: false; reason: string; errorTypes?: readonly (string | null)[] };

/**
 * ⚠ GraphQL SPLITS `CLOSED` and `MERGED`; REST FOLDS merged into `?state=closed`.
 *
 * Measured first-party 2026-11-14 on `Blockcast/paperclip#3768`, one merged PR,
 * filtered by its head ref:
 *
 * | query                       | result        |
 * |-----------------------------|---------------|
 * | REST `?state=closed`        | 1 (`"closed"`)|
 * | GraphQL `states:[CLOSED]`   | **0**         |
 * | GraphQL `states:[MERGED]`   | 1             |
 * | GraphQL `states:[CLOSED,MERGED]` | 1        |
 *
 * So the obvious mapping -- `?state=closed` to `states:[CLOSED]` -- returns an
 * EMPTY set for every merged pull request. It is the exact inverse of the fold
 * this row measured in the other direction (REST splits `state`/`merged` where
 * GraphQL reports a single `MERGED`), and it is the more dangerous half: the
 * one caller that filters on closed PRs reads an empty answer as `none`, and
 * `none` SUPPRESSES the wake that caller exists to raise. No type check, null
 * check or shape check can see it -- both answers are well-formed arrays.
 */
export type GraphQlPullRequestState = "OPEN" | "CLOSED" | "MERGED";

const PULL_REQUESTS_QUERY = `
query(
  $owner: String!
  $name: String!
  $states: [PullRequestState!]
  $baseRefName: String
  $headRefName: String
  $first: Int!
  $cursor: String
  $withReviewState: Boolean!
  $statusContext: String!
) {
  repository(owner: $owner, name: $name) {
    pullRequests(
      states: $states
      baseRefName: $baseRefName
      headRefName: $headRefName
      first: $first
      after: $cursor
      orderBy: { field: CREATED_AT, direction: DESC }
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        url
        isDraft
        createdAt
        state
        mergedAt
        headRefName
        headRefOid
        headRepositoryOwner { login }
        mergeCommit { oid }
        author { login __typename }
        reviewRequests @include(if: $withReviewState) { totalCount }
        timelineItems(last: 100, itemTypes: [REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT]) @include(if: $withReviewState) {
          nodes {
            __typename
            ... on ReviewRequestedEvent { createdAt requestedReviewer { __typename ... on User { login } ... on Bot { login } } }
            ... on ReviewRequestRemovedEvent { createdAt requestedReviewer { __typename ... on User { login } ... on Bot { login } } }
          }
        }
        commits(last: 1) @include(if: $withReviewState) {
          nodes { commit { oid status { context(name: $statusContext) { createdAt } } } }
        }
      }
    }
  }
}`;

type PullRequestListNode = {
  reviewRequests?: { totalCount?: unknown } | null;
  timelineItems?: {
    nodes?: Array<{
      __typename?: unknown;
      createdAt?: unknown;
      requestedReviewer?: { login?: unknown; __typename?: unknown } | null;
    } | null> | null;
  } | null;
  commits?: {
    nodes?: Array<{
      commit?: { oid?: unknown; status?: { context?: { createdAt?: unknown } | null } | null } | null;
    } | null> | null;
  } | null;
  number?: unknown;
  title?: unknown;
  url?: unknown;
  isDraft?: unknown;
  createdAt?: unknown;
  state?: unknown;
  mergedAt?: unknown;
  headRefName?: unknown;
  headRefOid?: unknown;
  headRepositoryOwner?: { login?: unknown } | null;
  mergeCommit?: { oid?: unknown } | null;
  author?: { login?: unknown; __typename?: unknown } | null;
};

type PullRequestsConnection = {
  pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } | null;
  nodes?: unknown;
};

type PullRequestsResponse = { repository?: { pullRequests?: PullRequestsConnection | null } | null };

function readGraphQlReviewState(node: PullRequestListNode): GraphQlPullRequestReviewState {
  const count = node.reviewRequests?.totalCount;
  const events = node.timelineItems;
  const commit = node.commits?.nodes?.[0]?.commit;
  const statusAt = commit?.status?.context?.createdAt;
  return {
    pendingRequestCount: typeof count === "number" ? count : null,
    requestEvents:
      Array.isArray(events?.nodes)
        ? events.nodes.flatMap((event) => {
            if (typeof event?.createdAt !== "string") return [];
            const bare = event.requestedReviewer?.login;
            const isBot = event.requestedReviewer?.__typename === "Bot";
            return [
              {
                removed: event.__typename === "ReviewRequestRemovedEvent",
                createdAt: event.createdAt,
                // Suffixed like review authors, so a Bot's review matches its request.
                reviewerLogin: typeof bare !== "string" ? null : isBot ? withBotLoginSuffix(bare) : bare,
              },
            ];
          })
        : null,
    statusCreatedAt:
      !commit || commit.oid !== node.headRefOid ? undefined : typeof statusAt === "string" ? statusAt : null,
  };
}

/**
 * Total over anything the API can return except an unreadable `number`, which
 * is the one field no caller can work without -- that returns `null` and is
 * counted as malformed rather than pushed as a row of nulls.
 */
function readGraphQlPullRequestSummary(node: PullRequestListNode): GraphQlPullRequestSummary | null {
  const number = node.number;
  if (typeof number !== "number" || !Number.isInteger(number)) return null;
  const bare = typeof node.author?.login === "string" ? node.author.login : null;
  const isBot = node.author?.__typename === "Bot";
  return {
    number,
    title: typeof node.title === "string" ? node.title : null,
    url: typeof node.url === "string" ? node.url : null,
    isDraft: node.isDraft === true,
    createdAt: typeof node.createdAt === "string" ? node.createdAt : null,
    state: typeof node.state === "string" ? node.state.toUpperCase() : null,
    mergedAt: typeof node.mergedAt === "string" ? node.mergedAt : null,
    headRefName: typeof node.headRefName === "string" ? node.headRefName : null,
    headRefOid: typeof node.headRefOid === "string" ? node.headRefOid : null,
    headRepositoryOwnerLogin:
      typeof node.headRepositoryOwner?.login === "string" ? node.headRepositoryOwner.login : null,
    mergeCommitSha: typeof node.mergeCommit?.oid === "string" ? node.mergeCommit.oid : null,
    authorLogin: bare === null ? null : isBot ? withBotLoginSuffix(bare) : bare,
  };
}

/**
 * ONE page of `repository.pullRequests` (PEN-6341 item 2).
 *
 * Deliberately a single page rather than an internal loop, unlike
 * {@link ghGraphQlPullRequestReviews}: the three callers stop on DIFFERENT
 * rules -- one takes a single page, one errors on a second page, and one runs
 * two independent caps and can stop PART WAY THROUGH a page on a row budget.
 * A shared loop would have to model all three, and the one that stops mid-page
 * cannot be expressed as a page count at all.
 *
 * Fails closed on every path, because all three callers read an empty list as
 * a positive fact about the repository -- "no stacked children", "nothing
 * merged this branch", "these are the open PRs" -- and the last of those
 * PRUNES rows that are absent from it.
 */
export async function ghGraphQlListPullRequests(input: {
  token: string;
  repoFullName: string;
  states: readonly GraphQlPullRequestState[];
  /** Omitted or `null` means NO filter -- verified live, against a control. */
  baseRefName?: string | null;
  headRefName?: string | null;
  first: number;
  cursor?: string | null;
  /** Also read review requests and this commit status context per PR. */
  reviewStateStatusContext?: string;
  signal?: AbortSignal;
}): Promise<GraphQlPullRequestPage> {
  const [owner, name, ...rest] = input.repoFullName.split("/");
  if (!owner || !name || rest.length > 0) return { ok: false, reason: "repo_full_name_invalid" };

  const result = await ghGraphQlQuery<PullRequestsResponse>({
    token: input.token,
    query: PULL_REQUESTS_QUERY,
    variables: {
      owner,
      name,
      states: input.states,
      baseRefName: input.baseRefName ?? null,
      headRefName: input.headRefName ?? null,
      first: input.first,
      cursor: input.cursor ?? null,
      // Always sent: GitHub rejects an omitted non-null variable even with a default.
      withReviewState: input.reviewStateStatusContext !== undefined,
      statusContext: input.reviewStateStatusContext ?? "",
    },
    signal: input.signal,
  });
  if (!result.ok) return result;

  const connection = result.data.repository?.pullRequests;
  // A null connection is NOT an empty page: REST answered 404 for a repository
  // it could not see, and every caller mapped that onto unreadable.
  if (!connection || typeof connection !== "object") return { ok: false, reason: "repository_absent" };
  if (!Array.isArray(connection.nodes)) return { ok: false, reason: "payload_malformed" };

  const pullRequests: GraphQlPullRequestSummary[] = [];
  let malformed = 0;
  for (const node of connection.nodes) {
    if (!node || typeof node !== "object") {
      malformed += 1;
      continue;
    }
    const summary = readGraphQlPullRequestSummary(node as PullRequestListNode);
    if (summary === null) {
      malformed += 1;
      continue;
    }
    if (input.reviewStateStatusContext !== undefined) {
      summary.reviewState = readGraphQlReviewState(node as PullRequestListNode);
    }
    pullRequests.push(summary);
  }

  const hasNextPage = connection.pageInfo?.hasNextPage === true;
  const rawCursor: unknown = connection.pageInfo?.endCursor;
  const endCursor = typeof rawCursor === "string" && rawCursor.length > 0 ? rawCursor : null;
  return { ok: true, pullRequests, malformed, hasNextPage, endCursor };
}

const COMMIT_ASSOCIATED_PULL_REQUESTS_QUERY = `
query($owner: String!, $name: String!, $oid: GitObjectID!, $first: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        associatedPullRequests(first: $first, after: $cursor) {
          totalCount
          pageInfo { hasNextPage endCursor }
          nodes {
            number
            url
            state
            headRefOid
          }
        }
      }
    }
  }
}`;

/** One row of `Commit.associatedPullRequests`, reduced to the two predicates the caller filters on. */
export type GraphQlCommitPullRequest = {
  number: number;
  url: string | null;
  /** The GraphQL enum, UPPERCASE -- `OPEN` where REST answered `"open"`. */
  state: string | null;
  headRefOid: string | null;
};

export type GraphQlCommitPullRequestPage =
  | {
      ok: true;
      pullRequests: GraphQlCommitPullRequest[];
      /**
       * Rows the connection counted but this read could not turn into a usable
       * row -- an unresolvable `null` node, a non-object, or an unreadable
       * `number`. Counted rather than dropped, and the caller MUST consult it:
       * see {@link ghGraphQlCommitAssociatedPullRequests}.
       */
      malformed: number;
      hasNextPage: boolean;
      endCursor: string | null;
    }
  | { ok: false; reason: string };

type CommitPullRequestNode = {
  number?: unknown;
  url?: unknown;
  state?: unknown;
  headRefOid?: unknown;
};

type CommitAssociatedPullRequestsResponse = {
  repository?: {
    object?: {
      associatedPullRequests?: {
        totalCount?: unknown;
        pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } | null;
        nodes?: unknown;
      } | null;
    } | null;
  } | null;
};

/**
 * ONE page of `Commit.associatedPullRequests` (PEN-6341 item 2, slice 4).
 *
 * Replaces `GET /repos/{repo}/commits/{sha}/pulls`. Both of the caller's
 * predicates become FIRST-CLASS FIELDS here -- `state` and `headRefOid` --
 * where the REST parse had to reach into `head.sha`.
 *
 * `totalCount` IS SELECTED AND IS LOAD-BEARING, and this is the one place the
 * migration is stricter than the REST reader it replaces. A GraphQL connection
 * counts rows the token cannot resolve and renders each as a `null` node, so
 * mapping `nodes[]` alone hands back a well-formed, confident, SHORTER list:
 * not an error, not an empty, not a 403, and invisible to every polarity guard
 * that keys on absence. Measured on `PullRequest.reviewRequests` during this
 * item's slice-4 semantics review -- 15 of 15 open PRs returned
 * `totalCount: 2` with exactly ONE node resolving. For THIS enumeration a
 * short list is the PEN-3818 bypass itself, so the shortfall is folded into
 * `malformed` and the parse refuses on it.
 *
 * Fails closed on every path. `object: null` -- an unknown oid, or a commit
 * this token cannot read -- is UNREADABLE, never "associated with no pull
 * requests".
 *
 * ⚠ `GitObjectID!` requires the FULL 40-hex sha; an abbreviation is rejected
 * by the server as a variable-coercion error where REST resolved it. Measured
 * live 2026-11-15. That lands on `graphql_errors`, i.e. fail-CLOSED, which is
 * the right side for this gate -- but it is a real narrowing, so callers must
 * pass the full head sha they already hold.
 */
export async function ghGraphQlCommitAssociatedPullRequests(input: {
  token: string;
  repoFullName: string;
  sha: string;
  first: number;
  cursor?: string | null;
  /**
   * RAW nodes this caller has already consumed from EARLIER pages of the same
   * connection -- every row the connection returned, not the subset the caller
   * kept. Load-bearing for the resolve-shortfall arm below, and `0` on the
   * first page.
   *
   * ⛔ A caller that passes its own FILTERED count under-states the offset,
   * which over-states what the next page owes and refuses it as short. The
   * arm fails closed, so that renders as a gate that never goes green rather
   * than as an error, and every fixture whose rows all survive the filter
   * agrees with the broken form.
   */
  alreadyRead?: number;
  signal?: AbortSignal;
}): Promise<GraphQlCommitPullRequestPage> {
  const [owner, name, ...rest] = input.repoFullName.split("/");
  if (!owner || !name || rest.length > 0) return { ok: false, reason: "repo_full_name_invalid" };

  const result = await ghGraphQlQuery<CommitAssociatedPullRequestsResponse>({
    token: input.token,
    query: COMMIT_ASSOCIATED_PULL_REQUESTS_QUERY,
    variables: {
      owner,
      name,
      oid: input.sha,
      first: input.first,
      cursor: input.cursor ?? null,
    },
    signal: input.signal,
  });
  if (!result.ok) return { ok: false, reason: result.reason };

  // A null `object` is NOT an empty association set: REST answered 404 for a
  // commit it could not see, and the caller mapped that onto unreadable.
  const commit = result.data.repository?.object;
  if (!commit || typeof commit !== "object") return { ok: false, reason: "commit_absent" };
  const connection = commit.associatedPullRequests;
  if (!connection || typeof connection !== "object") return { ok: false, reason: "commit_absent" };
  if (!Array.isArray(connection.nodes)) return { ok: false, reason: "payload_malformed" };

  const pullRequests: GraphQlCommitPullRequest[] = [];
  let malformed = 0;
  for (const node of connection.nodes) {
    if (!node || typeof node !== "object") {
      malformed += 1;
      continue;
    }
    const row = node as CommitPullRequestNode;
    if (typeof row.number !== "number" || !Number.isInteger(row.number)) {
      malformed += 1;
      continue;
    }
    pullRequests.push({
      number: row.number,
      url: typeof row.url === "string" ? row.url : null,
      state: typeof row.state === "string" ? row.state.toUpperCase() : null,
      headRefOid: typeof row.headRefOid === "string" ? row.headRefOid : null,
    });
  }

  // The resolve-shortfall arm.
  //
  // `totalCount` counts the WHOLE connection while `nodes` is one page, so the
  // comparison has to be against what THIS page should hold: the rows not yet
  // read, capped at the page size. `alreadyRead` is what makes that
  // computable -- the helper is single-page by design and cannot know it
  // otherwise, and leaving it out is not a smaller version of this check but a
  // different and broken one. Without it, page 2 of a 150-row connection
  // resolves its 50 remaining rows and is scored 50 short, so any head
  // associated with more than one page of pull requests could NEVER enumerate
  // and the gate withheld its green on every webhook for that head. It fails
  // CLOSED, so it was a liveness defect rather than a bypass -- which is
  // exactly why only a multi-page test finds it.
  const total = typeof connection.totalCount === "number" ? connection.totalCount : null;
  if (total !== null) {
    const remaining = Math.max(0, total - Math.max(0, input.alreadyRead ?? 0));
    const expectedOnThisPage = Math.min(remaining, input.first);
    const shortfall = expectedOnThisPage - (pullRequests.length + malformed);
    if (shortfall > 0) malformed += shortfall;
  }

  const hasNextPage = connection.pageInfo?.hasNextPage === true;
  const rawCursor: unknown = connection.pageInfo?.endCursor;
  const endCursor = typeof rawCursor === "string" && rawCursor.length > 0 ? rawCursor : null;
  return { ok: true, pullRequests, malformed, hasNextPage, endCursor };
}

const PULL_REQUEST_COMMITS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $first: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(first: $first, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          commit {
            oid
            author { email name }
            parents { totalCount }
          }
        }
      }
    }
  }
}`;

/**
 * Map a `ghGraphQlPullRequestCommits` failure onto the `pr_commits_*`
 * vocabulary the REST pager emitted.
 *
 * Deliberately NOT {@link graphQlListFailureReason}, which is the same shape
 * and a DIFFERENT mapping: that one spells a malformed payload
 * `<surface>_malformed`, where this reader spelled it
 * `pr_commits_unexpected_shape`. Folding the two would silently re-spell a
 * reason that is already in the foreign-commit notice's warn diagnostics.
 */
function graphQlPrCommitsFailureReason(reason: string): string {
  if (reason === "transport") return "pr_commits_fetch_failed";
  if (reason === "payload_malformed") return "pr_commits_unexpected_shape";
  return `pr_commits_${reason}`;
}

export type GraphQlPullRequestCommitPage =
  | {
      ok: true;
      commits: GitHubPullRequestCommit[];
      hasNextPage: boolean;
      endCursor: string | null;
    }
  | { ok: false; reason: string };

type PullRequestCommitNode = {
  commit?: {
    oid?: unknown;
    author?: { email?: unknown; name?: unknown } | null;
    parents?: { totalCount?: unknown } | null;
  } | null;
};

type PullRequestCommitsResponse = {
  repository?: {
    pullRequest?: {
      commits?: {
        pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } | null;
        nodes?: unknown;
      } | null;
    } | null;
  } | null;
};

/**
 * ONE page of `PullRequest.commits` (PEN-6341 item 2, slice 4).
 *
 * Replaces `GET /repos/{repo}/pulls/{n}/commits`. Every field the caller
 * decides on survives the move and two of them get BETTER defined:
 * `parents { totalCount }` IS `parents.length` without materialising the
 * parents, and `commit.author.email` is still the per-agent git identity
 * BLO-19528 needs rather than the shared App login.
 *
 * A node whose `commit` is unreadable is SKIPPED, exactly as the REST parse
 * skipped an entry with no `sha`, and NOTHING reports that to the caller --
 * it only shortens the list. That is deliberately NOT the stricter treatment
 * {@link ghGraphQlCommitAssociatedPullRequests} gives a shortfall, and the
 * asymmetry is a judgement about the two CONSUMERS rather than about the two
 * connections: there a short list is a merge-control bypass, here the only
 * consumer is the advisory foreign-commit notice, which already says in its
 * own words that a short listing is unproven rather than empty. Tightening it
 * would mean failing a notice closed over an unreadable commit, which trades
 * "missed one commit" for "missed all of them".
 */
export async function ghGraphQlPullRequestCommits(input: {
  token: string;
  repoFullName: string;
  prNumber: number;
  first: number;
  cursor?: string | null;
  signal?: AbortSignal;
}): Promise<GraphQlPullRequestCommitPage> {
  const [owner, name, ...rest] = input.repoFullName.split("/");
  if (!owner || !name || rest.length > 0) return { ok: false, reason: "repo_full_name_invalid" };

  const result = await ghGraphQlQuery<PullRequestCommitsResponse>({
    token: input.token,
    query: PULL_REQUEST_COMMITS_QUERY,
    variables: {
      owner,
      name,
      number: input.prNumber,
      first: input.first,
      cursor: input.cursor ?? null,
    },
    signal: input.signal,
  });
  if (!result.ok) return { ok: false, reason: result.reason };

  // `pullRequest: null` is REST's 404 for an absent PR or an unreadable repo;
  // the REST reader turned that into an error, never an empty commit list.
  const connection = result.data.repository?.pullRequest?.commits;
  if (!connection || typeof connection !== "object") return { ok: false, reason: "not_found" };
  if (!Array.isArray(connection.nodes)) return { ok: false, reason: "payload_malformed" };

  const commits: GitHubPullRequestCommit[] = [];
  for (const node of connection.nodes) {
    if (!node || typeof node !== "object") continue;
    const commit = (node as PullRequestCommitNode).commit;
    const oid = commit?.oid;
    if (typeof oid !== "string" || oid.length === 0) continue;
    const parents = commit?.parents?.totalCount;
    commits.push({
      sha: oid,
      authorEmail: typeof commit?.author?.email === "string" ? commit.author.email : null,
      authorName: typeof commit?.author?.name === "string" ? commit.author.name : null,
      parentCount: typeof parents === "number" && Number.isInteger(parents) ? parents : 0,
    });
  }

  const hasNextPage = connection.pageInfo?.hasNextPage === true;
  const rawCursor: unknown = connection.pageInfo?.endCursor;
  const endCursor = typeof rawCursor === "string" && rawCursor.length > 0 ? rawCursor : null;
  return { ok: true, commits, hasNextPage, endCursor };
}

/**
 * Map a `ghGraphQlPullRequestReviews` failure onto the `<surface>_*` vocabulary
 * the REST pager emitted, so the strings already recorded in tests and in the
 * evidence probe's diagnostics stay recognisable across the transport change.
 *
 * `transport` keeps the old `_fetch_failed` spelling: that was the REST
 * reader's catch-all for a thrown fetch and is the same condition.
 *
 * ONE DISTINCTION IS LOST AND IS NOT WORTH FAKING, exactly as
 * `graphQlGateFailureReason` records for the gate reader: the REST pager told a
 * rate-limited 403 (`reviews_rate_limited`) from any other 403 by reading the
 * response headers, and `ghGraphQlQuery` does not hand back the `Response`. A
 * rate limit now records `reviews_http_403`. No consumer matches on either
 * string -- `githubHasReviewerEvidenceForPr`'s callers fail closed on ANY
 * `{error}` and the reason is carried for telemetry -- so this costs
 * legibility, not behaviour.
 */
function graphQlReviewsFailureReason(surface: string, reason: string): string {
  if (reason === "transport") return `${surface}_fetch_failed`;
  return `${surface}_${reason}`;
}

/**
 * PEN-6341 item 2: the GraphQL replacement for `githubGetPullRequestGate`'s
 * `GET /repos/{o}/{r}/pulls/{n}`.
 *
 * ## Why `issueOrPullRequest` and not `pullRequest`
 *
 * `pullRequest(number:)` reproduces the REST ambiguity EXACTLY -- `null` plus a
 * NOT_FOUND error both for a number that does not exist and for a number that is
 * an ISSUE, with identical messages modulo the number -- so a reader that asked
 * for it would lose the disambiguation SILENTLY. `issueOrPullRequest` answers
 * both cases apart on a server-stamped `__typename`, in ONE call, which is
 * strictly better than the REST form: that needed a second `GET /repos/{o}/{r}`
 * probe and inferred the answer from two statuses. Verified first-party
 * 2026-11-13 -- a real issue number answers `__typename: "Issue"`, a real pull
 * request `"PullRequest"`, an absent number `null` + NOT_FOUND.
 *
 * ## What the caller must still do
 *
 * `null` + NOT_FOUND arrives through `ghGraphQlQuery` as `graphql_errors` --
 * the same REASON a FORBIDDEN field, a `RATE_LIMITED` read or a query timeout
 * produces, because that helper folds every `errors` entry into one. The caller
 * separates them on `errorTypes`, which the failure arm carries alongside the
 * reason, and hands ONLY an all-`NOT_FOUND` set to the repo probe. Even then the
 * branch stays ambiguous between an absent number and an invisible repository,
 * which is exactly what the probe is for. The `Issue` answer is the one resolved
 * here outright, and it is the likeliest way the gate's `notFound` fires in
 * practice: an agent files a card with the issue number it has to hand.
 *
 * ## `databaseId` lives on the concrete types
 *
 * `mergedBy` is an `Actor`, which carries `login` but NOT `databaseId`, so the
 * numeric id REST reports as `merged_by.id` is reachable only through inline
 * fragments. A merger of some other actor type simply reads `id: null`, which
 * the merger reader already treats as an ordinary partial actor.
 */
const PULL_REQUEST_GATE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) {
      __typename
      ... on PullRequest {
        state
        merged
        closedAt
        mergedBy {
          __typename
          login
          ... on User { databaseId }
          ... on Bot { databaseId }
          ... on Organization { databaseId }
          ... on Mannequin { databaseId }
        }
      }
    }
  }
}`;

export type GraphQlPullRequestGateNode = {
  __typename?: string | null;
  state?: string | null;
  merged?: boolean | null;
  closedAt?: string | null;
  mergedBy?: unknown;
};

type PullRequestGateNodeResponse = {
  repository?: { issueOrPullRequest?: GraphQlPullRequestGateNode | null } | null;
};

export async function ghGraphQlPullRequestGateNode(input: {
  token: string;
  repoFullName: string;
  prNumber: number;
  signal?: AbortSignal;
}): Promise<GhGraphQlResult<GraphQlPullRequestGateNode>> {
  const [owner, name, ...rest] = input.repoFullName.split("/");
  if (!owner || !name || rest.length > 0) {
    return { ok: false, reason: "repo_full_name_invalid" };
  }
  const result = await ghGraphQlQuery<PullRequestGateNodeResponse>({
    token: input.token,
    query: PULL_REQUEST_GATE_QUERY,
    variables: { owner, name, number: input.prNumber },
    signal: input.signal,
  });
  if (!result.ok) return result;
  const node = result.data.repository?.issueOrPullRequest;
  // Reaching here with no node and no `errors` entry is not an expected GitHub
  // answer, but it must not read as "this is not a pull request": that verdict
  // sets `notFound`, and `notFound` is the one result that reaches a file-time
  // refusal. Reported as the ambiguous reason so the caller probes the repo.
  if (!node || typeof node !== "object") return { ok: false, reason: "pull_request_absent" };
  return { ok: true, data: node };
}

/**
 * PEN-6341: the check-run states that are NOT terminal.
 *
 * `CheckRunState` -- the enum `checkRunCountsByState` is keyed on -- MERGES
 * REST's `status` and `conclusion` into one value: an incomplete run reports
 * its status, a completed one reports its conclusion. So the terminal side is
 * "every conclusion GitHub has or will ever define" and grows without notice,
 * while the non-terminal side is small and stable. Enumerating the SMALL side
 * and sending everything unrecognised to `unknown` is what stops a state
 * nobody has seen yet from being scored `settled` -- see the polarity note on
 * the function below for why that direction is the load-bearing one.
 *
 * `REQUESTED` is in `CheckStatusState` but not in today's `CheckRunState`. It
 * is listed anyway: the REST implementation this replaced tested
 * `status !== "completed"`, which made `requested` non-terminal, so if GitHub
 * ever surfaces it here parity holds instead of falling to the default branch.
 */
const NON_TERMINAL_CHECK_RUN_STATES: ReadonlySet<string> = new Set([
  "QUEUED",
  "IN_PROGRESS",
  "WAITING",
  "PENDING",
  "REQUESTED",
]);

/** Every other `CheckRunState` value as of 2026-11-09, enumerated so that a NEW one is not silently terminal. */
const TERMINAL_CHECK_RUN_STATES: ReadonlySet<string> = new Set([
  "ACTION_REQUIRED",
  "CANCELLED",
  "COMPLETED",
  "FAILURE",
  "NEUTRAL",
  "SKIPPED",
  "STALE",
  "STARTUP_FAILURE",
  "SUCCESS",
  "TIMED_OUT",
]);

/**
 * `contexts(first: 1)` bounds a page of nodes we never read: `checkRunCount`
 * and `checkRunCountsByState` are CONNECTION-level fields, so they describe
 * every check-run on the head regardless of the page size. That is what
 * removes the pagination the REST form needed, not a larger page.
 *
 * `statusContextCount` is deliberately not read. The REST route this replaces
 * was `commits/:sha/check-runs`, which does not report commit statuses, and
 * the rollup merges both node types into one connection -- counting statuses
 * here would quietly widen what "every check" means.
 */
const HEAD_CHECKS_SETTLEMENT_QUERY = `query($owner: String!, $name: String!, $sha: GitObjectID!) {
  repository(owner: $owner, name: $name) {
    object(oid: $sha) {
      ... on Commit {
        statusCheckRollup {
          contexts(first: 1) {
            checkRunCount
            checkRunCountsByState { state count }
          }
        }
      }
    }
  }
}`;

type HeadChecksSettlementResponse = {
  repository?: {
    object?: {
      statusCheckRollup?: {
        contexts?: {
          checkRunCount?: number | null;
          checkRunCountsByState?: Array<{ state?: string | null; count?: number | null } | null> | null;
        } | null;
      } | null;
    } | null;
  } | null;
};

/**
 * PEN-6341: answered from the GraphQL `statusCheckRollup` instead of paging
 * `repos/:o/:r/commits/:ref/check-runs`.
 *
 * This read measured 36.4/min -- 16-18% of the REST `core` shard that
 * exhausts mid-window -- and it is the single biggest line the server
 * controls. The REST form paged up to 5 x 100; this is ONE request on the
 * separate, near-idle `graphql` bucket, and it does not page at all.
 *
 * ## Polarity: only `pending` suppresses
 *
 * The caller does `ciHeadPending = settlement === "pending"`, so `settled` and
 * `unknown` are the SAME action -- wake -- and `pending` is the only answer
 * that holds a wake back. That makes `unknown` the cheap, safe answer (a
 * duplicate run) and a WRONG `pending` the expensive one (the assignee is
 * never woken at all). Every failure, every unrecognised state and every
 * internally-inconsistent payload therefore lands on `unknown`. Nothing here
 * may reach `settled` or `pending` from a read that did not positively
 * establish it.
 *
 * ## What changed, and what deliberately did not
 *
 * - A head with no check-runs still answers `unknown`, as the REST form did
 *   for an empty first page: zero checks cannot establish that CI finished.
 * - The REST form answered `unknown` for a head carrying 500+ all-complete
 *   check-runs, because that exhausted its page budget. That cap is gone, so
 *   such a head now answers `settled`. The caller treats the two identically,
 *   so this changes no behaviour -- it only stops spending five requests to
 *   say "I could not tell".
 * - The rollup reports the LATEST run per check; the REST call passed
 *   `filter=latest`, which dedupes per check SUITE and can still return
 *   several attempts of one check. Where they differ, the rollup ignores a
 *   superseded attempt that REST would still have counted, which is the
 *   reading a merge gate wants -- an older attempt displaced by a newer
 *   complete one is not something to wait on.
 */
export async function githubHeadChecksSettlement(input: {
  repoFullName: string;
  headSha: string;
}): Promise<HeadChecksSettlement> {
  const tokenResult = await getInstallationTokenResult();
  if (!tokenResult.ok) return "unknown";
  const [owner, name, ...rest] = input.repoFullName.split("/");
  if (!owner || !name || rest.length > 0) return "unknown";

  const result = await ghGraphQlQuery<HeadChecksSettlementResponse>({
    token: tokenResult.token,
    query: HEAD_CHECKS_SETTLEMENT_QUERY,
    variables: { owner, name, sha: input.headSha },
  });
  if (!result.ok) return "unknown";

  const contexts = result.data.repository?.object?.statusCheckRollup?.contexts;
  const total = contexts?.checkRunCount;
  const counts = contexts?.checkRunCountsByState;
  if (typeof total !== "number" || !Array.isArray(counts) || total <= 0) return "unknown";

  let counted = 0;
  let pending = false;
  for (const entry of counts) {
    const count = entry?.count;
    // The breakdown lists every state including the zeroes; only the non-zero
    // ones say anything, and a malformed one is left uncounted so that the
    // reconciliation below catches it.
    if (typeof count !== "number" || count <= 0) continue;
    const state = entry?.state;
    if (typeof state !== "string") return "unknown";
    counted += count;
    if (NON_TERMINAL_CHECK_RUN_STATES.has(state)) pending = true;
    else if (!TERMINAL_CHECK_RUN_STATES.has(state)) return "unknown";
  }
  // The per-state counts must account for every run the SAME response says
  // exists. A short sum means we are reading a partial breakdown, and an
  // unseen run could be the incomplete one -- which would read as `settled`.
  if (counted !== total) return "unknown";
  return pending ? "pending" : "settled";
}
