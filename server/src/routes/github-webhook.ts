/**
 * GitHub webhook receiver — drives paperclip issue wakes from GitHub
 * events so a long-running CI cycle, PR review, PR comment, or PR/branch event
 * doesn't sit silently while the agent that owns the linked issue
 * waits for its next 5-min heartbeat-timer tick.
 *
 * 2026-05-06 BLO-3182 RCA:
 *   - The user explicitly called out "issues should respond to linear
 *     comments or github hooks. particularly CI job completion since
 *     that takes a long time" -- a build that takes 8 minutes followed
 *     by a 5-minute heartbeat tick means a 13-minute round-trip just
 *     to react to a CI failure.
 *   - Production agents run on `claude_k8s` / `opencode_k8s`; the wake
 *     plumbing here calls `heartbeatService(db).wakeup(...)` which is
 *     adapter-agnostic.
 *
 * Issue identification: GitHub events don't carry paperclip issue
 * IDs. We extract the paperclip identifier (e.g. `BLO-3182`) from the
 * PR's head_branch (`fix/BLO-3182-foo`), title, or body. The match
 * against `issues.identifier` is exact.
 *
 * HMAC verification uses GitHub's `x-hub-signature-256` header
 * (`sha256=<hex>`) with timing-safe compare against
 * `GITHUB_WEBHOOK_SECRET`. Rejects all events when the secret isn't
 * configured -- safer to refuse silently than to accept unsigned
 * requests masquerading as GitHub.
 */
import { Router, type Request, type Response } from "express";
import crypto from "node:crypto";
import {
  type Db,
  type DbTransaction,
  POSTGRES_POOL_MAX,
  agents,
  agentWakeupRequests,
  companies,
  heartbeatRuns,
  issueComments,
  issueWorkProducts,
  issues,
} from "@paperclipai/db";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { heartbeatService, type HeartbeatServiceOptions } from "../services/heartbeat.js";
import {
  evaluateAgentInvokability,
  type AgentOrgRow,
} from "../services/agent-invokability.js";
import { issueService } from "../services/issues.js";
import {
  GITHUB_DEPENDABOT_ALERT_ORIGIN_KIND,
  GITHUB_DEPENDABOT_WEBHOOK_DIAGNOSTIC_ORIGIN_KIND,
  findOpenDependabotAlertIssue,
  findTerminalDependabotAlertIssues,
  recordDependabotWebhookDiagnostic,
  resolveDependabotIssueAssigneeId,
} from "../services/dependabot-alert-issues.js";
import { loadConfig } from "../config.js";
import { logger } from "../middleware/logger.js";
import { HttpError } from "../errors.js";
import { redactSensitiveText } from "../redaction.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import {
  extractBranchIdentifiers,
  extractPaperclipIdentifiers,
  resolveOwningPaperclipIdentifiers,
  type OwningIdentifierResolution,
} from "../services/paperclip-identifiers.js";
import {
  githubFetchPrHeadSha,
  githubHeadChecksSettlement,
  githubListPullRequestCommits,
  githubListOpenPullRequestsByBase,
  githubResolveBranchState,
  githubResolveMergeHistoryShape,
  githubResolveMergedPullRequestForHeadRef,
  githubReviewerIdentityMatches,
  githubListIssueCommentBodies,
  githubPostIssueComment,
  githubDismissStaleReviewerApprovals,
  type MergeHistoryShape,
} from "../services/github-app-auth.js";
import { GITHUB_REQUEST_TIMEOUT_MS } from "../services/github-fetch.js";
import {
  buildForeignCommitNoticeBody,
  foreignCommitNoticeIdempotencyKey,
  selectForeignCommits,
} from "../services/foreign-commit-notice.js";
import {
  allyReviewAlreadyAttestsHead,
  type ListPrReviewsForAttestation,
} from "../services/pr-review-head-attestation.js";
import {
  classifyPrReviewActionability,
  extractAllyReviewedHeadSha,
  extractAllyPriorFindingDispositions,
  hasActionablePrReviewFeedback,
  hasAllyConsolidatedReviewHeading,
  type PrReviewActionabilityDecision,
  type PrReviewNonActionableReason,
} from "../services/ally-review-detection.js";
import { runPrCommentReviewGateCheck } from "../services/pr-comment-review-gate.js";
import { enqueueGithubCommitStatusDelivery } from "../services/github-status-delivery-outbox.js";
import { recoveryService } from "../services/recovery/service.js";
import {
  GITHUB_SUPPRESSION_CAUSE_REVIEWER_LOCK_CONTENDED,
  recordGithubReviewRequestDelivery,
  recordGithubReviewRequestSuppressed,
  recordGithubReviewPosted,
  recordGithubWebhookDelivery,
  recordGithubWorkflowRunConclusion,
  type GithubReviewSurface,
} from "../services/metrics.js";
import {
  recordMergedPullRequest,
  enrichAuthoredLocForRow,
  type RecordMergedPullRequestInput,
} from "../services/issue-pull-requests.js";
import { getAgentOrgChainHealth, type AgentEligibilityAgent } from "@paperclipai/shared";
import { workProductService } from "../services/work-products.js";
import {
  buildPullRequestWorkProductFields,
  PULL_REQUEST_WORK_PRODUCT_METADATA_SOURCE,
  PULL_REQUEST_WORK_PRODUCT_SOURCE_TRUST_ACTOR_ID,
  pullRequestExternalId,
} from "../services/pull-request-work-products.js";
import { matchesTaskKey, normalizePrReviewRepoFullName } from "../services/pr-review-duplicate-issue-guard.js";
import { withPrIssueBackLinkLock } from "../services/pr-issue-backlink-lock.js";
import {
  activateGithubReviewGateDelivery,
  enqueueGithubReviewGateDelivery,
  type GithubReviewGateAuthorityConfig,
} from "../services/github-review-gate-authority.js";
import { isDeliberateParkActive } from "../services/issue-park-expiry.js";

type PrReviewerSelectionDb = Pick<Db | DbTransaction, "select">;

// Keep lock contention well below GitHub's webhook timeout. If this bounded
// serialization layer times out, return a retryable error rather than dispatch
// outside the lock and violate the issue-create duplicate guard. The winner
// holds one pooled connection while heartbeat commits through another;
// createDb's default pool satisfies the required minimum of two.
const PR_REVIEWER_TASK_LOCK_TIMEOUT_MS = 2_000;
const PR_REVIEWER_TASK_LOCK_RETRY_MS = 25;
const ACTIVE_PR_REVIEWER_RUN_STATUSES = ["queued", "running", "scheduled_retry"] as const;

class PrReviewerTaskLockTimeoutError extends Error {
  constructor() {
    super("timed out acquiring PR reviewer task assignment lock");
    this.name = "PrReviewerTaskLockTimeoutError";
  }
}

class PrReviewerTaskLockContentionError extends HttpError {
  constructor() {
    super(503, "PR reviewer dispatch is contended; retry this webhook delivery", {
      code: "pr_reviewer_dispatch_contended",
    });
    this.name = "PrReviewerTaskLockContentionError";
  }
}

export interface GithubWebhookConfig {
  /**
   * Shared secret configured on the GitHub webhook. When null/empty,
   * the route 503s every request -- production must always set this.
   * Test fixtures that exercise the route in isolation supply a
   * known value and craft signed payloads.
   */
  webhookSecret: string | null;
  pluginWorkerManager?: PluginWorkerManager;
  /**
   * Agent IDs that receive additional wakes on PR-shaped events. New reviews
   * are assigned to the least-loaded invokable reviewer. The singular option is
   * retained for callers that have not migrated to the pool configuration.
   *
   * Review-driving events are
   * (`pull_request.opened`, `pull_request.reopened`,
   * `pull_request.ready_for_review`, `pull_request_review.submitted`). Drives automated PR review. The
   * reviewer wake fires independently of the issue-assignee wake and
   * does NOT require the PR branch/title/body to reference a paperclip
   * identifier. When null, only the legacy issue-assignee wake fires.
   */
  prReviewerAgentIds?: readonly string[] | null;
  prReviewerAgentId?: string | null;
  /**
   * GitHub login for the automated PR reviewer bot. Used to recognize
   * comment-mode review output, which arrives as issue_comment.created rather
   * than pull_request_review.submitted.
   */
  prReviewerBotLogin?: string | null;
  /**
   * Resolve the current PR head for issue-comment review events. GitHub's
   * `issue_comment` payload omits `pull_request.head.sha`, but reviewer
   * evidence is valid only for the exact head that was reviewed. Production
   * uses the GitHub App lookup; route tests can provide a deterministic seam.
   */
  resolvePrReviewHeadSha?: typeof githubFetchPrHeadSha;
  /**
   * BLO-46732 seam: is every check-run on a head terminal? Gates the
   * CI-completion author wake to one per (issue, head). Production asks GitHub.
   */
  resolveCiHeadSettlement?: typeof githubHeadChecksSettlement;
  /** Test seam for the delivery bulkhead (BLO-47034); production derives it from the pool. */
  maxConcurrentDeliveries?: number;
  /**
   * Size of the pool behind `db` (BLO-47034). The webhook bounds derive from
   * it, so a dedicated, smaller pool shrinks them with it. Defaults to
   * POSTGRES_POOL_MAX, i.e. `db` is the shared process pool.
   */
  poolMax?: number;
  /** True when `db` is the API tier's dedicated webhook pool, shared with nothing else. */
  dedicatedPool?: boolean;
  /**
   * Optional seam for the head-attestation idempotency check (BLO-32198).
   * Production lists reviews through the GitHub App; route tests supply a
   * deterministic list so the suppression path is verified without network.
   */
  listPrReviewsForAttestation?: ListPrReviewsForAttestation;
  /**
   * Optional seam for the comment-review status gate. Production uses the
   * service implementation; route tests supply a local recorder so webhook
   * behavior is verified without contacting GitHub.
   */
  runPrCommentReviewGateCheck?: typeof runPrCommentReviewGateCheck;
  dismissStaleReviewerApprovals?: typeof githubDismissStaleReviewerApprovals;
  /**
   * Lists a PR's commits with their git-author identity, for the foreign-commit
   * notice (BLO-19528). Production uses the GitHub App lookup; route tests
   * supply a deterministic seam so the notice is verified without contacting
   * GitHub. When unset and App creds are absent, the notice self-gates off.
   */
  listPullRequestCommits?: typeof githubListPullRequestCommits;
  /**
   * Gate for the foreign-commit notice (BLO-19528). Defaults to enabled.
   */
  notifyForeignCommits?: boolean;
  /**
   * Absolute public origin of this Paperclip deployment (PAPERCLIP_PUBLIC_URL),
   * used to build the absolute issue URL posted back onto PRs (BLO-13353). When
   * null, the PR→issue back-link is skipped (no absolute URL can be formed).
   */
  publicBaseUrl?: string | null;
  /**
   * Gate for the PR→issue back-link comment (BLO-13353). Defaults to enabled;
   * set false to disable. Self-gates off anyway when publicBaseUrl is unset or
   * GitHub App creds are absent.
   */
  postIssueBackLink?: boolean;
  /**
   * Number of actionable self-review reopen cycles on a single PR before the
   * webhook escalates up the chain of command instead of re-waking the author
   * (BLO-13353 (b)). Defaults to 3.
   */
  selfReviewEscalationThreshold?: number;
  /**
   * Agent ID that receives a wake for new/reintroduced/reopened Dependabot
   * alerts (`dependabot_alert` events) at or above `dependabotMinSeverity`.
   * The designated remediation agent bumps the dependency (or shepherds the
   * Dependabot PR) and shepherds the fix through CI. When null, dependabot
   * events are acked and ignored.
   */
  dependabotAgentId?: string | null;
  /**
   * Severity floor for dependabot wakes (GitHub severity scale). Alerts
   * below the floor are acked without a wake. Defaults to "high" so a batch
   * advisory drop of moderate/low findings doesn't fan out into dozens of
   * agent runs.
   */
  dependabotMinSeverity?: "low" | "medium" | "high" | "critical";
  /**
   * Optional signed-webhook authority for an App-owned required review status.
   * The route durably records revocation intent before processing the existing
   * webhook effects, so cancelling a workflow cannot preserve authorization.
   */
  reviewGateAuthority?: GithubReviewGateAuthorityConfig | null;
  /**
   * Dispatch ownership and test overrides for heartbeat wakes. Split-tier
   * production forwards its node role so API handlers enqueue for the worker.
   */
  heartbeatOptions?: Pick<
    HeartbeatServiceOptions,
    "paperclipNodeRole" | "penstockAvailabilityGate" | "skipQueuedRunDispatch"
  >;
}

// Identifier extraction (`extractPaperclipIdentifiers`) lives in
// ../services/paperclip-identifiers.js so the forward-capture webhook and the
// PR↔issue linkage/backfill service share one author-agnostic extractor.

// GitHub event names that should drive a wake. Anything not in this
// set is acked with 200 + "ignored" so retries don't pile up.
const WAKE_DRIVING_EVENTS = new Set([
  "check_run",
  "check_suite",
  "dependabot_alert",
  "issue_comment",
  "workflow_run",
  "pull_request_review",
  "pull_request",
]);

// Operators use this as a Paperclip-level reviewer alias in GitHub PR
// comments. It is intentionally parsed from the comment body instead of
// relying on GitHub account mention resolution; there may not be a real
// GitHub user named "ally".
const PR_REVIEWER_COMMENT_MENTION_PATTERN =
  /(^|[^\w])@(?:ally|allyblockcast|blockcast-ci-packages)(?![-\w])/i;

function hasPrReviewerRequestMention(body: string | null | undefined): boolean {
  return typeof body === "string" && PR_REVIEWER_COMMENT_MENTION_PATTERN.test(body);
}

// A DELIBERATE request addresses the reviewer by the bare `@ally` alias — the
// form the agent instructions tell agents to write. The pattern above also
// matches `@allyblockcast[bot]`, which is how the commitperclip template gate
// greets the bot account ("Hey @allyblockcast[bot]! Before this PR can be
// reviewed...") — the very body that drove the #583 loop. Those are correct
// suppressions, not lost handoffs, and they repeat: a sweep on 2026-07-31
// found 7 on Blockcast/paperclip#812 and 3 on #820. Reporting them would bury
// the real signal, so the drop report (BLO-18273) keys on the bare alias only.
//
// `(?![-\w])` is what excludes the longer login: for `@allyblockcast[bot]` the
// character after `@ally` is `b`, a word char, so this cannot match — whereas
// the pattern above backtracks to its `allyblockcast` alternative and does.
const PR_REVIEWER_BARE_ALIAS_MENTION_PATTERN = /(^|[^\w])@ally(?![-\w])/i;

function hasPrReviewerBareAliasMention(body: string | null | undefined): boolean {
  return typeof body === "string" && PR_REVIEWER_BARE_ALIAS_MENTION_PATTERN.test(body);
}

const DEFAULT_PR_REVIEWER_BOT_LOGIN = "allyblockcast[bot]";

function normalizeGithubLogin(login: string): string {
  return login
    .trim()
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/^app\//, "")
    .replace(/\[bot\]$/, "")
    .trim();
}

function isConfiguredPrReviewerAuthor(
  login: string | null | undefined,
  configuredLogin: string | null | undefined,
): boolean {
  if (!login) return false;
  const normalizedLogin = normalizeGithubLogin(login);
  if (!normalizedLogin) return false;
  const configured = normalizeGithubLogin(configuredLogin || DEFAULT_PR_REVIEWER_BOT_LOGIN);
  if (configured && normalizedLogin === configured) return true;
  return normalizedLogin === "ally" || normalizedLogin === "allyblockcast" || normalizedLogin === "blockcast-ci-packages";
}

// Explicit "a Paperclip agent is asking for review" marker (BLO-18865).
//
// Agents post PR comments through the Paperclip GitHub App, so their comment
// author login IS the reviewer bot's own login (allyblockcast[bot]).
// Author login therefore cannot separate "agent requesting a review" from
// "the reviewer bot's own output", and the author-scoped guard below dropped
// every agent-issued @ally request — leaving agents with no comment-based and
// no push-based way to get a re-review (observed on Blockcast/paperclip#814:
// two pushes and two @ally comments produced nothing over 2h19m).
//
// The marker restores that path. Two properties keep the #583 self-refire
// loop dead, and both matter — do not relax either without re-reading the
// guard comment at the reviewerRequest assignment:
//
//   1. ANCHORED TO LITERAL BYTE 0 of the body — not "the first non-whitespace
//      character". The loop in #583 was driven by bot-authored bodies that
//      mention the alias *somewhere* — a salutation, or the bot's own reply
//      quoting the alias as an example. A marker Ally merely quotes back while
//      explaining a request it is answering lands mid-body, so it cannot
//      re-arm the trigger.
//
//      Allowing leading whitespace would reopen exactly that hole: four spaces
//      at the start of a Markdown body is an indented CODE BLOCK, i.e. the
//      canonical way a reviewer renders "here is the marker you should use".
//      `    <!-- paperclip:review-request -->\n    @ally review` is a quoted
//      example, but with `^\s*` it satisfies both this pattern and the alias
//      mention, and each such comment carries a fresh comment-scoped
//      idempotency key — a self-refire loop with no dedup backstop. So: no
//      `\s*` prefix, ever. A real requester controls its own body and can put
//      the marker first.
//   2. NEVER on Ally's own review output. A body whose consolidated-review
//      header stands on its own line is not a request regardless of any marker,
//      so Ally echoing the marker into its own review verdict still enqueues
//      nothing. See hasAllyConsolidatedReviewHeading for why this is matched
//      on the heading shape rather than anywhere in the body.
//
// Trailing attributes are allowed (e.g. `<!-- paperclip:review-request
// agent=cto -->`) so the marker can carry provenance without a parser change.
// The token must be followed by whitespace or the closing `-->` so that a
// longer lookalike token (`paperclip:review-request-something`) is not a match.
const PR_REVIEWER_AGENT_REQUEST_MARKER_PATTERN =
  /^<!--[ \t]*paperclip:review-request(?:[ \t][^>]*)?[ \t]*-->/i;

function hasPrReviewerAgentRequestMarker(body: string | null | undefined): boolean {
  return typeof body === "string" && PR_REVIEWER_AGENT_REQUEST_MARKER_PATTERN.test(body);
}

// BLO-32381: onprem-k8s's review gate has a recovery path for
// `review/ally-complete` sitting `pending` with no Ally review. Its terminal
// state -- after one automatic re-request has already failed to produce a
// review -- posts a PR comment saying, verbatim, "This will NOT retry again on
// its own", and it NAMES the owning Paperclip issue it resolved from the PR
// body. Nothing in Paperclip watched that surface, so the one signal that means
// "automation has given up, a human/agent must look" landed where no assignee
// could see it. Measured on onprem-k8s#2949: escalated 10:04:41Z, picked up
// 17:54Z by an unrelated wake -- 7h50m merge-gated, and only found because that
// run happened to read commit STATUSES rather than check-runs (all 31
// check-runs were green, so the PR looked clean on the surface everyone reads).
//
// Two markers are matched, both anchored to literal byte 0, and matching BOTH
// is deliberate:
//
//   1. `<!-- paperclip:review-gate-escalation head=<sha> -->` — the explicit
//      routing marker the gate adds in onprem-k8s#3229, carrying the head as a
//      named attribute.
//   2. `<!-- review-gate:stale-escalation:<sha> -->` — what the gate has ALREADY
//      emitted at byte 0 for every escalation to date (verified against the live
//      comments on onprem-k8s#2949 and #3133).
//
// (2) is what makes this fix stand on its own. #3229 needs a human review
// approval on onprem-k8s, and that gate is ~100 days deep; keying only on (1)
// would mean the escalation stays unrouted until it clears. The head SHA is
// already in (2), so the consumer needs nothing #3229 adds. When #3229 does
// land, (1) matches first and the behaviour is identical -- PROVIDED it emits a
// full 40-hex head, which is why both patterns below require exactly that.
//
// `stale-escalation` ONLY — never `stale-retry`. The retry is state 2, where the
// gate is still handling the stall itself and has a re-request outstanding;
// waking the assignee for it would page them for a stall that resolves on its
// own 29 times out of 30 (measured over the 30 most recent retries in that
// repo). Routing the retry would also re-create the unbounded retry loop the 2h
// escalation threshold exists to bound.
//
// Anchoring is load-bearing for the same reason it is on the review-request
// marker above: a body that merely QUOTES a marker while discussing one (this
// repo's own PRs and issue comments do exactly that) must not be read as an
// escalation. No `\s*` prefix, ever -- leading whitespace in Markdown is an
// indented code block, i.e. the canonical way to render "here is the marker".
//
// Both patterns require a FULL 40-hex head, and that symmetry is load-bearing
// rather than tidiness. The captured string is the dedup key
// (buildReviewGateEscalationExternalKey) and the wake idempotency suffix, so two
// spellings of the same head are two identities: a producer emitting both
// markers during the #3229 migration with an abbreviated `head=` would route the
// same escalation twice -- one comment and one wake per spelling -- which is
// exactly the AC2 property this consumer exists to hold. The gate's own PROSE
// renders abbreviated heads (`dcbcb6ca`), so an abbreviated marker is a
// plausible producer bug, not a hypothetical one. Requiring {40} makes that bug
// fail closed, and `escalation marker matched but head unreadable` below makes
// the closure visible instead of silent.
const REVIEW_GATE_ESCALATION_MARKER_PATTERN =
  /^<!--[ \t]*paperclip:review-gate-escalation(?:[ \t][^>]*)?[ \t]*-->/i;
const REVIEW_GATE_ESCALATION_MARKER_HEAD_PATTERN = /[ \t]head=([0-9a-f]{40})(?![0-9a-z])/i;
const REVIEW_GATE_LEGACY_ESCALATION_MARKER_PATTERN =
  /^<!--[ \t]*review-gate:stale-escalation:([0-9a-f]{40})[ \t]*-->/i;

// The sole live producer of a review-gate escalation comment.
//
// `sweep-stale-pending` posts through the workflow's own `GITHUB_TOKEN`, so the
// comment author is `github-actions[bot]` -- verified against the live
// escalations on onprem-k8s#2949 and #3133. This is an ALLOWLIST, not a
// heuristic: see isReviewGateEscalationProducer for why the reviewer-bot
// identity is deliberately NOT on it.
const REVIEW_GATE_ESCALATION_PRODUCER_LOGIN = "github-actions[bot]";

// Returns the escalated head SHA (lowercased) when `body` is a review-gate
// escalation comment, else null. The head is REQUIRED, not decorative: the
// dedup record for "this escalation has been routed" is keyed on
// (repo, pull, head), so an escalation whose head cannot be read is not
// idempotent and is deliberately not routed rather than routed unsafely.
function readReviewGateEscalationHeadSha(body: string | null | undefined): string | null {
  if (typeof body !== "string") return null;
  const routing = REVIEW_GATE_ESCALATION_MARKER_PATTERN.exec(body);
  if (routing) {
    const head = REVIEW_GATE_ESCALATION_MARKER_HEAD_PATTERN.exec(routing[0]);
    return head ? head[1].toLowerCase() : null;
  }
  const legacy = REVIEW_GATE_LEGACY_ESCALATION_MARKER_PATTERN.exec(body);
  return legacy ? legacy[1].toLowerCase() : null;
}

// Author guard for the escalation marker.
//
// Without this, the escalation classifier is the only one in the issue_comment
// branch keyed on body alone -- `reviewerRequest` gates on
// isConfiguredPrReviewerAuthor and `reviewFeedback` on
// isActionablePrReviewComment(body, login, ...). A body-only predicate turns
// "can comment on this PR" into "can mint a system comment on the owning
// Paperclip issue plus an author wake", i.e. a full agent run. Per-head
// idempotency does not bound it either: the head is taken verbatim from the
// marker, so N fabricated SHAs are N distinct keys, N comments and N wakes.
//
// Two decisions worth stating, because both are the narrow choice:
//
//   * `type === "Bot"` is required but NOT sufficient. GitHub sets `type`, so a
//     human account cannot spoof it -- but every App installed on the repo gets
//     it, which is a larger trust set than the one producer here.
//   * the reviewer-bot identity (`allyblockcast[bot]`) is deliberately NOT
//     allowlisted, even though the fleet drives it and it is the credential the
//     gate would most plausibly move to. Agents post PR comments through that
//     App and they quote this marker while discussing it -- this repo's own
//     review threads do exactly that. Anchoring stops a mid-body quote, but a
//     paste that happens to lead with the marker would route. Agents already
//     hold direct Paperclip write access, so allowlisting the App adds no
//     capability they lack while adding a live accidental-trigger path.
//
// If the gate's credential ever changes, this fails CLOSED -- and the
// `author not allowlisted` warning at the call site is what keeps that
// closure visible rather than silent, which is the whole point of BLO-32381.
function isReviewGateEscalationProducer(
  login: string | null | undefined,
  userType: string | null | undefined,
): boolean {
  if (typeof userType !== "string" || userType.toLowerCase() !== "bot") return false;
  if (!login) return false;
  const normalized = normalizeGithubLogin(login);
  if (!normalized) return false;
  return normalized === normalizeGithubLogin(REVIEW_GATE_ESCALATION_PRODUCER_LOGIN);
}

// BLO-23395: posted by .github/workflows/merge-queue-eviction-detector.yml
// (scripts/merge-queue-eviction-detector.mjs) via the default GITHUB_TOKEN
// whenever a PR is removed from the merge queue without being merged. Gated
// on the exact github-actions[bot] login below (not just the marker) so an
// arbitrary commenter cannot spoof a merge-queue-eviction wake.
//
// Anchored at literal byte 0, for the reason stated at length on
// REVIEW_GATE_ESCALATION_MARKER_PATTERN above: leading whitespace in Markdown
// is an indented code block, i.e. the canonical way to render "here is the
// marker" while merely DISCUSSING it. The previous `trimStart()` spelling read
// such a quote as a real eviction. The author guard bounds the blast radius to
// github-actions[bot], but that identity posts many unrelated comments in this
// repo, so the tolerance bought nothing and cost a spoofing shape.
const MERGE_QUEUE_EVICTION_MARKER = "<!-- paperclip:merge-queue-eviction -->";
const MERGE_QUEUE_EVICTION_BOT_LOGIN = "github-actions[bot]";

function hasMergeQueueEvictionMarker(body: string | null | undefined): boolean {
  return typeof body === "string" && body.startsWith(MERGE_QUEUE_EVICTION_MARKER);
}

// PEN-5747: the label names whose placement/removal on a PR is allowed to WAKE
// the owning issue's assignee. Everything else about a label event is still
// recorded (see the `labeled`/`unlabeled` arm of the pull_request filter) --
// this set gates the interrupt only, which is the whole point of the split.
//
// This is an ALLOWLIST, and it is the containment for the one real design risk
// in admitting these actions: `labeled` fires for EVERY label in the repo --
// size labels, `stale-base`, every bot label. Admitting all of them for a wake
// would be an unbounded agent-wake amplifier, which is the same failure class
// `isReviewGateEscalationProducer` above exists to prevent, and it is contained
// the same way: by naming the members rather than describing them.
//
// It degrades safely in the direction that costs nothing. An empty set means
// every label event still produces its work product and no run at all -- i.e.
// exactly the `enqueued`/`dequeued` idiom, which is the behaviour this would
// have shipped with anyway. A membership mistake cannot manufacture a wake for
// a label nobody listed; it can only withhold one.
//
// One entry at ship, matching REVIEW_GATE_ESCALATION_PRODUCER_LOGIN being one
// login. `landing-hold` is a hold placed by a human on a PR that must not
// merge yet (PEN-4874): the placement was previously observable ONLY at its
// lift, so merge-readiness reads and board cards were being filed on void
// premises for a measured 2.7h-75.5h.
const WAKE_DRIVING_PULL_REQUEST_LABELS: ReadonlySet<string> = new Set(["landing-hold"]);

// GitHub label names are case-preserving but compared case-insensitively, and
// cannot be created with leading/trailing whitespace -- normalize both anyway
// so the allowlist is matched on the same footing as the login allowlists.
function isWakeDrivingPullRequestLabel(name: string | null | undefined): boolean {
  if (typeof name !== "string") return false;
  const normalized = name.trim().toLowerCase();
  if (normalized.length === 0) return false;
  return WAKE_DRIVING_PULL_REQUEST_LABELS.has(normalized);
}

// BLO-23059: Claude Code Review posts its "this integration is paused/disabled"
// org-settings notice as a FORMAL pull_request_review (state COMMENTED, commit_id
// = current head), not as a plain comment. Measured 2026-08-07:
// `org:Blockcast "Claude Code Review is paused for this repository" type:pr` →
// 98 hits across Network-Operator-Portal, magma, multicast, trafficcontrol and
// others, and every sampled one is a review object rather than a comment.
//
// A review object with a prNumber drives BOTH wakes in this handler — the
// reviewer counter-review pass (shouldFirePrReviewerWake) and the PR-author wake
// (the `isPrWake` fallback, which fires regardless of
// isActionableReviewFeedbackContext). The author wake renders the prRole:"author"
// directive, "a reviewer just posted findings on YOUR pull request … push a
// follow-up commit addressing them". There are no findings: the body is addressed
// to a GitHub org admin. So the directive asserts something false, and an agent
// that trusts it over the body is pushed toward inventing a change to "address"
// or reporting that it addressed feedback it never received.
//
// The existing body heuristic does NOT catch this and is not the right tool:
// hasActionablePrReviewFeedback already returns false here (verified against the
// verbatim body of review 4887250738 on Network-Operator-Portal#657), which is
// exactly why only the findings-shaped comment is skipped while both wakes still
// fire. Suppression has to drop the EVENT, which is what returning null does.
//
// Deliberately a NAMED-INSTANCE filter, not a general "findings-free review"
// heuristic. The obvious risk in suppressing at the webhook is eating a
// legitimately terse review ("LGTM", "one nit inline"), and a findings-free rule
// would do precisely that. All three conditions below must hold, so a short
// human review is never a candidate:
//
//   1. The author is a Claude Code Review App identity — BOTH a `[bot]`-suffixed
//      login AND a GitHub-reported user type of "Bot". A human (or another bot)
//      quoting the notice text — in a review that discusses this very issue — is
//      not suppressed.
//   2. The body carries the notice's own heading AND its paused/disabled
//      sentence. Matched against the RAW body, before clampReviewBody, so a long
//      body cannot fail the match by truncation.
//   3. The body has no actionable findings. Belt-and-braces: if claude[bot] ever
//      ships a review that both carries the notice and flags something, the
//      findings win and the event is delivered.
//
// Every failure mode of this predicate is fail-OPEN — an unmatched notice simply
// wakes as it does today. If Anthropic reworks the notice text, we regress to the
// current behaviour rather than silently dropping real reviews.
//
// The `[bot]` suffix is REQUIRED, not optional (Ally review on #1255). GitHub
// reserves the bracketed suffix for App identities and forbids `[`/`]` in user
// logins, so requiring it already excludes the `claude` and `claude-code` User
// accounts — both of which exist as ordinary registerable logins, and either of
// which could review a PR quoting this notice (this repo's own PRs discuss it).
// The user-type gate below is the independent second half of that narrowing: it
// comes from GitHub rather than from our own spelling of the login, so an
// alternate future service login is only ever suppressed once GitHub itself has
// confirmed it is Bot-typed.
const CLAUDE_CODE_REVIEW_BOT_LOGIN_PATTERN = /^claude(?:-code)?\[bot\]$/i;
const CLAUDE_CODE_REVIEW_NOTICE_HEADING_PATTERN = /^[ \t]*#{1,6}[ \t]*Claude Code Review[ \t]*$/im;
const CLAUDE_CODE_REVIEW_NOTICE_SENTENCE_PATTERN =
  /\bClaude Code Review is (?:paused|disabled) for this repository\b/i;

function isClaudeCodeReviewServiceNotice(
  rawBody: string | null | undefined,
  state: string | null | undefined,
  authorLogin: string | null | undefined,
  authorType: string | null | undefined,
): boolean {
  // A service notice is always COMMENTED. An APPROVED or CHANGES_REQUESTED
  // review carries a merge-gate signal that must reach the author regardless of
  // what its body says.
  if (state?.trim().toLowerCase() !== "commented") return false;
  if (typeof authorLogin !== "string") return false;
  if (!CLAUDE_CODE_REVIEW_BOT_LOGIN_PATTERN.test(authorLogin.trim())) return false;
  // GitHub's own classification of the account, independent of how the login is
  // spelled. Absent or non-Bot => fail open and deliver the event.
  if (typeof authorType !== "string" || authorType.trim().toLowerCase() !== "bot") return false;
  if (typeof rawBody !== "string") return false;
  if (!CLAUDE_CODE_REVIEW_NOTICE_HEADING_PATTERN.test(rawBody)) return false;
  if (!CLAUDE_CODE_REVIEW_NOTICE_SENTENCE_PATTERN.test(rawBody)) return false;
  return !hasActionablePrReviewFeedback(rawBody, state);
}

// PEN-3383: a genuine comment-shaped review carries review STRUCTURE. Two
// independent signals, so a template change to one cannot silently suppress
// every comment-shaped review at once.
//
// Both are reused from ally-review-detection rather than re-derived here, and
// that is the correction of record for this predicate. The first cut hand-rolled
// a bare substring test and a `Reviewed head:` regex, which left the residual
// this issue exists to close: a reply QUOTING a review — the single most common
// shape of a reply-to-review — still qualified. Measured on the real bodies:
//
//   quoted in a ```markdown fence  hand-rolled true  / shared false (actionable)
//   4-space-indented paste          hand-rolled true  / shared false
//   `> Reviewed head:` blockquote   hand-rolled true  / shared false
//   bare label, no SHA at all       hand-rolled true  / shared false
//
// The fenced row is the one that matters: it is also hasActionablePrReviewFeedback
// true, so under the hand-rolled predicate it produced a real self-wake. That
// conjunct cannot bound the fenced case, because a fence is precisely what
// defeats it — onprem-k8s#3672 5740414507 was actionable SOLELY because of one.
//
// The shared helpers fence-strip, share NOT_INDENTED_CODE, and require exactly
// one standalone full 40-hex attestation ("an absent or ambiguous attestation
// must not be guessed at"), so they also keep the BLO-31730 emphasis forms the
// hand-rolled regex dropped — looser on evasion AND tighter on genuine forms was
// strictly the wrong trade.
//
// Anchoring was never the dichotomy the first cut assumed. hasAllyConsolidatedReviewHeading
// is LINE-anchored (`im`), not body-anchored like PR_REVIEWER_AGENT_REQUEST_MARKER_PATTERN,
// so paperclip#1877 comment 5686789134 — a genuine review opening with prose and
// carrying its header mid-body — still passes. Verified against that exact body.
function isReviewShapedPrComment(body: string | null | undefined): boolean {
  return hasAllyConsolidatedReviewHeading(body) || extractAllyReviewedHeadSha(body) !== null;
}

type PrReviewCommentVerdict =
  | "actionable"
  // Findings-shaped text from the reviewer identity, but no review structure —
  // the PEN-3383 shape. Reported so the closure is visible, never silent.
  | "suppressed_unstructured"
  | "not_feedback";

// PEN-3383: identity alone MUST NOT admit a comment-shaped review.
//
// Agents post PR comments through the same GitHub App as the reviewer, so
// `commentAuthorLogin` is `allyblockcast[bot]` for BOTH Ally's review output and
// an agent's own reply to that review (the shared-seat fact already documented
// at PR_REVIEWER_AGENT_REQUEST_MARKER_PATTERN, which is why the REQUEST path
// needs a marker). This predicate used to accept
// `isConfiguredPrReviewerAuthor(...) || <a bare substring test for the
// consolidated header>`, so for the App seat the identity clause
// short-circuited and the verdict reduced to hasActionablePrReviewFeedback on
// the raw body alone.
//
// That predicate deliberately reads the RAW body as well as the fence-stripped
// one and blocks if either matches, because for a REVIEW a quoted finding is a
// cheap false red (see its own comment). For an agent REPLY the same property is
// not cheap: an agent discussing review tooling pastes the literal
// `changes requested` inside a fenced block, `carriesBlockingFeedback` matches
// it, and the agent is woken as `github_pr_review_feedback` against itself —
// with its own prose rendered back as "## Changes Requested / Reviewer:
// allyblockcast[bot]", and a directive to push a follow-up commit. On a PR whose
// head was deliberately frozen awaiting a scarce human approval, following that
// directive dismisses the approval (`dismiss_stale_reviews_on_push: true`).
//
// Verified, not reasoned: onprem-k8s#3672 comment 5740414507 is actionable
// solely because of a fenced ```python block quoting `changes requested`;
// deleting that one fence flips it to false. The negation guard is NOT at fault
// here — the same body's "no blocking changes requested" is correctly ignored.
//
// Measured over 1,389 App-seat PR comments on Blockcast/paperclip +
// Blockcast/onprem-k8s (~200 PRs each): 13 classified actionable today, 2 after
// requiring structure. All 11 newly suppressed are agent replies or
// `paperclip:review-request` markers — including both instances PEN-3383
// confirmed (5740414507, 5714317633) — and neither surviving genuine Ally review
// is affected. The review-request markers keep routing as REQUESTS: this
// predicate only feeds `reviewFeedback`, and `reviewerRequest` wins the ternary.
//
// Formal reviews are untouched. They arrive as `pull_request_review` and carry a
// real `state`, so they never reach this function.
function classifyPrReviewComment(
  body: string | null | undefined,
  authorLogin: string | null | undefined,
  configuredReviewerLogin: string | null | undefined,
): PrReviewCommentVerdict {
  if (!hasActionablePrReviewFeedback(body)) return "not_feedback";
  if (isReviewShapedPrComment(body)) return "actionable";
  // Structure is missing. Only the reviewer identity could have admitted this
  // before, so only that case is a behaviour CHANGE worth reporting; a
  // structureless body from any other author was already dropped here.
  return isConfiguredPrReviewerAuthor(authorLogin, configuredReviewerLogin)
    ? "suppressed_unstructured"
    : "not_feedback";
}

function isActionablePrReviewComment(
  body: string | null | undefined,
  authorLogin: string | null | undefined,
  configuredReviewerLogin: string | null | undefined,
): boolean {
  return classifyPrReviewComment(body, authorLogin, configuredReviewerLogin) === "actionable";
}

/** A reviewer review of the PR's current head that does not approve it, else null. */
function resolveNonApprovingReviewerVerdict(
  eventName: string,
  payload: Record<string, unknown>,
  configuredReviewerLogin: string | null | undefined,
) {
  if (eventName !== "pull_request_review" || payload.action !== "submitted") return null;
  const review = payload.review as Record<string, unknown> | undefined;
  const pr = payload.pull_request as Record<string, unknown> | undefined;
  const state = readStringField(review, "state");
  // CHANGES_REQUESTED triggers the sweep too; only approvals are ever dismissed.
  if (state !== "commented" && state !== "changes_requested") return null;
  const reviewerLogin = configuredReviewerLogin || DEFAULT_PR_REVIEWER_BOT_LOGIN;
  const login = readStringField(review?.user as Record<string, unknown> | undefined, "login");
  const body = readStringField(review, "body");
  if (!githubReviewerIdentityMatches(login ?? "", reviewerLogin) || !hasAllyConsolidatedReviewHeading(body)) {
    return null;
  }
  const headSha = readStringField(pr?.head as Record<string, unknown> | undefined, "sha");
  // A verdict on a head the PR has left says nothing about approvals of the new one.
  if (!headSha || extractAllyReviewedHeadSha(body) !== headSha.toLowerCase()) return null;
  const repoFullName = readStringField(payload.repository as Record<string, unknown> | undefined, "full_name");
  const verdictSubmittedAt = readStringField(review, "submitted_at");
  if (!repoFullName || typeof pr?.number !== "number" || !verdictSubmittedAt) return null;
  return { repoFullName, prNumber: pr.number, headSha, verdictSubmittedAt, reviewerLogin };
}

/**
 * Detect that this delivery IS a review the reviewer identity just published
 * (BLO-27608), for {@link recordGithubReviewPosted}.
 *
 * Deliberately independent of `resolveEventContext`. That resolver answers "does
 * this event need a wake", and its answer is `null` for most of what we need to
 * count here: a CLEAN comment-shaped review is neither a review REQUEST nor
 * actionable FEEDBACK (`isActionablePrReviewComment` requires findings), so it
 * falls out as no context at all, and the reviewer's own formal review is
 * dropped downstream as a self-echo (BLO-15799). Both of those are correct wake
 * decisions and both would silently zero this counter — the reviewer's own
 * output is precisely the artifact whose absence we are trying to alert on. So
 * this reads the signed payload directly and shares no control flow with the
 * wake path.
 *
 * Returns `null` for anything that is not a freshly-published reviewer review.
 */
function resolvePostedReviewObservation(
  eventName: string,
  payload: Record<string, unknown>,
  configuredReviewerLogin: string | null | undefined,
): { repoFullName: string | null; prNumber: number | null; surface: GithubReviewSurface } | null {
  const repository = payload.repository as Record<string, unknown> | undefined;
  const repoFullName = readStringField(repository, "full_name");
  const action = payload.action as string | undefined;

  if (eventName === "pull_request_review") {
    // Only `submitted` publishes a review; `edited`/`dismissed` mutate one that
    // was already counted when it landed.
    if (action !== "submitted") return null;
    const review = payload.review as Record<string, unknown> | undefined;
    const reviewUser = review?.user as Record<string, unknown> | undefined;
    if (!isConfiguredPrReviewerAuthor(readStringField(reviewUser, "login"), configuredReviewerLogin)) {
      return null;
    }
    const pr = payload.pull_request as Record<string, unknown> | undefined;
    const prNumberRaw = pr?.number;
    return {
      repoFullName,
      prNumber: typeof prNumberRaw === "number" ? prNumberRaw : null,
      surface: "formal",
    };
  }

  if (eventName === "issue_comment") {
    if (action !== "created") return null;
    const issue = payload.issue as Record<string, unknown> | undefined;
    // `issue_comment` fires for plain issues too; only a PR carries this key.
    if (!issue?.pull_request) return null;
    const comment = payload.comment as Record<string, unknown> | undefined;
    const commentUser = comment?.user as Record<string, unknown> | undefined;
    if (!isConfiguredPrReviewerAuthor(readStringField(commentUser, "login"), configuredReviewerLogin)) {
      return null;
    }
    const commentBody = readStringField(comment, "body");
    // The heading is what separates a published review from the reviewer
    // identity's other PR comments — the control plane's own back-link comment
    // (githubPostIssueComment) and an agent's review REQUEST are both authored
    // under this same login and must not be counted as review output.
    if (!hasAllyConsolidatedReviewHeading(commentBody)) return null;
    // BLO-21618: a marker-prefixed agent request may legitimately quote a
    // heading-shaped line while asking for a fresh pass. The marker is anchored
    // to literal byte 0 and Ally's own output opens with the heading, so marker
    // presence cleanly excludes the request case without touching real reviews.
    if (hasPrReviewerAgentRequestMarker(commentBody)) return null;
    const prNumberRaw = issue.number;
    return {
      repoFullName,
      prNumber: typeof prNumberRaw === "number" ? prNumberRaw : null,
      surface: "comment",
    };
  }

  return null;
}

function timingSafeStringEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function verifyGithubSignature(
  rawBody: Buffer,
  signatureHeader: string | null | undefined,
  secret: string,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
  const expected =
    "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  return timingSafeStringEq(signatureHeader, expected);
}

function readStringField(record: Record<string, unknown> | undefined, key: string): string | null {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/** Walk a plain-object path, yielding undefined the moment any hop is not an object. */
function readNestedRecord(
  root: Record<string, unknown> | undefined,
  path: string[],
): Record<string, unknown> | undefined {
  let cursor: unknown = root;
  for (const key of path) {
    if (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)) return undefined;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return typeof cursor === "object" && cursor !== null && !Array.isArray(cursor)
    ? (cursor as Record<string, unknown>)
    : undefined;
}

function githubPrUrl(repoFullName: string | null, prNumber: number | null, explicitUrl?: string | null): string | null {
  if (explicitUrl) return explicitUrl;
  if (!repoFullName || prNumber === null) return null;
  return `https://github.com/${repoFullName}/pull/${prNumber}`;
}

// BLO-21078 AC3: a `cancelled` workflow_run conclusion is not, by itself,
// evidence of an infrastructure kill -- this repo's `pr.yml` sets
// `concurrency.cancel-in-progress: true`, so a routine force-push produces
// the exact same conclusion (and, per the issue's own investigation, the
// exact same "every lane dies at one instant" shape). The mass-cancellation
// alert can only be trustworthy if it excludes that benign case, and doing
// so needs no GitHub API call: every workflow_run delivery (not just
// `completed`) carries `head_branch` and the run's own `created_at`, so we
// can track "the newest run id seen for this branch" purely from the
// sequence of webhook deliveries already arriving, then ask -- at the
// moment an older run finishes `cancelled` -- whether a newer run for the
// same branch already existed by then. If so, GitHub's own
// `cancel-in-progress` explains the cancellation and it is not incident
// signal.
const MAX_TRACKED_WORKFLOW_RUN_BRANCHES = 500;
const recentWorkflowRunsByBranch = new Map<string, { runId: number; createdAt: number }>();

function workflowRunBranchKey(repoFullName: string, headBranch: string): string {
  return `${repoFullName}#${headBranch}`;
}

function recordWorkflowRunSighting(
  repoFullName: string | null,
  headBranch: string | null,
  runId: number | null,
  createdAt: number,
): void {
  if (!repoFullName || !headBranch || runId === null || !Number.isFinite(createdAt)) return;
  const key = workflowRunBranchKey(repoFullName, headBranch);
  const existing = recentWorkflowRunsByBranch.get(key);
  // Guards against both a genuinely older re-delivery and this same run's
  // own later webhooks (its `requested`/`in_progress`/`completed` actions
  // share one `created_at`, so a strict `>` never lets a run evict a
  // strictly newer sibling that already superseded it).
  if (existing && existing.createdAt >= createdAt) return;
  // Delete-then-set so the key moves to the end for LRU-style eviction below.
  recentWorkflowRunsByBranch.delete(key);
  recentWorkflowRunsByBranch.set(key, { runId, createdAt });
  while (recentWorkflowRunsByBranch.size > MAX_TRACKED_WORKFLOW_RUN_BRANCHES) {
    const oldestKey = recentWorkflowRunsByBranch.keys().next().value;
    if (oldestKey === undefined) break;
    recentWorkflowRunsByBranch.delete(oldestKey);
  }
}

/**
 * Whether a `cancelled` conclusion for (repoFullName, headBranch, runId) is
 * explained by a newer run on the same branch that already existed by the
 * time this one finished (`updatedAt`) -- i.e. ordinary `cancel-in-progress`
 * supersession rather than an unexplained kill.
 */
function classifyWorkflowRunSupersession(
  repoFullName: string | null,
  headBranch: string | null,
  runId: number | null,
  updatedAt: number,
): "superseded" | "none" {
  if (!repoFullName || !headBranch || runId === null || !Number.isFinite(updatedAt)) return "none";
  const latest = recentWorkflowRunsByBranch.get(workflowRunBranchKey(repoFullName, headBranch));
  if (!latest || latest.runId === runId) return "none";
  return latest.createdAt <= updatedAt ? "superseded" : "none";
}

export function __resetWorkflowRunSupersessionTrackingForTest(): void {
  recentWorkflowRunsByBranch.clear();
}

export const __test_recordWorkflowRunSighting = recordWorkflowRunSighting;
export const __test_classifyWorkflowRunSupersession = classifyWorkflowRunSupersession;

type PrCommentReviewGateWebhookTrigger = {
  repoFullName: string;
  prNumber: number;
  headSha?: string;
  prUrl: string | null;
};

/**
 * Select webhook deliveries that can change the comment-shaped Ally gate.
 * This deliberately reads the signed raw payload rather than the wake context:
 * it must work for PRs without Paperclip identifiers and for a clean review
 * that clears a prior failure.
 */
function resolvePrCommentReviewGateWebhookTrigger(
  eventName: string,
  payload: Record<string, unknown>,
  configuredReviewerLogin: string | null | undefined,
): PrCommentReviewGateWebhookTrigger | null {
  const repository = payload.repository as Record<string, unknown> | undefined;
  const repoFullName = readStringField(repository, "full_name");
  if (!repoFullName) return null;

  if (eventName === "issue_comment") {
    if (payload.action !== "created") return null;
    const issue = payload.issue as Record<string, unknown> | undefined;
    const pullRequestMarker = issue?.pull_request as Record<string, unknown> | undefined;
    const comment = payload.comment as Record<string, unknown> | undefined;
    const commentUser = comment?.user as Record<string, unknown> | undefined;
    const prNumber = typeof issue?.number === "number" ? issue.number : null;
    if (
      !issue ||
      !pullRequestMarker ||
      prNumber === null ||
      !githubReviewerIdentityMatches(
        readStringField(commentUser, "login") ?? "",
        configuredReviewerLogin || DEFAULT_PR_REVIEWER_BOT_LOGIN,
      ) ||
      !hasAllyConsolidatedReviewHeading(readStringField(comment, "body"))
    ) {
      return null;
    }
    return {
      repoFullName,
      prNumber,
      prUrl: githubPrUrl(repoFullName, prNumber, readStringField(issue, "html_url")),
    };
  }

  // The formal-review surface, which is the one Ally actually uses: 33 of 33
  // consolidated reviews measured in this repo arrived as reviews-API objects
  // and none as issue comments (see pr-comment-review-gate.ts). Without this
  // branch the gate only ever ran on `issue_comment` and at push time — and
  // push time is the one instant at which a review of that head cannot yet
  // exist — so the reviews half of the both-surfaces read added by #1464 was
  // structurally unreachable and every verdict the gate ever published was a
  // green "not evaluated" (BLO-29853: 30/30 recent merges, 9/10 of them on
  // heads that demonstrably had been reviewed).
  if (eventName === "pull_request_review") {
    // All three mutating actions, because the trigger's only job is to answer
    // "could the evaluator now compute something different?" — and it is not
    // this function's job to guess what. `executeCommentReviewGateCheck` never
    // reads this payload: it re-lists both surfaces live and recomputes from
    // the whole history. So the predicate is the reviewer's identity and the
    // fact that their review set changed, nothing about *this* review's body.
    //
    // `dismissed` is included because `githubListPrReviewsWithTimestamps`
    // (github-app-auth.ts) stops returning a `DISMISSED` review as a verdict (the
    // stale-approval sweep's own stay readable as carried-finding history only).
    // Dismissing a blocking review therefore does change the
    // verdict, and excluding it here would strand the old `failure` on the PR
    // indefinitely. An earlier revision of this branch excluded `dismissed` on
    // the reasoning that "dismissal leaves the body untouched" — true, and
    // irrelevant, because the reader filters on `state`, not body.
    if (payload.action !== "submitted" && payload.action !== "edited" && payload.action !== "dismissed") {
      return null;
    }
    const review = payload.review as Record<string, unknown> | undefined;
    const reviewUser = review?.user as Record<string, unknown> | undefined;
    const reviewedPr = payload.pull_request as Record<string, unknown> | undefined;
    const reviewedPrNumber = typeof reviewedPr?.number === "number" ? reviewedPr.number : null;
    // Deliberately no consolidated-heading check. Gating dispatch on this
    // payload's body cannot see the body it *replaced*: editing a blocking
    // consolidated review into an ordinary comment would return null here and
    // leave the old `failure` standing forever. The evaluator decides what
    // attests; this function only decides when to ask it.
    if (
      reviewedPrNumber === null ||
      !githubReviewerIdentityMatches(
        readStringField(reviewUser, "login") ?? "",
        configuredReviewerLogin || DEFAULT_PR_REVIEWER_BOT_LOGIN,
      )
    ) {
      return null;
    }
    // No `headSha`, deliberately — let the gate resolve the live head rather
    // than trusting `review.commit_id` or this payload's snapshot. A review can
    // be submitted against a head the branch has already moved past, and a
    // status written to a non-head commit is invisible to branch protection.
    // Resolving live also lets the carried-finding path (BLO-29711) see that
    // the new head is unattested, which passing the stale sha would defeat.
    // Matches the `issue_comment` branch above.
    return {
      repoFullName,
      prNumber: reviewedPrNumber,
      prUrl: githubPrUrl(repoFullName, reviewedPrNumber, readStringField(reviewedPr, "html_url")),
    };
  }

  if (eventName !== "pull_request") return null;
  const action = payload.action;
  if (action !== "opened" && action !== "reopened" && action !== "synchronize") return null;
  const pr = payload.pull_request as Record<string, unknown> | undefined;
  const head = pr?.head as Record<string, unknown> | undefined;
  const prNumber = typeof pr?.number === "number" ? pr.number : null;
  const headSha = readStringField(head, "sha");
  if (prNumber === null || !headSha) return null;
  return {
    repoFullName,
    prNumber,
    headSha,
    prUrl: githubPrUrl(repoFullName, prNumber, readStringField(pr, "html_url")),
  };
}

// PR→issue back-link (BLO-13353, #973 symptom-1). A hidden marker makes the
// one-time post idempotent across redeliveries/reopens: if any existing PR
// comment carries it, we never post again.
/**
 * How long the durable comment-review gate backstop waits before it fires.
 *
 * It must outlast the live evaluation it backs up, or every webhook would pay
 * for a second evaluation instead of only the ones that lose theirs. The live
 * path's own bounded retries settle in seconds; the longest lag ever measured
 * between a review and its gate status was ~6 minutes (onprem-k8s#4017), so 15
 * gives that case room and still bounds a genuinely lost verdict to a quarter
 * of an hour rather than forever.
 */
const COMMENT_REVIEW_GATE_REEVALUATION_DELAY_MS = 15 * 60_000;

const PR_ISSUE_BACKLINK_MARKER = "<!-- paperclip-issue-backlink -->";

function backLinkAbsoluteUrl(publicBaseUrl: string, issuePrefix: string, identifier: string): string {
  const base = publicBaseUrl.replace(/\/+$/, "");
  const prefix = issuePrefix.trim() || "company";
  return `${base}/${encodeURIComponent(prefix)}/issues/${encodeURIComponent(identifier)}`;
}

function buildIssueBackLinkBody(
  publicBaseUrl: string,
  entries: Array<{ identifier: string; issuePrefix: string }>,
): string {
  const lines = entries.map(
    (e) => `🔗 Paperclip issue: [${e.identifier}](${backLinkAbsoluteUrl(publicBaseUrl, e.issuePrefix, e.identifier)})`,
  );
  return `${PR_ISSUE_BACKLINK_MARKER}\n${lines.join("\n")}`;
}

function commentsContainBackLinkMarker(bodies: string[]): boolean {
  return bodies.some((b) => b.includes(PR_ISSUE_BACKLINK_MARKER));
}

// Self-review PR non-convergence escalation (BLO-13353 (b)).
const DEFAULT_SELF_REVIEW_ESCALATION_THRESHOLD = 3;

// Self-review = the PR was authored by the reviewer LANE itself, so the
// "review" has no independent party in it and cannot break its own loop.
//
// BLO-35909: this used to be login equality alone — `prAuthorLogin ===
// reviewerBotLogin` — and on this fleet that predicate carries no signal at
// all. Every agent pushes through the same `allyblockcast[bot]` GitHub App, so
// EVERY agent-authored PR has that author login and every Ally review has that
// reviewer login. The comparison was therefore true for every agent PR Ally
// ever reviewed, self-review or ordinary peer review alike, and the escalation
// below then suppressed the author's wake on all of them (onprem-k8s#3647 /
// BLO-34284: 8 commits, zero authored by Ally, escalated as a self-review).
// Same trap as `merged_by: null` and the foreign-commit notice's inverted
// author-login check: a shared identity is not evidence of authorship.
//
// The lane is the discriminating signal. `assigneeAgentId` is the lane that
// owns the work — the one the reopen above is about to wake — and
// `reviewerAgentIds` is the configured reviewer pool. A genuine self-review is
// the two coinciding. Chosen over the git-author-email instrument
// (selectForeignCommits) because it needs no GitHub call on the webhook path
// and answers the same question.
//
// Login equality is KEPT as a precondition rather than replaced: it is what
// still excludes a human-authored PR on a reviewer lane's issue, and it is what
// keeps an unset `reviewerBotLogin` an off-switch for the whole feature.
//
// Every unknown fails CLOSED (returns false, i.e. not a self-review). The harm
// being guarded is suppression of the author's wake, so "cannot tell" must
// leave the author woken.
//
// The lane test is SINGLETON EQUALITY, not pool membership. The reviewer pool
// is plural by design (configuredPrReviewerAgentIds unions the plural and
// singular config keys; selectPrReviewerAgentId load-balances across it), so
// with a pool {Ally, X} a PR owned by lane X and reviewed by Ally is an
// ordinary peer review that membership would call a self-review — the same
// suppression bug, narrowed. Requiring a one-member pool makes a multi-member
// pool never escalate, which is the recoverable direction. Today's deployment
// is a singleton, so this is exact rather than conservative.
//
// Residual, named so the next reader does not re-derive it: `assigneeAgentId`
// is who gets suppressed, not who wrote the code, so an issue REASSIGNED to
// the reviewer lane after a peer wrote the PR still reads as a self-review.
// It is narrow — the caller prefers readReturnAssigneeAgentId (the pre-review
// owner the work is being handed back to) over issue.assigneeAgentId, so this
// only leaks when execution state carries no return owner, AND it must also
// clear cycles >= threshold AND a `still-present` ledger. The git-author
// instrument (BLO-32943) would close it at the cost of a GitHub round-trip on
// the webhook path; not worth it for this case.
function isSelfReviewedPr(
  context: ResolvedEventContext,
  reviewerBotLogin: string | null,
  lanes: { assigneeAgentId: string | null; reviewerAgentIds: readonly string[] },
): boolean {
  if (!reviewerBotLogin) return false;
  const author = context.prAuthorLogin;
  if (!author) return false;
  if (normalizeGithubLogin(author) !== normalizeGithubLogin(reviewerBotLogin)) return false;
  if (!lanes.assigneeAgentId) return false;
  return lanes.reviewerAgentIds.length === 1 && lanes.reviewerAgentIds[0] === lanes.assigneeAgentId;
}

// Whether this review's prior-finding ledger asserts that a finding an earlier
// round already raised is STILL PRESENT — the convergence signal (BLO-35909).
//
// The escalation below used to fire on round count alone, and a round count
// cannot tell a loop from progress: three rounds of disjoint, shrinking
// findings is convergence, and was escalated as "cycled 3 times without
// converging". Ally's own ledger already answers the question it was guessing
// at — `still-present` blocks, `fixed`/`no-longer-applicable` retire — and
// extractAllyPriorFindingDispositions is the single parse point for it.
//
// No ledger entry means no positive evidence of re-raising, so no escalation.
// That is the same fail-closed direction as isSelfReviewedPr: an unprovable
// loop keeps waking the author, which is recoverable; a wrongly-suppressed wake
// is not. Two known shapes land there, both benign for that reason:
//   - a first-round review, which has no prior findings to disposition;
//   - a PR force-pushed hard enough to rebase earlier heads away along with
//     their reviews. The reviewer rebuilds its active prior-finding set from
//     reviews STILL PRESENT on the PR, so it then emits no ledger and this
//     escalation becomes unreachable — on exactly the force-push-heavy PRs
//     most likely to be looping. Stated here rather than discovered later as
//     "the escalation never fires".
function bodyReRaisesPriorFinding(body: string | null | undefined): boolean {
  return extractAllyPriorFindingDispositions(body).some((entry) => entry.kind === "blocks");
}

// Read from the resolve-time classification, which parsed the RAW body, for the
// same reason isActionableReviewFeedbackContext does: `reviewBody`/`commentBody`
// on the context are clamped, and a ledger past the clamp boundary would read
// as "no finding re-raised" — failing in the suppressing direction. The
// fallback only serves synthetic contexts that never went through a producer.
//
// BOTH producers of this field have a failing mutation as of BLO-38809:
// deleting the `pull_request_review` resolve-site line fails "classifies the
// ledger off the RAW review body", and deleting the `issue_comment` one fails
// the RAW comment body sibling. Neither did before, and the reason they did not
// is worth keeping: in the reviewer's own template the ledger sits in the
// OPENING section, above the counted findings buckets, so any body whose ledger
// is clamped has already had its findings clamped — and that case is caught
// first by the older raw read inside `reviewActionability`. That ordering is
// enforced only by the reviewer's template, not by this module, which is why the
// raw read stays and why both guards are now pinned by a synthetic body rather
// than by that accident.
function reRaisesPriorFinding(context: ResolvedEventContext): boolean {
  return context.reviewReRaisesPriorFinding ?? bodyReRaisesPriorFinding(prFeedbackBody(context));
}

// The re-raised findings, named the way the ledger names them ("important #1
// from de0d81ab"). Prose only — the escalation is gated on
// reRaisesPriorFinding above, which reads the unclamped classification, so an
// empty list here never suppresses an escalation, it only costs the message
// its specifics.
function reRaisedPriorFindingLabels(context: ResolvedEventContext): string[] {
  return extractAllyPriorFindingDispositions(prFeedbackBody(context))
    .filter((entry) => entry.kind === "blocks")
    .map((entry) => `${entry.severity} #${entry.index} from ${entry.shortSha}`);
}

// Count prior actionable-feedback reopen cycles on this (issue, PR). Each call to
// reopenInReviewIssueForActionablePrFeedback inserts one github_pr_review_feedback
// system comment, so this is how many times the PR has been bounced to the author.
async function countPrReviewFeedbackCycles(
  db: Db,
  issueId: string,
  repoFullName: string | null,
  prNumber: number,
): Promise<number> {
  const repoPredicate = repoFullName
    ? sql`(${issueComments.metadata}->>'repoFullName' = ${repoFullName} OR ${issueComments.metadata}->>'repoFullName' IS NULL)`
    : sql`${issueComments.metadata}->>'repoFullName' IS NULL`;
  const rows = await db
    .select({ c: sql<number>`count(*)::int` })
    .from(issueComments)
    .where(
      and(
        eq(issueComments.issueId, issueId),
        sql`${issueComments.metadata}->>'kind' = 'github_pr_review_feedback'`,
        repoPredicate,
        sql`${issueComments.metadata}->>'prNumber' = ${String(prNumber)}`,
      ),
    );
  return rows[0]?.c ?? 0;
}

interface ResolvedEventContext {
  identifiers: string[];
  // BLO-20886: the identifier(s) that OWN this PR (branch/title/labeled
  // Fixes:/Closes:/Refs: line), as opposed to `identifiers` which is every
  // BLO-#### mentioned anywhere, including an informational `Related:` list.
  // Only wakeReasons that drive an author-directed ("prRole: author") wake
  // consult this -- see resolveOwningPaperclipIdentifiers for the rule.
  owningIdentifiers?: string[];
  wakeReason: string;
  prNumber: number | null;
  repoFullName: string | null;
  prTitle?: string | null;
  prUrl?: string | null;
  eventUrl?: string | null;
  headSha?: string | null;
  // BLO-46732: conclusion of the completed check_run / check_suite / workflow_run.
  ciConclusion?: string | null;
  // BLO-53662: slug of the App that published a completed check_run.
  ciCheckRunAppSlug?: string | null;
  prPreviousHeadSha?: string | null;
  // pull_request_review.submitted only — drives the author-facing directive
  // so the assignee wake's prompt carries the reviewer's findings without
  // needing a separate `gh pr view` shellout.
  reviewBody?: string | null;
  // Classification must use the raw review body. reviewBody is deliberately
  // clamped for heartbeat context size, but a findings heading can occur
  // after the clamp boundary (as in frr#61 review 4968003838).
  // BLO-35909: whether this review's prior-finding ledger asserts a finding
  // from an earlier head is `still-present`. Classified at resolve time off the
  // RAW body, for the same clamp reason reviewActionability is.
  // Undefined on contexts no producer built; see reRaisesPriorFinding.
  reviewReRaisesPriorFinding?: boolean;
  //
  // BLO-30420: one field, not two. The routing boolean and the named reason are
  // both projections of this single decision, so they cannot drift apart --
  // which is the failure class this issue exists to remove, and keeping a
  // parallel `reviewHasActionableFeedback` boolean would have reintroduced it
  // in miniature.
  reviewActionability?: PrReviewActionabilityDecision;
  reviewState?: string | null;
  // pull_request_review.submitted only — the numeric GitHub review id.
  // Preferred over reviewUrl for the feedback-comment dedupe key (BLO-19497):
  // it is a stable, explicit (pr, review_id) pair rather than an opaque URL.
  reviewId?: number | null;
  reviewAuthorLogin?: string | null;
  reviewUrl?: string | null;
  // BLO-9293: PR author login (pull_request.user.login / issue.user.login on a
  // PR comment). Surfaced to the reviewer wake context so the reviewer-output
  // gate can confirm an intentional self-review skip is on a genuinely
  // bot-authored PR. Distinct from reviewAuthorLogin (the review *event* author).
  prAuthorLogin?: string | null;
  // pull_request events only. Drafts are not reviewable until GitHub emits
  // ready_for_review, so opened/reopened/synchronize must not consume a
  // reviewer slot while this is true.
  prDraft?: boolean;
  // issue_comment.created only -- drives reviewer reruns requested by
  // an operator via "@ally" in a PR comment.
  commentId?: number | null;
  commentBody?: string | null;
  commentAuthorLogin?: string | null;
  commentUrl?: string | null;
  // pull_request.closed only — merged-PR forward-capture (BLO-9117). Drives the
  // issue_pull_requests persist + authored-LOC enrichment. Author is
  // deliberately NOT captured: the link keys on the BLO- ref, never the author.
  prMerged?: boolean;
  prMergedAt?: string | null;
  // pull_request.closed only. The commit the merge produced, read solely to
  // derive whether the merge preserved or rewrote the base's SHAs — which is
  // what tells a stacked child to retarget vs rebase (BLO-29856).
  prMergeCommitSha?: string | null;
  prUpdatedAt?: string | null;
  prAdditions?: number | null;
  prDeletions?: number | null;
  prBranch?: string | null;
  prBody?: string | null;
  // pull_request events only. The raw GitHub `action`, retained so the
  // work-product upsert (BLO-19566) can describe the PR's state without
  // reverse-mapping it out of wakeReason.
  prAction?: string | null;
  // pull_request.labeled/.unlabeled only (PEN-5747). The name of the label that
  // was placed or removed -- the single field the wake allowlist reads, and the
  // only thing that distinguishes a `landing-hold` placement from a size label.
  prLabelName?: string | null;
  // pull_request events. `payload.sender.login` -- WHO performed the action, as
  // opposed to prAuthorLogin (who opened the PR).
  //
  // Carried for label events specifically because it is the non-attestation
  // detector: a hold is a claim about a PR made BY somebody, and a placement
  // whose actor is not recorded cannot later be told apart from one that was
  // never placed. That is precisely the defect class PEN-4874 was about, and it
  // is the reason this belongs in the control plane rather than remaining a
  // property only GitHub can see.
  prSenderLogin?: string | null;
  // pull_request events. The PR's own `state` ("open"/"closed"), distinct from
  // the action that delivered the event. Read by the work-product status
  // mapping, which could previously only learn about closure from
  // `action === "closed"` -- unsound once an action a CLOSED PR can emit is
  // admitted. See the `prState` docblock in pull-request-work-products.ts.
  prState?: string | null;
}

// Cap review body in contextSnapshot so the heartbeat-run row stays small.
// Author directive renders the truncation marker so the author knows to
// fetch the full body via `gh pr view`.
const REVIEW_BODY_MAX_BYTES = 4096;

/**
 * PEN-2370 (door #7): scrub an externally-authored GitHub body before it is
 * mirrored into Paperclip. Null-preserving so call sites keep their
 * `string | null` contract.
 */
function redactExternalBody(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  return redactSensitiveText(value);
}

function clampReviewBody(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  // PEN-2370 (door #7): this is the single normalization choke point for every
  // externally-authored review/comment body that gets mirrored into an
  // `authorType: "system"` issue comment, so it is where scrubbing belongs --
  // patching the individual comment builders would leave the next mirror site
  // to rediscover the problem.
  //
  // Redact BEFORE clamping, never after -- and on BOTH branches. Every rule in
  // `redactSensitiveText` is anchored on a terminator that sits to the *right*
  // of the secret: `URI_CREDENTIAL_RE` needs the trailing `@`, the env-dump
  // rules need the line end. Truncation deletes exactly that terminator while
  // leaving the head of the value visible, so a clamp-then-redact ordering does
  // not merely miss the secret -- it destroys the pattern that would have
  // caught it. The result is a body that carries a partial credential *and* a
  // `…(truncated)` marker implying the scrubber ran: a fail-open that reads as
  // coverage, which is the failure mode this ticket exists to stop.
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  // One redaction pass over the FULL body, before any length decision.
  const redacted = redactSensitiveText(trimmed);
  if (Buffer.byteLength(redacted, "utf8") <= REVIEW_BODY_MAX_BYTES) return redacted;
  // Byte-length truncation so UTF-8 multibyte characters don't split.
  const buf = Buffer.from(redacted, "utf8");
  let cut = buf.subarray(0, REVIEW_BODY_MAX_BYTES).toString("utf8");
  // `toString("utf8")` replaces split surrogates with U+FFFD; strip a
  // trailing replacement char to avoid a visible glyph in the directive.
  if (cut.endsWith("�")) cut = cut.slice(0, -1);
  return `${cut}\n…(truncated)`;
}

/**
 * Resolve a webhook payload into the routing context, guaranteeing the
 * invariant that every resolved OWNER is also a wake candidate.
 *
 * `identifiers` (every ref the PR mentions anywhere) and `owningIdentifiers`
 * (the ones that actually own it) are extracted by different rules, and the
 * owning tiers are deliberately more permissive in one place: tier 3
 * uppercases the branch, because real branches are lowercase
 * (`sre/blo-20886-...`) and PAPERCLIP_IDENTIFIER_PATTERN is uppercase-only.
 * The broad set does not. So a PR whose ONLY ref is a lowercase branch --
 * `fix/blo-20886-only`, nothing in title or body -- resolved an owner while
 * `identifiers` came back empty, and the route then dropped the delivery at
 * the `no_paperclip_identifier` gate before the owner could be used. Even past
 * that gate the owner was unreachable: author wakes are computed as
 * `matched.filter(m => owning.includes(m.identifier))`, and `matched` derives
 * from `identifiers`, so an owner missing from the broad set silently yields
 * no candidates. Both failures land on the wake this module exists to deliver.
 *
 * The union is taken here, once, rather than in each event branch so the
 * invariant cannot be missed by a case added later.
 *
 * Deliberately NOT fixed by uppercasing the branch inside the broad
 * extraction: that would also fold stale branch refs into `identifiers` for
 * PRs whose branch and title disagree (#909's branch says `blo-20049` while
 * title and body both name BLO-20467, the issue it actually fixes -- 8 such
 * disagreements across the 175 PRs measured for the tier ordering). Those refs
 * are exactly what the tier ranking exists to keep OUT of ownership; widening
 * the broad set with them would spread that noise to every other consumer to
 * fix a gate problem. Unioning the resolved owners adds the one identifier the
 * tiers already decided was authoritative, and nothing else.
 */
function resolveEventContext(
  eventName: string,
  payload: Record<string, unknown>,
  options: Parameters<typeof resolveEventContextRaw>[2] = {},
): ResolvedEventContext | null {
  const context = resolveEventContextRaw(eventName, payload, options);
  if (!context) return null;
  const owning = context.owningIdentifiers ?? [];
  if (owning.length === 0) return context;
  const identifiers = new Set(context.identifiers);
  for (const identifier of owning) identifiers.add(identifier);
  if (identifiers.size === context.identifiers.length) return context;
  return { ...context, identifiers: Array.from(identifiers) };
}

/**
 * Bind a CI event's Paperclip identifiers from a BRANCH ref (PEN-5834).
 *
 * `check_run`, `check_suite` and `workflow_run` carry no PR title or body, so
 * the branch is the only identifier source they have. Each of them used to read
 * it with `extractPaperclipIdentifiers` alone -- and that pattern is
 * UPPERCASE-only, while every branch this fleet produces is lowercase
 * (`platform/pen-5681-...`, `devops/pen-5747-...`). The three events therefore
 * resolved to zero identifiers on every real PR, so the red-CI author wake
 * (BLO-46732) never fired -- for any seat, on any branch.
 *
 * Measured 2026-11-06 on the four PRs then red on `review`: #3251
 * `platform/blo-46894-...`, #3451 `platform/pen-5681-...`, #3459
 * `devops/pen-5747-...`, #3461 `pen-5684/...` -- 0/4 bound under the general
 * pattern, 4/4 under the branch tier. The existing suite missed it because its
 * fixtures use `fix/BLO-3182-webflow`, an uppercase ref no branchTemplate emits.
 *
 * `extractBranchIdentifiers` is the case-insensitive, segment-anchored tier
 * BLO-20886 made mandatory for branch refs, precisely so that uppercasing a
 * whole branch cannot manufacture owners out of version numbers (`UNDICI-7`
 * from `blo-21612-undici-7.29.0`). It is ADDED to the general extractor rather
 * than replacing it, so a mid-segment uppercase ref that resolved before still
 * resolves: this widens the binding and narrows nothing.
 *
 * This does not multiply wakes. All three events share one head-scoped
 * idempotency key, so the result is still ONE wake per (issue, head) -- red
 * immediately, green only once the head settles -- and the park/terminal
 * suppressions are untouched.
 */
function collectCiBranchIdentifiers(into: Set<string>, branch: string | null | undefined): void {
  for (const id of extractPaperclipIdentifiers(branch)) into.add(id);
  for (const id of extractBranchIdentifiers(branch)) into.add(id);
}

function resolveEventContextRaw(
  eventName: string,
  payload: Record<string, unknown>,
  options: {
    prReviewerBotLogin?: string | null;
    // Invoked when a review request was RECOGNIZED as one but deliberately
    // dropped, so the caller can make the suppression observable (BLO-18273).
    // A callback rather than a logger call inline keeps this function pure and
    // lets the suppression be asserted directly in tests.
    onSuppressedReviewRequest?: (info: {
      repoFullName: string | null;
      prNumber: number | null;
      commentId: number | null;
      commentAuthorLogin: string | null;
      commentUrl: string | null;
      // BLO-21618: three distinct drops share this callback. "missing_marker" is
      // the original BLO-18273 case (bare alias, no marker at all).
      // "marker_disqualified_by_heading" is a marker-bearing agent request
      // whose body ALSO happens to contain a standalone Ally-consolidated-
      // review-heading line (see hasAllyConsolidatedReviewHeading) — the same
      // exclusion that correctly silences Ally's own review echoes also
      // silences this genuine request, and until now did so with zero trace.
      // BLO-33589: "missing_mention" is a marker-bearing agent request that
      // never names the reviewer, so `reviewerRequest` fails on the mention
      // conjunct rather than on the marker one.
      reason: "missing_marker" | "marker_disqualified_by_heading" | "missing_mention";
    }) => void;
    // BLO-23059: invoked when a pull_request_review.submitted delivery was
    // dropped as a Claude Code Review service notice. Separate from
    // onSuppressedReviewRequest because the two describe different objects — a
    // review has no comment id and its own html_url — and because a dropped
    // review kills BOTH the reviewer and the author wake, where a dropped
    // request only ever suppressed the reviewer one. Same rationale for the
    // callback shape: keeps resolveEventContext pure and lets the suppression be
    // asserted directly rather than through a log spy.
    onSuppressedReviewSubmission?: (info: {
      repoFullName: string | null;
      prNumber: number | null;
      reviewAuthorLogin: string | null;
      reviewState: string | null;
      reviewUrl: string | null;
    }) => void;
    // BLO-32381: invoked when a well-formed review-gate escalation marker was
    // dropped because its author is not the allowlisted producer. Its own
    // callback rather than a `reason` on onSuppressedReviewRequest because the
    // two are read for opposite purposes: that one reports a wake that SHOULD
    // have fired, this one reports a wake that should NOT have and covers two
    // very different situations -- a forged marker (working as intended) and the
    // gate's credential having changed (a real escalation now going unrouted).
    // Same callback-not-logger rationale as its siblings: keeps
    // resolveEventContext pure and lets the drop be asserted directly.
    onSuppressedEscalationAuthor?: (info: {
      repoFullName: string | null;
      prNumber: number | null;
      headSha: string;
      commentAuthorLogin: string | null;
      commentAuthorType: string | null;
    }) => void;
    // PEN-3383: invoked when a reviewer-identity comment carried findings-shaped
    // text but no review structure, so it is no longer routed as review
    // feedback. Its own callback for the same reason as its siblings: this file
    // treats an invisible drop as a defect in itself (BLO-18273, BLO-32381), and
    // this one has a specific failure mode worth watching. If Ally's review
    // template ever stops emitting both the consolidated header and the
    // `Reviewed head:` attestation, a REAL comment-shaped review lands here
    // instead, and this is the only trace that would say so.
    onSuppressedReviewFeedback?: (info: {
      repoFullName: string | null;
      prNumber: number | null;
      commentId: number | null;
      commentAuthorLogin: string | null;
      commentUrl: string | null;
    }) => void;
  } = {},
): ResolvedEventContext | null {
  const repository = payload.repository as Record<string, unknown> | undefined;
  const repoFullName = (repository?.full_name as string | undefined) ?? null;

  const collectFromPullRequest = (pr: Record<string, unknown> | undefined) => {
    if (!pr) {
      return {
        ids: [] as string[],
        owning: { owning: [] } as OwningIdentifierResolution,
        number: null as number | null,
        title: null as string | null,
        url: null as string | null,
        headSha: null as string | null,
        authorLogin: null as string | null,
      };
    }
    const head = pr.head as Record<string, unknown> | undefined;
    const branch = head?.ref as string | undefined;
    const title = pr.title as string | undefined;
    const body = pr.body as string | undefined;
    const number = (pr.number as number | undefined) ?? null;
    // BLO-9293: PR author login (`pull_request.user.login`). Drives the reviewer
    // self-review-skip gate — NOT the merged-PR issue↔PR link below, which
    // deliberately keys only on the BLO- ref. A distinct, signed-webhook-sourced
    // fact the reviewer run's free-text "self-review" claim is anchored against.
    const user = pr.user as Record<string, unknown> | undefined;
    return {
      ids: extractPaperclipIdentifiers(branch, title, body),
      owning: resolveOwningPaperclipIdentifiers({ branch, title, body }),
      number,
      title: title ?? null,
      url: githubPrUrl(repoFullName, number, readStringField(pr, "html_url")),
      headSha: readStringField(head, "sha"),
      authorLogin: (user?.login as string | undefined) ?? null,
    };
  };

  switch (eventName) {
    case "check_run": {
      const action = payload.action as string | undefined;
      const checkRun = payload.check_run as Record<string, unknown> | undefined;
      // Only wake on terminal events, not on every status flip during the run.
      if (action !== "completed" || !checkRun) return null;
      const pullRequests = (checkRun.pull_requests as Record<string, unknown>[] | undefined) ?? [];
      const allIds = new Set<string>();
      let firstNumber: number | null = null;
      let firstPrUrl: string | null = null;
      for (const pr of pullRequests) {
        const head = pr.head as Record<string, unknown> | undefined;
        const branch = head?.ref as string | undefined;
        collectCiBranchIdentifiers(allIds, branch);
        const num = pr.number as number | undefined;
        if (firstNumber === null && typeof num === "number") firstNumber = num;
        if (!firstPrUrl) firstPrUrl = githubPrUrl(repoFullName, firstNumber, readStringField(pr, "html_url"));
      }
      const headBranch = checkRun.head_branch as string | undefined;
      collectCiBranchIdentifiers(allIds, headBranch);
      return {
        identifiers: Array.from(allIds),
        wakeReason: "github_check_completed",
        prNumber: firstNumber,
        repoFullName,
        prUrl: githubPrUrl(repoFullName, firstNumber, firstPrUrl),
        eventUrl: readStringField(checkRun, "html_url"),
        headSha: readStringField(checkRun, "head_sha"),
        ciConclusion: readStringField(checkRun, "conclusion"),
        ciCheckRunAppSlug: readStringField(checkRun.app as Record<string, unknown> | undefined, "slug"),
      };
    }
    case "check_suite": {
      const action = payload.action as string | undefined;
      const checkSuite = payload.check_suite as Record<string, unknown> | undefined;
      if (action !== "completed" || !checkSuite) return null;
      const pullRequests = (checkSuite.pull_requests as Record<string, unknown>[] | undefined) ?? [];
      const allIds = new Set<string>();
      let firstNumber: number | null = null;
      let firstPrUrl: string | null = null;
      for (const pr of pullRequests) {
        const head = pr.head as Record<string, unknown> | undefined;
        const branch = head?.ref as string | undefined;
        collectCiBranchIdentifiers(allIds, branch);
        const num = pr.number as number | undefined;
        if (firstNumber === null && typeof num === "number") firstNumber = num;
        if (!firstPrUrl) firstPrUrl = githubPrUrl(repoFullName, firstNumber, readStringField(pr, "html_url"));
      }
      const headBranch = checkSuite.head_branch as string | undefined;
      collectCiBranchIdentifiers(allIds, headBranch);
      return {
        identifiers: Array.from(allIds),
        wakeReason: "github_check_suite_completed",
        prNumber: firstNumber,
        repoFullName,
        prUrl: githubPrUrl(repoFullName, firstNumber, firstPrUrl),
        eventUrl: readStringField(checkSuite, "html_url") ?? readStringField(checkSuite, "url"),
        headSha: readStringField(checkSuite, "head_sha"),
        ciConclusion: readStringField(checkSuite, "conclusion"),
      };
    }
    case "workflow_run": {
      const action = payload.action as string | undefined;
      const workflowRun = payload.workflow_run as Record<string, unknown> | undefined;
      if (action !== "completed" || !workflowRun) return null;
      const pullRequests = (workflowRun.pull_requests as Record<string, unknown>[] | undefined) ?? [];
      const allIds = new Set<string>();
      let firstNumber: number | null = null;
      let firstPrUrl: string | null = null;
      for (const pr of pullRequests) {
        const head = pr.head as Record<string, unknown> | undefined;
        const branch = head?.ref as string | undefined;
        collectCiBranchIdentifiers(allIds, branch);
        const num = pr.number as number | undefined;
        if (firstNumber === null && typeof num === "number") firstNumber = num;
        if (!firstPrUrl) firstPrUrl = githubPrUrl(repoFullName, firstNumber, readStringField(pr, "html_url"));
      }
      const headBranch = workflowRun.head_branch as string | undefined;
      collectCiBranchIdentifiers(allIds, headBranch);
      return {
        identifiers: Array.from(allIds),
        wakeReason: "github_workflow_completed",
        prNumber: firstNumber,
        repoFullName,
        prTitle: readStringField(workflowRun, "display_title"),
        prUrl: githubPrUrl(repoFullName, firstNumber, firstPrUrl),
        eventUrl: readStringField(workflowRun, "html_url"),
        headSha: readStringField(workflowRun, "head_sha"),
        ciConclusion: readStringField(workflowRun, "conclusion"),
      };
    }
    case "issue_comment": {
      const action = payload.action as string | undefined;
      if (action !== "created") return null;
      const issue = payload.issue as Record<string, unknown> | undefined;
      const pullRequestMarker = issue?.pull_request as Record<string, unknown> | undefined;
      // GitHub sends issue_comment for both issues and PRs. Only PR comments
      // can request Ally PR review.
      if (!issue || !pullRequestMarker) return null;
      const comment = payload.comment as Record<string, unknown> | undefined;
      const commentBody = comment?.body as string | undefined;
      const commentUser = comment?.user as Record<string, unknown> | undefined;
      const commentAuthorLogin = (commentUser?.login as string | undefined) ?? null;
      // A comment authored BY the reviewer bot itself can never be a
      // request FOR review -- it can only be a false-positive match on the
      // mention pattern (e.g. a template-completion nudge that greets the
      // bot by its own handle, or the bot's own reply quoting the alias as
      // a backtick-quoted example while explaining something). Without
      // this guard those self-authored matches re-fire
      // github_pr_review_requested indefinitely: observed live on
      // Blockcast/paperclip#583, where the commitperclip gate's own nudge
      // comment and then this bot's own explanatory reply each re-woke the
      // review cycle in turn.
      const commentAuthorIsReviewerBot = isConfiguredPrReviewerAuthor(
        commentAuthorLogin,
        options.prReviewerBotLogin,
      );
      // BLO-18865: the author-scoped guard above also caught every Paperclip
      // AGENT asking for a review, because agent PR comments are posted
      // through the GitHub App under the reviewer bot's own login. An explicit,
      // start-of-body marker re-opens that path for agents while keeping the
      // #583 loop closed — see PR_REVIEWER_AGENT_REQUEST_MARKER_PATTERN for why
      // the anchoring and the review-header exclusion are both load-bearing.
      const agentReviewRequest =
        commentAuthorIsReviewerBot &&
        hasPrReviewerAgentRequestMarker(commentBody) &&
        !hasAllyConsolidatedReviewHeading(commentBody);
      const reviewerRequest =
        (!commentAuthorIsReviewerBot || agentReviewRequest) &&
        hasPrReviewerRequestMention(commentBody);
      const reviewFeedbackVerdict = classifyPrReviewComment(
        commentBody,
        commentAuthorLogin,
        options.prReviewerBotLogin,
      );
      const reviewFeedback = reviewFeedbackVerdict === "actionable";
      // BLO-32381: the review gate's terminal "I have given up" state. See
      // readReviewGateEscalationHeadSha for the marker contract and why the
      // retry marker is deliberately excluded.
      //
      // This is checked LAST and is mutually exclusive with the two above by
      // construction, which matters in one specific direction: an escalation
      // must never be classified as a review REQUEST. Doing so would dispatch a
      // third review pass -- i.e. re-arm the exact retry loop the escalation
      // threshold exists to bound -- and it would do so silently, since the
      // request path posts no issue comment. The gate already holds up its half:
      // it suppresses the `@author` mention when the author login is one the
      // dispatcher reads as a request (`@allyblockcast[bot]` matches the mention
      // pattern, and most PRs in that repo are authored by exactly that
      // identity). So today no escalation body carries a matching mention. That
      // is a property of the gate's body text, though, not of this predicate,
      // and it would break silently if the gate's wording ever changed -- hence
      // the explicit precedence here plus a regression test asserting an
      // escalation is never a request even when its body DOES carry `@ally`.
      //
      // The author guard is the third conjunct and is NOT optional -- see
      // isReviewGateEscalationProducer for why a body-only predicate here is an
      // unbounded agent-wake amplifier, and why the allowlist is exactly one
      // login rather than "any Bot".
      const reviewGateEscalationHeadSha = readReviewGateEscalationHeadSha(commentBody);
      const reviewGateEscalationAuthorAllowed = isReviewGateEscalationProducer(
        commentAuthorLogin,
        (commentUser?.type as string | undefined) ?? null,
      );
      const reviewGateEscalation =
        reviewGateEscalationHeadSha !== null &&
        reviewGateEscalationAuthorAllowed &&
        !reviewFeedback;
      // A well-formed marker from an identity that is not the gate is either an
      // attempt to drive a wake or the gate's credential having changed. Both
      // need to be visible: the first is the abuse this guard exists to stop,
      // the second is a real escalation now going unrouted -- which is the exact
      // silence BLO-32381 was opened about, so it must never fail quietly.
      if (reviewGateEscalationHeadSha !== null && !reviewGateEscalationAuthorAllowed) {
        options.onSuppressedEscalationAuthor?.({
          repoFullName,
          prNumber: typeof issue.number === "number" ? issue.number : null,
          headSha: reviewGateEscalationHeadSha,
          commentAuthorLogin,
          commentAuthorType: (commentUser?.type as string | undefined) ?? null,
        });
      }
      // BLO-18273: the drop above is the one failure mode in this file that is
      // completely invisible. A markerless agent request matches the @ally
      // mention, fails the author guard, is not review feedback either, and
      // falls out of here as `null` — no context, no wake, and (until this
      // callback) not one log line. The requesting agent believes it handed
      // off and ends its run, so the PR waits forever. Report it instead.
      //
      // Scoped narrowly so it stays a signal rather than noise: only a
      // reviewer-bot-authored body that addresses Ally by the BARE `@ally`
      // alias, carries no valid marker, and is NOT the reviewer's own
      // consolidated review output. See PR_REVIEWER_BARE_ALIAS_MENTION_PATTERN
      // for why the bare alias (and not the general mention pattern) is the
      // discriminator: the general one also matches the commitperclip gate's
      // `@allyblockcast[bot]` nudge, whose suppression is correct.
      // BLO-21618: a SECOND invisible drop, sitting right next to the one
      // above. `agentReviewRequest` requires `!hasAllyConsolidatedReviewHeading`
      // so Ally's own posted reviews (which legitimately carry both the bare
      // alias AND the heading) never re-arm the #583 loop — see the guard
      // comment on `agentReviewRequest`. But that same exclusion also disarms
      // a genuine marker-prefixed agent request whose body happens to contain
      // a standalone heading-shaped line (e.g. quoting/describing a prior
      // Ally review while asking for a fresh pass). That request had the
      // marker AND the mention — everything the marker path exists to
      // recognize — and still fell out of here as silent `null`, because the
      // ORIGINAL suppression report (below) deliberately excludes
      // heading-bearing bodies too (to avoid reporting Ally's routine, marker-
      // less reviews as "suppressed requests"). Marker presence is the
      // discriminator that makes the two cases distinguishable: Ally's own
      // output is never marker-prefixed (the marker must be the literal first
      // byte, and Ally's output opens with the heading), so gating on the
      // marker here cannot fire on a genuine self-echo.
      const markerRequestDisqualifiedByHeading =
        commentAuthorIsReviewerBot &&
        hasPrReviewerAgentRequestMarker(commentBody) &&
        hasAllyConsolidatedReviewHeading(commentBody) &&
        hasPrReviewerRequestMention(commentBody);
      // BLO-33589: the THIRD invisible drop, and the last one. `reviewerRequest`
      // is a conjunction of the marker path AND the mention; the two reports
      // above both only ever fire on a body that HAS the mention, so a
      // marker-prefixed agent request that simply never names the reviewer fell
      // out of here as silent `null`. Measured on Blockcast/libmmt 2026-09-11..12:
      // 4 such comments across #436/#442/#444, and on #444 they were the only
      // surviving wake path because the automatic `opened` wake had already been
      // lost, so the PR sat 10h06m with zero reviews.
      //
      // Cannot reclassify either existing report: `hasPrReviewerBareAliasMention`
      // is a strict subset of `hasPrReviewerRequestMention` (bare `@ally` matches
      // both patterns), so `!hasPrReviewerRequestMention` excludes the
      // missing_marker branch, and `markerRequestDisqualifiedByHeading` requires
      // the mention outright. Not gated on the heading: Ally's own output is
      // never marker-prefixed (the marker must be the literal first byte), so
      // this cannot fire on a self-echo whether or not a heading is present —
      // and a marker+heading body with no mention is blocked by the missing
      // mention first, which is the actionable half.
      const markerRequestMissingMention =
        commentAuthorIsReviewerBot &&
        hasPrReviewerAgentRequestMarker(commentBody) &&
        !hasPrReviewerRequestMention(commentBody);
      // Exhaustive over bot-authored bodies that do NOT wake the reviewer, by
      // (marker, mention, heading):
      //   marker=0, mention=1            -> missing_marker (BLO-18273)
      //   marker=1, mention=1, heading=1 -> marker_disqualified_by_heading (BLO-21618)
      //   marker=1, mention=0            -> missing_mention (BLO-33589)
      //   marker=0, mention=0            -> INTENTIONALLY UNLOGGED. Addresses
      //     nobody and carries no marker: an ordinary PR comment, not a dropped
      //     request. Reporting it would log every bot comment in the repo.
      //   marker=0, mention=1 via the LONG login only (`@allyblockcast[bot]`,
      //     not bare `@ally`) -> INTENTIONALLY UNLOGGED. That is the
      //     commitperclip template gate greeting the bot account; suppressing it
      //     is the fix for the #583 loop, not a lost handoff. See
      //     PR_REVIEWER_BARE_ALIAS_MENTION_PATTERN.
      // (marker=1, mention=1, heading=0 is the waking path and reaches neither
      // report, by construction.)
      //
      // Scope note, measured 2026-09-13: the BLO-33589 sweep reported 4
      // marker-without-mention comments on Blockcast/libmmt in the window. Three
      // are bot-authored (#442 once, #444 twice) and are what the new branch
      // covers. The fourth, on #436 at 2026-09-11T03:21:04Z, was authored by the
      // HUMAN `kkroo`. A human's marker-only body is dropped for the same reason
      // (the mention is the missing conjunct) but was never in the author-guard
      // suppression class this callback reports on — every reason here is
      // prefixed `reviewer_bot_authored_`. Left uncovered deliberately rather
      // than by oversight; widening the callback to non-bot authors is a
      // separate decision with a different blast radius.
      if (!reviewerRequest && !reviewFeedback) {
        if (
          commentAuthorIsReviewerBot &&
          hasPrReviewerBareAliasMention(commentBody) &&
          !hasAllyConsolidatedReviewHeading(commentBody)
        ) {
          options.onSuppressedReviewRequest?.({
            repoFullName,
            prNumber: (issue.number as number | undefined) ?? null,
            commentId: (comment?.id as number | undefined) ?? null,
            commentAuthorLogin,
            commentUrl: readStringField(comment, "html_url"),
            reason: "missing_marker",
          });
        } else if (markerRequestDisqualifiedByHeading) {
          options.onSuppressedReviewRequest?.({
            repoFullName,
            prNumber: (issue.number as number | undefined) ?? null,
            commentId: (comment?.id as number | undefined) ?? null,
            commentAuthorLogin,
            commentUrl: readStringField(comment, "html_url"),
            reason: "marker_disqualified_by_heading",
          });
        } else if (markerRequestMissingMention) {
          options.onSuppressedReviewRequest?.({
            repoFullName,
            prNumber: (issue.number as number | undefined) ?? null,
            commentId: (comment?.id as number | undefined) ?? null,
            commentAuthorLogin,
            commentUrl: readStringField(comment, "html_url"),
            reason: "missing_mention",
          });
        }
      }
      // BLO-23395: a merge-queue eviction notice is its own actionable
      // signal, independent of the reviewer-request/feedback detection above
      // (it is not authored by the reviewer bot at all).
      const mergeQueueEvictionNotice =
        commentAuthorLogin === MERGE_QUEUE_EVICTION_BOT_LOGIN && hasMergeQueueEvictionMarker(commentBody);
      // PEN-3383: report the structureless-feedback drop only when it actually
      // changes the outcome — i.e. when nothing else claims this delivery. A
      // body that is also a review REQUEST or an ESCALATION still produces a
      // context on those paths and loses nothing, and reporting it there would
      // make this signal noise instead of the template-drift alarm it exists to
      // be.
      //
      // `mergeQueueEvictionNotice` is deliberately NOT a term here: the verdict
      // can only be `suppressed_unstructured` for the configured reviewer
      // identity (classifyPrReviewComment), and an eviction notice is authored
      // by github-actions[bot], so the conjunction is unreachable. Adding it
      // would assert a coupling that does not exist.
      if (
        reviewFeedbackVerdict === "suppressed_unstructured" &&
        !reviewerRequest &&
        !reviewGateEscalation
      ) {
        options.onSuppressedReviewFeedback?.({
          repoFullName,
          prNumber: (issue.number as number | undefined) ?? null,
          commentId: (comment?.id as number | undefined) ?? null,
          commentAuthorLogin,
          commentUrl: readStringField(comment, "html_url"),
        });
      }
      if (!reviewerRequest && !reviewFeedback && !reviewGateEscalation && !mergeQueueEvictionNotice)
        return null;
      // BLO-9293: on a PR's issue_comment payload, `issue.user.login` is the PR
      // author (the comment author is `comment.user.login`, captured separately).
      const issueUser = issue.user as Record<string, unknown> | undefined;
      const prNumber = (issue.number as number | undefined) ?? null;
      const prUrl = githubPrUrl(repoFullName, prNumber, readStringField(issue, "html_url"));
      const commentUrl = readStringField(comment, "html_url");
      const issueTitle = issue.title as string | undefined;
      const issueBody = issue.body as string | undefined;
      // Owning resolution deliberately excludes commentBody: the comment is
      // the @ally ASK that triggered this event, not an ownership claim about
      // the PR (see resolveOwningPaperclipIdentifiers). No branch tier here
      // either -- issue_comment payloads don't carry pull_request.head.ref --
      // so this path relies on title, a closing-keyword body line, or (BLO-21312)
      // a non-closing house-reference body line (Issue:/Paperclip task:/etc.).
      const owning = resolveOwningPaperclipIdentifiers({ title: issueTitle, body: issueBody });
      return {
        // BLO-23267: identifiers used to MATCH a Paperclip issue must come
        // only from the PR's own title/body (`issue.title`/`issue.body` here
        // -- GitHub's issue_comment payload calls the PR "issue"), never from
        // the free-text comment body. paperclip-identifiers.ts's own operator
        // guard says PR->issue attribution keys on branch/title/body and
        // nothing else; commentBody used to be folded in here too, which let
        // an identifier mentioned only in REVIEW PROSE (e.g. a reviewer
        // narrating an unrelated incident as background) attribute a
        // Changes-Requested wake to that unrelated issue. Live case: Ally's
        // comment on Blockcast/paperclip#1125 narrated the BLO-20775 stall as
        // motivation, and the substring match alone fired a wake on
        // BLO-20775 even though #1125 has nothing to do with it -- its own
        // linked issue (BLO-19497) is carried correctly via issue.body/title.
        // commentBody is still returned below for display/logging, just not
        // fed into matching.
        identifiers: extractPaperclipIdentifiers(
          issue.title as string | undefined,
          issue.body as string | undefined,
        ),
        owningIdentifiers: owning.owning,
        // Escalation and merge-queue eviction are mutually exclusive by
        // construction — both markers are anchored at byte 0, so a body can
        // lead with only one — which is why their relative order here is
        // immaterial. Both must outrank `reviewerRequest`.
        //
        // Escalation takes precedence over `reviewerRequest` deliberately, and
        // this ternary is the whole enforcement of "an escalation never
        // dispatches a review": shouldFirePrReviewerWake keys on wakeReason
        // membership, and `github_pr_review_gate_escalation` is not in that set,
        // so winning here is what keeps the reviewer wake from firing. See the
        // reviewGateEscalation comment above for why relying on the gate's
        // mention suppression instead would be a silent coupling.
        wakeReason: reviewGateEscalation
          ? "github_pr_review_gate_escalation"
          : mergeQueueEvictionNotice
            ? "github_pr_merge_queue_evicted"
            : reviewerRequest
              ? "github_pr_review_requested"
              : "github_pr_review_feedback",
        prNumber,
        repoFullName,
        // An issue_comment payload carries no `pull_request.head.sha` (see the
        // note at the top of this file), which is exactly why the gate puts the
        // head in the marker. It is the head the gate ESCALATED, not necessarily
        // the head now -- the heartbeat directive already warns that a wake's
        // head may be superseded.
        //
        // Keyed on the GUARDED classification, not on the parsed marker. A
        // marker-led body that is also actionable feedback (reachable from any
        // author: isReviewShapedPrComment is line-anchored but carries no author
        // requirement) resolves as `github_pr_review_feedback`, and on
        // that path the head must come from the live-head lookup in the route
        // (`resolvePrReviewHeadSha`), which only runs when `headSha` is absent.
        // Spreading the marker head here would hand a comment-body-supplied SHA
        // to a feedback wake AND suppress the lookup that exists to prevent it.
        ...(reviewGateEscalation && reviewGateEscalationHeadSha
          ? { headSha: reviewGateEscalationHeadSha }
          : {}),
        prTitle: issueTitle ?? null,
        prUrl,
        eventUrl: commentUrl ?? prUrl,
        commentId: (comment?.id as number | undefined) ?? null,
        commentBody: clampReviewBody(commentBody),
        // Classified off the RAW comment body, before clampReviewBody above.
        reviewReRaisesPriorFinding: bodyReRaisesPriorFinding(commentBody),
        commentAuthorLogin,
        prAuthorLogin: (issueUser?.login as string | undefined) ?? null,
        commentUrl,
      };
    }
    case "pull_request_review": {
      const action = payload.action as string | undefined;
      // Only "submitted" advances state; "edited"/"dismissed" don't usually
      // need a wake.
      if (action !== "submitted") return null;
      const pr = payload.pull_request as Record<string, unknown> | undefined;
      const collected = collectFromPullRequest(pr);
      const review = payload.review as Record<string, unknown> | undefined;
      const rawReviewBody = (review?.body as string | null | undefined) ?? null;
      const reviewBody = clampReviewBody(rawReviewBody);
      const reviewState = (review?.state as string | undefined) ?? null;
      const reviewUser = review?.user as Record<string, unknown> | undefined;
      const reviewAuthorLogin = (reviewUser?.login as string | undefined) ?? null;
      const reviewAuthorType = (reviewUser?.type as string | undefined) ?? null;
      const reviewUrl = readStringField(review, "html_url");
      const reviewIdRaw = review?.id;
      const reviewId = typeof reviewIdRaw === "number" ? reviewIdRaw : null;
      // Review finding (PR #1125): `review.commit_id` is the exact,
      // immutable commit this review was submitted against. Falling back to
      // `pull_request.head.sha` (collected.headSha) is only correct if the
      // branch hasn't advanced between the review being submitted and this
      // webhook being processed -- otherwise the "Reviewed head SHA" line
      // this drives labels feedback against a commit the reviewer never saw,
      // defeating the stale-review signal it exists to provide.
      const reviewCommitId = readStringField(review, "commit_id");
      // BLO-23059: drop the Claude Code Review paused/disabled org-settings
      // notice before it becomes a wake. See isClaudeCodeReviewServiceNotice for
      // why this is dropped at the event rather than filtered at either wake
      // site, and for the three conditions that keep a terse human review safe.
      if (isClaudeCodeReviewServiceNotice(rawReviewBody, reviewState, reviewAuthorLogin, reviewAuthorType)) {
        options.onSuppressedReviewSubmission?.({
          repoFullName,
          prNumber: collected.number,
          reviewAuthorLogin,
          reviewState,
          reviewUrl,
        });
        return null;
      }
      const reviewActionability = classifyPrReviewActionability(rawReviewBody, reviewState);
      return {
        identifiers: collected.ids,
        owningIdentifiers: collected.owning.owning,
        wakeReason: "github_pr_review_submitted",
        prNumber: collected.number,
        repoFullName,
        prTitle: collected.title,
        prUrl: collected.url,
        eventUrl: reviewUrl ?? collected.url,
        headSha: reviewCommitId ?? collected.headSha,
        prAuthorLogin: collected.authorLogin,
        reviewBody,
        reviewActionability,
        reviewReRaisesPriorFinding: bodyReRaisesPriorFinding(rawReviewBody),
        reviewState,
        reviewId,
        reviewAuthorLogin,
        reviewUrl,
      };
    }
    case "pull_request": {
      const action = payload.action as string | undefined;
      // Wake on the events that change reviewer expectations: opened (CI
      // starts), reopened (manual retry / renewed review signal),
      // ready_for_review (draft -> ready), converted_to_draft (ready -> draft),
      // synchronize (author pushed a fixup after an earlier review), closed
      // (merged or abandoned).
      //
      // synchronize fires once per push. We don't fan out one reviewer run per
      // push: queued reviewer runs are coalesced by the PR-scoped task key, and
      // GitHub redeliveries dedup by delivery-scoped idempotency. A running
      // reviewer already snapshotted an older head, so the first synchronize
      // that arrives while it runs gets its own queued follow-up.
      // See shouldFirePrReviewerWake / buildPrReviewerTaskKey /
      // buildPrReviewerWakeIdempotencyKey.
      // enqueued/dequeued (BLO-35779) are admitted for their WORK PRODUCT only,
      // not for a wake: they are the sole per-PR evidence that a merge queue is
      // carrying the PR, and the productivity detector's PR-freshness clock is
      // otherwise blind to a queued PR (its head deliberately cannot move —
      // pushing ejects it). Neither reason appears in shouldFirePrReviewerWake's
      // set, and both are added to suppressAuthorWake below, so admitting them
      // adds rows and no runs.
      //
      // labeled/unlabeled (PEN-5747) are admitted on the SAME idiom, with one
      // addition. A label placement previously could not reach Paperclip by any
      // route at all: it died here at `return null`, and the generic carriers
      // that might have substituted (`workflow_run`, `check_run`) bind their
      // identifiers from the branch with the uppercase-only
      // `extractPaperclipIdentifiers`, which this fleet's lowercase branches
      // (`pen-4874-landing-hold-marker`) never match — so they resolve to
      // `no_paperclip_identifier` instead. `pull_request` is the one event
      // without that defect: `collectFromPullRequest` also calls
      // `resolveOwningPaperclipIdentifiers`, whose branch-aware tier is
      // case-insensitive, and the previously-linked-PR fallback is gated on
      // `eventName === "pull_request"` exactly.
      //
      // The addition is that these two are NOT uniformly wake-suppressed. They
      // are suppressed BY DEFAULT and re-admitted for a wake only when the
      // label is in WAKE_DRIVING_PULL_REQUEST_LABELS — see suppressAuthorWake
      // below. That split is the point: RECORDING a placement is always worth
      // it and is most of what is wanted here, while INTERRUPTING on one is
      // narrow and must stay allowlisted. Neither reason is in
      // shouldFirePrReviewerWake's set, so no label can ever spend a review
      // pass regardless of the allowlist.
      if (
        action !== "opened" &&
        action !== "reopened" &&
        action !== "ready_for_review" &&
        action !== "converted_to_draft" &&
        action !== "synchronize" &&
        action !== "enqueued" &&
        action !== "dequeued" &&
        action !== "labeled" &&
        action !== "unlabeled" &&
        action !== "closed"
      ) return null;
      const pr = payload.pull_request as Record<string, unknown> | undefined;
      const collected = collectFromPullRequest(pr);
      const reasonByAction: Record<string, string> = {
        opened: "github_pr_opened",
        reopened: "github_pr_reopened",
        ready_for_review: "github_pr_ready_for_review",
        converted_to_draft: "github_pr_converted_to_draft",
        synchronize: "github_pr_synchronized",
        enqueued: "github_pr_enqueued",
        dequeued: "github_pr_dequeued",
        labeled: "github_pr_labeled",
        unlabeled: "github_pr_unlabeled",
        closed: "github_pr_closed",
      };
      const head = pr?.head as Record<string, unknown> | undefined;
      const merged = pr?.merged === true;
      return {
        identifiers: collected.ids,
        owningIdentifiers: collected.owning.owning,
        wakeReason: reasonByAction[action] ?? "github_pull_request",
        prNumber: collected.number,
        repoFullName,
        prTitle: collected.title,
        prUrl: collected.url,
        eventUrl: collected.url,
        headSha: collected.headSha,
        prPreviousHeadSha: readStringField(payload, "before"),
        prAuthorLogin: collected.authorLogin,
        prDraft: pr?.draft === true,
        // Merge metadata for forward-capture. additions/deletions are present
        // on the pull_request payload; per-file authored-LOC needs a follow-up
        // pulls/{n}/files fetch (enrichment), so it is not read here.
        prMerged: action === "closed" ? merged : undefined,
        prMergedAt: readStringField(pr, "merged_at"),
        prMergeCommitSha: readStringField(pr, "merge_commit_sha"),
        prUpdatedAt: readStringField(pr, "updated_at"),
        prAdditions: typeof pr?.additions === "number" ? (pr.additions as number) : null,
        prDeletions: typeof pr?.deletions === "number" ? (pr.deletions as number) : null,
        prBranch: (head?.ref as string | undefined) ?? null,
        // PEN-2370: externally-authored, same exposure shape as reviewBody /
        // commentBody. It bypasses clampReviewBody, so it needs the scrub here.
        prBody: redactExternalBody(pr?.body as string | undefined),
        prAction: action,
        prState: readStringField(pr, "state"),
        // PEN-5747. `label` is present only on labeled/unlabeled; reading it
        // unconditionally is harmless and keeps the shape uniform.
        prLabelName: readStringField(readNestedRecord(payload, ["label"]), "name"),
        prSenderLogin: readStringField(readNestedRecord(payload, ["sender"]), "login"),
      };
    }
    default:
      return null;
  }
}

// Dependabot remediation wake. GitHub severity scale, weakest -> strongest.
const DEPENDABOT_SEVERITY_RANK: Record<string, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

type DependabotAlertContext = {
  action: "created" | "reintroduced" | "reopened" | "fixed" | "dismissed" | "auto_dismissed";
  alertNumber: number;
  severity: string;
  packageName: string | null;
  ecosystem: string | null;
  manifestPath: string | null;
  ghsaId: string | null;
  cveId: string | null;
  summary: string | null;
  vulnerableRange: string | null;
  patchedVersion: string | null;
  alertUrl: string | null;
  dismissalReason: string | null;
  dismissalComment: string | null;
};

// created: brand-new advisory match; reintroduced: a previously-fixed alert
// came back (regression); reopened: a human reversed a dismissal. The
// terminal actions (fixed / dismissed / auto_dismissed) need no work. Exported
// as a standalone predicate (rather than folded into resolveDependabotAlertContext)
// so the webhook route can tell "not actionable" (silently ignore) apart from
// "actionable but the payload didn't parse" (durable diagnostic, BLO-16319).
function isActionableDependabotAlertAction(
  action: string | undefined,
): action is "created" | "reintroduced" | "reopened" {
  return action === "created" || action === "reintroduced" || action === "reopened";
}

function isTerminalDependabotAlertAction(
  action: string | undefined,
): action is "fixed" | "dismissed" | "auto_dismissed" {
  return action === "fixed" || action === "dismissed" || action === "auto_dismissed";
}

function resolveDependabotAlertContext(
  payload: Record<string, unknown>,
): DependabotAlertContext | null {
  const action = payload.action as string | undefined;
  if (!isActionableDependabotAlertAction(action) && !isTerminalDependabotAlertAction(action)) return null;
  const alert = payload.alert as Record<string, unknown> | undefined;
  if (!alert || typeof alert.number !== "number") return null;
  const advisory = alert.security_advisory as Record<string, unknown> | undefined;
  const vulnerability = alert.security_vulnerability as Record<string, unknown> | undefined;
  const dependency = alert.dependency as Record<string, unknown> | undefined;
  const pkg = (vulnerability?.package ?? dependency?.package) as Record<string, unknown> | undefined;
  const firstPatched = vulnerability?.first_patched_version as Record<string, unknown> | undefined;
  const dismissalReason =
    typeof alert.dismissed_reason === "string" && alert.dismissed_reason.trim()
      ? alert.dismissed_reason.trim()
      : null;
  const dismissalComment =
    typeof alert.dismissed_comment === "string" && alert.dismissed_comment.trim()
      ? alert.dismissed_comment.trim()
      : null;
  const severity =
    typeof vulnerability?.severity === "string"
      ? vulnerability.severity
      : typeof advisory?.severity === "string"
        ? advisory.severity
        : "unknown";
  return {
    action,
    alertNumber: alert.number as number,
    severity,
    packageName: (pkg?.name as string | undefined) ?? null,
    ecosystem: (pkg?.ecosystem as string | undefined) ?? null,
    manifestPath: (dependency?.manifest_path as string | undefined) ?? null,
    ghsaId: (advisory?.ghsa_id as string | undefined) ?? null,
    cveId: (advisory?.cve_id as string | undefined) ?? null,
    summary: (advisory?.summary as string | undefined) ?? null,
    vulnerableRange: (vulnerability?.vulnerable_version_range as string | undefined) ?? null,
    patchedVersion: (firstPatched?.identifier as string | undefined) ?? null,
    alertUrl: (alert.html_url as string | undefined) ?? null,
    dismissalReason,
    dismissalComment,
  };
}

// BLO-16319: the dependabot wake used to fire with rich alert data buried in
// contextSnapshot fields that nothing ever rendered into the agent's prompt —
// no Paperclip issue meant no PAPERCLIP_TASK_ID, no `getIssueExecutionContext`
// lookup, and no task markdown, so the agent woke with an empty task and fell
// back to whatever workspace its last session happened to leave behind. Every
// actionable alert now gets (or reuses) a real, assigned Paperclip issue whose
// title/description carry every field GitHub gave us, and the wake sets
// contextSnapshot.issueId so the existing issue-wake plumbing takes over.
// GITHUB_DEPENDABOT_ALERT_ORIGIN_KIND / GITHUB_DEPENDABOT_WEBHOOK_DIAGNOSTIC_ORIGIN_KIND
// and the diagnostic-issue helper live in dependabot-alert-issues.ts (BLO-16446:
// shared with heartbeat.ts's stale-wake backfill).

const DEPENDABOT_SEVERITY_TO_ISSUE_PRIORITY: Record<string, "critical" | "high" | "medium" | "low"> = {
  critical: "critical",
  high: "high",
  medium: "medium",
  low: "low",
};

async function getAgentCompanyId(db: Db, agentId: string): Promise<string | null> {
  return db
    .select({ companyId: agents.companyId })
    .from(agents)
    .where(eq(agents.id, agentId))
    .then((rows) => rows[0]?.companyId ?? null);
}

function buildDependabotAlertIssueBody(input: {
  repoFullName: string;
  alert: DependabotAlertContext;
}): string {
  const { repoFullName, alert } = input;
  const advisory = [alert.ghsaId, alert.cveId].filter(Boolean).join(" / ") || "unknown";
  const alertUrl = alert.alertUrl ?? `https://github.com/${repoFullName}/security/dependabot/${alert.alertNumber}`;
  return [
    `A Dependabot security alert (\`${alert.action}\`) fired on \`${repoFullName}\`.`,
    "",
    "## Alert",
    `- Repository: \`${repoFullName}\``,
    `- Alert number: #${alert.alertNumber}`,
    `- Alert URL: ${alertUrl}`,
    `- Severity: ${alert.severity}`,
    `- Package: ${alert.packageName ?? "unknown"}${alert.ecosystem ? ` (${alert.ecosystem})` : ""}`,
    `- Manifest path: ${alert.manifestPath ?? "unknown"}`,
    `- Advisory: ${advisory}`,
    `- Vulnerable range: ${alert.vulnerableRange ?? "unknown"}`,
    `- Patched version: ${alert.patchedVersion ?? "unknown"}`,
    ...(alert.summary ? ["", alert.summary] : []),
    "",
    "## Acceptance criteria",
    `- Remediation path: the default-branch manifest${alert.manifestPath ? ` \`${alert.manifestPath}\`` : ""} in \`${repoFullName}\` resolves ${alert.packageName ?? "the dependency"} at ${alert.patchedVersion ?? "a patched version"} or newer, outside the vulnerable range ${alert.vulnerableRange ?? "reported above"}, and the evidence cites advisory ${advisory}. A GitHub alert-state receipt is sufficient but not required.`,
    `- Dismissal path: a documented dismissal reason is recorded, and either a terminal dismissal webhook receipt on this issue or direct terminal-state observation from GitHub shows the alert is dismissed for advisory ${advisory}.`,
    "",
    "## Verifying signal",
    "Any ONE of the following is sufficient and complete evidence. You do not need all of them, and none of them is mandatory on its own:",
    `1. The default-branch manifest${alert.manifestPath ? ` \`${alert.manifestPath}\`` : ""} in \`${repoFullName}\` resolves ${alert.packageName ?? "the dependency"} at ${alert.patchedVersion ?? "a patched version"} or newer, outside the vulnerable range ${alert.vulnerableRange ?? "reported above"}, with advisory ${advisory} cited in the evidence.`,
    `2. ${alertUrl} shows \`state: fixed\` for advisory ${advisory}.`,
    `3. A documented dismissal reason is recorded, and either a terminal dismissal webhook receipt on this issue or ${alertUrl} shows \`state: dismissed\` for advisory ${advisory}.`,
    "",
    "Branch 1 is fully agent-executable through the repository contents API and is the expected path. Do NOT require a screenshot of the alert page, and do NOT treat an authenticated-UI observation as the only admissible evidence: branches 2 and 3 are alternatives to branch 1, never prerequisites for it.",
    "",
    "## Note on the Dependabot Alerts REST API (operational, not evidentiary)",
    "Every field under **Alert** above comes from this delivery's GitHub webhook payload. Do NOT call the GitHub Dependabot Alerts REST API to re-derive them: some repositories return `403 Dependabot alerts are disabled for this repository` on that endpoint even though the webhook still fires. Treat that 403 as expected and work from this issue instead of chasing the API.",
    "",
    "This note is scoped to re-deriving the metadata fields above. It is NOT an evidentiary standard: it does not restrict which **Verifying signal** branch you may use, and it does not forbid the repository contents API. It does rule out one specific query as state evidence -- see the next section.",
    "",
    "## Alert state may be unreadable, and the unreadable case LOOKS LIKE ZERO",
    "Branches 2 and 3 can each be satisfied two ways, and only one of the two needs a credential. **A terminal dismissal webhook receipt already on this issue is sufficient evidence on its own.** The receipt is pushed to us by the HMAC-verified Dependabot delivery, not polled, so producing it needs no permission, no token and no API call. If one is already on this issue, use it and close: nothing in this section applies to you, and you must NOT escalate on the grounds that you lack a permission.",
    "",
    "Observing terminal state *by querying GitHub directly* is the other way, and that read needs the `Dependabot alerts` repository permission (GitHub App) or the `security_events` scope (classic PAT). When no credential available to you holds it, the two read paths fail in **different** ways and only one fails loudly:",
    `- REST \`GET /repos/${repoFullName}/dependabot/alerts/${alert.alertNumber}\` returns a visible \`403\`: \`Resource not accessible by integration\` for an App installation, \`You are not authorized to perform this operation.\` for a PAT missing the scope. Both differ from the \`Dependabot alerts are disabled for this repository\` variant above -- these mean the credential lacks the permission, not that the repository has the feature switched off.`,
    "- GraphQL `repository.vulnerabilityAlerts` returns **`totalCount: 0` with no `errors` block**: an unerrored empty connection, indistinguishable from a repository that genuinely has no alerts. Zero across `[OPEN, FIXED, DISMISSED, AUTO_DISMISSED]` on a repository that demonstrably has alerts is the signature of the permission gap.",
    "",
    "So do NOT use `vulnerabilityAlerts` as terminal-state evidence, and do NOT close this issue on a zero it returns. An absence-shaped answer from a permission-gated source means UNKNOWN, never NONE. Closing on that zero is a silent false-green on security work.",
    "",
    "## When branch 1 is unsatisfiable (phantom alerts)",
    `If the manifest named above no longer exists on the default branch there is no code change to make and branch 1 cannot be satisfied. Confirm with \`GET /repos/${repoFullName}/contents/${alert.manifestPath ?? "{manifest_path}"}\` returning \`404\`, then:`,
    `1. Establish whether a patched version is what the repository actually resolves, via \`GET /repos/${repoFullName}/dependency-graph/sbom\`. That endpoint needs only \`contents: read\`, so it answers when the alerts API does not, and it is repository-wide rather than per-manifest -- which is exactly what the phantom case needs. Compare the **minimum** resolved version across every entry for ${alert.packageName ?? "the dependency"} against the vulnerable range, never the common case: a summary over hundreds of packages hides a single outlier, and the outlier is the whole question.`,
    `2. Read the SBOM's limits before you conclude anything from it. It is generated from the **same GitHub dependency graph that generates these alerts**, so it cannot distinguish a live dependency from a phantom one -- a stale entry appears in both, which is *why* the alert keeps firing. Use it to establish that a patched version is present; never to establish that a vulnerable one is real. SBOM metadata will not settle that for you: \`filesAnalyzed\` is \`false\` and \`downloadLocation\` is \`NOASSERTION\` for essentially every entry, so neither field discriminates. The only reliable check is whether a tracked file on the default branch pins the version at all (\`GET /search/code?q=<version>+repo:${repoFullName}\`, plus the manifests themselves). An entry no tracked file pins is a phantom.`,
    "3. Escalate to a repository admin instead of treating it as code work, and say on this issue that you are doing so. Only an admin can rebuild the repository's dependency graph (the durable fix when a deleted manifest keeps getting re-indexed) or dismiss the alert in the GitHub UI. Do NOT close this issue as a substitute for dismissal, and do NOT poll for a state change: neither action moves alert state, and a dismissal an agent cannot perform will not happen on a timer.",
  ].join("\n");
}

function isUniqueDependabotAlertConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    code?: string;
    constraint?: string;
    constraint_name?: string;
    message?: string;
    cause?: unknown;
  };
  const direct =
    typeof candidate.code === "string" ||
    typeof candidate.constraint === "string" ||
    typeof candidate.constraint_name === "string"
      ? candidate
      : candidate.cause && typeof candidate.cause === "object"
        ? (candidate.cause as typeof candidate)
        : null;
  if (!direct) return false;
  return (
    direct.code === "23505" &&
    (direct.constraint === "issues_active_dependabot_alert_uq" ||
      direct.constraint_name === "issues_active_dependabot_alert_uq" ||
      (typeof direct.message === "string" && direct.message.includes("issues_active_dependabot_alert_uq")))
  );
}

// BLO-28981: a re-fire arriving for an alert whose previous cycle was already
// adjudicated and closed. The body is deliberately short -- the reopened row
// already carries the previous cycle's comments and receipts, which is the
// whole point of reopening rather than filing a fresh row. What it must add is
// (a) that this is a *repeat*, not a first sighting, (b) which delivery
// re-fired it, and (c) pointers to any earlier sibling rows that predate the
// reopen behaviour, so the full adjudication chain is reachable from the one
// surviving row.
function buildDependabotRefireComment(input: {
  repoFullName: string;
  alert: DependabotAlertContext;
  deliveryId: string | null;
  reopenedFromStatus: string;
  priorAdjudications: { identifier: string | null; status: string; completedAt: Date | null }[];
}): string {
  const alertUrl =
    input.alert.alertUrl ??
    `https://github.com/${input.repoFullName}/security/dependabot/${input.alert.alertNumber}`;
  const priorLines = input.priorAdjudications.length
    ? [
        "",
        `## Earlier rows for this same alert (${input.priorAdjudications.length})`,
        ...input.priorAdjudications.map((prior) => {
          const closedAt = prior.completedAt ? prior.completedAt.toISOString() : "close time not recorded";
          return `- ${prior.identifier ?? "(no identifier)"} — \`${prior.status}\`, ${closedAt}`;
        }),
        "",
        "Read those before re-investigating: this alert has been adjudicated before, and the previous conclusion very likely still applies.",
      ]
    : [];
  return [
    `[github-dependabot-refire] GitHub re-fired this alert (\`${input.alert.action}\`) after it was closed as \`${input.reopenedFromStatus}\`.`,
    "",
    "This issue was **reopened in place** rather than refiled, so every comment above is the prior adjudication of this same alert.",
    `- Repository: \`${input.repoFullName}\``,
    `- Alert: [#${input.alert.alertNumber}](${alertUrl})`,
    `- Action: \`${input.alert.action}\``,
    `- Severity: ${input.alert.severity}`,
    // The reopened row keeps the PREVIOUS cycle's title and description, so if
    // the advisory moved between cycles those quote stale values. Carrying the
    // current range/patched version here is what corrects them.
    `- Vulnerable range: ${input.alert.vulnerableRange ?? "not provided in the webhook payload"}`,
    `- Patched version: ${input.alert.patchedVersion ?? "not provided in the webhook payload"}`,
    `- GitHub delivery: \`${input.deliveryId ?? "unavailable"}\``,
    ...priorLines,
    "",
    "If the earlier adjudication still holds, close this issue again citing it — do not repeat the investigation. If the dependency genuinely regressed, remediate as normal.",
  ].join("\n");
}

// BLO-28981: a re-fire arriving for an alert whose newest row was `cancelled`.
// Cancelling an alert issue is a deliberate human act meaning "stop
// re-adjudicating this" -- the exact lever BLO-28864's phantom `fbinternal`
// alerts need. So the row is left cancelled and NOT re-queued; this comment is
// the audit trail that the re-fire arrived and was deliberately suppressed,
// rather than lost.
function buildDependabotSuppressedRefireComment(input: {
  repoFullName: string;
  alert: DependabotAlertContext;
  deliveryId: string | null;
  cancelledAt: Date | null;
}): string {
  const alertUrl =
    input.alert.alertUrl ??
    `https://github.com/${input.repoFullName}/security/dependabot/${input.alert.alertNumber}`;
  const cancelledAt = input.cancelledAt ? input.cancelledAt.toISOString() : "cancel time not recorded";
  return [
    `[github-dependabot-refire-suppressed] GitHub re-fired this alert (\`${input.alert.action}\`), and it was **not** re-queued.`,
    "",
    `This issue was cancelled (${cancelledAt}), which this intake treats as a standing decision to stop re-adjudicating this alert. No new issue was filed and no agent was woken.`,
    `- Repository: \`${input.repoFullName}\``,
    `- Alert: [#${input.alert.alertNumber}](${alertUrl})`,
    `- Action: \`${input.alert.action}\``,
    `- Severity: ${input.alert.severity}`,
    `- Vulnerable range: ${input.alert.vulnerableRange ?? "not provided in the webhook payload"}`,
    `- Patched version: ${input.alert.patchedVersion ?? "not provided in the webhook payload"}`,
    `- GitHub delivery: \`${input.deliveryId ?? "unavailable"}\``,
    "",
    "To start taking this alert again, move this issue out of `cancelled` (or close it as `done` instead) — the next re-fire will then reopen it normally.",
  ].join("\n");
}

// Finds the open issue for this alert (originId is the stable
// `github-dependabot:<repo>#<alertNumber>` key), or creates one. A
// `reintroduced`/`reopened` redelivery for an alert that already has an open
// issue reuses it rather than spawning a duplicate remediation run — the
// Release Engineer sees one issue per alert to comment on and dedupe against,
// per BLO-16319's verifying signal.
//
// BLO-28981: when there is no open issue but the same originId has already
// been adjudicated and closed, reopen the most recent terminal row instead of
// minting a fresh one. `issues_active_dependabot_alert_uq` only constrains
// non-terminal rows, so nothing stopped the intake from stacking a new
// full-weight issue per re-fire cycle (measured: 24 rows across 8 originIds on
// `Blockcast/magma`). Reopening keeps exactly one row per alert forever and,
// more importantly, keeps the prior adjudication attached to it — the next
// agent to pick it up reads why this was closed last time instead of starting
// cold. The wake still fires against the returned issue id, so a dependency
// that was genuinely fixed and then regressed still reaches an assignee; this
// changes which row the signal lands on, never whether it lands.
//
// `cancelled` is treated differently from `done`: see the suppression branch
// below.
async function resolveDependabotAlertIssue(
  db: Db,
  input: {
    companyId: string;
    assigneeAgentId: string;
    originId: string;
    repoFullName: string;
    alert: DependabotAlertContext;
    deliveryId: string | null;
  },
): Promise<{
  id: string;
  identifier: string | null;
  reused: boolean;
  reopened: boolean;
  suppressed: boolean;
}> {
  const existing = await findOpenDependabotAlertIssue(db, input.companyId, input.originId);
  if (existing)
    return {
      id: existing.id,
      identifier: existing.identifier,
      reused: true,
      reopened: false,
      suppressed: false,
    };

  const priorTerminal = await findTerminalDependabotAlertIssues(db, input.companyId, input.originId);
  const newestTerminal = priorTerminal[0] ?? null;

  // A cancelled newest row is a standing "stop re-adjudicating this" decision,
  // so honour it instead of resurrecting the row. Reopening a cancelled issue
  // would also null out `cancelledAt`, destroying the only field-level record
  // that the cancellation ever happened -- and since the row is then reused
  // forever, there would be no suppression lever left anywhere in the intake.
  // The re-fire is still recorded on the row so a suppressed delivery is
  // auditable rather than silently dropped. Note this makes `cancelled` load
  // bearing: anything that auto-cancels an alert issue silences that alert
  // until a human moves it out of `cancelled`.
  if (newestTerminal?.status === "cancelled") {
    await recordSuppressedDependabotRefire(db, {
      companyId: input.companyId,
      originId: input.originId,
      repoFullName: input.repoFullName,
      alert: input.alert,
      deliveryId: input.deliveryId,
      target: newestTerminal,
    });
    return {
      id: newestTerminal.id,
      identifier: newestTerminal.identifier,
      reused: true,
      reopened: false,
      suppressed: true,
    };
  }

  const reopenTarget = newestTerminal;
  if (reopenTarget) {
    const reopened = await reopenTerminalDependabotAlertIssue(db, {
      ...input,
      target: reopenTarget,
      priorAdjudications: priorTerminal.slice(1),
    });
    if (reopened) return reopened;
    // Lost the reopen race to a concurrent delivery (or the row moved out of a
    // terminal status between the read and the write). Whichever writer won
    // left an open row behind; reuse it rather than falling through to create
    // a duplicate.
    const raced = await findOpenDependabotAlertIssue(db, input.companyId, input.originId);
    if (raced)
      return { id: raced.id, identifier: raced.identifier, reused: true, reopened: false, suppressed: false };
  }

  const assigneeAgentId = await resolveDependabotIssueAssigneeId(db, input.companyId, input.assigneeAgentId);
  const priority = DEPENDABOT_SEVERITY_TO_ISSUE_PRIORITY[input.alert.severity] ?? "medium";
  const title = `Dependabot ${input.alert.severity} alert: ${input.alert.packageName ?? "unknown package"} in ${input.repoFullName}#${input.alert.alertNumber}`;
  const description = buildDependabotAlertIssueBody({ repoFullName: input.repoFullName, alert: input.alert });

  try {
    const created = await issueService(db).create(input.companyId, {
      title,
      description,
      status: "todo",
      priority,
      assigneeAgentId,
      originKind: GITHUB_DEPENDABOT_ALERT_ORIGIN_KIND,
      originId: input.originId,
      originFingerprint: input.originId,
    });
    return { id: created.id, identifier: created.identifier, reused: false, reopened: false, suppressed: false };
  } catch (error) {
    if (!isUniqueDependabotAlertConflict(error)) throw error;
    const raced = await findOpenDependabotAlertIssue(db, input.companyId, input.originId);
    if (raced)
      return { id: raced.id, identifier: raced.identifier, reused: true, reopened: false, suppressed: false };
    throw error;
  }
}

// Records a suppressed re-fire on an already-cancelled alert row. No UPDATE:
// the row stays cancelled, keeps its `cancelledAt`, and stays out of the
// queue. Idempotent on the delivery id via the same
// `issue_comments_issue_system_idempotency_idx` the reopen notice uses, so a
// replay does not stack notices.
async function recordSuppressedDependabotRefire(
  db: Db,
  input: {
    companyId: string;
    originId: string;
    repoFullName: string;
    alert: DependabotAlertContext;
    deliveryId: string | null;
    target: { id: string; cancelledAt: Date | null };
  },
): Promise<void> {
  const externalKey = `${input.originId}:refire-suppressed:${input.deliveryId ?? input.alert.action}`;
  await db
    .insert(issueComments)
    .values({
      companyId: input.companyId,
      issueId: input.target.id,
      authorType: "system",
      idempotencyKey: externalKey,
      body: buildDependabotSuppressedRefireComment({
        repoFullName: input.repoFullName,
        alert: input.alert,
        deliveryId: input.deliveryId,
        cancelledAt: input.target.cancelledAt,
      }),
      metadata: {
        kind: "github_dependabot_refire_suppressed",
        source: "github",
        externalKey,
        repoFullName: input.repoFullName,
        alertNumber: input.alert.alertNumber,
        action: input.alert.action,
        deliveryId: input.deliveryId,
      } as never,
    })
    .onConflictDoNothing();
}

// Reopens a closed Dependabot alert row and records why, atomically. Returns
// null when the row was no longer terminal at write time — the UPDATE's own
// WHERE re-checks the status against the latest row version, so a concurrent
// delivery that already reopened it cannot be double-applied (the same
// optimistic-concurrency shape reopenInReviewIssueForActionablePrFeedback uses
// for its `in_review` guard). Also returns null on a unique-constraint loss:
// the UPDATE moves the row INTO `issues_active_dependabot_alert_uq`'s scope,
// so if a concurrent writer made a different row active in the read→write
// window, Postgres raises rather than updating zero rows. Both losses land on
// the caller's `findOpenDependabotAlertIssue` fallback, which is the same
// idiom the create path at the bottom of resolveDependabotAlertIssue uses.
//
// `done` only, never `cancelled`: see the suppression branch in
// resolveDependabotAlertIssue.
async function reopenTerminalDependabotAlertIssue(
  db: Db,
  input: {
    companyId: string;
    assigneeAgentId: string;
    originId: string;
    repoFullName: string;
    alert: DependabotAlertContext;
    deliveryId: string | null;
    target: { id: string; identifier: string | null; status: string };
    priorAdjudications: { identifier: string | null; status: string; completedAt: Date | null }[];
  },
): Promise<{
  id: string;
  identifier: string | null;
  reused: boolean;
  reopened: boolean;
  suppressed: boolean;
} | null> {
  const assigneeAgentId = await resolveDependabotIssueAssigneeId(db, input.companyId, input.assigneeAgentId);
  const priority = DEPENDABOT_SEVERITY_TO_ISSUE_PRIORITY[input.alert.severity] ?? "medium";
  const now = new Date();
  const externalKey = `${input.originId}:refire:${input.deliveryId ?? input.alert.action}`;
  const body = buildDependabotRefireComment({
    repoFullName: input.repoFullName,
    alert: input.alert,
    deliveryId: input.deliveryId,
    reopenedFromStatus: input.target.status,
    priorAdjudications: input.priorAdjudications,
  });

  return db
    .transaction(async (tx) => {
      const updated = await tx
        .update(issues)
        .set({
          status: "todo",
          priority,
          assigneeAgentId,
          assigneeUserId: null,
          // The row is being handed back to the queue: any execution lock left
          // over from the run that closed it would otherwise make the reopened
          // issue look checked-out by a run that has long since finished.
          checkoutRunId: null,
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
          completedAt: null,
          // `cancelledAt` is deliberately NOT cleared here: this UPDATE only
          // ever matches `done` rows, so there is nothing to clear, and a
          // cancelled row must keep its timestamp (see the suppression branch).
          //
          // `executionState` is likewise left alone, unlike the
          // reopenInReviewIssueForActionablePrFeedback precedent this borrows
          // its concurrency shape from. That path recomputes it via
          // markExecutionStateChangesRequested because it reopens issues that
          // are mid-review-stage; alert issues are created with no
          // `executionPolicy`, so there is no stage progress to reset. If
          // stages are ever attached to alert issues, this needs to reset them
          // or the prior cycle's progress carries into the new one
          // pre-satisfied.
          updatedAt: now,
        })
        .where(and(eq(issues.id, input.target.id), eq(issues.status, "done")))
        .returning({ id: issues.id, identifier: issues.identifier })
        .then((rows) => rows[0] ?? null);
      if (!updated) return null;

    // Idempotent on the delivery id, so a GitHub replay of the same re-fire
    // does not stack duplicate notices on the reopened row.
    await tx
      .insert(issueComments)
      .values({
        companyId: input.companyId,
        issueId: input.target.id,
        authorType: "system",
        idempotencyKey: externalKey,
        body,
        metadata: {
          kind: "github_dependabot_refire",
          source: "github",
          externalKey,
          repoFullName: input.repoFullName,
          alertNumber: input.alert.alertNumber,
          action: input.alert.action,
          deliveryId: input.deliveryId,
          reopenedFromStatus: input.target.status,
          priorAdjudicationIdentifiers: input.priorAdjudications.map((prior) => prior.identifier),
        } as never,
      })
      .onConflictDoNothing();

      return { id: updated.id, identifier: updated.identifier, reused: true, reopened: true, suppressed: false };
    })
    .catch((error) => {
      // The UPDATE moves this row into `issues_active_dependabot_alert_uq`'s
      // scope. A concurrent writer that made a different row active in the
      // read→write window makes Postgres raise here rather than update zero
      // rows, so a raced delivery would otherwise unwind to the outer handler
      // and be dropped with only a log. Fall back the same way a zero-row
      // update does: the caller re-reads the open row.
      if (!isUniqueDependabotAlertConflict(error)) throw error;
      return null;
    });
}

function buildDependabotTerminalReceipt(input: {
  repoFullName: string;
  alert: DependabotAlertContext;
  deliveryId: string | null;
}): string {
  const alertUrl =
    input.alert.alertUrl ??
    `https://github.com/${input.repoFullName}/security/dependabot/${input.alert.alertNumber}`;
  const dismissalEvidence =
    input.alert.action === "dismissed" || input.alert.action === "auto_dismissed"
      ? [
          `- Dismissal reason: ${input.alert.dismissalReason ? JSON.stringify(input.alert.dismissalReason) : "not provided in the webhook payload"}`,
          ...(input.alert.dismissalComment
            ? [`- Dismissal comment: ${JSON.stringify(input.alert.dismissalComment)}`]
            : []),
        ]
      : [];
  return [
    "[github-dependabot-receipt] Terminal Dependabot state received through the HMAC-verified GitHub webhook.",
    `- Repository: \`${input.repoFullName}\``,
    `- Alert: [#${input.alert.alertNumber}](${alertUrl})`,
    `- Action: \`${input.alert.action}\``,
    ...dismissalEvidence,
    `- GitHub delivery: \`${input.deliveryId ?? "unavailable"}\``,
    "- Evidence path: delivered `dependabot_alert` webhook; no Dependabot REST or GraphQL query was used.",
  ].join("\n");
}

async function recordDependabotTerminalReceipt(
  db: Db,
  input: {
    companyId: string;
    assigneeAgentId: string;
    originId: string;
    repoFullName: string;
    alert: DependabotAlertContext;
    deliveryId: string | null;
  },
): Promise<void> {
  const hasCompleteTerminalEvidence =
    input.alert.action === "fixed" || Boolean(input.alert.dismissalReason);
  let issue = await findOpenDependabotAlertIssue(db, input.companyId, input.originId);
  if (!issue) {
    issue = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, input.companyId),
          eq(issues.originKind, GITHUB_DEPENDABOT_ALERT_ORIGIN_KIND),
          eq(issues.originId, input.originId),
          isNull(issues.hiddenAt),
        ),
      )
      .orderBy(desc(issues.createdAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }
  const receiptBody = buildDependabotTerminalReceipt(input);

  if (!issue && !hasCompleteTerminalEvidence) {
    await recordDependabotWebhookDiagnostic(db, {
      companyId: input.companyId,
      assigneeAgentId: input.assigneeAgentId,
      event: "dependabot_alert",
      deliveryId: input.deliveryId,
      action: input.alert.action,
      repoFullName: input.repoFullName,
      reason: `Terminal Dependabot ${input.alert.action} delivery for alert #${input.alert.alertNumber} did not include a documented dismissal reason, so it was recorded as a diagnostic instead of reserving the active alert issue key.\n\n${receiptBody}`,
      alertNumber: input.alert.alertNumber,
    });
    return;
  }

  if (!issue) {
    const assigneeAgentId = await resolveDependabotIssueAssigneeId(db, input.companyId, input.assigneeAgentId);
    issue = await issueService(db).create(input.companyId, {
      title: `Dependabot terminal receipt: ${input.repoFullName}#${input.alert.alertNumber} ${input.alert.action}`,
      description: [
        receiptBody,
        "",
        "## Acceptance criteria",
        ...(input.alert.action === "fixed"
          ? [`- Dependabot alert #${input.alert.alertNumber} is recorded as fixed from a permitted webhook delivery.`]
          : [`- Dependabot alert #${input.alert.alertNumber} has a documented dismissal reason from a permitted webhook delivery.`]),
        "",
        "## Verifying signal",
        `- GitHub delivery \`${input.deliveryId ?? "unavailable"}\` and its terminal evidence are preserved in the system comment on this issue.`,
      ].join("\n"),
      status: hasCompleteTerminalEvidence ? "done" : "todo",
      priority: DEPENDABOT_SEVERITY_TO_ISSUE_PRIORITY[input.alert.severity] ?? "medium",
      assigneeAgentId,
      originKind: GITHUB_DEPENDABOT_ALERT_ORIGIN_KIND,
      originId: input.originId,
      originFingerprint: input.originId,
    });
  }

  const externalKey = `${input.originId}:${input.alert.action}:${input.deliveryId ?? "no-delivery"}`;
  // BLO-19037: this used to be a read-then-insert (SELECT for an existing
  // receipt, then INSERT if none was found) which is a check-then-write race
  // across paperclip-api's replicas -- two concurrent deliveries of the same
  // event can both observe "no existing receipt" before either writes.
  // idempotencyKey rides the already-deployed partial unique index
  // (issue_comments_issue_system_idempotency_idx on issueId+idempotencyKey,
  // scoped to system comments) so the insert is a single atomic upsert:
  // ON CONFLICT DO NOTHING makes the external key authoritative in the
  // database rather than in application logic, independent of replica count.
  //
  // BLO-19037 review follow-up: the migration that introduced
  // idempotency_key left historical receipt comments nullable. Those rows
  // still carry metadata.externalKey, so preserve one metadata-key lookup
  // before the atomic insert or the first replay after deploy creates a
  // duplicate that the partial unique index cannot see.
  const legacyReceipt = await db
    .select({ id: issueComments.id })
    .from(issueComments)
    .where(and(
      eq(issueComments.companyId, input.companyId),
      eq(issueComments.issueId, issue.id),
      eq(issueComments.authorType, "system"),
      isNull(issueComments.idempotencyKey),
      isNull(issueComments.deletedAt),
      sql`${issueComments.metadata}->>'kind' = 'github_dependabot_terminal_receipt'`,
      sql`${issueComments.metadata}->>'externalKey' = ${externalKey}`,
    ))
    .limit(1)
    .then((rows) => rows[0] ?? null);

  if (!legacyReceipt) {
    await db
      .insert(issueComments)
      .values({
        companyId: input.companyId,
        issueId: issue.id,
        authorType: "system",
        idempotencyKey: externalKey,
        body: receiptBody,
        metadata: {
          kind: "github_dependabot_terminal_receipt",
          source: "github",
          externalKey,
          repoFullName: input.repoFullName,
          alertNumber: input.alert.alertNumber,
          action: input.alert.action,
          deliveryId: input.deliveryId,
          dismissalReason: input.alert.dismissalReason,
          dismissalComment: input.alert.dismissalComment,
        } as never,
      })
      .onConflictDoNothing();
  }

  // `cancelled` is excluded, not just `done`. The fallback lookup above has no
  // status filter, so it can resolve a deliberately-cancelled row -- and
  // `cancelled` -> `done` is a lateral move between two terminal states that
  // buys nothing while nulling `cancelledAt` (services/issues.ts clears it on
  // any status change away from `cancelled`). That would defeat the suppression
  // branch in resolveDependabotAlertIssue through a different door: once the
  // row reads `done`, every later re-fire takes the reopen path and wakes an
  // assignee again, with no field-level record the alert was ever cancelled.
  // The receipt comment above still lands on the row, so the terminal delivery
  // stays auditable.
  if (hasCompleteTerminalEvidence && issue.status !== "done" && issue.status !== "cancelled") {
    await issueService(db).update(issue.id, { status: "done" });
  }
}

// Records a durable diagnostic when a `dependabot_alert` delivery can't be
// resolved into a scoped alert (malformed/missing `alert` fields, or no
// `repository.full_name`) for an otherwise-actionable action -- see
// dependabot-alert-issues.ts's recordDependabotWebhookDiagnostic (imported
// above), shared with heartbeat.ts's BLO-16446 stale-wake backfill.

// BLO-15799: self-echo guard for the reviewer wake. The reviewer posts its
// review through the configured bot identity (allyblockcast[bot]; historically
// blockcast-ci-packages[bot]) and GitHub then delivers a
// pull_request_review.submitted webhook FOR THAT VERY REVIEW. Without this
// guard the echo re-woke the reviewer into a full run (K8s pod spin-up, ~$0.74
// of API spend, 1-3 minutes of the single maxConcurrentRuns slot) that only
// ever exited as an "already reviewed this head" no-op — during PR bursts the
// reviewer looked stuck. Scope is deliberately narrow: only the
// github_pr_review_submitted reason, and only when the review's author IS the
// reviewer's own posting identity (via isConfiguredPrReviewerAuthor, the same
// identity source the issue_comment mention guard uses). Human reviews and
// other bots' reviews still drive the counter-review wake, and the
// author-assignee wake is untouched — the reviewer's actionable findings still
// reopen and wake the PR author.
function isReviewerSelfEchoReview(
  context: ResolvedEventContext,
  configuredReviewerLogin: string | null | undefined,
): boolean {
  if (context.wakeReason !== "github_pr_review_submitted") return false;
  return isConfiguredPrReviewerAuthor(context.reviewAuthorLogin, configuredReviewerLogin);
}

function shouldFirePrReviewerWake(context: ResolvedEventContext | null): context is ResolvedEventContext & { prNumber: number } {
  if (!context || !context.wakeReason || typeof context.prNumber !== "number") return false;
  // A draft PR is work in progress: suppress the AUTOMATIC reasons (opened,
  // synchronize, reopened, review_submitted) so pushes to a draft don't spend a
  // review pass per commit. Draft PRs are consequently never reviewed until
  // they are marked ready — the agent instructions say so plainly (BLO-18865).
  //
  // github_pr_review_requested is exempt because it is an EXPLICIT ask, not
  // churn: draft state should not silently swallow someone (or some agent)
  // asking for review. Note this exemption is belt-and-braces today — the
  // issue_comment branch of resolveEventContext does not populate prDraft, so
  // comment-driven requests never reach the draft check. It is here so that
  // populating prDraft on that branch later cannot silently re-strand agents,
  // and it is covered by a direct predicate test.
  if (
    context.prDraft &&
    context.wakeReason !== "github_pr_ready_for_review" &&
    context.wakeReason !== "github_pr_review_requested"
  ) return false;
  return new Set([
    "github_pr_opened",
    "github_pr_reopened",
    "github_pr_ready_for_review",
    "github_pr_synchronized",
    "github_pr_review_requested",
    "github_pr_review_submitted",
  ]).has(context.wakeReason);
}

// A wake idempotency key is either REQUEST-scoped or STABLE, and the two want
// opposite treatment of terminal statuses (see idempotentWakeStatuses):
//
//   request — the suffix carries a per-event identity (GitHub comment id,
//     delivery id, or head sha). The key can only recur if GitHub redelivers
//     THAT event, or re-reports the same head, so a terminal
//     success/cancellation must dedup: replaying it would redo work
//     that already happened.
//   stable  — the suffix is just repo+pr+reason, so a genuinely NEW event
//     reuses the key. A terminal status must NOT dedup, or the first completed
//     wake would block every later event of that reason on that PR forever.
type WakeIdempotencyScope = "request" | "stable";

// Declared above wakeIdempotencySuffix so its default parameter never reads a
// const through the temporal dead zone. The PR-author path head-scopes nothing.
const NO_HEAD_SCOPED_WAKE_REASONS: ReadonlySet<string> = new Set();

// Computes the key suffix and its scope together so the two can never drift —
// getting `scope` wrong while the suffix stays right is exactly the bug that
// makes terminal-status dedup either too aggressive or useless. The reviewer
// and PR-author paths delivery-scope different reason sets, so each passes its
// own; `github_pr_review_requested` is comment-scoped on both.
//
// A suffix that had to fall back to `unknown` (no comment id AND no delivery
// id) is reported as `stable`, not `request`: two DISTINCT events would then
// collide on one key, and terminal dedup would drop the second for good. Only
// a suffix that actually carries per-event identity earns the request rule.
function wakeIdempotencySuffix(
  context: ResolvedEventContext,
  deliveryId: string | null,
  deliveryScopedReasons: ReadonlySet<string>,
  headScopedReasons: ReadonlySet<string> = NO_HEAD_SCOPED_WAKE_REASONS,
): { suffix: string; scope: WakeIdempotencyScope } {
  const scopeFor = (identity: string | number | null): WakeIdempotencyScope =>
    identity === null || identity === "" ? "stable" : "request";
  // BLO-23395: a merge-queue eviction is comment-scoped for the same reason.
  // The detector posts a NEW comment per eviction, so the comment id is the
  // per-event identity. The default repo+pr+reason `stable` key would collide
  // a second eviction with the first one's still-running author wake (the
  // evict -> rebase -> re-enqueue -> evict loop) and drop it as a duplicate.
  // Head-scoping would be wrong: an eviction can recur on an unchanged head.
  if (
    context.wakeReason === "github_pr_review_requested" ||
    context.wakeReason === "github_pr_merge_queue_evicted"
  ) {
    const identity = context.commentId ?? deliveryId ?? null;
    return {
      suffix: `${context.wakeReason}:comment:${identity ?? "unknown"}`,
      scope: scopeFor(identity),
    };
  }
  // BLO-32381: the escalation is keyed on the HEAD it escalated, not on the
  // comment or the delivery, because head is the identity of the escalation
  // itself -- the gate emits exactly one per head, guarded by its own
  // `review-gate:stale-escalation:<sha>` marker. Comment-scoping would let a
  // GitHub redelivery re-wake for a head already handled; the default
  // repo+pr+reason `stable` key would collide two genuinely different
  // escalations on two different heads onto one key.
  //
  // `request` scope is correct here (terminal statuses DO dedup): a completed
  // wake for this head means the assignee already saw this escalation, so
  // replaying it would redo work. A later escalation on a NEW head carries a
  // different suffix and is unaffected, which is the property that stops this
  // from being the "first completed wake blocks the PR forever" failure the
  // scope doc warns about.
  if (context.wakeReason === "github_pr_review_gate_escalation") {
    const identity = context.headSha ?? null;
    return {
      suffix: `${context.wakeReason}:head:${identity ?? "unknown"}`,
      scope: scopeFor(identity),
    };
  }
  // PEN-2865: scope the push-driven reviewer wake to the HEAD, not to the
  // delivery. Two deliveries of one PR event on an UNCHANGED head used to earn
  // two different keys, clear the idempotency precheck, and become two wakes.
  // Nothing downstream collapses them: the reason sits in
  // EXPLICIT_PR_REVIEW_REQUEST_WAKE_REASONS, which forces `includeRunning:
  // false` in enqueueWakeup, so a RUNNING same-PR review is never a coalesce
  // target and the second wake becomes a second queued run. Ally then posted a
  // byte-identical second review on one head -- observed on
  // Blockcast/paperclip#1594 (866 bytes twice, 26s apart) and #1304 (53s).
  //
  // Head is the right identity for precisely the reason delivery-scoping was
  // introduced in BLO-18953: each push is "a fresh request for the current
  // head", and a genuine push always carries a NEW head sha, so it still earns
  // a fresh key and a fresh wake. What it no longer earns is a SECOND key for
  // the same head. A GitHub redelivery dedups here too, as it did before.
  //
  // This is the BLO-32381 escalation precedent applied to the review itself.
  //
  // WHY ONLY `synchronize` IS HEAD-SCOPED, AND WHY WIDENING THIS SET IS NOT
  // SAFE BY DEFAULT. Head-scoping cannot tell a duplicate DELIVERY of one event
  // apart from a SECOND DISTINCT EVENT that happens to report the same head --
  // head is the only identity left. `synchronize` is immune to that ambiguity
  // because a genuine push always carries a new head, so a second `synchronize`
  // at one head can only be a duplicate delivery. No other reason has that
  // property, and `ready_for_review` actively lacks it: mark ready at head X ->
  // convert back to draft (cancelPendingRunsForTask sets that very wake row to
  // `cancelled`) -> mark ready again without pushing. The third step rebuilds
  // the byte-identical head-scoped key, and `cancelled` is in
  // TERMINAL_REQUEST_SCOPED_IDEMPOTENT_STATUSES, so the precheck would drop it
  // and the PR would never be reviewed at that head -- the BLO-18953 /
  // Blockcast/paperclip#822 self-poisoning class, narrowed to the unchanged-head
  // toggle. That `cancelled` entry is only sound while the key cannot recur
  // except as a redelivery, which is a property of DELIVERY scoping; it does not
  // survive head scoping. Keep `ready_for_review` delivery-scoped. The
  // duplicate-review evidence is on the push lane anyway: #1594 has no
  // draft/ready toggle in its timeline at all, and #1304's lone
  // `ready_for_review` predates its duplicate pair by three weeks.
  //
  // Falling back to the delivery-scoped branch below (rather than emitting
  // `head:unknown`) is load-bearing: an `unknown` identity scores `stable`,
  // where `coalesced` is idempotent in the BASE status set, which is exactly
  // the self-poisoning BLO-18953 fixed (Blockcast/paperclip#822). The fallback
  // keeps that path byte-for-byte identical to today.
  if (context.wakeReason && headScopedReasons.has(context.wakeReason) && context.headSha) {
    return {
      suffix: `${context.wakeReason}:head:${context.headSha}`,
      scope: scopeFor(context.headSha),
    };
  }
  if (context.wakeReason && deliveryScopedReasons.has(context.wakeReason)) {
    return {
      suffix: `${context.wakeReason}:delivery:${deliveryId ?? "unknown"}`,
      scope: scopeFor(deliveryId),
    };
  }
  return { suffix: context.wakeReason ?? "unknown", scope: "stable" };
}

const REVIEWER_DELIVERY_SCOPED_WAKE_REASONS: ReadonlySet<string> = new Set([
  "github_pr_ready_for_review",
  "github_pr_synchronized",
]);

// PEN-2865. A STRICT SUBSET of the delivery-scoped set above, and deliberately
// not a replacement for it: head-scoping is attempted first, and the delivery
// set remains the fallback for an event that somehow carries no head sha.
//
// `github_pr_ready_for_review` is deliberately ABSENT -- see the long comment in
// wakeIdempotencySuffix. Adding a reason here is a behaviour change, not a
// registration: it is only sound for a reason whose second occurrence at ONE
// head can only be a duplicate delivery. Verify that before extending this set.
const REVIEWER_HEAD_SCOPED_WAKE_REASONS: ReadonlySet<string> = new Set([
  "github_pr_synchronized",
]);

// The PR-author wake keeps repo+pr+reason keys for everything except the
// comment-scoped @ally request and merge-queue eviction; widening it is a
// separate behavior change.
//
// PEN-5747: the two label reasons are the exception, and they are here for the
// reason the scope doc above gives rather than as a registration. A stable
// repo+pr+reason key is only sound for a reason whose SECOND occurrence on one
// PR can only be a duplicate. Label events are the opposite: hold -> lift ->
// hold is the lifecycle this signal exists to deliver, so the second cycle is
// the payload rather than the noise.
//
// Left stable, the first placement's key collides with every later one, and
// `coalesced` is in the BASE idempotent status list that a stable key is
// checked against (idempotentWakeStatuses). `enqueueWakeup` writes a permanent
// `coalesced` row carrying that same idempotencyKey whenever the assignee
// already has an active execution run on the issue -- which is the EXPECTED
// state when a human labels a PR its agent is already working. One coalesce
// therefore drops every later placement AND every lift on that PR as
// `duplicate_pr_author_wake`, with nothing logged at the call site. That is
// the BLO-18953 self-poisoning shape the wakeIdempotencySuffix comments warn
// about, reached here by a RECURRING event rather than by an `unknown`
// identity.
//
// Delivery scoping is the remedy `ready_for_review` already takes in
// REVIEWER_DELIVERY_SCOPED_WAKE_REASONS, for the same reason: a redelivery of
// ONE placement still dedups -- request scope, so terminal statuses dedup too
// -- while a genuinely new placement carries a new `x-github-delivery` and
// earns its own wake. It also closes a second collision the stable key had:
// that key carries no label name, so once the allowlist holds two entries, a
// placement of the second label while the first's wake was still queued would
// have deduped against it.
const AUTHOR_DELIVERY_SCOPED_WAKE_REASONS: ReadonlySet<string> = new Set([
  "github_pr_labeled",
  "github_pr_unlabeled",
]);

// PEN-4114: CI-completion wake reasons, suppressed while the issue carries a
// live deliberate park.
//
// These three are the purely MECHANICAL reasons -- a lane finished, nobody
// said anything. They carry no human or reviewer intent, so a parked row has
// nothing to answer and the park's own monitor is the designed resumption
// path. Every other reason is deliberately absent: a submitted review, an
// @ally request, a close/merge and a PR opening all carry something a person
// or a reviewer decided, and swallowing those would turn a park into a
// mailbox that silently drops post.
//
// Why this set rather than a `startsWith("github_check")` test: the three
// spellings come from three different GitHub events (check_run, check_suite,
// workflow_run) and only `github_workflow_completed` has no `check` in its
// name at all, so a prefix test would silently miss the one that fires per
// workflow -- which is the one the measured poller in PEN-4114 wrote.
//
// Measured motivation: a row parked to 2026-10-19 took 15 webhook wakes /
// $47.55 in 13.16 h from a FROZEN PR it did not own, because a scheduled
// review-gate poller re-stamped that PR's head every ~15 min and every stamp
// was a wake. The row was parked, unblocked, monitored and behaving
// correctly throughout; nothing it could do would have stopped the bleed.
const PARK_SUPPRESSED_WAKE_REASONS: ReadonlySet<string> = new Set([
  "github_check_completed",
  "github_check_suite_completed",
  "github_workflow_completed",
]);

/**
 * PEN-4114: is a deliberate park currently in force on this row?
 *
 * Keyed on the deadline alone and compared with `> nowMs`, deliberately
 * matching `hasActiveParkedDisposition` in
 * `services/recovery/issue-graph-liveness.ts` so the two readings of "parked"
 * cannot drift. Expiry is therefore the default: a park nobody restates stops
 * suppressing on its own, and un-parking (writing `parkedDisposition: null`,
 * which clears the column) takes effect immediately. This mechanism cannot
 * decay into permanent silence on a row that genuinely needs the wake.
 */
function hasLiveDeliberatePark(
  issue: { parkedUntil?: Date | string | null },
  nowMs: number,
): boolean {
  // PEN-4871: delegates rather than restates. The comment above used to be the only thing
  // holding this copy in step with the others, which is the arrangement BLO-22660 recorded
  // failing on this exact column.
  return isDeliberateParkActive(issue.parkedUntil, nowMs);
}

function prReviewerWakeIdempotencyScope(
  context: ResolvedEventContext,
  deliveryId: string | null,
): WakeIdempotencyScope {
  return wakeIdempotencySuffix(
    context,
    deliveryId,
    REVIEWER_DELIVERY_SCOPED_WAKE_REASONS,
    REVIEWER_HEAD_SCOPED_WAKE_REASONS,
  ).scope;
}

function buildPrReviewerWakeIdempotencyKey(
  context: ResolvedEventContext & { prNumber: number },
  deliveryId: string | null,
) {
  // Phase one of the casing transition keeps writes readable by old pods.
  // Compatibility reads and dual locks must deploy everywhere before a later
  // release can safely normalize persisted keys.
  const repo = context.repoFullName ?? "unknown";
  if (typeof context.prNumber !== "number") {
    logger.error(
      {
        deliveryId,
        repoFullName: context.repoFullName,
        wakeReason: context.wakeReason,
        prNumber: context.prNumber,
      },
      "github webhook reviewer wake idempotency key missing PR number",
    );
    throw new Error("PR reviewer wake idempotency key requires prNumber");
  }
  // @ally comment requests are scoped to the GitHub comment id so a later
  // explicit re-review comment can wake Ally again.
  //
  // github_pr_synchronized is scoped to the HEAD SHA (PEN-2865), falling back
  // to the delivery id when a head is somehow absent. Each push is a fresh
  // request for the current head, and a genuine one always carries a NEW head
  // -- so head keeps the "fresh request" property that BLO-18953 needed, while
  // collapsing the duplicate deliveries of ONE head that were producing two
  // reviewer wakes and two byte-identical Ally reviews on an unchanged head.
  //
  // github_pr_ready_for_review stays DELIVERY-scoped: unlike a push, a second
  // ready_for_review can legitimately occur on an unchanged head (ready ->
  // draft -> ready), and head-scoping would collide it with the `cancelled`
  // row the draft toggle left behind. See wakeIdempotencySuffix.
  //
  // Keying either on repo+pr+reason alone made it self-poisoning: `coalesced`
  // is an
  // IDEMPOTENT_REVIEWER_WAKE_STATUS and is terminal (the row is inserted with
  // finishedAt already set and never transitions), so once ONE event was
  // coalesced, every future event of that reason on that PR was dropped at this
  // precheck forever. Observed on Blockcast/paperclip#822 and on synchronize
  // pushes that arrived during an older-head running review. Head-scoping does
  // not reintroduce that: a new push carries a new head and therefore a new key,
  // and the `unknown` suffix that would land in `stable` is unreachable because
  // the head branch is skipped entirely when no head sha is present.
  // GitHub reuses the delivery id when it retries a delivery, and a redelivery
  // reports the same head, so genuine redeliveries still dedup under either.
  //
  // Every other reason keys on repo+prNumber+reason alone. This deliberately
  // omits head sha and delivery id so the idempotency precheck can skip
  // duplicate in-flight wake requests for the same PR+reason. For those STABLE
  // keys `completed` is intentionally NOT an idempotent status (see
  // IDEMPOTENT_REVIEWER_WAKE_STATUSES), so a fixup pushed AFTER a review
  // finishes still enqueues a fresh reviewer wake rather than being blocked by
  // the earlier completed review. Request-scoped keys get the opposite rule via
  // idempotentWakeStatuses. Active run coalescing is controlled by
  // buildPrReviewerTaskKey plus enqueueWakeup's same-task-scope logic.
  const { suffix } = wakeIdempotencySuffix(
    context,
    deliveryId,
    REVIEWER_DELIVERY_SCOPED_WAKE_REASONS,
    REVIEWER_HEAD_SCOPED_WAKE_REASONS,
  );
  return `pr_review:${repo}:${context.prNumber}:${suffix}`;
}

// Deliberately PR-scoped, with no head sha: this key also scopes the reviewer
// affinity lookup (findInvokablePrReviewerForTask), the withPrReviewerTaskLock
// serialization, and the cancel-queued-runs-on-close sweep, all of which must
// stay stable across heads for one PR. Coalescing is NOT head-aware (BLO-31961):
// a later request merges into any pending (queued / scheduled_retry) run for the
// PR, and the merged snapshot takes the newer head, so that run reviews the
// current head when it dispatches. Each such merge is counted as
// `state="coalesced"` on the delivery metric.
function buildPrReviewerTaskKey(context: ResolvedEventContext & { prNumber: number }) {
  // Keep the legacy spelling during the compatibility rollout. New pods can
  // read either spelling; pre-normalization pods can only read this one.
  const repo = context.repoFullName ?? "unknown";
  return `pr_review:${repo}:${context.prNumber}`;
}

/**
 * Advisory-lock namespaces to hold while dispatching one PR's reviewer wake.
 *
 * The lock id is `hashtextextended(taskKey, 0)`, so changing the *spelling* of
 * the task key changes the namespace. Phase one keeps writing the raw,
 * mixed-case `repoFullName` so old readers can still see new rows, but
 * compatibility-aware pods lock both that namespace and the future normalized
 * namespace. A later release can switch producers only after every pod can read
 * and lock both spellings.
 *
 * Hold BOTH namespaces until no pre-normalization pod remains. Sorted, so
 * every caller acquires the pair in one order and two peers contending for the
 * same PR cannot livelock each other by grabbing opposite halves. Retire this
 * alongside the `lower()` legs in pr-review-duplicate-issue-guard.
 */
function buildPrReviewerTaskLockKeys(
  context: ResolvedEventContext & { prNumber: number },
): string[] {
  const legacyCasing = buildPrReviewerTaskKey(context);
  const normalized =
    `pr_review:${normalizePrReviewRepoFullName(context.repoFullName ?? "unknown")}` +
    `:${context.prNumber}`;
  return [...new Set([normalized, legacyCasing])].sort();
}

type PrReviewerWakeupOptions = NonNullable<Parameters<ReturnType<typeof heartbeatService>["wakeup"]>[1]> & {
  payload: Record<string, unknown> & { taskKey: string };
  contextSnapshot: Record<string, unknown> & { taskKey: string };
  idempotencyKey: string;
};

function buildPrReviewerWakeupOptions(
  context: ResolvedEventContext & { prNumber: number },
  eventName: string,
  deliveryId: string | null,
): PrReviewerWakeupOptions {
  const reviewerTaskKey = buildPrReviewerTaskKey(context);
  const idempotencyKey = buildPrReviewerWakeIdempotencyKey(context, deliveryId);

  return {
    source: "automation",
    triggerDetail: "system",
    reason: context.wakeReason,
    payload: {
      taskKey: reviewerTaskKey,
      source: "github",
      event: eventName,
      deliveryId,
      prNumber: context.prNumber,
      repoFullName: context.repoFullName,
      prUrl: context.prUrl,
      eventUrl: context.eventUrl,
      headSha: context.headSha,
      paperclipIdentifiers: context.identifiers,
      commentId: context.commentId,
      commentAuthorLogin: context.commentAuthorLogin,
      reviewKind: "pr_review",
    },
    contextSnapshot: {
      taskKey: reviewerTaskKey,
      wakeReason: context.wakeReason,
      wakeSource: "automation",
      wakeTriggerDetail: "system",
      commentSource: "github",
      githubEvent: eventName,
      githubDeliveryId: deliveryId,
      githubPrNumber: context.prNumber,
      githubRepoFullName: context.repoFullName,
      ...githubContextMetadata(context),
      ...(context.commentId ? { githubCommentId: context.commentId } : {}),
      ...(context.commentAuthorLogin
        ? { githubPrReviewRequestAuthorLogin: context.commentAuthorLogin }
        : {}),
      ...(context.commentBody ? { githubPrReviewRequestBody: context.commentBody } : {}),
      reviewKind: "pr_review",
      prRole: "reviewer",
    },
    // Open/ready/review-submitted events stay one wake per PR+reason.
    // @ally comment requests are scoped to the GitHub comment id so a
    // later explicit re-review comment can wake Ally again.
    idempotencyKey,
  };
}

function configuredPrReviewerAgentIds(config: GithubWebhookConfig): string[] {
  return [
    ...new Set(
      [...(config.prReviewerAgentIds ?? []), config.prReviewerAgentId ?? ""]
        .map((agentId) => agentId.trim())
        .filter(Boolean),
    ),
  ];
}

async function selectPrReviewerAgentId(
  db: PrReviewerSelectionDb,
  invokableAgentIds: readonly string[],
  taskKey: string,
): Promise<string | null> {
  if (invokableAgentIds.length === 0) return null;

  const loadRows = await db
    .select({ agentId: heartbeatRuns.agentId, count: sql<number>`count(*)::int` })
    .from(heartbeatRuns)
    .where(
      and(
        inArray(heartbeatRuns.agentId, [...invokableAgentIds]),
        inArray(heartbeatRuns.status, [...ACTIVE_PR_REVIEWER_RUN_STATUSES]),
      ),
    )
    .groupBy(heartbeatRuns.agentId);
  const loadByAgent = new Map(
    loadRows.map((row) => [row.agentId, Number(row.count)]),
  );
  const minimumLoad = Math.min(
    ...invokableAgentIds.map((agentId) => loadByAgent.get(agentId) ?? 0),
  );
  const leastLoadedAgentIds = invokableAgentIds.filter(
    (agentId) => (loadByAgent.get(agentId) ?? 0) === minimumLoad,
  );

  // Concurrent webhook deliveries can observe the same load snapshot. A
  // task-scoped tie-break spreads those PRs instead of biasing every tie to
  // the first configured reviewer, while duplicate events for one PR still
  // select the same reviewer and coalesce under that agent's task lock.
  const tieBreak = crypto.createHash("sha256").update(taskKey).digest().readUInt32BE(0);
  return leastLoadedAgentIds[tieBreak % leastLoadedAgentIds.length] ?? null;
}

async function findInvokablePrReviewerForTask(
  db: PrReviewerSelectionDb,
  invokableAgentIds: readonly string[],
  taskKey: string,
): Promise<string | null> {
  if (invokableAgentIds.length === 0) return null;

  return db
    .select({ agentId: heartbeatRuns.agentId })
    .from(heartbeatRuns)
    .where(
      and(
        inArray(heartbeatRuns.agentId, [...invokableAgentIds]),
        inArray(heartbeatRuns.status, [...ACTIVE_PR_REVIEWER_RUN_STATUSES]),
        matchesTaskKey(heartbeatRuns.contextTaskKey, taskKey),
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(1)
    .then((rows) => rows[0]?.agentId ?? null);
}

interface PrReviewerEligibility {
  invokableAgentIds: string[];
  transientlyUnavailable: boolean;
}

/**
 * Keep reviewer routing on the same invokability contract as ordinary
 * heartbeat dispatch. In particular, `error` is still invokable when the
 * reporting chain is healthy; paused/terminated/pending agents and invalid
 * chains remain excluded. A healthy paused reviewer is tracked separately as
 * transiently unavailable so the request can use the bounded availability
 * retry without turning terminal configuration errors into six hours of
 * polling. The webhook runs this under its PR lock, so a single company-scoped
 * snapshot is sufficient for the selection decision.
 */
async function resolvePrReviewerEligibility(
  db: PrReviewerSelectionDb,
  configuredAgentIds: readonly string[],
): Promise<PrReviewerEligibility> {
  if (configuredAgentIds.length === 0) {
    return { invokableAgentIds: [], transientlyUnavailable: false };
  }

  const configuredRows: AgentOrgRow[] = await db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      name: agents.name,
      reportsTo: agents.reportsTo,
      status: agents.status,
    })
    .from(agents)
    .where(inArray(agents.id, [...configuredAgentIds]));
  if (configuredRows.length === 0) {
    return { invokableAgentIds: [], transientlyUnavailable: false };
  }

  const companyIds = [...new Set(configuredRows.map((row) => row.companyId))];
  const companyRows: AgentOrgRow[] = await db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      name: agents.name,
      reportsTo: agents.reportsTo,
      status: agents.status,
    })
    .from(agents)
    .where(inArray(agents.companyId, companyIds));
  const rowsByCompany = new Map<string, AgentOrgRow[]>();
  for (const row of companyRows) {
    const rows = rowsByCompany.get(row.companyId) ?? [];
    rows.push(row);
    rowsByCompany.set(row.companyId, rows);
  }
  const configuredById = new Map(configuredRows.map((row) => [row.id, row]));
  let transientlyUnavailable = false;
  const invokableAgentIds = configuredAgentIds.filter((agentId) => {
    const agent = configuredById.get(agentId);
    if (!agent) return false;
    const invokability = evaluateAgentInvokability(
      agent,
      rowsByCompany.get(agent.companyId) ?? [],
    );
    if (invokability.invokable) return true;
    const orgChainHealth = getAgentOrgChainHealth({
      agent,
      agents: rowsByCompany.get(agent.companyId) ?? [],
    });
    if (
      invokability.reason === "paused" &&
      orgChainHealth?.status === "healthy"
    ) {
      transientlyUnavailable = true;
    }
    return false;
  });
  return { invokableAgentIds, transientlyUnavailable };
}

async function withPrReviewerTaskLock<T>(
  db: Db,
  taskKeys: readonly string[],
  action: (tx: DbTransaction) => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + PR_REVIEWER_TASK_LOCK_TIMEOUT_MS;
  // Sorted at the call site (buildPrReviewerTaskLockKeys); re-sorted here so a
  // future caller passing an unordered pair still cannot invert the order.
  const lockKeys = [...new Set(taskKeys)].sort();
  if (lockKeys.length === 0) throw new Error("PR reviewer task lock requires at least one key");

  while (true) {
    // Do not block a pooled connection while another request owns the lock:
    // the winner needs a second connection for heartbeat's enqueue transaction.
    const outcome = await db.transaction(async (tx) => {
      // All-or-nothing: the locks are xact-scoped, so returning early releases
      // whichever prefix we did acquire when this transaction ends. Partial
      // ownership never escapes the retry loop.
      for (const lockKey of lockKeys) {
        const rows = await tx.execute(
          sql`select pg_try_advisory_xact_lock(hashtextextended(${lockKey}, 0)) as acquired`,
        );
        const row = Array.isArray(rows) ? rows[0] : null;
        if (
          !row ||
          typeof row !== "object" ||
          (row as Record<string, unknown>).acquired !== true
        ) {
          return { acquired: false as const };
        }
      }
      return { acquired: true as const, value: await action(tx) };
    });
    if (outcome.acquired) return outcome.value;
    if (Date.now() >= deadline) {
      throw new PrReviewerTaskLockTimeoutError();
    }
    await new Promise((resolve) => setTimeout(resolve, PR_REVIEWER_TASK_LOCK_RETRY_MS));
  }
}

/**
 * Cap on concurrent PR-reviewer wake attempts (BLO-21995).
 *
 * A lock winner holds its lock-owning transaction's pooled connection while
 * `heartbeat.wakeup()` checks out a *second* one for its own enqueue
 * transaction. Deliveries for distinct PRs never contend on the advisory lock,
 * so nothing throttled how many could be mid-flight at once: with a
 * 10-connection pool, 11+ simultaneous distinct-PR deliveries each took a
 * connection and then waited forever for one that only a peer could release.
 * Reproduced as a hard deadlock — 12 concurrent deliveries hung past a 60s
 * test timeout rather than completing.
 *
 * The bound is *derived* from {@link POSTGRES_POOL_MAX} rather than asserted in
 * prose, so shrinking the pool shrinks the bound with it instead of silently
 * reintroducing the deadlock. Each winner needs 2 connections, and we leave at
 * least one spare for the retry poller and the rest of the API tier sharing
 * this pool — hence `floor(max / 2) - 1`. Excess deliveries queue in-process
 * for a few milliseconds each; the critical section is two statements plus the
 * enqueue, so even a large burst drains far inside GitHub's webhook timeout.
 *
 * This is a bound, not the structural fix, and BLO-37330 decided it stays that
 * way. Doing the enqueue on the lock's own connection would remove the second
 * checkout entirely — that is how every other nesting path was fixed (recovery,
 * issues, environment leases, both outboxes all thread `tx` through). It does
 * not transfer here.
 *
 * Measured 2026-09-28: `enqueueWakeup` (`services/heartbeat.ts`) is ~2,650
 * lines and opens **three independent** `db.transaction(...)` blocks, each
 * committing on its own. Threading this lock's `tx` in would fold all three
 * into the caller's transaction, so they would commit or roll back as one unit
 * *and* the advisory lock would be held across the whole wake. That changes the
 * durability semantics of the wake path — a wake request that today survives a
 * later failure would begin disappearing with it — which is a behaviour change
 * to the dispatch path, not a refactor. The sibling conversions were all single
 * short transactions where no such semantics existed to break.
 *
 * So the second checkout is deliberate and the concurrency bound below is what
 * makes it safe. The pool it is derived from is sized against a written
 * server-side budget (`doc/DATABASE-CONNECTION-BUDGET.md`), so the bound now
 * scales with a number that has been re-derived rather than inherited.
 *
 * Exported for test: the invariant that matters is `2 * bound < poolMax`, and
 * pinning it as a property of the derivation covers pool sizes no integration
 * test could practically stand up.
 */
export function derivePrReviewerWakeMaxConcurrency(poolMax: number): number {
  return Math.max(1, Math.floor(poolMax / 2) - 1);
}

// Re-derived by githubWebhookRoutes from the pool it is given (BLO-47034): one
// router per process, and a dedicated webhook pool is smaller than the default.
let prReviewerWakeMaxConcurrency = derivePrReviewerWakeMaxConcurrency(POSTGRES_POOL_MAX);
let prReviewerWakeInFlight = 0;
const prReviewerWakeWaiters: Array<() => void> = [];

async function acquirePrReviewerWakeSlot(): Promise<void> {
  if (prReviewerWakeInFlight < prReviewerWakeMaxConcurrency) {
    prReviewerWakeInFlight += 1;
    return;
  }
  // The releaser hands its slot straight to the next waiter without touching
  // the counter, so a slot can never be double-claimed by a waiter that wakes
  // concurrently with a fresh caller.
  await new Promise<void>((resolve) => prReviewerWakeWaiters.push(resolve));
}

function releasePrReviewerWakeSlot(): void {
  const next = prReviewerWakeWaiters.shift();
  if (next) {
    next();
    return;
  }
  prReviewerWakeInFlight -= 1;
}

/**
 * Outcome of one PR-reviewer wake attempt. Every branch except `queued` is a
 * terminal no-op for this delivery: replaying it would not change the result,
 * so the retry worker retires the durable record rather than re-arming it.
 */
type PrReviewerWakeOutcome = "queued" | "duplicate" | "no_reviewer" | "declined";

/**
 * Assign a reviewer for one PR event and enqueue its wake, serialized on the
 * PR scope.
 *
 * Extracted from the webhook route (BLO-21995) so the durable retry worker can
 * replay a delivery through *exactly* this path. That sharing is what makes the
 * retry safe: reacquiring the same PR-scope advisory lock here means a replay
 * races concurrent live deliveries under the same mutual exclusion as the
 * original, so it cannot assign a second reviewer to a PR that already has one.
 * Re-running the idempotency probe under that lock is what keeps a replay (or a
 * GitHub redelivery of the same event) to exactly one wake.
 *
 * Throws {@link PrReviewerTaskLockTimeoutError} when the PR scope stays
 * contended for the whole timeout; the caller owns durability from there.
 */
async function attemptPrReviewerWake(params: {
  db: Db;
  config: GithubWebhookConfig;
  context: ResolvedEventContext & { prNumber: number };
  eventName: string;
  deliveryId: string | null;
  reviewerAgentIds: readonly string[];
}): Promise<PrReviewerWakeOutcome> {
  const { db, config, context, eventName, deliveryId, reviewerAgentIds } = params;
  const heartbeat = heartbeatService(db, {
    pluginWorkerManager: config.pluginWorkerManager,
    ...config.heartbeatOptions,
  });
  const reviewerWakeupOptions = buildPrReviewerWakeupOptions(context, eventName, deliveryId);
  const reviewerTaskKey = reviewerWakeupOptions.payload.taskKey;
  const idempotencyKey = reviewerWakeupOptions.idempotencyKey;
  // taskKey scopes active-run coalescing; idempotencyKey scopes duplicate
  // request rows for the same PR+reason before enqueueing.
  // Request-scoped keys also dedup terminal completed/cancelled rows, so a
  // GitHub redelivery of one event cannot re-run work that already ran or
  // was retired by converted_to_draft (BLO-18953).
  const idempotentStatuses = idempotentWakeStatuses(
    prReviewerWakeIdempotencyScope(context, deliveryId),
  );
  // Bound *before* taking the advisory lock: waiting for a slot must not itself
  // hold a pooled connection, or the queue would recreate the exhaustion it
  // exists to prevent.
  await acquirePrReviewerWakeSlot();
  try {
    return await withPrReviewerTaskLock(db, buildPrReviewerTaskLockKeys(context), async (tx) => {
      // The wake insert commits through heartbeat's own transaction. Keep
      // this transaction-scoped lock held until that commit is visible so
      // concurrent first events for one PR re-check affinity instead of
      // assigning the same task to different reviewers.
      const existingWake = await tx
        .select({ id: agentWakeupRequests.id, status: agentWakeupRequests.status })
        .from(agentWakeupRequests)
        .where(
          and(
            inArray(agentWakeupRequests.agentId, [...reviewerAgentIds]),
            // Case-insensitive on the repo segment, for the same reason the
            // task-key lookups are. Phase one retains legacy-spelled writes
            // for old-reader safety, but normalized rows may already exist
            // from a canary or interrupted rollout. Byte-exact equality
            // would make those rows invisible and let a redelivery queue a
            // duplicate — worst when the original run is terminal and task
            // coalescing has nothing live to catch it. Reviewer keys are
            // `pr_review:<repo>:<n>:<suffix>`, so they carry the shared
            // predicate's `pr_review:` prefix; the suffix segments (wake
            // reason, numeric comment id, GitHub delivery uuid) are already
            // lowercase, so folding case cannot merge two distinct requests.
            matchesTaskKey(agentWakeupRequests.idempotencyKey, idempotencyKey),
            inArray(agentWakeupRequests.status, idempotentStatuses),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (existingWake) {
        logger.info(
          {
            existingWakeId: existingWake.id,
            existingWakeStatus: existingWake.status,
            idempotencyKey,
            event: eventName,
            deliveryId,
            wakeReason: context.wakeReason,
            prNumber: context.prNumber,
            repoFullName: context.repoFullName,
          },
          "github webhook reviewer wake skipped: duplicate idempotency key",
        );
        return "duplicate";
      }

      const reviewerEligibility = await resolvePrReviewerEligibility(tx, reviewerAgentIds);
      const reviewerAgentId =
        (await findInvokablePrReviewerForTask(
          tx,
          reviewerEligibility.invokableAgentIds,
          reviewerTaskKey,
        )) ??
        (await selectPrReviewerAgentId(
          tx,
          reviewerEligibility.invokableAgentIds,
          reviewerTaskKey,
        ));
      if (!reviewerAgentId) {
        logger.warn(
          {
            configuredReviewerCount: reviewerAgentIds.length,
            event: eventName,
            deliveryId,
            idempotencyKey,
            prNumber: context.prNumber,
            repoFullName: context.repoFullName,
            transientlyUnavailable: reviewerEligibility.transientlyUnavailable,
          },
          "github webhook reviewer wake skipped: no configured reviewer is invokable",
        );
        if (reviewerEligibility.transientlyUnavailable) {
          throw new PrReviewerUnavailableError();
        }
        return "no_reviewer";
      }

      // BLO-18859: every suppression gate is behind us and a reviewer is
      // resolved, so this delivery is now committed to producing a wake.
      // Counting `received` here (rather than at signature verification)
      // makes `received - queued` a measure of real loss between intent and
      // durability — deduped/self-echo/no-reviewer deliveries are correct
      // no-ops and would otherwise swamp that gap in steady state.
      recordGithubReviewRequestDelivery({ state: "received", reason: context.wakeReason });

      const wakeResult = await heartbeat.wakeup(reviewerAgentId, reviewerWakeupOptions);
      // A truthy result means the durable agent_wakeup_requests row is
      // committed AND a run was enqueued/coalesced; from here the wake
      // survives this process dying. Any transient dispatch failure inside
      // wakeup() has already been retried and counted as `retried` by
      // wakeupWithDispatchRetry, so this only fires on real durability.
      //
      // A `null` result is NOT a success: enqueueWakeup resolves null
      // (without throwing) when a scheduling gate declines the wake — it
      // writes a status="skipped" row and no run. Counting that as `queued`
      // reported a healthy received+queued funnel for a review that never
      // ran, hiding exactly the BLO-18847 symptom this counter exists to
      // surface. No reconciler pass re-arms a skipped row, so it is
      // terminal for this delivery.
      if (wakeResult) {
        recordGithubReviewRequestDelivery({ state: "queued", reason: context.wakeReason });
        // BLO-22758: the success side must be as loud as the failures. Every
        // other outcome of this function logs (duplicate/no_reviewer/declined
        // above, deferred and lock-loss in the caller), so before this line a
        // *served* PR and a PR whose wake was never enqueued emitted a
        // byte-identical webhook trail — "the wake was created and the run was
        // lost" and "the wake was never created" were observationally
        // identical. The counter alone cannot close that: it is aggregate, so
        // it cannot answer the question for ONE PR. `runId` is the join key to
        // the run's own lifecycle logs, which is what makes the terminal state
        // (served / deadline-killed / still queued) recoverable from logs.
        logger.info(
          {
            agentId: reviewerAgentId,
            event: eventName,
            deliveryId,
            idempotencyKey,
            wakeReason: context.wakeReason,
            prNumber: context.prNumber,
            repoFullName: context.repoFullName,
            runId: wakeResult.id,
            wakeupRequestId: wakeResult.wakeupRequestId,
          },
          "github webhook reviewer wake enqueued",
        );
        return "queued";
      }
      // The terminal `suppressed` increment is NOT emitted here: the wake
      // path owns it, because only `enqueueWakeup` knows which gate
      // declined and the suppression metric's `cause` label needs that. The
      // same applies to an HttpError refusal, which never reaches this line
      // at all — it propagates to the caller's catch, and counting it here
      // would have been impossible (BLO-18859 review follow-up).
      logger.warn(
        {
          agentId: reviewerAgentId,
          event: eventName,
          // BLO-22758 follow-up: this is `deliveryId`, NOT `githubDeliveryId`.
          // The prefixed spelling is the convention for persisted wake-metadata
          // payloads (whose sibling keys are all `github*`), and it was wrong
          // here: every other key in THIS logger object is unprefixed, and so
          // is every sibling outcome line. A `deliveryId`-keyed query therefore
          // could not see the declined case at all — which is the very
          // "terminal state is unrecoverable from logs" defect this issue
          // exists to close, one layer down. `idempotencyKey` is what joins
          // this line to the `agent_wakeup_requests` skipped row that the
          // message below tells the reader to go and check.
          deliveryId,
          idempotencyKey,
          prNumber: context.prNumber,
          repoFullName: context.repoFullName,
          wakeReason: context.wakeReason,
        },
        "github webhook reviewer wake did not queue a run; a gate declined it "
          + "(check agent_wakeup_requests for the skipped row's reason) or the "
          + "provider-capacity gate deferred it to a scheduled_retry run",
      );
      return "declined";
    });
  } finally {
    releasePrReviewerWakeSlot();
  }
}

/**
 * Durable-retry states for a PR-reviewer wake that never reached heartbeat
 * because its PR scope stayed contended (BLO-21995).
 *
 * These deliberately sit OUTSIDE {@link IDEMPOTENT_REVIEWER_WAKE_STATUSES}: a
 * pending retry record must not satisfy the idempotency probe, or the replay
 * would treat its own record as an already-delivered wake and retire itself
 * without ever waking anyone. Exactly-once is enforced the other way round —
 * the replay re-runs the probe under the PR lock, so whichever of {live
 * delivery, replay} gets there second sees the first one's `queued` row and
 * stands down.
 */
const PR_REVIEWER_CONTENDED_STATUS = "pr_reviewer_dispatch_contended";
const PR_REVIEWER_CONTENDED_RECOVERED_STATUS = "pr_reviewer_dispatch_recovered";
const PR_REVIEWER_CONTENDED_SUPERSEDED_STATUS = "pr_reviewer_dispatch_superseded";
const PR_REVIEWER_CONTENDED_EXHAUSTED_STATUS = "pr_reviewer_dispatch_exhausted";

/**
 * Contention is transient by construction — the competing delivery holds the
 * scope only for its own wake — so the first re-attempt is seconds away, not
 * minutes. The tail is long enough to outlast a slow heartbeat enqueue without
 * spinning.
 */
const PR_REVIEWER_CONTENDED_BACKOFF_MS = [5_000, 15_000, 60_000, 300_000];
const PR_REVIEWER_CONTENDED_MAX_ATTEMPTS = PR_REVIEWER_CONTENDED_BACKOFF_MS.length;

/**
 * Reviewer *availability* is bounded separately from lock contention
 * (BLO-21995).
 *
 * The ladder above is sized for a competing delivery holding the PR scope —
 * milliseconds — and totals ~380s. Reviewer downtime is a different
 * distribution entirely: a rolling restart, a pause for a config push, or a
 * budget top-up routinely exceeds 6 minutes. Charging those to the contention
 * budget would dead-letter a sanctioned review request for the ordinary
 * operation of deploying the reviewer.
 *
 * So availability re-arms on its own slower ladder and is bounded by
 * wall-clock rather than by attempt count — the question is "has the reviewer
 * been gone too long to still be worth waking for this PR", which is a
 * duration, not a number of polls.
 */
const PR_REVIEWER_UNAVAILABLE_BACKOFF_MS = [30_000, 120_000, 300_000, 900_000];
const PR_REVIEWER_UNAVAILABLE_MAX_WAIT_MS = 6 * 60 * 60 * 1_000;

/**
 * Raised when a replay finds no invokable reviewer (BLO-21995).
 *
 * Deliberately NOT an {@link HttpError}: that class means "a business rule
 * refused this and will keep refusing", which retires the record. Reviewer
 * availability is the opposite — a transient condition the durable record
 * exists to outlive — so this rides the transient re-arm path.
 *
 * It is bounded by {@link PR_REVIEWER_UNAVAILABLE_MAX_WAIT_MS} rather than by
 * the lock-contention attempt budget: charging a reviewer restart to a ladder
 * sized for a held advisory lock would dead-letter a sanctioned request for the
 * ordinary act of deploying the reviewer.
 */
class PrReviewerUnavailableError extends Error {
  constructor() {
    super("no configured reviewer is currently active for this PR");
    this.name = "PrReviewerUnavailableError";
  }
}

/** Replay input persisted on a contended record; `buildPrReviewerWakeupOptions` is a pure function of these. */
interface ContendedPrReviewerReplay {
  attempts: number;
  /**
   * Wall-clock anchor for the *availability* wait, held separately from
   * `attempts` so a reviewer outage cannot burn the lock-contention budget
   * (BLO-21995). Null until the first `no_reviewer` replay; cleared again if
   * the reviewer comes back and the replay fails for some other reason.
   */
  unavailableSince: string | null;
  /**
   * Position on the availability ladder. Separate from `attempts` for the same
   * reason, and needed on its own so the availability backoff actually
   * escalates — indexing the ladder with the frozen `attempts` would poll at
   * the first rung forever.
   */
  availabilityAttempts: number;
  nextAttemptAt: string;
  eventName: string;
  deliveryId: string | null;
  taskKey: string;
  context: ResolvedEventContext & { prNumber: number };
}

type PrReviewerRetryCause = "contention" | "unavailable";

/**
 * Persist a PR-reviewer wake that lost its scope lock, so a worker can replay
 * it (BLO-21995).
 *
 * Before this, a contended delivery answered HTTP 200 with
 * `reviewerWakeFired: false` and nothing written — and because GitHub only
 * redelivers deliveries it recorded as *failed*, a 200 put the event beyond
 * reach of even manual redelivery. The wake was gone.
 *
 * The reviewer stored here is provisional and is NOT the assignment decision:
 * it exists to satisfy the row's `agent_id`, and the replay re-resolves the
 * reviewer under the PR lock (affinity first), so a concurrent winner's choice
 * takes precedence. Nothing downstream reads this column as authoritative.
 *
 * Because it is only an FK anchor, reviewer *availability* is deliberately not
 * a precondition for recording. A reviewer that is paused or mid-restart at
 * this instant is a transient condition, and the contended delivery outlives
 * it; refusing to persist would turn a seconds-long blip into a permanently
 * lost review request — the exact loss this function exists to prevent.
 *
 * Returns true when a durable record exists for this delivery (including one a
 * concurrent redelivery already wrote). False means nothing will ever retry it,
 * and the caller must fail the delivery so GitHub keeps it redeliverable.
 */
async function persistContendedPrReviewerWake(params: {
  db: Db;
  context: ResolvedEventContext & { prNumber: number };
  eventName: string;
  deliveryId: string | null;
  reviewerAgentIds: readonly string[];
  taskKey: string;
  cause?: PrReviewerRetryCause;
}): Promise<boolean> {
  const {
    db,
    context,
    eventName,
    deliveryId,
    reviewerAgentIds,
    taskKey,
    cause = "contention",
  } = params;
  const wakeupOptions = buildPrReviewerWakeupOptions(context, eventName, deliveryId);
  const idempotencyKey = wakeupOptions.idempotencyKey;

  // Prefer a reviewer that is actually invokable so the provisional pick is
  // usually the one the replay lands on anyway, but fall back to any
  // *configured* reviewer row: the column is an FK anchor, not a decision.
  const reviewerEligibility = await resolvePrReviewerEligibility(db, reviewerAgentIds);
  const provisionalAgentId =
    (await findInvokablePrReviewerForTask(
      db,
      reviewerEligibility.invokableAgentIds,
      taskKey,
    )) ??
    (await selectPrReviewerAgentId(
      db,
      reviewerEligibility.invokableAgentIds,
      taskKey,
    )) ??
    (await db
      .select({ id: agents.id })
      .from(agents)
      .where(inArray(agents.id, [...reviewerAgentIds]))
      .limit(1)
      .then((rows) => rows[0]?.id ?? null));
  if (!provisionalAgentId) {
    // Not "no reviewer is available" — "no configured reviewer exists as an
    // agent row at all", so there is no company to file the record under and
    // no FK target. Genuinely unrecordable; the caller 503s instead.
    logger.error(
      { taskKey, deliveryId, event: eventName, repoFullName: context.repoFullName },
      "github webhook reviewer wake lost to lock contention and no configured reviewer row exists to record it against",
    );
    return false;
  }
  const provisionalAgent = await db
    .select({ companyId: agents.companyId })
    .from(agents)
    .where(eq(agents.id, provisionalAgentId))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  if (!provisionalAgent) return false;

  const replay: ContendedPrReviewerReplay = {
    attempts: 0,
    // An initial no-reviewer outcome is already an availability observation,
    // so start its wall clock and ladder here. Contention records keep the
    // clock dormant until a replay first observes the reviewer unavailable.
    unavailableSince: cause === "unavailable" ? new Date().toISOString() : null,
    availabilityAttempts: cause === "unavailable" ? 1 : 0,
    // Never null: a record the due-ness filter can't select is stranded
    // silently, the failure mode the provider-capacity path guards with its
    // own default delay.
    nextAttemptAt: new Date(
      Date.now() +
        (cause === "unavailable"
          ? PR_REVIEWER_UNAVAILABLE_BACKOFF_MS[0]
          : PR_REVIEWER_CONTENDED_BACKOFF_MS[0]),
    ).toISOString(),
    eventName,
    deliveryId,
    taskKey,
    context,
  };
  // One retry record per delivery, claimed atomically. A plain
  // select-then-insert races: two simultaneous redeliveries of the same
  // x-github-delivery id would both observe no row and both write one. The
  // duplicate cannot produce a second reviewer wake (the PR-scope advisory lock
  // still serializes the replays), but it would over-count the
  // `deferred`/`retried` funnel and double the reconciler's work.
  //
  // Serialized on an advisory lock rather than a unique index because
  // `agent_wakeup_requests` is one of the largest tables in the schema and
  // drizzle runs migrations transactionally, so the index could not be built
  // CONCURRENTLY — it would hold ACCESS EXCLUSIVE across a full heap scan and
  // stall the very wake path this change exists to protect.
  //
  // This lock shares the single-bigint advisory space with the PR-scope lock
  // (both hash through `hashtextextended(k, 0)`), so the distinct string prefix
  // does NOT give it a separate key space — separation rests on 64-bit
  // collision improbability, not on construction. That is fine here: there is
  // no lock-ordering hazard either way, because the PR-scope lock has already
  // been released by the time this one is taken.
  const claimKey = `pr_reviewer_contended_retry:${idempotencyKey}`;
  const recorded = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${claimKey}, 0))`);
    const existing = await tx
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.idempotencyKey, idempotencyKey),
          eq(agentWakeupRequests.status, PR_REVIEWER_CONTENDED_STATUS),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (existing) return false;
    await tx.insert(agentWakeupRequests).values({
      companyId: provisionalAgent.companyId,
      agentId: provisionalAgentId,
      source: wakeupOptions.source ?? "automation",
      triggerDetail: wakeupOptions.triggerDetail ?? null,
      reason: wakeupOptions.reason ?? null,
      payload: { ...wakeupOptions.payload, prReviewerContendedRetry: replay },
      status: PR_REVIEWER_CONTENDED_STATUS,
      idempotencyKey,
    });
    return true;
  });
  if (!recorded) {
    // A concurrent redelivery of this same delivery id already recorded it.
    // Still durable, so the caller must not 503 and invite a third replay.
    logger.info(
      { taskKey, deliveryId, event: eventName, idempotencyKey },
      "deferred PR-reviewer wake already recorded by a concurrent delivery (BLO-21995)",
    );
    return true;
  }

  // `received` marks intent-to-wake, which a contended delivery genuinely has —
  // it got past every suppression gate and only lost a race. Pairing it with
  // `deferred` keeps the funnel's "durably recorded, not yet dispatched" arm
  // honest, exactly as the provider-capacity deferral does.
  recordGithubReviewRequestDelivery({ state: "received", reason: context.wakeReason });
  recordGithubReviewRequestDelivery({ state: "deferred", reason: context.wakeReason });
  logger.warn(
    {
      taskKey,
      deliveryId,
      event: eventName,
      prNumber: context.prNumber,
      repoFullName: context.repoFullName,
      wakeReason: context.wakeReason,
      idempotencyKey,
      provisionalAgentId,
      nextAttemptAt: replay.nextAttemptAt,
      retryCause: cause,
    },
    cause === "unavailable"
      ? "github webhook reviewer wake deferred: configured reviewer temporarily unavailable, durable retry recorded"
      : "github webhook reviewer wake deferred: PR scope contended, durable retry recorded (BLO-21995)",
  );
  return true;
}

export interface ContendedPrReviewerWakeReconciliation {
  recovered: number;
  superseded: number;
  exhausted: number;
  stillContended: number;
}

/**
 * Parse a persisted replay record, validating the fields the replay actually
 * consumes rather than just the ones it indexes on.
 *
 * Records outlive a deploy (an availability wait can span hours), so a version
 * that adds a required context field will meet rows written by the previous
 * one. Anything missing here must fail the parse — where the caller retires the
 * row as `superseded` — rather than reaching `buildPrReviewerWakeupOptions` and
 * producing a wake addressed to `undefined`, or a metric labelled with it.
 */
function parseContendedReplay(payload: unknown): ContendedPrReviewerReplay | null {
  if (!payload || typeof payload !== "object") return null;
  const replay = (payload as Record<string, unknown>).prReviewerContendedRetry;
  if (!replay || typeof replay !== "object") return null;
  const candidate = replay as Partial<ContendedPrReviewerReplay>;
  if (!candidate.context || typeof candidate.context !== "object") return null;
  if (typeof candidate.context.prNumber !== "number") return null;
  // Consumed by buildPrReviewerWakeupOptions and by the delivery metric's
  // `reason` label respectively.
  if (typeof candidate.context.repoFullName !== "string") return null;
  if (typeof candidate.context.wakeReason !== "string") return null;
  if (typeof candidate.taskKey !== "string" || typeof candidate.eventName !== "string") return null;
  if (typeof candidate.nextAttemptAt !== "string") return null;
  // Must round-trip, not merely be a string: the due-ness query treats a
  // non-castable value as NULL (= due), so a row that got here with garbage
  // would otherwise replay on every pass forever instead of being retired.
  if (Number.isNaN(Date.parse(candidate.nextAttemptAt))) return null;
  if (
    candidate.unavailableSince !== null &&
    candidate.unavailableSince !== undefined &&
    (typeof candidate.unavailableSince !== "string" ||
      Number.isNaN(Date.parse(candidate.unavailableSince)))
  ) {
    return null;
  }
  if (
    candidate.attempts !== undefined &&
    (typeof candidate.attempts !== "number" ||
      !Number.isFinite(candidate.attempts) ||
      candidate.attempts < 0)
  ) {
    return null;
  }
  if (
    candidate.availabilityAttempts !== undefined &&
    (typeof candidate.availabilityAttempts !== "number" ||
      !Number.isFinite(candidate.availabilityAttempts) ||
      candidate.availabilityAttempts < 0)
  ) {
    return null;
  }
  return {
    attempts: typeof candidate.attempts === "number" ? candidate.attempts : 0,
    unavailableSince:
      typeof candidate.unavailableSince === "string" ? candidate.unavailableSince : null,
    availabilityAttempts:
      typeof candidate.availabilityAttempts === "number" ? candidate.availabilityAttempts : 0,
    nextAttemptAt: candidate.nextAttemptAt,
    eventName: candidate.eventName,
    deliveryId: typeof candidate.deliveryId === "string" ? candidate.deliveryId : null,
    taskKey: candidate.taskKey,
    context: candidate.context as ResolvedEventContext & { prNumber: number },
  };
}

/**
 * Replay PR-reviewer wakes that lost their scope lock (BLO-21995).
 *
 * Runs on the heartbeat scheduler tick. Each due record is replayed through
 * {@link attemptPrReviewerWake}, which reacquires the PR-scope advisory lock —
 * so a replay is serialized against live deliveries for the same PR and cannot
 * assign a second reviewer.
 *
 * Two schedulers may pick up the same record concurrently; that is safe rather
 * than merely tolerated. Both replays contend for the one PR lock, and the
 * loser's idempotency probe finds the winner's `queued` row and returns
 * `duplicate`. The terminal UPDATE is additionally guarded on the row still
 * being `contended`, so the outcome recorded is whichever transition landed
 * first rather than a clobber.
 */
export async function reconcileContendedPrReviewerWakes(
  db: Db,
  config: GithubWebhookConfig,
  now: Date = new Date(),
): Promise<ContendedPrReviewerWakeReconciliation> {
  const result: ContendedPrReviewerWakeReconciliation = {
    recovered: 0,
    superseded: 0,
    exhausted: 0,
    stillContended: 0,
  };
  const reviewerAgentIds = configuredPrReviewerAgentIds(config);
  if (reviewerAgentIds.length === 0) return result;

  // Filter and order by due-ness, not requestedAt: under a backlog, older rows
  // whose backoff has escalated further out would otherwise fill the batch and
  // starve rows that are due right now (the BLO-14395 review lesson).
  //
  // The cast is guarded because it runs over *every* candidate row: a single
  // record whose `nextAttemptAt` is not timestamp-castable would abort the
  // whole query and strand every other due retry behind it. Shape-checking
  // first yields NULL for such a row instead, and NULL is treated as due and
  // sorted first, so the row is drained on the next pass (`parseContendedReplay`
  // rejects it and it retires as `superseded`) rather than silently stuck.
  const nextAttemptAtText = sql`(${agentWakeupRequests.payload} -> 'prReviewerContendedRetry' ->> 'nextAttemptAt')`;
  const nextAttemptAtExpr = sql`(CASE WHEN ${nextAttemptAtText} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]' THEN ${nextAttemptAtText}::timestamptz END)`;
  const dueRows = await db
    .select()
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.status, PR_REVIEWER_CONTENDED_STATUS),
        sql`(${nextAttemptAtExpr} IS NULL OR ${nextAttemptAtExpr} <= ${now.toISOString()}::timestamptz)`,
      ),
    )
    .orderBy(sql`${nextAttemptAtExpr} ASC NULLS FIRST`)
    .limit(50);

  for (const row of dueRows) {
    const replay = parseContendedReplay(row.payload);
    if (!replay) {
      await retireContendedRow(db, row.id, PR_REVIEWER_CONTENDED_SUPERSEDED_STATUS, "unparseable retry record");
      result.superseded += 1;
      continue;
    }
    // BLO-32198: re-check attestation before replaying. The route-level gate
    // ran when this row was written and correctly let the wake through — no
    // review existed yet. But this row is replayed here, NOT through the route,
    // so nothing re-evaluates that. A wake deferred for reviewer-unavailability
    // waits up to PR_REVIEWER_UNAVAILABLE_MAX_WAIT_MS, and in that window
    // another delivery's run can post a review at this same head; replaying
    // then produces exactly the duplicate the route gate exists to prevent, in
    // exactly the multi-hour shape that motivated it. Deferral for
    // unavailability is also the single likeliest way to open a gap that wide,
    // so the deferred path needs the check more than the live one does.
    //
    // Retired as `superseded` rather than `recovered`: the work this row
    // represents has been done, by whichever delivery won. That is the same
    // meaning the `duplicate` outcome already carries below. Checked before the
    // attempt counter and the `retried` metric, because this is not an attempt
    // that happened — counting it would overstate retries and hide the
    // supersession.
    //
    // Ask about the LIVE head, not the one frozen into the row. `context.headSha`
    // was resolved when the webhook arrived, and this replay can run up to
    // PR_REVIEWER_UNAVAILABLE_MAX_WAIT_MS later; `taskKey` is PR-scoped, so the
    // wake it replays reviews whatever the head is now, regardless of which head
    // it was queued for. Comparing against the frozen head would answer "is the
    // OLD head attested?" — and when the PR moved and was already reviewed at
    // its new head, that answer is `not_attested`, the replay proceeds, and the
    // reviewer posts the very multi-hour duplicate this block exists to stop.
    // One extra API call on a path that is already rare and already making one.
    // If the head cannot be re-resolved, fall back to the frozen head so the
    // check degrades to the old behaviour rather than being skipped.
    if (replay.context.repoFullName) {
      let liveHeadSha: string | null = null;
      try {
        liveHeadSha = await (config.resolvePrReviewHeadSha ?? githubFetchPrHeadSha)({
          repoFullName: replay.context.repoFullName,
          prNumber: replay.context.prNumber,
          // Not request-inline: the only production caller is the heartbeat
          // tick, at the end of the latched recovery chain
          // (`heartbeatRecoveryChainInFlight` in index.ts), so no GitHub
          // delivery is held open here. It is bounded because a slow read holds
          // that latch, and every tick skips recovery until it lets go
          // (BLO-38257); a timed-out read degrades to the warn below. The bound is
          // per row, not per pass: a full 50-row batch can still spend 50 x this
          // timeout here. A pass-level budget was rejected because, once spent,
          // it would send every later row to the frozen-head fallback, which is
          // the duplicate-review shape this block exists to stop.
          signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        logger.warn(
          {
            err,
            taskKey: replay.taskKey,
            deliveryId: replay.deliveryId,
            repoFullName: replay.context.repoFullName,
            prNumber: replay.context.prNumber,
            recordedHeadSha: replay.context.headSha ?? null,
          },
          "contended PR-reviewer replay could not re-resolve the live PR head; checking attestation against the head recorded at webhook time (BLO-32198)",
        );
      }
      const attestHeadSha = liveHeadSha ?? replay.context.headSha ?? null;
      const replayAttestation = attestHeadSha
        ? await allyReviewAlreadyAttestsHead({
          repoFullName: replay.context.repoFullName,
          prNumber: replay.context.prNumber,
          headSha: attestHeadSha,
          botLogin: config.prReviewerBotLogin,
          ...(config.listPrReviewsForAttestation
            ? { listPrReviews: config.listPrReviewsForAttestation }
            : {}),
        })
        : null;
      if (replayAttestation?.outcome === "attested") {
        await retireContendedRow(
          db,
          row.id,
          PR_REVIEWER_CONTENDED_SUPERSEDED_STATUS,
          "head already attested by an operative Ally review",
        );
        result.superseded += 1;
        logger.info(
          {
            taskKey: replay.taskKey,
            deliveryId: replay.deliveryId,
            repoFullName: replay.context.repoFullName,
            prNumber: replay.context.prNumber,
            headSha: attestHeadSha,
            recordedHeadSha: replay.context.headSha ?? null,
            attestingReviewCount: replayAttestation.attestingReviewCount,
          },
          "contended PR-reviewer wake superseded: this head was reviewed while the retry was deferred (BLO-32198)",
        );
        continue;
      }
    }
    const attempts = replay.attempts + 1;
    // Counted up-front so a pass that throws somewhere unexpected still shows
    // as an attempt rather than looking like it never ran.
    recordGithubReviewRequestDelivery({ state: "retried", reason: replay.context.wakeReason });

    try {
      const outcome = await attemptPrReviewerWake({
        db,
        config,
        context: replay.context,
        eventName: replay.eventName,
        deliveryId: replay.deliveryId,
        reviewerAgentIds,
      });
      if (outcome === "queued") {
        await retireContendedRow(db, row.id, PR_REVIEWER_CONTENDED_RECOVERED_STATUS, null);
        result.recovered += 1;
        logger.info(
          { taskKey: replay.taskKey, deliveryId: replay.deliveryId, attempts },
          "contended PR-reviewer wake recovered by durable retry (BLO-21995)",
        );
        continue;
      }
      if (outcome === "no_reviewer") {
        // `attemptPrReviewerWake` throws PrReviewerUnavailableError itself
        // when it sees a healthy paused reviewer. Reaching this branch means
        // every configured reviewer is in a terminal policy/configuration
        // state (terminated, pending approval, invalid chain, unknown status,
        // or missing), so retrying cannot change the answer. Retire the
        // contention record without emitting a dead-letter alert for a request
        // the configured policy has deliberately refused.
        await retireContendedRow(
          db,
          row.id,
          PR_REVIEWER_CONTENDED_SUPERSEDED_STATUS,
          "no configured reviewer is invokable",
        );
        result.superseded += 1;
        continue;
      }
      // duplicate / declined are terminal for this delivery: replaying cannot
      // change either. `duplicate` is the expected outcome when the delivery
      // that won the original race did the work.
      await retireContendedRow(db, row.id, PR_REVIEWER_CONTENDED_SUPERSEDED_STATUS, outcome);
      result.superseded += 1;
    } catch (err) {
      const contended = err instanceof PrReviewerTaskLockTimeoutError;
      // An HttpError is a business-rule refusal (the agent got paused, the
      // company went inactive): the underlying condition resolved into a
      // durable decline, not a transient failure. Retrying it four times
      // cannot change the answer, and letting it reach the exhaustion branch
      // would emit a `dead_lettered` that pages for a delivery nothing was
      // ever going to accept. Mirrors how the generic dispatch reconciler
      // treats the same class.
      if (err instanceof HttpError) {
        await retireContendedRow(
          db,
          row.id,
          PR_REVIEWER_CONTENDED_SUPERSEDED_STATUS,
          err.message,
        );
        result.superseded += 1;
        logger.info(
          { err, taskKey: replay.taskKey, deliveryId: replay.deliveryId },
          "contended PR-reviewer wake superseded: replay refused by a business rule (BLO-21995)",
        );
        continue;
      }
      const unavailable = err instanceof PrReviewerUnavailableError;
      // Reviewer downtime does not consume the lock-contention budget: it
      // re-arms on its own ladder and is bounded by how long the reviewer has
      // been gone, not by how many times we have looked (BLO-21995).
      const unavailableSince = unavailable
        ? (replay.unavailableSince ?? now.toISOString())
        : null;
      const unavailableForMs = unavailableSince
        ? now.getTime() - new Date(unavailableSince).getTime()
        : 0;
      const budgetExhausted = unavailable
        ? unavailableForMs >= PR_REVIEWER_UNAVAILABLE_MAX_WAIT_MS
        : attempts >= PR_REVIEWER_CONTENDED_MAX_ATTEMPTS;
      if (budgetExhausted) {
        await retireContendedRow(
          db,
          row.id,
          PR_REVIEWER_CONTENDED_EXHAUSTED_STATUS,
          err instanceof Error ? err.message : String(err),
        );
        // Terminal and queryable/alertable — the one outcome where a sanctioned
        // review request really is dropped, so it must never be silent.
        recordGithubReviewRequestDelivery({ state: "dead_lettered", reason: replay.context.wakeReason });
        result.exhausted += 1;
        logger.error(
          {
            err,
            taskKey: replay.taskKey,
            deliveryId: replay.deliveryId,
            attempts,
            wakeupRequestId: row.id,
            ...(unavailable ? { unavailableForMs, unavailableSince } : {}),
          },
          // NOT "redeliver from GitHub": the contended delivery answered 200
          // precisely so GitHub would not retain it, and GitHub only offers
          // redelivery for deliveries it recorded as failed. There is no
          // GitHub-side replay to perform. The full replay payload is still on
          // this row, so the recovery is in-process — flip the status back and
          // the next reconcile pass picks it up unchanged.
          "contended PR-reviewer wake exhausted its durable retries; recover in-process by resetting " +
            `agent_wakeup_requests.status from '${PR_REVIEWER_CONTENDED_EXHAUSTED_STATUS}' to ` +
            `'${PR_REVIEWER_CONTENDED_STATUS}' for this id (BLO-21995)`,
        );
        continue;
      }
      const backoffMs = unavailable
        ? (PR_REVIEWER_UNAVAILABLE_BACKOFF_MS[replay.availabilityAttempts] ??
          PR_REVIEWER_UNAVAILABLE_BACKOFF_MS.at(-1)!)
        : (PR_REVIEWER_CONTENDED_BACKOFF_MS[attempts] ?? PR_REVIEWER_CONTENDED_BACKOFF_MS.at(-1)!);
      await db
        .update(agentWakeupRequests)
        .set({
          payload: {
            ...(row.payload ?? {}),
            prReviewerContendedRetry: {
              ...replay,
              // An availability wait must not spend the contention budget, or
              // a reviewer restart dead-letters the request after ~6 minutes.
              attempts: unavailable ? replay.attempts : attempts,
              unavailableSince,
              // Walks the availability ladder while the reviewer is gone, and
              // resets once it comes back so a later outage starts over at the
              // short rung rather than inheriting the previous one's tail.
              availabilityAttempts: unavailable ? replay.availabilityAttempts + 1 : 0,
              nextAttemptAt: new Date(now.getTime() + backoffMs).toISOString(),
            },
          },
          error: err instanceof Error ? err.message : String(err),
          updatedAt: now,
        })
        .where(
          and(
            eq(agentWakeupRequests.id, row.id),
            eq(agentWakeupRequests.status, PR_REVIEWER_CONTENDED_STATUS),
          ),
        );
      result.stillContended += 1;
      if (!contended) {
        logger.warn(
          { err, taskKey: replay.taskKey, deliveryId: replay.deliveryId, attempts },
          "contended PR-reviewer wake retry failed; re-armed (BLO-21995)",
        );
      }
    }
  }

  return result;
}

async function retireContendedRow(
  db: Db,
  id: string,
  status: string,
  error: string | null,
): Promise<void> {
  await db
    .update(agentWakeupRequests)
    .set({ status, error, finishedAt: new Date(), updatedAt: new Date() })
    .where(
      and(eq(agentWakeupRequests.id, id), eq(agentWakeupRequests.status, PR_REVIEWER_CONTENDED_STATUS)),
    );
}

function prFeedbackBody(context: ResolvedEventContext): string | null {
  return context.reviewBody ?? context.commentBody ?? null;
}

function prFeedbackAuthorLogin(context: ResolvedEventContext): string | null {
  return context.reviewAuthorLogin ?? context.commentAuthorLogin ?? null;
}

// BLO-33854: the two review-shaped branches below look asymmetric — one
// classifies a body, the other returns true outright — and that asymmetry reads
// like a missing content test. It is not. DO NOT "fix" it by routing the
// feedback branch through hasActionablePrReviewFeedback.
//
// `github_pr_review_feedback` has exactly ONE producer (the issue_comment case
// of resolveEventContext), and that producer reaches the wakeReason ternary only
// when `reviewFeedback` is true — i.e. only when classifyPrReviewComment
// returned "actionable" (PEN-3383 renamed the call site; isActionablePrReviewComment
// is the equivalent boolean wrapper), and therefore hasActionablePrReviewFeedback
// has ALREADY passed on the RAW comment body. PEN-3383 additionally requires
// review STRUCTURE there, which only ever makes this branch narrower — so the
// argument below is unaffected. A non-actionable comment does not become a
// non-actionable feedback context; it becomes no context at all (`return null`).
// So the classification for this branch happened at resolve time, on better
// input, and repeating it here is at best redundant.
//
// At worst it is a fleet-wide outage. The comment path populates `commentBody`
// and leaves `reviewBody` UNDEFINED (prFeedbackBody exists precisely to coalesce
// the two), so the literal symmetric rewrite —
// `hasActionablePrReviewFeedback(context.reviewBody, context.reviewState)` —
// evaluates `hasActionablePrReviewFeedback(undefined, undefined)`, which is
// false for every comment-shaped review ever delivered. Reading `commentBody`
// instead is only slightly better: it is clamped, so a finding past the clamp
// boundary is silently dropped, against a raw-body verdict that already saw it.
//
// The live report that prompted this note (paperclip#1830 comment 5656139623)
// was a false positive from hasActionablePrReviewFeedback itself — the
// un-negated `Recommended Action … fix … before merg` clause, BLO-31446 — not
// from a missing test here. Fix over-classification in the predicate, where both
// wake paths benefit, not in this branch.
function isActionableReviewFeedbackContext(context: ResolvedEventContext): boolean {
  if (context.wakeReason === "github_pr_review_feedback") return true;
  if (context.wakeReason !== "github_pr_review_submitted") return false;
  if (context.reviewActionability) return context.reviewActionability.actionable;
  return hasActionablePrReviewFeedback(context.reviewBody, context.reviewState);
}

// BLO-30420: name why a submitted review did NOT become actionable feedback.
//
// Without this the only evidence of a classifier no-op is the ABSENCE of a
// `github_pr_review_feedback` comment, which is indistinguishable from a
// status-based suppression, a dropped delivery, or a review that never
// arrived. That ambiguity is what left frr#61's no-wake undiagnosable: the
// review WAS declined by the classifier, but nothing said so.
//
// Scoped to review submissions only. Every other PR wake reason
// (opened/synchronize/review_requested) is non-actionable by construction, not
// by a classifier decision, so reporting a suppression reason for those would
// be noise that buries the one case worth reading.
//
// Reported ONLY from the decision the delivery path already made on the raw
// body. There is deliberately no recompute fallback: context.reviewBody is
// clamped (see the field comment), and re-classifying a clamped body can land
// the clamp BETWEEN two bucket headings -- `### Critical Issues (0)` surviving
// while `### Important Issues (1)` is cut. extractAllyReportedFindingRefs then
// returns non-null-but-empty and the classifier names `all_zero`, the HEALTHY
// reason, for a body that was truncated with findings lost. The frr#61
// specimen's buckets are 25 bytes apart (4248/4273), so that window is narrow
// but real. Emitting no reason is recoverable; emitting a confidently wrong one
// rebuilds the exact ambiguity this issue exists to remove.
//
// The reason/predicate pair is projected straight out of the classifier's
// non-actionable variant rather than widened to `string`. This is the boundary
// where the value becomes a published contract (log field, response field,
// `contextSnapshot` key), so it is the boundary that has to hold the taxonomy:
// a typo, or a name invented in a hand-built decision, must fail to compile
// here rather than ship something nothing documents. It does NOT catch a reason
// legitimately ADDED to `PrReviewNonActionableReason` — that widens the `Pick`
// and compiles clean. `DECLINED_REVIEW_FEEDBACK_LOG` below is what catches an
// added reason at compile time; the `Pick` itself does not. The delegation
// guard in github-webhook.test.ts also asserts its body set against
// `PR_REVIEW_NON_ACTIONABLE_REASONS` itself (BLO-41777), so an added reason
// no body reaches reds that test. Keeping the union and its JSDoc taxonomy
// adjacent is what documents what each reason MEANS, which no exhaustiveness
// check can supply.
type PrReviewFeedbackSuppression = Pick<
  Extract<PrReviewActionabilityDecision, { actionable: false }>,
  "reason" | "predicate"
>;

// The default wording, for every reason that needs no alerting. Two of its
// users did enumerate and come up empty (`ally_review_findings_all_zero`
// parses the buckets and reads every count as zero; `review_no_blocking_
// feedback` reads the body and finds nothing blocking). Two never enumerated
// anything: `review_body_absent` is a non-string body, `review_body_empty` a
// blank one. That looseness costs nothing at `debug`/`info`, which is why
// these share one string -- unlike the `warn` case, where a dismissive
// sentence destroys the signal. The map makes per-reason wording free if a
// reader ever needs them split.
const DECLINED_REVIEW_FEEDBACK_MESSAGE =
  "github webhook declined PR review feedback delivery: classifier found no actionable findings";

// BLO-34248: how each declined reason is emitted. The reasons differ in how
// much they should worry a reader, and a single level under a single message
// makes the one suspect case selectable only by someone who already knows its
// name -- which is most of the discoverability problem BLO-30420 names.
//
//   `warn`  -- `ally_review_findings_unenumerable`: a body reached the
//              classifier with its findings already truncated away (the frr#61
//              shape). Alertable on its own, and it carries its OWN message:
//              "found no actionable findings" states the opposite of what this
//              reason means -- the classifier could not enumerate, it did not
//              enumerate and come up empty. A WARN whose own text says nothing
//              was found hands the operator a reason to dismiss it.
//   `debug` -- `ally_review_findings_all_zero`: the healthy no-op, and the
//              overwhelmingly common one.
//   `info`  -- the routine remainder (`review_body_absent` and peers).
//
// Deliberately NOT a blanket promotion of the declined path: promoting
// `review_body_absent` too would restore exactly the burial this removes,
// which is why the test carries a routine-level control alongside.
//
// A `satisfies`-checked lookup rather than a fall-through ternary, because the
// fall-through lands a reason added later on `info` under the routine wording
// SILENTLY -- the hazard named directly above (the `Pick` widens and compiles
// clean on an ADDED reason), and here that reason would be a new suspect case
// inheriting exactly the burial this exists to prevent. This is the exhaustive
// switch that closes it: adding a member to `PrReviewNonActionableReason` now
// fails to compile until its level and wording are a decision someone made.
const DECLINED_REVIEW_FEEDBACK_LOG = {
  ally_review_findings_unenumerable: {
    level: "warn",
    message:
      "github webhook declined PR review feedback delivery: Ally review findings could not be enumerated",
  },
  ally_review_findings_all_zero: { level: "debug", message: DECLINED_REVIEW_FEEDBACK_MESSAGE },
  review_body_absent: { level: "info", message: DECLINED_REVIEW_FEEDBACK_MESSAGE },
  review_body_empty: { level: "info", message: DECLINED_REVIEW_FEEDBACK_MESSAGE },
  review_no_blocking_feedback: { level: "info", message: DECLINED_REVIEW_FEEDBACK_MESSAGE },
} as const satisfies Record<
  PrReviewNonActionableReason,
  { level: "warn" | "info" | "debug"; message: string }
>;

function resolveReviewFeedbackSuppression(
  context: ResolvedEventContext,
): PrReviewFeedbackSuppression | null {
  if (context.wakeReason !== "github_pr_review_submitted") return null;
  const decision = context.reviewActionability;
  if (!decision || decision.actionable) return null;
  return { reason: decision.reason, predicate: decision.predicate };
}

function buildPrFeedbackExternalKey(context: ResolvedEventContext, deliveryId: string | null): string | null {
  if (context.commentId) return `github_issue_comment:${context.commentId}`;
  // BLO-19497: an explicit (repo, pr, review_id) key rather than the opaque
  // reviewUrl -- easier to reason about/test, and immune to GitHub ever
  // reshaping review URLs. Falls back to reviewUrl for older/synthetic
  // contexts that don't carry a numeric review id.
  if (context.reviewId !== null && context.reviewId !== undefined) {
    const repo = context.repoFullName ?? "unknown";
    const pr = context.prNumber ?? "unknown";
    return `github_pr_review_id:${repo}:${pr}:${context.reviewId}`;
  }
  if (context.reviewUrl) return `github_pr_review:${context.reviewUrl}`;
  if (context.eventUrl) return `github_event:${context.eventUrl}`;
  if (deliveryId) return `github_delivery:${deliveryId}`;
  return null;
}

function buildPrAuthorWakeIdempotencyKey(
  issueId: string,
  context: ResolvedEventContext,
  deliveryId: string | null,
): string {
  const repo = context.repoFullName ?? "unknown";
  const pr = context.prNumber ?? "unknown";
  const externalKey = buildPrFeedbackExternalKey(context, deliveryId);
  const suffix = externalKey ?? context.wakeReason;
  return `pr_review_author:${issueId}:${repo}:${pr}:${context.wakeReason}:${suffix}`;
}

function readReturnAssigneeAgentId(executionState: unknown): string | null {
  if (!executionState || typeof executionState !== "object") return null;
  const state = executionState as Record<string, unknown>;
  const returnAssignee = state.returnAssignee;
  if (!returnAssignee || typeof returnAssignee !== "object") return null;
  const principal = returnAssignee as Record<string, unknown>;
  return principal.type === "agent" && typeof principal.agentId === "string" ? principal.agentId : null;
}

function markExecutionStateChangesRequested(executionState: unknown): Record<string, unknown> | null {
  if (!executionState || typeof executionState !== "object") return null;
  const state = executionState as Record<string, unknown>;
  if (state.status !== "pending" && state.status !== "changes_requested") return null;
  return {
    ...state,
    status: "changes_requested",
    reviewRequest: null,
    lastDecisionOutcome: "changes_requested",
  };
}

function fencedText(value: string): string {
  const longestBacktickRun = Math.max(2, ...Array.from(value.matchAll(/`+/g), (match) => match[0].length));
  const fence = "`".repeat(longestBacktickRun + 1);
  return [fence + "text", value, fence].join("\n");
}

// BLO-19067: the heading and the directive under it are the highest-salience
// text in the wake this comment produces, so they must agree with the review's
// actual state. They used to be hardcoded to the changes-requested case while
// the `- State:` line two rows down rendered the truth, so an APPROVED review
// arrived titled "## Changes Requested" and told the author to "push a
// follow-up implementation pass". An author that trusts the heading pushes a
// no-op commit, which invalidates the approval it just earned and restarts CI
// (a 2.2h suite on Network-Operator-Portal) — a loop costing hours per lap.
//
// A missing/unknown state keeps the changes-requested wording: those arrive via
// the body-text heuristic on an `issue_comment` review (no formal state), which
// only classifies as actionable when the body carries findings.
function prReviewFeedbackHeadline(reviewState: string | null): { heading: string; directive: string } {
  switch (reviewState?.trim().toLowerCase().replace(/-/g, "_")) {
    case "approved":
      return {
        heading: "## Review Approved",
        // Deliberately not a flat "no changes required": a review can APPROVE
        // and still leave notes that trip the actionable-body heuristic. This
        // wording is correct in both cases and forbids the no-op push either way.
        directive:
          "The review approved this PR — no implementation pass is required by the review state. "
          + "Act on the notes below only if they identify a real defect; do not push a no-op or invented "
          + "commit, since any new push invalidates this approval and restarts CI. "
          + "Otherwise proceed to merge once required checks pass.",
      };
    case "commented":
      return {
        heading: "## Review Comments",
        directive:
          "A reviewer left comments without approving or requesting changes. Read them and address the "
          + "ones that are correct with a follow-up commit; reply on the PR with rationale where they are "
          + "wrong or out of scope. Do not push a commit just to acknowledge them.",
      };
    default:
      return {
        heading: "## Changes Requested",
        directive: "GitHub review feedback requires another implementation pass.",
      };
  }
}

function buildPrReviewFeedbackComment(context: ResolvedEventContext): string {
  const sourceUrl = context.eventUrl ?? context.reviewUrl ?? context.commentUrl ?? context.prUrl;
  const reviewer = prFeedbackAuthorLogin(context);
  const body = prFeedbackBody(context);
  const { heading, directive } = prReviewFeedbackHeadline(context.reviewState ?? null);
  const lines = [
    heading,
    "",
    directive,
    "",
    ...(context.repoFullName && context.prNumber !== null
      ? [`- PR: ${context.repoFullName}#${context.prNumber}`]
      : []),
    ...(sourceUrl ? [`- Source: ${sourceUrl}`] : []),
    ...(reviewer ? [`- Reviewer: ${reviewer}`] : []),
    ...(context.reviewState ? [`- State: ${context.reviewState}`] : []),
    // BLO-19497 AC: record the reviewed head SHA so a reader can tell a
    // stale review (against an older push) from a current one.
    ...(context.headSha ? [`- Reviewed head SHA: \`${context.headSha}\``] : []),
  ];
  if (body) {
    lines.push("", "Review body:", "", fencedText(body));
  }
  return lines.join("\n");
}

type MatchedGithubIssue = {
  id: string;
  companyId: string;
  identifier: string | null;
  assigneeAgentId: string | null;
  status: string;
  executionState: Record<string, unknown> | null;
  // BLO-19497: needed to detect a monitor left `triggered` with no scheduled
  // re-check -- the "assignee has no live wake path" signal AC #5 escalates
  // on. See isIssueMonitorTriggered.
  monitorNextCheckAt: Date | null;
  monitorLastTriggeredAt: Date | null;
  monitorAttemptCount: number;
};

async function hasExistingWakeWithIdempotencyKey(
  db: Db,
  agentId: string,
  idempotencyKey: string,
): Promise<boolean> {
  const existing = await db
    .select({ id: agentWakeupRequests.id })
    .from(agentWakeupRequests)
    .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.idempotencyKey, idempotencyKey)))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  return Boolean(existing);
}

// BLO-32381: the (repo, pull, head) identity of one escalation. This is the
// idempotency contract the AC names: a re-run of the gate's 15-minute scheduled
// sweep, or a GitHub webhook redelivery, must not post a second comment for a
// head that has already been routed -- mirroring the gate's own
// `review-gate:stale-escalation:<sha>` marker discipline, which is what stops
// it re-posting on GitHub.
//
// Keyed on head rather than on the comment id on purpose: the comment id is the
// identity of a GitHub COMMENT, and if the gate ever re-posts an escalation for
// the same head (a sweep re-run after a failed comment write, say) that is a
// second comment id for one escalation. Head is the identity of the ESCALATION.
function buildReviewGateEscalationExternalKey(context: ResolvedEventContext): string | null {
  if (!context.headSha || context.prNumber === null || context.prNumber === undefined) return null;
  const repo = context.repoFullName ?? "unknown";
  return `github_pr_review_gate_escalation:${repo}:${context.prNumber}:${context.headSha}`;
}

function buildReviewGateEscalationComment(context: ResolvedEventContext): string {
  const sourceUrl = context.commentUrl ?? context.eventUrl ?? context.prUrl;
  const lines = [
    "## Review gate escalated — Ally review is stuck, automation has stopped retrying",
    "",
    "The `review/ally-complete` gate on this PR has been `pending` with no Ally review " +
      "long enough that the gate posted an automatic re-request AND that re-request also " +
      "produced nothing. It will **not** retry again on its own, and **merge stays gated** " +
      "until this is resolved.",
    "",
    ...(context.repoFullName && context.prNumber !== null
      ? [`- PR: ${context.repoFullName}#${context.prNumber}`]
      : []),
    ...(sourceUrl ? [`- Escalation comment: ${sourceUrl}`] : []),
    ...(context.headSha
      ? [`- Escalated head SHA: \`${context.headSha}\` (may be superseded — confirm the current head)`]
      : []),
    "",
    "This is not review feedback: there are no findings to address, because no review " +
      "landed. Do not push a commit to \"address\" it.",
    "",
    "What to check, in order:",
    "",
    "1. Confirm the gate is still stuck at the CURRENT head — read the commit **statuses**, " +
      "not just the check-runs. The check-runs can all be green while " +
      "`review/ally-complete` sits `pending`/`failure`, which is why this state is easy to " +
      "miss: `gh api repos/{owner}/{repo}/commits/{head}/status`.",
    "2. If a review has since landed, this is already resolved — say so and move on.",
    "3. If not, find out why the reviewer is not responding: reviewer availability, or a " +
      "dispatch drop specific to this PR.",
  ];
  return lines.join("\n");
}

// Posts the escalation onto the owning issue exactly once per (repo, pull,
// head). Mirrors the dedup shape used by the review-feedback and
// dependabot-receipt writes: INSERT with the idempotencyKey set so it rides the
// partial unique index (issue_comments_issue_system_idempotency_idx), then
// ON CONFLICT DO NOTHING plus a follow-up read to resolve to whichever row won.
//
// Deliberately NOT a select-then-insert: two concurrent redeliveries would both
// observe "no existing row" before either committed, so the same escalation
// would post twice AND each racer would mint its own row id, leaving the
// returned commentId unstable for the wake that carries it.
async function insertReviewGateEscalationComment(
  db: Db,
  issue: MatchedGithubIssue,
  context: ResolvedEventContext,
  deliveryId: string | null,
): Promise<{ commentId: string | null; commentInserted: boolean }> {
  const externalKey = buildReviewGateEscalationExternalKey(context);
  // No key means no head, and an escalation with no readable head cannot be
  // deduped. readReviewGateEscalationHeadSha already refuses to classify such a
  // body as an escalation, so this is unreachable defence rather than a live
  // branch -- but posting an undedupable comment every 15 minutes is a bad
  // enough failure mode to guard explicitly.
  if (!externalKey) return { commentId: null, commentInserted: false };

  const metadata = {
    kind: "github_pr_review_gate_escalation",
    source: "github",
    externalKey,
    repoFullName: context.repoFullName,
    prNumber: context.prNumber,
    headSha: context.headSha,
    deliveryId,
  } as never;

  const inserted = await db
    .insert(issueComments)
    .values({
      companyId: issue.companyId,
      issueId: issue.id,
      authorType: "system",
      idempotencyKey: externalKey,
      body: buildReviewGateEscalationComment(context),
      metadata,
    })
    .onConflictDoNothing()
    .returning({ id: issueComments.id })
    .then((rows) => rows[0] ?? null);

  if (inserted) return { commentId: inserted.id, commentInserted: true };

  const existing = await db
    .select({ id: issueComments.id })
    .from(issueComments)
    .where(and(
      eq(issueComments.issueId, issue.id),
      eq(issueComments.idempotencyKey, externalKey),
    ))
    .limit(1)
    .then((rows) => rows[0]?.id ?? null);
  return { commentId: existing, commentInserted: false };
}

// BLO-19497: writes the github_pr_review_feedback comment for EVERY distinct
// actionable review, independent of the issue's current status. Before this
// fix the whole function -- comment write included -- short-circuited unless
// `issue.status === "in_review"`. Review #1 flips status to `in_progress` as
// part of its own reopen (below), so review #2+ on the same PR always found
// `status !== "in_review"` and produced ZERO comment, forever, regardless of
// how many more (distinct head_sha, review_id) reviews landed. The comment
// write must not depend on a status transition that its own predecessor
// already consumed.
//
// The reopen/reassign-to-author behavior (flipping `in_review` -> `in_progress`
// and handing the issue back to the assignee) is still status-gated -- that
// part legitimately only applies once, when the issue is parked in `in_review`
// waiting on this review's outcome. If the issue already moved on (author is
// back in_progress, or it's blocked/todo/etc.), the comment is still the full
// notification; there is nothing to "reopen".
async function reopenInReviewIssueForActionablePrFeedback(
  db: Db,
  issue: MatchedGithubIssue,
  context: ResolvedEventContext,
  deliveryId: string | null,
): Promise<{ reopened: boolean; commentId: string | null; commentInserted: boolean; assigneeAgentId: string | null }> {
  const returnAssigneeAgentId = readReturnAssigneeAgentId(issue.executionState);
  const effectiveAssigneeAgentId = returnAssigneeAgentId ?? issue.assigneeAgentId;

  const externalKey = buildPrFeedbackExternalKey(context, deliveryId);
  const now = new Date();
  const result = await db.transaction(async (tx) => {
    // Review finding (PR #1125, discovered while fixing the escalation
    // comment's own read-then-insert below): this was a SELECT-by-externalKey
    // then INSERT-if-none-found -- the same check-then-write race. Two
    // concurrent redeliveries of the same review can both observe "no
    // existing feedback comment" before either commits, posting the same
    // review's feedback twice -- and each racer's insert mints its own row
    // id, so `commentId` (which escalateUnseenBlockingReviewFeedback keys its
    // own dedup on) is no longer stable across the race either. Set
    // idempotencyKey on the insert so it rides the partial unique index
    // (issue_comments_issue_system_idempotency_idx) and use
    // ON CONFLICT DO NOTHING + a follow-up read to resolve to whichever row
    // actually won, mirroring the BLO-19037 dependabot-receipt pattern.
    let commentInserted = false;
    let commentId: string | null = null;
    if (externalKey) {
      const insertedRow = await tx
        .insert(issueComments)
        .values({
          companyId: issue.companyId,
          issueId: issue.id,
          authorType: "system",
          idempotencyKey: externalKey,
          body: buildPrReviewFeedbackComment(context),
          metadata: {
            kind: "github_pr_review_feedback",
            source: "github",
            externalKey,
            repoFullName: context.repoFullName,
            prNumber: context.prNumber,
            deliveryId,
          } as never,
        })
        .onConflictDoNothing()
        .returning({ id: issueComments.id })
        .then((rows) => rows[0] ?? null);

      if (insertedRow) {
        commentInserted = true;
        commentId = insertedRow.id;
      } else {
        // Lost the race (or this is a genuine redelivery): find the row that
        // won, via the idempotencyKey the unique index enforces on. Also
        // check the legacy metadata-only lookup for feedback comments
        // written before this dedup existed (no idempotencyKey set).
        commentId = await tx
          .select({ id: issueComments.id })
          .from(issueComments)
          .where(and(
            eq(issueComments.issueId, issue.id),
            or(
              eq(issueComments.idempotencyKey, externalKey),
              and(
                isNull(issueComments.idempotencyKey),
                sql`${issueComments.metadata}->>'kind' = 'github_pr_review_feedback'`,
                sql`${issueComments.metadata}->>'externalKey' = ${externalKey}`,
              ),
            ),
          ))
          .limit(1)
          .then((rows) => rows[0]?.id ?? null);
      }
    } else {
      commentInserted = true;
      commentId = await tx
        .insert(issueComments)
        .values({
          companyId: issue.companyId,
          issueId: issue.id,
          authorType: "system",
          body: buildPrReviewFeedbackComment(context),
          metadata: {
            kind: "github_pr_review_feedback",
            source: "github",
            externalKey: null,
            repoFullName: context.repoFullName,
            prNumber: context.prNumber,
            deliveryId,
          } as never,
        })
        .returning({ id: issueComments.id })
        .then((rows): string | null => rows[0]?.id ?? null);
    }

    let reopened = false;
    if (issue.status === "in_review" && effectiveAssigneeAgentId) {
      const executionState = markExecutionStateChangesRequested(issue.executionState);
      const patch: Partial<typeof issues.$inferInsert> = {
        status: "in_progress",
        assigneeAgentId: effectiveAssigneeAgentId,
        assigneeUserId: null,
        checkoutRunId: null,
        executionRunId: null,
        executionAgentNameKey: null,
        executionLockedAt: null,
        updatedAt: now,
      };
      if (executionState) {
        patch.executionState = executionState;
      }

      const updated = await tx
        .update(issues)
        .set(patch)
        .where(and(eq(issues.id, issue.id), eq(issues.status, "in_review")))
        .returning({ id: issues.id })
        .then((rows) => rows[0] ?? null);

      reopened = Boolean(updated);
    }

    return { reopened, commentId, commentInserted, assigneeAgentId: effectiveAssigneeAgentId };
  });

  return result;
}

// A formal "Changes Requested" review state is the blocking signal AC #5
// escalates on -- distinct from hasActionablePrReviewFeedback's broader body
// heuristics (which also catch findings embedded in an approved/commented
// review). Escalation is specifically for the formal blocking state, since
// that's the shape of the incident this issue describes (a Critical finding
// under a Changes Requested review).
function isBlockingReviewState(reviewState: string | null | undefined): boolean {
  const normalized = reviewState?.trim().toLowerCase().replace(/-/g, "_");
  return normalized === "changes_requested";
}

// Mirrors the issue-column-only branch of
// issue-execution-policy.ts's derivePersistedMonitorState: a monitor with no
// scheduled nextCheckAt but a prior trigger/attempt is `triggered` -- terminal,
// nothing re-arms it but the assignee (see BLO-19497 body). The webhook route
// doesn't load executionPolicy.monitor (the full derivation also needs the
// policy row, which isn't worth adding to this hot path), but the raw issue
// columns plus the already-loaded executionState.monitor.status are
// sufficient to detect this exact wedge, which is the one the incident and
// AC #5 are both about.
//
// Review finding (PR #1125, pullrequestreview-4888198804 / -4891307841):
// the raw columns alone treat ANY row with a historical
// monitorLastTriggeredAt/monitorAttemptCount as currently triggered, so a
// monitor that was explicitly cleared (cancelled, superseded, or resolved
// through the normal `cleared` transition -- see derivePersistedMonitorState)
// still reads as triggered here and can spuriously escalate a blocking
// review to a manager the assignee never needed. `cleared` in
// executionState.monitor is authoritative and must take precedence over the
// historical columns, exactly as derivePersistedMonitorState's own
// `fromState?.status === "cleared"` branch does before its `triggered`
// branch.
function isIssueMonitorTriggered(issue: {
  monitorNextCheckAt: Date | null;
  monitorLastTriggeredAt: Date | null;
  monitorAttemptCount: number;
  executionState?: Record<string, unknown> | null;
}): boolean {
  if (issue.monitorNextCheckAt) return false;
  const monitor = issue.executionState?.monitor as Record<string, unknown> | null | undefined;
  if (monitor?.status === "cleared") return false;
  return Boolean(issue.monitorLastTriggeredAt) || issue.monitorAttemptCount > 0;
}

// BLO-19497 AC #5: when a blocking review lands while the assignee's monitor
// is triggered/nextCheckAt-null (no live wake path), escalate to the
// assignee's manager instead of letting the finding sit unseen. Per CEO
// disposition on the issue thread: escalate to the assignee's manager via
// orgChainHealth.fullChain -- the first `running` ancestor, walking up. Not
// the board -- a missed review comment is an engineering-loop failure, not a
// governance decision.
async function escalateUnseenBlockingReviewFeedback(
  db: Db,
  heartbeat: ReturnType<typeof heartbeatService>,
  input: {
    issue: MatchedGithubIssue;
    assigneeAgentId: string;
    commentId: string | null;
    context: ResolvedEventContext;
    deliveryId: string | null;
  },
): Promise<{ escalated: boolean; managerAgentId: string | null }> {
  const companyAgentRows: AgentEligibilityAgent[] = await db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      name: agents.name,
      status: agents.status,
      reportsTo: agents.reportsTo,
    })
    .from(agents)
    .where(eq(agents.companyId, input.issue.companyId));

  const assignee = companyAgentRows.find((agent) => agent.id === input.assigneeAgentId) ?? null;
  if (!assignee) return { escalated: false, managerAgentId: null };

  const manager = getAgentOrgChainHealth({ agent: assignee, agents: companyAgentRows })
    .fullChain
    .find((entry) => entry.relation === "ancestor" && entry.status === "running");
  if (!manager) return { escalated: false, managerAgentId: null };

  const dedupeToken =
    input.commentId ?? input.context.reviewUrl ?? input.context.eventUrl ?? input.deliveryId ?? "unknown";
  const idempotencyKey = `unseen_blocking_review_escalation:${input.issue.id}:${dedupeToken}`;
  if (await hasExistingWakeWithIdempotencyKey(db, manager.id, idempotencyKey)) {
    return { escalated: false, managerAgentId: manager.id };
  }

  // Review finding (PR #1125): a prior read-then-insert (SELECT for an
  // existing escalation comment by metadata.externalKey, then INSERT if none
  // was found) is a check-then-write race across paperclip-api's replicas --
  // two concurrent redeliveries of the same review event can both observe "no
  // existing comment" before either writes, double-posting the escalation.
  // Set idempotencyKey on the insert so it rides the already-deployed partial
  // unique index (issue_comments_issue_system_idempotency_idx on
  // issueId+idempotencyKey, scoped to system comments) and use
  // ON CONFLICT DO NOTHING to make the key authoritative in the database
  // rather than in application logic. No legacy metadata-only rows exist for
  // this comment kind (github_pr_review_feedback_escalation is new in this
  // PR), so unlike reopenInReviewIssueForActionablePrFeedback's dependabot
  // receipt there is no pre-idempotencyKey data to fall back to.
  const prLine =
    input.context.repoFullName && input.context.prNumber !== null
      ? [`- PR: ${input.context.repoFullName}#${input.context.prNumber}`]
      : [];
  await db
    .insert(issueComments)
    .values({
      companyId: input.issue.companyId,
      issueId: input.issue.id,
      authorType: "system",
      idempotencyKey,
      body: [
        "## Blocking review feedback escalated",
        "",
        `${assignee.name}'s monitor is \`triggered\` with no scheduled re-check -- no live wake path -- so this ` +
          "Changes Requested review is being escalated to its manager instead of left unseen.",
        "",
        `- Assignee: ${assignee.name}`,
        `- Escalated to: ${manager.name}`,
        ...prLine,
        ...(input.context.headSha ? [`- Reviewed head SHA: \`${input.context.headSha}\``] : []),
      ].join("\n"),
      metadata: {
        kind: "github_pr_review_feedback_escalation",
        source: "github",
        externalKey: idempotencyKey,
        escalatedToAgentId: manager.id,
        escalatedFromAgentId: assignee.id,
      } as never,
    })
    .onConflictDoNothing();

  await heartbeat.wakeup(manager.id, {
    source: "automation",
    triggerDetail: "system",
    reason: "unseen_blocking_review_feedback",
    idempotencyKey,
    payload: {
      issueId: input.issue.id,
      sourceAssigneeAgentId: assignee.id,
      prNumber: input.context.prNumber,
      repoFullName: input.context.repoFullName,
      headSha: input.context.headSha,
    },
    contextSnapshot: {
      issueId: input.issue.id,
      taskId: input.issue.id,
      wakeReason: "unseen_blocking_review_feedback",
      wakeSource: "automation",
      wakeTriggerDetail: "system",
      sourceAssigneeAgentId: assignee.id,
    },
  });

  return { escalated: true, managerAgentId: manager.id };
}

const IDEMPOTENT_REVIEWER_WAKE_STATUSES = [
  "queued",
  "claimed",
  "running",
  "scheduled",
  "deferred_issue_execution",
  "coalesced",
  // `completed` is deliberately EXCLUDED. For PR-review events that refresh
  // current-head expectations, a COMPLETED reviewer wake for an earlier head
  // must not block a future event: the reviewer reviews the first head once and
  // never re-reviews any later head, so `review/ally-complete` stays pending on
  // a stale head forever (observed 2026-07-11: a batch of PRs whose authors
  // pushed fixups after the first review sat permanently un-re-reviewed). This
  // is the same failure mode already called out below for
  // `dispatch_failed_exhausted` -- a fresh webhook event deserves its own
  // attempt. Rapid-push coalescing is preserved by taskKey-scoped coalescing in
  // enqueueWakeup.
  // BLO-14395: a wake that hit an unexpected dispatch failure is durably
  // tracked under these statuses (see wakeupWithDispatchRetry /
  // reconcileFailedWakeDispatches in heartbeat.ts). `dispatch_failed` defers
  // to the pending in-flight retry (reconciliation will pick it up within
  // 15m) and `dispatch_superseded` means a retry already resolved to a
  // business-rule outcome -- both are "already handled, don't re-dispatch".
  //
  // `dispatch_failed_exhausted` is deliberately EXCLUDED: including it here
  // would let one exhausted retry chain permanently block every future
  // same-reason event on that PR, since reconciliation never re-arms
  // eligibility for new events once a row is exhausted. A fresh webhook event
  // deserves its own attempt; the taskKey-scoped coalescing in enqueueWakeup
  // already prevents any real duplicate execution if the exhausted retry chain
  // and the fresh attempt ever raced.
  "dispatch_failed",
  // BLO-25726: `dispatch_retrying` is the same "pending in-flight retry" state
  // as `dispatch_failed` -- it is what a row is set to for the duration of one
  // reconciler re-dispatch. Omitting it would silently narrow this deferral:
  // before that status existed, a row being actively re-dispatched still read
  // as `dispatch_failed` and deferred here, so leaving it out would make a
  // webhook event arriving mid-dispatch enqueue a second wake. Its claim is
  // lease-bounded, so a crashed holder defers new events for at most that
  // lease -- the same bounded wait this list already accepts above.
  "dispatch_retrying",
  "dispatch_recovered",
  "dispatch_superseded",
];

// Terminal outcomes that mean "this exact request was already consumed or
// deliberately retired". They dedup ONLY for request-scoped keys, where the key
// cannot recur except as a GitHub redelivery of the same event (BLO-18953).
//
// Without this, replaying one `x-github-delivery` after its wake finished
// enqueued the work a second time — the `completed` exclusion above was written
// for stable PR+reason keys and silently defeated delivery scoping. Worse for
// `cancelled`: pull_request.converted_to_draft retires pending reviewer runs via
// cancelPendingRunsForTask, so a late replay of the earlier `ready_for_review`
// delivery resurrected reviewer work on a PR that is a draft again.
//
// `failed` and `dispatch_failed_exhausted` stay excluded on purpose: those never
// produced a review, so a redelivery is a legitimate second chance.
const TERMINAL_REQUEST_SCOPED_IDEMPOTENT_STATUSES = ["completed", "cancelled"];

// BLO-46732: the CI-completion author wakes, collapsed to one per (issue, head).
const CI_COMPLETION_WAKE_REASONS: ReadonlySet<string> = new Set([
  "github_check_completed",
  "github_check_suite_completed",
  "github_workflow_completed",
]);
// A red lane is actionable before the rest finish. `cancelled` is absent on
// purpose: cancel-in-progress supersession produces it on every force-push.
const RED_CI_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "action_required",
  "startup_failure",
]);

function idempotentWakeStatuses(scope: WakeIdempotencyScope): string[] {
  return scope === "request"
    ? [...IDEMPOTENT_REVIEWER_WAKE_STATUSES, ...TERMINAL_REQUEST_SCOPED_IDEMPOTENT_STATUSES]
    : IDEMPOTENT_REVIEWER_WAKE_STATUSES;
}

function githubContextMetadata(context: ResolvedEventContext) {
  return {
    ...(context.prTitle ? { githubPrTitle: context.prTitle } : {}),
    ...(context.prUrl ? { githubPrUrl: context.prUrl } : {}),
    ...(context.eventUrl ? { githubEventUrl: context.eventUrl } : {}),
    ...(context.headSha ? { githubHeadSha: context.headSha } : {}),
    ...(context.commentUrl ? { githubCommentUrl: context.commentUrl } : {}),
    ...(context.reviewUrl ? { githubReviewUrl: context.reviewUrl } : {}),
    // BLO-9293: PR author login for the reviewer self-review-skip gate.
    // BLO-20886 AC3: also gates the author wake's "YOUR pull request"
    // possessive and its push instruction — owning-issue routing picks the
    // right ISSUE, but that issue's assignee is not necessarily the PR's
    // author (a `kkroo/blo-*` branch resolves to an agent's issue).
    ...(context.prAuthorLogin ? { githubPrAuthorLogin: context.prAuthorLogin } : {}),
    // PEN-5747: a label wake that did not say WHICH label moved would be
    // unactionable, and one that did not say WHO moved it would reproduce the
    // non-attestation defect the placement signal exists to close.
    ...(context.prLabelName ? { githubPrLabelName: context.prLabelName } : {}),
    ...(context.prSenderLogin ? { githubPrSenderLogin: context.prSenderLogin } : {}),
    ...(context.identifiers.length > 0 ? { githubPaperclipIdentifiers: context.identifiers } : {}),
  };
}

/**
 * Issues carrying a webhook-written `pull_request` work product for `externalId`
 * (`owner/repo#123`).
 *
 * The two `sourceTrust` guards pin the row to this route's own system writer, so
 * an agent-promoted work product can never make an unrelated issue look like the
 * PR's owner.
 *
 * Extracted (BLO-29856) because the stacked-child fan-out needs exactly this
 * lookup for a *different* PR than the one the delivery is about. One query, two
 * callers — a second hand-rolled copy is how the trust guards drift apart.
 */
async function selectIssuesLinkedToPullRequest(db: Db, externalId: string) {
  return db
    .select({
      id: issues.id,
      companyId: issues.companyId,
      identifier: issues.identifier,
      assigneeAgentId: issues.assigneeAgentId,
      status: issues.status,
      executionState: issues.executionState,
    })
    .from(issueWorkProducts)
    .innerJoin(
      issues,
      and(
        eq(issues.id, issueWorkProducts.issueId),
        eq(issues.companyId, issueWorkProducts.companyId),
      ),
    )
    .where(
      and(
        eq(issueWorkProducts.provider, "github"),
        eq(issueWorkProducts.type, "pull_request"),
        eq(issueWorkProducts.externalId, externalId),
        sql`${issueWorkProducts.metadata}->>'source' = ${PULL_REQUEST_WORK_PRODUCT_METADATA_SOURCE}`,
        sql`${issueWorkProducts.sourceTrust}->>'promotedByActorType' = 'system'`,
        sql`${issueWorkProducts.sourceTrust}->>'promotedByActorId' = ${PULL_REQUEST_WORK_PRODUCT_SOURCE_TRUST_ACTOR_ID}`,
      ),
    );
}

/**
 * What a stacked child must be told to do once its base branch merged
 * (BLO-29856). The wording is the deliverable: "just retarget" is actively wrong
 * after a rebase- or squash-merge, and that is the trap this wake exists to stop
 * anyone walking into.
 */
function stackedChildDirective(shape: MergeHistoryShape): string {
  switch (shape) {
    case "merge_commit":
      return (
        "The base merged as a merge commit, so its commits are on the target branch " +
        "under their original SHAs. Retargeting this PR to the base's target branch " +
        "is sufficient; no rebase is required."
      );
    case "rewritten":
      return (
        "The base was rebase- or squash-merged, so its commits are on the target " +
        "branch under NEW SHAs. Do NOT simply retarget: this PR's base SHA is no " +
        "longer an ancestor, so a bare retarget replays the base PR's entire diff " +
        "into this one. Rebase onto the target branch instead."
      );
    default:
      return (
        "The merge method could not be read, so it is unknown whether the base's " +
        "commit SHAs were preserved. Verify before retargeting: if the base was " +
        "rebase- or squash-merged, a bare retarget replays its whole diff into " +
        "this PR and a rebase is required instead."
      );
  }
}

type WakeableStackedChildIssue = Awaited<ReturnType<typeof selectIssuesLinkedToPullRequest>>[number] & {
  assigneeAgentId: string;
};

/**
 * The live, assigned Paperclip issues linked to one stacked child PR: the only
 * rows {@link wakeStackedChildIssues} can wake.
 *
 * Split out so a caller can ask "is this PR tracked at all?" BEFORE spending
 * installation-token GitHub reads on it (BLO-36775): this is a local query, and
 * on the `pull_request.edited` path most deliveries are for PRs nobody here
 * owns.
 */
async function selectWakeableStackedChildIssues(
  db: Db,
  repoFullName: string,
  childPrNumber: number,
): Promise<WakeableStackedChildIssue[]> {
  const rows = await selectIssuesLinkedToPullRequest(db, pullRequestExternalId(repoFullName, childPrNumber));
  // An unassigned or terminal row has nobody to wake; the orphaned PR is still
  // real, which is what the field check is for.
  return rows.filter(
    (row): row is WakeableStackedChildIssue =>
      Boolean(row.assigneeAgentId) && row.status !== "done" && row.status !== "cancelled",
  );
}

/**
 * Wake every live Paperclip issue linked to one stacked child PR (BLO-29856,
 * BLO-36775).
 *
 * Shared by the two paths that can discover the same orphaning, and that is the
 * whole reason it is a function: the `pull_request.closed` fan-out finds the
 * child by enumerating `?base=<merged head>`, while the `pull_request.edited`
 * path finds it from GitHub's own auto-retarget. On a repo without
 * `delete_branch_on_merge` only the first fires; on one with it, only the second
 * can (the branch is gone before the enumeration runs) — but the two are not
 * provably exclusive, and a redelivery of either is always possible.
 *
 * So the idempotency key lives HERE and nowhere else. It is keyed on
 * (child issue, child PR, merged base ref) and deliberately carries nothing
 * about which path observed it: the same base merge reaching the same child
 * twice is one wake, while a DIFFERENT base merging later still wakes it again.
 * Two copies of this key would make that dedup a coincidence of wording rather
 * than a property of the code.
 *
 * Prechecked rather than left to the insert, because `enqueueWakeup` stores the
 * key without enforcing it (BLO-13247).
 */
async function wakeStackedChildIssues(input: {
  db: Db;
  heartbeat: ReturnType<typeof heartbeatService>;
  /** From {@link selectWakeableStackedChildIssues}. */
  childIssues: WakeableStackedChildIssue[];
  repoFullName: string;
  childPrNumber: number;
  childPrUrl: string | null;
  mergedBaseRef: string;
  mergedBasePrNumber: number | null;
  mergeShape: MergeHistoryShape;
  directive: string;
  eventName: string;
  deliveryId: string | null;
  /** Diagnostic only — never part of the idempotency key. */
  detectedVia: "base_merge_fan_out" | "auto_retarget";
}): Promise<number> {
  let woken = 0;
  for (const childIssue of input.childIssues) {
    const stackedIdempotencyKey =
      `stacked_pr_base_merged:${childIssue.id}:${input.repoFullName}:${input.childPrNumber}:${input.mergedBaseRef}`;
    const alreadyWoken = await input.db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.agentId, childIssue.assigneeAgentId),
          eq(agentWakeupRequests.idempotencyKey, stackedIdempotencyKey),
          inArray(agentWakeupRequests.status, idempotentWakeStatuses("stable")),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (alreadyWoken) continue;

    await input.heartbeat.wakeup(childIssue.assigneeAgentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "github_stacked_pr_base_merged",
      idempotencyKey: stackedIdempotencyKey,
      payload: {
        issueId: childIssue.id,
        source: "github",
        event: input.eventName,
        deliveryId: input.deliveryId,
        repoFullName: input.repoFullName,
        prNumber: input.childPrNumber,
        prUrl: input.childPrUrl,
        mergedBasePrNumber: input.mergedBasePrNumber,
        mergedBaseRef: input.mergedBaseRef,
        mergeHistoryShape: input.mergeShape,
        directive: input.directive,
        detectedVia: input.detectedVia,
      },
      contextSnapshot: {
        issueId: childIssue.id,
        taskId: childIssue.id,
        wakeReason: "github_stacked_pr_base_merged",
        wakeSource: "automation",
        wakeTriggerDetail: "system",
        commentSource: "github",
        githubEvent: input.eventName,
        githubDeliveryId: input.deliveryId,
        githubRepoFullName: input.repoFullName,
        githubPrNumber: input.childPrNumber,
        githubMergedBasePrNumber: input.mergedBasePrNumber,
        githubMergedBaseRef: input.mergedBaseRef,
        githubMergeHistoryShape: input.mergeShape,
        githubStackedChildDirective: input.directive,
        githubStackedChildDetectedVia: input.detectedVia,
      },
    });
    woken += 1;
  }
  return woken;
}

/**
 * Cap on deliveries this router processes at once (BLO-47034).
 *
 * GitHub delivers CI events in bursts — measured 1,159/min on 2026-10-15 22:12Z,
 * mostly `check_run`/`workflow_run` — and before this bound every delivery
 * started its DB work the instant it arrived. Reproduced with 120 concurrent
 * `check_run.completed` deliveries on one 18-connection pool: `active` 18/18,
 * 103 queries waiting, an unrelated `select 1` delayed 2.5–3.1 s. That held
 * both before and after BLO-46732 cut a CI lane to 2 queries, because even a
 * cheap first query queues when a hundred land at once. In production the same
 * shape stalled every API request on the pod for 1–3 minutes, including
 * `/api/cli-auth/me`, which the auth proxies time out at 5 s.
 *
 * So bound the deliveries, not the queries: at most `floor(poolMax / 3)` are
 * in the handler at once. A CI delivery holds one connection at a time, so a CI
 * burst takes at most a third of the pool; a reviewer-wake delivery can hold
 * two (see {@link derivePrReviewerWakeMaxConcurrency}), so even a burst made
 * entirely of those leaves a third free. The rest wait here, in-process and
 * FIFO, rather than in postgres.js's queue in front of interactive traffic.
 *
 * Derived from {@link POSTGRES_POOL_MAX} for the same reason as the reviewer
 * bound: shrinking the pool must shrink this with it.
 *
 * Scope: this bounds work done before the response is sent. Fire-and-forget
 * tails that outlive it (`runPrCommentReviewGateCheck` and retirement enqueues,
 * `enrichAuthoredLocForRow`) run outside the bulkhead; they sit on
 * pull_request/merge paths, not the CI burst this was measured on.
 */
export function deriveGithubWebhookMaxConcurrentDeliveries(poolMax: number, dedicatedPool = false): number {
  // A dedicated pool has no interactive traffic to protect, so the only
  // constraint left is the reviewer-wake nest: every delivery may hold 2
  // connections and still fit (BLO-47034).
  return Math.max(1, Math.floor(poolMax / (dedicatedPool ? 2 : 3)));
}

// ponytail: bounds memory, not latency — past this, a delivery is refused 503
// rather than queued. At the measured drain rate a queue this deep is already
// far past GitHub's 10 s window, so the delivery has failed on GitHub's side
// either way; refusing only stops a DB outage from growing the queue forever.
const GITHUB_WEBHOOK_MAX_QUEUED_DELIVERIES = 2000;

export function githubWebhookRoutes(db: Db, config: GithubWebhookConfig) {
  const router = Router();
  const poolMax = config.poolMax ?? POSTGRES_POOL_MAX;
  prReviewerWakeMaxConcurrency = derivePrReviewerWakeMaxConcurrency(poolMax);
  const maxConcurrentDeliveries =
    config.maxConcurrentDeliveries
    ?? deriveGithubWebhookMaxConcurrentDeliveries(poolMax, config.dedicatedPool);
  let deliveriesInFlight = 0;
  const deliveryWaiters: Array<() => void> = [];
  const releaseDeliverySlot = () => {
    // Hand the slot straight to the next waiter, as releasePrReviewerWakeSlot does.
    const next = deliveryWaiters.shift();
    if (next) next();
    else deliveriesInFlight -= 1;
  };

  router.post("/", async (req, res) => {
    // BLO-39378: count every inbound delivery that reaches this router, on
    // every exit path, from one listener. `close` always fires — unlike
    // `finish`, which an aborted response never reaches — so no delivery
    // handled here escapes and reads back later as "GitHub stopped
    // delivering". Counting here rather than at each `res.status(...)` call
    // site is also what keeps a future early return from silently falling
    // out of the denominator; this counter's whole job is that its flatline
    // is the fault.
    //
    // ⚠ Boundary, stated rather than left implicit because this gap INVERTS
    // attribution instead of hiding it. `registerBodyParsers(app)`
    // (server/src/app.ts) mounts `express.json({ limit: "10mb" })` app-wide
    // ahead of this router, and a parse failure is answered by `next(err)` —
    // which skips every remaining non-error middleware, this one included.
    // So an oversized-payload 413, or a malformed-JSON 400, never registers
    // this listener. Detection still survives (the counter stays flat and an
    // `== 0` alert still fires), but the flatline then reads as "GitHub
    // stopped delivering" when deliveries are in fact arriving and being
    // refused at our own edge — one of the shape-B causes this counter is
    // for. Closing it means hoisting this listener into a middleware mounted
    // before the parser; deliberately not done here. GitHub does not emit
    // malformed JSON, so the reachable half is the 10 MB cap.
    res.on("close", () => {
      // A throw here is an uncaught exception, not a 500: this listener runs
      // outside Express's error handling, so an unguarded metrics fault would
      // take the api down on the delivery path it exists to measure.
      try {
        recordGithubWebhookDelivery({
          event: req.header("x-github-event"),
          outcome: !res.writableEnded
            ? "error"
            : res.statusCode === 401
              ? "rejected_signature"
              : res.statusCode < 400
                ? "accepted"
                : "error",
        });
      } catch (err) {
        logger.warn({ err }, "failed to record github webhook delivery metric");
      }
    });

    if (!config.webhookSecret) {
      logger.warn("github webhook received but GITHUB_WEBHOOK_SECRET is not configured; refusing");
      res.status(503).json({ error: "github webhook not configured" });
      return;
    }

    const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody;
    if (!rawBody) {
      res.status(400).json({ error: "rawBody missing — body parser middleware misconfigured" });
      return;
    }

    const signature = req.header("x-hub-signature-256");
    if (!verifyGithubSignature(rawBody, signature, config.webhookSecret)) {
      logger.warn(
        { signaturePresent: Boolean(signature) },
        "github webhook signature mismatch; rejecting",
      );
      res.status(401).json({ error: "invalid signature" });
      return;
    }

    // Admission comes AFTER signature verification (pure CPU, no DB), so an
    // unsigned flood is answered 401 at once and can never occupy a slot or a
    // queue position that a signed GitHub delivery needs.
    if (deliveriesInFlight < maxConcurrentDeliveries) {
      deliveriesInFlight += 1;
    } else if (deliveryWaiters.length >= GITHUB_WEBHOOK_MAX_QUEUED_DELIVERIES) {
      logger.error(
        { event: req.header("x-github-event"), deliveryId: req.header("x-github-delivery") },
        "github webhook delivery refused: bulkhead queue full (BLO-47034)",
      );
      res.status(503).json({ error: "github webhook busy" });
      return;
    } else {
      await new Promise<void>((resolve) => deliveryWaiters.push(resolve));
    }
    try {
      await handleDelivery(req, res, rawBody);
    } finally {
      releaseDeliverySlot();
    }
  });

  async function handleDelivery(req: Request, res: Response, rawBody: Buffer): Promise<void> {
    const eventName = req.header("x-github-event") ?? "";
    const deliveryId = req.header("x-github-delivery") ?? null;
    const payload = (req.body ?? {}) as Record<string, unknown>;
    let reviewGateReceipt: Record<string, unknown> | null = null;
    // BLO-53674: a failed synchronous revocation still answers 503, but only
    // after the reviewer wake below has run. Returning early dropped the Ally
    // wake for the pushed head; the gate row itself stays `capturing` and the
    // poller re-drives it (resetStaleGithubReviewGateDeliveries) within the
    // 10-minute capture window; past that the row is expired, not retried.
    let reviewGateFailure: Record<string, unknown> | null = null;
    const respond = (status: number, body: Record<string, unknown>) => {
      if (res.headersSent) return;
      if (reviewGateFailure) {
        res.status(503).json(reviewGateFailure);
        return;
      }
      res.status(reviewGateReceipt ? 202 : status).json(reviewGateReceipt ?? body);
    };

    if (config.reviewGateAuthority?.repositories.length) {
      const gateDelivery = await enqueueGithubReviewGateDelivery({
        db,
        eventName,
        deliveryId,
        rawBody,
        payload,
        config: config.reviewGateAuthority,
      });
      if (gateDelivery.matched && !gateDelivery.queued) {
        logger.error(
          {
            event: eventName,
            deliveryId,
            repoFullName: gateDelivery.repoFullName,
            prNumber: gateDelivery.prNumber,
            reason: gateDelivery.reason,
          },
          "github review-gate delivery could not be persisted",
        );
        res.status(gateDelivery.reason === "delivery_id_payload_conflict" ? 409 : 503).json({
          error: "github review-gate delivery was not queued",
          reason: gateDelivery.reason,
        });
        return;
      }
      if (gateDelivery.matched) {
        if (gateDelivery.requiresRevocation && config.reviewGateAuthority.authorityEnabled) {
          const revocation = await activateGithubReviewGateDelivery(db, gateDelivery.deliveryDbId);
          if (!revocation.ok) {
            logger.error(
              {
                event: eventName,
                deliveryId,
                deliveryDbId: gateDelivery.deliveryDbId,
                reason: revocation.reason,
              },
              "github review-gate delivery persisted but pending revocation failed; " +
                "continuing to the reviewer wake before answering 503 (BLO-53674)",
            );
            reviewGateFailure = {
              error: "github review-gate pending revocation failed",
              reason: revocation.reason,
            };
          }
        }
        logger.info(
          {
            event: eventName,
            deliveryId,
            repoFullName: gateDelivery.repoFullName,
            prNumber: gateDelivery.prNumber,
            deliveryDbId: gateDelivery.deliveryDbId,
            duplicate: gateDelivery.duplicate,
          },
          "github review-gate delivery queued durably",
        );
        reviewGateReceipt = {
          ok: true,
          reviewGateDeliveryQueued: true,
          deliveryId,
          duplicate: gateDelivery.duplicate,
        };
      }
    }

    if (!WAKE_DRIVING_EVENTS.has(eventName)) {
      // Acked but ignored. GitHub retries on non-2xx, and it would
      // hammer us if we 4xx'd every event we don't handle.
      respond(200, { ok: true, ignored: eventName });
      return;
    }

    let context = resolveEventContext(eventName, payload, {
      prReviewerBotLogin: config.prReviewerBotLogin,
      // BLO-18273/BLO-21618/BLO-33589: surface all three silent drops in this
      // handler — an agent request missing the marker, a marker-bearing request
      // disqualified by an incidental heading match, and a marker-bearing
      // request that never names the reviewer (see the three reasons on
      // `onSuppressedReviewRequest`). None produces a wake or an error
      // otherwise; this callback is the only trace any of them ever leaves.
      onSuppressedReviewRequest: (info) => {
        // Keyed by reason rather than chained ternaries on purpose: a future
        // fourth reason then fails to typecheck here instead of silently
        // inheriting the missing_marker text and counter, which is exactly how
        // BLO-33589's drop stayed invisible.
        const report: Record<
          typeof info.reason,
          { suppressionReason: string; message: string }
        > = {
          marker_disqualified_by_heading: {
            suppressionReason: "reviewer_bot_authored_request_disqualified_by_heading",
            message:
              "github webhook reviewer wake skipped: @ally request carries a valid start-of-body " +
              "<!-- paperclip:review-request --> marker, but its body also contains a standalone Ally " +
              "consolidated-review heading, so the self-echo guard (BLO-15799/BLO-18865) treated it as the " +
              "reviewer's own output (BLO-21618); no review was requested",
          },
          missing_marker: {
            suppressionReason: "reviewer_bot_authored_request_missing_marker",
            message:
              "github webhook reviewer wake skipped: @ally request authored by the reviewer bot login carries no " +
              "start-of-body <!-- paperclip:review-request --> marker, so it is indistinguishable from the " +
              "reviewer's own output (BLO-18865/BLO-18273); no review was requested",
          },
          missing_mention: {
            suppressionReason: "reviewer_bot_authored_request_missing_mention",
            message:
              "github webhook reviewer wake skipped: request carries a valid start-of-body " +
              "<!-- paperclip:review-request --> marker but never mentions the reviewer, and the marker alone " +
              "does not request a review (BLO-33589); no review was requested",
          },
        };
        const { suppressionReason, message } = report[info.reason];
        logger.warn(
          {
            event: eventName,
            deliveryId,
            repoFullName: info.repoFullName,
            prNumber: info.prNumber,
            commentId: info.commentId,
            commentAuthorLogin: info.commentAuthorLogin,
            commentUrl: info.commentUrl,
            suppressionReason,
          },
          message,
        );
      },
      // BLO-23059: the paused-notice drop kills two wakes (reviewer counter-review
      // and PR author), so it is the higher-impact silent drop of the two and
      // needs the same structured trace. `info` at this level rather than
      // `warn`: unlike the missing-marker case there is nothing to fix — the
      // suppression is the intended steady state for as long as Code Review
      // stays unlinked, and the CEO recorded that decision on BLO-23059.
      onSuppressedReviewSubmission: (info) => {
        logger.info(
          {
            event: eventName,
            deliveryId,
            repoFullName: info.repoFullName,
            prNumber: info.prNumber,
            reviewAuthorLogin: info.reviewAuthorLogin,
            reviewState: info.reviewState,
            reviewUrl: info.reviewUrl,
            suppressionReason: "claude_code_review_service_notice",
          },
          "github webhook wakes skipped: claude[bot] submitted a formal review whose body is the " +
            "Claude Code Review paused/disabled org-settings notice, not findings (BLO-23059); " +
            "neither the reviewer counter-review wake nor the PR-author wake was enqueued",
        );
      },
      // PEN-3383: `warn`, for the same reason as the escalation drop below —
      // the interesting case is not the one this fires on today. Today every
      // hit is an agent's own PR reply being correctly kept out of the feedback
      // path. But if Ally's review template ever stops emitting BOTH the
      // consolidated header and the `Reviewed head:` attestation, a genuine
      // comment-shaped review lands here and is dropped, and this line is the
      // only thing that would say so. A sustained run of these on bodies that
      // read like real reviews means the structure predicate needs widening,
      // not that the reviewer went quiet.
      onSuppressedReviewFeedback: (info) => {
        logger.warn(
          {
            event: eventName,
            deliveryId,
            repoFullName: info.repoFullName,
            prNumber: info.prNumber,
            commentId: info.commentId,
            commentAuthorLogin: info.commentAuthorLogin,
            commentUrl: info.commentUrl,
            suppressionReason: "review_feedback_comment_not_review_shaped",
          },
          "github webhook review-feedback wake skipped: a reviewer-identity comment carried " +
            "findings-shaped text but no review structure (no consolidated header, no " +
            "`Reviewed head:` attestation), so it is an agent's own PR reply rather than a " +
            "review (PEN-3383). Identity cannot separate the two -- agents post through the " +
            "reviewer's own GitHub App seat",
        );
      },
      // BLO-32381: `warn`, not `info`, and deliberately so. Unlike the
      // Code-Review notice above there IS something to fix in one of the two
      // situations this fires on, and the two are indistinguishable from the
      // payload alone: either an identity that is not the gate posted an
      // escalation marker (the abuse the guard exists to stop -- correct
      // suppression, worth seeing), or the gate's own credential changed and a
      // REAL escalation is now being dropped. The second is precisely the
      // silence this row was opened about, so it cannot be logged at a level
      // anyone filters out.
      onSuppressedEscalationAuthor: (info) => {
        logger.warn(
          {
            event: eventName,
            deliveryId,
            repoFullName: info.repoFullName,
            prNumber: info.prNumber,
            headSha: info.headSha,
            commentAuthorLogin: info.commentAuthorLogin,
            commentAuthorType: info.commentAuthorType,
            expectedAuthorLogin: REVIEW_GATE_ESCALATION_PRODUCER_LOGIN,
            suppressionReason: "escalation_marker_author_not_allowlisted",
          },
          "github webhook escalation routing skipped: a well-formed review-gate escalation marker was " +
            "authored by an identity that is not the allowlisted gate producer (BLO-32381). Either the " +
            "marker was forged -- suppression is correct -- or sweep-stale-pending's credential changed " +
            "and a real escalation is going unrouted; if the latter, update " +
            "REVIEW_GATE_ESCALATION_PRODUCER_LOGIN",
        );
      },
    });

    // GitHub's issue_comment payload identifies the PR but does not include
    // `pull_request.head.sha`. Reviewer runs persist the head in their
    // contextSnapshot and the evidence gate compares against that exact value;
    // without this lookup a valid Ally comment review is recorded with no head
    // and can never satisfy the gate. Do this only for actionable review
    // comments, and never infer a SHA from comment prose.
    if (
      context &&
      eventName === "issue_comment" &&
      (context.wakeReason === "github_pr_review_requested" ||
        context.wakeReason === "github_pr_review_feedback") &&
      !context.headSha &&
      typeof context.prNumber === "number" &&
      context.repoFullName
    ) {
      const resolveHeadSha = config.resolvePrReviewHeadSha ?? githubFetchPrHeadSha;
      try {
        const headSha = await resolveHeadSha({
          repoFullName: context.repoFullName,
          prNumber: context.prNumber,
          signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
        });
        if (headSha) {
          context = { ...context, headSha };
        } else {
          logger.warn(
            {
              event: eventName,
              deliveryId,
              repoFullName: context.repoFullName,
              prNumber: context.prNumber,
              wakeReason: context.wakeReason,
            },
            "github webhook could not resolve current PR head for review comment; continuing without head context",
          );
        }
      } catch (err) {
        logger.warn(
          {
            err,
            event: eventName,
            deliveryId,
            repoFullName: context.repoFullName,
            prNumber: context.prNumber,
            wakeReason: context.wakeReason,
          },
          "github webhook PR-head lookup failed for review comment; continuing without head context",
        );
      }
    }

    // BLO-21078: fleet-wide visibility into workflow_run conclusions, so a
    // mass-cancellation wave (GitHub cancelling live runners mid-job across
    // unrelated PRs, as opposed to an ordinary per-PR `failure`) is a metric
    // instead of something only noticed by an author reading job conclusions.
    if (eventName === "workflow_run") {
      const workflowRun = payload.workflow_run as Record<string, unknown> | undefined;
      const repository = payload.repository as Record<string, unknown> | undefined;
      const repoFullName = readStringField(repository, "full_name");
      const headBranch = readStringField(workflowRun, "head_branch");
      const runIdValue = workflowRun?.id;
      const runId = typeof runIdValue === "number" ? runIdValue : null;
      const createdAt = Date.parse(readStringField(workflowRun, "created_at") ?? "");
      // Feed the supersession tracker off every action (requested/in_progress/
      // completed), not just `completed` — a superseding run's existence has
      // to be observed before the superseded run's own `completed` delivery
      // arrives, and that superseding run is very often still mid-flight (not
      // yet completed) at that moment.
      recordWorkflowRunSighting(repoFullName, headBranch, runId, createdAt);

      // `context` is only non-null here for a *completed* workflow_run (see
      // the `action !== "completed"` guard in resolveEventContext's
      // workflow_run case) — exactly the terminal event this counter wants
      // once per run.
      if (context) {
        const conclusion = readStringField(workflowRun, "conclusion");
        const updatedAt = Date.parse(readStringField(workflowRun, "updated_at") ?? "");
        const supersession =
          conclusion === "cancelled"
            ? classifyWorkflowRunSupersession(repoFullName, headBranch, runId, updatedAt)
            : "none";
        recordGithubWorkflowRunConclusion(conclusion, supersession);
      }
    }

    // BLO-27608: the review-OUTPUT counter. Every other GitHub review metric is
    // request-side and read healthy right through the ~8.6h fleet-wide review
    // blackout on 2026-08-12 (BLO-27123), because the runs really were enqueued
    // and dispatched — they died at the model call and produced no artifact.
    // This is the only signal that separates "a review came out" from "a run
    // started". Recorded off the signed payload, before and independent of every
    // wake decision below: the reviewer's own review is dropped as a self-echo
    // and a clean comment-shaped review resolves to no context at all, so
    // anything downstream of those would zero exactly the series we need.
    const postedReview = resolvePostedReviewObservation(
      eventName,
      payload,
      config.prReviewerBotLogin,
    );
    if (postedReview) {
      recordGithubReviewPosted({
        repo: postedReview.repoFullName,
        surface: postedReview.surface,
      });
      logger.info(
        {
          event: eventName,
          deliveryId,
          repoFullName: postedReview.repoFullName,
          prNumber: postedReview.prNumber,
          surface: postedReview.surface,
        },
        "github webhook observed a published reviewer review",
      );
    }

    // BLO-64489. Detached so the webhook ack never waits on GitHub. A missed
    // delivery leaves the approval for `ally-review-consistency` to report.
    const nonApprovingVerdict = resolveNonApprovingReviewerVerdict(eventName, payload, config.prReviewerBotLogin);
    if (nonApprovingVerdict) {
      const { repoFullName, prNumber } = nonApprovingVerdict;
      void (config.dismissStaleReviewerApprovals ?? githubDismissStaleReviewerApprovals)(nonApprovingVerdict)
        .then((outcome) => {
          if (!outcome || outcome.failed.length > 0) {
            logger.warn({ repoFullName, prNumber, outcome }, "could not dismiss stale reviewer approvals");
          } else if (outcome.dismissed.length > 0) {
            logger.info({ repoFullName, prNumber, outcome }, "dismissed stale reviewer approvals");
          }
        })
        .catch((err) => {
          logger.warn({ err, repoFullName, prNumber }, "could not dismiss stale reviewer approvals");
        });
    }

    // A consolidated review can arrive as a plain issue comment, which GitHub
    // does not reflect in reviewDecision. Run the opt-in status gate directly
    // from the signed payload, independent of Paperclip issue matching and the
    // author-wake decision. It remains detached so GitHub webhook acknowledgement
    // is never delayed by a GitHub API read/write.
    const commentReviewGateTrigger = resolvePrCommentReviewGateWebhookTrigger(
      eventName,
      payload,
      config.prReviewerBotLogin,
    );
    if (commentReviewGateTrigger) {
      // The head this delivery is about, read from the signed payload only.
      // `headSha` is absent on the review and comment triggers by design — the
      // live evaluation resolves the head itself so a status is never written
      // to a commit the branch has moved past — so take it from the payload's
      // own `pull_request.head.sha` here. `issue_comment` carries no head at
      // all and gets no backstop rather than an API read before the ack; Ally
      // has used the reviews surface for 33 of 33 measured consolidated
      // reviews, so that is the rare path, not the common one.
      const commentReviewGateBackstopSha =
        commentReviewGateTrigger.headSha
        ?? readStringField(
          (payload.pull_request as Record<string, unknown> | undefined)?.head as
            | Record<string, unknown>
            | undefined,
          "sha",
        );
      // Durable backstop, queued BEFORE the detached evaluation below and
      // before this request acks (BLO-36819). That evaluation is the sole
      // writer of this status context and has no retry that outlives the
      // process: a fetch failure past its bounded retries, a refused status
      // POST, or an API pod restart mid-flight all leave the previous verdict
      // standing forever. frr#105 sat red for hours after a clean at-head
      // review for exactly that reason.
      //
      // Cheap because it is self-cancelling: the outbox skips the row when a
      // status for this context was written at or after the row was queued, so
      // on every webhook whose live evaluation lands — which is ~98% of them —
      // this costs one upsert and one status read, and no GitHub write.
      // `loadConfig()`, not the injected route config: the gate's status
      // context is deployment configuration (the same value
      // runPrCommentReviewGateCheck reads), not a route seam.
      // The config read sits INSIDE the try (BLO-36819 review): loadConfig()
      // re-derives the config file on every call and can throw, and a throw
      // here would skip the live evaluation below and fail the ack. Losing the
      // backstop is the tolerable outcome; losing the gate is not.
      try {
        const commentReviewGateContext = loadConfig().prCommentReviewGateStatusContext.trim();
        if (commentReviewGateContext && commentReviewGateBackstopSha) {
          await enqueueGithubCommitStatusDelivery(db, {
            companyId: null,
            sourceRunId: null,
            repoFullName: commentReviewGateTrigger.repoFullName,
            sha: commentReviewGateBackstopSha,
            context: commentReviewGateContext,
            // Placeholder: a reevaluate row computes its own verdict and never
            // publishes this state. `pending` is the safe value if a future
            // change ever did replay it.
            state: "pending",
            description: "Comment-review gate re-evaluation queued.",
            reevaluate: true,
            delayMs: COMMENT_REVIEW_GATE_REEVALUATION_DELAY_MS,
            prNumber: commentReviewGateTrigger.prNumber,
            prUrl: commentReviewGateTrigger.prUrl,
          });
        }
      } catch (err) {
        // Never fail the ack for the backstop. Losing it costs the behavior
        // we had before this existed, not a redelivery storm.
        logger.warn(
          { err, deliveryId, event: eventName, ...commentReviewGateTrigger },
          "github webhook comment-review gate re-evaluation enqueue failed (non-fatal)",
        );
      }
      // Build the input once and hand the SAME object to both branches, so the
      // injection seam observes the real argument — including `db`. When the
      // seam was called with the bare trigger, no webhook-level test could
      // assert that production actually supplies the serialization handle.
      const commentReviewGateInput = { ...commentReviewGateTrigger, db };
      const commentReviewGateCheck = config.runPrCommentReviewGateCheck
        ? config.runPrCommentReviewGateCheck(commentReviewGateInput)
        : runPrCommentReviewGateCheck(commentReviewGateInput);
      void commentReviewGateCheck
        .then((result) => {
          // The disabled default must be silent; otherwise every PR webhook in
          // a deployment that has not opted in would emit a warning.
          if (!result.posted && result.reason === "not_configured") return;
          if (!result.posted && result.retirementDeliveries) {
            void Promise.all(result.retirementDeliveries.map((delivery) =>
              enqueueGithubCommitStatusDelivery(db, {
                // Explicitly provenance-less: a retirement is triggered by the
                // webhook, not by an agent run, so there is no company or run
                // to attribute it to. Passing `null` rather than omitting the
                // keys is deliberate — the enqueue normalizes either shape, but
                // the omission read as an oversight to several reviewers and is
                // what the NULL semantics of preserveExistingDelivery rely on.
                companyId: null,
                sourceRunId: null,
                repoFullName: commentReviewGateTrigger.repoFullName,
                sha: delivery.sha,
                context: delivery.context,
                state: delivery.state,
                description: delivery.description,
                targetUrl: delivery.targetUrl,
                prNumber: commentReviewGateTrigger.prNumber,
                prUrl: commentReviewGateTrigger.prUrl,
                forceWrite: true,
              }),
            )).catch((err) => {
              logger.error(
                { err, event: eventName, deliveryId, ...commentReviewGateTrigger },
                "github webhook comment-review retired-context retry enqueue failed",
              );
            });
          }
          // `coalesced` is healthy: another evaluation held this head and a
          // re-evaluation is durably queued behind it.
          logger[result.posted || result.reason === "coalesced" ? "info" : "warn"](
            { deliveryId, event: eventName, ...commentReviewGateTrigger, result },
            "github webhook comment-review gate check completed",
          );
        })
        .catch((err) => {
          logger.warn(
            { err, deliveryId, event: eventName, ...commentReviewGateTrigger },
            "github webhook comment-review gate check failed (non-fatal)",
          );
        });
    }

    // A closed or newly-drafted PR cannot produce useful reviewer work. Retire
    // every queued or scheduled-retry run for its stable task scope so it does
    // not consume the reviewer's single external-lifecycle slot hours later.
    // Running reviews are left alone: they may already be posting a final
    // result, and forcibly deleting their Job would be more disruptive than
    // letting them finish.
    const reviewerRunsCancelled = await (async () => {
      const reviewerAgentIds = configuredPrReviewerAgentIds(config);
      const reviewerWorkRetired =
        context?.wakeReason === "github_pr_closed" ||
        context?.wakeReason === "github_pr_converted_to_draft";
      if (
        reviewerAgentIds.length === 0 ||
        !reviewerWorkRetired ||
        !context ||
        typeof context.prNumber !== "number"
      ) {
        return 0;
      }

      const reviewerContext = context;
      const reviewerPrNumber = reviewerContext.prNumber;
      if (typeof reviewerPrNumber !== "number") return 0;
      const reviewerTaskKey = buildPrReviewerTaskKey({
        ...reviewerContext,
        prNumber: reviewerPrNumber,
      });
      const heartbeat = heartbeatService(db, {
        pluginWorkerManager: config.pluginWorkerManager,
        ...config.heartbeatOptions,
      });
      const reason = `Cancelled because GitHub PR ${reviewerContext.repoFullName ?? "unknown"}#${reviewerPrNumber} ${
        reviewerContext.wakeReason === "github_pr_closed" ? "closed" : "became a draft"
      } before review dispatch`;
      let cancelled = 0;
      for (const reviewerAgentId of reviewerAgentIds) {
        cancelled += await heartbeat.cancelPendingRunsForTask(
          reviewerAgentId,
          reviewerTaskKey,
          reason,
        );
      }
      logger.info(
        {
          deliveryId,
          repoFullName: reviewerContext.repoFullName,
          prNumber: reviewerPrNumber,
          wakeReason: reviewerContext.wakeReason,
          reviewerTaskKey,
          reviewerCount: reviewerAgentIds.length,
          cancelled,
        },
        "github webhook retired pending reviewer runs for PR lifecycle transition",
      );
      return cancelled;
    })();

    // PR-review wake fires independently of the identifier-matching
    // issue-assignee wake below: it targets a dedicated reviewer agent so
    // PRs without a paperclip identifier in the branch/title/body still
    // get reviewed. We fire it once per delivery, only for the events
    // that should drive a review:
    //   - pull_request.opened          — new PR ready for first review
    //   - pull_request.reopened        — explicit retry / renewed review signal
    //   - pull_request.ready_for_review — draft promoted to ready
    //   - pull_request.synchronize     — author pushed a fixup after a review;
    //       reviewer runs are coalesced by the stable PR-scoped taskKey under
    //       the same per-agent lock used by close retirement, and duplicate
    //       wake requests are skipped by the PR+reason idempotency precheck, so
    //       rapid pushes don't fan out per push.
    //   - issue_comment.created with @ally — explicit operator re-review request.
    //       A Paperclip agent gets the same path by prefixing the comment with
    //       `<!-- paperclip:review-request -->` (BLO-18865); without that marker
    //       its comment is indistinguishable from the reviewer bot's own output
    //       by author login and is dropped.
    //   - pull_request_review.submitted — request a counter-review pass; the
    //       reviewer's OWN posted review is filtered as a self-echo (BLO-15799,
    //       see isReviewerSelfEchoReview).
    // (pull_request.closed/converted_to_draft retire pending work above;
    //  check_run/workflow_run are handled by the issue-assignee CI-completion
    //  path.)
    const reviewerWakeFired = await (async () => {
      const reviewerAgentIds = configuredPrReviewerAgentIds(config);
      if (reviewerAgentIds.length === 0) {
        if (shouldFirePrReviewerWake(context)) {
          logger.warn(
            {
              event: eventName,
              deliveryId,
              wakeReason: context.wakeReason,
              prNumber: context.prNumber,
              repoFullName: context.repoFullName,
            },
            "github webhook reviewer wake skipped: reviewer agent not configured",
          );
        }
        return false;
      }
      if (!shouldFirePrReviewerWake(context)) return false;
      // BLO-15799: don't enqueue a reviewer wake for the reviewer's own posted
      // review — that's a self-echo, not new review work (see
      // isReviewerSelfEchoReview). One log line so the suppression is
      // observable in production.
      if (isReviewerSelfEchoReview(context, config.prReviewerBotLogin)) {
        logger.info(
          {
            deliveryId,
            repoFullName: context.repoFullName,
            prNumber: context.prNumber,
            reviewAuthorLogin: context.reviewAuthorLogin,
          },
          "github webhook reviewer wake skipped: self-echo of the reviewer's own posted review",
        );
        return false;
      }
      // BLO-32198: don't wake the reviewer for a head it has already reviewed.
      //
      // Until this check existed the only thing enforcing "at most one
      // operative Ally App review per (PR, head)" — invariant I1 of
      // scripts/check-ally-review-consistency.mjs — was a prose instruction to
      // the agent (.planning/ally-agent/AGENTS.md "Step 2"), which is not the
      // agent's live instruction source and so was advisory. Four open PRs were
      // measured carrying duplicate operative reviews at one head, with gaps
      // from 53 s to 6h35m; a spread that wide is a step being skipped, not a
      // delivery race, and the delivery/comment-scoped idempotency keys above
      // cannot catch it because two DIFFERENT wake sources at one head
      // legitimately produce two different keys.
      //
      // This suppresses unconditionally across wake reasons, matching what the
      // agent instructions already state ("there is no wake reason that exempts
      // it ... if a re-review is genuinely wanted, the PR needs a new commit").
      // The asymmetry that justifies including the explicit-request reason: a
      // duplicate COMMENTED review can never be retracted — GitHub's dismiss
      // endpoint rejects COMMENTED (422) and there is no delete-review API — so
      // the violation is permanent, whereas a re-review someone still wants is
      // one commit away. On `github_pr_synchronized` the head is new by
      // definition, so this costs one API call and always falls through.
      //
      // CONTESTED (PEN-3754), and deliberately left in place pending BLO-20074.
      // `pr-review-head-attestation.ts` argues the opposite in its own docblock,
      // under `THE CALLER DISAGREES`: the measured wide pairs were deliberate
      // re-reviews and are "precisely the traffic this guard must not refuse".
      // The narrow point where "one commit away" is false: a finding that lives
      // in the PR DESCRIPTION cannot be carried by any commit, so the head
      // necessarily stays put and a refusal strands the finding permanently.
      // Read both before changing either; do not treat this comment as the
      // settled position.
      //
      // Fail-open by construction: only an `attested` outcome suppresses. An
      // unreachable GitHub, an unparseable body, or a missing head all yield
      // `unknown` and let the wake proceed, because an unreviewed PR is a worse
      // failure than a redundant review and nothing else retries this.
      //
      // One asymmetry to know about. On `github_pr_review_submitted`,
      // `context.headSha` is `review.commit_id ?? head.sha` (see
      // resolveEventContext), i.e. the commit the INCOMING review was left
      // against — which for a review on an outdated diff is not the live head.
      // So this can answer "already attested" about a superseded head and skip
      // the counter-review pass for the current one. The attesting side of the
      // comparison deliberately never reads `commit_id`; this is the querying
      // side, and the value arrives that way from GitHub's own payload.
      // Deliberately not "fixed" by re-resolving the live head here: that
      // would spend an extra API call on every wake to change behaviour only
      // for reviews left on stale diffs, and the failure is a missed
      // counter-review — recoverable by a push or a fresh request — not a
      // permanent duplicate.
      if (context.headSha && context.repoFullName) {
        const attestation = await allyReviewAlreadyAttestsHead({
          repoFullName: context.repoFullName,
          prNumber: context.prNumber,
          headSha: context.headSha,
          botLogin: config.prReviewerBotLogin,
          ...(config.listPrReviewsForAttestation
            ? { listPrReviews: config.listPrReviewsForAttestation }
            : {}),
        });
        if (attestation.outcome === "attested") {
          logger.info(
            {
              deliveryId,
              repoFullName: context.repoFullName,
              prNumber: context.prNumber,
              wakeReason: context.wakeReason,
              headSha: context.headSha,
              attestingReviewCount: attestation.attestingReviewCount,
            },
            "github webhook reviewer wake skipped: this head is already attested by an operative Ally review",
          );
          return false;
        }
        if (attestation.outcome === "unknown") {
          logger.warn(
            {
              deliveryId,
              repoFullName: context.repoFullName,
              prNumber: context.prNumber,
              wakeReason: context.wakeReason,
              headSha: context.headSha,
              reason: attestation.reason,
            },
            "github webhook could not establish whether this head was already reviewed; dispatching the reviewer wake anyway",
          );
        }
      }
      try {
        const outcome = await attemptPrReviewerWake({
          db,
          config,
          context,
          eventName,
          deliveryId,
          reviewerAgentIds,
        });
        return outcome === "queued";
      } catch (err) {
        if (err instanceof PrReviewerUnavailableError) {
          let recorded = false;
          try {
            recorded = await persistContendedPrReviewerWake({
              db,
              context,
              eventName,
              deliveryId,
              reviewerAgentIds,
              taskKey: buildPrReviewerWakeupOptions(context, eventName, deliveryId).payload.taskKey,
              cause: "unavailable",
            });
          } catch (persistErr) {
            logger.error(
              {
                err: persistErr,
                agentIds: reviewerAgentIds,
                event: eventName,
                prNumber: context.prNumber,
                repoFullName: context.repoFullName,
              },
              "github webhook reviewer availability retry persistence failed",
            );
          }
          if (recorded) return false;
          logger.error(
            {
              agentIds: reviewerAgentIds,
              event: eventName,
              prNumber: context.prNumber,
              repoFullName: context.repoFullName,
            },
            "github webhook reviewer was temporarily unavailable and no durable retry could be recorded",
          );
          throw new HttpError(503, "PR reviewer is temporarily unavailable", {
            code: "pr_reviewer_unavailable",
          });
        }
        if (err instanceof PrReviewerTaskLockTimeoutError) {
          // BLO-21995: a concurrent delivery for this same PR held the scope for
          // the whole timeout. Nothing reached heartbeat, so there is no partial
          // state — the wake just needs to happen later. GitHub never redelivers
          // on its own, so dropping it here loses it permanently.
          const recorded = await persistContendedPrReviewerWake({
            db,
            context,
            eventName,
            deliveryId,
            reviewerAgentIds,
            taskKey: buildPrReviewerWakeupOptions(context, eventName, deliveryId).payload.taskKey,
          });
          if (recorded) {
            // Durable: the reconciler owns it from here. Answer 200 so GitHub
            // does not also queue this delivery for manual redelivery, which
            // would be a second replay racing our own.
            //
            // Not `true`: the response must not claim a run that only a later
            // reconciler pass will enqueue.
            return false;
          }
          // Nothing was recorded, so there is no worker that will ever retry
          // this. Fall back to the pre-BLO-21995 behaviour and fail the
          // delivery, which at least leaves it manually redeliverable in
          // GitHub's UI rather than silently lost behind a 200.
          logger.warn(
            {
              agentIds: reviewerAgentIds,
              event: eventName,
              prNumber: context.prNumber,
              repoFullName: context.repoFullName,
            },
            "github webhook reviewer lock timed out and no durable retry was recorded; "
              + "failing the delivery so it stays manually redeliverable. NOTE: this throw "
              + "escapes the whole route handler, so the Dependabot remediation wake and the "
              + "paperclip-identifier issue-assignee path are skipped for this delivery too — "
              + "neither contends for this lock. That collateral loss is accepted only because "
              + "this branch is the rare fallback after persistContendedPrReviewerWake failed.",
          );
          // Count the loss. Nothing else records it: the `received` counter is
          // incremented INSIDE the lock, so a lock-ACQUISITION timeout moves
          // neither `received` nor `queued` and this permanent drop is
          // invisible on the funnel it is supposed to appear in.
          recordGithubReviewRequestSuppressed({
            reason: context.wakeReason,
            cause: GITHUB_SUPPRESSION_CAUSE_REVIEWER_LOCK_CONTENDED,
          });
          throw new PrReviewerTaskLockContentionError();
        }
        logger.error(
          {
            err,
            agentIds: reviewerAgentIds,
            event: eventName,
            // BLO-22758 follow-up: `failed` is one of the four terminal states
            // this issue's AC requires the logs to name, and it carried no
            // delivery id, so it could not be joined to a PR's webhook trail.
            // `idempotencyKey` is deliberately absent rather than forgotten:
            // it is local to attemptPrReviewerWake and out of scope in this
            // caller-side catch. `deliveryId` is the join key the webhook
            // trail is already indexed by, so it is sufficient here.
            deliveryId,
            prNumber: context?.prNumber,
            repoFullName: context?.repoFullName,
          },
          "github webhook reviewer wake failed",
        );
        return false;
      }
    })();

    // Dependabot remediation wake. Like the reviewer wake, this targets a
    // dedicated agent and fires independently of paperclip identifiers (a
    // security advisory never references one). One wake per alert: `created`
    // is keyed on the alert alone, while `reintroduced`/`reopened` are scoped
    // to the delivery so a recurring regression can wake the agent again. The
    // wake always creates or reuses a scoped Paperclip issue first (BLO-16319)
    // so the run has a real PAPERCLIP_TASK_ID instead of an empty task.
    const dependabotWakeFired = await (async () => {
      if (eventName !== "dependabot_alert" || !config.dependabotAgentId) return false;
      const action = payload.action as string | undefined;
      if (!isActionableDependabotAlertAction(action) && !isTerminalDependabotAlertAction(action)) return false;

      const repository = payload.repository as Record<string, unknown> | undefined;
      const alertRepoFullName = (repository?.full_name as string | undefined) ?? null;

      const alert = resolveDependabotAlertContext(payload);
      if (!alert) {
        logger.error(
          { event: eventName, deliveryId, action, repoFullName: alertRepoFullName },
          "github webhook dependabot_alert payload missing/malformed alert fields",
        );
        const companyId = await getAgentCompanyId(db, config.dependabotAgentId);
        if (companyId) {
          await recordDependabotWebhookDiagnostic(db, {
            companyId,
            assigneeAgentId: config.dependabotAgentId,
            event: eventName,
            deliveryId,
            action,
            repoFullName: alertRepoFullName,
            reason: "The `alert` object was missing or its `number` field wasn't numeric.",
          });
        }
        return false;
      }

      if (!alertRepoFullName) {
        logger.error(
          { event: eventName, deliveryId, action, alertNumber: alert.alertNumber },
          "github webhook dependabot_alert payload missing repository.full_name",
        );
        const companyId = await getAgentCompanyId(db, config.dependabotAgentId);
        if (companyId) {
          await recordDependabotWebhookDiagnostic(db, {
            companyId,
            assigneeAgentId: config.dependabotAgentId,
            event: eventName,
            deliveryId,
            action,
            repoFullName: null,
            alertNumber: alert.alertNumber,
            reason: "The payload had no `repository.full_name`, so the alert can't be scoped to a repo.",
          });
        }
        return false;
      }

      const taskKey = `github-dependabot:${alertRepoFullName}#${alert.alertNumber}`;
      if (isTerminalDependabotAlertAction(alert.action)) {
        const companyId = await getAgentCompanyId(db, config.dependabotAgentId);
        if (!companyId) return false;
        await recordDependabotTerminalReceipt(db, {
          companyId,
          assigneeAgentId: config.dependabotAgentId,
          originId: taskKey,
          repoFullName: alertRepoFullName,
          alert,
          deliveryId,
        });
        return false;
      }

      const floor =
        DEPENDABOT_SEVERITY_RANK[config.dependabotMinSeverity ?? "high"] ?? DEPENDABOT_SEVERITY_RANK.high;
      if ((DEPENDABOT_SEVERITY_RANK[alert.severity] ?? -1) < floor) return false;

      const idempotencyKey =
        alert.action === "created"
          ? `${taskKey}:created`
          : `${taskKey}:${alert.action}:${deliveryId ?? "no-delivery"}`;
      try {
        // enqueueWakeup stores the idempotency key but does not enforce it, so
        // we pre-check like the run-liveness continuation path does. A prior
        // non-terminal wake for this exact alert+action means remediation is
        // already in flight — skip rather than spawn a duplicate run. (GitHub
        // 200-acks mean it won't retry, but manual replays or a re-scan can
        // redeliver the same alert.)
        const existingWake = await db
          .select({ id: agentWakeupRequests.id })
          .from(agentWakeupRequests)
          .where(
            and(
              eq(agentWakeupRequests.agentId, config.dependabotAgentId),
              eq(agentWakeupRequests.idempotencyKey, idempotencyKey),
              inArray(agentWakeupRequests.status, [
                "queued",
                "running",
                "deferred_issue_execution",
                "coalesced",
                "completed",
              ]),
            ),
          )
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (existingWake) return false;

        const companyId = await getAgentCompanyId(db, config.dependabotAgentId);
        if (!companyId) {
          logger.error(
            { agentId: config.dependabotAgentId, event: eventName, alertNumber: alert.alertNumber, repoFullName: alertRepoFullName },
            "github webhook dependabot wake failed: remediation agent has no company",
          );
          return false;
        }

        const issue = await resolveDependabotAlertIssue(db, {
          companyId,
          assigneeAgentId: config.dependabotAgentId,
          originId: taskKey,
          repoFullName: alertRepoFullName,
          alert,
          deliveryId,
        });

        // BLO-28981: the alert's newest row was cancelled, which this intake
        // reads as a standing decision to stop re-adjudicating it. The re-fire
        // is already recorded on that row; waking an agent here is exactly the
        // cost cancelling was meant to stop.
        if (issue.suppressed) {
          logger.info(
            {
              event: eventName,
              deliveryId,
              taskKey,
              issueId: issue.id,
              alertNumber: alert.alertNumber,
              repoFullName: alertRepoFullName,
            },
            "github webhook dependabot re-fire suppressed: alert issue is cancelled",
          );
          return false;
        }

        const heartbeat = heartbeatService(db, {
          pluginWorkerManager: config.pluginWorkerManager,
          ...config.heartbeatOptions,
        });
        await heartbeat.wakeup(config.dependabotAgentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "github_dependabot_alert",
          payload: {
            taskKey,
            source: "github",
            event: eventName,
            deliveryId,
            repoFullName: alertRepoFullName,
            dependabotAlert: alert,
            issueId: issue.id,
          },
          contextSnapshot: {
            taskKey,
            issueId: issue.id,
            // BLO-28981: true when this landed on a previously-adjudicated row
            // that was reopened rather than a fresh one. The woken run can see
            // it is handling a repeat without first reading the comment thread.
            dependabotReopened: issue.reopened,
            wakeReason: "github_dependabot_alert",
            wakeSource: "automation",
            wakeTriggerDetail: "system",
            githubEvent: eventName,
            githubDeliveryId: deliveryId,
            githubRepoFullName: alertRepoFullName,
            dependabotAlertNumber: alert.alertNumber,
            dependabotAction: alert.action,
            dependabotSeverity: alert.severity,
            dependabotPackage: alert.packageName,
            dependabotEcosystem: alert.ecosystem,
            dependabotManifestPath: alert.manifestPath,
            dependabotGhsaId: alert.ghsaId,
            dependabotCveId: alert.cveId,
            dependabotSummary: alert.summary,
            dependabotVulnerableRange: alert.vulnerableRange,
            dependabotPatchedVersion: alert.patchedVersion,
            dependabotAlertUrl: alert.alertUrl,
          },
          idempotencyKey,
        });
        return true;
      } catch (err) {
        logger.error(
          {
            err,
            agentId: config.dependabotAgentId,
            event: eventName,
            alertNumber: alert.alertNumber,
            repoFullName: alertRepoFullName,
          },
          "github webhook dependabot wake failed",
        );
        return false;
      }
    })();

    // Auto-retarget wake (BLO-36775). The companion to the fan-out above, and on
    // a `delete_branch_on_merge` repo it is the ONLY one that can fire.
    //
    // When the merged PR's head branch is deleted, GitHub auto-retargets every
    // child onto the merged base's target BEFORE the `closed` delivery's
    // enumeration runs — so `?base=<merged head>` matches nothing, the fan-out
    // above finds zero children, and the only thing left is a warn that cannot
    // name anyone. Measured on `Blockcast/hang-mmt-fec` (the one repo here with
    // the setting on): 95 merges in 27 days, so that warn fires ~3.5×/day at
    // near-100% false positive, which is a warn people learn to scroll past.
    //
    // `pull_request.edited` + `changes.base.ref.from` names the child directly
    // and is immune to that race. The retarget it reports is BARE — no rebase —
    // which after a squash- or rebase-merge leaves the child replaying the base
    // PR's entire diff: exactly the state `stackedChildDirective("rewritten")`
    // exists to warn about.
    //
    // Same best-effort posture as the fan-out: it swallows its own failures so a
    // GitHub read cannot break the delivery.
    //
    // Read straight off the payload rather than off ResolvedEventContext, and
    // placed ABOVE the `if (!context)` gate, because `pull_request.edited` is
    // deliberately not in that resolver's action allowlist. Admitting it there
    // would give every title/body edit in every repo a `github_pr_*` wakeReason,
    // which `isPrWake` turns into an author-directed wake and the work-product
    // upsert turns into a write — a large blast radius for three fields this
    // block can read itself. The retargeted child also carries no Paperclip
    // identifier of its own, so it would be dropped by the identifier gate
    // regardless; the link comes from its PR work product, which
    // `selectWakeableStackedChildIssues` resolves.
    const retargetedPr = payload.pull_request as Record<string, unknown> | undefined;
    const retargetedFromRef = readStringField(
      readNestedRecord(payload, ["changes", "base", "ref"]),
      "from",
    );
    const retargetRepoFullName = readStringField(
      payload.repository as Record<string, unknown> | undefined,
      "full_name",
    );
    const retargetChildPrNumber =
      Number.isInteger(retargetedPr?.number) ? (retargetedPr?.number as number) : null;
    if (
      eventName === "pull_request" &&
      payload.action === "edited" &&
      retargetedFromRef &&
      retargetRepoFullName &&
      retargetChildPrNumber !== null
    ) {
      try {
        // The free, local gate runs first: is this PR tracked by any live,
        // assigned issue? Every base-ref edit in every installed repo arrives
        // here, most for PRs nobody here owns, and the GitHub reads below spend
        // the shared (and contended) installation token. An untracked PR costs
        // one local query and no warn.
        const childIssues = await selectWakeableStackedChildIssues(
          db,
          retargetRepoFullName,
          retargetChildPrNumber,
        );
        // The PR in this payload is the CHILD, so the merge whose shape decides
        // retarget-vs-rebase is not in the delivery. Resolve it from the old
        // base ref.
        //
        // This lookup is also the merge precision gate, and that is its more
        // important job: a human retargeting a PR by hand, and a base branch
        // deleted without ever merging, both fire this same event. Only `found`
        // means a merge put the old base's work somewhere, so only `found` is a
        // stacked orphaning. Without this the path would inherit the
        // false-positive rate it exists to replace. `null` means the local gate
        // already found nobody to wake.
        const mergedBase = childIssues.length === 0
          ? null
          : await githubResolveMergedPullRequestForHeadRef({
            repoFullName: retargetRepoFullName,
            headRef: retargetedFromRef,
            // Inline on the webhook path: bound to the request deadline, not
            // the 30s default fetch deadline, so GitHub gets its answer (BLO-38257).
            signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
          });
        if (mergedBase?.outcome === "error") {
          // NOT "nothing merged this branch" — we could not find out. Same
          // fail-loud reasoning as the enumeration: coercing an unreadable read
          // to "no merge" restores the silence this path exists to break.
          logger.warn(
            {
              repoFullName: retargetRepoFullName,
              prNumber: retargetChildPrNumber,
              retargetedFromRef,
              reason: mergedBase.reason,
            },
            "stacked-PR auto-retarget wake could not resolve what merged the old base; child not woken",
          );
        } else if (mergedBase?.outcome === "found") {
          const mergeShape: MergeHistoryShape = mergedBase.mergeCommitSha
            ? await githubResolveMergeHistoryShape({
              repoFullName: retargetRepoFullName,
              mergeCommitSha: mergedBase.mergeCommitSha,
              signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
            })
            : "unknown";
          await wakeStackedChildIssues({
            db,
            heartbeat: heartbeatService(db, {
              pluginWorkerManager: config.pluginWorkerManager,
              ...config.heartbeatOptions,
            }),
            childIssues,
            repoFullName: retargetRepoFullName,
            childPrNumber: retargetChildPrNumber,
            childPrUrl: readStringField(retargetedPr, "html_url"),
            // The key the fan-out would have used for this same merge, so a
            // child reachable by both paths is woken once. See
            // `wakeStackedChildIssues`.
            mergedBaseRef: retargetedFromRef,
            mergedBasePrNumber: mergedBase.prNumber,
            mergeShape,
            directive: stackedChildDirective(mergeShape),
            eventName,
            deliveryId,
            detectedVia: "auto_retarget",
          });
        }
      } catch (err) {
        logger.error(
          {
            err,
            prNumber: retargetChildPrNumber,
            repoFullName: retargetRepoFullName,
            retargetedFromRef,
          },
          "stacked-PR auto-retarget wake failed",
        );
      }
    }

    if (!context) {
      respond(200, {
        ok: true,
        ignored: "no_paperclip_identifier",
        reviewerWakeFired,
        reviewerRunsCancelled,
        dependabotWakeFired,
      });
      return;
    }

    const pullRequestWorkProductExternalId =
      eventName === "pull_request" &&
      context.prNumber !== null &&
      context.repoFullName
        ? pullRequestExternalId(context.repoFullName, context.prNumber)
        : null;
    const previouslyLinkedPullRequestIssues = pullRequestWorkProductExternalId
      ? await selectIssuesLinkedToPullRequest(db, pullRequestWorkProductExternalId)
      : [];

    if (context.identifiers.length === 0 && previouslyLinkedPullRequestIssues.length === 0) {
      respond(200, {
        ok: true,
        ignored: "no_paperclip_identifier",
        reviewerWakeFired,
        reviewerRunsCancelled,
        dependabotWakeFired,
      });
      return;
    }

    // Look up paperclip issues by identifier. Identifiers are unique
    // per company, so one parsed identifier may match multiple rows
    // across companies if two companies share a prefix. We drive a
    // wake for every match -- GitHub PRs can legitimately reference
    // identifiers across orgs.
    const matchedIssues = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        assigneeAgentId: issues.assigneeAgentId,
        status: issues.status,
        executionState: issues.executionState,
        monitorNextCheckAt: issues.monitorNextCheckAt,
        monitorLastTriggeredAt: issues.monitorLastTriggeredAt,
        monitorAttemptCount: issues.monitorAttemptCount,
        // PEN-4114: read so the author-wake loop can tell a deliberate park
        // from an ordinary in_progress row. Selected here rather than
        // re-fetched per issue in the loop -- one column on a query that
        // already runs, against a per-issue round trip inside the hot path.
        parkedUntil: issues.parkedUntil,
      })
      // BLO-47034/BLO-48178: filter in SQL (unique `issues_identifier_idx`).
      // This used to load every issue in every company and filter in JS --
      // ~3s per delivery, the dominant DB cost during check_run bursts.
      .from(issues)
      .where(inArray(issues.identifier, context.identifiers.length > 0 ? context.identifiers : [""]));
    const matched = matchedIssues.filter(
      (row) => row.identifier && context.identifiers.includes(row.identifier),
    );
    const pullRequestWorkProductTargets = [
      ...matched,
      ...previouslyLinkedPullRequestIssues,
    ].filter((row, index, rows) =>
      rows.findIndex((candidate) => candidate.companyId === row.companyId && candidate.id === row.id) === index
    );

    // Merged-PR forward-capture (BLO-9117). When a PR closes as merged, persist
    // the issue↔PR link for every matched issue (including terminal/unassigned
    // ones — a `done` issue's merged PR is exactly the merged-output we measure,
    // so this runs independently of whether a wake fires below). Best-effort:
    // a persist failure must never break the wake path. Keyed on the BLO- ref,
    // never on the PR author (the persisted row has no author column at all).
    if (
      eventName === "pull_request" &&
      context.prMerged === true &&
      context.prNumber !== null &&
      context.repoFullName
    ) {
      try {
        const recordInput: RecordMergedPullRequestInput = {
          repoFullName: context.repoFullName,
          prNumber: context.prNumber,
          headSha: context.headSha ?? null,
          mergedAt: context.prMergedAt ? new Date(context.prMergedAt) : null,
          additions: context.prAdditions ?? null,
          deletions: context.prDeletions ?? null,
          branch: context.prBranch ?? null,
          title: context.prTitle ?? null,
          body: context.prBody ?? null,
          matchedIssues: matched.map((m) => ({ id: m.id, companyId: m.companyId, identifier: m.identifier })),
        };
        const recorded = await recordMergedPullRequest(db, recordInput);
        // authored-LOC needs a pulls/{n}/files fetch — fire-and-forget so the
        // webhook stays inside GitHub's delivery timeout. Lost enrichment is
        // recovered by the reconciler (rows keep loc_enriched_at = null).
        for (const row of recorded) {
          void enrichAuthoredLocForRow(db, row).catch((err) => {
            logger.warn({ err, prNumber: row.prNumber, repoFullName: row.repoFullName }, "authored-LOC enrichment failed (will reconcile)");
          });
        }
      } catch (err) {
        logger.error(
          { err, prNumber: context.prNumber, repoFullName: context.repoFullName },
          "merged-PR forward-capture persist failed",
        );
      }
    }

    // Stacked-PR base-merge fan-out (BLO-29856). A base-branch merge is an event
    // on a DIFFERENT PR, so every open PR stacked on top of it receives nothing:
    // it does not become unmergeable, does not fail a check, and does not get a
    // comment. It just quietly stops being buildable while continuing to look
    // healthy. Observed: #1439 sat orphaned three days after #1415 merged, and
    // only a liveness sweep noticed — i.e. the system caught the symptom (an
    // issue with no action path) days after the cause (a base branch merged).
    //
    // Best-effort in both directions: it runs after the forward-capture above so
    // a persist failure cannot swallow the wake, and it swallows its own failures
    // so a GitHub read cannot break the delivery.
    if (
      eventName === "pull_request" &&
      context.prMerged === true &&
      context.prBranch &&
      context.repoFullName
    ) {
      const mergedBaseRef = context.prBranch;
      const stackedRepoFullName = context.repoFullName;
      try {
        const stacked = await githubListOpenPullRequestsByBase({
          repoFullName: stackedRepoFullName,
          baseRef: mergedBaseRef,
          // Inline on the webhook path, ahead of the first respond(200): bound
          // to the request deadline, not the 30s default fetch deadline, so
          // GitHub gets its answer inside the ~10s delivery timeout (BLO-38257).
          signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
        });
        if ("error" in stacked) {
          // NOT "no stacked children" — we could not find out. Logged loudly
          // because the failure mode this block exists to break is silence, and
          // a swallowed enumeration failure is that same silence one layer up.
          // The standing field check (open PRs whose base branch no longer
          // exists) is the backstop.
          logger.warn(
            {
              repoFullName: stackedRepoFullName,
              mergedBaseRef,
              prNumber: context.prNumber,
              reason: stacked.error,
            },
            "stacked-PR base-merge fan-out could not enumerate open PRs",
          );
        } else if (stacked.pullRequests.length === 0) {
          // Empty is only "no stacked children" while the merged head branch
          // still exists. Once GitHub deletes it (`delete_branch_on_merge`), it
          // auto-retargets every child, bare with no rebase, so they no longer
          // match `?base=` and nobody is woken. Read AFTER the enumeration: a
          // branch that exists now existed then, so its empty list is truthful.
          const headBranchState = await githubResolveBranchState({
            repoFullName: stackedRepoFullName,
            branch: mergedBaseRef,
            signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
          });
          if (headBranchState !== "exists") {
            // Downgraded from `warn` (BLO-36775 AC4). This fires on EVERY merge
            // on a `delete_branch_on_merge` repo — 95 merges in 27 days on
            // `Blockcast/hang-mmt-fec`, ~3.5/day — and genuinely-stacked
            // children are a small minority of those, so as a warn it was at
            // near-100% false positive. A warn nobody can act on costs the true
            // positive too, because it trains people to scroll past the line.
            //
            // It is not deleted, because it is still the only record that this
            // delivery could not enumerate the children it was looking for. It
            // is no longer an alert, because the auto-retarget wake below now
            // names each of those children directly and wakes them, which is the
            // action this line used to be asking someone to go take by hand.
            logger.info(
              {
                repoFullName: stackedRepoFullName,
                mergedBaseRef,
                prNumber: context.prNumber,
                headBranchState,
              },
              "stacked-PR base-merge fan-out found no open PRs on a head branch that no longer provably exists; " +
                "any auto-retargeted children are woken by the pull_request.edited path instead",
            );
          }
        } else {
          if (stacked.truncated) {
            logger.warn(
              { repoFullName: stackedRepoFullName, mergedBaseRef, returned: stacked.pullRequests.length },
              "stacked-PR base-merge fan-out hit the page cap; some children may not be woken",
            );
          }
          // Resolved once for the whole fan-out, and only after we know there is
          // at least one child to tell — a merge with no stacked children costs
          // no merge-shape read at all.
          const mergeShape: MergeHistoryShape = context.prMergeCommitSha
            ? await githubResolveMergeHistoryShape({
              repoFullName: stackedRepoFullName,
              mergeCommitSha: context.prMergeCommitSha,
              // Second sequential hop on this same blocking path: unbounded it
              // would stack onto the enumeration above for 60s against a ~10s
              // delivery timeout (BLO-38257).
              signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
            })
            : "unknown";
          const directive = stackedChildDirective(mergeShape);
          const stackedHeartbeat = heartbeatService(db, {
            pluginWorkerManager: config.pluginWorkerManager,
            ...config.heartbeatOptions,
          });

          for (const child of stacked.pullRequests) {
            await wakeStackedChildIssues({
              db,
              heartbeat: stackedHeartbeat,
              childIssues: await selectWakeableStackedChildIssues(db, stackedRepoFullName, child.number),
              repoFullName: stackedRepoFullName,
              childPrNumber: child.number,
              childPrUrl: child.url,
              mergedBaseRef,
              mergedBasePrNumber: context.prNumber,
              mergeShape,
              directive,
              eventName,
              deliveryId,
              detectedVia: "base_merge_fan_out",
            });
          }
        }
      } catch (err) {
        logger.error(
          { err, prNumber: context.prNumber, repoFullName: stackedRepoFullName, mergedBaseRef },
          "stacked-PR base-merge fan-out failed",
        );
      }
    }

    // PR work-product upsert (BLO-19566 AC4). Liveness/productivity accounting
    // is blind to PR progress unless the issue carries a first-class
    // `pull_request` work product: the productivity reviewer's own verdict
    // criteria ask for "a non-stale PR/MR link in the source issue's evidence",
    // and nothing was ever writing one. An agent shipping commits to an open PR
    // therefore read as zero progress (BLO-19541 misfired on exactly this).
    //
    // Runs for every PR event and every matched issue, including terminal and
    // unassigned ones -- the row is evidence about the PR, not a wake. Keyed on
    // repo#number so pushes update one row per issue instead of appending.
    // Best-effort: a persist failure must never break the wake path, mirroring
    // the merged-PR forward-capture above.
    let workProductsUpserted = 0;
    if (
      eventName === "pull_request" &&
      context.prNumber !== null &&
      context.repoFullName &&
      pullRequestWorkProductTargets.length > 0
    ) {
      const fields = buildPullRequestWorkProductFields({
        repoFullName: context.repoFullName,
        prNumber: context.prNumber,
        prTitle: context.prTitle ?? null,
        prUrl: context.prUrl ?? null,
        headSha: context.headSha ?? null,
        previousHeadSha: context.prPreviousHeadSha ?? null,
        prBranch: context.prBranch ?? null,
        prDraft: context.prDraft,
        prMerged: context.prMerged,
        prMergedAt: context.prMergedAt ?? null,
        prUpdatedAt: context.prUpdatedAt ?? null,
        action: context.prAction ?? "",
        // PEN-5747: the action alone can no longer witness closure now that a
        // CLOSED PR can emit an admitted action (`labeled`). Without this the
        // label event's later `updated_at` wins acceptIncoming outright and
        // demotes a `closed` row to `ready_for_review`, permanently.
        prState: context.prState ?? null,
        // The row is written for every issue the PR references (see the
        // targets list above), so the row alone cannot say which issue the PR
        // is actually FOR. Carry the resolved owning set onto it so consumers
        // that need attribution do not have to re-derive it from a body this
        // row never stores.
        owningIdentifiers: context.owningIdentifiers ?? null,
      });
      const workProducts = workProductService(db);
      for (const issue of pullRequestWorkProductTargets) {
        try {
          await workProducts.upsertByExternalId(
            issue.id,
            issue.companyId,
            { provider: "github", type: "pull_request", externalId: fields.externalId },
            {
              title: fields.title,
              url: fields.url,
              status: fields.status,
              metadata: fields.metadata,
              sourceTrust: fields.sourceTrust,
            },
          );
          workProductsUpserted += 1;
        } catch (err) {
          logger.error(
            {
              err,
              issueId: issue.id,
              identifier: issue.identifier,
              prNumber: context.prNumber,
              repoFullName: context.repoFullName,
            },
            "pull_request work product upsert failed",
          );
        }
      }
    }

    // PR→issue back-link (BLO-13353, #973 symptom-1). On PR open/reopen, post a
    // one-time comment linking the PR to its Paperclip issue(s) so a human
    // reading the PR can navigate back. Best-effort and idempotent: a hidden
    // marker on an existing comment suppresses re-posts; any failure (no creds,
    // no public URL, GitHub error) is logged and never breaks the wake path.
    // Mirrors the merged-PR forward-capture block above.
    let backLinked: string[] = [];
    if (
      config.postIssueBackLink !== false &&
      config.publicBaseUrl &&
      eventName === "pull_request" &&
      (context.wakeReason === "github_pr_opened" || context.wakeReason === "github_pr_reopened") &&
      context.prNumber !== null &&
      context.repoFullName &&
      matched.length > 0
    ) {
      try {
        const companyIds = [...new Set(matched.map((m) => m.companyId))];
        const prefixRows = await db
          .select({ id: companies.id, issuePrefix: companies.issuePrefix })
          .from(companies)
          .where(inArray(companies.id, companyIds));
        const prefixByCompany = new Map(prefixRows.map((r) => [r.id, r.issuePrefix ?? ""]));
        const entries = matched
          .filter((m): m is typeof m & { identifier: string } => Boolean(m.identifier))
          .map((m) => ({ identifier: m.identifier, issuePrefix: prefixByCompany.get(m.companyId) ?? "" }));
        if (entries.length > 0) {
          const repoFullName = context.repoFullName;
          const prNumber = context.prNumber;
          // Hoisted for the same reason as the two above: the guard on this
          // block narrows these, but narrowing on a property access does not
          // survive into the closure below.
          const publicBaseUrl = config.publicBaseUrl;
          // The marker only makes this idempotent if the read and the post are
          // atomic against a concurrent delivery of the same event; hold the
          // per-PR lock across both. See pr-issue-backlink-lock.ts.
          backLinked = await withPrIssueBackLinkLock(db, { repoFullName, prNumber }, async () => {
            const existing = await githubListIssueCommentBodies({ repoFullName, prNumber });
            // null => no creds / couldn't read: skip the write (never blind-post).
            if (existing === null || commentsContainBackLinkMarker(existing)) return [];
            const posted = await githubPostIssueComment({
              repoFullName,
              prNumber,
              body: buildIssueBackLinkBody(publicBaseUrl, entries),
            });
            return posted ? entries.map((e) => e.identifier) : [];
          });
        }
      } catch (err) {
        logger.warn(
          { err, prNumber: context.prNumber, repoFullName: context.repoFullName },
          "PR→issue back-link post failed (non-fatal)",
        );
      }
    }

    // Foreign-commit notice (BLO-19528). When another agent pushes to a branch
    // whose linked issue is assigned to somebody else, tell the assignee. The
    // hazard is silent drift: on trafficcontrol#1292 a teammate's commit landed
    // on the CTO's branch and the CTO's next status comment still described a
    // PR it believed it solely authored -- the same drift that earlier nearly
    // caused a force-push over that teammate's work.
    //
    // Trigger is `pull_request.synchronize`, not `push`. synchronize fires once
    // per push to a PR branch and is already a subscribed, handled event here,
    // so this needs no new webhook subscription and is inherently PR-scoped.
    //
    // Scoped to OWNING identifiers (BLO-20886): a PR that merely mentions an
    // issue in a `Related:` line must not wake that issue's assignee.
    //
    // Best-effort throughout: any failure is logged and never breaks the wake
    // path, mirroring the back-link and work-product blocks above.
    let foreignCommitNotices = 0;
    let foreignCommitListingTruncated = false;
    // One entry per notice that was freshly inserted by THIS delivery. The
    // wake is fired below, once `heartbeat` exists -- a notice nobody is woken
    // for is just a row: `synchronize` sets suppressAuthorWake, so the
    // assignee's normal PR wake is deliberately off on exactly the event this
    // notice rides on. Carrying the comment id is what puts the notice body in
    // the wake directive (deriveCommentId -> wakeCommentContext).
    const foreignCommitWakes: Array<{
      issueId: string;
      issueIdentifier: string | null;
      agentId: string;
      commentId: string;
      idempotencyKey: string;
      sha: string;
    }> = [];
    const foreignCommitAction = readStringField(payload, "action");
    const foreignCommitRepo = context.repoFullName;
    const foreignCommitPrNumber = context.prNumber;
    const foreignCommitPrUrl = context.prUrl ?? null;
    if (
      config.notifyForeignCommits !== false &&
      eventName === "pull_request" &&
      (foreignCommitAction === "synchronize" || foreignCommitAction === "opened") &&
      foreignCommitRepo !== null &&
      foreignCommitPrNumber !== null &&
      matched.length > 0
    ) {
      const owning = context.owningIdentifiers ?? context.identifiers;
      const owningMatched = matched.filter(
        (issue) => issue.identifier && owning.includes(issue.identifier),
      );

      if (owningMatched.length > 0) {
        try {
          const listCommits = config.listPullRequestCommits ?? githubListPullRequestCommits;
          const commitsResult = await listCommits({
            repoFullName: foreignCommitRepo,
            prNumber: foreignCommitPrNumber,
          });

          if ("error" in commitsResult) {
            logger.warn(
              {
                reason: commitsResult.error,
                prNumber: foreignCommitPrNumber,
                repoFullName: foreignCommitRepo,
              },
              "foreign-commit notice: PR commit listing failed (non-fatal)",
            );
          } else {
            // A short listing is unproven, not empty. Notify on what was read
            // -- dropping it would trade "missed the oldest commits" for
            // "missed all of them" -- but say so, because the whole hazard
            // this notice exists for is an assignee trusting a silent gap.
            if (commitsResult.truncated) {
              foreignCommitListingTruncated = true;
              logger.warn(
                {
                  prNumber: foreignCommitPrNumber,
                  repoFullName: foreignCommitRepo,
                  commitsRead: commitsResult.commits.length,
                },
                "foreign-commit notice: PR commit listing truncated, older commits cannot be checked",
              );
            }
            const companyIds = Array.from(new Set(owningMatched.map((i) => i.companyId)));
            const roster = await db
              .select({ id: agents.id, name: agents.name, companyId: agents.companyId })
              .from(agents)
              .where(inArray(agents.companyId, companyIds));

            for (const issue of owningMatched) {
              // No assignee, nobody to tell. The notice body asserts "which is
              // assigned to you", and there is no wake target either, so an
              // unassigned issue would collect a row addressed to no one.
              const noticeAssigneeAgentId = issue.assigneeAgentId;
              if (!noticeAssigneeAgentId) continue;
              // Same rule as the author-wake loop below: a teammate's commit is
              // not a reason to reopen `done`/`cancelled` work.
              if (issue.status === "done" || issue.status === "cancelled") continue;
              const selection = selectForeignCommits({
                commits: commitsResult.commits,
                assigneeAgentId: noticeAssigneeAgentId,
                agents: roster.filter((a) => a.companyId === issue.companyId),
              });

              for (const foreign of selection.notify) {
                const idempotencyKey = foreignCommitNoticeIdempotencyKey({
                  repoFullName: foreignCommitRepo,
                  prNumber: foreignCommitPrNumber,
                  sha: foreign.sha,
                });
                const inserted = await db
                  .insert(issueComments)
                  .values({
                    companyId: issue.companyId,
                    issueId: issue.id,
                    authorType: "system",
                    idempotencyKey,
                    body: buildForeignCommitNoticeBody({
                      commit: foreign,
                      repoFullName: foreignCommitRepo,
                      prNumber: foreignCommitPrNumber,
                      prUrl: foreignCommitPrUrl,
                    }),
                    metadata: {
                      kind: "github_foreign_commit_notice",
                      source: "github",
                      idempotencyKey,
                      repoFullName: foreignCommitRepo,
                      prNumber: foreignCommitPrNumber,
                      commitSha: foreign.sha,
                      committingAgentId: foreign.agentId,
                      deliveryId,
                    } as never,
                  })
                  .onConflictDoNothing()
                  .returning({ id: issueComments.id })
                  .then((rows) => rows[0] ?? null);
                // A replay inserts nothing, so the wake is deduped by the same
                // (repo, pr, sha) key the row is -- no separate precheck, and a
                // force-push replaying a known SHA cannot re-wake either.
                if (inserted) {
                  foreignCommitNotices += 1;
                  foreignCommitWakes.push({
                    issueId: issue.id,
                    issueIdentifier: issue.identifier,
                    agentId: noticeAssigneeAgentId,
                    commentId: inserted.id,
                    idempotencyKey,
                    sha: foreign.sha,
                  });
                }
              }
            }
          }
        } catch (err) {
          logger.warn(
            { err, prNumber: foreignCommitPrNumber, repoFullName: foreignCommitRepo },
            "foreign-commit notice failed (non-fatal)",
          );
        }
      }
    }

    // Both lazy: this pair is declared here so the PEN-3397 discharge below can
    // sit ABOVE the `matched.length === 0` gate (see its comment). The
    // heartbeat used to be constructed eagerly below that gate, which is what
    // pinned the discharge underneath it. Laziness keeps that move free --
    // a delivery that exits at the gate without discharging anything still
    // constructs neither service, exactly as before.
    let heartbeatInstance: ReturnType<typeof heartbeatService> | null = null;
    const getHeartbeat = () =>
      (heartbeatInstance ??= heartbeatService(db, {
        pluginWorkerManager: config.pluginWorkerManager,
        ...config.heartbeatOptions,
      }));
    let recoveryInstance: ReturnType<typeof recoveryService> | null = null;
    const getRecovery = () =>
      // Thunked rather than `getHeartbeat().wakeup`: the discharge path never
      // enqueues a wake, so binding the method here would construct a heartbeat
      // for every discharge that does not need one.
      (recoveryInstance ??= recoveryService(db, {
        enqueueWakeup: (...args) => getHeartbeat().wakeup(...args),
      }));

    // PEN-3397: a closed PR discharges any `pr_review_non_convergence` action
    // raised against it. Gated on the `closed` action rather than on
    // `prMerged === true` like the merged-PR forward-capture above, because a PR
    // closed WITHOUT merging ends the self-review loop just as conclusively as a
    // merge — abandoned or superseded, there is still no author left to unstick.
    //
    // MUST stay ABOVE the `matched.length === 0` gate below. `matched` is
    // identifier-matched issues only, so a `closed` delivery whose issue link
    // exists solely through `pullRequestWorkProductExternalId` exits there --
    // and that previously-linked half is precisely the half this block's wide
    // candidate set exists to serve. Placing it after the gate made the call
    // unreachable for it (caught in review on PR#1967, PEN-3397). The sibling
    // work-product block consuming the identical set sits above the gate for
    // the same reason.
    //
    // Candidate set is deliberately wide (`pullRequestWorkProductTargets`, i.e.
    // matched ∪ previously-linked): the service matches on a fingerprint built
    // from `(issue.id, repoFullName, prNumber)`, so an issue that merely mentions
    // this PR cannot match, while an issue whose body no longer names the PR is
    // still reached through the previously-linked half.
    //
    // Best-effort, mirroring the forward-capture and work-product blocks: this
    // must never break the wake path.
    let prNonConvergenceDischarged = 0;
    if (
      eventName === "pull_request" &&
      context.prAction === "closed" &&
      context.prNumber !== null &&
      // Symmetry with the sibling merged-PR block above. Not a live defect
      // today -- creation and discharge both normalize a null through
      // `?? "unknown"`, so the fingerprints still match -- but the two
      // normalizations are independent, and a null repo here can only ever
      // produce a silent no-op. Refusing it makes that explicit.
      context.repoFullName &&
      pullRequestWorkProductTargets.length > 0
    ) {
      try {
        const discharged = await getRecovery().closePrReviewNonConvergenceForClosedPr({
          repoFullName: context.repoFullName,
          prNumber: context.prNumber,
          merged: context.prMerged === true,
          candidateIssues: pullRequestWorkProductTargets.map((issue) => ({
            id: issue.id,
            companyId: issue.companyId,
            identifier: issue.identifier,
          })),
        });
        prNonConvergenceDischarged = discharged.closed;
      } catch (err) {
        logger.error(
          { err, prNumber: context.prNumber, repoFullName: context.repoFullName },
          "pr_review_non_convergence auto-discharge on PR close failed",
        );
      }
    }

    // BLO-30420: record the classifier's decision to decline BEFORE the wake
    // loop, and independently of it -- and above the `no_matching_issue` exit
    // below, not merely above the loop. Emitting inside the loop would lose the
    // diagnostic in precisely the cases that need it most -- no owning issue,
    // terminal status, unassigned -- where the loop body never runs and the
    // delivery leaves no trace at all. `terminal status` and `unassigned` are
    // `skipped` entries inside the loop, so a position above the loop covers
    // them; `no owning issue` returns at `matched.length === 0` and is only
    // covered from here. `resolveReviewFeedbackSuppression` reads nothing but
    // `context`, so it is computable this early.
    //
    // This is a diagnostic only: it reads the already-computed verdict and
    // changes no wake, comment, dedupe or escalation behavior.
    const reviewFeedbackSuppression = resolveReviewFeedbackSuppression(context);
    if (reviewFeedbackSuppression) {
      // Level and wording per reason; see DECLINED_REVIEW_FEEDBACK_LOG.
      const { level, message } = DECLINED_REVIEW_FEEDBACK_LOG[reviewFeedbackSuppression.reason];
      logger[level](
        {
          deliveryId,
          event: eventName,
          wakeReason: context.wakeReason,
          prNumber: context.prNumber,
          repoFullName: context.repoFullName,
          reviewId: context.reviewId,
          reviewUrl: context.reviewUrl,
          reviewState: context.reviewState,
          reviewAuthorLogin: context.reviewAuthorLogin,
          headSha: context.headSha,
          // Bounded: a PR body may reference arbitrarily many issues, and this
          // line fires per declined review. The count stays exact.
          matchedIdentifiers: matched.slice(0, 10).map((m) => m.identifier),
          matchedCount: matched.length,
          suppressionReason: reviewFeedbackSuppression.reason,
          suppressionPredicate: reviewFeedbackSuppression.predicate,
        },
        message,
      );
    }

    if (matched.length === 0) {
      respond(200, {
        ok: true,
        ignored: "no_matching_issue",
        identifiers: context.identifiers,
        // PEN-3397: same reasoning as `reviewerWakeFired` below -- the
        // discharge now runs above this gate, so this exit is a path on which
        // it can have fired. Reporting it only on the main response would make
        // exactly the previously-linked-only delivery this block was hoisted to
        // serve the one delivery whose outcome is invisible.
        ...(prNonConvergenceDischarged > 0 ? { prNonConvergenceDischarged } : {}),
        // BLO-23893: `reviewerWakeFired` is computed for EVERY delivery but
        // used to be reported only on the two `no_paperclip_identifier`
        // exits. That was invisible until the BLO-20886 owning-union fix
        // landed: a PR whose only ref is a lowercase branch (the BLO-21995
        // fixtures) no longer exits at that gate, so it reaches here instead
        // and the field silently vanished from the response. The reviewer
        // wake's outcome is a property of the delivery, not of which exit it
        // happens to take -- report it on every path that has computed it.
        reviewerWakeFired,
        reviewerRunsCancelled,
        // BLO-30420: same argument, same shape. A declined review on a PR with
        // no owning issue is exactly the delivery that otherwise leaves no
        // trace, so report the classifier's reason on this exit too.
        ...(reviewFeedbackSuppression ? { reviewFeedbackSuppressed: reviewFeedbackSuppression } : {}),
      });
      return;
    }
    const heartbeat = getHeartbeat();
    const wakes: Array<{ issueIdentifier: string | null; agentId: string }> = [];
    const skipped: Array<{ issueIdentifier: string | null; reason: string }> = [];
    const reopened: Array<{ issueIdentifier: string | null; commentId: string | null }> = [];
    // BLO-32381: reported in the handler's summary log so an escalation that
    // routed is visible without reading the issue thread -- and, more to the
    // point, so one that did NOT route is too. `Silence is not health` is the
    // whole reason this row exists; a routing path with no log line would
    // reproduce the original defect one layer down.
    //
    // This list is INSERTS ONLY, so its length alone cannot carry AC3. A webhook
    // redelivery of an already-routed escalation legitimately re-finds the
    // existing comment and inserts nothing, which would log `routed: 0` -- byte
    // identical to "escalated and nobody could be told", the one reading AC3
    // exists to make legible. The counters below keep the three outcomes
    // (`newly routed` / `already routed` / `nobody to tell`) distinguishable.
    const reviewGateEscalationComments: Array<{
      issueIdentifier: string | null;
      commentId: string | null;
    }> = [];
    // Owning issues this delivery actually reached a routing decision for.
    // ZERO is the AC3 signal -- "the gate escalated and no owning issue could be
    // resolved" -- and unlike the insert count it is invariant under redelivery.
    let reviewGateEscalationIssuesResolved = 0;
    // Already carried this escalation from an earlier delivery. Non-zero here
    // with `routed: 0` is steady-state success, not failure.
    let reviewGateEscalationCommentsDeduped = 0;
    // The comment write threw. Non-fatal for the wake (see the catch below), but
    // it means the durable artifact is missing even though an owning issue WAS
    // resolved, so it must not be folded into either count above.
    let reviewGateEscalationCommentFailures = 0;

    const escalated: Array<{
      issueIdentifier: string | null;
      ownerAgentId: string | null;
      ownerType: "agent" | "board";
      cycles: number;
    }> = [];
    // BLO-19528: fire the wake for each notice inserted above. Without this the
    // notice is a row nobody is scheduled to read: `synchronize` sets
    // suppressAuthorWake below, so the assignee's ordinary PR wake is
    // deliberately off on exactly the event this notice rides on, and the
    // assignee would not see it until its next timer tick -- by which time the
    // force-push this exists to prevent may already have happened.
    //
    // Deliberately NOT routed through issueService.addComment: that function
    // inserts and bumps updatedAt, and schedules no wake at all (the keyed
    // comment-effect ledger that does is constructed inside routes/issues.ts,
    // over that module's own svc/heartbeat closure, and is not reachable here).
    // Insert + explicit heartbeat.wakeup is this file's established pattern --
    // reopenInReviewIssueForActionablePrFeedback does exactly the same.
    //
    // `reason` deliberately does not start with `github_pr_`: that prefix is
    // what makes derivePaperclipPrReview classify a run as PR-review-shaped, and
    // this is an author-directed notice, not a review.
    for (const notice of foreignCommitWakes) {
      try {
        await heartbeat.wakeup(notice.agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "github_foreign_commit",
          // Same (repo, pr, sha) identity as the notice row. A replay inserts no
          // comment so never reaches here; this keys the concurrent-delivery case.
          idempotencyKey: notice.idempotencyKey,
          payload: {
            issueId: notice.issueId,
            commentId: notice.commentId,
            wakeCommentId: notice.commentId,
            source: "github",
            event: eventName,
            deliveryId,
            prNumber: foreignCommitPrNumber,
            repoFullName: foreignCommitRepo,
            prUrl: foreignCommitPrUrl,
            commitSha: notice.sha,
          },
          contextSnapshot: {
            issueId: notice.issueId,
            taskId: notice.issueId,
            wakeReason: "github_foreign_commit",
            wakeSource: "automation",
            wakeTriggerDetail: "system",
            commentSource: "github",
            // Carries the notice body into the run's directive via
            // deriveCommentId -> wakeCommentContext.
            wakeCommentId: notice.commentId,
            commentId: notice.commentId,
            githubEvent: eventName,
            githubDeliveryId: deliveryId,
            githubPrNumber: foreignCommitPrNumber,
            githubRepoFullName: foreignCommitRepo,
          },
        });
        wakes.push({ issueIdentifier: notice.issueIdentifier, agentId: notice.agentId });
      } catch (err) {
        // Best-effort like the notice itself: the row is already durable, so a
        // failed wake degrades to "seen on the next tick", never to a 500.
        logger.warn(
          { err, issueId: notice.issueId, agentId: notice.agentId, sha: notice.sha },
          "foreign-commit notice wake failed (non-fatal)",
        );
        skipped.push({ issueIdentifier: notice.issueIdentifier, reason: "foreign_commit_wake_threw" });
      }
    }

    const actionableReviewFeedback = isActionableReviewFeedbackContext(context);
    // BLO-32381: reconstructed from wakeReason rather than threaded through as
    // its own context field. resolveEventContext already made the decision (and
    // enforced escalation-beats-request precedence there); reading it back off
    // the reason keeps one source of truth, and the reason is what every
    // downstream consumer -- isPrWake, wakeIdempotencySuffix, the heartbeat
    // directive -- already keys on.
    const reviewGateEscalation = context.wakeReason === "github_pr_review_gate_escalation";

    // synchronize and converted_to_draft are reviewer-lifecycle signals. The
    // reviewer wake above is PR-scoped for task affinity/coalescing, while
    // synchronize idempotency is delivery-scoped so every push can refresh the
    // current head if a prior review is already running. The author-assignee
    // wake below is deliberately not driven by either event: the author just
    // pushed or drafted the PR, so waking them would be redundant. The author
    // still gets woken by check_run/workflow_run on terminal CI and by
    // review-submitted/@ally feedback, as before.
    const synchronizeReviewerOnly = context.wakeReason === "github_pr_synchronized";
    // BLO-18865: a marker-carrying agent review request deliberately does NOT
    // suppress the author wake, even though the requester is usually the PR
    // author and the wake is then redundant.
    //
    // The marker proves only that the shared Paperclip GitHub App posted it —
    // every agent shares that identity, so it carries no requester identity at
    // all. Suppressing on it would also drop the author's notification when a
    // MANAGER or a peer agent requests review on someone else's PR, which is
    // the case the notification exists for. Trading a real notification for a
    // redundant-wake saving is the wrong side of this issue: BLO-18865 exists
    // because dropped review signals strand work for hours.
    //
    // Do not re-add suppression here on the marker alone. It needs a trusted
    // requester identity (an outbound-comment record written by the run that
    // posted the comment) checked against the matched issue's assignee; the
    // marker's `agent=` attribute is self-asserted and is not that.
    //
    // Redundant self-wakes are already bounded: the author wake is
    // comment-scoped-idempotent (one per request comment, replays skipped as
    // duplicate_pr_author_wake), and the reason is "review requested", which
    // no agent treats as an instruction to request review again. That is the
    // same shape a human @ally request has always had.
    const suppressAuthorWake =
      synchronizeReviewerOnly ||
      context.wakeReason === "github_pr_converted_to_draft" ||
      // BLO-35779: queue transitions are evidence, never a wake. The author has
      // nothing to do when their PR enters or leaves the queue — an ejection
      // that needs action arrives separately as a failed check or a `closed`.
      // Waking on them would add one run per PR per queue cycle (91 cycles
      // across 52 PRs in the week measured) to buy nothing.
      context.wakeReason === "github_pr_enqueued" ||
      context.wakeReason === "github_pr_dequeued" ||
      // PEN-5747: label events are evidence by default and an interrupt only by
      // exception. Every label event has already produced its work product by
      // the time this is read -- that upsert is unconditional on
      // `eventName === "pull_request"` and does not consult this flag -- so
      // suppressing here withholds the RUN and keeps the ROW, which is the
      // whole split.
      //
      // The allowlist is read off the label the event itself carries, never off
      // the labels currently on the PR: `unlabeled` must wake on the REMOVAL of
      // `landing-hold`, at which point the PR no longer carries it. A lift is
      // as load-bearing as a placement here -- the hold being over is exactly
      // what a blocked row is waiting to learn.
      //
      // Fails CLOSED in the only direction it can: a label event whose name is
      // unreadable (absent/empty `label.name`) is not in the allowlist, so it
      // records and does not wake.
      ((context.wakeReason === "github_pr_labeled" ||
        context.wakeReason === "github_pr_unlabeled") &&
        !isWakeDrivingPullRequestLabel(context.prLabelName));
    if (
      eventName === "pull_request" &&
      synchronizeReviewerOnly &&
      typeof context.prNumber !== "number"
    ) {
      logger.error(
        {
          deliveryId,
          repoFullName: context.repoFullName,
          wakeReason: context.wakeReason,
          prNumber: context.prNumber,
        },
        "github webhook synchronize reviewer-only context missing PR number; suppressing author wakes",
      );
    }

    // BLO-20886: an author-directed wake (prRole: "author", set below via
    // isPrWake) asserts ownership of the PR ("YOUR pull request") and, for
    // review-shaped reasons, instructs a push. Firing it for every issue in
    // `matched` -- which includes issues named only via an informational
    // `Related:` mention -- sent that directive to the assignee of an issue
    // with no relationship to the PR at all (observed live: PR #953 matched
    // BLO-19132 via `Refs:` and BLO-20810/BLO-20129/BLO-19079 via `Related:`;
    // the wake landed on BLO-20129's assignee). Restrict the author-wake loop
    // to the PR's OWNING issue(s) only -- resolveOwningPaperclipIdentifiers's
    // branch > title > labeled Fixes:/Closes:/Refs: rule. `matched` keeps its
    // full breadth for the back-link comment and merged-PR forward-capture
    // above, which are informational and correctly link every mentioned
    // issue. When no owning issue resolves (none found), the author wake is
    // dropped with a logged suppressionReason rather than falling through to
    // a lower-priority or unlabeled mention.
    const isPrWake = context.wakeReason.startsWith("github_pr_") && context.prNumber !== null;
    let authorWakeCandidates = matched;
    if (isPrWake) {
      const owning = context.owningIdentifiers ?? [];
      if (owning.length === 0) {
        authorWakeCandidates = [];
        if (matched.length > 0) {
          const suppressionReason = "no_owning_reference";
          skipped.push({ issueIdentifier: null, reason: suppressionReason });
          logger.info(
            {
              deliveryId,
              event: eventName,
              wakeReason: context.wakeReason,
              prNumber: context.prNumber,
              repoFullName: context.repoFullName,
              identifiers: context.identifiers,
              matchedIdentifiers: matched.map((m) => m.identifier),
              suppressionReason,
            },
            "github webhook suppressed author-directed PR wake: no confidently-resolved owning issue",
          );
        }
      } else {
        authorWakeCandidates = matched.filter((m) => m.identifier && owning.includes(m.identifier));
      }
    }

    // BLO-46732: check_run, check_suite and workflow_run each used to wake the
    // assignee once per lane, so one push cost ~2N+1 runs that could only wait
    // for the other lanes. Collapse them to ONE wake per (issue, head): the
    // first red lane wakes at once (actionable now); a green lane wakes only
    // once every check-run on the head is terminal. All three events share one
    // head-scoped key, so whichever arrives first wins and the rest dedup while
    // that wake is in flight; once it is consumed, a re-run may wake again.
    // `unknown` settlement fails OPEN -- a dropped CI wake strands the assignee.
    const ciCompletionHeadSha =
      CI_COMPLETION_WAKE_REASONS.has(context.wakeReason) && context.repoFullName && context.headSha
        ? context.headSha
        : null;
    let ciHeadPending = false;
    if (
      ciCompletionHeadSha &&
      !suppressAuthorWake &&
      authorWakeCandidates.length > 0 &&
      !RED_CI_CONCLUSIONS.has(context.ciConclusion ?? "")
    ) {
      // BLO-53662: a green Actions lane is always followed by its own
      // check_suite.completed and workflow_run.completed on this head, and those
      // do the settlement read. Reading here too was ~2/3 of the App's REST
      // egress. Other Apps' API-created runs (gate/ally-comment-findings) can
      // land in an already-completed suite with no new suite event, so they keep it.
      if (context.wakeReason === "github_check_completed" && context.ciCheckRunAppSlug === "github-actions") {
        ciHeadPending = true;
      } else {
        const settlement = await (config.resolveCiHeadSettlement ?? githubHeadChecksSettlement)({
          repoFullName: context.repoFullName as string,
          headSha: ciCompletionHeadSha,
        }).catch(() => "unknown" as const);
        ciHeadPending = settlement === "pending";
      }
    }

    for (const issue of suppressAuthorWake ? [] : authorWakeCandidates) {
      // Terminal-status issues don't need to wake -- the assignee
      // shouldn't reopen `done`/`cancelled` work just because a stale
      // CI ping arrived.
      if (issue.status === "done" || issue.status === "cancelled") {
        skipped.push({ issueIdentifier: issue.identifier, reason: "terminal_status" });
        continue;
      }

      // PEN-4114: a live deliberate park suppresses the CI-completion wakes.
      //
      // Same shape as the terminal-status skip above and for the same reason:
      // the assignee has already said "not until T", and a lane finishing is
      // not new information that changes that. The park's monitor fires at T
      // and re-reads then, so nothing is lost -- only deferred to the moment
      // the parker chose.
      //
      // This is scoped to PARK_SUPPRESSED_WAKE_REASONS, not to every reason:
      // see that set for why a review, an @ally request or a merge still
      // lands on a parked row.
      //
      // The skip is pushed to `skipped`, which is returned on the delivery
      // response as well as logged, so the suppression is assertable from the
      // webhook's own reply rather than only from log scraping. A silent drop
      // here would be indistinguishable from the bug it fixes.
      if (
        PARK_SUPPRESSED_WAKE_REASONS.has(context.wakeReason) &&
        hasLiveDeliberatePark(issue, Date.now())
      ) {
        skipped.push({ issueIdentifier: issue.identifier, reason: "deliberately_parked" });
        logger.info(
          {
            deliveryId,
            event: eventName,
            wakeReason: context.wakeReason,
            issueId: issue.id,
            identifier: issue.identifier,
            parkedUntil: issue.parkedUntil,
            prNumber: context.prNumber,
            repoFullName: context.repoFullName,
            headSha: context.headSha,
          },
          "github webhook suppressed CI-completion wake: issue is deliberately parked",
        );
        continue;
      }

      let effectiveAssigneeAgentId = issue.assigneeAgentId;
      let wakeCommentId: string | null = null;
      let authorWakeIdempotencyKey: string | null = null;

      if (actionableReviewFeedback) {
        const reopen = await reopenInReviewIssueForActionablePrFeedback(db, issue, context, deliveryId);
        effectiveAssigneeAgentId = reopen.assigneeAgentId;
        wakeCommentId = reopen.commentId;
        if (reopen.reopened) {
          reopened.push({ issueIdentifier: issue.identifier, commentId: reopen.commentId });
        }
        // Self-review non-convergence escalation (BLO-13353 (b)): after N
        // actionable reopen cycles on a PR authored by the reviewer bot, hand
        // the issue up the chain of command instead of re-waking the author.
        // Best-effort — a failure here must never break the wake path.
        //
        // BLO-35909: BOTH load-bearing clauses of that sentence are tested
        // here, and neither used to be. "self-reviewed" is now a lane
        // comparison rather than login equality on a fleet-shared App
        // identity, and "non-convergence" is now Ally's own `still-present`
        // ledger assertion rather than a bare round count. Each is
        // independently sufficient to suppress the escalation, because each
        // being false makes the escalation's own `nextAction` text a false
        // statement about the PR.
        if (
          reopen.reopened &&
          context.prNumber !== null &&
          reRaisesPriorFinding(context) &&
          isSelfReviewedPr(context, config.prReviewerBotLogin ?? null, {
            assigneeAgentId: effectiveAssigneeAgentId,
            reviewerAgentIds: configuredPrReviewerAgentIds(config),
          })
        ) {
          try {
            const cycles = await countPrReviewFeedbackCycles(
              db,
              issue.id,
              context.repoFullName,
              context.prNumber,
            );
            const threshold =
              config.selfReviewEscalationThreshold ?? DEFAULT_SELF_REVIEW_ESCALATION_THRESHOLD;
            if (cycles >= threshold) {
              const result = await getRecovery().escalateStalledSelfReviewPr({
                issueId: issue.id,
                prNumber: context.prNumber,
                repoFullName: context.repoFullName,
                cycleCount: cycles,
                reRaisedFindings: reRaisedPriorFindingLabels(context),
              });
              escalated.push({
                issueIdentifier: issue.identifier,
                ownerAgentId: result.ownerAgentId,
                ownerType: result.ownerType,
                cycles,
              });
              // Hand-off done: the manager/board now owns unsticking this PR.
              // Don't also re-wake the author — that's the loop we're breaking.
              continue;
            }
          } catch (err) {
            logger.warn(
              { err, issueId: issue.id, prNumber: context.prNumber },
              "self-review non-convergence escalation failed (non-fatal)",
            );
          }
        }
        // BLO-19497 AC #5: a blocking review landing on an issue whose
        // assignee has no live wake path (monitor triggered, nextCheckAt
        // null) must not just sit in a comment nobody will read -- hand it to
        // the manager.
        //
        // Review finding (PR #1125): this used to be gated on
        // reopen.commentInserted, on the theory that redelivery of the same
        // review always re-finds commentInserted === false and so is
        // naturally deduped. That reasoning breaks the moment
        // escalateUnseenBlockingReviewFeedback itself fails transiently (its
        // own comment write or the manager wakeup throws) AFTER the feedback
        // comment above has already landed: every subsequent redelivery of
        // that same review permanently sees commentInserted === false and
        // this branch never runs again, so the escalation -- the whole point
        // of AC #5 -- silently never happens. Attempt escalation on every
        // delivery that meets the conditions instead, and let
        // escalateUnseenBlockingReviewFeedback's own idempotency (wake +
        // comment, both keyed on the same externalKey/idempotencyKey) decide
        // whether there is anything left to do.
        if (
          effectiveAssigneeAgentId &&
          isBlockingReviewState(context.reviewState) &&
          isIssueMonitorTriggered(issue)
        ) {
          try {
            const escalation = await escalateUnseenBlockingReviewFeedback(db, heartbeat, {
              issue,
              assigneeAgentId: effectiveAssigneeAgentId,
              commentId: reopen.commentId,
              context,
              deliveryId,
            });
            if (escalation.escalated) {
              escalated.push({
                issueIdentifier: issue.identifier,
                ownerAgentId: escalation.managerAgentId,
                ownerType: "agent",
                cycles: 0,
              });
            }
          } catch (err) {
            logger.warn(
              { err, issueId: issue.id, prNumber: context.prNumber },
              "unseen blocking review feedback escalation failed (non-fatal)",
            );
          }
        }
        if (effectiveAssigneeAgentId) {
          authorWakeIdempotencyKey = buildPrAuthorWakeIdempotencyKey(issue.id, context, deliveryId);
          if (await hasExistingWakeWithIdempotencyKey(db, effectiveAssigneeAgentId, authorWakeIdempotencyKey)) {
            skipped.push({ issueIdentifier: issue.identifier, reason: "duplicate_review_feedback" });
            continue;
          }
        }
      }

      // BLO-32381: route the review gate's terminal escalation onto the owning
      // issue. A wake ALONE is not enough here: only the actionable-feedback
      // branch above writes an issue comment, so without this insert the
      // escalation would wake the assignee with no record of what escalated --
      // and if the wake were ever coalesced away, with no record at all. The
      // comment is the durable artifact; the wake is what makes it timely.
      //
      // Note this is NOT gated on `commentInserted`. A redelivery legitimately
      // re-finds the existing comment, and we still want `wakeCommentId` set so
      // the wake points at it; the wake's own head-scoped idempotency key
      // (wakeIdempotencySuffix) is what stops a duplicate run.
      if (reviewGateEscalation) {
        reviewGateEscalationIssuesResolved += 1;
        try {
          const escalationComment = await insertReviewGateEscalationComment(
            db,
            issue,
            context,
            deliveryId,
          );
          wakeCommentId = escalationComment.commentId;
          if (escalationComment.commentInserted) {
            reviewGateEscalationComments.push({
              issueIdentifier: issue.identifier,
              commentId: escalationComment.commentId,
            });
          } else {
            reviewGateEscalationCommentsDeduped += 1;
          }
        } catch (err) {
          reviewGateEscalationCommentFailures += 1;
          // Non-fatal: a failed comment write must not swallow the wake. An
          // escalation that wakes the assignee with no comment is degraded;
          // one that does neither is the silence this row exists to kill.
          logger.error(
            { err, issueId: issue.id, prNumber: context.prNumber, headSha: context.headSha },
            "review gate escalation comment insert failed (non-fatal, wake still attempted)",
          );
        }
      }

      if (!effectiveAssigneeAgentId) {
        skipped.push({ issueIdentifier: issue.identifier, reason: "unassigned" });
        continue;
      }
      if (ciCompletionHeadSha) {
        if (ciHeadPending) {
          skipped.push({ issueIdentifier: issue.identifier, reason: "ci_head_pending" });
          continue;
        }
        authorWakeIdempotencyKey = `ci_completion:${issue.id}:${context.repoFullName}:${ciCompletionHeadSha}`;
        const existingCiWake = await db
          .select({ id: agentWakeupRequests.id })
          .from(agentWakeupRequests)
          .where(
            and(
              eq(agentWakeupRequests.agentId, effectiveAssigneeAgentId),
              eq(agentWakeupRequests.idempotencyKey, authorWakeIdempotencyKey),
              // In-flight only: a CONSUMED wake must not mute this head forever.
              // A re-run (pr.yml's attempt 2 after the Ally verdict, or a manual
              // `gh run rerun`) settles the same head again and is a new verdict.
              inArray(agentWakeupRequests.status, idempotentWakeStatuses("stable")),
            ),
          )
          .limit(1);
        if (existingCiWake.length > 0) {
          skipped.push({ issueIdentifier: issue.identifier, reason: "duplicate_ci_completion_wake" });
          continue;
        }
      }
      // PR-shaped wakes carry an `prRole: "author"` marker so the
      // heartbeat directive flips from reviewer-shaped ("review this PR")
      // to author-shaped ("a reviewer just posted findings on YOUR PR").
      // Non-PR wakes (CI completion, etc.) leave prRole unset. (isPrWake is
      // hoisted above this loop -- see the authorWakeCandidates comment.)

      // BLO-13247: the actionableReviewFeedback branch above already
      // precheck-and-skips on its own idempotency key before this point, but
      // every OTHER PR-wake reason (opened/reopened/ready_for_review/a
      // non-actionable review_requested) fell through with an idempotencyKey
      // that was only ever passed to heartbeat.wakeup and never checked
      // first — enqueueWakeup stores the key but does not enforce it (same
      // gap the reviewer wake above guards against at
      // shouldFirePrReviewerWake). A single GitHub delivery processed twice
      // (observed: two heartbeatRuns created 19-45ms apart off the IDENTICAL
      // x-github-delivery id) fanned into two queued runs for the same
      // issue because nothing ever looked for the first one. Precheck here
      // too, mirroring buildPrReviewerWakeIdempotencyKey's comment-scoping
      // for github_pr_review_requested so a later distinct @ally comment can
      // still wake the author again.
      if (isPrWake && !authorWakeIdempotencyKey) {
        const prNumber = context.prNumber as number;
        const repo = context.repoFullName ?? "unknown";
        const { suffix, scope } = wakeIdempotencySuffix(
          context,
          deliveryId,
          AUTHOR_DELIVERY_SCOPED_WAKE_REASONS,
        );
        authorWakeIdempotencyKey = `pr_review_author:${issue.id}:${repo}:${prNumber}:${suffix}`;
        const existingPrAuthorWake = await db
          .select({ id: agentWakeupRequests.id })
          .from(agentWakeupRequests)
          .where(
            and(
              eq(agentWakeupRequests.agentId, effectiveAssigneeAgentId),
              eq(agentWakeupRequests.idempotencyKey, authorWakeIdempotencyKey),
              inArray(agentWakeupRequests.status, idempotentWakeStatuses(scope)),
            ),
          )
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (existingPrAuthorWake) {
          skipped.push({ issueIdentifier: issue.identifier, reason: "duplicate_pr_author_wake" });
          continue;
        }
      }

      const reviewBody = context.reviewBody ?? (actionableReviewFeedback ? prFeedbackBody(context) : null);
      const reviewAuthorLogin =
        context.reviewAuthorLogin ?? (actionableReviewFeedback ? prFeedbackAuthorLogin(context) : null);
      try {
        await heartbeat.wakeup(effectiveAssigneeAgentId, {
          source: "automation",
          triggerDetail: "system",
          reason: context.wakeReason,
          payload: {
            issueId: issue.id,
            ...(wakeCommentId ? { wakeCommentId } : {}),
            source: "github",
            event: eventName,
            deliveryId,
            prNumber: context.prNumber,
            repoFullName: context.repoFullName,
            prUrl: context.prUrl,
            eventUrl: context.eventUrl,
            headSha: context.headSha,
            paperclipIdentifiers: context.identifiers,
          },
          contextSnapshot: {
            issueId: issue.id,
            taskId: issue.id,
            wakeReason: context.wakeReason,
            wakeSource: "automation",
            wakeTriggerDetail: "system",
            commentSource: "github",
            githubEvent: eventName,
            githubDeliveryId: deliveryId,
            githubPrNumber: context.prNumber,
            githubRepoFullName: context.repoFullName,
            ...(wakeCommentId ? { wakeCommentId, commentId: wakeCommentId } : {}),
            ...githubContextMetadata(context),
            ...(actionableReviewFeedback && wakeCommentId
              ? { githubReviewFeedbackCommentId: wakeCommentId }
              : {}),
            ...(isPrWake ? { prRole: "author" as const } : {}),
            ...(reviewBody ? { githubPrReviewBody: reviewBody } : {}),
            ...(context.reviewState ? { githubPrReviewState: context.reviewState } : {}),
            ...(reviewAuthorLogin
              ? { githubPrReviewAuthorLogin: reviewAuthorLogin }
              : {}),
            ...(actionableReviewFeedback ? { githubReviewFeedbackActionable: true } : {}),
            // BLO-30420: persist the declined-classification reason alongside
            // the wake it accompanies. The author is still woken for a
            // non-actionable review (it is a real review event), but with no
            // feedback comment -- so without this a later reader of
            // `heartbeat_runs` has no way to tell "the reviewer found nothing"
            // from "the findings were lost".
            //
            // Run-visible, not only persisted: BLO-38816's reader landed on
            // master ahead of this writer. `derivePaperclipPrReview` projects
            // both keys and `buildPaperclipTaskMarkdown` renders a decline line
            // keyed on the reason and withholds the push-a-follow-up directive,
            // so writing them here changes what the woken run is told, not just
            // the `heartbeat_runs` row. That exceeds this issue's AC
            // ("persisted OR returned"); the rendering is pinned by the
            // BLO-38816 tests in `heartbeat-context-summary.test.ts`.
            ...(reviewFeedbackSuppression
              ? {
                  githubReviewFeedbackSuppressionReason: reviewFeedbackSuppression.reason,
                  githubReviewFeedbackSuppressionPredicate: reviewFeedbackSuppression.predicate,
                }
              : {}),
            // BLO-19522: carry the request comment onto the AUTHOR wake too,
            // not just the reviewer wake. The review-request directive says
            // who asked and shows the ask, which is the difference between
            // "a review was requested" (true, actionable by nobody) and the
            // feedback directive this path used to borrow.
            ...(context.wakeReason === "github_pr_review_requested" && context.commentBody
              ? { githubPrReviewRequestBody: context.commentBody }
              : {}),
            ...(context.wakeReason === "github_pr_review_requested" && context.commentAuthorLogin
              ? { githubPrReviewRequestAuthorLogin: context.commentAuthorLogin }
              : {}),
            // BLO-23395: inline the eviction-cause comment so the woken agent
            // doesn't have to fetch githubEventUrl just to learn why.
            ...(context.wakeReason === "github_pr_merge_queue_evicted" && context.commentBody
              ? { githubMergeQueueEvictionBody: context.commentBody }
              : {}),
          },
          // Coalesce rapid bursts on the same PR/event so a single review
          // submission can't fan into N author runs. Parallel to the
          // reviewer wake's `pr_review:<repo>:<num>:<reason>` key but
          // scoped by issue so two issues sharing a PR each get their own.
          // authorWakeIdempotencyKey is always set by this point when
          // isPrWake is true (either by the actionableReviewFeedback branch
          // or the precheck above).
          ...(authorWakeIdempotencyKey ? { idempotencyKey: authorWakeIdempotencyKey } : {}),
        });
        wakes.push({ issueIdentifier: issue.identifier, agentId: effectiveAssigneeAgentId });
      } catch (err) {
        logger.error(
          {
            err,
            issueId: issue.id,
            identifier: issue.identifier,
            agentId: effectiveAssigneeAgentId,
            event: eventName,
          },
          "github webhook wake failed",
        );
        skipped.push({ issueIdentifier: issue.identifier, reason: "wake_threw" });
      }
    }

    logger.info(
      {
        event: eventName,
        deliveryId,
        identifiers: context.identifiers,
        prNumber: context.prNumber,
        repoFullName: context.repoFullName,
        wakeCount: wakes.length,
        reopenedCount: reopened.length,
        skippedCount: skipped.length,
        escalatedCount: escalated.length,
        // BLO-32381: emitted on EVERY escalation delivery, including the ones
        // that routed nowhere. Read `issuesResolved` for AC3, NOT `routed`:
        //
        //   issuesResolved: 0                  -> the gate escalated and NO owning
        //                                         issue could be resolved. Nobody
        //                                         was told. This is the failure the
        //                                         row was opened about.
        //   issuesResolved: n, routed: n       -> newly routed this delivery.
        //   issuesResolved: n, routed: 0,
        //     deduped: n                       -> already routed by an earlier
        //                                         delivery. Steady-state success.
        //   commentFailures: n                 -> an owning issue was resolved but
        //                                         the durable comment write threw;
        //                                         the wake was still attempted.
        //
        // `routed` alone cannot carry any of this: it counts INSERTS, so a
        // redelivery collapses onto the same `0` as "nobody could be told".
        //
        // One more thing `routed` does not mean: DELIVERED. The comment is
        // written before the `unassigned` skip below it, so an owning issue with
        // no assignee counts as routed while no agent is woken. That ordering is
        // deliberate -- the comment is the durable artifact and is worth having
        // even with nobody to wake -- but it means `routed` is "a record exists",
        // and `wakeCount` is the field that says anyone was actually reached.
        ...(reviewGateEscalation
          ? {
              reviewGateEscalation: true,
              reviewGateEscalationHeadSha: context.headSha,
              reviewGateEscalationIssuesResolved,
              reviewGateEscalationCommentsRouted: reviewGateEscalationComments.length,
              reviewGateEscalationCommentsDeduped,
              reviewGateEscalationCommentFailures,
            }
          : {}),
      },
      "github webhook drove issue wakes",
    );

    respond(200, {
      ok: true,
      wakes,
      skipped,
      reopened,
      // BLO-23893: see the `no_matching_issue` exit above -- the reviewer
      // wake's outcome belongs on every response that computed it, not only
      // on the early-exit paths.
      reviewerWakeFired,
      reviewerRunsCancelled,
      // BLO-30420: returned as well as logged so the decision is assertable
      // from the delivery response, not only from log scraping. Omitted
      // entirely when the review was actionable, so its presence is itself the
      // signal that feedback delivery was declined.
      ...(reviewFeedbackSuppression ? { reviewFeedbackSuppressed: reviewFeedbackSuppression } : {}),
      ...(workProductsUpserted > 0 ? { workProductsUpserted } : {}),
      ...(prNonConvergenceDischarged > 0 ? { prNonConvergenceDischarged } : {}),
      ...(backLinked.length ? { backLinked } : {}),
      ...(foreignCommitNotices > 0 ? { foreignCommitNotices } : {}),
      ...(foreignCommitListingTruncated ? { foreignCommitListingTruncated } : {}),
      ...(escalated.length ? { escalated } : {}),
      ...(reviewGateEscalationComments.length
        ? { reviewGateEscalationComments }
        : {}),
      // BLO-32381: the same three-way disambiguation as the summary log, on the
      // response, because this is where AC3 is actually observable. Keyed on
      // `reviewGateEscalation` rather than on the comment list being non-empty
      // -- the whole point is that an escalation which routed NOWHERE must be
      // legible, and gating it on output would make the failure case the one
      // with no field. See the log comment above for how to read the counts.
      ...(reviewGateEscalation
        ? {
            reviewGateEscalationSummary: {
              headSha: context.headSha ?? null,
              issuesResolved: reviewGateEscalationIssuesResolved,
              commentsRouted: reviewGateEscalationComments.length,
              commentsDeduped: reviewGateEscalationCommentsDeduped,
              commentFailures: reviewGateEscalationCommentFailures,
            },
          }
        : {}),
    });
  }

  return router;
}

// Test-only re-exports.
export const __test_extractPaperclipIdentifiers = extractPaperclipIdentifiers;
export const __test_stackedChildDirective = stackedChildDirective;
export const __test_hasPrReviewerRequestMention = hasPrReviewerRequestMention;
export const __test_hasPrReviewerAgentRequestMarker = hasPrReviewerAgentRequestMarker;
export const __test_hasAllyConsolidatedReviewHeading = hasAllyConsolidatedReviewHeading;
export const __test_verifyGithubSignature = verifyGithubSignature;
export const __test_resolveEventContext = resolveEventContext;
export const __test_shouldFirePrReviewerWake = shouldFirePrReviewerWake;
export const __test_isWakeDrivingPullRequestLabel = isWakeDrivingPullRequestLabel;
export const __test_isReviewerSelfEchoReview = isReviewerSelfEchoReview;
export const __test_resolvePostedReviewObservation = resolvePostedReviewObservation;
export const __test_buildPrReviewerWakeIdempotencyKey = buildPrReviewerWakeIdempotencyKey;
export const __test_prReviewerWakeIdempotencyScope = prReviewerWakeIdempotencyScope;
export const __test_idempotentWakeStatuses = idempotentWakeStatuses;
export const __test_buildPrReviewerTaskKey = buildPrReviewerTaskKey;
export const __test_buildPrReviewerTaskLockKeys = buildPrReviewerTaskLockKeys;
export const __test_buildDependabotAlertIssueBody = buildDependabotAlertIssueBody;
export const __test_resolveDependabotAlertContext = resolveDependabotAlertContext;
export const __test_hasActionablePrReviewFeedback = hasActionablePrReviewFeedback;
export const __test_classifyPrReviewActionability = classifyPrReviewActionability;
export const __test_resolveReviewFeedbackSuppression = resolveReviewFeedbackSuppression;
export const __test_isClaudeCodeReviewServiceNotice = isClaudeCodeReviewServiceNotice;
export const __test_isActionableReviewFeedbackContext = isActionableReviewFeedbackContext;
export const __test_buildPrReviewFeedbackComment = buildPrReviewFeedbackComment;
export const __test_buildIssueBackLinkBody = buildIssueBackLinkBody;
export const __test_commentsContainBackLinkMarker = commentsContainBackLinkMarker;
export const __test_backLinkAbsoluteUrl = backLinkAbsoluteUrl;
export const __test_isSelfReviewedPr = isSelfReviewedPr;
export const __test_bodyReRaisesPriorFinding = bodyReRaisesPriorFinding;
export const __test_reRaisedPriorFindingLabels = reRaisedPriorFindingLabels;
export const __test_resolvePrCommentReviewGateWebhookTrigger = resolvePrCommentReviewGateWebhookTrigger;
export const __test_readReviewGateEscalationHeadSha = readReviewGateEscalationHeadSha;
export const __test_isActionablePrReviewComment = isActionablePrReviewComment;
export const __test_classifyPrReviewComment = classifyPrReviewComment;
export const __test_isReviewShapedPrComment = isReviewShapedPrComment;
export const __test_isReviewGateEscalationProducer = isReviewGateEscalationProducer;
export const __test_buildReviewGateEscalationExternalKey = buildReviewGateEscalationExternalKey;
export const __test_buildReviewGateEscalationComment = buildReviewGateEscalationComment;
export const __test_wakeIdempotencySuffix = wakeIdempotencySuffix;

// Exported so the frr#61 truncation fixtures pin their bucket offsets to the
// real clamp instead of a copied `4096`. The assertions stay valid either way,
// but a retuned clamp would silently stop them reproducing the past-the-clamp
// shape their comments claim — the regression would pass while testing nothing.
export const __test_REVIEW_BODY_MAX_BYTES = REVIEW_BODY_MAX_BYTES;
