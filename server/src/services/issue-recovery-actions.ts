import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { Db, DbTransaction } from "@paperclipai/db";
import { heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import {
  RESTORED_EXECUTION_DISCHARGE_KINDS,
  RESTORED_EXECUTION_EVIDENCE_LAG_MS,
  RESTORED_EXECUTION_WATERMARK_MIN_ADVANCE_MS,
} from "@paperclipai/shared";
import type {
  IssueRecoveryAction,
  IssueRecoveryActionKind,
  IssueRecoveryActionOwnerType,
  IssueRecoveryActionOutcome,
  IssueRecoveryActionStatus,
  IssueRecoveryActionRetiringBound,
} from "@paperclipai/shared";

export const ACTIVE_RECOVERY_ACTION_STATUSES = ["active", "escalated"] as const satisfies readonly IssueRecoveryActionStatus[];

/**
 * The post-UPDATE shape of the row `retireAndReleaseWakeAttempt` matched, or `null` when its
 * reservation CAS matched nothing.
 *
 * PEN-4033 (Ally review of #2703): this used to be a bare `boolean`, and a `true` told the
 * caller only that SOME row matched — never what that row ended up carrying. The caller then
 * described the retirement from its own pre-state: the bound from a ternary over
 * `input.action`, and the attempt count from `attemptCount - 1`. Both are read-before-write
 * values, so a racer landing in between made the announcement describe a row that does not
 * exist. These three fields are what the statement actually wrote, so the caller can gate and
 * announce on the row instead of on its memory of it.
 *
 * Postgres `RETURNING` yields POST-update values, which is the whole point: `retiringBound`
 * comes back as the `coalesce` result (a racer's bound if one got there first, ours
 * otherwise), `status` as the `CASE` result, and `attemptCount` as the refunded count.
 */
export type RetiredWakeAttemptOutcome = {
  id: string;
  status: IssueRecoveryActionStatus;
  retiringBound: IssueRecoveryActionRetiringBound | null;
  attemptCount: number;
};

/**
 * Recovery-action statuses that still hold a live repair path, for the purpose of
 * suppressing blocked-issue auto-resume.
 *
 * Deliberately NARROWER than `ACTIVE_RECOVERY_ACTION_STATUSES`, and the asymmetry is
 * load-bearing (BLO-21523). `escalated` belongs in the wider set — it holds
 * `issue_recovery_actions_active_source_uq` so a fresh action cannot be minted with a
 * new budget (BLO-18996), it keeps the handoff comment grant open, and it keeps the
 * owner able to check the issue out. What it does NOT do is wake anyone:
 *
 *   - Three writers set `escalated`, and each does so only on a bound that no sweep will
 *     spend: `escalateExpiredWakeHorizons` on a burned wake horizon — `maxAttempts !== null
 *     && timeoutAt !== null && timeoutAt <= now`, or (BLO-40297) the derived horizon for a
 *     row that never persisted one, `maxAttempts === null && ownerAgentId !== null &&
 *     createdAt <= now - recoveryActionTimeoutMs` — and `retireAndReleaseWakeAttempt` /
 *     `retireWakeAction` on the attempt budget (BLO-19124). (`upsertSourceScoped` never
 *     creates one — it only
 *     preserves, or lifts a retirement that the same write invalidates: an `attempt_budget`
 *     bound when the OWNER changes, or (BLO-40297) a derived `timeout_horizon` bound when the
 *     row takes its FIRST real horizon. Both return the row to `active` with a fresh bound
 *     rather than making a new way in.)
 *     This bullet read "`escalateExpiredWakeHorizons` is the ONLY writer" until BLO-19124
 *     added the other two; the premise changed, the conclusion below did not.
 *   - So every `escalated` action is already wake-exhausted. ⚠ BLO-40297 made that true by
 *     a DIFFERENT route for the derived arm: `strandedRecoveryWakeAttemptsExhausted` returns
 *     `false` on a `maxAttempts === null` row, so the guarantee there rests on
 *     `retiringBound` being non-null — which `reconcileStrandedRecoveryWakeBackstop` filters
 *     on directly (`isNull(retiringBound)`) and which `resolveStrandedEscalationStatus`
 *     reaches via `isWakeExhaustedEscalation: action.status === "escalated"`. Both read the
 *     written fact, not the predicate, so neither re-wakes a derived-arm row.
 *
 *     A third consumer reads the PREDICATE, not the fact: the enqueue gate
 *     `strandedRecoveryWakeAttemptsExhausted(input.action)` in
 *     `enqueueSourceScopedStrandedRecoveryWake`. For the owned `workspace_validation_failed`
 *     / `configuration_incomplete` shape that gate is unreachable — the function returns
 *     above it on exactly those two causes — but that is an accident of an unrelated early
 *     return, not something this arm controls. The shape it does NOT cover is a legacy owned
 *     row with a WAKING cause: re-upserting one sets `maxAttempts` and adopts a fresh
 *     horizon, the predicate goes back to `false`, and the owner is woken on a row marked
 *     retired. `liftsDerivedHorizonRetirement` closes that by construction — the write that
 *     makes the predicate false also clears `retiringBound` and returns the row to `active`,
 *     so "escalated ⇒ wake-exhausted" does not depend on the early return.
 *
 *     Should a later re-upsert ever null out `maxAttempts`, the
 *     conclusion is unchanged: a null budget is reserved for the causes that never wake
 *     an owner at all.
 *
 * ⚠ PEN-4006 narrows the FIRST of those three writers: a burned wake horizon alone no longer
 * retires a row whose wake run is still pending (`queued` / `scheduled_retry` / `running`,
 * matched on `contextSnapshot ->> 'recoveryActionId'`). Such a row stays `active` until an
 * absolute ceiling of `PENDING_RECOVERY_WAKE_CEILING_TIMEOUT_MULTIPLIER x
 * recoveryActionTimeoutMs` from `createdAt`, and is then retired carrying
 * `retiringBound: "pending_wake_ceiling"` rather than `timeout_horizon`. This does NOT weaken
 * the guarantee above: the ceiling is absolute, no sweep spends it either, and
 * `upsertSourceScoped` lifts it on exactly the same single event that lifts a derived
 * `timeout_horizon`. What changes is WHEN the guarantee starts applying — which is the point,
 * because it was previously applying to actions whose repair was still in flight.
 *
 * The platform says as much verbatim when it escalates: "Paperclip has stopped waking
 * anyone for it". Suppressing auto-resume on an `escalated` action therefore preserves
 * no repair path — it only pins the issue `blocked` with zero unresolved blockers, which
 * is the exact stranded state the reconciler exists to drain, and which no wake, retry or
 * monitor will ever re-enter. Measured 2026-08-24: 88 of 106 stranded rows were held this
 * way, 87 of them with no run, no monitor and no scheduled retry, the oldest 6 weeks old.
 *
 * Resolving or cancelling the action remains the way to clear the wider set; this constant
 * only decides whether the row may return to `todo`.
 */
export const BLOCKED_AUTO_RESUME_SUPPRESSING_RECOVERY_ACTION_STATUSES = ["active"] as const satisfies readonly IssueRecoveryActionStatus[];

/**
 * PEN-4006: run statuses that mean "a wake for this action has been committed and has not
 * finished yet". Deliberately the same triple the rest of the server uses for a live run
 * (`routes/agents.ts`, `routes/company-skills.ts`, `recovery/service.ts`), including
 * `scheduled_retry` — a capacity-parked run is a DURABLE row the dispatcher will claim, and
 * treating it as absent is the exact mistake the accounting half of PEN-3983 fixed one layer
 * up (`enqueueWakeup` returns null on that path even though it committed the run).
 */
export const PENDING_RECOVERY_WAKE_RUN_STATUSES = ["queued", "scheduled_retry", "running"] as const;

/**
 * PEN-4006: how far past `recoveryActionTimeoutMs` an action may be held open by a wake that
 * has not dispatched, as a multiple of that same horizon. One knob, not two — the ceiling
 * moves with the horizon an operator actually tunes.
 *
 * 4 (24 h at the 6 h default) is sized from measured owner dispatch lag over ~3 days to
 * 2026-10-12: median 4.39 h / max 13.36 h on @Devops, median 7.17 h / max 17.46 h on @Cto.
 * 24 h clears the worst observed lag by 6.5 h. It is a CEILING, not a target: a row only
 * reaches it when its wake has been parked that whole time, and the ceiling is what keeps the
 * deferral safe — without one, a permanently-parked wake would hold
 * `issue_recovery_actions_active_source_uq` forever, which is strictly worse than retiring
 * early (it is the unbounded-row harm the derived arm below exists to close).
 */
export const PENDING_RECOVERY_WAKE_CEILING_TIMEOUT_MULTIPLIER = 4;

/**
 * Stable lead-in on every automatically written discharge note, so the machine-written
 * population is greppable from the issue thread and the activity log as well as from
 * `retiringBound`.
 */
export const RESTORED_EXECUTION_DISCHARGE_NOTE_PREFIX =
  "Recovery action discharged automatically:";

/** Evidence key recording the run that discharged the action. */
export const RESTORED_EXECUTION_RUN_ID_EVIDENCE_KEY = "restoredExecutionRunId";

const MAX_UPSERT_RETRIES = 3;
const SOURCE_SCOPED_WAKE_HORIZON_EVIDENCE_KEY = "sourceScopedWakeHorizonAt";
const RECOVERY_HANDOFF_GRANT_ANCHOR_EVIDENCE_KEY = "recoveryHandoffGrantAnchorAt";
// Written by `buildStrandedRecoveryActionEvidence` in recovery/service.ts.
const LATEST_RUN_AGENT_ID_EVIDENCE_KEY = "latestRunAgentId";
const LATEST_RUN_ID_EVIDENCE_KEY = "latestRunId";
// Where the source issue stood at the instant the action was resolved. Read by
// `classifyRecoveryHandoff` (recovery-observability.ts) in place of a live
// `issues` join, so a resolved action's routing class cannot change when the
// issue is later reassigned or completed (BLO-33600). Absent on every row
// resolved before this shipped; those classify as `unknown`, never `handed_back`.
export const RESOLVED_ASSIGNEE_AGENT_ID_EVIDENCE_KEY = "resolvedAssigneeAgentId";
export const RESOLVED_ISSUE_STATUS_EVIDENCE_KEY = "resolvedIssueStatus";

// PEN-3991: the most recent restored-family claim this action follows.
//
// A recovery action that is discharged and then re-minted gets a NEW id, so the
// replacement reads as a fresh unrelated strand and nothing scores the pair as a
// loop. Measured: four issues were discharged `restored` at 2026-10-12T00:15Z and
// carried four fresh actions 71 minutes later; the same four were discharged
// `restored` again at 07:54Z. Twice through the same cycle, invisible as a cycle.
//
// ⚠ WHAT THIS LINK ASSERTS, PRECISELY. It is temporal adjacency on one source
// issue: a restored-family claim was discharged here, and within the window a new
// strand opened. That is NOT the same as "the prior claim was false", and reading
// it that way over-claims on a real population. The resolve route is only ONE of
// the writers of `outcome: "restored"`; every other one is a SYSTEM discharge
// acting on an observed event, whose claim is generally true — the merged-PR
// discharge of a `pr_review_non_convergence` beacon
// (`recovery/service.ts`, `closePrReviewNonConvergenceForClosedPr`), the
// continuation-cancel parks (`reconcileReviewWaitingContinuation`,
// `parkNoDependencyReviewWaitingIssue`), and the workspace-branch reconciliation
// (`execution-workspaces.ts`, `workspace_validation`). An unrelated strand
// opening 20h after a genuine merge is a coincidence, not a refutation.
//
// So the pair is recorded with enough shape for a consumer to tell those apart
// rather than filtered down to a guess here: `…Kind` and `…Cause` identify what
// the prior claim was about, and `…ElapsedMs` how far back. A loop is a prior
// claim of the SAME kind, discharged minutes ago — which is exactly the measured
// shape, and is distinguishable from a merge discharge of a different kind
// without this code having to decide. Narrowing the query to same-kind instead
// was considered and rejected: it would silently drop a genuine loop that changes
// kind between strands, and a dropped link leaves no trace to audit.
//
// These are a BACK-pointer written at mint, not a forward one written at resolve,
// because the later strand does not exist yet when the claim is made.
export const SUPERSEDES_RESTORED_CLAIM_ACTION_ID_EVIDENCE_KEY = "supersedesRestoredClaimActionId";
export const SUPERSEDES_RESTORED_CLAIM_OUTCOME_EVIDENCE_KEY = "supersedesRestoredClaimOutcome";
export const SUPERSEDES_RESTORED_CLAIM_KIND_EVIDENCE_KEY = "supersedesRestoredClaimKind";
export const SUPERSEDES_RESTORED_CLAIM_CAUSE_EVIDENCE_KEY = "supersedesRestoredClaimCause";
export const SUPERSEDES_RESTORED_CLAIM_RESOLVED_AT_EVIDENCE_KEY = "supersedesRestoredClaimResolvedAt";
export const SUPERSEDES_RESTORED_CLAIM_ELAPSED_MS_EVIDENCE_KEY = "supersedesRestoredClaimElapsedMs";
export const SUPERSEDES_RESTORED_CLAIM_SAME_KIND_EVIDENCE_KEY = "supersedesRestoredClaimSameKind";

/**
 * The outcomes that assert a live execution path, and are therefore worth linking
 * a later strand on the same source issue back to.
 *
 * `restored_unverified` is included even though it already records its own doubt:
 * a later strand is the independent confirmation that the doubt was warranted, and
 * leaving it out would make the clearest cases the only unlinked ones.
 */
const RESTORED_CLAIM_OUTCOMES = ["restored", "restored_unverified"] as const;

/**
 * How recently a restored claim must have been discharged for a new action on the
 * same issue to be linked back to it.
 *
 * An unbounded link would assert adjacency across arbitrary time — two unrelated
 * failures months apart are not a pair. 24h is generous against the 71-minute gap
 * actually measured, which is the point: the window should not be the thing that
 * decides a borderline case. `supersedesRestoredClaimElapsedMs` records the real
 * gap, so any consumer can apply a tighter rule without re-deriving this one.
 */
const RESTORED_CLAIM_LINK_WINDOW_MS = 24 * 60 * 60 * 1000;

// How long after a recovery transfer the previous owner keeps the comment-only
// handoff channel opened by BLO-18906 / #827.
//
// #827 justified that widening as "state-bounded": active/escalated only, so
// resolving or cancelling the action lapses it. Measured on 2026-07-31 that bound
// is nearly inert — 0 of 119 active recovery actions had ever been resolved, and
// the resulting grants ran to a median age of 9 days (p90 12d, max 51d) across 117
// issues the grantee did not own. Nothing drains the queue (BLO-19124), so in
// practice the grant never lapsed at all.
//
// 24h is chosen to cover the actual use case and little else: the channel exists so
// the agent that was just taken off the issue can write down the diagnosis it is
// still holding. That is a single wake's work, and an agent that has not posted its
// handoff within a day no longer has a fresh diagnosis worth the standing access.
// The value is intentionally here rather than inline at the authorization call site
// so the grant's lifetime is tunable in one place (BLO-20263).
export const RECOVERY_HANDOFF_COMMENT_GRANT_TTL_MS = 24 * 60 * 60 * 1000;

type IssueRecoveryActionRow = typeof issueRecoveryActions.$inferSelect;
type DbOrTransaction = Db | DbTransaction;

export type UpsertIssueRecoveryActionInput = {
  companyId: string;
  sourceIssueId: string;
  recoveryIssueId?: string | null;
  kind: IssueRecoveryActionKind;
  ownerType?: IssueRecoveryActionOwnerType;
  ownerAgentId?: string | null;
  ownerUserId?: string | null;
  previousOwnerAgentId?: string | null;
  returnOwnerAgentId?: string | null;
  cause: string;
  fingerprint: string;
  evidence?: Record<string, unknown>;
  nextAction: string;
  wakePolicy?: Record<string, unknown> | null;
  monitorPolicy?: Record<string, unknown> | null;
  maxAttempts?: number | null;
  timeoutAt?: Date | null;
  lastAttemptAt?: Date | null;
};

export type ResolveIssueRecoveryActionInput = {
  companyId: string;
  sourceIssueId: string;
  actionId?: string | null;
  kind?: IssueRecoveryActionKind | null;
  cause?: string | null;
  fingerprint?: string | null;
  status: Extract<IssueRecoveryActionStatus, "resolved" | "cancelled">;
  outcome: IssueRecoveryActionOutcome;
  resolutionNote?: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toValidDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function readSourceScopedWakeHorizonAt(evidence: unknown): Date | null {
  if (!isRecord(evidence)) return null;
  return toValidDate(evidence[SOURCE_SCOPED_WAKE_HORIZON_EVIDENCE_KEY]);
}

function withSourceScopedWakeHorizonEvidence(
  evidence: unknown,
  wakeHorizonAt: Date | null,
): Record<string, unknown> {
  const next = isRecord(evidence) ? { ...evidence } : {};
  if (wakeHorizonAt) {
    next[SOURCE_SCOPED_WAKE_HORIZON_EVIDENCE_KEY] = wakeHorizonAt.toISOString();
  }
  return next;
}

// The instant the handoff TTL runs from: the most recent transfer that took the
// issue away from `previousOwnerAgentId`.
//
// This deliberately does NOT anchor on `lastAttemptAt`, which the AC for BLO-20263
// offered as a candidate. `upsertSourceScopedUnlocked` rewrites `lastAttemptAt` on
// EVERY sweep of an unresolved action (`lastAttemptAt: input.lastAttemptAt ?? now`),
// so a TTL measured from it would be pushed forward for as long as the action stays
// open — which is forever, per the same measurement that motivated the bound. That
// would ship a TTL that never expires: strictly worse than no TTL, because it reads
// as bounded.
//
// It is also not plain `createdAt`. The active row is REUSED across reassignments
// (one active row per (company, issue) via `issue_recovery_actions_active_source_uq`),
// and the sweep rewrites `previousOwnerAgentId` from the issue's current assignee.
// So a row created 9 days ago can name a previous owner transferred away 10 minutes
// ago; anchoring on `createdAt` would deny that agent the channel BLO-18906 exists
// to give it, silently regressing #827 for exactly the case it was built for.
//
// Hence a dedicated anchor, refreshed only when `previousOwnerAgentId` actually
// changes — i.e. on a real transfer, never on ordinary sweep churn. At most one
// agent holds this grant on an issue at a time, for at most the TTL after the
// transfer that named them. `createdAt` remains the read-side fallback for rows
// written before this key existed.
//
// BLO-22127: the read is deliberately TRI-state rather than `Date | null`. "The key is
// absent" and "the key is present but unparseable" are different claims and must have
// different outcomes: the first is a legacy row that predates the key and legitimately
// falls back to `createdAt`; the second is a row whose evidence asserts an anchor we
// cannot read, where falling back to `createdAt` would silently substitute a DIFFERENT
// and potentially fresher anchor than the one the row claims. Collapsing them to `null`
// is fail-open in an authorization path.
type RecoveryHandoffGrantAnchor =
  | { kind: "valid"; at: Date }
  | { kind: "absent" }
  | { kind: "invalid"; raw: unknown };

function readRecoveryHandoffGrantAnchor(evidence: unknown): RecoveryHandoffGrantAnchor {
  if (!isRecord(evidence)) return { kind: "absent" };
  if (!(RECOVERY_HANDOFF_GRANT_ANCHOR_EVIDENCE_KEY in evidence)) return { kind: "absent" };
  const raw = evidence[RECOVERY_HANDOFF_GRANT_ANCHOR_EVIDENCE_KEY];
  const at = toValidDate(raw);
  return at ? { kind: "valid", at } : { kind: "invalid", raw };
}

/**
 * The agent whose run actually failed, per the sweep's own evidence.
 *
 * This is the only field that separates the two shapes which both satisfy
 * `input.previousOwnerAgentId === existing.ownerAgentId` — see the churn predicate
 * in `upsertSourceScopedUnlocked`. Absent or malformed (legacy rows, and callers
 * like `pr_review_non_convergence` that carry no run) reads as `null`, which the
 * predicate treats as churn: that preserves the existing anchor rather than
 * refreshing it, so an unidentifiable sweep can never extend a grant.
 */
function readLatestRunAgentId(evidence: unknown): string | null {
  if (!isRecord(evidence)) return null;
  const value = evidence[LATEST_RUN_AGENT_ID_EVIDENCE_KEY];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * The id of the run that failed, per the sweep's own evidence.
 *
 * BLO-22127: `readLatestRunAgentId` answers "whose run failed"; this answers "which
 * run". Both are needed, and neither substitutes for the other. Agent identity
 * separates replay churn from a newly failed recovery owner; run identity separates a
 * replay of the SAME failure from a genuinely distinct later failure by the same agent.
 * Absent or malformed reads as `null`, which suppresses re-anchoring — an
 * unidentifiable sweep can never extend a grant.
 */
function readLatestRunId(evidence: unknown): string | null {
  if (!isRecord(evidence)) return null;
  const value = evidence[LATEST_RUN_ID_EVIDENCE_KEY];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function withRecoveryHandoffGrantAnchorEvidence(
  evidence: unknown,
  anchor: RecoveryHandoffGrantAnchor,
): Record<string, unknown> {
  const next = isRecord(evidence) ? { ...evidence } : {};
  if (anchor.kind === "valid") {
    next[RECOVERY_HANDOFF_GRANT_ANCHOR_EVIDENCE_KEY] = anchor.at.toISOString();
  } else if (anchor.kind === "invalid") {
    // BLO-22127: carry an unreadable anchor through VERBATIM rather than dropping it.
    // Dropping it would rewrite "present but unparseable" (which the read side denies)
    // into "absent" (which falls back to `createdAt`), so an ordinary sweep would
    // launder a fail-closed row back into a fail-open one. The row stays denied until a
    // genuine transfer writes a fresh anchor over it.
    next[RECOVERY_HANDOFF_GRANT_ANCHOR_EVIDENCE_KEY] = anchor.raw;
  }
  return next;
}

/**
 * Whether a recovery action's handoff comment grant is still inside its TTL.
 *
 * `createdAt` is the fallback anchor for rows written before the evidence key
 * existed. Those are the 117 rows this ticket was filed about: all far older than
 * the TTL, so they lapse on the first request after deploy, which is the point.
 *
 * BLO-22127 hardens two fail-open holes in the original bound:
 *
 *   - A future-dated anchor produced a NEGATIVE age, and negative trivially satisfies
 *     `<= TTL`, so such a grant held until wall-clock caught up — unbounded in the only
 *     direction that matters. The age is now range-checked at both ends.
 *   - A present-but-unparseable anchor fell through `??` to `createdAt`, quietly
 *     honouring an anchor the row never claimed. Only an ABSENT key falls back now.
 *
 * The lower bound is strict rather than skew-tolerant. The anchor is written by this
 * same service on transfer and read on a strictly later request, so a legitimate age is
 * never negative; allowing a tolerance would reintroduce a fail-open window to buy
 * nothing, and its failure mode (a brief deny that self-heals on the next request) is
 * the safe direction for an authorization check.
 */
export function recoveryHandoffGrantIsWithinTtl(input: {
  evidence: unknown;
  createdAt: Date | string | null;
  now?: Date;
}): boolean {
  const anchor = readRecoveryHandoffGrantAnchor(input.evidence);
  // Evidence claims an anchor we cannot parse: we cannot show the grant is fresh, and
  // we must not substitute a different one. Fail closed.
  if (anchor.kind === "invalid") return false;
  const anchorAt = anchor.kind === "valid" ? anchor.at : toValidDate(input.createdAt);
  // No usable anchor at all (unparseable `createdAt` on a row with no evidence key)
  // means we cannot show the grant is fresh, so it does not hold. Fail closed.
  if (!anchorAt) return false;
  const now = input.now ?? new Date();
  const ageMs = now.getTime() - anchorAt.getTime();
  return ageMs >= 0 && ageMs <= RECOVERY_HANDOFF_COMMENT_GRANT_TTL_MS;
}

function toReadModel(row: IssueRecoveryActionRow): IssueRecoveryAction {
  return {
    id: row.id,
    companyId: row.companyId,
    sourceIssueId: row.sourceIssueId,
    recoveryIssueId: row.recoveryIssueId,
    kind: row.kind as IssueRecoveryAction["kind"],
    status: row.status as IssueRecoveryAction["status"],
    ownerType: row.ownerType as IssueRecoveryAction["ownerType"],
    ownerAgentId: row.ownerAgentId,
    ownerUserId: row.ownerUserId,
    previousOwnerAgentId: row.previousOwnerAgentId,
    returnOwnerAgentId: row.returnOwnerAgentId,
    cause: row.cause,
    fingerprint: row.fingerprint,
    evidence: row.evidence,
    nextAction: row.nextAction,
    wakePolicy: row.wakePolicy,
    monitorPolicy: row.monitorPolicy,
    attemptCount: row.attemptCount,
    nonDeliverySweepCount: row.nonDeliverySweepCount,
    maxAttempts: row.maxAttempts,
    timeoutAt: row.timeoutAt,
    retiringBound: row.retiringBound as IssueRecoveryActionRetiringBound | null,
    lastAttemptAt: row.lastAttemptAt,
    outcome: row.outcome as IssueRecoveryAction["outcome"],
    resolutionNote: row.resolutionNote,
    resolvedAt: row.resolvedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function isUniqueRecoveryActionConflict(error: unknown) {
  const maybe = error as { code?: string; constraint?: string; message?: string } | null;
  return Boolean(
    maybe &&
      maybe.code === "23505" &&
      (
        maybe.constraint === "issue_recovery_actions_active_source_uq" ||
        maybe.constraint === "issue_recovery_actions_active_fingerprint_uq" ||
        typeof maybe.message === "string" && (
          maybe.message.includes("issue_recovery_actions_active_source_uq") ||
          maybe.message.includes("issue_recovery_actions_active_fingerprint_uq")
        )
      ),
  );
}

export function issueRecoveryActionService(db: DbOrTransaction) {
  const upsertQueues = new Map<string, Promise<void>>();

  async function runExclusiveUpsert<T>(
    input: UpsertIssueRecoveryActionInput,
    task: () => Promise<T>,
  ): Promise<T> {
    const key = `${input.companyId}:${input.sourceIssueId}`;
    const previous = upsertQueues.get(key) ?? Promise.resolve();
    let release: () => void = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = previous.catch(() => undefined).then(() => current);
    upsertQueues.set(key, next);

    await previous.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
      if (upsertQueues.get(key) === next) {
        upsertQueues.delete(key);
      }
    }
  }

  /**
   * The one row with this id, in this company — no status filter and no ordering, because
   * neither can change which row an id selects.
   *
   * PEN-4159 (Ally review of #2743): added for the horizon confirm arm, which needs to ask
   * "is MY action retired?" and had only `getActiveForIssue` to ask it with. That read is
   * keyed on the ISSUE, so the caller had to recover identity afterwards by comparing ids —
   * and whether the row it returns IS the caller's depends on a partial unique index
   * (`issue_recovery_actions_active_source_uq`, migration 0097) that the read itself never
   * mentions. Today that index holds, so the two reads agree; see the confirm arm for why
   * asking the exact question anyway is worth a function.
   *
   * Deliberately unfiltered by status. The confirm arm's gate already demands
   * `status === "escalated"`, which is strictly narrower than
   * `ACTIVE_RECOVERY_ACTION_STATUSES`, so filtering here would only hide a row the caller
   * must inspect to reject — and hiding it makes "no such action" and "that action is no
   * longer escalated" indistinguishable at the call site.
   */
  async function getById(companyId: string, id: string): Promise<IssueRecoveryAction | null> {
    const row = await db
      .select()
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          eq(issueRecoveryActions.id, id),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    return row ? toReadModel(row) : null;
  }

  async function getActiveForIssue(companyId: string, sourceIssueId: string): Promise<IssueRecoveryAction | null> {
    const row = await db
      .select()
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          eq(issueRecoveryActions.sourceIssueId, sourceIssueId),
          inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
        ),
      )
      .orderBy(desc(issueRecoveryActions.updatedAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    return row ? toReadModel(row) : null;
  }

  async function listActiveForIssues(companyId: string, sourceIssueIds: string[]) {
    if (sourceIssueIds.length === 0) return new Map<string, IssueRecoveryAction>();
    const rows = await db
      .select()
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          inArray(issueRecoveryActions.sourceIssueId, [...new Set(sourceIssueIds)]),
          inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
        ),
      )
      .orderBy(desc(issueRecoveryActions.updatedAt));
    const result = new Map<string, IssueRecoveryAction>();
    for (const row of rows) {
      if (!result.has(row.sourceIssueId)) result.set(row.sourceIssueId, toReadModel(row));
    }
    return result;
  }

  async function retryUpsertSourceScoped(
    input: UpsertIssueRecoveryActionInput,
    retryCount: number,
    error?: unknown,
  ): Promise<IssueRecoveryAction> {
    if (retryCount >= MAX_UPSERT_RETRIES) {
      if (error) throw error;
      throw new Error(
        `Failed to upsert active recovery action for issue ${input.sourceIssueId} after ${MAX_UPSERT_RETRIES} retries`,
      );
    }
    return upsertSourceScopedUnlocked(input, retryCount + 1);
  }

  /**
   * The most recent restored-family claim on this source issue, if a new action
   * minted now falls inside the link window (PEN-3991).
   *
   * Returns the prior claim's shape — `kind` and `cause` as well as its outcome
   * and age — rather than deciding here whether the pair is a loop. See the
   * evidence-key block above: most writers of `outcome: "restored"` are system
   * discharges that are generally true, so a same-issue pairing is adjacency,
   * and only the shape distinguishes a loop from a coincidence.
   *
   * Only called on the INSERT path — i.e. when no active action exists and a
   * genuinely new strand is being opened. The UPDATE path reuses a row that was
   * never discharged, so there is no prior claim and no query to pay for.
   */
  async function findSupersededRestoredClaim(
    companyId: string,
    sourceIssueId: string,
    now: Date,
    // `kind`/`cause` are NOT NULL on the table, so they need no null handling.
  ): Promise<{ id: string; outcome: string; kind: string; cause: string; resolvedAt: Date } | null> {
    const [candidate] = await db
      .select({
        id: issueRecoveryActions.id,
        outcome: issueRecoveryActions.outcome,
        kind: issueRecoveryActions.kind,
        cause: issueRecoveryActions.cause,
        resolvedAt: issueRecoveryActions.resolvedAt,
      })
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          eq(issueRecoveryActions.sourceIssueId, sourceIssueId),
          inArray(issueRecoveryActions.outcome, [...RESTORED_CLAIM_OUTCOMES]),
          isNotNull(issueRecoveryActions.resolvedAt),
        ),
      )
      .orderBy(desc(issueRecoveryActions.resolvedAt))
      .limit(1);
    if (!candidate) return null;
    const resolvedAt = toValidDate(candidate.resolvedAt);
    if (!resolvedAt || !candidate.outcome) return null;
    const elapsedMs = now.getTime() - resolvedAt.getTime();
    // Guard both ends. A negative gap means the clocks disagree, not that the
    // claim was made in the future, and linking on it would publish that
    // confusion as a measurement.
    if (elapsedMs < 0 || elapsedMs > RESTORED_CLAIM_LINK_WINDOW_MS) return null;
    return {
      id: candidate.id,
      outcome: candidate.outcome,
      kind: candidate.kind,
      cause: candidate.cause,
      resolvedAt,
    };
  }

  function withSupersededRestoredClaimEvidence(
    evidence: unknown,
    claim: { id: string; outcome: string; kind: string; cause: string; resolvedAt: Date } | null,
    now: Date,
    kind: string,
  ): Record<string, unknown> {
    const next = isRecord(evidence) ? { ...evidence } : {};
    if (!claim) return next;
    next[SUPERSEDES_RESTORED_CLAIM_ACTION_ID_EVIDENCE_KEY] = claim.id;
    next[SUPERSEDES_RESTORED_CLAIM_OUTCOME_EVIDENCE_KEY] = claim.outcome;
    next[SUPERSEDES_RESTORED_CLAIM_KIND_EVIDENCE_KEY] = claim.kind;
    next[SUPERSEDES_RESTORED_CLAIM_CAUSE_EVIDENCE_KEY] = claim.cause;
    next[SUPERSEDES_RESTORED_CLAIM_RESOLVED_AT_EVIDENCE_KEY] = claim.resolvedAt.toISOString();
    next[SUPERSEDES_RESTORED_CLAIM_ELAPSED_MS_EVIDENCE_KEY] = now.getTime() - claim.resolvedAt.getTime();
    // Precomputed because it is the single discriminator a consumer needs most:
    // a same-kind prior claim minutes old is the measured loop shape, while a
    // different-kind one is the merge-discharge coincidence.
    next[SUPERSEDES_RESTORED_CLAIM_SAME_KIND_EVIDENCE_KEY] = claim.kind === kind;
    return next;
  }

  async function upsertSourceScopedUnlocked(
    input: UpsertIssueRecoveryActionInput,
    retryCount = 0,
  ): Promise<IssueRecoveryAction> {
    const existing = await getActiveForIssue(input.companyId, input.sourceIssueId);
    const now = new Date();
    const ownerType = input.ownerType ?? (input.ownerAgentId ? "agent" : "board");
    if (existing) {
      // BLO-18996: this UPDATE overwrites `ownerAgentId` in place while carrying
      // `attemptCount` forward, so a reassigned owner inherited the previous owner's spent
      // budget and — once it was over `maxAttempts` — was never woken at all. The action
      // then sat open and undischargeable, which is the exact deadlock this issue is about.
      //
      // Reset on a change of OWNER, not of fingerprint. The wake budget counts "times we
      // woke this agent about this action", so the agent is the thing the count belongs to,
      // and replacing the agent is what has to start a fresh sequence. The fingerprint is
      // the wrong key even though it reads like the natural one: the stranded fingerprint
      // ends in `issue.assigneeAgentId`, and escalation itself reassigns the issue to the
      // recovery owner, so the fingerprint changes on EVERY sweep of an unresolved failure.
      // Keying on it would reset the counter every sweep and the budget would never
      // exhaust — silently reinstating the unbounded re-fire loop the budget exists to stop.
      // (Verified: across two consecutive escalations of one unresolved issue the
      // fingerprint's assignee segment changes while `ownerAgentId` holds steady.)
      //
      // Computed in the same UPDATE as the owner write, so no sweep can observe a new owner
      // carrying an old counter.
      const isNewOwnerSequence = (input.ownerAgentId ?? null) !== existing.ownerAgentId;
      // BLO-19124: an `attempt_budget` retirement belongs to the owner whose budget it was,
      // so it has to be lifted by the same event that restarts `attemptCount` at 1 below.
      // Leaving the row `escalated` with that bound hands the replacement owner a budget it
      // can never spend: `shouldReuseStrandedRecoveryAction` reads `escalated` + an unchanged
      // owner as a standing escalation and returns BEFORE this upsert on every later sweep,
      // so the new owner is woken exactly once and then starves. That is the BLO-18996
      // deadlock reintroduced — the "too broad" half that predicate's own doc warns about.
      //
      // Only this bound is lifted. `timeout_horizon` is anchored to creation and owner churn
      // must not restore it (BLO-24662), and `discharged`/`cancelled` are explicit disposals.
      // Un-retiring is still bounded: the new owner gets a fresh attempt budget, while the
      // preserved creation-anchored `timeoutAt` keeps bounding wall-clock and re-retires the
      // row as `timeout_horizon` the moment that horizon passes.
      const liftsAttemptBudgetRetirement = isNewOwnerSequence &&
        existing.retiringBound === "attempt_budget";
      const existingTimeoutAt = toValidDate(existing.timeoutAt);
      const inputMaxAttempts = input.maxAttempts ?? null;
      const existingWakeHorizonAt = readSourceScopedWakeHorizonAt(existing.evidence);
      // ROLLOUT NOTE: the `existing.maxAttempts !== null ? existingTimeoutAt : null` arm is the
      // backfill for rows written before the evidence key existed. A row that is already
      // mid-ownerless-phase at deploy time has `maxAttempts: null` AND no evidence key, so it
      // reads as never-bounded and re-arms its horizon once on the first owned sweep after
      // rollout. That is self-healing and bounded to a single extra horizon window; it is
      // expected at deploy and is NOT a recurrence of the flap this code fixes. Distinguish
      // them by count: the bug re-armed on EVERY ownerless flap, the backfill re-arms once.
      const carriedWakeHorizonAt = existingWakeHorizonAt ?? (existing.maxAttempts !== null ? existingTimeoutAt : null);
      // BLO-18996 (review follow-up): the row is long-lived and can gain a budget it did not
      // have when its `timeoutAt` was written, so "preserve the horizon" has to start
      // counting from the sweep that STARTS the bound, not from whatever wrote the column
      // first. An unbounded row (`maxAttempts === null`) has no wake horizon — any value in
      // `timeoutAt` there belongs to a different mechanism (the provider-quota scheduler's
      // `retryAt`) and is typically already in the past by the time ownership arrives.
      // Inheriting it would make `strandedRecoveryWakeAttemptsExhausted` true on the new
      // owner's FIRST wake and reinstate the exact deadlock this ticket fixes.
      //
      // A later review found the inverse edge: after a bounded row temporarily loses every
      // invokable owner, a sweep writes `maxAttempts: null` onto the same active row. That must
      // not make the next owned sweep look newly bounded again. Persist the first wake horizon
      // in evidence so "has ever been bounded" survives bounded -> ownerless -> bounded flaps.
      const isNewlyBoundedSequence = carriedWakeHorizonAt === null && inputMaxAttempts !== null;
      const wakeHorizonAt = isNewlyBoundedSequence
        ? (input.timeoutAt ?? null)
        : carriedWakeHorizonAt;
      // BLO-40297 (review): a `timeout_horizon` retirement written by the DERIVED arm must be
      // lifted by the same event that gives the row its first real horizon, for the same
      // reason `liftsAttemptBudgetRetirement` exists — otherwise the row's recorded state and
      // its behaviour disagree. The derived arm retires a legacy `maxAttempts: null` row and
      // announces "Paperclip has stopped waking anyone for it"; if that row later takes a
      // waking cause, the lines above adopt a FRESH horizon and set `maxAttempts`, at which
      // point `strandedRecoveryWakeAttemptsExhausted` goes back to `false` and the owner IS
      // woken again — on a row still carrying `retiringBound: "timeout_horizon"`. The notice
      // is then false, and `resolveStrandedEscalationStatus` reads `isWakeExhaustedEscalation:
      // true`, computes `hasLiveRecoveryOwner: false`, and leaves the issue dispatchable while
      // a wake is in flight. Lifting makes the row honestly bounded-and-active, and the
      // persisted arm re-retires it when the fresh horizon burns.
      //
      // This does NOT weaken BLO-24662's "owner churn must not restore a burned horizon".
      // That rule protects a row that HAS a persisted horizon, and such a row has a non-null
      // `carriedWakeHorizonAt` (evidence key, or `timeoutAt` with a non-null `maxAttempts`),
      // so `isNewlyBoundedSequence` is false and nothing is lifted. The one exception is the
      // single-shot backfill cohort the ROLLOUT NOTE above describes — a pre-evidence-key row
      // already mid-ownerless-phase at deploy has `maxAttempts: null` AND no evidence key, so
      // `carriedWakeHorizonAt` is null and a `timeout_horizon` retirement written by the
      // PERSISTED arm is lifted too. That is still correct: the same sweep re-arms a fresh
      // horizon for that row either way, so `active` is the honest status, and the persisted
      // arm re-retires it when the new horizon burns. Do not read the rule as absolute when
      // deciding whether the gate is safe to widen. The gate otherwise fires only where the
      // horizon is being created for the first time. `discharged` and `cancelled` are
      // explicit disposals and are excluded by the bound check.
      //
      // PEN-4006: `pending_wake_ceiling` is lifted on exactly the same terms. It is the same
      // creation-anchored retirement written by the same sweep — only the reason it gave up
      // differs (a wake was still parked at the ceiling) — so a derived-arm row carrying it
      // reaches the dishonest state described above by an identical route. Excluding it would
      // reopen BLO-40297's hole for the subset of rows that had a wake in flight, which is
      // the subset most likely to be genuinely repairable.
      const liftsDerivedHorizonRetirement = isNewlyBoundedSequence &&
        (existing.retiringBound === "timeout_horizon"
          || existing.retiringBound === "pending_wake_ceiling");
      const liftsRetirement = liftsAttemptBudgetRetirement || liftsDerivedHorizonRetirement;
      // BLO-20263: refresh the handoff-grant anchor only when the transfer actually
      // moves the issue away from a different source agent. Every sweep passes
      // `previousOwnerAgentId: issue.assigneeAgentId`, and the prior recovery sweep
      // reassigns that source issue to `existing.ownerAgentId`. When the input names
      // that owner, this is recovery seeing its own reassignment, not a fresh handoff
      // subject. Keep the original previous owner and anchor so recovery-driven
      // CTO/CEO/manager churn cannot turn the TTL into a sliding window.
      //
      // BLO-20263 (review follow-up): owner equality ALONE cannot decide that, because
      // two different situations produce it and they want opposite outcomes:
      //
      //   1. Replay churn. A's run failed, recovery handed the issue to B and reassigned
      //      it to B. The next sweep re-observes A's SAME failed run and passes the
      //      current assignee B back as `previousOwnerAgentId`. B never ran, so B is not
      //      a handoff subject — preserve A and A's anchor.
      //   2. B genuinely failed after taking over. B ran, B's own run failed, and this
      //      sweep routes ownership onward to C. Here B is exactly the agent losing
      //      `allow_self` while holding the freshest diagnosis, so B must become the
      //      grant subject with a fresh anchor — that is the whole point of #827.
      //
      // Both satisfy `input.previousOwnerAgentId === existing.ownerAgentId`. What
      // separates them is WHOSE run failed: in (1) the failed run belongs to A, in (2)
      // it belongs to B. So consult the run identity the sweep already records in its
      // own evidence rather than inferring from owner identity, which cannot tell them
      // apart. Unknown run agent reads as churn (fail closed: preserve, never refresh).
      const inputPreviousOwnerAgentId = input.previousOwnerAgentId ?? existing.previousOwnerAgentId;
      const failedRunAgentId = readLatestRunAgentId(input.evidence);
      const latestRunId = readLatestRunId(input.evidence);
      const existingLatestRunId = readLatestRunId(existing.evidence);
      const isFailedRunByCurrentOwner = failedRunAgentId !== null &&
        failedRunAgentId === input.previousOwnerAgentId;
      const isRecoveryDrivenOwnerChurn = input.previousOwnerAgentId !== null &&
        input.previousOwnerAgentId !== undefined &&
        input.previousOwnerAgentId === existing.ownerAgentId &&
        !isFailedRunByCurrentOwner;
      const nextPreviousOwnerAgentId = isRecoveryDrivenOwnerChurn
        ? existing.previousOwnerAgentId
        : inputPreviousOwnerAgentId;
      const isNewHandoffSubject = nextPreviousOwnerAgentId !== existing.previousOwnerAgentId;
      // BLO-22127: a change of SUBJECT is sufficient for a fresh anchor but not
      // necessary. Ownership can return to A out-of-band — a human reassignment, a
      // manual takeback, anything that is not a recovery sweep — so nothing ever
      // records an intervening `previousOwnerAgentId = B`. When a distinct A-owned run
      // then fails and transfers A away AGAIN, the subject is unchanged and the
      // transfer reads as churn, so A keeps the stale anchor and immediately loses the
      // handoff channel #827 exists to provide. That is a genuine second transfer and
      // must re-anchor.
      //
      // The discriminator is the failed RUN's id: a re-transfer is a distinct failure,
      // a replay is the same failure observed twice. Run identity alone would be wrong
      // as the only test — `reuses the same source-scoped action when latest run IDs
      // change while the cause stays the same` presents two different run ids for the
      // same failed agent and must still suppress — which is why this is gated behind
      // the churn predicate and `isFailedRunByCurrentOwner`: it only speaks for the
      // case where the agent being transferred away is the one whose run just failed.
      // Either id unknown reads as a replay, so an unidentifiable sweep still cannot
      // extend a grant.
      const isDistinctFailedRunByHandoffSubject =
        !isRecoveryDrivenOwnerChurn &&
        isFailedRunByCurrentOwner &&
        latestRunId !== null &&
        existingLatestRunId !== null &&
        latestRunId !== existingLatestRunId;
      const isNewHandoffTransfer = isNewHandoffSubject || isDistinctFailedRunByHandoffSubject;
      const handoffGrantAnchor: RecoveryHandoffGrantAnchor = isNewHandoffTransfer
        ? { kind: "valid", at: now }
        : readRecoveryHandoffGrantAnchor(existing.evidence);
      const [updated] = await db
        .update(issueRecoveryActions)
        .set({
          recoveryIssueId: input.recoveryIssueId ?? null,
          kind: input.kind,
          // BLO-24662: `escalated` is sticky. A row reaches it only by burning the
          // creation-anchored `timeoutAt`, and that horizon is fixed for the life of the
          // action — no owner change restores it (see the `timeoutAt` preservation note
          // below). Re-setting `active` here would silently un-retire an action on the very
          // next sweep and put it straight back into the invisible state the transition
          // exists to end. The one exception is an `attempt_budget` retirement lifted by a
          // genuine owner change — see `liftsAttemptBudgetRetirement` — or (BLO-40297) a
          // derived `timeout_horizon` retirement on a row that is only now getting its
          // first real horizon; see `liftsDerivedHorizonRetirement`.
          status: existing.status === "escalated" && !liftsRetirement
            ? "escalated"
            : "active",
          retiringBound: liftsRetirement ? null : existing.retiringBound,
          ownerType,
          ownerAgentId: input.ownerAgentId ?? null,
          ownerUserId: input.ownerUserId ?? null,
          previousOwnerAgentId: nextPreviousOwnerAgentId,
          // An ownerless quota wait retries this agent, so the one named before must not come back.
          returnOwnerAgentId: input.returnOwnerAgentId ??
            (input.cause === "provider_quota" && !input.ownerAgentId ? null : existing.returnOwnerAgentId),
          cause: input.cause,
          fingerprint: input.fingerprint,
          evidence: withRecoveryHandoffGrantAnchorEvidence(
            withSourceScopedWakeHorizonEvidence(
              // The Job holders are the stranded recovery's memory; another kind's evidence must not drop them.
              input.evidence && isRecord(existing.evidence) && "jobHolderAgentIds" in existing.evidence
                ? { jobHolderAgentIds: existing.evidence.jobHolderAgentIds, ...input.evidence }
                : input.evidence ?? existing.evidence,
              wakeHorizonAt,
            ),
            handoffGrantAnchor,
          ),
          nextAction: input.nextAction,
          wakePolicy: input.wakePolicy ?? null,
          monitorPolicy: input.monitorPolicy ?? null,
          // BLO-40297 (review): a lifted row must be WAKEABLE, not merely un-retired.
          // `liftsAttemptBudgetRetirement` gets that for free because it requires
          // `isNewOwnerSequence`, which resets the counter on this same line.
          // `liftsDerivedHorizonRetirement` has no such requirement and fires on an UNCHANGED
          // owner, so without this it can return a row to `active` already over its new
          // budget: a legacy owned row with a waking cause keeps climbing `attemptCount`
          // un-refunded while `maxAttempts` is null (`strandedRecoveryWakeAttemptsExhausted`
          // short-circuits false on a null budget), so the derived arm retires it at N >> 5.
          // The lift would then write `active` + `maxAttempts: 5` + `attemptCount: N + 1` —
          // exhausted on arrival. That is strictly worse than leaving it retired:
          // `resolveStrandedEscalationStatus` reads `isWakeExhaustedEscalation` from
          // `status === "escalated"`, so `active` makes `hasLiveRecoveryOwner` TRUE and holds
          // the source issue `blocked` while no wake can ever fire — the "held, with nobody
          // coming" state this ticket exists to end. The count being reset is the honest
          // reading: it was spent under no budget at all, and the lift starts a genuinely new
          // bounded sequence.
          attemptCount: isNewOwnerSequence || liftsDerivedHorizonRetirement
            ? 1
            : existing.attemptCount + 1,
          maxAttempts: inputMaxAttempts,
          // BLO-18996: PRESERVE the existing horizon, once the row is actually bounded.
          // `timeoutAt` is the one bound on this row that owner churn cannot reset, and it
          // only has that property because the sweep does not rewrite it — every sweep
          // re-derives `input.timeoutAt` from "now", so taking the input here on every pass
          // would push the horizon forward and make it as useless as the attempt counter it
          // exists to backstop. The read model widens `timeoutAt` to `Date | string`, so
          // normalize before handing it back to drizzle.
          //
          // The exception is the transition INTO a bounded shape, and it is load-bearing.
          // `timeoutAt` is shared with the provider-quota scheduler, which writes
          // `timeoutAt = retryAt` on this row through a direct UPDATE while the row is still
          // OWNERLESS and unbounded (`maxAttempts: null`). That is inert while it stays that
          // way, because `strandedRecoveryWakeAttemptsExhausted` returns false for a null
          // budget before it ever looks at the horizon. But the SAME active row later gains a
          // manager-ladder owner and a budget when the quota-hit agent stops being invokable,
          // and a quota `retryAt` is minutes out, so by then it is in the past. Blindly
          // preserving it would exhaust the new owner on its first wake — the deadlock this
          // ticket exists to fix, reintroduced through the back door. So on
          // unbounded -> bounded, adopt the fresh wake horizon; thereafter never rewrite it.
          // Staying unbounded still preserves, which keeps the quota `retryAt` intact.
          //
          // PEN-2756: this used to also name `pr_review_non_convergence` as an unbounded
          // caller. It is bounded at creation now (it wakes an owner, so the same rule that
          // bounds every other waking shape applies), which means it reaches the
          // unbounded -> bounded arm above on its first sweep after rollout, exactly like the
          // ROLLOUT NOTE describes. Only the ownerless board-escalation variant of that kind
          // stays unbounded, and that one wakes nobody.
          timeoutAt: inputMaxAttempts !== null
            ? (wakeHorizonAt ?? input.timeoutAt ?? null)
            : (existingTimeoutAt ?? input.timeoutAt ?? null),
          lastAttemptAt: input.lastAttemptAt ?? now,
          outcome: null,
          resolutionNote: null,
          resolvedAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(issueRecoveryActions.id, existing.id),
            inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
          ),
        )
        .returning();
      if (!updated) {
        return retryUpsertSourceScoped(input, retryCount);
      }
      return toReadModel(updated!);
    }

    // PEN-3991: minting here means a NEW strand is opening on this issue. If a
    // restored claim was discharged on it recently, this action is the evidence
    // that the claim was false — record the back-pointer now, while both ends
    // are known.
    const supersededRestoredClaim = await findSupersededRestoredClaim(
      input.companyId,
      input.sourceIssueId,
      now,
    );

    try {
      const [created] = await db
        .insert(issueRecoveryActions)
        .values({
          companyId: input.companyId,
          sourceIssueId: input.sourceIssueId,
          recoveryIssueId: input.recoveryIssueId ?? null,
          kind: input.kind,
          status: "active",
          ownerType,
          ownerAgentId: input.ownerAgentId ?? null,
          ownerUserId: input.ownerUserId ?? null,
          previousOwnerAgentId: input.previousOwnerAgentId ?? null,
          returnOwnerAgentId: input.returnOwnerAgentId ?? null,
          cause: input.cause,
          fingerprint: input.fingerprint,
          evidence: withSupersededRestoredClaimEvidence(
            withRecoveryHandoffGrantAnchorEvidence(
              withSourceScopedWakeHorizonEvidence(
                input.evidence ?? {},
                (input.maxAttempts ?? null) !== null ? (input.timeoutAt ?? null) : null,
              ),
              // Creating the row IS the transfer, so it anchors the TTL.
              { kind: "valid", at: now },
            ),
            supersededRestoredClaim,
            now,
            input.kind,
          ),
          nextAction: input.nextAction,
          wakePolicy: input.wakePolicy ?? null,
          monitorPolicy: input.monitorPolicy ?? null,
          attemptCount: 1,
          maxAttempts: input.maxAttempts ?? null,
          timeoutAt: input.timeoutAt ?? null,
          lastAttemptAt: input.lastAttemptAt ?? now,
        })
        .returning();
      return toReadModel(created!);
    } catch (error) {
      if (!isUniqueRecoveryActionConflict(error)) throw error;
      return retryUpsertSourceScoped(input, retryCount, error);
    }
  }

  async function upsertSourceScoped(
    input: UpsertIssueRecoveryActionInput,
  ): Promise<IssueRecoveryAction> {
    return runExclusiveUpsert(input, () => upsertSourceScopedUnlocked(input));
  }

  // BLO-18996 (review follow-up): give back an attempt that was reserved but never spent.
  //
  // `upsertSourceScoped` increments `attemptCount` as part of the escalation UPDATE, which
  // commits on this service's own connection — NOT inside the caller's escalation
  // transaction. So by the time the caller tries to wake the owner, the attempt is already
  // durably spent, and a wake enqueue that reaches nobody leaves the budget consumed anyway.
  // Five such sweeps would retire the action's whole budget without a single wake, and the
  // exhaustion notice would then claim the owner had been woken five times.
  //
  // This is the compensating half of that reservation: the caller refunds whenever the
  // enqueue woke nobody — both a throw and a null return, null being how `enqueueWakeup`
  // reports its non-delivery paths (capacity deferral, tree hold, cooldown, disabled wake).
  // So only wakes that actually reached the queue count against the budget. Floors at 0 so a
  // refunded first attempt makes the next sweep's `existing.attemptCount + 1` land back on 1.
  // The owner and attempt count are the reservation token captured by the caller. Keep both
  // in the UPDATE predicate so a refund from an older wake is an atomic no-op after ownership
  // changes or a newer reservation. Scoped to active statuses and matched on company so it
  // cannot touch a resolved row.
  async function releaseWakeAttempt(input: {
    companyId: string;
    actionId: string;
    expectedOwnerAgentId: string;
    expectedAttemptCount: number;
  }): Promise<void> {
    await db
      .update(issueRecoveryActions)
      .set({
        attemptCount: sql`greatest(${issueRecoveryActions.attemptCount} - 1, 0)`,
        nonDeliverySweepCount: sql`${issueRecoveryActions.nonDeliverySweepCount} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(issueRecoveryActions.id, input.actionId),
          eq(issueRecoveryActions.companyId, input.companyId),
          eq(issueRecoveryActions.ownerAgentId, input.expectedOwnerAgentId),
          eq(issueRecoveryActions.attemptCount, input.expectedAttemptCount),
          inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
        ),
      );
  }

  /**
   * Returns the POST-UPDATE row when the reservation CAS below still held, `null` when it
   * matched nothing.
   *
   * PEN-3989 (Ally review of #2607): this used to return `void`, and the only caller read
   * "the call did not throw" as proof the row had been retired. It is not. The predicate is a
   * compare-and-swap on `ownerAgentId` + `attemptCount`, so a sweep that re-homes the action
   * between the reserve and this call (`isNewOwnerSequence` resets `attemptCount`) matches
   * zero rows and still resolves with no error. The caller then announced a retirement that
   * had not happened: a `paperclip_recovery_horizon_expired_total` increment feeding PEN-3322's
   * alert, a source-row notice claiming a still-`active` row had moved to `escalated`, and a
   * dedup marker that makes the REAL retirement's notice look like a duplicate later.
   *
   * `null` means "this call changed nothing". A returned row does NOT by itself distinguish a
   * match the SQL-level idempotency below left untransitioned (a re-run) from one it
   * transitioned — the caller supplies that half from the pre-state it already holds. What
   * the returned row DOES settle is what the row now carries, which the caller could
   * previously only guess at; see `RetiredWakeAttemptOutcome`.
   */
  async function retireAndReleaseWakeAttempt(input: {
    companyId: string;
    actionId: string;
    expectedOwnerAgentId: string;
    expectedAttemptCount: number;
    retiringBound: IssueRecoveryActionRetiringBound;
  }): Promise<RetiredWakeAttemptOutcome | null> {
    // Retiring and refunding must share one statement. Splitting them lets a sweep observe a
    // row whose status advanced without its reserved attempt coming back, which reopens the
    // exhausted action.
    //
    // BLO-19124 (Ally review of #1542): the retirement half is what must be idempotent, NOT
    // the refund. Gating the whole UPDATE on `status = 'active' AND retiring_bound IS NULL`
    // made this self-disarming — a successful call sets exactly the opposite on the same row,
    // so every later call matched zero rows and the refund silently stopped while the reserve
    // in `upsertSourceScoped` kept incrementing. `shouldReuseStrandedRecoveryAction` hides
    // that for an unchanged owner by returning before the reserve, but a sweep that changes
    // the fingerprint without changing the routed owner (two assignees under one manager)
    // still reaches it, and there the counter climbs +1 per sweep with no ceiling.
    //
    // So the predicate keeps only the reservation CAS — owner plus attempt count, scoped to
    // active statuses — and the retirement writes are made idempotent in SQL instead. A
    // re-run refunds its own reserve and rewrites neither `status` nor `retiring_bound`.
    const matched = await db
      .update(issueRecoveryActions)
      .set({
        status: sql`case when ${issueRecoveryActions.retiringBound} is null and ${issueRecoveryActions.status} = 'active' then 'escalated' else ${issueRecoveryActions.status} end`,
        retiringBound: sql`coalesce(${issueRecoveryActions.retiringBound}, ${input.retiringBound})`,
        attemptCount: sql`greatest(${issueRecoveryActions.attemptCount} - 1, 0)`,
        nonDeliverySweepCount: sql`${issueRecoveryActions.nonDeliverySweepCount} + 1`,
        updatedAt: new Date(),
      })
      .where(and(
        eq(issueRecoveryActions.id, input.actionId),
        eq(issueRecoveryActions.companyId, input.companyId),
        eq(issueRecoveryActions.ownerAgentId, input.expectedOwnerAgentId),
        eq(issueRecoveryActions.attemptCount, input.expectedAttemptCount),
        inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
      ))
      // PEN-4033: `status` and `attemptCount` ride along with `retiringBound` because all
      // three are rewritten by expressions whose result the caller cannot compute. `status`
      // is a `CASE` that leaves a non-`active` row alone, and `attemptCount` is a
      // `greatest(... - 1, 0)` over whatever the row held when the statement ran, not over
      // the count the caller reserved.
      .returning({
        id: issueRecoveryActions.id,
        status: issueRecoveryActions.status,
        retiringBound: issueRecoveryActions.retiringBound,
        attemptCount: issueRecoveryActions.attemptCount,
      });
    const [retired] = matched;
    if (!retired) return null;
    // Same widening cast `toReadModel` applies: these columns are `text` in the schema, so
    // drizzle types them `string`, and the enum union lives only in the shared types.
    return {
      id: retired.id,
      status: retired.status as IssueRecoveryActionStatus,
      retiringBound: retired.retiringBound as IssueRecoveryActionRetiringBound | null,
      attemptCount: retired.attemptCount,
    };
  }

  async function retireWakeAction(input: {
    companyId: string;
    actionId: string;
    retiringBound: IssueRecoveryActionRetiringBound;
  }) {
    const [updated] = await db
      .update(issueRecoveryActions)
      .set({ status: "escalated", retiringBound: input.retiringBound, updatedAt: new Date() })
      .where(and(
        eq(issueRecoveryActions.id, input.actionId),
        eq(issueRecoveryActions.companyId, input.companyId),
        // BLO-19124 (Ally review of #1542): `active` alone cannot retire a row that is
        // already `escalated` with no bound — the legacy shape `0240` backfills. The
        // backfill closes the known population; this closes the door behind it, so a row
        // that reaches that shape by any other route can still acquire its bound instead of
        // staying a backstop candidate forever. `retiring_bound IS NULL` is what keeps the
        // write idempotent, and it is the predicate that actually carries that job.
        inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
        isNull(issueRecoveryActions.retiringBound),
      ))
      .returning();
    return updated ? toReadModel(updated) : null;
  }

  async function recordNonDeliverySweep(input: {
    companyId: string;
    actionId: string;
    expectedOwnerAgentId: string;
    expectedLastAttemptAt: Date;
  }): Promise<void> {
    await db
      .update(issueRecoveryActions)
      .set({
        nonDeliverySweepCount: sql`${issueRecoveryActions.nonDeliverySweepCount} + 1`,
        updatedAt: new Date(),
      })
      .where(and(
        eq(issueRecoveryActions.id, input.actionId),
        eq(issueRecoveryActions.companyId, input.companyId),
        eq(issueRecoveryActions.ownerAgentId, input.expectedOwnerAgentId),
        eq(issueRecoveryActions.lastAttemptAt, input.expectedLastAttemptAt),
        inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
      ));
  }

  /**
   * BLO-24662: retire recovery actions that have burned their creation-anchored horizon.
   *
   * `strandedRecoveryWakeAttemptsExhausted` already stops every sweep from waking anyone
   * for these, but nothing ever wrote that fact to the row, so a spent action kept
   * reporting `status: "active"` indefinitely. On BLO-20995 that was a
   * `stranded_assigned_issue` action sitting at `attemptCount: 0 / 5` more than 13h past
   * its `timeoutAt` and still reading as active — the mechanism that exists to catch
   * strandings, itself stranded, and invisible precisely because `active` is the healthy
   * value.
   *
   * `escalated` rather than a terminal status, deliberately. It is the status the schema
   * already reserves for "past automatic recovery, needs a human", the attention feed
   * already renders it at `severity: high`, and — critically — it stays inside
   * `ACTIVE_RECOVERY_ACTION_STATUSES`, so the row keeps holding
   * `issue_recovery_actions_active_source_uq`. A terminal status would free that slot and
   * let the next sweep open a brand-new action with a fresh budget and a fresh horizon,
   * reinstating the unbounded re-fire loop BLO-18996 closed.
   *
   * Two arms, and the second is BLO-40297.
   *
   * **Persisted horizon** — `maxAttempts` and `timeoutAt` both set, `timeoutAt` in the
   * past. The original BLO-24662 arm, unchanged.
   *
   * **Derived horizon** — `maxAttempts is null`, so the row never persisted a horizon at
   * all, anchored on `createdAt` instead. Such a row matched NEITHER sweep predicate, so it
   * could not escalate, could not expire, and could not be retired by any path — permanently
   * `active` while holding `issue_recovery_actions_active_source_uq`, which blocks the
   * source issue from ever opening a fresh recovery action. Measured 2026-10-05: 21 rows
   * company-wide in that shape, oldest 122 days.
   *
   * ⚠ This arm deliberately does NOT read `timeoutAt`. On an unbounded row any value there
   * belongs to the provider-quota scheduler's `retryAt` and is routinely already in the past
   * (see `upsertSourceScopedUnlocked`'s `carriedWakeHorizonAt`); reading it as a wake horizon
   * would manufacture a false exhaustion the moment such a row is created. `createdAt` is the
   * only anchor an unbounded row has.
   *
   * `ownerAgentId is not null` keeps the documented carve-out, and the reason is that an
   * ownerless row still has a LIVE wake path — not that it wakes nobody. An ownerless action
   * is the provider-quota monitor wait (`isProviderQuotaWait` in `recovery/service.ts`:
   * `provider_quota && !ownerAgentId && returnOwnerAgentId`), whose wake arrives through the
   * monitor armed for `returnOwnerAgentId`; retiring it would cut a path that is about to
   * fire. "Wakes nobody by construction" would NOT pick out that set: it is equally true of
   * OWNED `workspace_validation_failed` / `configuration_incomplete` rows, which
   * `enqueueSourceScopedStrandedRecoveryWake` drops before any enqueue — and those are
   * exactly the rows this arm must retire. Reasoning from "wakes nobody" would therefore
   * justify excluding them and reopen the hole.
   *
   * Owned-but-unbounded causes — `workspace_validation_failed`, `configuration_incomplete` —
   * ARE covered, which is the point: the hole is kind-agnostic, and closing it per-kind would
   * leave it open for the next cause added to that list. Measured blast radius on the live
   * population: 118 of 121 `workspace_validation` actions drain inside 6h, so this retires
   * ~2-3/day of holds that have already been failing for a full horizon, plus the one that
   * had been stuck 26 days.
   *
   * Residual, stated so it is not mistaken for closed: an ownerless unbounded row holds
   * `issue_recovery_actions_active_source_uq` exactly as hard as an owned one, so the "blocks
   * the source issue from ever opening a fresh recovery action" harm is only partly closed
   * here. Bounding the quota wait needs the monitor's own horizon, not this sweep's.
   *
   * The `status` re-check inside the UPDATE is what makes concurrent sweeps safe: only
   * rows this call actually transitioned come back, so the caller announces once.
   */
  async function escalateExpiredWakeHorizons(input: {
    now?: Date;
    companyId?: string | null;
    limit?: number;
    /**
     * How long an action with no persisted horizon may stay `active` before this sweep
     * retires it, measured from `createdAt`. Callers pass `recoveryActionTimeoutMs` — the
     * same horizon every bounded action gets — so there is one tunable, not two. Omitted
     * means the derived arm is off, which is what the pre-BLO-40297 callers get.
     */
    unboundedHorizonMs?: number | null;
    /**
     * PEN-4006: the ABSOLUTE ceiling, measured from `createdAt`, past which an action is
     * retired even though a wake run for it is still pending. Below the ceiling, a pending
     * wake defers retirement; at or past it the row is retired as `pending_wake_ceiling`.
     *
     * Defaults to `unboundedHorizonMs * PENDING_RECOVERY_WAKE_CEILING_TIMEOUT_MULTIPLIER`, so
     * the one caller that already passes the configured horizon gets the deferral without a
     * second knob. `0` (or a non-positive value) turns the deferral off entirely, which is
     * also what a caller that passes no `unboundedHorizonMs` gets — the pre-PEN-4006
     * behaviour, retained so existing callers and fixtures are unaffected.
     */
    pendingWakeCeilingMs?: number | null;
  } = {}): Promise<IssueRecoveryAction[]> {
    const now = input.now ?? new Date();
    const limit = Math.max(1, Math.floor(input.limit ?? 200));
    const persistedHorizonExpired = and(
      isNotNull(issueRecoveryActions.maxAttempts),
      isNotNull(issueRecoveryActions.timeoutAt),
      lte(issueRecoveryActions.timeoutAt, now),
    )!;
    const unboundedHorizonMs = input.unboundedHorizonMs ?? null;
    const derivedHorizonExpired = unboundedHorizonMs !== null && unboundedHorizonMs > 0
      ? and(
        isNull(issueRecoveryActions.maxAttempts),
        isNotNull(issueRecoveryActions.ownerAgentId),
        lte(issueRecoveryActions.createdAt, new Date(now.getTime() - unboundedHorizonMs)),
      )!
      : null;
    const candidatePredicates = [
      eq(issueRecoveryActions.status, "active"),
      derivedHorizonExpired
        ? or(persistedHorizonExpired, derivedHorizonExpired)!
        : persistedHorizonExpired,
    ];
    if (input.companyId) {
      candidatePredicates.push(eq(issueRecoveryActions.companyId, input.companyId));
    }

    const candidates = await db
      .select({ id: issueRecoveryActions.id, createdAt: issueRecoveryActions.createdAt })
      .from(issueRecoveryActions)
      .where(and(...candidatePredicates))
      // ponytail: `timeoutAt ASC` puts rows with a NULL `timeoutAt` last, so a sweep that
      // caps out on 200 persisted-horizon rows would starve them. That is most of the derived
      // cohort but not all of it — the arm keys on `maxAttempts`, and an unbounded row can
      // carry the quota scheduler's `retryAt` in `timeoutAt` (see the ⚠ above), which sorts
      // first. That shape is itself an incident and the derived cohort is 21; add
      // `NULLS FIRST` if it ever stops draining.
      .orderBy(asc(issueRecoveryActions.timeoutAt), asc(issueRecoveryActions.createdAt))
      .limit(limit);
    if (candidates.length === 0) return [];
    const candidateIds = candidates.map((row) => row.id);

    // PEN-4006: split the batch by whether a wake for the action is still in flight.
    //
    // The horizon is wall-clock from `createdAt`, but the thing it is supposed to bound —
    // the owner being woken — is not. Measured owner dispatch lag runs to 17.46 h against a
    // 6 h horizon, so an action was routinely retired BEFORE its own wake ran: four PEN-3983
    // instances were flipped `escalated` at 07:41:39Z and their wakes then started at
    // 10:00-10:26Z and SUCCEEDED. `escalated` states "Paperclip has stopped waking anyone for
    // it" and (per `BLOCKED_AUTO_RESUME_SUPPRESSING_RECOVERY_ACTION_STATUSES` above) pins the
    // source issue `blocked` with no re-entry from any wake, retry or monitor. So the system
    // declared the repair dead while the repair was demonstrably in flight.
    //
    // Deferring on pending-wake evidence is bounded by `pendingWakeCeilingMs` and nothing
    // else. It is explicitly NOT a dispatch-relative horizon: anchoring the bound to dispatch
    // would mean an action whose wake never dispatches never expires at all.
    const pendingWakeCeilingMs = input.pendingWakeCeilingMs
      ?? (unboundedHorizonMs !== null && unboundedHorizonMs > 0
        ? unboundedHorizonMs * PENDING_RECOVERY_WAKE_CEILING_TIMEOUT_MULTIPLIER
        : null);
    const pendingWakeActionIds = pendingWakeCeilingMs !== null && pendingWakeCeilingMs > 0
      ? await db
        .selectDistinct({
          recoveryActionId: sql<string>`${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId'`,
        })
        .from(heartbeatRuns)
        .where(and(
          // The action id is a UUID and the runs carry it verbatim, so matching on it alone
          // is already company-scoped by construction. No `issueId` fallback here, unlike
          // `ensureProviderQuotaRecoveryMonitor`: that compatibility arm exists for monitors
          // written before the stable key, and admitting a null-key run would let ANY live
          // run on the issue defer this retirement indefinitely.
          inArray(sql`${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId'`, candidateIds),
          inArray(heartbeatRuns.status, [...PENDING_RECOVERY_WAKE_RUN_STATUSES]),
        ))
        .then((rows) => new Set(rows.map((row) => row.recoveryActionId)))
      : new Set<string>();

    const ceilingReachedIds: string[] = [];
    const retirableIds: string[] = [];
    for (const candidate of candidates) {
      if (!pendingWakeActionIds.has(candidate.id)) {
        retirableIds.push(candidate.id);
        continue;
      }
      // `createdAt` is the anchor, matching the derived arm above and the ticket's decision:
      // dispatch time does not predict anything (the same seat spans 0.03 h to 13.36 h), and
      // sizing the bound from queue depth at mint would make it unpredictable and unauditable.
      const ceilingAt = new Date(new Date(candidate.createdAt).getTime() + pendingWakeCeilingMs!);
      if (ceilingAt <= now) ceilingReachedIds.push(candidate.id);
      // Otherwise: deferred. The row stays `active`, keeps its slot, and is re-examined on the
      // next sweep — either the wake runs and resolves it, or it reaches the ceiling and is
      // retired below. Deferred rows consume `limit`, so a batch of them retires fewer rows
      // than the cap; that is bounded by the ceiling and self-clearing, and the candidate
      // ordering is oldest-first, so the rows nearest their ceiling are the ones examined.
    }

    // Two UPDATEs, not one with a CASE: `retiringBound` is the only field that tells
    // "retired with a wake still pending" from "retired having been woken", and it must be
    // discriminated HERE. `retireWakeAction` writes the column with `coalesce` (first writer
    // wins permanently), so a wrong value cannot be repaired downstream.
    //
    // The `status` re-check in each UPDATE is what makes concurrent sweeps safe, exactly as
    // before: only rows this call actually transitioned come back, so the caller announces
    // once. Splitting the batch does not weaken that — the two id sets are disjoint.
    const retire = async (ids: string[], retiringBound: IssueRecoveryActionRetiringBound) => {
      if (ids.length === 0) return [];
      return db
        .update(issueRecoveryActions)
        .set({ status: "escalated", retiringBound, updatedAt: now })
        .where(and(
          inArray(issueRecoveryActions.id, ids),
          eq(issueRecoveryActions.status, "active"),
        ))
        .returning();
    };
    const updated = [
      ...await retire(retirableIds, "timeout_horizon"),
      ...await retire(ceilingReachedIds, "pending_wake_ceiling"),
    ];

    return updated.map(toReadModel);
  }

  /**
   * PEN-3976: discharge an action whose own stated remedy is already satisfied.
   *
   * Before this, a recovery action had exactly ONE discharge: a manual
   * `POST /issues/:id/recovery-actions/resolve` from its owner. Neither the source issue
   * recovering nor the action's own `timeoutAt` ended it, so the active set was a one-way
   * accumulator — and because every wake on a row carrying an active action is dispatched
   * status-only (PEN-3275), each stuck action permanently degraded its source row. Two rows
   * were measured independently: PEN-3631's action sat `escalated` five days after a run on
   * its own issue succeeded, and PEN-3102's sat 20 days across FIVE succeeded runs with
   * `updatedAt` frozen the whole time.
   *
   * ⚠ Do NOT read `timeoutAt` as the fix for this. It is a WAKE horizon, not an action
   * lifetime: `escalateExpiredWakeHorizons` spends it to move the row `active` -> `escalated`
   * with `retiringBound: "timeout_horizon"`, and `escalated` is deliberately inside
   * `ACTIVE_RECOVERY_ACTION_STATUSES` so the row keeps holding
   * `issue_recovery_actions_active_source_uq`. An earlier revision of BLO-19124 did make that
   * sweep discharge, and it was withdrawn on review for a reason that still stands: freeing
   * the uniqueness slot on a TIMER lets `upsertSourceScoped` INSERT a replacement with a
   * fresh budget and a fresh horizon on the very next pass, which is the unbounded re-fire
   * loop BLO-18996 closed. So a past `timeoutAt` is not inert, and it is also not a discharge.
   *
   * This path is safe from that loop by construction, and the bound is arithmetic rather than
   * a judgement call:
   *
   *   1. Evidence must be a run DISPATCHED strictly after the action (`heartbeat_runs.
   *      created_at > issue_recovery_actions.created_at`). A replacement minted at T can
   *      therefore never be discharged by a run that already existed at T — so one
   *      successful run buys at most ONE discharge, not a cycle.
   *   2. Evidence must not be a run this subsystem caused. Every recovery-raised wake stamps
   *      `recoveryActionId` into its context snapshot, so requiring that key to be ABSENT is
   *      what stops an action's own status-only wake from discharging it and re-arming a
   *      fresh budget on each sweep. This is the conjunct that carries the whole no-loop
   *      argument; deleting it reinstates BLO-18996.
   *
   * Deliberately NOT filtered on `recoveryIntent`/`modelProfile`. While an action is active
   * every wake on the row is forced status-only, so demanding a normal-model run as evidence
   * would make this sweep almost unsatisfiable on exactly the population it exists to drain.
   * What is being asserted is the action's own words — that a live execution path exists —
   * not that the run was able to do deliverable work.
   *
   * This closes the ACTION only — it never writes the source issue's status, matching the
   * PEN-3397 discharge. A succeeded run does not mean the issue's Done-when was evaluated,
   * and moving the row here would silently complete work nobody checked. What it does change
   * downstream is wake class: the row stops being one whose every wake is forced status-only
   * (PEN-3275), and a row left `blocked` with no blockers becomes eligible for the
   * stranded-blocked auto-resume again.
   *
   * Unlike `reconcileStrandedRecoveryWakeBackstop`, rows that already carry a `retiringBound`
   * are IN scope. They are the accumulated population: once a row is retired-but-not-
   * discharged, that backstop drops it (`isNull(retiringBound)`) and the only remaining
   * discharge is a human-equivalent call. A sweep that handled only `active` rows would leave
   * every measured instance exactly as stuck as before.
   *
   * COST SHAPE. Every pass is a proof of a negative for every row that is not yet
   * dischargeable, so the probe is bounded from both ends: below by
   * `restoredExecutionScannedThrough`, which starts null (full historical scan, so the backlog
   * drains) and then ratchets forward, and above by the examined-row limit. The watermark is
   * advanced at the END of the pass, over the rows this pass examined, and never past
   * `now - RESTORED_EXECUTION_EVIDENCE_LAG_MS`. Without that trailing term the floor would
   * silently step over runs that were queued before it moved and only reached `succeeded`
   * after.
   */
  async function dischargeActionsWithRestoredExecution(input: {
    now?: Date;
    companyId?: string | null;
    limit?: number;
  } = {}): Promise<Array<{
    action: IssueRecoveryAction;
    evidenceRunId: string;
    previousStatus: IssueRecoveryActionStatus;
  }>> {
    const now = input.now ?? new Date();
    const limit = Math.max(1, Math.floor(input.limit ?? 200));
    if (RESTORED_EXECUTION_DISCHARGE_KINDS.length === 0) return [];

    // The floor of this pass's probe, and the thing that makes the scan bounded.
    //
    // An action is discharged only once a qualifying run EXISTS, so for every action that is
    // not yet dischargeable this probe proves a negative — and proving a negative cannot
    // short-circuit, it has to examine the whole range. Keyed on the action's `createdAt`
    // alone that range widened on every tick and was re-scanned on every tick, forever, for
    // exactly the population this sweep exists to drain: a `workspace_validation` row latched
    // `manual_repair_required`, a `stranded_assigned_issue` whose issue went terminal or whose
    // assignee is paused. ~132 such rows estate-wide on 2026-10-05 (BLO-40392).
    //
    // `restoredExecutionScannedThrough` is null until the first probe, so the first pass over
    // a row still scans its whole history and the backlog drains completely. A FIXED lookback
    // cannot have that property, and the difference is not theoretical: PEN-3631's qualifying
    // run was 1–5 days old throughout the window a rollout would have drained it in, and this
    // company's ledger shows mint-to-discharge ages up to 15.2 days, so the fixed floor large
    // enough to drain the backlog is too large to bound anything.
    //
    // `greatest` ignores NULL in PostgreSQL, so an unprobed row falls back to its own
    // `createdAt` with no coalesce. One expression, used three times below — as the probe's
    // floor, as the candidate ordering, and as the ratchet's "has this moved enough" test —
    // so those three can never disagree about where a row has been scanned to.
    const restoredExecutionScanFloor = sql`greatest(${issueRecoveryActions.createdAt}, ${issueRecoveryActions.restoredExecutionScannedThrough})`;

    // One definition, used by the single scalar subquery below. It was duplicated into an
    // `EXISTS` in the candidate predicate as well; that second copy is gone, so each candidate
    // is probed once rather than twice and there is no pair left to drift.
    const restoredExecutionEvidence = and(
      // `(company_id, created_at DESC)` is `heartbeat_runs_company_created_at_desc_idx`, and
      // this pair is what keeps the sweep affordable on a 30s scheduler tick. There is no index
      // over `(company_id, context_issue_id)`, so dropping either of these two columns turns
      // each probe into a scan of every run the company has ever succeeded — multiplied by the
      // candidate count, on every tick.
      eq(heartbeatRuns.companyId, issueRecoveryActions.companyId),
      // LOOP SAFETY, and deliberately written out even though the floor above subsumes it.
      // "Evidence must post-date the action" is the invariant that makes one successful run buy
      // at most one discharge (see the numbered conjuncts in this function's header). The floor
      // is a COST bound and someone will eventually tune it; a correctness invariant must not
      // be left depending on how they tune it.
      gt(heartbeatRuns.createdAt, issueRecoveryActions.createdAt),
      sql`${heartbeatRuns.createdAt} > ${restoredExecutionScanFloor}`,
      eq(heartbeatRuns.status, "succeeded"),
      // Generated stored columns over the same snapshot keys every other issue-scoped run
      // query reads, so this is a small-text comparison and not a JSONB detoast per row. Both
      // arms are needed: `handleSuccessfulRunHandoff` resolves an issue as `issueId ?? taskId`,
      // so a taskId-only context is a real shape. Both columns are `text`, hence the cast on
      // the uuid side.
      or(
        sql`${heartbeatRuns.contextIssueId} = ${issueRecoveryActions.sourceIssueId}::text`,
        sql`${heartbeatRuns.contextTaskId} = ${issueRecoveryActions.sourceIssueId}::text`,
      )!,
      sql`${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId' is null`,
    )!;

    const latestEvidenceRun = db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(restoredExecutionEvidence)
      .orderBy(desc(heartbeatRuns.createdAt))
      .limit(1);

    // No `EXISTS` arm here. It would re-run the probe for every in-scope row BEFORE the
    // limit applies, so the cheap-looking cap did not cap the expensive part; the scalar
    // subquery in the projection is evaluated only for the rows the limit actually returns.
    // The cost of moving it is that the limit is now spent on examined rows rather than on
    // qualifying ones — see the ORDER BY below, which is what keeps that fair.
    const candidatePredicates = [
      inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
      inArray(issueRecoveryActions.kind, RESTORED_EXECUTION_DISCHARGE_KINDS),
    ];
    if (input.companyId) {
      candidatePredicates.push(eq(issueRecoveryActions.companyId, input.companyId));
    }

    const candidates = await db
      .select({
        id: issueRecoveryActions.id,
        // Read BEFORE the UPDATE. The returned row is already `resolved`, so this is the only
        // place the state the sweep FOUND the action in survives — and that state is the
        // finding: `escalated` here is the accumulated population, a row whose wake horizon
        // was already spent and which no other sweep could reach again.
        previousStatus: issueRecoveryActions.status,
        evidenceRunId: sql<string | null>`(${latestEvidenceRun})`,
        issueAssigneeAgentId: issues.assigneeAgentId,
        issueStatus: issues.status,
      })
      .from(issueRecoveryActions)
      .innerJoin(issues, eq(issues.id, issueRecoveryActions.sourceIssueId))
      .where(and(...candidatePredicates))
      // Least-recently-scanned first. Unprobed rows carry a null watermark and so sort by
      // their own `createdAt`, which keeps the original property — a cap that bites spends
      // itself on the rows that have been degrading their source longest — while making the
      // steady state round-robin instead of re-examining the same head of the queue. That
      // matters now that the limit counts examined rows: without it, a population larger than
      // the limit would starve its tail permanently rather than reaching it a tick later.
      .orderBy(asc(restoredExecutionScanFloor), asc(issueRecoveryActions.id))
      .limit(limit);

    const discharged: Array<{
      action: IssueRecoveryAction;
      evidenceRunId: string;
      previousStatus: IssueRecoveryActionStatus;
    }> = [];
    for (const candidate of candidates) {
      // Null is the ordinary "no qualifying run in range" answer now that this is the only
      // probe, not the anomaly it was when a prior `EXISTS` had already asserted one. Such a
      // row is examined, not discharged, and the watermark pass below is what stops it being
      // re-examined over the same range next tick.
      if (!candidate.evidenceRunId) continue;
      const resolutionNote =
        `${RESTORED_EXECUTION_DISCHARGE_NOTE_PREFIX} run ${candidate.evidenceRunId} was dispatched `
        + "on this issue after this action was created and reached \"succeeded\", so the live "
        + "execution path the action asks for already exists. Nobody recorded this disposition — "
        + "retiringBound \"execution_restored\" is what separates it from a discharge somebody "
        + "decided.";
      // Status re-checked inside the UPDATE so two schedulers cannot both claim one row,
      // and so a row resolved by hand in the gap is left exactly as its owner left it.
      const [updated] = await db
        .update(issueRecoveryActions)
        .set({
          status: "resolved",
          outcome: "restored",
          retiringBound: "execution_restored",
          resolutionNote,
          resolvedAt: now,
          updatedAt: now,
          // Same snapshot keys `resolveActiveForIssue` writes, for the same reason
          // (BLO-33600): `classifyRecoveryHandoff` reads them instead of a live `issues`
          // join, so omitting them here would classify every machine discharge `unknown`.
          // Merged in SQL rather than read-modify-written so a concurrent evidence write
          // is not lost.
          evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify({
            [RESOLVED_ASSIGNEE_AGENT_ID_EVIDENCE_KEY]: candidate.issueAssigneeAgentId ?? null,
            [RESOLVED_ISSUE_STATUS_EVIDENCE_KEY]: candidate.issueStatus ?? null,
            [RESTORED_EXECUTION_RUN_ID_EVIDENCE_KEY]: candidate.evidenceRunId,
          })}::jsonb`,
        })
        .where(and(
          eq(issueRecoveryActions.id, candidate.id),
          inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
        ))
        .returning();
      if (!updated) continue;
      discharged.push({
        action: toReadModel(updated),
        evidenceRunId: candidate.evidenceRunId,
        previousStatus: candidate.previousStatus as IssueRecoveryActionStatus,
      });
    }

    // Ratchet the watermark over everything this pass EXAMINED, which is why it runs after the
    // probe rather than before it: advancing first would move the floor over the very range
    // this pass was about to read.
    //
    // `advanceTo` trails `now` by `RESTORED_EXECUTION_EVIDENCE_LAG_MS` because
    // `heartbeat_runs.created_at` is stamped at QUEUE time while `status` flips to `succeeded`
    // later. A watermark set to a bare `now` would permanently skip every run that was already
    // in flight when it moved — the run would qualify, but its `created_at` would by then sit
    // below the floor. That is the one thing a naive watermark gets wrong, and it is silent.
    //
    // `advanceThreshold` is the same instant minus the minimum advance, so the predicate below
    // reads directly as "only write when this moves the floor by at least that much". Rows are
    // re-read rather than trusted from the candidate projection so a row resolved by hand in
    // the gap keeps its own floor, and the floor can only ever move forward.
    const examinedIds = candidates.map((candidate) => candidate.id);
    if (examinedIds.length > 0) {
      const advanceTo = new Date(now.getTime() - RESTORED_EXECUTION_EVIDENCE_LAG_MS);
      const advanceThreshold = new Date(advanceTo.getTime() - RESTORED_EXECUTION_WATERMARK_MIN_ADVANCE_MS);
      await db
        .update(issueRecoveryActions)
        // `updatedAt` is deliberately NOT bumped. This is bookkeeping about the sweep, not
        // activity on the action, and `updatedAt` is load-bearing as a diagnostic: "frozen at
        // 2026-09-21 while its row executed five times" is how PEN-3102's stuck action was
        // recognised. Writing it here would hide the next one behind a timestamp that only
        // means "a sweep looked".
        .set({ restoredExecutionScannedThrough: advanceTo })
        .where(and(
          inArray(issueRecoveryActions.id, examinedIds),
          // Still in scope. Excludes the rows discharged just above, and any a human resolved
          // while this pass was running.
          inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
          sql`${restoredExecutionScanFloor} <= ${advanceThreshold.toISOString()}::timestamptz`,
        ));
    }

    return discharged;
  }

  async function resolveActiveForIssue(
    input: ResolveIssueRecoveryActionInput,
    dbOrTx: DbOrTransaction = db,
  ): Promise<IssueRecoveryAction | null> {
    const now = new Date();
    const predicates = [
      eq(issueRecoveryActions.companyId, input.companyId),
      eq(issueRecoveryActions.sourceIssueId, input.sourceIssueId),
      inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
    ];
    if (input.actionId) {
      predicates.push(eq(issueRecoveryActions.id, input.actionId));
    }
    if (input.kind) {
      predicates.push(eq(issueRecoveryActions.kind, input.kind));
    }
    if (input.cause) {
      predicates.push(eq(issueRecoveryActions.cause, input.cause));
    }
    if (input.fingerprint) {
      // Workspace-validation actions are stored under a `source_scoped_recovery:...` fingerprint and
      // keep the run's own `workspace_incoherence:...` one in evidence.
      predicates.push(or(
        eq(issueRecoveryActions.fingerprint, input.fingerprint),
        sql`${issueRecoveryActions.evidence} #>> '{workspaceValidation,fingerprint}' = ${input.fingerprint}`,
      )!);
    }

    // Read inside the caller's transaction where there is one, so the snapshot
    // reflects the same issue mutation that triggered this resolution.
    const [sourceIssue] = await dbOrTx
      .select({ assigneeAgentId: issues.assigneeAgentId, status: issues.status })
      .from(issues)
      .where(eq(issues.id, input.sourceIssueId))
      .limit(1);

    const [updated] = await dbOrTx
      .update(issueRecoveryActions)
      .set({
        status: input.status,
        outcome: input.outcome,
        // PEN-4013: `coalesce`, not a plain set, because this predicate matches
        // `escalated` as well as `active` (`ACTIVE_RECOVERY_ACTION_STATUSES`). A manual
        // discharge therefore lands on rows that have ALREADY been retired, and an
        // unconditional write erased the bound that recorded the retirement —
        // `timeout_horizon` and `attempt_budget` both became `discharged`.
        //
        // That erasure is unrecoverable and silent. When PEN-4013 was written `retiringBound`
        // was the ONLY field distinguishing HOW an action ended that the company-scoped
        // recovery-actions route projected at all — `resolvedAt` and `resolutionNote` were
        // absent from that projection, and the discharge overwrites `updatedAt` on its way
        // past. So every retrospective census of horizon expiries — the query PEN-3000 and
        // PEN-3322 rest on — under-counted by exactly the rows someone had since discharged,
        // with no indication that it had.
        //
        // PEN-5708 added that pair to the projection, so the census now has a second,
        // independent witness. This `coalesce` is NOT thereby redundant: `resolutionNote` is
        // caller-supplied on this path and may be null, so it can corroborate a preserved
        // bound but cannot reconstruct an erased one.
        //
        // The decision this encodes (PEN-4013): `retiringBound` means "how the action was
        // RETIRED", not "how it ended". Preserving the prior bound costs the disposal
        // record nothing, because the value this writes carries no information `status`
        // does not already carry — `input.status` is `Extract<…, "resolved" | "cancelled">`
        // and the mapping to `discharged`/`cancelled` is total and 1:1. Nothing routes on
        // the field here either: every reader that routes on it is gated on
        // `status IN ('active','escalated')`, and this statement moves the row to
        // `resolved`/`cancelled` in the same write. On a terminal row the field is
        // forensic only, which is what makes preserving it free of live consequence.
        //
        // This also makes the first-writer-wins invariant asserted in
        // `recovery/service.ts` true of all FOUR writers rather than three.
        retiringBound: sql`coalesce(${issueRecoveryActions.retiringBound}, ${input.status === "cancelled" ? "cancelled" : "discharged"})`,
        resolutionNote: input.resolutionNote ?? null,
        resolvedAt: now,
        updatedAt: now,
        // Snapshot the source issue as it stands NOW. Merged in SQL rather than
        // read-modify-written in TS so a concurrent evidence write is not lost.
        evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify({
          [RESOLVED_ASSIGNEE_AGENT_ID_EVIDENCE_KEY]: sourceIssue?.assigneeAgentId ?? null,
          [RESOLVED_ISSUE_STATUS_EVIDENCE_KEY]: sourceIssue?.status ?? null,
        })}::jsonb`,
      })
      .where(and(...predicates))
      .returning();

    return updated ? toReadModel(updated) : null;
  }

  return {
    getById,
    getActiveForIssue,
    listActiveForIssues,
    resolveActiveForIssue,
    escalateExpiredWakeHorizons,
    dischargeActionsWithRestoredExecution,
    upsertSourceScoped,
    releaseWakeAttempt,
    retireAndReleaseWakeAttempt,
    retireWakeAction,
    recordNonDeliverySweep,
  };
}
