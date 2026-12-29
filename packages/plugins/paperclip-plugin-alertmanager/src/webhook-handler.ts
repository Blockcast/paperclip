/**
 * Webhook handler logic — separated from `worker.ts` so tests can drive it
 * without triggering the RPC host bootstrap that runs at module load time.
 *
 * All host interaction goes through the `PluginContext` argument; the
 * resolved bearer token is passed in explicitly so the handler stays
 * independent of how the operator chose to supply it (secret-ref vs inline).
 */

import { randomUUID, timingSafeEqual } from "node:crypto";
import { hostname as osHostname } from "node:os";
import type { PluginContext, PluginFencingPrecondition, PluginWebhookInput, PluginWebhookResult } from "@paperclipai/plugin-sdk";
import { ISSUE_PRIORITIES } from "@paperclipai/shared";
import {
  ACCEPTED_SCHEMA_VERSIONS,
  DEFAULT_OPERATOR_SUPPRESSION_HOURS,
  MAX_OPERATOR_SUPPRESSION_HOURS,
  WEBHOOK_KEYS,
  alertStateRef,
  legacyInstanceAlertStateRef,
} from "./constants.js";
import { composeDescription } from "./description-notes.js";
import {
  alertMatchesLabelFilter,
  buildAggregateIssueDescription,
  buildIssueDescription,
  buildIssueTitle,
  effectiveAlertStatus,
  isTerminalSeverity,
  resolveAlertPriority,
} from "./issue-mapping.js";
import type { AggregateMemberSubject } from "./issue-mapping.js";
import { resolveIssueRoute } from "./issue-route-resolver.js";
import {
  resolveAssigneeUserId,
  resolveFallbackAgentId,
  resolveInvokableAssigneeAgentId,
} from "./owner-resolver.js";
import type { CompanyAgentRoster } from "./owner-resolver.js";
import { aggregateKeyForAlert } from "./aggregate-key.js";
import { buildCoverCloseGuard, coverCloseHoldMinutes, escalationDeadlineMs, hasLiveBlocker, hasLivePark, recordSourceResolvedAndCloseCovers, reopenOpenCoverMembership } from "./escalation.js";
import {
  ORIGIN_KIND,
  type AlertStateRecord,
  type AlertmanagerAlert,
  type AlertmanagerPluginConfig,
  type AlertmanagerWebhookPayload,
  type PaperclipPriority,
} from "./types.js";

export class WebhookUnauthorizedError extends Error {
  constructor(message = "unauthorized") {
    super(message);
    this.name = "WebhookUnauthorizedError";
  }
}

/**
 * Raised after the per-alert loop when at least one alert in the batch could not
 * be processed, so that the delivery fails and Alertmanager retries it.
 *
 * Alerts are caught individually to keep batch isolation — one poisoned alert
 * must not abandon its siblings — but "isolated" must not become "acknowledged".
 * Returning normally makes the host record `success` and answer HTTP 200
 * (`server/src/routes/plugins.ts` "Step 8"), which ends Alertmanager's retries
 * for a delivery that produced no durable issue or state row.
 */
export class AlertDeliveryIncompleteError extends Error {
  readonly fingerprints: readonly string[];

  constructor(fingerprints: readonly string[]) {
    super(
      `${fingerprints.length} alert(s) in this delivery could not be processed (${fingerprints.join(", ")}) — failing the delivery so Alertmanager retries`,
    );
    this.name = "AlertDeliveryIncompleteError";
    this.fingerprints = fingerprints;
  }
}

/**
 * Raised by a per-alert path whose failure no retry can fix — a configuration
 * or roster fact rather than process state.
 *
 * The per-alert catch treats these as *handled*: the alert is dropped, the
 * failure is recorded (log + metric), and the fingerprint is deliberately NOT
 * added to `failedFingerprints`, so the delivery still answers 200.
 *
 * This is the same "log + 200" treatment the malformed-payload and
 * permanent-policy drops already get. It exists because the taxonomy the
 * per-alert catch was written against — "these failures are issue-RPC,
 * state-store, event, and metric errors, which are transient" — stopped being
 * true once `handleFiring` began throwing on unresolvable fallback ownership
 * (PEN-2581). Reporting a permanent fault through the transient channel makes
 * Alertmanager retry it 15-17× and drop the delivery anyway, and the resulting
 * `alertmanager_notifications_failed_total` storm masks concurrent *transient*
 * failures that retrying would genuinely have fixed.
 *
 * Only reachable from the firing path (owner resolution is never run on
 * resolve), so a dropped alert that is still firing returns on Alertmanager's
 * next `repeat_interval` — this trades a doomed retry burst for a later
 * re-delivery, not for silent permanent loss.
 */
export class PermanentAlertError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentAlertError";
  }
}

const AGGREGATE_CREATION_CLAIMS_TABLE = "alertmanager_aggregate_creation_claims";
const AGGREGATE_MEMBERS_TABLE = "alertmanager_aggregate_members";
const AGGREGATE_LIFECYCLE_FENCES_TABLE = "alertmanager_aggregate_lifecycle_fences";

/**
 * Identity of *this* worker process, minted once at module load (BLO-31036).
 *
 * This is deliberately not the host's `instanceInfo.instanceId`, which the SDK
 * documents as the UUID of the Paperclip *instance* and which therefore
 * survives a restart — the one property that makes it useless as proof of
 * death.
 *
 * Every concurrent delivery inside this process shares this id. That is the
 * point, not an accident: the RPC layer pipelines `handleWebhook` calls into
 * the single worker child, so two firing deliveries genuinely interleave, and
 * a per-*delivery* id would let them steal each other's live fences — the
 * exact race the fence exists to prevent.
 */
const WORKER_INSTANCE_ID = randomUUID();

/**
 * The worker's slot: stable across restarts, unique per concurrent host.
 *
 * Ownership is only ever stolen within the same slot. The plugin worker is a
 * cluster-wide singleton today (StatefulSet `paperclip` runs `replicas: 1` with
 * `PAPERCLIP_NODE_ROLE=worker`, while the api replicas swap in a plugin-worker
 * stub that never forks a child), but that singleton rests partly on chart
 * configuration: an unknown `PAPERCLIP_NODE_ROLE` value falls back to `"all"`,
 * so a typo on an api replica would silently add a second plugin host.
 *
 * Keying the steal on the slot means correctness does not depend on that
 * config being right. Across slots, nothing is ever assumed dead. Within one
 * slot, a new process is taken as proof the old one is gone — which holds
 * strictly for pod replacement (Kubernetes recreates a StatefulSet ordinal only
 * after the previous pod has fully terminated), but is weaker for an in-process
 * worker restart, which a working slot newly brings under this rule. The worker
 * manager's `stopInternal` escalates shutdown RPC → SIGTERM → SIGKILL and, if
 * the child is still unreaped after the SIGKILL wait, logs and returns
 * `stopped` anyway; `restart()` then forks immediately, so the new child's
 * sweep can match a fence the old child still holds. That is within this
 * design's accepted posture — stealing from a possibly-live owner is bounded by
 * the `firing_token` generation check to one failed delivery plus an
 * Alertmanager retry — but the pod-lifecycle sentence alone does not justify
 * it, so it is stated rather than implied.
 *
 * `HOSTNAME` alone is not enough to find it, and in production it never was.
 * The plugin host forks this worker as a child whose env does NOT carry
 * `HOSTNAME` — measured 2026-09-23 on `paperclip-0`, where the parent server
 * process has `HOSTNAME=paperclip-0` and the alertmanager plugin child has no
 * `HOSTNAME` entry in `/proc/<pid>/environ` at all. So the fallback below was
 * the *only* path ever taken, and it mints a fresh value per process: every
 * held fence in the live table read `unknown-slot:<uuid>`, which by
 * construction equals no other process's slot. Both identity predicates
 * (`beginAggregateFiring`'s steal and `reconcileAbandonedAggregateFences`)
 * require `owner_slot = <mine>`, so neither could ever match and the
 * restart-safety fix was inert from the day it shipped. The only drain that
 * ever fired was the elapsed-time abandonment backstop.
 *
 * `os.hostname()` reads the UTS namespace instead of the env, so — absent
 * `hostNetwork: true` — it returns the pod name in the child regardless of what
 * the host forwards. That is the stable, per-host value this design always
 * wanted. Under `hostNetwork` the pod shares the node's UTS namespace, so this
 * returns the *node* name and every plugin host on that node would share one
 * slot; the chart does not set it today, and this comment is the thing to
 * re-read if that changes.
 *
 * Still falls back to a per-process value when no hostname resolves, which is
 * fail-safe: an unidentifiable slot matches no stored slot, so it steals
 * nothing. Any `localhost*` name is treated as unidentifiable for the opposite
 * reason — it is a generic name two unrelated hosts can share (`localhost`,
 * `localhost.localdomain`, `localhost6`), and a wrongly *shared* slot would let
 * them steal each other's live fences. The guard runs on both sources and on a
 * lower-cased value, because the hazard is the *value* being shareable, not
 * where it came from: `HOSTNAME` is overridable per plugin via the worker
 * manager's `options.env`. Lower-casing is safe because `owner_slot` is only
 * ever written from, and compared against, this same function's output.
 *
 * Over-rejecting is the cheap direction: a real host named `localhost-1` merely
 * loses restart-safety and falls back to the status quo, while under-rejecting
 * costs mutual fence theft between unrelated hosts.
 */
export function resolveWorkerSlot(
  fallbackId: string,
  env: NodeJS.ProcessEnv = process.env,
  readOsHostname: () => string = osHostname,
): string {
  let candidate = env.HOSTNAME?.trim() ?? "";
  if (!candidate) {
    try {
      candidate = readOsHostname().trim();
    } catch {
      candidate = "";
    }
  }
  candidate = candidate.toLowerCase();
  if (candidate && !candidate.startsWith("localhost")) return candidate;
  return `unknown-slot:${fallbackId}`;
}

const WORKER_SLOT = resolveWorkerSlot(WORKER_INSTANCE_ID);

/** Test seam: the identity this process claims fences under. */
export function workerFenceIdentity(): { instanceId: string; slot: string } {
  return { instanceId: WORKER_INSTANCE_ID, slot: WORKER_SLOT };
}

type IssueReference = {
  id: string;
  status?: string | null;
  priority?: PaperclipPriority;
  parkedUntil?: Date | string | null;
  assigneeUserId?: string | null;
  assigneeAgentId?: string | null;
  /**
   * PEN-6218: the body already on the row. Carried so a description write can
   * keep the notes half (see `composeDescription`) without a second read — the
   * host returns it on every `issues.list`/`issues.get` row.
   *
   * ⚠ PEN-6796: it is RETURNED on both and COMPLETE on only one. `issues.list`
   * clips it to the first 1200 code points; `issues.get` returns the stored
   * column. The sentence above was true about PRESENCE and was read as a claim
   * about COMPLETENESS, which is how a list row reached `composeDescription`
   * and destroyed 9,709 bytes of notes on PEN-5068. Anything that composes
   * onto this must come from `findActiveAggregateIssue` (which hydrates) or
   * from `issues.get` directly.
   */
  description?: string | null;
  /**
   * PEN-4450's out-of-band tell, forwarded by the host on list rows: `true`
   * means `description` above is a PREFIX. `composeDescription` refuses such a
   * body rather than reading the missing marker as "no notes".
   */
  descriptionTruncated?: boolean | null;
};

type AggregateMemberResolution = {
  disposition:
    | "no-membership"
    | "has-unresolved-siblings"
    | "last-member-resolved"
    | "finalization-pending";
  issueId: string;
  resolutionToken?: string;
  /**
   * Why finalization was refused (PEN-4405). Present only on
   * `finalization-pending`, and carried out to `handleResolved` so the delivery
   * error can name the phase that actually blocked instead of asserting one.
   */
  blockingPhase?: string | null;
  heldMs?: number | null;
  memberReattached?: boolean;
};

/**
 * Outcome of claiming the firing fence. On refusal it carries the phase that
 * held the fence so the delivery error can name it, because that phase decides
 * the operator's next move: `firing` and `cancelling` are both owners that a
 * new claim will not displace while they may still be live.
 *
 * Since BLO-31036 a refusal no longer implies a permanent wedge — a fence whose
 * owner has provably died is released by the next worker in that slot, either
 * by the startup sweep or by the next firing claim. A refusal that *persists*
 * therefore means the owner is live, or holds the fence from another slot.
 */
type AggregateFiringClaim =
  | { ok: true; token: string }
  | { ok: false; blockingPhase: string | null; heldMs?: number | null };

function q(ns: string, table: string): string {
  return `${ns}.${table}`;
}

/**
 * The host's list cap, duplicated as a FALLBACK ONLY (PEN-4450 /
 * `ISSUE_LIST_DESCRIPTION_MAX_CHARS`).
 *
 * `descriptionTruncated` is the primary signal and the only one that is
 * authoritative; this exists so a host that stops sending it cannot silently
 * restore PEN-6796. It degrades safely in both directions: a cap RAISED
 * server-side makes this over-trigger, costing a redundant `issues.get`, and a
 * cap LOWERED makes it under-trigger, which the boolean still covers.
 */
const HOST_LIST_DESCRIPTION_CAP = 1200;

/**
 * A row whose `description` is the whole stored column, re-reading it when the
 * caller was handed the list projection (PEN-6796).
 *
 * On a failed re-read the body is dropped and the flag is KEPT, so the row
 * still answers "does an active aggregate issue exist?" — which is all
 * `coverage.ts` asks — while any attempt to compose onto it raises
 * `TruncatedBodyError` instead of quietly publishing a body with no notes.
 * Dropping the body without keeping the flag would be the original defect.
 */
async function withCompleteDescription(
  ctx: PluginContext,
  companyId: string,
  issue: IssueReference,
): Promise<IssueReference> {
  const truncated =
    issue.descriptionTruncated === true ||
    // Only reached when the host sends no flag; see the constant above.
    (issue.descriptionTruncated == null &&
      typeof issue.description === "string" &&
      Array.from(issue.description).length >= HOST_LIST_DESCRIPTION_CAP);
  if (!truncated) return issue;
  try {
    const whole = (await ctx.issues.get(issue.id, companyId)) as IssueReference | null;
    if (whole && typeof whole.description === "string") {
      return { ...issue, description: whole.description, descriptionTruncated: false };
    }
  } catch (err) {
    ctx.logger.warn(
        `paperclip-plugin-alertmanager: could not re-read the full body of issue ${issue.id}; ` +
          `the aggregate attach or rebind is deferred this sync so the notes below the marker survive: ${String(err)}`,
    );
  }
  return { ...issue, description: undefined, descriptionTruncated: true };
}

export async function findActiveAggregateIssue(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
): Promise<IssueReference | null> {
  const activeStatuses = [
    "backlog",
    "todo",
    "in_progress",
    "in_review",
    "blocked",
  ] as const;
  for (const status of activeStatuses) {
    const [issue] = await ctx.issues.list({
      companyId,
      originKind: ORIGIN_KIND,
      originFingerprint: aggregateKey,
      status,
      limit: 1,
    });
    // PEN-6796: hydrated HERE rather than at each call site. Five of this
    // function's six callers feed the row straight into `composeDescription`,
    // so the invariant belongs to the lookup — a sixth caller added later
    // inherits it instead of having to know about the cap.
    if (issue) return await withCompleteDescription(ctx, companyId, issue as IssueReference);
  }
  return null;
}

async function tryClaimAggregateCreation(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
): Promise<string | null> {
  const ns = ctx.db.namespace;
  await ctx.db.execute(
    `DELETE FROM ${q(ns, AGGREGATE_CREATION_CLAIMS_TABLE)}
     WHERE company_id = $1
       AND aggregate_key = $2
       AND claimed_at < now() - interval '5 minutes'`,
    [companyId, aggregateKey],
  );
  const claimToken = randomUUID();
  const result = await ctx.db.execute(
    `INSERT INTO ${q(ns, AGGREGATE_CREATION_CLAIMS_TABLE)}
       (company_id, aggregate_key, claim_token)
     VALUES ($1, $2, $3)
     ON CONFLICT (company_id, aggregate_key) DO NOTHING`,
    [companyId, aggregateKey, claimToken],
  );
  return result.rowCount > 0 ? claimToken : null;
}

async function releaseAggregateCreationClaim(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
  claimToken: string,
): Promise<void> {
  const ns = ctx.db.namespace;
  await ctx.db.execute(
    `DELETE FROM ${q(ns, AGGREGATE_CREATION_CLAIMS_TABLE)}
     WHERE company_id = $1 AND aggregate_key = $2 AND claim_token = $3`,
    [companyId, aggregateKey, claimToken],
  );
}

/**
 * Raised when this delivery no longer holds the firing generation it claimed.
 *
 * Distinct from a generic failure because the re-fire path tolerates issue
 * RPC errors (it records that the decision was not applied and carries on).
 * Losing the generation is not a tolerable re-sync failure — it means another
 * owner has taken the aggregate — so it must escape that catch, not be logged
 * and swallowed.
 */
export class AggregateGenerationLostError extends Error {
  constructor(aggregateKey: string) {
    super(
      `Alertmanager aggregate ${aggregateKey} was reclaimed by another owner ` +
        `while this firing delivery was in flight; abandoning before mutating ` +
        `the tracked issue. Failing the delivery so Alertmanager retries ` +
        `against the owner that now holds the fence.`,
    );
    this.name = "AggregateGenerationLostError";
  }
}

/**
 * The same generation, expressed so the *host* can enforce it.
 *
 * `assertFiringGeneration` below can only prove ownership at the moment it
 * runs. Passing this alongside a mutating `issues.*` call moves the check into
 * the transaction that performs the mutation, where it is held under a share
 * lock until commit — so a steal can no longer land between "still mine?" and
 * the write. That is the difference between a barrier and a fence, and it is
 * why the barrier is now only a fast path (BLO-31049).
 */
function firingFence(
  companyId: string,
  aggregateKey: string,
  firingToken: string,
): PluginFencingPrecondition {
  return {
    table: AGGREGATE_LIFECYCLE_FENCES_TABLE,
    match: {
      company_id: companyId,
      aggregate_key: aggregateKey,
      phase: "firing",
      firing_token: firingToken,
    },
  };
}

/**
 * Throw unless this delivery still holds the firing fence under `firingToken`.
 *
 * `upsertAggregateMember` gates the member row on the generation atomically,
 * but the aggregate's other side effects are host RPCs — `issues.update`,
 * `issues.create`, `issues.createComment` — which cannot join a transaction in
 * this plugin's database. Without a check in front of them, a displaced
 * predecessor ran the *whole* re-fire path (reopening a cancelled issue,
 * rewriting its description, creating an orphan issue) and only lost the race
 * at the member write, several RPCs later. The damage was already done.
 *
 * So this is a barrier, not a lock: it converts "always mutates, then fails"
 * into "is rejected before mutating". A predecessor already displaced when it
 * reaches the barrier cannot touch the issue at all.
 *
 * It is now a *fast path* rather than the authoritative check. Every mutating
 * `issues.*` call below also carries `firingFence(...)`, which the host checks
 * under a share lock inside the mutation's own transaction (BLO-31049). That is
 * what closes the window this barrier alone could not: a steal committing
 * between here and an RPC already in flight is caught server-side, because the
 * steal cannot commit while the mutation holds the lock.
 *
 * Kept rather than deleted because it is strictly cheaper — one local SELECT
 * rejects a long-displaced predecessor before it makes any RPC at all, instead
 * of letting it round-trip to the host to be refused there.
 *
 * Deliberately a SELECT: it must not touch `updated_at`. That column is what
 * the wedged-fence detector ages off (`phase in ('firing','cancelling') and
 * updated_at < now() - interval '15 minutes'`), so a guard that bumped it
 * would hide from monitoring exactly the fences this ticket exists to surface.
 */
async function assertFiringGeneration(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
  firingToken: string,
): Promise<void> {
  const rows = await ctx.db.query(
    `SELECT 1 FROM ${q(ctx.db.namespace, AGGREGATE_LIFECYCLE_FENCES_TABLE)}
      WHERE company_id = $1
        AND aggregate_key = $2
        AND phase = 'firing'
        AND firing_token = $3`,
    [companyId, aggregateKey, firingToken],
  );
  if (rows.length === 0) throw new AggregateGenerationLostError(aggregateKey);
}

/**
 * Attach a member to the aggregate, but only while the caller still holds the
 * firing fence under `firingToken`.
 *
 * This guard is what makes the ownership steal in `beginAggregateFiring` safe
 * *without* relying on the predecessor being dead. `firing_token` is a fresh
 * UUID minted on every claim and replaced on every steal, so it is already a
 * per-claim generation in the fencing-token sense: a process that has been
 * displaced — by a steal, by the startup sweep, or by its own `finally` — can
 * no longer satisfy this predicate, and therefore cannot attach a member behind
 * a newer owner's back.
 *
 * That matters because same-slot/different-instance is strong evidence of
 * death, not proof of it: Kubernetes' at-most-one guarantee for a StatefulSet
 * ordinal is suspended by force deletion, and by `podManagementPolicy:
 * Parallel`. Rather than rest the fence's safety on that assumption holding,
 * the mutation the fence exists to protect is gated on the generation directly.
 * An overlapping predecessor loses the race deterministically instead of
 * silently attaching a live member to an aggregate a resolver has begun to
 * cancel — the race the design comment in `beginAggregateFiring` refuses to
 * reopen.
 *
 * The guard and the write are one statement, so they are evaluated against a
 * single committed snapshot: a concurrent steal either commits first (this
 * write is refused) or after (this write already landed, and the steal's new
 * owner sees it). There is no check-then-act window between them.
 *
 * Refusal throws rather than returning silently: the delivery must fail so
 * Alertmanager retries against whichever owner now holds the fence.
 */
async function upsertAggregateMember(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
  issueId: string,
  fingerprint: string,
  firingToken: string,
  alert: AlertmanagerAlert,
): Promise<void> {
  const ns = ctx.db.namespace;
  // `created_at` and `first_seen_starts_at` restart when a member that resolved
  // with one row now fires onto a DIFFERENT row: it is that row's newest
  // joiner, not its founder. Kept, its old `created_at` would sort it first and
  // its old anchor would drag the new row's **Started** back into a finished
  // episode. `rejoinsLiveRow` in `describeAggregate` mirrors this, keyed on the
  // same destination `issue_id` its caller passes in.
  const result = await ctx.db.execute(
    `INSERT INTO ${q(ns, AGGREGATE_MEMBERS_TABLE)}
       (company_id, aggregate_key, fingerprint, issue_id, alert_snapshot,
        first_seen_starts_at)
     SELECT $1, $2, $3, $4, $6::jsonb, $7
     WHERE EXISTS (
       SELECT 1 FROM ${q(ns, AGGREGATE_LIFECYCLE_FENCES_TABLE)}
        WHERE company_id = $1
          AND aggregate_key = $2
          AND phase = 'firing'
          AND firing_token = $5
     )
     ON CONFLICT (company_id, aggregate_key, fingerprint)
     DO UPDATE SET
       issue_id = EXCLUDED.issue_id,
       resolved_at = NULL,
       alert_snapshot = EXCLUDED.alert_snapshot,
       created_at = CASE
         WHEN ${AGGREGATE_MEMBERS_TABLE}.resolved_at IS NOT NULL
          AND ${AGGREGATE_MEMBERS_TABLE}.issue_id <> EXCLUDED.issue_id
         THEN now()
         ELSE ${AGGREGATE_MEMBERS_TABLE}.created_at
       END,
       first_seen_starts_at = CASE
         WHEN ${AGGREGATE_MEMBERS_TABLE}.resolved_at IS NOT NULL
          AND ${AGGREGATE_MEMBERS_TABLE}.issue_id <> EXCLUDED.issue_id
         THEN EXCLUDED.first_seen_starts_at
         ELSE COALESCE(
           ${AGGREGATE_MEMBERS_TABLE}.first_seen_starts_at,
           EXCLUDED.first_seen_starts_at
         )
       END,
       updated_at = now()`,
    [
      companyId,
      aggregateKey,
      fingerprint,
      issueId,
      firingToken,
      // BLO-42850: the subject this member renders as. Refreshed on every
      // re-fire so drill-in time ranges and a changed summary stay current.
      JSON.stringify(memberSnapshot(alert)),
      // Write-once per row, via the COALESCE above rather than by omission: a
      // value already present is never rewritten while the member stays on the
      // same row (the CASE restarts it only on a move to a DIFFERENT row) —
      // which IS the non-decreasing **Started** guarantee, since the row's
      // anchor is the oldest-joined member's value — while a member row written before migration 006
      // carries NULL and would otherwise stay anchorless forever. Omitting the
      // column entirely from DO UPDATE looks more immutable and is strictly
      // worse: every aggregate that predates the migration would fall back to
      // the current firing's `startsAt` on every delivery, i.e. keep the exact
      // defect this change removes. See migration 006.
      alert.startsAt,
    ],
  );
  if (result.rowCount === 0) {
    throw new Error(
      `Alertmanager aggregate ${aggregateKey} was reclaimed by another owner ` +
        `while this firing delivery was in flight; refusing to attach member ` +
        `${fingerprint} behind the current fence holder. Failing the delivery so ` +
        `Alertmanager retries against the owner that now holds the fence.`,
    );
  }
}

/**
 * The slice of an alert an aggregate row needs to render that member.
 *
 * Deliberately not the whole alert: `endsAt` is meaningless on a firing member
 * and `status` is implied by `resolved_at`, while `labels`/`annotations` are
 * unbounded operator-authored maps already stored on the issue body. Keeping
 * the shape explicit means a new AM field cannot silently widen what this table
 * retains.
 */
function memberSnapshot(alert: AlertmanagerAlert): Record<string, unknown> {
  return {
    labels: alert.labels,
    annotations: alert.annotations,
    startsAt: alert.startsAt,
    ...(alert.generatorURL ? { generatorURL: alert.generatorURL } : {}),
  };
}

/**
 * BLO-42850 — render an aggregate row's description from its members.
 *
 * `alert`, when given, is the firing being delivered right now. It is merged in
 * rather than re-read because the firing path builds the body *before*
 * `upsertAggregateMember` writes the row, and reordering those would move an
 * issue RPC inside the window the firing fence's barrier deliberately keeps
 * free of them. Pass `null` from the resolve path, where the member's
 * `resolved_at` is already set and the body must name a survivor.
 *
 * Scoped by `aggregate_key` and not by `issue_id`: every active member of an
 * aggregate belongs on the aggregate's row whichever issue it currently points
 * at, which also makes one computed body correct across a rebind.
 *
 * `destinationIssueId` is the row this body is written to, or null when it is
 * about to be created. That row is live by definition — it is open and being
 * written — even when every member on it has resolved (`autoCloseOnResolve`
 * off, or a resolve-cancel withheld for a run). Liveness read only from member
 * `resolved_at` calls such a row dead, so a joiner's first render anchored on
 * itself and its next heartbeat on the row's founder: **Started** moved back.
 *
 * Tolerant by construction — a failed read returns `fallback` (or leaves the
 * body alone) and logs. The description is triage context, not a correctness
 * invariant, and failing a delivery over it would trade a stale body for a
 * retry loop. That matches how the firing path already treats a failed
 * description refresh.
 */
async function describeAggregate(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
  destinationIssueId: string | null,
  alert: AlertmanagerAlert | null,
  fallback: string | null = null,
): Promise<string | null> {
  const ns = ctx.db.namespace;
  try {
    const rows = await ctx.db.query<{
      fingerprint: string;
      issue_id: string;
      alert_snapshot: Record<string, unknown> | string | null;
      first_seen_starts_at: string | null;
      resolved_at: string | null;
    }>(
      `SELECT fingerprint, issue_id, alert_snapshot, first_seen_starts_at, resolved_at
       FROM ${q(ns, AGGREGATE_MEMBERS_TABLE)}
       WHERE company_id = $1 AND aggregate_key = $2
       ORDER BY created_at ASC, fingerprint ASC`,
      [companyId, aggregateKey],
    );
    // Rows that are live right now: those with at least one active member, and
    // the row being written.
    const liveIssueIds = new Set(
      rows.filter((row) => row.resolved_at === null).map((row) => row.issue_id),
    );
    if (destinationIssueId !== null) liveIssueIds.add(destinationIssueId);
    // The firing in hand's own row, if it has fired before. A resolved member
    // coming back while a DIFFERENT row is live joins that row as its newest
    // member (`upsertAggregateMember` restarts its join order and anchor on the
    // same predicate); otherwise it resumes its own row, in place.
    const own = alert
      ? rows.find((row) => row.fingerprint === alert.fingerprint)
      : undefined;
    const rejoinsLiveRow =
      own !== undefined &&
      own.resolved_at !== null &&
      liveIssueIds.size > 0 &&
      !liveIssueIds.has(own.issue_id);
    if (own && !rejoinsLiveRow) liveIssueIds.add(own.issue_id);

    // **Started** is the oldest-joined member OF A LIVE ROW: active, or
    // resolved while its row stayed live — so the anchor does not jump forward
    // when the founding member clears. A member that resolved with an earlier,
    // finished row belongs to that episode and must not date a new one; nothing
    // deletes member rows, so without this a freshly filed row would render an
    // old incident's start.
    const anchorRow = rows.find((row) => liveIssueIds.has(row.issue_id));
    const anchor = anchorRow?.first_seen_starts_at ?? alert?.startsAt ?? null;

    const members: AggregateMemberSubject[] = [];
    for (const row of rows) {
      if (alert && row === own) {
        // In place, at its join position: the firing in hand shadows its stored
        // snapshot without reordering the row. Skip-and-append made a re-firing
        // founder trail its siblings, so the representative stopped being
        // `originId` on every other heartbeat.
        if (!rejoinsLiveRow) members.push({ fingerprint: alert.fingerprint, alert });
        continue;
      }
      if (row.resolved_at !== null) continue;
      members.push({
        fingerprint: row.fingerprint,
        alert: parseMemberSnapshot(row.fingerprint, row.alert_snapshot),
      });
    }
    // Only a genuine newcomer — or a member rejoining a different live row — is
    // appended: it is the newest joiner.
    if (alert && (own === undefined || rejoinsLiveRow)) {
      members.push({ fingerprint: alert.fingerprint, alert });
    }

    return buildAggregateIssueDescription(members, anchor) ?? fallback;
  } catch (err) {
    ctx.logger.warn(
      `paperclip-plugin-alertmanager: could not read aggregate members for ${aggregateKey}; leaving the description as it is: ${String(err)}`,
    );
    return fallback;
  }
}

/**
 * Rehydrate a stored snapshot into the alert shape the renderer wants.
 *
 * Returns null for a member written before migration 006, and for a row whose
 * JSON cannot carry a subject. Null is rendered as a fingerprint-only line, not
 * dropped: it is a genuinely firing member, and hiding it would reintroduce the
 * invisibility this change removes.
 */
export function parseMemberSnapshot(
  fingerprint: string,
  raw: Record<string, unknown> | string | null,
): AlertmanagerAlert | null {
  if (raw === null || raw === undefined) return null;
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof value !== "object" || value === null) return null;
  const snapshot = value as Partial<AlertmanagerAlert>;
  if (typeof snapshot.labels !== "object" || snapshot.labels === null) return null;
  return {
    status: "firing",
    labels: snapshot.labels,
    annotations:
      typeof snapshot.annotations === "object" && snapshot.annotations !== null
        ? snapshot.annotations
        : {},
    startsAt: typeof snapshot.startsAt === "string" ? snapshot.startsAt : "",
    endsAt: "",
    ...(typeof snapshot.generatorURL === "string"
      ? { generatorURL: snapshot.generatorURL }
      : {}),
    fingerprint,
  };
}

/**
 * How long a `firing`/`cancelling` fence may be held before the next claim for
 * that aggregate reclaims it regardless of who owns it (BLO-32113).
 *
 * This is a backstop against an unreclaimable fence, not a lease: nothing
 * renews it, and the identity rules in `beginAggregateFiring` are tried first
 * and handle every ordinary case. It exists because identity-based reclaim has
 * one blind spot it cannot close by construction — a fence leaked by a process
 * that is still running — and in that state no automatic path can ever recover
 * the aggregate.
 *
 * 15 minutes is not a new number: it is the horizon this file already calls
 * wedged (see `assertFiringGeneration`, which is a SELECT specifically so it
 * cannot bump `updated_at` and hide a fence from the
 * `updated_at < now() - interval '15 minutes'` detector). A legitimate hold
 * covers one delivery's issue RPCs and clears in the sub-second range; the
 * contention wait budget above is 3s. So this is ~300x the wait budget and
 * orders of magnitude beyond any healthy hold — a delivery still holding at 15
 * minutes is pathological whether or not its process is alive.
 */
export const AGGREGATE_FENCE_ABANDONED_BACKSTOP_MS = 15 * 60_000;

/**
 * Firing claims the aggregate fence before it mutates member state or touches
 * the issue. A resolver may only begin finalization while the fence is active;
 * once it is cancelling, a new firing fails its delivery and retries after the
 * terminal transition instead of attaching a live member to a cancelled issue.
 */
async function beginAggregateFiring(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
): Promise<AggregateFiringClaim> {
  const ns = ctx.db.namespace;
  const token = randomUUID();
  const fences = q(ns, AGGREGATE_LIFECYCLE_FENCES_TABLE);
  // This is intentionally a fence rather than a lease. A delayed worker can
  // resume after an arbitrary timeout, so stealing `firing` or `cancelling`
  // on the strength of *elapsed time* would allow it to attach a member after a
  // newer resolver has started the terminal transition. That race stays closed:
  // nothing below releases a fence because it is old.
  //
  // What is admitted (BLO-31036) is a fence held by a different process in this
  // same slot. A slot's previous occupant has ordinarily been replaced, because
  // a StatefulSet recreates an ordinal only after the prior pod terminated — but
  // that is strong evidence of death, NOT proof of it. Kubernetes suspends the
  // at-most-one guarantee under force deletion (`--grace-period=0`) and under
  // `podManagementPolicy: Parallel`, and a partitioned node can leave an old
  // process running and able to do work while its replacement starts.
  //
  // So the steal is deliberately NOT load-bearing for safety. `firing_token` is
  // a fresh UUID per claim, replaced on every steal, i.e. a generation in the
  // fencing-token sense — and `upsertAggregateMember` and `finishAggregateFiring`
  // both gate on it. An overlapping predecessor that loses this race can no
  // longer attach a member or complete its delivery; its write is refused and
  // the delivery fails loudly for Alertmanager to retry. Correctness therefore
  // rests on the generation check at the mutation site, and this predicate only
  // decides who is allowed to *proceed*, not whose writes count.
  //
  // A live sibling delivery in *this* process shares WORKER_INSTANCE_ID and is
  // therefore excluded, as is any owner in another slot.
  //
  // Those two exclusions are also the identity steal's blind spot, and BLO-32113
  // measured it in production: a fence leaked by a process that is still alive
  // — same instance id, or an owner in a slot that never restarts — matched
  // NEITHER this steal NOR `reconcileAbandonedAggregateFences`, because both
  // required `owner_instance_id IS DISTINCT FROM` the running process. It was
  // then unreclaimable by any automatic path, and the only drain was the
  // board-user recovery route. Four aggregates sat that way while every delivery
  // for them 502'd (`ArgoAppOutOfSyncTooLong`,
  // `HeartbeatRunQueueAgentOldestQueuedHigh`, `BlockcastdImageDriftDetected`,
  // `LLMProxyProviderAuthenticationFailed`: 25 distinct fingerprints retried
  // ~50x each, none ever succeeding).
  //
  // The third disjunct is the backstop for that, and it closes the half that
  // matters most: an aggregate that keeps firing recovers on its very next
  // delivery, with no restart and no human. It cannot close the other half on
  // its own, because it only ever runs *on a delivery* — an aggregate whose
  // alert has stopped firing delivers nothing. `reconcileAbandonedAggregateFences`
  // carries the same age clause for exactly that case; between them no fence
  // stays held, but the two cover different triggers and neither is redundant.
  //
  // It is NOT a lease, and it does
  // not weaken the rule above it: identity remains the ordinary reclaim path and
  // is tried first. This only admits a fence whose hold has already exceeded
  // AGGREGATE_FENCE_ABANDONED_BACKSTOP_MS — a duration this file already treats
  // as pathological, since `assertFiringGeneration` is deliberately a SELECT so
  // that it cannot bump `updated_at` and hide a fence from the wedged-fence
  // detector's `updated_at < now() - interval '15 minutes'`. That detector
  // defines the condition; nothing acted on it. This is the actor.
  //
  // Stealing from a possibly-live owner is already this design's accepted
  // posture, not a new one: the comment above admits same-slot/different-instance
  // on "strong evidence of death, NOT proof of it", and rests correctness on the
  // generation instead. A backstop steal is safe by exactly that argument. A
  // holder that resumes after losing the race cannot attach a member
  // (`upsertAggregateMember`), cannot complete (`finishAggregateFiring`), and
  // cannot mutate the issue (the `firingFence(...)` share lock, BLO-31049); it
  // fails loudly and Alertmanager retries. So an over-eager backstop costs one
  // retry, while the current behaviour costs every alert in the aggregate
  // indefinitely.
  const result = await ctx.db.execute(
    `INSERT INTO ${fences}
       (company_id, aggregate_key, phase, firing_token, owner_instance_id, owner_slot)
     VALUES ($1, $2, 'firing', $3, $4, $5)
     ON CONFLICT (company_id, aggregate_key) DO UPDATE
     SET phase = 'firing',
         firing_token = EXCLUDED.firing_token,
         resolution_token = NULL,
         owner_instance_id = EXCLUDED.owner_instance_id,
         owner_slot = EXCLUDED.owner_slot,
         updated_at = now()
     WHERE ${fences}.phase IN ('active', 'finalizing')
        OR (
          ${fences}.phase IN ('firing', 'cancelling')
          AND ${fences}.owner_slot = $5
          AND ${fences}.owner_instance_id IS DISTINCT FROM $4
        )
        OR (
          ${fences}.phase IN ('firing', 'cancelling')
          AND ${fences}.updated_at
              < now() - ($6::bigint * interval '1 millisecond')
        )`,
    [
      companyId,
      aggregateKey,
      token,
      WORKER_INSTANCE_ID,
      WORKER_SLOT,
      AGGREGATE_FENCE_ABANDONED_BACKSTOP_MS,
    ],
  );
  if (result.rowCount > 0) return { ok: true, token };
  // Read back the phase that actually refused the claim. The upsert admits
  // 'active' and 'finalizing', so the blocker is necessarily 'firing' or
  // 'cancelling' — an interrupted owner, not a live finalization. Naming it is
  // what makes the wedge diagnosable from the delivery error alone; reporting a
  // fixed phase here sent a six-day production investigation (PEN-2581) after
  // `finalizing`, which is the one phase that cannot produce this failure.
  const rows = await ctx.db.query<{ phase: string; held_ms: number | string | null }>(
    `SELECT phase,
            EXTRACT(EPOCH FROM (now() - updated_at)) * 1000 AS held_ms
       FROM ${fences}
      WHERE company_id = $1
        AND aggregate_key = $2`,
    [companyId, aggregateKey],
  );
  const heldMsRaw = rows[0]?.held_ms;
  const heldMs = heldMsRaw === null || heldMsRaw === undefined
    ? null
    : Math.round(Number(heldMsRaw));
  return {
    ok: false,
    blockingPhase: rows[0]?.phase ?? null,
    heldMs: heldMs !== null && Number.isFinite(heldMs) ? heldMs : null,
  };
}

/**
 * How long a firing delivery waits for a live sibling to release the aggregate
 * fence before giving up and failing the delivery (PEN-3013).
 *
 * The fence is keyed on the *creation identity*
 * (`alert-aggregate:v1:[alertname, dedupe-domain]`), so by design every alert
 * sharing an alertname contends for one fence — that convergence is the whole
 * point of the aggregate, and widening the key here would change which alerts
 * share an issue, not merely who waits. So contention is expected, routine, and
 * scales with the number of distinct firing instances per alertname; it is not
 * a fault. Treating it as one is what produced the measured failure mode:
 * unrelated objects under a shared alertname each returned 502, and
 * Alertmanager's retry then collided with the delivery still holding the fence,
 * sustaining the episode until the fan-out settled.
 *
 * The fence is only ever held for one delivery's issue RPCs, so the holder
 * clears in the sub-second range and waiting nearly always beats failing. The
 * budget is wall-clock and deliberately modest, because it is also paid on the
 * path it cannot help: against a genuinely wedged fence a delivery now occupies
 * a request slot for the full budget before failing, and Alertmanager keeps
 * retrying throughout. That cost is per aggregate key per delivery, not per
 * alert — see {@link AggregateFenceWedgedMemo}, without which it would scale
 * with batch size. It does not need to cover the worst-case fan-out — only to
 * collapse the common case. A delivery that loses the race anyway still
 * throws exactly as it did before, so it is retried, not lost; the
 * transient/permanent taxonomy is untouched.
 *
 * Delays are jittered because the alerts that contend here re-fire *together*
 * after a worker restart. Retrying on a fixed schedule would re-collide the same
 * set in lockstep on every attempt, converting one queue into repeated
 * thundering herds.
 */
const AGGREGATE_FENCE_WAIT_BUDGET_MS = 3_000;
const AGGREGATE_FENCE_WAIT_INITIAL_DELAY_MS = 25;
const AGGREGATE_FENCE_WAIT_MAX_DELAY_MS = 500;

export type AggregateFenceWaitPolicy = {
  budgetMs: number;
  initialDelayMs: number;
  maxDelayMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  random: () => number;
};

const DEFAULT_AGGREGATE_FENCE_WAIT: AggregateFenceWaitPolicy = {
  budgetMs: AGGREGATE_FENCE_WAIT_BUDGET_MS,
  initialDelayMs: AGGREGATE_FENCE_WAIT_INITIAL_DELAY_MS,
  maxDelayMs: AGGREGATE_FENCE_WAIT_MAX_DELAY_MS,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  random: () => Math.random(),
};

/**
 * Aggregate keys this delivery has already spent a full wait budget on without
 * winning the claim. Scoped to one webhook delivery, like {@link CompanyRosterMemo}
 * and for the same reason: a storm is the case that matters.
 *
 * The budget is per *call*, so without this a batch of N alerts costs N budgets
 * against a fence nothing in this delivery can clear — and that lands on
 * precisely the wrong population when one batch is exactly the set that maps to
 * one fence. A 10-alert `CronJobSuccessStale` batch would hold a request slot
 * for ~30s where it previously failed in milliseconds, worst under the restart
 * fan-out this change exists to fix.
 *
 * "One batch, one fence" is a property of the SENDER's grouping, not of this
 * plugin, and this plugin cannot enforce it. The aggregate key is
 * `[alertname, dedupe-domain]` ({@link aggregateKeyForAlert}), so the two line
 * up only while Alertmanager's `group_by` for the receiver is `[alertname]`.
 * An earlier revision of this comment asserted that as a fact about
 * Alertmanager; it was a fact about one config, and that config had already
 * changed. By late August 2026 the Blockcast tree grouped by
 * `[alertname, namespace]`, so one alertname firing in N namespaces arrived as
 * N concurrent deliveries racing one fence — ~115 responses in a 6h window
 * failed this way (BLO-41683), which is the shape this memo is powerless
 * against: the loser cannot wait its way to the claim, because the holder is a
 * sibling delivery, not an earlier alert in its own batch.
 *
 * The sender-side fix is pending, not in force: Blockcast/onprem-k8s#5110
 * sets `group_by: [alertname]` on the catch-all `receiver: paperclip` leg and
 * on the `paperclip-penstock` tenant route in
 * `monitoring/alertmanager-configmap.yaml`, and pins both in
 * `scripts/check-alertmanager-routes.sh`. Until that merges, the catch-all leg
 * sets no `group_by` of its own and inherits the root `[alertname, namespace]`,
 * so this memo is not sufficient. The root route keeps `namespace` after #5110
 * too (slack-relay and dead-mans-snitch want it), so the thing to check is the
 * leg's own `group_by`, never the root's. The other `receiver: paperclip` legs
 * (AlertmanagerSlackRelay*, LLMProxyProvider*) keep root grouping on purpose:
 * each carries at most one `namespace` value, so they open one group per
 * alertname and race no fence. Even after it lands, treat it as an assumption
 * that can lapse without anything here changing: when it does, this memo stays
 * correct but stops being sufficient, and the residual is the delivery's own
 * disposition for a lost fence (BLO-38643).
 *
 * Alerts 2..N gain nothing by waiting: the first already established that this
 * key is not becoming claimable on this delivery's timescale, and none of them
 * can release it. So they get one attempt and no wait — cheaper, and more
 * honest about the information available.
 */
type AggregateFenceWedgedMemo = Set<string>;

/**
 * Process-local fair handoff for the aggregate fence (PEN-3013).
 *
 * Every refusal this fence produces in production is a delivery in THIS process
 * losing to a sibling delivery in THIS process — that is a property of the
 * claim predicate, not an observation that could drift. `beginAggregateFiring`
 * admits a holder in the same slot with a *different* `owner_instance_id`
 * (BLO-31036) and a holder past the abandonment backstop, so the only holder it
 * can still refuse for is one sharing `WORKER_INSTANCE_ID` — i.e. a concurrent
 * delivery interleaved into the same worker child, which is exactly what the
 * RPC layer produces. Measured 2026-09-30 over 24h on `paperclip-0`: 902
 * refusals, all of them phase `firing`, none `cancelling`, single pod.
 *
 * So the fence is being used as a mutex between coroutines of one process, and
 * the waiter had no way to learn that the holder had finished. It polled with
 * exponential full jitter, which is the right shape against an *unknown* remote
 * holder but is unfair against a local one: a delivery that has already waited
 * competes on equal terms with a fresh arrival every round. Measured over the
 * same window, 36% of refusals reported a holder age *below* the 3s budget the
 * waiter had already spent — lost races against a briskly rotating fence, not a
 * stuck one. Raising the budget lengthens that starvation window; it does not
 * end it.
 *
 * This registry closes the loop: a release performed by this process wakes one
 * waiter directly, so the handoff is FIFO by arrival and the woken waiter
 * reclaims before any jitter timer fires.
 *
 * Two properties keep the worst case at exactly today's behaviour:
 *   - Waiters keep their jitter timer. The signal only ever *shortens* a wait,
 *     so a fence held by another process, another slot, or a dead owner behaves
 *     precisely as before — including the budget arithmetic and the wedged memo.
 *   - A wake is never required for progress. If the woken waiter exhausts its
 *     budget before retrying, the wake is dropped rather than forwarded; the
 *     remaining waiters still retry on their own timers within
 *     `maxDelayMs`. That bounds a lost wake at one extra poll interval, which
 *     is why forwarding it is not worth the state it would cost.
 *
 * Waking exactly one is deliberate. Waking all would rebuild the thundering
 * herd this file's jitter exists to break up, and only one of them can win.
 */
type LocalFenceWaiter = {
  /** Re-armed after each wake, because one waiter waits across many attempts. */
  awaken: () => Promise<void>;
  wake: () => void;
};

const aggregateFenceLocalWaiters = new Map<string, LocalFenceWaiter[]>();

/** Fences are company-scoped, so the local queue must be too. */
function localFenceQueueKey(companyId: string, aggregateKey: string): string {
  // `\0` rather than a literal NUL byte: byte-identical at runtime, but a raw
  // NUL makes this whole file binary to content search. Measured here, `grep`
  // did not even print "binary file matches" — it exited 1 with no output,
  // i.e. a silent false negative, while `rg` suppressed the matches (PEN-3013
  // review). NUL stays the separator: it is the one byte that cannot appear in
  // either component, so the key cannot be forged by a crafted aggregate key.
  return `${companyId}\0${aggregateKey}`;
}

function createLocalFenceWaiter(): LocalFenceWaiter {
  let resolve: (() => void) | null = null;
  let pending: Promise<void> | null = null;
  return {
    awaken() {
      if (!pending) {
        pending = new Promise<void>((res) => {
          resolve = res;
        });
      }
      return pending;
    },
    wake() {
      const res = resolve;
      pending = null;
      resolve = null;
      res?.();
    },
  };
}

/**
 * Hand the fence to the longest-waiting local delivery, if there is one.
 *
 * Called only after a release this process actually performed, so it cannot
 * announce availability that does not exist. A spurious wake would still be
 * harmless — the woken waiter simply re-attempts the real claim, which is the
 * only thing that decides ownership — but keeping it truthful is what lets the
 * wake be read as "the fence was just freed" in a log or a test.
 */
function signalLocalFenceRelease(companyId: string, aggregateKey: string): void {
  const queueKey = localFenceQueueKey(companyId, aggregateKey);
  const queue = aggregateFenceLocalWaiters.get(queueKey);
  if (!queue || queue.length === 0) return;
  const next = queue.shift();
  if (queue.length === 0) aggregateFenceLocalWaiters.delete(queueKey);
  next?.wake();
}

/**
 * Put a woken waiter back at the head of the queue after a claim it could not
 * convert.
 *
 * A wake is not a grant. `signalLocalFenceRelease` removes the waiter from the
 * queue, but ownership is still decided by `beginAggregateFiring`, and the
 * window between the two is a full database round trip — wide enough for a
 * freshly arrived delivery, which attempts a claim once before it registers, to
 * take the fence first. Without this the loser would have both consumed the
 * wake (no other queued delivery received it) and dropped out of the queue, so
 * it could never be woken again and would fall back to pure jittered polling
 * for the rest of its budget — strictly worse treatment than a waiter that was
 * never woken, and inflicted specifically on the longest-waiting delivery.
 *
 * Front rather than back, because the waiter's arrival time has not changed:
 * it still predates everything now queued, so `unshift` is what keeps the
 * handoff FIFO by arrival. Re-entry is conditional on the waiter actually being
 * absent, so a waiter whose timer fired (still queued, never woken) is not
 * duplicated.
 */
function requeueLocalFenceWaiter(queueKey: string, waiter: LocalFenceWaiter): void {
  const queue = aggregateFenceLocalWaiters.get(queueKey) ?? [];
  if (queue.includes(waiter)) return;
  queue.unshift(waiter);
  aggregateFenceLocalWaiters.set(queueKey, queue);
}

/** Test seam: how many deliveries are queued on a local fence right now. */
export function localFenceWaiterCount(
  companyId: string,
  aggregateKey: string,
): number {
  return (
    aggregateFenceLocalWaiters.get(localFenceQueueKey(companyId, aggregateKey))
      ?.length ?? 0
  );
}

/**
 * `beginAggregateFiring`, but waits out a fence held by a live holder instead of
 * failing the delivery on first refusal (PEN-3013).
 *
 * This waits for a *claim*; it holds nothing while it sleeps, so it cannot
 * itself wedge an aggregate or delay a holder's release. Ownership safety is
 * unchanged — it still rests entirely on the `firing_token` generation checked
 * at each mutation site, and a claim won on the second attempt is
 * indistinguishable from one won on the first.
 *
 * Deliberately retries on BOTH blocking phases. 'cancelling' is the resolver
 * finishing a terminal transition, which is exactly the case the original
 * comment says should "retry after the terminal transition" — previously that
 * retry had to arrive as a whole new HTTP delivery.
 *
 * The budget is spent at most once per aggregate key per delivery — see
 * {@link AggregateFenceWedgedMemo}. Distinct keys still each get their own
 * budget, because a claim refused on one fence says nothing about another.
 */
async function claimAggregateFiringWaiting(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
  policyOverrides?: Partial<AggregateFenceWaitPolicy>,
  wedgedKeys?: AggregateFenceWedgedMemo,
): Promise<AggregateFiringClaim> {
  const policy: AggregateFenceWaitPolicy = policyOverrides
    ? { ...DEFAULT_AGGREGATE_FENCE_WAIT, ...policyOverrides }
    : DEFAULT_AGGREGATE_FENCE_WAIT;

  // Still attempt once: the holder may have released since the alert that gave
  // up, and skipping the attempt entirely would fail an alert that could have
  // been served. Only the *waiting* is skipped.
  if (wedgedKeys?.has(aggregateKey)) {
    return beginAggregateFiring(ctx, companyId, aggregateKey);
  }

  const startedAt = policy.now();
  let attempt = 0;
  let claim = await beginAggregateFiring(ctx, companyId, aggregateKey);
  if (claim.ok) return claim;

  // Registered only once the first attempt has actually been refused, and for
  // the whole remaining wait rather than per iteration. Both halves matter: the
  // uncontended path allocates nothing, and a waiter that kept re-registering
  // would drop to the back of the queue on every poll, which is the starvation
  // this is here to remove.
  const queueKey = localFenceQueueKey(companyId, aggregateKey);
  const waiter = createLocalFenceWaiter();
  const queue = aggregateFenceLocalWaiters.get(queueKey) ?? [];
  queue.push(waiter);
  aggregateFenceLocalWaiters.set(queueKey, queue);

  try {
    while (!claim.ok) {
      const elapsedMs = policy.now() - startedAt;
      const remainingMs = policy.budgetMs - elapsedMs;
      if (remainingMs <= 0) {
        wedgedKeys?.add(aggregateKey);
        return claim;
      }

      // Exponential with full jitter, clamped to whatever budget is left so the
      // total wait cannot overrun even on the final attempt.
      const ceiling = Math.min(
        policy.maxDelayMs,
        policy.initialDelayMs * 2 ** attempt,
      );
      const delayMs = Math.min(remainingMs, Math.ceil(policy.random() * ceiling));
      // Whichever comes first: a local release hands the fence over directly,
      // the timer is the backstop for every holder this process cannot observe.
      // `awaken()` is read before the sleep starts so a release that lands
      // mid-sleep is not missed.
      await Promise.race([waiter.awaken(), policy.sleep(delayMs)]);
      attempt += 1;
      claim = await beginAggregateFiring(ctx, companyId, aggregateKey);
      // A wake that lost the reclaim race must not cost the waiter its place in
      // the queue; see {@link requeueLocalFenceWaiter}. No-op when the timer,
      // not a wake, is what ended the sleep.
      if (!claim.ok) requeueLocalFenceWaiter(queueKey, waiter);
    }
  } finally {
    const live = aggregateFenceLocalWaiters.get(queueKey);
    if (live) {
      const index = live.indexOf(waiter);
      if (index >= 0) live.splice(index, 1);
      if (live.length === 0) aggregateFenceLocalWaiters.delete(queueKey);
    }
  }

  if (attempt > 0) {
    ctx.logger.info(
      `Alertmanager aggregate ${aggregateKey} was held by a concurrent ` +
        `delivery; claimed it after ${attempt} attempt(s) over ` +
        `${policy.now() - startedAt}ms instead of failing the delivery.`,
    );
  }
  return claim;
}

/**
 * Release fences abandoned by a previous occupant of this slot (BLO-31036).
 *
 * Runs once per worker process, from `setup()`. The per-claim steal in
 * `beginAggregateFiring` already unwedges any aggregate that keeps firing, but
 * that is not sufficient on its own: an aggregate whose alert has since stopped
 * firing receives no further delivery, so nothing would ever reclaim it and the
 * row would sit in `firing` forever. This sweep is what makes "no fence stays
 * held after the owner dies" an invariant rather than a property of alerts that
 * happen to repeat.
 *
 * Release is justified by identity:
 *   - `owner_instance_id IS DISTINCT FROM` this process — never touches a fence
 *     held by a live sibling delivery in this same process. A delivery can
 *     arrive while setup is still running, so this exclusion is load-bearing.
 *   - same `owner_slot`, or NULL. NULL means the row was written before this
 *     column existed, i.e. by a strictly older image, which the running process
 *     has by definition replaced.
 *
 * ...or by age, past `AGGREGATE_FENCE_ABANDONED_BACKSTOP_MS` (BLO-32113). The
 * identity arm alone leaves one state with no automatic drain: a fence leaked
 * by a live process in a *foreign* slot, whose alert then stops firing. It
 * matches neither this sweep (wrong slot) nor the per-claim backstop in
 * `beginAggregateFiring` (that only ever runs on a delivery, and a stopped
 * alert delivers nothing), so it waits on that foreign slot restarting — which
 * may never happen. The age disjunct is what makes the invariant hold for
 * aggregates that do not fire again.
 *
 * The age arm does not weaken the exclusion above it. That exclusion protects a
 * live sibling delivery in *this* process. The sweep runs from `setup()` and
 * from every `reconcile-active-alerts` pass (BLO-49195), so the age arm CAN
 * release a fence this process still holds — deliberately: one held past the
 * backstop is the live-process leak nothing else reaches. Safety never rested
 * on a timing argument: as with
 * the per-claim backstop, a stolen holder is refused at every mutation site by
 * the `firing_token` generation, so an over-eager release costs one retry.
 *
 * Deliberately non-fatal: a failed sweep leaves fences wedged, which the
 * per-claim steal can still recover. Throwing here would prevent the worker
 * from starting at all and turn a partial outage into a total one. The split
 * below does not change that: both statements sit inside the one `catch`, so a
 * failure in either still returns rather than aborting startup. The two
 * statements are separate autocommits, so a failure in the age statement does
 * not undo the identity release before it; the catch returns the counts of
 * whatever already committed, not zeros.
 *
 * The two arms are counted separately because they mean opposite things to an
 * operator and the combined total hid that (BLO-32481). An identity reclaim is
 * the ordinary rollout drain — the predecessor died holding the fence, which is
 * expected and uninteresting. An age reclaim is not: identity declined it, so
 * some process was still alive while holding a fence past the horizon. That is
 * the one shape worth paging on, and a single `rowCount` could not name it.
 */
export interface AggregateFenceReclaimCounts {
  /** Released because the owner is a replaced process — the rollout drain. */
  byIdentity: number;
  /** Released on age alone. Non-zero means a live process leaked a fence. */
  byAge: number;
}

export async function reconcileAbandonedAggregateFences(
  ctx: PluginContext,
): Promise<AggregateFenceReclaimCounts> {
  // 'finalizing' belongs here for exactly the reason stated above, and leaving
  // it out was the gap: a resolver that dies between `tryClaimAggregateFinalization`
  // and `beginAggregateCancellation` leaves the row in 'finalizing', and the only
  // thing that clears it is a *firing* claim (the upsert admits 'finalizing').
  // An aggregate whose alert has stopped firing never sends one, so the row sits
  // there forever refusing every resolution delivery — the same "property of
  // alerts that happen to repeat" this sweep exists to replace, one phase over.
  // Measured 2026-10-11: three rows wedged in 'finalizing', the oldest since
  // 2026-09-14 (27 days), surviving every restart in between.
  //
  // Safe by the same argument as 'cancelling': `beginAggregateCancellation`
  // requires `phase = 'finalizing' AND resolution_token = $3`, so a holder that
  // resumes after an over-eager release cannot complete the terminal transition
  // — it fails and Alertmanager retries. One retry, versus every resolution for
  // that aggregate lost indefinitely.
  const RELEASE = `SET phase = 'active',
           firing_token = NULL,
           resolution_token = NULL,
           owner_instance_id = NULL,
           owner_slot = NULL,
           updated_at = now()
       WHERE phase IN ('firing', 'cancelling', 'finalizing')`;
  let byIdentity = 0;
  let byAge = 0;
  try {
    const fences = q(ctx.db.namespace, AGGREGATE_LIFECYCLE_FENCES_TABLE);

    // Identity first, and that ordering IS the precedence rule: a row matching
    // both arms (an old fence from a dead predecessor — the ordinary rollout
    // shape) is released here, counted as identity, and left `active`, so the
    // age statement's phase filter cannot see it again. One release, one count.
    const identity = await ctx.db.execute(
      `UPDATE ${fences}
       ${RELEASE}
         AND owner_instance_id IS DISTINCT FROM $1
         AND (owner_slot IS NULL OR owner_slot = $2)`,
      [WORKER_INSTANCE_ID, WORKER_SLOT],
    );
    byIdentity = identity.rowCount;
    // Logged before the age statement runs: this release is already committed,
    // so a failure below must not hide that it happened.
    if (byIdentity > 0) {
      ctx.logger.info(
        `paperclip-plugin-alertmanager: released ${byIdentity} aggregate lifecycle fence(s) ` +
          `abandoned by a previous occupant of slot ${WORKER_SLOT}. Each of these was refusing ` +
          `every firing delivery for its aggregate until now. This is the ordinary post-rollout ` +
          `drain: the previous process died holding them.`,
      );
    }

    // Whatever is still held past the horizon is, by construction, what the
    // identity arm just declined to take: owned by this live process, or by a
    // foreign slot. No automatic path other than this one can ever reach it,
    // which is why a non-zero count here is the signal and not a statistic.
    // Needs no identity predicate of its own — the statement above already
    // drained every identity-reclaimable row.
    const age = await ctx.db.execute(
      `UPDATE ${fences}
       ${RELEASE}
         AND updated_at < now() - ($1::bigint * interval '1 millisecond')`,
      [AGGREGATE_FENCE_ABANDONED_BACKSTOP_MS],
    );
    byAge = age.rowCount;
    if (byAge > 0) {
      // warn, not info, and deliberately louder than the line above: identity
      // could not claim these, so they were held past the backstop by an owner
      // that is either this live process or a slot that never restarted. Both
      // mean a fence was leaked by a process that was still running — the
      // condition BLO-32113 could not settle, and the one worth investigating.
      ctx.logger.warn(
        `paperclip-plugin-alertmanager: released ${byAge} aggregate lifecycle fence(s) held past ` +
          `the ${AGGREGATE_FENCE_ABANDONED_BACKSTOP_MS}ms abandonment backstop by an owner identity ` +
          `could not reclaim. A live process leaked these; investigate rather than treating it as a ` +
          `restart drain. A non-zero count here on consecutive boots means the leak is ongoing.`,
      );
    }
    return { byIdentity, byAge };
  } catch (err) {
    ctx.logger.error(
      `paperclip-plugin-alertmanager: aggregate lifecycle fence reconciliation failed: ${String(err)}. ` +
        `Aggregates abandoned by a previous process stay wedged until their next firing delivery reclaims them.`,
    );
    return { byIdentity, byAge };
  }
}

async function finishAggregateFiring(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
  token: string,
): Promise<void> {
  const ns = ctx.db.namespace;
  const result = await ctx.db.execute(
    `UPDATE ${q(ns, AGGREGATE_LIFECYCLE_FENCES_TABLE)}
     SET phase = 'active',
         firing_token = NULL,
         owner_instance_id = NULL,
         owner_slot = NULL,
         updated_at = now()
     WHERE company_id = $1
       AND aggregate_key = $2
       AND phase = 'firing'
       AND firing_token = $3`,
    [companyId, aggregateKey, token],
  );
  if (result.rowCount === 0) {
    throw new Error(
      `Alertmanager aggregate firing fence was lost for ${aggregateKey}; retrying delivery`,
    );
  }
  // The fence is now 'active' and claimable. Hand it to the longest-waiting
  // local delivery instead of leaving it to find out on its next poll.
  signalLocalFenceRelease(companyId, aggregateKey);
}

/**
 * Recover only the exact fence named by an operator. This deliberately has no
 * age check and never replaces a token: an interrupted delivery can be released
 * only by a principal that has the token from that delivery.
 *
 * Both phases that refuse a firing claim are recoverable here. `cancelling` is
 * included because a resolver that dies between `beginAggregateCancellation`
 * and `releaseAggregateFinalization` leaves the fence held by a token no live
 * process has, which permanently wedges every later firing for that aggregate.
 * The transition it performs is the same `cancelling` -> `active` release the
 * withheld-cancellation path already takes, so it introduces no new state.
 *
 * `finalizing` is included too (PEN-4405), on the narrower ground that it
 * refuses every *resolution* claim even though it never refuses a firing one.
 * A resolver that dies between `beginAggregateFinalization` and
 * `beginAggregateCancellation` leaves it there, and for an aggregate whose
 * alert has stopped firing nothing automatic reaches it before the next worker
 * restart: the per-claim backstop only runs on a delivery, and
 * `reconcileAbandonedAggregateFences` ran only from `setup()` (now also every
 * `reconcile-active-alerts` pass, BLO-49195). Its release is
 * the same `-> active` transition `releaseAggregateFinalization` performs, so
 * this introduces no new state either, and the compare-and-set on
 * `resolution_token` is what keeps it from reopening a fence a newer resolver
 * owns.
 *
 * `token` is therefore a firing token or a resolution token depending on which
 * phase holds the fence. The operator-facing request field is still named
 * `firingToken` because that is the published wire contract; the listing route
 * reports `phase` so the caller knows which one they are holding.
 */
export async function recoverAggregateFiring(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
  token: string,
): Promise<boolean> {
  const fences = q(ctx.db.namespace, AGGREGATE_LIFECYCLE_FENCES_TABLE);
  const result = await ctx.db.execute(
    `UPDATE ${fences}
     SET phase = 'active',
         firing_token = NULL,
         owner_instance_id = NULL,
         owner_slot = NULL,
         updated_at = now()
     WHERE company_id = $1
       AND aggregate_key = $2
       AND phase = 'firing'
       AND firing_token = $3`,
    [companyId, aggregateKey, token],
  );
  if (result.rowCount > 0) {
    // An operator draining a wedged fence should not also have to wait out the
    // poll interval of whatever is queued behind it.
    signalLocalFenceRelease(companyId, aggregateKey);
    return true;
  }
  // Same compare-and-set discipline on the resolution token: a stale or wrong
  // token releases nothing, so this cannot reopen a fence owned by a newer
  // resolver.
  const resolving = await ctx.db.execute(
    `UPDATE ${fences}
     SET phase = 'active',
         resolution_token = NULL,
         owner_instance_id = NULL,
         owner_slot = NULL,
         updated_at = now()
     WHERE company_id = $1
       AND aggregate_key = $2
       AND phase IN ('cancelling', 'finalizing')
       AND resolution_token = $3`,
    [companyId, aggregateKey, token],
  );
  if (resolving.rowCount === 0) return false;
  signalLocalFenceRelease(companyId, aggregateKey);
  return true;
}

/**
 * Outcome of claiming the fence for finalization (PEN-4405).
 *
 * Mirrors {@link AggregateFiringClaim}, and for the same reason: a refusal is
 * only actionable if it names what refused. Before this, the resolve path
 * reported a fixed `already finalizing` for every refusal, which is the exact
 * defect `beginAggregateFiring` was already fixed for — see the read-back
 * comment there, and PEN-2581, where a fixed phase sent a six-day investigation
 * after the one phase that could not have produced the failure. Measured on
 * 2026-10-18: 138 refusals of this kind on a SINGLE-member aggregate
 * (`PaperclipProductionDeployFailing`) over 44m38s, every one of them claiming
 * `finalizing`, on a day when zero firing claims were refused at all.
 *
 * `memberReattached` separates the one refusal that waiting cannot fix. The
 * claim has two predicates, and only one of them is a fence: `phase = 'active'`
 * is a hold that a sibling delivery will release, while the `NOT EXISTS`
 * unresolved-member guard means a firing delivery re-attached a live member to
 * this issue between the sibling read and this claim. The second is not
 * contention — the aggregate is no longer last-member-resolved — so there is
 * nothing to wait for and waiting would only spend a budget to re-derive the
 * same answer.
 */
type AggregateFinalizationClaim =
  | { ok: true; token: string }
  | {
      ok: false;
      blockingPhase: string | null;
      heldMs: number | null;
      memberReattached: boolean;
    };

async function beginAggregateFinalization(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
  issueId: string,
): Promise<AggregateFinalizationClaim> {
  const ns = ctx.db.namespace;
  const fences = q(ns, AGGREGATE_LIFECYCLE_FENCES_TABLE);
  const members = q(ns, AGGREGATE_MEMBERS_TABLE);
  const token = randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${fences} (company_id, aggregate_key)
     VALUES ($1, $2)
     ON CONFLICT (company_id, aggregate_key) DO NOTHING`,
    [companyId, aggregateKey],
  );
  const result = await ctx.db.execute(
    `UPDATE ${fences}
     SET phase = 'finalizing',
         firing_token = NULL,
         resolution_token = $4,
         owner_instance_id = $5,
         owner_slot = $6,
         updated_at = now()
     WHERE company_id = $1
       AND aggregate_key = $2
       AND (
         phase = 'active'
         -- The abandonment backstop, same horizon as beginAggregateFiring's
         -- (BLO-49264). Without it a held fence on an aggregate that has
         -- stopped firing could only be reclaimed by a worker restart: the
         -- firing claim's backstop never runs, because no firing delivery
         -- arrives. Measured 2026-10-25: 'cancelling' held 2h, every
         -- resolution retry refused until Alertmanager gave up. Safe by the
         -- same generation argument: a resumed holder's token is gone, so it
         -- cannot release, cancel, or finish.
         OR (
           phase IN ('firing', 'cancelling', 'finalizing')
           AND updated_at < now() - ($7::bigint * interval '1 millisecond')
         )
       )
       AND NOT EXISTS (
         SELECT 1
         FROM ${members}
         WHERE company_id = $1
           AND aggregate_key = $2
           AND issue_id = $3
           AND resolved_at IS NULL
       )`,
    [
      companyId,
      aggregateKey,
      issueId,
      token,
      WORKER_INSTANCE_ID,
      WORKER_SLOT,
      AGGREGATE_FENCE_ABANDONED_BACKSTOP_MS,
    ],
  );
  if (result.rowCount > 0) return { ok: true, token };
  // Read back which of the two predicates refused. One statement so the two
  // readings cannot disagree about a row that is moving underneath them; it is
  // a plain SELECT, so — like `assertFiringGeneration` — it cannot bump
  // `updated_at` and hide a held fence from the wedged-fence detector.
  const rows = await ctx.db.query<{
    phase: string;
    held_ms: number | string | null;
    member_reattached: boolean | null;
  }>(
    `SELECT f.phase,
            EXTRACT(EPOCH FROM (now() - f.updated_at)) * 1000 AS held_ms,
            EXISTS (
              SELECT 1
              FROM ${members} m
              WHERE m.company_id = $1
                AND m.aggregate_key = $2
                AND m.issue_id = $3
                AND m.resolved_at IS NULL
            ) AS member_reattached
       FROM ${fences} f
      WHERE f.company_id = $1
        AND f.aggregate_key = $2`,
    [companyId, aggregateKey, issueId],
  );
  const heldMsRaw = rows[0]?.held_ms;
  const heldMs =
    heldMsRaw === null || heldMsRaw === undefined
      ? null
      : Math.round(Number(heldMsRaw));
  return {
    ok: false,
    blockingPhase: rows[0]?.phase ?? null,
    heldMs: heldMs !== null && Number.isFinite(heldMs) ? heldMs : null,
    memberReattached: rows[0]?.member_reattached === true,
  };
}

/**
 * `beginAggregateFinalization`, but waits out a fence held by a live holder
 * instead of failing the delivery on first refusal (PEN-4405).
 *
 * This is the firing path's {@link claimAggregateFiringWaiting}, applied to the
 * side that never had it. The asymmetry it removes was total, and it is what
 * made a single-subject aggregate able to 502 itself:
 *
 *   - a firing claim admits `active` AND `finalizing`, admits a same-slot
 *     holder from a dead instance, admits any holder past the abandonment
 *     backstop, and then waits up to {@link AGGREGATE_FENCE_WAIT_BUDGET_MS}
 *     with a FIFO local handoff;
 *   - a finalization claim admitted `active` and nothing else, with no steal,
 *     no backstop, and no wait — one attempt, then throw. (The backstop was
 *     added later, BLO-49264; see `beginAggregateFinalization`.)
 *
 * So a resolution delivery lost to *any* concurrent delivery on its own
 * aggregate, including the sub-second firing delivery the firing side absorbs
 * silently. Alertmanager retried the 502 into the same collision, and on
 * 2026-10-18 that sustained itself for 44m38s on one fingerprint. Splitting the
 * aggregate key — the fix for the sibling arm (PEN-4110) — is a no-op against
 * it, because the two deliveries contending are the firing and the resolution
 * of the SAME subject.
 *
 * Deliberately shares the waiter queue and the wedged memo with the firing
 * path rather than keeping its own:
 *   - the queue, because the release this waiter is waiting for is overwhelmingly
 *     `finishAggregateFiring`'s. A private queue would mean the one process that
 *     knows the fence just became claimable could not tell the waiter.
 *   - the memo, because its argument is about the KEY, not about who asked: an
 *     alert that already spent a full budget on this key established that it is
 *     not becoming claimable on this delivery's timescale, and a resolve for the
 *     same key learns nothing new by spending another.
 *
 * Ownership safety is unchanged. This waits for a claim and holds nothing while
 * it sleeps, and the terminal transition still rests entirely on
 * `resolution_token` being matched by `beginAggregateCancellation`, so a claim
 * won on the second attempt is indistinguishable from one won on the first. A
 * delivery that loses anyway still throws exactly as before, so it is retried,
 * not lost.
 */
async function claimAggregateFinalizationWaiting(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
  issueId: string,
  policyOverrides?: Partial<AggregateFenceWaitPolicy>,
  wedgedKeys?: AggregateFenceWedgedMemo,
): Promise<AggregateFinalizationClaim> {
  const policy: AggregateFenceWaitPolicy = policyOverrides
    ? { ...DEFAULT_AGGREGATE_FENCE_WAIT, ...policyOverrides }
    : DEFAULT_AGGREGATE_FENCE_WAIT;

  const startedAt = policy.now();
  let attempt = 0;
  let claim = await beginAggregateFinalization(ctx, companyId, aggregateKey, issueId);
  // Same single-attempt treatment as the firing path for a key already known
  // wedged on this delivery: the attempt still happens (the holder may have
  // released since), only the waiting is skipped.
  if (claim.ok || claim.memberReattached || wedgedKeys?.has(aggregateKey)) return claim;

  const queueKey = localFenceQueueKey(companyId, aggregateKey);
  const waiter = createLocalFenceWaiter();
  const queue = aggregateFenceLocalWaiters.get(queueKey) ?? [];
  queue.push(waiter);
  aggregateFenceLocalWaiters.set(queueKey, queue);

  try {
    while (!claim.ok) {
      // Re-checked every round, not only on entry: a firing delivery can attach
      // a member while this one sleeps, and once it has, no further waiting can
      // convert the claim. Returning here reports the member reason rather than
      // the phase, which is the honest answer and ends the wait immediately.
      if (claim.memberReattached) return claim;
      const elapsedMs = policy.now() - startedAt;
      const remainingMs = policy.budgetMs - elapsedMs;
      if (remainingMs <= 0) {
        wedgedKeys?.add(aggregateKey);
        return claim;
      }
      const ceiling = Math.min(
        policy.maxDelayMs,
        policy.initialDelayMs * 2 ** attempt,
      );
      const delayMs = Math.min(remainingMs, Math.ceil(policy.random() * ceiling));
      await Promise.race([waiter.awaken(), policy.sleep(delayMs)]);
      attempt += 1;
      claim = await beginAggregateFinalization(ctx, companyId, aggregateKey, issueId);
      if (!claim.ok) requeueLocalFenceWaiter(queueKey, waiter);
    }
  } finally {
    const live = aggregateFenceLocalWaiters.get(queueKey);
    if (live) {
      const index = live.indexOf(waiter);
      if (index >= 0) live.splice(index, 1);
      if (live.length === 0) aggregateFenceLocalWaiters.delete(queueKey);
    }
  }

  if (attempt > 0) {
    ctx.logger.info(
      `Alertmanager aggregate ${aggregateKey} was held by a concurrent ` +
        `delivery; claimed finalization after ${attempt} attempt(s) over ` +
        `${policy.now() - startedAt}ms instead of failing the resolution delivery.`,
    );
  }
  return claim;
}

async function beginAggregateCancellation(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
  token: string,
): Promise<boolean> {
  const ns = ctx.db.namespace;
  // Re-stamp ownership as this process enters `cancelling`. Without it the
  // fence would carry whatever identity claimed finalization, and a concurrent
  // firing in this same process could then read the owner as "not me" and steal
  // a terminal transition that is genuinely live — reintroducing exactly the
  // race the fence exists to prevent (BLO-31036).
  const result = await ctx.db.execute(
    `UPDATE ${q(ns, AGGREGATE_LIFECYCLE_FENCES_TABLE)}
     SET phase = 'cancelling',
         owner_instance_id = $4,
         owner_slot = $5,
         updated_at = now()
     WHERE company_id = $1
       AND aggregate_key = $2
       AND phase = 'finalizing'
       AND resolution_token = $3`,
    [companyId, aggregateKey, token, WORKER_INSTANCE_ID, WORKER_SLOT],
  );
  return result.rowCount > 0;
}

async function releaseAggregateFinalization(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
  token: string,
): Promise<void> {
  const ns = ctx.db.namespace;
  const result = await ctx.db.execute(
    `UPDATE ${q(ns, AGGREGATE_LIFECYCLE_FENCES_TABLE)}
     SET phase = 'active',
         resolution_token = NULL,
         owner_instance_id = NULL,
         owner_slot = NULL,
         updated_at = now()
     WHERE company_id = $1
       AND aggregate_key = $2
       AND phase = 'cancelling'
       AND resolution_token = $3`,
    [companyId, aggregateKey, token],
  );
  // 'cancelling' refuses a firing claim just as 'firing' does, so a delivery
  // can be queued locally behind this release too. Production has not observed
  // that phase blocking (0 of 902 refusals over 24h on 2026-09-30), but the
  // handoff belongs wherever this process makes the fence claimable again —
  // leaving it out would make the fast path depend on which phase happened to
  // hold it.
  if (result.rowCount > 0) signalLocalFenceRelease(companyId, aggregateKey);
}

async function resolveAggregateMember(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
  issueId: string,
  fingerprint: string,
  claimFinalization: boolean,
  fenceWaitPolicy?: Partial<AggregateFenceWaitPolicy>,
  fenceWedgedMemo?: AggregateFenceWedgedMemo,
): Promise<AggregateMemberResolution> {
  const ns = ctx.db.namespace;
  // Read the membership and mark it resolved as two statements, not one
  // `UPDATE ... RETURNING`. `ctx.db.query` is SELECT-only and `ctx.db.execute`
  // reports only a row count, so there is no host call that both writes and
  // returns a column; issuing the `UPDATE ... RETURNING` through `ctx.db.query`
  // is rejected with "ctx.db.query only allows SELECT statements", which threw
  // on every resolve delivery for an aggregate-tracked fingerprint and 502'd the
  // whole batch (BLO-31035).
  //
  // The split is exact rather than approximate here: both statements are keyed
  // on the members primary key (company_id, aggregate_key, fingerprint), so the
  // read matches at most the single row the write targets. Nothing deletes
  // member rows, so the row cannot vanish between the two, and the write is
  // idempotent (`COALESCE(resolved_at, now())`), so a concurrent delivery that
  // resolves the same member in between lands on the same terminal state and
  // keeps the earlier `resolved_at`.
  const [member] = await ctx.db.query<{ issue_id: string }>(
    `SELECT issue_id
     FROM ${q(ns, AGGREGATE_MEMBERS_TABLE)}
     WHERE company_id = $1 AND aggregate_key = $2 AND fingerprint = $3`,
    [companyId, aggregateKey, fingerprint],
  );
  const resolvedIssueId = member?.issue_id ?? issueId;
  if (!member) {
    return { disposition: "no-membership", issueId: resolvedIssueId };
  }
  await ctx.db.execute(
    `UPDATE ${q(ns, AGGREGATE_MEMBERS_TABLE)}
     SET resolved_at = COALESCE(resolved_at, now()),
         updated_at = now()
     WHERE company_id = $1 AND aggregate_key = $2 AND fingerprint = $3`,
    [companyId, aggregateKey, fingerprint],
  );

  const unresolved = await ctx.db.query<{ one: number }>(
    `SELECT 1 AS one
     FROM ${q(ns, AGGREGATE_MEMBERS_TABLE)}
     WHERE company_id = $1
       AND aggregate_key = $2
       AND issue_id = $3
       AND resolved_at IS NULL
     LIMIT 1`,
    [companyId, aggregateKey, resolvedIssueId],
  );
  if (unresolved.length > 0) {
    return { disposition: "has-unresolved-siblings", issueId: resolvedIssueId };
  }
  if (!claimFinalization) {
    return { disposition: "last-member-resolved", issueId: resolvedIssueId };
  }
  const claim = await claimAggregateFinalizationWaiting(
    ctx,
    companyId,
    aggregateKey,
    resolvedIssueId,
    fenceWaitPolicy,
    fenceWedgedMemo,
  );
  return claim.ok
    ? {
        disposition: "last-member-resolved",
        issueId: resolvedIssueId,
        resolutionToken: claim.token,
      }
    : {
        disposition: "finalization-pending",
        issueId: resolvedIssueId,
        blockingPhase: claim.blockingPhase,
        heldMs: claim.heldMs,
        memberReattached: claim.memberReattached,
      };
}

async function findAggregateMemberKey(
  ctx: PluginContext,
  companyId: string,
  issueId: string,
  fingerprint: string,
): Promise<string | null> {
  const ns = ctx.db.namespace;
  const [member] = await ctx.db.query<{ aggregate_key: string }>(
    `SELECT aggregate_key
     FROM ${q(ns, AGGREGATE_MEMBERS_TABLE)}
     WHERE company_id = $1
       AND issue_id = $2
       AND fingerprint = $3
     ORDER BY updated_at DESC
     LIMIT 1`,
    [companyId, issueId, fingerprint],
  );
  return member?.aggregate_key ?? null;
}

async function recoverStateFromAggregateMember(
  ctx: PluginContext,
  config: AlertmanagerPluginConfig,
  alert: AlertmanagerAlert,
): Promise<AlertStateRecord | null> {
  const companyId = config.defaultCompanyId;
  if (!companyId) return null;
  const ns = ctx.db.namespace;
  const [member] = await ctx.db.query<{ issue_id: string; aggregate_key: string }>(
    `SELECT issue_id, aggregate_key
     FROM ${q(ns, AGGREGATE_MEMBERS_TABLE)}
     WHERE company_id = $1
       AND fingerprint = $2
       AND resolved_at IS NULL
     ORDER BY updated_at DESC
     LIMIT 1`,
    [companyId, alert.fingerprint],
  );
  if (!member) return null;
  const issue = await ctx.issues.get(member.issue_id, companyId);
  if (!issue || issue.status === "done" || issue.status === "cancelled") {
    return null;
  }
  return buildRecoveredStateRecord(companyId, issue, alert, config, member.aggregate_key);
}

function rebindAlertState(
  record: AlertStateRecord,
  issue: IssueReference,
): AlertStateRecord {
  return {
    ...record,
    paperclipIssueId: issue.id,
    assigneeUserId: issue.assigneeUserId ?? record.assigneeUserId ?? null,
    assigneeAgentId: issue.assigneeAgentId ?? record.assigneeAgentId ?? null,
  };
}

/**
 * BLO-40764 — retrofit a configured owner onto a live aggregate row.
 *
 * Owner resolution used to run on the creation path only (`if (!retainedIssue
 * && !terminal)`), so an operator who added `paperclip_assignee_email` — or an
 * `ownerMap` entry — for an alertname that already owned an open row had no way
 * to route it: every re-fire refreshed `{status, description}` and nothing else,
 * and `findActiveAggregateIssue` counts `backlog` as active, so even a row
 * parked for alert fatigue kept absorbing the alertname. The annotation was
 * inert for the life of the row, invisible from both sides — the rule reads as
 * correctly configured and the row reads as merely stale. The only remedy was
 * closing the row, which is undiscoverable and looks like destroying the record.
 * Worked instance: `RelayAtsProbeBRed`/`CRed`, 6 days inert behind BLO-30777 /
 * BLO-30758.
 *
 * Two deliberate narrowings, both about blast radius:
 *
 *   - **Only an explicitly configured owner retrofits.** The create path's
 *     `issueRouteMap` and named-fallback-agent legs are *not* consulted here.
 *     Those two resolve for essentially every alert, so including them would
 *     mass-reassign every legacy ownerless row on its next re-fire — a fleet-wide
 *     write nobody asked for, arriving as a side effect of a routing fix.
 *   - **A row that already has an `assigneeAgentId` is never touched**, and a
 *     resolved *user* is applied only to a row with no assignee at all. An
 *     agent target may land on a user-assigned row because that row is agent-null
 *     by definition — it has no wake path, which is the whole defect — but a
 *     deliberate reassignment, by a human or an agent, is never overwritten.
 *
 * Returns the row's full post-patch owner state, so the caller can fold it into
 * the alert state record and the firing event rather than re-reading the row.
 * `null` means nothing changed, which is the overwhelmingly common case. Note
 * "full state", not "the fields that changed": the agent branch clears the user,
 * and a caller coalescing field-by-field with `??` would resurrect it.
 */
async function retrofitAggregateOwner(
  ctx: PluginContext,
  config: AlertmanagerPluginConfig,
  alert: AlertmanagerAlert,
  companyId: string,
  aggregateKey: string,
  firingToken: string,
  issueId: string,
  // Passed when the caller already holds the row (the aggregate-join path), so
  // the common case costs no extra RPC. `null` on the same-fingerprint re-fire
  // path, where a rebind can move the target out from under the row we read.
  known: IssueReference | null,
  rosterMemo: CompanyRosterMemo | undefined,
): Promise<{ assigneeAgentId: string | null; assigneeUserId: string | null } | null> {
  // Resolution first: it is pure over labels/annotations/ownerMap, and the email
  // leg is a cached lookup. Gating the issue read behind it keeps an alertname
  // with no configured owner — i.e. nearly all of them — at zero added cost.
  const { assigneeAgentId, assigneeUserId } = await resolveAssigneeUserId(
    ctx,
    alert,
    config.ownerMap,
  );
  if (!assigneeAgentId && !assigneeUserId) return null;

  const issue = known ?? (await ctx.issues.get(issueId, companyId));
  // Read the *row*, not the alert state record: a human may have assigned this
  // issue by hand, and the state record would not know.
  if (!issue || nonEmptyString(issue.assigneeAgentId ?? undefined)) return null;
  // BLO-26613: the same invokability guard as creation. Without it, a row the
  // creation guard deliberately left agent-less (an uninvokable owner-map agent
  // dropped in favour of the route's human) is exactly the row this function
  // fills in, so the very next re-fire would assign the dropped agent anyway.
  // Checked only once the row is known to be agent-less, so a row that already
  // has an agent costs no roster read.
  // A degraded roster read drops the agent here too; the next re-fire re-vets it.
  const { agentId: invokableAgentId } = await resolveInvokableAssigneeAgentId(
    ctx,
    companyId,
    assigneeAgentId,
    {
      alertname: alert.labels.alertname ?? "UnnamedAlert",
      severity: alert.labels.severity ?? "unknown",
    },
    companyRosterLoader(ctx, companyId, rosterMemo),
  );
  // BLO-42811: the agent branch must clear `assigneeUserId` in the SAME patch.
  // The host merges the patch over the row (a field absent from the patch keeps
  // its existing value) and then refuses a row holding both —
  // `422 Issue can only have one assignee`. Sending `{ assigneeAgentId }` alone
  // against a user-assigned row is therefore rejected every time, and the
  // rejection is PERMANENT: the delivery 502s, Alertmanager retries 13-17x and
  // destroys the whole batch, including every unrelated alert riding in it.
  // Clearing the user is this function's documented intent (see the header) —
  // an agent-null row has no wake path, which is the defect BLO-40764 added
  // this retrofit to repair.
  //
  // The user branch, by contrast, writes `{ assigneeUserId }` ALONE. It is
  // reached only when the row as read has neither owner, so an explicit
  // `assigneeAgentId: null` would be a no-op against that row — and if an agent
  // is assigned between the read and the fenced write, it would silently clear
  // that agent in favour of a human. Leaving the field out keeps the host's
  // single-assignee rejection as the backstop for that race. The return below
  // still widens to the full owner state.
  const patch: { assigneeAgentId?: string; assigneeUserId: string | null } | null =
    invokableAgentId
      ? { assigneeAgentId: invokableAgentId, assigneeUserId: null }
      : assigneeUserId && !nonEmptyString(issue.assigneeUserId ?? undefined)
        ? { assigneeUserId }
        : null;
  if (!patch) return null;

  await ctx.issues.update(issueId, patch, companyId, undefined, {
    fencing: firingFence(companyId, aggregateKey, firingToken),
  });
  ctx.logger.info(
    `Alertmanager: retrofitted owner ${
      patch.assigneeAgentId ? `agent:${patch.assigneeAgentId}` : patch.assigneeUserId
    } onto aggregate issue ${issueId} for ${alert.labels.alertname ?? "(unknown)"} (BLO-40764)`,
  );
  try {
    await ctx.metrics.write("alertmanager.owner.retrofitted", 1, {
      alertname: alert.labels.alertname ?? "unknown",
      target: patch.assigneeAgentId ? "agent" : "user",
    });
  } catch (metricErr) {
    // Best-effort, like the other metric writes in this file. The patch above
    // has already committed; a throw here would keep the caller from folding
    // it into state, and the next delivery's row-owned guard would then never
    // record it — leaving the state record ownerless for the life of the row.
    ctx.logger.error(
      `paperclip-plugin-alertmanager: failed to record owner retrofit metric for ${alert.fingerprint}: ${String(metricErr)}`,
    );
  }
  return { assigneeAgentId: patch.assigneeAgentId ?? null, assigneeUserId: patch.assigneeUserId };
}

function isAggregateCreationConflict(err: unknown): boolean {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "object" && err !== null && typeof (err as { message?: unknown }).message === "string"
        ? (err as { message: string }).message
        : String(err);
  return message.includes("Alertmanager aggregate creation conflict");
}

function nonEmptyString(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Verify `Authorization: Bearer <token>` against the configured token.
 * Constant-time comparison; rejects on missing token, missing header,
 * length mismatch.
 */
export function verifyBearerToken(
  headers: Record<string, string | string[]>,
  expectedToken: string | null,
): boolean {
  if (!expectedToken) return false;
  const raw =
    pickHeader(headers, "authorization") ??
    pickHeader(headers, "Authorization");
  if (!raw) return false;
  const expected = `Bearer ${expectedToken}`;
  if (raw.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(raw), Buffer.from(expected));
}

/**
 * Largest bearer credential worth sending to the host for verification.
 *
 * Mirrors the host's own `MAX_PRESENTED_SECRET_BYTES`
 * (`server/src/services/plugin-secrets-handler.ts`). Anything larger is
 * rejected there as `presented_secret_invalid` — an error, not a `false` — so
 * without this cap an oversized `Authorization` header turns a plainly-wrong
 * credential into a failed delivery that Alertmanager then retries. No secret
 * budget is spent either way (the host checks size before any database work),
 * but the retry volume and error rate are anonymous-triggerable, so reject the
 * over-long credential here and answer 401 instead.
 */
const MAX_BEARER_CREDENTIAL_BYTES = 4_096;

export function readBearerCredential(
  headers: Record<string, string | string[]>,
): string | null {
  const raw =
    pickHeader(headers, "authorization") ??
    pickHeader(headers, "Authorization");
  if (!raw?.startsWith("Bearer ")) return null;
  const credential = raw.slice("Bearer ".length);
  if (credential.length === 0) return null;
  // Byte length, matching how the host measures it — a multi-byte UTF-8
  // credential inside the character limit can still exceed the byte limit.
  if (Buffer.byteLength(credential, "utf8") > MAX_BEARER_CREDENTIAL_BYTES) return null;
  return credential;
}

function pickHeader(
  headers: Record<string, string | string[]>,
  name: string,
): string | undefined {
  const value = headers[name];
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return undefined;
}

/**
 * Type-guard that an unknown body matches the AM v2 envelope shape.
 * Doesn't validate every label/annotation entry — Alertmanager always
 * sends strings and rejecting on a stray non-string value would be fragile.
 */
export function isAlertmanagerPayload(
  body: unknown,
): body is AlertmanagerWebhookPayload {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  if (typeof b.version !== "string") return false;
  if (typeof b.status !== "string") return false;
  if (!Array.isArray(b.alerts)) return false;
  for (const alert of b.alerts) {
    if (!alert || typeof alert !== "object") return false;
    const a = alert as Record<string, unknown>;
    if (typeof a.status !== "string") return false;
    if (typeof a.fingerprint !== "string") return false;
    if (typeof a.startsAt !== "string") return false;
    if (typeof a.endsAt !== "string") return false;
    if (!a.labels || typeof a.labels !== "object") return false;
    if (!a.annotations || typeof a.annotations !== "object") return false;
  }
  return true;
}

/**
 * Read a fingerprint's dedup row from its owning company's scope, migrating a
 * pre-BLO-20467 instance-scoped row on first sight.
 *
 * The migration is gated on `paperclipCompanyId`: a legacy row is adopted only
 * by the company whose issue it actually tracks. A row belonging to another
 * tenant is ignored (and left in place), which is precisely the cross-tenant
 * reuse this change exists to stop. Without the read-through, every alert
 * firing at upgrade time would look new — duplicating live issues and orphaning
 * the originals so their resolution could never close them.
 */
export async function readAlertState(
  ctx: PluginContext,
  companyId: string,
  fingerprint: string,
): Promise<{ ref: ReturnType<typeof alertStateRef>; record: AlertStateRecord | null }> {
  const ref = alertStateRef(companyId, fingerprint);
  const scoped = (await ctx.state.get(ref)) as AlertStateRecord | null;
  if (scoped) return { ref, record: scoped };

  const legacyRef = legacyInstanceAlertStateRef(fingerprint);
  const legacy = (await ctx.state.get(legacyRef)) as AlertStateRecord | null;
  if (legacy && legacy.paperclipCompanyId === companyId) {
    await ctx.state.set(ref, legacy);
    try {
      await ctx.state.delete(legacyRef);
    } catch (err) {
      // The scoped copy is already durable, so the migration has taken effect;
      // a stale legacy row is inert (only this company could ever adopt it, and
      // it will never be read again now that the scoped row exists).
      ctx.logger.warn(
        `paperclip-plugin-alertmanager: migrated alert ${fingerprint} to company scope but could not remove the legacy row: ${String(err)}`,
      );
    }
    return { ref, record: legacy };
  }
  return { ref, record: null };
}

/**
 * Milliseconds an operator-closed issue suppresses re-fires, or `null` for
 * "suppress indefinitely" (`operatorSuppressionHours: 0`, the pre-BLO-24234
 * behaviour). A negative or non-finite setting is treated as unset rather than
 * silently disabling suppression in either direction, and an over-large one is
 * clamped to `MAX_OPERATOR_SUPPRESSION_HOURS` so the millisecond conversion
 * cannot overflow to `Infinity` (or to a finite-but-geological window) and
 * re-create the unbounded mute. The clamped value is what the operator-facing
 * labels report, so a clamped config shows up as the window it actually got.
 */
function operatorSuppressionMs(config: AlertmanagerPluginConfig): number | null {
  const hours = config.operatorSuppressionHours;
  const effective =
    typeof hours === "number" && Number.isFinite(hours) && hours >= 0
      ? Math.min(hours, MAX_OPERATOR_SUPPRESSION_HOURS)
      : DEFAULT_OPERATOR_SUPPRESSION_HOURS;
  return effective === 0 ? null : effective * 60 * 60 * 1000;
}

/**
 * Did the *plugin* author this issue's current terminal status, or did a human
 * or an agent? (BLO-31736)
 *
 * This used to be inferred from `existing.resolvedAt`, which does not record
 * authorship — it records only that the alert last cleared. The two diverge on
 * exactly the case the terminal guard in `handleResolved` exists to protect: an
 * agent closes the row `done`, the alert then resolves, the guard correctly
 * declines to overwrite the close, and `resolvedAt` is written anyway. The next
 * re-fire read that as "the plugin closed this" and resurrected the row to
 * `todo`; the resolve after it then found a non-terminal row and cancelled it.
 * A deliberate `done` became a plugin-authored `cancelled`, once per fire/clear
 * cycle, indefinitely — and BLO-24234's operator suppression was unreachable
 * for any alert that had ever resolved, which is every flapping alert, i.e.
 * precisely the ones operators close by hand.
 *
 * Two signals, in precedence order:
 *
 * 1. **`done` is never a close of ours.** The plugin's only status writes are
 *    `todo` (fire, re-open) and `cancelled` (resolve) — it has no path that
 *    closes an issue `done`, so a `done` row was dispositioned by someone
 *    else whatever the state says. (An `issueRouteMap` entry could in
 *    principle *create* a row `done`; that is still not a close on resolve,
 *    and re-opening such a row on re-fire would be wrong for the same
 *    reason.) This signal holds for rows written before `pluginClosedAt`
 *    existed too, which is what makes the reported defect fixed on contact
 *    rather than one migration cycle later.
 * 2. **`pluginClosedAt` is the recorded fact** for anything else: set when a
 *    resolve delivery's cancel actually landed, `null` when we positively know
 *    it did not.
 *
 * `undefined` means authorship is unknown for this row. Two sources: the row
 * predates the field, or it is a member of an aggregate whose close decision
 * this member deferred to a sibling (see `handleResolved`). We fall back to the
 * old `resolvedAt` reading rather than assuming an operator close, because the
 * two errors are not symmetric: reading a plugin close as operator-authored
 * *mutes a live recurring alert* for the suppression window, while reading an
 * operator close as plugin-authored costs one unwanted re-open that the very
 * next firing state-write corrects. Silence is the worse failure. Legacy rows
 * drain on their first post-deploy firing, which writes the field explicitly.
 */
export function closedByPlugin(
  issue: { status: string },
  existing: Pick<AlertStateRecord, "resolvedAt" | "pluginClosedAt">,
): boolean {
  if (issue.status === "done") return false;
  if (existing.pluginClosedAt !== undefined) return existing.pluginClosedAt !== null;
  return Boolean(existing.resolvedAt);
}

/**
 * Decide what a re-fire should do to an issue that already exists for this
 * fingerprint. Split out from `handleFiring` so the four decision points the
 * incident review asked for are enumerable in one place, and testable without
 * driving a whole webhook delivery.
 *
 * A terminal issue the plugin closed when the alert cleared means a re-fire is
 * a genuine recurrence → re-open. So does one anyone else closed after the
 * alert had cleared (`clearedAt`, see `rowClearedAt`): nothing was firing, so
 * there was nothing to mute (PEN-7554). A close made while the alert was still
 * firing is honoured, but only until the suppression window expires
 * (BLO-24234). See `closedByPlugin` for why authorship cannot be read off
 * `resolvedAt`.
 */
type RefireDecision =
  | { kind: "refresh" }
  | { kind: "reopen"; reason: "plugin_resolved" | "suppression_expired" }
  | { kind: "suppressed"; suppressedAt: string; firstObservation: boolean }
  | { kind: "issue_missing" };

export function decideRefire(
  issue:
    | {
        status: string;
        completedAt?: Date | string | null;
        cancelledAt?: Date | string | null;
      }
    | null
    | undefined,
  existing: Pick<
    AlertStateRecord,
    "resolvedAt" | "operatorSuppressedAt" | "pluginClosedAt"
  >,
  config: AlertmanagerPluginConfig,
  nowMs: number,
  clearedAt: string | null = existing.resolvedAt,
): RefireDecision {
  if (!issue) return { kind: "issue_missing" };

  const terminal = issue.status === "done" || issue.status === "cancelled";
  if (!terminal) return { kind: "refresh" };
  if (closedByPlugin(issue, existing)) {
    return { kind: "reopen", reason: "plugin_resolved" };
  }

  // Operator-closed. Anchor the window on the close itself when the row says
  // when that was, else on the first re-fire we see against it.
  //
  // BLO-57636: anchoring on the first re-fire alone muted a whole fresh
  // episode. A row closed `done` at 11-10 06:27 whose alert resolved at 06:45
  // and next fired at 11-12 06:10 started its 24h window THEN, so the
  // ~23.5h episode that followed was suppressed end to end and no row was open
  // for it. The window is meant to buy quiet after a close, not after the
  // next recurrence days later.
  const closedAt = issue.status === "done" ? issue.completedAt : issue.cancelledAt;
  const closedAtMs = closedAt ? new Date(closedAt).getTime() : NaN;
  if (clearedAt && closedAtMs >= Date.parse(clearedAt)) {
    return { kind: "reopen", reason: "plugin_resolved" };
  }
  const suppressedAt =
    existing.operatorSuppressedAt ??
    new Date(Number.isFinite(closedAtMs) && closedAtMs <= nowMs ? closedAtMs : nowMs).toISOString();
  const firstObservation = !existing.operatorSuppressedAt;
  const windowMs = operatorSuppressionMs(config);
  if (windowMs === null) return { kind: "suppressed", suppressedAt, firstObservation };

  const anchorMs = Date.parse(suppressedAt);
  // An unparseable anchor (hand-edited or corrupted state row) must not mute the
  // alert forever — re-anchor to now and keep suppressing for one more window.
  if (!Number.isFinite(anchorMs)) {
    return {
      kind: "suppressed",
      suppressedAt: new Date(nowMs).toISOString(),
      firstObservation: true,
    };
  }
  if (nowMs - anchorMs >= windowMs) {
    return { kind: "reopen", reason: "suppression_expired" };
  }
  return { kind: "suppressed", suppressedAt, firstObservation };
}

/**
 * PEN-7554: when the alert behind a row cleared, or `null` while any member is
 * still firing. Row-wide because members share one issue, and a close that
 * followed one member's resolve may still have been made while a sibling fired.
 * A record with no member rows falls back to its own `resolvedAt`.
 */
export async function rowClearedAt(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
  issueId: string,
  resolvedAt: string | null,
): Promise<string | null> {
  const members = await ctx.db.query<{ resolved_at: string | Date | null }>(
    `SELECT resolved_at
     FROM ${q(ctx.db.namespace, AGGREGATE_MEMBERS_TABLE)}
     WHERE company_id = $1 AND aggregate_key = $2 AND issue_id = $3`,
    [companyId, aggregateKey, issueId],
  );
  if (members.length === 0) return resolvedAt;
  let latestMs = 0;
  for (const member of members) {
    if (!member.resolved_at) return null;
    latestMs = Math.max(latestMs, new Date(member.resolved_at).getTime());
  }
  return new Date(latestMs).toISOString();
}

/**
 * The clear to judge a closed row's close against: the carried one for a close
 * it answers for, else the member rows.
 */
export async function clearedAtForClose(
  ctx: PluginContext,
  companyId: string,
  aggregateKey: string,
  record: Pick<AlertStateRecord, "paperclipIssueId" | "resolvedAt" | "unappliedClear">,
  issue: { status: string; completedAt?: Date | string | null; cancelledAt?: Date | string | null },
): Promise<string | null> {
  const carried = record.unappliedClear;
  const closedAt = issue.status === "done" ? issue.completedAt : issue.cancelledAt;
  if (carried && closedAt && new Date(closedAt).getTime() <= Date.parse(carried.firedAt)) {
    return carried.clearedAt;
  }
  return rowClearedAt(ctx, companyId, aggregateKey, record.paperclipIssueId, record.resolvedAt);
}

/**
 * Human-readable suppression window for log lines and the re-open comment.
 */
function operatorSuppressionHoursLabel(config: AlertmanagerPluginConfig): string {
  const ms = operatorSuppressionMs(config);
  if (ms === null) return "indefinite";
  return `${ms / (60 * 60 * 1000)}h`;
}

/** When the current suppression window runs out, for operator-facing logs. */
function suppressionExpiryLabel(
  suppressedAt: string,
  config: AlertmanagerPluginConfig,
): string {
  const ms = operatorSuppressionMs(config);
  if (ms === null) return "never (operatorSuppressionHours=0)";
  const anchorMs = Date.parse(suppressedAt);
  if (!Number.isFinite(anchorMs)) return "unknown (unparseable suppression anchor)";
  return new Date(anchorMs + ms).toISOString();
}

/**
 * Per-delivery memo for the company roster that owner resolution reads.
 *
 * Both owner-chain checks need it: `resolveFallbackAgentId` for the named
 * fallback, and `resolveInvokableAssigneeAgentId` (BLO-26613) to vet a
 * route / owner-map / override agent before it is assigned. It is one
 * unwindowed `ctx.agents.list({ companyId })`, and that call is not cheap on
 * the host side: `server/src/services/agents.ts` issues two full-table selects
 * for the company (the filtered rows plus the org chain) and then
 * `hydrateAgentSpend`, which aggregates `costEvents` for the current month.
 * Nearly every creation reaches one of the two checks, and a storm is exactly
 * when the batch is largest and the host is busiest.
 *
 * The roster is constant for a given company within a single `handleWebhook`
 * call, so caching it there collapses N host round-trips to one without
 * changing any semantics. Scoping the memo to the delivery (rather than the
 * module) is what keeps it correct: a config edit or an agent being paused
 * takes effect on the very next delivery.
 */
export type CompanyRosterMemo = Map<string, Promise<CompanyAgentRoster>>;

function companyRosterLoader(
  ctx: Pick<PluginContext, "agents">,
  companyId: string,
  memo: CompanyRosterMemo | undefined,
): () => Promise<CompanyAgentRoster> {
  return () => {
    if (!memo) return ctx.agents.list({ companyId });
    const cached = memo.get(companyId);
    if (cached) return cached;
    const pending = ctx.agents.list({ companyId }).catch((err: unknown) => {
      // Evict on failure. A *throw* is a transient host fault, and caching it
      // would let one failed `agents.list` poison every remaining alert in the
      // batch, converting a blip that previously cost one alert into a
      // whole-delivery failure. A resolved roster — even an empty one — is
      // cached: it is what the host said for this delivery.
      memo.delete(companyId);
      throw err;
    });
    memo.set(companyId, pending);
    return pending;
  };
}

/**
 * Firing passes that completed end to end, keyed
 * `companyId|fingerprint|startsAt` and valued with the completion time
 * (BLO-33168).
 *
 * In memory, deliberately, and that is the whole design. The obvious
 * alternative — a field on the stored alert state — cannot be written safely:
 * a pass is only known complete once `finishAggregateFiring` has returned, and
 * by then the fence is released, so persisting it there would write state
 * outside the generation that BLO-31036 requires every state write to carry.
 * Writing it earlier, under the fence, marks passes complete that later threw.
 *
 * Nothing durable is owed here. The cache only ever suppresses *redundant*
 * work, so losing it on a worker restart costs one repeated pass — i.e. the
 * pre-BLO-33168 behaviour — and never loses an alert. A restart re-verifying
 * from scratch is the safe direction.
 *
 * Retries land on whichever worker Alertmanager's connection reaches, so this
 * only collapses the retries that return to the same process. That is the
 * common case and it is a pure optimization either way.
 *
 * ponytail: unbounded-in-principle Map, pruned lazily on write. Entries are
 * bounded by (distinct firing fingerprints × the TTL), which is small; if that
 * ever stops being true, swap in an LRU.
 *
 * Hung off the context rather than kept as a module global. The worker holds
 * one `pluginCtx` for its whole lifetime (`worker.ts` `onWebhook`), so in
 * production the two are the same object — but a module global is shared
 * across every test case in a file, so one case's committed fingerprint
 * silently suppresses the next case's first delivery. Per-context isolation
 * makes that impossible by construction instead of by a `beforeEach` nobody
 * remembers to add.
 */
const firingReplayCommitsByCtx = new WeakMap<object, Map<string, number>>();
// Phase instrumentation derives a fresh context per alert, but replay state is
// delivery-scoped. Keep the derived context connected to the original worker
// context so a retry can see markers written by the previous delivery.
const replayCacheOwnerByCtx = new WeakMap<object, object>();

function replayCacheOwner(ctx: PluginContext): object {
  return replayCacheOwnerByCtx.get(ctx) ?? ctx;
}

function firingReplayCommits(ctx: PluginContext): Map<string, number> {
  const owner = replayCacheOwner(ctx);
  let cache = firingReplayCommitsByCtx.get(owner);
  if (!cache) {
    cache = new Map<string, number>();
    firingReplayCommitsByCtx.set(owner, cache);
  }
  return cache;
}

const replayKey = (companyId: string, alert: AlertmanagerAlert): string =>
  `${companyId}|${alert.fingerprint}|${alert.startsAt}`;

/**
 * How recently a firing pass must have completed for a replay of the same
 * firing episode to skip it (BLO-33168).
 *
 * The webhook has no partial-ack, so one unprocessable alert fails the whole
 * delivery and Alertmanager re-sends the entire batch — ~16 times. Without
 * this, every healthy sibling that already committed on the first pass re-runs
 * its full issue RPCs and re-claims its aggregate fence on every one of those
 * retries.
 *
 * A retry and a `repeat_interval` re-send are byte-identical — Alertmanager
 * carries no delivery or attempt id — so elapsed time is the only available
 * discriminator, and this window is therefore a heuristic rather than an exact
 * test. It must sit above Alertmanager's retry train AND its `group_interval`,
 * and far below `repeat_interval`. BLO-37485 (2026-10-14): at 5m it sat below
 * both — retry trains ran 5m22s (2026-09-10) to 6m32s, and a changing aggregate
 * group is re-sent every `group_interval: 5m` — so commits aged out mid-train,
 * later attempts re-paid ~1.6s/alert for work already done, and a 70-130 alert
 * group never converged inside the 90s delivery budget. 15m clears both with
 * margin and stays well under the live `repeat_interval: 1h`.
 *
 * Both error directions are bounded, and they are deliberately asymmetric:
 *   - too short — a late retry redoes idempotent work. That is exactly the
 *     status quo, so the worst case is no improvement.
 *   - too long — a genuine re-fire inside the window is skipped. It loses a
 *     `lastFiredAt` bump (write-only; nothing reads it) and one firing event.
 *     It cannot mute an alert, because the next re-fire outside the window is
 *     processed normally. Escalation is scheduled by the
 *     `check-alert-escalations` sweep over issues, but a re-fire can *arm* it:
 *     a suppression-expiry re-open is decided per delivery and restarts the
 *     ladder. That is why an operator-suppressed pass never writes the marker
 *     (see `firingApplied`), so the delivery that crosses the expiry is never
 *     skipped.
 *
 * ponytail: wall-clock window, not an exact replay test. If Alertmanager ever
 * exposes a delivery/attempt id, key on that instead and delete this.
 */
const ALERT_REPLAY_SKIP_WINDOW_MS = 15 * 60_000;

/**
 * Record that a firing pass for this alert completed end to end. Called only
 * once `finishAggregateFiring` has returned, so a pass that threw anywhere —
 * including in the fence release — leaves no entry and is retried in full.
 */
function markFiringCommitted(
  ctx: PluginContext,
  companyId: string,
  alert: AlertmanagerAlert,
  nowMs: number,
): void {
  const cache = firingReplayCommits(ctx);
  for (const [key, committedAtMs] of cache) {
    if (nowMs - committedAtMs >= ALERT_REPLAY_SKIP_WINDOW_MS) {
      cache.delete(key);
    }
  }
  cache.set(replayKey(companyId, alert), nowMs);
}

/** Forget a fingerprint's completion, so the next firing delivery is processed. */
function forgetFiringCommit(
  ctx: PluginContext,
  companyId: string,
  alert: AlertmanagerAlert,
): void {
  firingReplayCommits(ctx).delete(replayKey(companyId, alert));
}

/**
 * True when a firing pass for this alert's *exact* firing episode completed
 * inside {@link ALERT_REPLAY_SKIP_WINDOW_MS} — i.e. this delivery is a replay
 * of work already done.
 *
 * Fails closed on anything unexpected: no entry (different episode, different
 * worker, restarted process, or a resolve that invalidated it) processes
 * normally, and so does a future-dated entry, which a clock moving backwards
 * could otherwise make "recent" indefinitely.
 */
function firingAlreadyCommitted(
  ctx: PluginContext,
  companyId: string,
  alert: AlertmanagerAlert,
  nowMs: number,
): boolean {
  if (!alert.startsAt) return false;
  const committedAtMs = firingReplayCommits(ctx).get(replayKey(companyId, alert));
  if (committedAtMs === undefined) return false;
  const sinceMs = nowMs - committedAtMs;
  return sinceMs >= 0 && sinceMs < ALERT_REPLAY_SKIP_WINDOW_MS;
}

/** Test seam: lets a case age an entry without faking the clock. */
export function __firingReplayCacheForTests(
  ctx: PluginContext,
): Map<string, number> {
  return firingReplayCommits(ctx);
}

/**
 * §8.1 — first time we see a fingerprint, create an issue. On re-fire, just
 * bump `lastFiredAt` and re-emit the firing event. On re-fire after a manual
 * close, re-open the existing issue (§8.3 option A).
 */
/**
 * BLO-68340: a live park holds the escalation ladder until it lapses, so the
 * changes the owner must still hear about are woken here: a more severe
 * instance on the row, or the alert returning after the row had closed. Raising
 * the priority is also what stops the next instance at that severity re-waking.
 */
async function wakeParkedRow(
  ctx: PluginContext,
  config: AlertmanagerPluginConfig,
  companyId: string,
  row: IssueReference,
  alert: AlertmanagerAlert,
  returned: boolean,
  aggregateKey: string,
  firingToken: string,
): Promise<void> {
  if (!hasLivePark(row, new Date())) return;
  const { priority } = resolveAlertPriority(alert, config.severityToPriority);
  const rose = row.priority !== undefined && ISSUE_PRIORITIES.indexOf(priority) < ISSUE_PRIORITIES.indexOf(row.priority);
  if (!rose && !returned) return;
  const alertname = alert.labels.alertname ?? "UnnamedAlert";
  const fencing = firingFence(companyId, aggregateKey, firingToken);
  // Each step fails alone: a refused priority write or comment must not cost
  // the owner the wake.
  const attempt = async (step: string, run: () => Promise<unknown>): Promise<boolean> => {
    try {
      await run();
      return true;
    } catch (err) {
      ctx.logger.warn(`paperclip-plugin-alertmanager: ${step} for parked issue ${row.id} failed: ${String(err)}`);
      return false;
    }
  };
  const raised =
    rose && (await attempt("priority raise", () => ctx.issues.update(row.id, { priority }, companyId, undefined, { fencing })));
  const what = rose
    ? `A \`${alert.labels.severity ?? "unknown"}\` instance of \`${alertname}\` (\`${alert.fingerprint}\`) is firing on this parked issue${raised ? `; priority raised from \`${row.priority}\` to \`${priority}\`` : ""}.`
    : `\`${alertname}\` (\`${alert.fingerprint}\`) is firing again after this parked issue had closed.`;
  await attempt("comment", () =>
    ctx.issues.createComment(row.id, `${what} The park still holds the escalation ladder.`, companyId, { fencing }),
  );
  // No ownership check here: a retry may no longer see the change (member joined,
  // priority raised, row reopened), so even a displaced delivery sends the wake.
  await attempt("wake", async () => {
    const wake = await ctx.issues.requestWakeup(row.id, companyId, {
      reason: "alert_broke_park",
      contextSource: "alertmanager-webhook",
      idempotencyKey: `alert-broke-park:${row.id}:${alert.fingerprint}:${alert.startsAt}`,
    });
    // shortcut: one attempt, no retry; add one if refused wakes show up in the log.
    if (wake?.queued === false) {
      ctx.logger.warn(`paperclip-plugin-alertmanager: wake for parked issue ${row.id} was not queued`);
    }
  });
}

export async function handleFiring(
  ctx: PluginContext,
  config: AlertmanagerPluginConfig,
  alert: AlertmanagerAlert,
  rosterMemo?: CompanyRosterMemo,
  fenceWaitPolicy?: Partial<AggregateFenceWaitPolicy>,
  fenceWedgedMemo?: AggregateFenceWedgedMemo,
): Promise<void> {
  // Resolved up front because it now scopes the state read, not just issue
  // creation. Without it there is no namespace to look in, so a delivery that
  // could not have created an issue anyway is dropped here instead of after a
  // guaranteed-miss lookup.
  const companyId = config.defaultCompanyId;
  if (!companyId) {
    ctx.logger.warn(
      `Cannot track alert ${alert.fingerprint}: defaultCompanyId not configured`,
    );
    return;
  }
  const { ref: stateRef, record: stateRecord } = await readAlertState(
    ctx,
    companyId,
    alert.fingerprint,
  );
  // BLO-20467: `issues.create` below commits before its `state.set`, so a
  // state-store failure in between leaves a real issue with no state row. That
  // delivery now fails (rather than being acknowledged), so Alertmanager
  // retries it — and a retry that trusted the state miss would file a *second*
  // issue for the same fingerprint, turning a repeating state-store outage into
  // a duplicate-issue storm. Reconciling against the issue the previous attempt
  // already created is what makes the retry idempotent.
  //
  // This is the same `state ?? recover-from-issue` fallback the resolved path
  // has always used; only the firing path was missing it.
  const nowIso = new Date().toISOString();
  const alertname = alert.labels.alertname ?? "UnnamedAlert";
  const severity = alert.labels.severity ?? "unknown";
  // BLO-24177: a terminal severity (e.g. `none`, Prometheus's always-firing
  // `Watchdog` dead-man's-switch) must never become agent-actionable work.
  // Computed before the state read so the recovery lookup can adopt an
  // already-terminal row rather than minting a second permanent evidence row.
  const terminal = isTerminalSeverity(severity);
  const existing =
    stateRecord ?? (await recoverStateFromIssue(ctx, config, alert, terminal));
  const storedAggregateKey = existing
    ? (existing.aggregateKey ??
      (await findAggregateMemberKey(
        ctx,
        existing.paperclipCompanyId,
        existing.paperclipIssueId,
        alert.fingerprint,
      )))
    : null;
  const aggregateKey = storedAggregateKey ?? aggregateKeyForAlert(alert);

  if (!existing && (alert.labels.severity ?? "").trim().toLowerCase() === "info") {
    ctx.logger.info(
      `Alertmanager: ${alertname} is below the issue creation floor (severity=info)`,
    );
    try {
      await ctx.metrics.write("alertmanager.webhook.below_issue_floor", 1, {
        alertname,
        severity: "info",
      });
    } catch (metricErr) {
      ctx.logger.error(
        `paperclip-plugin-alertmanager: failed to record issue floor metric for ${alert.fingerprint}: ${String(metricErr)}`,
      );
    }
    return;
  }

  // BLO-33168: a replayed delivery must not re-walk fingerprints that already
  // committed. Deliberately placed AFTER the state read and BEFORE the fence
  // claim: this is the last point at which the decision is still free, and
  // returning here skips the claim, the contention wait, the member upsert and
  // the issue RPCs in one step.
  //
  // This does not weaken the retry contract. The batch still fails as a whole
  // while any alert genuinely cannot be processed — a skip records no failed
  // fingerprint, so it cannot turn a failing delivery into an HTTP 200 and
  // cannot reach the BLO-20467 silent-loss class.
  if (firingAlreadyCommitted(ctx, companyId, alert, Date.parse(nowIso))) {
    ctx.logger.info(
      `Alertmanager: ${alertname} (${alert.fingerprint}) already committed for this ` +
        `firing episode at ${existing?.lastFiredAt}; skipping replayed delivery.`,
    );
    try {
      await ctx.metrics.write("alertmanager.alert.replay_skipped", 1, {
        alertname,
        severity,
      });
    } catch (metricErr) {
      // Best-effort, as everywhere else in this file: a metrics outage must not
      // turn a skip into redundant work, let alone into a failed delivery.
      ctx.logger.error(
        `paperclip-plugin-alertmanager: failed to record replay-skip metric for ${alert.fingerprint}: ${String(metricErr)}`,
      );
    }
    return;
  }

  const firingClaim = await claimAggregateFiringWaiting(
    ctx,
    companyId,
    aggregateKey,
    fenceWaitPolicy,
    fenceWedgedMemo,
  );
  if (!firingClaim.ok) {
    // Surface the wedge as a metric so it is detectable as a *cause* rather
    // than inferred hours later from the webhook delivery ratio (BLO-32113).
    //
    // Two series: an occurrence count of `1` (matching every other
    // `ctx.metrics.write` call site in this file) plus the hold age as its own
    // series. The value is deliberately NOT the duration:
    //
    //   - As of PEN-2799 the host publishes every `metrics.write` to the
    //     prom-client counter `paperclip_plugin_metric_total{metric="..."}`
    //     *before* appending the `plugin_logs` row at `level: "metric"`
    //     (`server/src/services/plugin-host-services.ts` -> `recordPluginMetric`
    //     in `server/src/services/metrics.ts`). Both still happen; the counter
    //     is the scraped path, ordered first because that is what an alert rule
    //     depends on. So both series below are real, monotonic, scraped
    //     counters today — which makes the PromQL at the end of this comment
    //     executable rather than aspirational.
    //   - Because a counter accumulates every write, a single duration-valued
    //     series would become a monotonically climbing sum of hold ages:
    //     non-zero forever after the first wedge, unable to distinguish "the
    //     reclaim is broken" from "one wedge happened last month" — the only
    //     question it exists to answer. Splitting the count from the summed age
    //     keeps both recoverable under `rate()`.
    //
    // Both names clear the host's drop gates: each satisfies
    // PLUGIN_METRIC_NAME_REGEX and sits under the name-length bound, and this
    // plugin mints 21 static names (no interpolation) against a
    // PLUGIN_METRIC_NAME_BUDGET of 50, so neither can collapse into the shared
    // `_overflow` series. Both values are non-negative, so neither trips
    // `bad_value`.
    //
    // NB: AC3 of BLO-32113 asks for a Prometheus *rule* on fence age. The
    // series it needs are scrapeable from here; authoring and deploying the
    // rule itself remains BLO-32163. Two things that rule's author needs which
    // are not visible from the `metrics.write` calls below:
    //
    //   - `aggregate_key` DOES reach Prometheus, as `tag_aggregate_key`
    //     (BLO-32163). The host promotes a tag to a label only if it is BOTH
    //     manifest-declared and in PLUGIN_METRIC_PROMOTABLE_TAG_KEYS
    //     (`metrics.ts`); it is now on both lists, which is what lets a
    //     wedged-fence page name the aggregate that is actually stuck.
    //     `phase` is deliberately NOT promoted — it would 4x this metric's
    //     combination count inside its own per-name label budget and starve
    //     `aggregate_key` — so it stays a `plugin_logs`-only tag, which is
    //     still where a responder can read it. Promoted tags publish under the
    //     host's `tag_` prefix (`pluginMetricTagLabel` =
    //     PLUGIN_METRIC_TAG_LABEL_PREFIX + key, `metrics.ts`), and the
    //     counter's label set is built through exactly that mapper, so a rule
    //     matching a bare `alertname` or `aggregate_key` hits the same
    //     empty-vector trap as the bare `rate(age) / rate(count)` described
    //     below.
    //   - Both series land on the SAME prom-client counter
    //     (`paperclip_plugin_metric_total`), distinguished only by the `metric`
    //     label. Prometheus matches binary operands on all labels by default,
    //     so a bare `rate(age) / rate(count)` matches nothing and returns an
    //     empty vector — no error, just a rule that can never fire, which is
    //     the same invisible-failure class as the wedge itself. The division
    //     needs an explicit `ignoring(metric)`:
    //
    //       rate(paperclip_plugin_metric_total{
    //         metric="alertmanager.aggregate.fence_blocked"}[5m])
    //       -> blocked deliveries/sec
    //
    //       rate(paperclip_plugin_metric_total{
    //         metric="alertmanager.aggregate.fence_blocked_age_seconds"}[5m])
    //         / ignoring(metric)
    //       rate(paperclip_plugin_metric_total{
    //         metric="alertmanager.aggregate.fence_blocked"}[5m])
    //       -> mean hold age, seconds
    //
    // Past the backstop this should be self-clearing, so a sustained non-zero
    // *rate* on the first series means the reclaim itself is not working.
    const heldMs = firingClaim.heldMs ?? null;
    const metricTags = {
      alertname,
      aggregate_key: aggregateKey,
      phase: firingClaim.blockingPhase ?? "unknown",
    };
    try {
      await ctx.metrics.write("alertmanager.aggregate.fence_blocked", 1, metricTags);
      // Skipped rather than zero-filled when the age is unknown (the fence row
      // vanished between the refused upsert and the read-back, which implies it
      // was released). A zero would drag the mean down and misreport a wedge as
      // brief; omitting it leaves the ratio honest, at the cost of one
      // occurrence counted without an age.
      if (heldMs !== null) {
        await ctx.metrics.write(
          "alertmanager.aggregate.fence_blocked_age_seconds",
          Math.round(heldMs / 1000),
          metricTags,
        );
      }
    } catch (metricErr) {
      ctx.logger.error(
        `paperclip-plugin-alertmanager: failed to record blocked-fence metric for ${alert.fingerprint}: ${String(metricErr)}`,
      );
    }
    throw new Error(
      `Alertmanager aggregate ${aggregateKey} is held in phase ` +
        `'${firingClaim.blockingPhase ?? "unknown"}' by a delivery in progress; ` +
        (heldMs === null ? "" : `held for ${Math.round(heldMs / 1000)}s; `) +
        `retrying firing delivery. A fence abandoned by a dead process is released ` +
        `automatically by its slot's next worker, and any fence held past the ` +
        `abandonment backstop is reclaimed by the next claim regardless of owner. ` +
        `So this should clear on its own; if it persists past that backstop the ` +
        `reclaim itself is failing, and an operator can force it via the plugin's ` +
        `recover-aggregate-firing route.`,
    );
  }
  const firingToken = firingClaim.token;
  // BLO-33168: set only where this pass genuinely applied its decision, and
  // read in the `finally` AFTER the fence release — so a throw from the body or
  // from the release itself leaves no replay marker and the retry does the work
  // in full.
  let firingApplied = false;

  try {
    if (existing && existing.paperclipIssueId) {
      // Re-fire: refresh body (drill-in URLs may carry a fresh time range) and
      // re-open if the plugin previously auto-cancelled it on resolve, or if an
      // operator's close has aged past the suppression window (BLO-24234).
      let tracked = existing;
      // BLO-42850: rendered from the aggregate's active members, not from this
      // one alert. A plain read, so it sits ahead of the ownership barrier
      // below with the other reads; `describeAggregate` swallows its own read
      // failure and hands back the single-alert body, so this cannot fail a
      // delivery that would otherwise have succeeded.
      const describeOnto = async (issueId: string) =>
        (await describeAggregate(
          ctx,
          // Same company the member write below uses. `companyId` and
          // `existing.paperclipCompanyId` agree on every live path, but reading
          // members under one and writing them under the other is the kind of
          // skew that only shows up on the row nobody is looking at.
          existing.paperclipCompanyId,
          aggregateKey,
          issueId,
          alert,
          buildIssueDescription(alert),
        )) ?? buildIssueDescription(alert);
      // For the row this fingerprint is tracked on. A rebind below lands on a
      // different row and re-renders for it — another plain DB read, next to
      // the `findActiveAggregateIssue` read that found that row.
      const newDescription = await describeOnto(existing.paperclipIssueId);
      // Carried out of the try so the state write below records what actually
      // happened. A decision the RPC then failed to apply must not be persisted
      // as applied — otherwise a transient issues.update outage would bank the
      // suppression anchor (or clear it) on the strength of a call that never
      // landed, and the next re-fire would reason from a fiction.
      let decision: RefireDecision = { kind: "issue_missing" };
      let decisionApplied = false;
      // Set once the row is known to be live; woken after the owner retrofit,
      // whether or not the rest of the re-sync succeeds.
      let parked: { row: IssueReference; returned: boolean } | null = null;
      try {
        const issue = await ctx.issues.get(
          existing.paperclipIssueId,
          existing.paperclipCompanyId,
        );
        // BLO-24177: a terminal severity never consults `decideRefire`. That
        // helper reads any `done`/`cancelled` row as an *operator* close
        // (BLO-24234), which would mute this fingerprint for the suppression
        // window and then re-open it as `todo` once the window expired —
        // re-manufacturing exactly the agent-actionable row this exists to
        // prevent. A terminal close is the plugin's own doing, not an
        // operator's, so there is no operator intent to honour and no
        // suppression anchor to bank.
        decision = terminal
          ? issue
            ? { kind: "refresh" }
            : { kind: "issue_missing" }
          : decideRefire(
              issue,
              existing,
              config,
              Date.now(),
              // Read before the member upsert below clears our `resolved_at`.
              issue && (issue.status === "done" || issue.status === "cancelled")
                ? await clearedAtForClose(ctx, existing.paperclipCompanyId, aggregateKey, existing, issue)
                : null,
            );

        // Barrier before the first issue mutation. Placed *after* the reads
        // above so the window between proving ownership and acting on it holds
        // no RPC of our own: everything from here to `upsertAggregateMember` is
        // a write, and a predecessor displaced before this point performs none
        // of them. The reads are unguarded on purpose — they mutate nothing.
        await assertFiringGeneration(ctx, companyId, aggregateKey, firingToken);

        // BLO-68340: only for an instance that went away and came back; one that
        // never resolved is state the owner already parked over. A row closed
        // for less than one escalation interval is a flap. The age is the row's
        // own close, not this instance's resolve: a sibling may close it later.
        // A null `resolvedAt` with `plugin_resolved` is a re-open that failed on
        // an earlier delivery.
        let returned = false;
        if (issue && decision.kind === "reopen") {
          const closedAt =
            (issue.status === "done" ? issue.completedAt : issue.cancelledAt) ?? existing.resolvedAt;
          returned = existing.resolvedAt
            ? Date.now() - new Date(closedAt!).getTime() > (escalationDeadlineMs(alert, config) ?? Infinity)
            : decision.reason === "plugin_resolved";
        }
        if (!terminal && issue && decision.kind === "refresh" && existing.resolvedAt) {
          parked = { row: issue as IssueReference, returned };
        }

        if (terminal && issue) {
          // Never agent-actionable, regardless of the row's prior status —
          // route straight to `done` instead of reopening as `todo`, so
          // stranded-issue recovery and orphan sweeps never see it as unowned
          // work. Still touch the row on every re-fire (whether it is already
          // terminal or not) so `updatedAt` keeps proving the in-cluster
          // delivery leg accepts POSTs — the row stays live evidence, it just
          // never becomes work.
          await ctx.issues.update(
            existing.paperclipIssueId,
            {
              ...(issue.status !== "done" ? { status: "done" as const } : {}),
              description: composeDescription(newDescription, issue),
              assigneeAgentId: null,
              assigneeUserId: null,
            },
            existing.paperclipCompanyId,
            undefined,
            { fencing: firingFence(companyId, aggregateKey, firingToken) },
          );
        } else if (decision.kind === "reopen") {
          // A different firing in this aggregate may already have created a
          // live winner while this fingerprint was closed. Rebind to that
          // winner before reopening our own row, which avoids resurrecting a
          // cancelled aggregate member.
          //
          // BLO-42853: this used to guard the `plugin_resolved` reason only.
          // `suppression_expired` did a bare `issues.update(… status: "todo")`
          // with no lookup and no catch, so a held aggregate slot turned it
          // into an `issues_active_alertmanager_aggregate_creation_uq`
          // violation that the enclosing catch swallowed as `Failed to re-sync
          // … on re-fire` — the row stayed closed, the delivery was acked, and
          // the fingerprint lost its wake path for good. Both reasons need the
          // same rebind; only their side effects differ.
          //
          // Returns the row the alert ended up on when that is NOT our own row,
          // else `null` for "reopened in place".
          const rebindOrReopen = async (): Promise<IssueReference | null> => {
            const takeOver = async (target: IssueReference) => {
              await ctx.issues.update(
                target.id,
                {
                  description: composeDescription(
                    await describeOnto(target.id),
                    // The target row's own notes, not ours: this body is being
                    // published onto a DIFFERENT row than `existing`. Passed as
                    // the ROW so a truncated list projection is refused rather
                    // than read as "no notes" (PEN-6796).
                    target,
                  ),
                },
                existing.paperclipCompanyId,
                undefined,
                { fencing: firingFence(companyId, aggregateKey, firingToken) },
              );
              // A rebound-to row never closed, so only a severity rise counts.
              parked = { row: target, returned: false };
              await ctx.metrics.write("alertmanager.aggregate.rebound", 1, {
                alertname,
                severity,
              });
              return target;
            };
            const winner = await findActiveAggregateIssue(
              ctx,
              existing.paperclipCompanyId,
              aggregateKey,
            );
            if (winner && winner.id !== existing.paperclipIssueId) {
              return takeOver(winner);
            }
            // BLO-40673: the resolve-time cancel drops the status but keeps the
            // row's blocker edges. Reopening to `todo` behind a live edge
            // gives a row that checkout refuses, while the escalation ladder
            // keeps paging its owner. Restore `blocked` so the edge stays the
            // row's wake path.
            const reopenStatus = (await hasLiveBlocker(ctx, existing.paperclipIssueId, existing.paperclipCompanyId))
              ? "blocked" as const
              : "todo" as const;
            try {
              await ctx.issues.update(
                existing.paperclipIssueId,
                {
                  status: reopenStatus,
                  description: composeDescription(newDescription, issue),
                },
                existing.paperclipCompanyId,
                undefined,
                { fencing: firingFence(companyId, aggregateKey, firingToken) },
              );
              parked = { row: issue as IssueReference, returned };
              return null;
            } catch (err) {
              // A competing firing can win the aggregate between the lookup
              // and this update. Re-read the winner before surfacing the
              // original error so the retry follows the active issue.
              const reboundIssue = await findActiveAggregateIssue(
                ctx,
                existing.paperclipCompanyId,
                aggregateKey,
              );
              if (!reboundIssue || reboundIssue.id === existing.paperclipIssueId) {
                throw err;
              }
              return takeOver(reboundIssue);
            }
          };

          const reboundTo = await rebindOrReopen();
          if (reboundTo) tracked = rebindAlertState(existing, reboundTo);

          if (decision.reason === "plugin_resolved") {
            if (!reboundTo) {
              await ctx.metrics.write("alertmanager.firing.reopened", 1, {
                alertname,
                severity,
              });
            }
          } else {
            // Say why the close did not stick, on whichever row now carries
            // the alert — an operator who closed this yesterday needs to know
            // it is still firing, not that something ignored them. On a rebind
            // the closed row is NOT what reopened, so it does not get the
            // "this issue was closed by hand" text: that would be a false
            // statement about the live row and no statement at all about the
            // close.
            try {
              await ctx.issues.createComment(
                reboundTo ? reboundTo.id : existing.paperclipIssueId,
                reboundTo
                  ? `paperclip-plugin-alertmanager: \`${alertname}\` has kept firing past the ${operatorSuppressionHoursLabel(config)} suppression window that followed a hand-close of issue ${existing.paperclipIssueId}. That issue stays closed; this one now tracks the alert.`
                  : `Re-opened by paperclip-plugin-alertmanager: this issue was closed by hand, but \`${alertname}\` has kept firing past the ${operatorSuppressionHoursLabel(config)} suppression window. Closing it again will suppress it for another window; silence the alert rule itself if it should stop paging.`,
                existing.paperclipCompanyId,
                { fencing: firingFence(companyId, aggregateKey, firingToken) },
              );
            } catch (commentErr) {
              // The re-open/rebind is the load-bearing half and has already
              // landed.
              ctx.logger.warn(
                `Re-opened issue ${tracked.paperclipIssueId} after suppression expiry but could not post the explanatory comment: ${String(commentErr)}`,
              );
            }
            await ctx.metrics.write("alertmanager.firing.suppression_expired", 1, {
              alertname,
              severity,
            });
          }
        } else if (decision.kind === "refresh") {
          await ctx.issues.update(
            existing.paperclipIssueId,
            { description: composeDescription(newDescription, issue) },
            existing.paperclipCompanyId,
            undefined,
            { fencing: firingFence(companyId, aggregateKey, firingToken) },
          );
        } else if (decision.kind === "suppressed") {
          // The whole point of BLO-24234: this path used to be entirely silent,
          // emitting only `firing.deduped` — indistinguishable from a healthy
          // re-fire against an open issue. A muted fingerprint must be visible
          // as muted, every time it fires, or nobody can tell that a delivered
          // page produced no actionable artifact.
          if (decision.firstObservation) {
            ctx.logger.warn(
              `Alert ${alertname} (${alert.fingerprint}) re-fired against operator-closed issue ${existing.paperclipIssueId}; suppressing re-open until ${suppressionExpiryLabel(decision.suppressedAt, config)}`,
            );
          } else {
            ctx.logger.info(
              `Alert ${alertname} (${alert.fingerprint}) still suppressed by operator close of issue ${existing.paperclipIssueId} (until ${suppressionExpiryLabel(decision.suppressedAt, config)})`,
            );
          }
          await ctx.metrics.write("alertmanager.firing.suppressed", 1, {
            alertname,
            severity,
          });
        } else {
          // `issues.get` returned nothing — the issue was hard-deleted out from
          // under the state row. Previously this fell through both branches in
          // silence; say so, since the fingerprint is now tracking a ghost.
          ctx.logger.warn(
            `Alert ${alertname} (${alert.fingerprint}) re-fired but its tracked issue ${existing.paperclipIssueId} could not be read; leaving state intact`,
          );
          await ctx.metrics.write("alertmanager.firing.issue_missing", 1, {
            alertname,
            severity,
          });
        }
        decisionApplied = true;
      } catch (err) {
        // Losing the generation is not a re-sync failure to be tolerated: this
        // delivery no longer owns the aggregate, so it must not fall through to
        // the state write and event emission below on the strength of a
        // decision it was never entitled to apply.
        if (err instanceof AggregateGenerationLostError) throw err;
        ctx.logger.warn(
          `Failed to re-sync existing issue ${existing.paperclipIssueId} on re-fire: ${String(err)}`,
        );
        // BLO-24177: for a terminal severity the re-sync IS the whole delivery
        // — it is what keeps the row `done` and unassigned. Swallowing the
        // failure here would acknowledge a delivery that left an
        // agent-actionable row behind, so fail it and let Alertmanager retry.
        if (terminal) throw err;
      }

      // BLO-40764: re-read the configured owner and apply it if this row still
      // has no agent. Gated on a decision we actually applied and on the two
      // kinds that leave a live row behind: `suppressed` must not be touched
      // (an operator closed it deliberately), `issue_missing` has no row, and a
      // terminal severity is forced unassigned above by BLO-24177. Placed after
      // the decision so the retrofit lands on the post-rebind target.
      if (
        !terminal &&
        decisionApplied &&
        (decision.kind === "refresh" || decision.kind === "reopen")
      ) {
        // Tolerated like the re-sync above: a failed retrofit must not abort
        // the member/state writes below — the `resolvedAt` clear and the ladder
        // restart — any more than a failed description refresh does. Only a
        // lost generation is fatal.
        try {
          const retrofit = await retrofitAggregateOwner(
            ctx,
            config,
            alert,
            tracked.paperclipCompanyId,
            aggregateKey,
            firingToken,
            tracked.paperclipIssueId,
            null,
            rosterMemo,
          );
          if (retrofit) {
            // Take the retrofit verbatim: it is the row's full post-patch owner
            // state, so `??` here would resurrect a user the patch just cleared
            // (BLO-42811).
            tracked = {
              ...tracked,
              assigneeAgentId: retrofit.assigneeAgentId,
              assigneeUserId: retrofit.assigneeUserId,
            };
          }
        } catch (err) {
          if (err instanceof AggregateGenerationLostError) throw err;
          ctx.logger.warn(
            `Failed to retrofit owner onto issue ${tracked.paperclipIssueId} on re-fire: ${String(err)}`,
          );
        }
      }

      if (parked) {
        await wakeParkedRow(ctx, config, companyId, parked.row, alert, parked.returned, aggregateKey, firingToken);
      }

      // BLO-42259: a flap that resolved inside the cover close hold must put
      // this alert back to an unresolved cover member, or the cover closes at
      // hold expiry while the alert is firing again. Tolerated like the
      // retrofit above: a failure here degrades to the pre-hold behaviour.
      if (!terminal) {
        try {
          await reopenOpenCoverMembership(ctx, existing.paperclipIssueId);
        } catch (err) {
          ctx.logger.warn(
            `Failed to reopen cover membership for issue ${existing.paperclipIssueId} on re-fire: ${String(err)}`,
          );
        }
      }

      // Ladder restart keeps its original trigger — the alert going
      // resolved → firing — which is independent of the issue's status: an
      // operator may have re-opened the issue by hand, in which case the branch
      // above is a plain `refresh` but `handleResolved` has still left
      // `nextEscalationAt` null and `escalationComplete` true. Gating this on
      // the re-open would silently disarm escalation for exactly that case.
      //
      // A suppression-expiry re-open is the one new trigger: the ladder has
      // been frozen for the whole suppression window, so the now-visible issue
      // needs a live deadline or it will never page anyone.
      const suppressionExpiryReopen =
        decisionApplied &&
        decision.kind === "reopen" &&
        decision.reason === "suppression_expired";
      const ladderRestart = Boolean(existing.resolvedAt) || suppressionExpiryReopen;
      // Only a decision we actually applied may move the anchor. `issue_missing`
      // preserves it: the issue was unreadable, so we learned nothing about
      // whether the operator's close still stands, and dropping the anchor would
      // restart the whole window on the next readable re-fire.
      const suppressionAnchor =
        !decisionApplied || decision.kind === "issue_missing"
          ? (existing.operatorSuppressedAt ?? null)
          : decision.kind === "suppressed"
            ? decision.suppressedAt
            : null;
      // BLO-31736: same rule, same reason, for the closure-authorship record.
      // A firing delivery that applied a decision has observed the issue's
      // status first-hand, so whatever close we had recorded is spent — we
      // either re-opened the row or judged the close to be someone else's.
      // Writing `null` there is what makes BLO-24234's suppression reachable
      // on the *next* re-fire for an alert that has resolved before: a later
      // hand-cancel of this row is then read as the operator close it is,
      // rather than inheriting our stale authorship.
      //
      // `issue_missing` and a failed RPC learn nothing, so they must leave an
      // explicit record alone. Clearing on those would let one transient
      // `issues.get` failure convert our own close into an apparent operator
      // close and mute a live recurring alert for a whole suppression window —
      // the failure direction this ticket exists to remove, arriving from the
      // other side.
      //
      // A row with no record (`undefined`: legacy, or an aggregate member that
      // deferred its close to a sibling) has that same exposure one field
      // over, because `closedByPlugin` falls back to `resolvedAt` for it — and
      // `resolvedAt` is cleared unconditionally below. So carry the inference
      // across as a recorded value instead of freezing the field it is read
      // from: this writes exactly what `closedByPlugin` would have concluded
      // from the row as it stood, and the next applied delivery replaces it.
      const pluginClosureUpdate: Partial<Pick<AlertStateRecord, "pluginClosedAt">> =
        !decisionApplied || decision.kind === "issue_missing"
          ? existing.pluginClosedAt === undefined
            ? { pluginClosedAt: existing.resolvedAt }
            : {}
          : { pluginClosedAt: null };
      // `resolvedAt` is NOT under that rule. It means "the alert is currently
      // cleared", which a firing delivery disproves whether or not its issue
      // read succeeded — and the escalation sweep (`advanceIssueLadder` in
      // escalation.ts) bails on a truthy `resolvedAt` before any rung.
      // Preserving it on a not-applied delivery left an open, firing issue
      // un-escalatable until the next delivery that did apply, i.e. one
      // `repeat_interval` of paging nobody, with nothing logged. Hence the
      // unconditional clear in the literal below.

      // PEN-7554: a re-open that did not land, or a row we could not read,
      // must still know on the retry that the alert had cleared. A refresh
      // that failed saw the row open, so there is no close to judge. A later
      // failure keeps the first clear and moves `firedAt` only if the alert
      // cleared again, so a repeat failure cannot mute a close it covered.
      let unappliedClear: AlertStateRecord["unappliedClear"] = null;
      if (decision.kind === "issue_missing" || (!decisionApplied && decision.kind !== "refresh")) {
        const clearedAt = await rowClearedAt(
          ctx,
          existing.paperclipCompanyId,
          aggregateKey,
          existing.paperclipIssueId,
          existing.resolvedAt,
        );
        unappliedClear = clearedAt
          ? { clearedAt: existing.unappliedClear?.clearedAt ?? clearedAt, firedAt: nowIso }
          : (existing.unappliedClear ?? null);
      }

      await upsertAggregateMember(
        ctx,
        tracked.paperclipCompanyId,
        aggregateKey,
        tracked.paperclipIssueId,
        alert.fingerprint,
        firingToken,
        alert,
      );

      const updated: AlertStateRecord = {
        ...tracked,
        // BLO-24177: the row above was just forced unassigned, so the state
        // record must agree — otherwise the next resolve/escalation read would
        // wake an owner this severity is never allowed to have.
        assigneeUserId: terminal ? null : tracked.assigneeUserId,
        assigneeAgentId: terminal ? null : tracked.assigneeAgentId,
        aggregateKey,
        alertname,
        severity,
        lastFiredAt: nowIso,
        resolvedAt: null,
        unappliedClear,
        ...pluginClosureUpdate,
        operatorSuppressedAt: suppressionAnchor,
        nextEscalationAt: ladderRestart
          ? (() => {
              const delay = escalationDeadlineMs(alert, config);
              return delay === null ? null : new Date(Date.now() + delay).toISOString();
            })()
          : existing.nextEscalationAt,
        escalationAttempt: ladderRestart ? 0 : existing.escalationAttempt,
        escalationComplete: ladderRestart ? false : existing.escalationComplete,
        escalationIntervalMs: ladderRestart
          ? escalationDeadlineMs(alert, config)
          : (existing.escalationIntervalMs ?? escalationDeadlineMs(alert, config)),
      };
      // Fenced, like the member write above and for the same reason. Winning
      // `upsertAggregateMember` proves ownership *at that statement*, not for
      // the rest of the delivery: a steal committing right after it would
      // otherwise let this displaced worker overwrite the aggregate's alert
      // state with its own stale view. The host holds the generation lock to
      // commit, so the steal and this write cannot interleave.
      await ctx.state.set(stateRef, updated, {
        fencing: firingFence(companyId, aggregateKey, firingToken),
      });
      // BLO-33168: eligible for the replay marker only if this pass actually
      // applied its decision against a readable issue. The predicate is the one
      // already used for `suppressionAnchor` and `pluginClosureUpdate` directly
      // above, and for the same reason: a failed `issues.get` or a vanished
      // issue learned nothing, so the issue-side work is still owed and a later
      // delivery must do it. Marking those complete would skip the delivery
      // that re-opens the row (BLO-31736).
      //
      // `suppressed` is excluded too, for a different reason: it is the one
      // decision whose successor depends on a wall-clock boundary rather than
      // on what the delivery carries. Suppression expiry is evaluated only per
      // delivery, so if it falls inside the replay window a skipped delivery
      // would miss the `suppression_expired` re-open — leaving the issue
      // terminal and its ladder frozen until a delivery lands outside the
      // window, up to one `repeat_interval` later. The branch writes nothing
      // to the issue, so this gives back only the fence claim, on a rare
      // population.
      firingApplied =
        decisionApplied &&
        decision.kind !== "issue_missing" &&
        decision.kind !== "suppressed";

      // Same generation, re-read immediately before dispatch — but an
      // ownership *check*, not a fence, and named accordingly. It stops a
      // displaced predecessor announcing a re-fire in the common case, where
      // the displacement happened long before this point. It does not make
      // delivery authoritative: a steal landing between the check and the
      // fan-out still delivers. The host stamps this generation onto the
      // delivered event as `event.ownership` (BLO-31113); a subscriber in this
      // plugin must pass that as `fencing` on whatever it does with the event,
      // which is where the generation is actually enforced. Nothing in this
      // repo subscribes to it today. See `PluginEventOwnershipCheck`.
      await ctx.events.emit(
        "alertmanager.alert.firing",
        tracked.paperclipCompanyId,
        {
          fingerprint: alert.fingerprint,
          alertname,
          severity,
          labels: alert.labels,
          annotations: alert.annotations,
          paperclipIssueId: tracked.paperclipIssueId,
          assigneeUserId: updated.assigneeUserId,
          assigneeAgentId: updated.assigneeAgentId ?? null,
          reFired: true,
        },
        { ownershipCheck: firingFence(companyId, aggregateKey, firingToken) },
      );
      await ctx.metrics.write("alertmanager.firing.deduped", 1, {
        alertname,
        severity,
      });
      return;
    }

  // Creation floor. Deliberately placed *after* the re-fire branch above and
  // before creation only: an `info` alert that already owns an issue (filed
  // before this floor existed) keeps being refreshed, and `handleResolved`
  // still closes it. Gating the whole delivery instead would strand those
  // legacy issues open forever, which is the resolution behavior this ticket
  // explicitly excludes from scope.
  //
  // Reads the `severity` already computed above rather than re-reading the
  // label: two normalizations of one value drift the moment either changes.
  if (severity.trim().toLowerCase() === "info") {
    ctx.logger.info(
      `Alertmanager: ${alertname} is below the issue creation floor (severity=info)`,
    );
    try {
      await ctx.metrics.write("alertmanager.webhook.below_issue_floor", 1, {
        alertname,
        severity: "info",
      });
    } catch (metricErr) {
      // Best-effort: this drop is permanent policy, already decided. Letting a
      // metrics outage throw would mark the delivery failed and make
      // Alertmanager retry an alert we will drop identically every time.
      ctx.logger.error(
        `paperclip-plugin-alertmanager: failed to record issue floor metric for ${alert.fingerprint}: ${String(metricErr)}`,
      );
    }
    return;
  }

  // First time we've seen this fingerprint — create a new issue. `companyId` is
  // already resolved and non-empty; it scoped the state read above.
  let retainedIssue = await findActiveAggregateIssue(ctx, companyId, aggregateKey);
  // BLO-24177: a terminal-severity alert is never agent-actionable, so
  // owner-map and issue-route resolution are skipped entirely rather than
  // resolved and then discarded — no assignee or route should ever apply to it.
  const issueRouteResolution = terminal
    ? { route: null, source: null }
    : resolveIssueRoute(alert, config.issueRouteMap);
  const issueRoute = issueRouteResolution.route;
  const routeAssigneeAgentId = nonEmptyString(issueRoute?.assigneeAgentId);
  const routeHasAssigneeUserId = Object.prototype.hasOwnProperty.call(
    issueRoute ?? {},
    "assigneeUserId",
  );
  const routeAssigneeUserId = routeHasAssigneeUserId
    ? nonEmptyString(issueRoute?.assigneeUserId ?? undefined)
    : undefined;
  let createAssigneeAgentId: string | undefined;
  let createAssigneeUserId: string | undefined;
  // The guard could not read the roster, so a dropped agent may be fine.
  let assigneeRosterDegraded = false;
  // One roster read shared by the assignee guard and the named-fallback leg.
  const loadRoster = companyRosterLoader(ctx, companyId, rosterMemo);
  let assigneeResolutionSource = "aggregate-winner";
  let resolvedTarget = "(aggregate-winner)";
  if (!retainedIssue && !terminal) {
    const { assigneeUserId, assigneeAgentId, resolution } =
      await resolveAssigneeUserId(ctx, alert, config.ownerMap);
    const ownerOverride =
      resolution.source === "label-override" ||
      resolution.source === "annotation-override";
    // BLO-26613: never hand a new issue to an agent that can't act on it —
    // see resolveInvokableAssigneeAgentId. Applied to the already-chosen agent,
    // so precedence is decided first: a dropped *route* agent does not fall
    // back to the owner-map agent — the route wins, and resolution goes
    // straight to the human / named-fallback legs below (the fallback is
    // invokability-checked in its own right).
    const assigneeGuard = await resolveInvokableAssigneeAgentId(
      ctx,
      companyId,
      ownerOverride ? assigneeAgentId : routeAssigneeAgentId ?? assigneeAgentId,
      { alertname, severity },
      loadRoster,
    );
    createAssigneeAgentId = assigneeGuard.agentId;
    assigneeRosterDegraded = assigneeGuard.degraded === true;
    // Keyed off the post-guard id, so a dropped agent does not also discard a
    // resolvable human owner.
    createAssigneeUserId = createAssigneeAgentId
      ? undefined
      : ownerOverride
        ? assigneeUserId
        : routeHasAssigneeUserId
          ? routeAssigneeUserId
          : assigneeUserId;
    assigneeResolutionSource = resolution.source;
    resolvedTarget =
      resolution.agentId
        ? `agent:${resolution.agentId}`
        : resolution.email ?? "(none)";
  }
  const fallbackResolution =
    terminal || retainedIssue || createAssigneeAgentId || createAssigneeUserId
      ? undefined
      : await resolveFallbackAgentId(
          ctx,
          companyId,
          config.fallbackAgentName,
          loadRoster,
        );
  const fallbackAssigneeAgentId = fallbackResolution?.agentId;
  const finalAssigneeAgentId = createAssigneeAgentId ?? fallbackAssigneeAgentId;
  // BLO-24177: the ownerless-creation refusal below exists to stop a real alert
  // landing with nobody paged. A terminal severity is the one case where an
  // ownerless row is the *intended* outcome, so it is exempt — without this the
  // fallback-owner guard would throw on every Watchdog delivery and the
  // heartbeat evidence row would never be created at all.
  if (!terminal && !retainedIssue && !finalAssigneeAgentId && !createAssigneeUserId) {
    // Only `terminated` / wrong-name / genuinely-ambiguous is unfixable by
    // retrying. A `paused` or `pending_approval` fallback owner becomes
    // invokable without anyone editing config, and Alertmanager's retry window
    // is the only thing that lets the alert land within minutes of that rather
    // than waiting out a whole `repeat_interval`. Absent a classification we
    // take the transient branch: a needless retry burst is survivable, a
    // wrongly-dropped alert is not.
    //
    // A degraded assignee-guard read overrides a permanent fallback refusal: the
    // dropped agent was never shown to be bad, so a retry may well assign it.
    // Without this, the default config (`fallbackAgentName: ""`) turned a
    // transient `agents.list` fault on a route-map agent into a 200 drop
    // (Ally review 5475541309).
    const isPermanent =
      fallbackResolution?.refusal === "permanent" && !assigneeRosterDegraded;
    ctx.logger.warn(
      `Cannot create issue for ${alertname}: fallbackAgentName is missing, invalid, or ambiguous (${
        isPermanent ? "permanent" : "transient"
      })`,
    );
    try {
      // `refusal` splits the two outcomes this metric otherwise conflates: a
      // permanent refusal is dropped at 200 and will not be retried, a
      // transient one keeps Alertmanager's retry window. Without the label an
      // operator has to join this series against
      // `alertmanager.alert.permanent_error` to tell "gone until someone edits
      // config" from "retrying, may still land". Two values, so no meaningful
      // cardinality cost.
      await ctx.metrics.write("alertmanager.owner.fallback_failed", 1, {
        alertname,
        severity,
        refusal: isPermanent ? "permanent" : "transient",
      });
    } catch (metricErr) {
      // Best-effort, matching the severity-floor and opt-out drops above. On the
      // permanent branch this is load-bearing: letting a metrics outage throw
      // would surface a *metrics* error instead of `PermanentAlertError`, the
      // per-alert catch would push the fingerprint, and the delivery would 502
      // — reinstating exactly the doomed retry burst this path removes, and
      // taking the rest of the batch down with it.
      ctx.logger.error(
        `paperclip-plugin-alertmanager: failed to record fallback owner metric for ${alert.fingerprint}: ${String(metricErr)}`,
      );
    }
    const message = `Fallback owner resolution failed for ${alertname}; refusing ownerless issue creation`;
    throw isPermanent ? new PermanentAlertError(message) : new Error(message);
  }
  const routeProjectId = nonEmptyString(issueRoute?.projectId);
  const routeGoalId = nonEmptyString(issueRoute?.goalId);
  const routeStatus = issueRoute?.status;
  // BLO-24177: terminal severities always create `done` — never left `todo`
  // where stranded-issue recovery and orphan sweeps would eventually assign
  // it, resuming exactly the loop this exists to break.
  const createStatus = terminal ? "done" : routeStatus;
  const resolvedAssignee =
    finalAssigneeAgentId ?? createAssigneeUserId ?? "(no assignee)";
  ctx.logger.debug(
    terminal
      ? `Owner resolution for ${alertname}: skipped (terminal severity "${severity}", BLO-24177)`
      : `Owner resolution for ${alertname}: ${assigneeResolutionSource} → ${resolvedTarget} → ${resolvedAssignee}`,
  );
  if (issueRouteResolution.source) {
    ctx.logger.debug(
      `Issue route for ${alertname}: ${issueRouteResolution.source.labelKey}=${issueRouteResolution.source.labelValue}`,
    );
  }

  const title = buildIssueTitle(alert);
  // BLO-42850: for a brand-new aggregate this has one member — `alert` itself —
  // so it renders exactly as it did before. For a fingerprint JOINING an
  // existing aggregate it renders the whole active set, which is what the
  // `!created` refresh below publishes onto the retained row.
  const description =
    (await describeAggregate(
      ctx,
      companyId,
      aggregateKey,
      retainedIssue?.id ?? null,
      alert,
      buildIssueDescription(alert),
    )) ?? buildIssueDescription(alert);
  const { priority, ignoredValue } = resolveAlertPriority(
    alert,
    config.severityToPriority,
  );
  if (ignoredValue !== undefined) {
    // BLO-20576: the value exists to override a default this plugin lowered, so
    // "I set paperclip_priority and nothing happened" is a likely support path.
    // Silently ignoring it makes a typo indistinguishable from an absent value.
    // Same handling as a malformed `paperclip_issue`, except the alert is still
    // filed — only the override is dropped. The `label` dimension separates the
    // two on the shared metric: this one is non-lossy, that one drops the alert.
    //
    // `priority` is written when this delivery creates the issue. An already-open
    // aggregate issue (retained here or found after losing the creation claim
    // below) keeps its own unless `wakeParkedRow` raises a parked one, so the
    // log must not claim otherwise.
    ctx.logger.warn(
      `paperclip-plugin-alertmanager: ignoring paperclip_priority "${ignoredValue}" on ${alertname} (${alert.fingerprint}); must be one of ${ISSUE_PRIORITIES.join(", ")} — the severity map applies instead (priority=${priority} if this files a new issue; an already-open aggregate issue keeps its own priority unless it is parked and this instance outranks it)`,
    );
    try {
      await ctx.metrics.write("alertmanager.alert.malformed", 1, {
        alertname,
        label: "paperclip_priority",
      });
    } catch (metricErr) {
      ctx.logger.error(
        `paperclip-plugin-alertmanager: failed to record malformed paperclip_priority metric for ${alert.fingerprint}: ${String(metricErr)}`,
      );
    }
  }

  const billingCode = alert.labels.billing_code ?? null;

  let created = retainedIssue === null;
  let issue = retainedIssue;
  // Same barrier as the re-fire path, before the creation path's own aggregate
  // side effects. Without it a displaced predecessor filed a brand-new issue
  // for an aggregate it no longer owned and only lost the race at the member
  // write below, leaving an orphan issue no member row and no resolver refers
  // to. All the owner/route resolution above is reads, so proving ownership
  // here rather than at the claim keeps the window free of our own RPCs.
  await assertFiringGeneration(ctx, companyId, aggregateKey, firingToken);
  if (!issue) {
    let claimToken: string | null = null;
    try {
      claimToken = await tryClaimAggregateCreation(ctx, companyId, aggregateKey);
      if (!claimToken) {
        const retained = await findActiveAggregateIssue(
          ctx,
          companyId,
          aggregateKey,
        );
        if (retained) {
          issue = retained;
          created = false;
        } else {
          throw new Error(
            `Alertmanager aggregate creation already in progress for ${aggregateKey}`,
          );
        }
      }
      if (!issue) {
        issue = await ctx.issues.create({
          companyId,
          fencing: firingFence(companyId, aggregateKey, firingToken),
          title,
          // PEN-6218: a brand-new row carries the marker and its banner from
          // its first byte, so the first agent to write on it is warned and
          // its notes survive the next sync. There is nothing to preserve yet.
          description: composeDescription(description, null),
          priority,
          originKind: ORIGIN_KIND,
          originId: alert.fingerprint,
          originFingerprint: aggregateKey,
          ...(routeProjectId ? { projectId: routeProjectId } : {}),
          ...(routeGoalId ? { goalId: routeGoalId } : {}),
          ...(createStatus ? { status: createStatus } : {}),
          ...(createAssigneeUserId ? { assigneeUserId: createAssigneeUserId } : {}),
          ...(finalAssigneeAgentId ? { assigneeAgentId: finalAssigneeAgentId } : {}),
          ...(billingCode ? { billingCode } : {}),
        });
      }
    } catch (err) {
      if (!isAggregateCreationConflict(err)) throw err;
      const retained = await findActiveAggregateIssue(
        ctx,
        companyId,
        aggregateKey,
      );
      if (!retained) throw err;
      issue = retained;
      created = false;
    } finally {
      if (claimToken) {
        try {
          await releaseAggregateCreationClaim(
            ctx,
            companyId,
            aggregateKey,
            claimToken,
          );
        } catch (releaseErr) {
          ctx.logger.warn(
            `paperclip-plugin-alertmanager: failed to release aggregate creation claim for ${aggregateKey}: ${String(releaseErr)}`,
          );
        }
      }
    }
  }
  // BLO-40764: the other half of the create-only gate. A *new* fingerprint that
  // joins an existing aggregate row skips owner resolution entirely — the code
  // above records `assigneeResolutionSource = "aggregate-winner"` in as many
  // words — so the winner keeps whatever owner it was created with forever.
  // Retrofit here, on the same terms as the re-fire path.
  //
  // Tolerated exactly like the re-fire call site: a failed retrofit must not
  // abort the delivery. Unguarded, any throw here propagates to `handleWebhook`,
  // which classifies everything but `PermanentAlertError` as transient and
  // re-throws `AlertDeliveryIncompleteError` for the WHOLE batch — so one row
  // the host refuses to write destroys every unrelated alert batched alongside
  // it. That amplifier is the expensive half of BLO-42811; clearing the user
  // above removes the trigger we measured, this removes the amplification.
  // Retrofit is best-effort by construction — it already returns `null` for
  // every "nothing to do" case, and `null` falls through to the row's existing
  // owner below, which is exactly the right state when no patch committed.
  // Only a lost generation stays fatal.
  let retrofit: { assigneeAgentId: string | null; assigneeUserId: string | null } | null =
    null;
  if (!created && !terminal) {
    try {
      retrofit = await retrofitAggregateOwner(
        ctx,
        config,
        alert,
        companyId,
        aggregateKey,
        firingToken,
        issue.id,
        issue,
        rosterMemo,
      );
    } catch (err) {
      if (err instanceof AggregateGenerationLostError) throw err;
      ctx.logger.warn(
        `Failed to retrofit owner onto issue ${issue.id} on aggregate join: ${String(err)}`,
      );
    }
  }
  // A non-null `retrofit` is the row's full post-patch owner state, so it is
  // read whole rather than coalesced field-by-field (BLO-42811).
  const effectiveAssigneeUserId = created
    ? createAssigneeUserId ?? null
    : retrofit
      ? retrofit.assigneeUserId
      : issue.assigneeUserId ?? null;
  const effectiveAssigneeAgentId = created
    ? finalAssigneeAgentId ?? null
    : retrofit
      ? retrofit.assigneeAgentId
      : issue.assigneeAgentId ?? null;

  const record: AlertStateRecord = {
    paperclipIssueId: issue.id,
    paperclipCompanyId: companyId,
    aggregateKey,
    assigneeUserId: effectiveAssigneeUserId,
    assigneeAgentId: effectiveAssigneeAgentId,
    alertname,
    severity,
    firstSeenAt: alert.startsAt || nowIso,
    lastFiredAt: nowIso,
    resolvedAt: null,
    // BLO-31736: a freshly tracked fingerprint has no close of ours behind it.
    // Explicit rather than `undefined` so a new row never enters the legacy
    // `resolvedAt` authorship fallback.
    pluginClosedAt: null,
    nextEscalationAt: (() => {
      const delay = escalationDeadlineMs(alert, config);
      return delay === null ? null : new Date(Date.now() + delay).toISOString();
    })(),
    escalationAttempt: 0,
    escalationComplete: false,
    escalationIntervalMs: escalationDeadlineMs(alert, config),
  };
  await upsertAggregateMember(
    ctx,
    companyId,
    aggregateKey,
    issue.id,
    alert.fingerprint,
    firingToken,
    alert,
  );
  // BLO-68340: before anything else can throw; a retry reads this member as
  // already joined and would not announce it.
  if (!created && !terminal) {
    await wakeParkedRow(ctx, config, companyId, issue, alert, false, aggregateKey, firingToken);
  }
  // BLO-42850: a fingerprint joining an existing aggregate used to update
  // nothing on the retained row — owner retrofit aside, the body was left
  // naming only whoever wrote it last, so the new member stayed invisible until
  // some later re-fire happened to redraw it. Publish the member list now.
  // Tolerated like the owner retrofit above: a stale body must not fail a
  // delivery whose member and state writes have already landed.
  if (!created) {
    try {
      await ctx.issues.update(
        issue.id,
        { description: composeDescription(description, issue) },
        companyId,
        undefined,
        { fencing: firingFence(companyId, aggregateKey, firingToken) },
      );
    } catch (err) {
      if (err instanceof AggregateGenerationLostError) throw err;
      ctx.logger.warn(
        `Failed to refresh aggregate description on issue ${issue.id} after ${alert.fingerprint} joined: ${String(err)}`,
      );
    }
  }
  // Fenced for the same reason as the re-fire path above: winning the member
  // write proves ownership at that statement only, and the creation path has
  // the same unguarded tail. Ally flagged this site specifically — a creation
  // delivery displaced right after the member upsert would otherwise publish
  // alert state and a firing event for an aggregate it no longer owns.
  await ctx.state.set(stateRef, record, {
    fencing: firingFence(companyId, aggregateKey, firingToken),
  });
  // BLO-33168: a freshly created issue applied its decision by construction.
  firingApplied = true;

  await ctx.events.emit(
    "alertmanager.alert.firing",
    companyId,
    {
      fingerprint: alert.fingerprint,
      alertname,
      severity,
      labels: alert.labels,
      annotations: alert.annotations,
      paperclipIssueId: issue.id,
      assigneeUserId: effectiveAssigneeUserId,
      assigneeAgentId: effectiveAssigneeAgentId,
      reFired: !created,
    },
    { ownershipCheck: firingFence(companyId, aggregateKey, firingToken) },
  );

  await ctx.activity.log({
    companyId,
    message: created
      ? `Alertmanager: created issue for firing alert "${alertname}" (severity=${severity})`
      : `Alertmanager: attached firing alert "${alertname}" to aggregate issue (severity=${severity})`,
    entityType: "issue",
    entityId: issue.id,
    metadata: {
      fingerprint: alert.fingerprint,
      aggregateKey,
      created,
      assigneeResolutionSource,
      issueRouteSource: issueRouteResolution.source
        ? `${issueRouteResolution.source.labelKey}=${issueRouteResolution.source.labelValue}`
        : "no-match",
    },
  });

  if (!created) {
    await ctx.metrics.write("alertmanager.aggregate.joined", 1, {
      alertname,
      severity,
    });
  }

  await ctx.metrics.write("alertmanager.firing.handled", 1, {
    alertname,
    severity,
  });
  } catch (err) {
    // A decision is not replay-complete until every awaited tail operation
    // below the state write has succeeded. If one of those operations fails,
    // the fence can still be released in `finally`, but this delivery must be
    // retried instead of being suppressed by the replay cache.
    firingApplied = false;
    throw err;
  } finally {
    await finishAggregateFiring(ctx, companyId, aggregateKey, firingToken);
    // BLO-33168: reached only when the body AND the fence release both
    // succeeded — a throw from either skips it, so the retry does the work in
    // full. Placed after the release precisely because that is the first point
    // at which the pass is known complete; it writes no persisted state, so
    // unlike a stored marker it raises no generation-fencing question
    // (BLO-31036).
    if (firingApplied) {
      markFiringCommitted(ctx, companyId, alert, Date.now());
    }
  }
}

/**
 * §8.2 — alert cleared. If we have state for the fingerprint, close or
 * comment per `autoCloseOnResolve`. If not, log and drop.
 */
async function ensureResolutionComment(
  ctx: PluginContext,
  issueId: string,
  companyId: string,
  resolvedAt: string,
) {
  const body = `Alert resolved at ${resolvedAt}.`;
  const comments = await ctx.issues.listComments(issueId, companyId);
  if (comments.some((comment) => comment.body === body)) return;
  await ctx.issues.createComment(issueId, body, companyId);
}

/**
 * BLO-29908: the resolve-driven cancel pins both execution-lock columns to
 * `null`, so a row a live run holds fails the precondition instead of being
 * cancelled. `updateIssue` answers that with a 409 whose message is one of
 * three "…before the update could be applied" variants (checkout owner,
 * execution owner, or the in-transaction precondition catch-all).
 *
 * Matching the shared suffix is deliberate: those are the ONLY preconditions
 * this call sets, so any of them failing means exactly one thing — a lock
 * appeared or was already held. Anything else is a real fault and must
 * propagate so the delivery fails and Alertmanager retries, rather than being
 * silently reported as a withheld cancel.
 */
function isExecutionLockPreconditionFailure(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? "");
  return message.includes("before the update could be applied");
}

/**
 * Marker line keyed on the holding run, not on `resolvedAt`. A flapping
 * fingerprint resolves twice an hour (BLO-29905 / BLO-29393), so keying the
 * idempotency on the timestamp would append a near-identical comment on every
 * cycle. One notification per holding run is the useful signal: it tells the
 * run that its subject cleared, once.
 */
function cancelWithheldMarker(runId: string): string {
  return `<!-- alertmanager:cancel-withheld:${runId} -->`;
}

async function ensureCancelWithheldComment(
  ctx: PluginContext,
  issueId: string,
  companyId: string,
  resolvedAt: string,
  runId: string,
) {
  const marker = cancelWithheldMarker(runId);
  const comments = await ctx.issues.listComments(issueId, companyId);
  if (comments.some((comment) => comment.body.includes(marker))) return;
  const body = [
    marker,
    `**Alert resolved at ${resolvedAt} — auto-cancel withheld.**`,
    "",
    `This issue is held by execution run \`${runId}\`, so \`paperclip-plugin-alertmanager\` left`,
    "the status untouched rather than cancelling the row and clearing the execution lock.",
    "",
    "- The underlying alert is no longer firing. If your investigation is done, close this issue yourself:",
    "  a close made after the alert cleared does not mute it, and the next re-fire re-opens this issue.",
    "- If it has already started firing again, leave this open. Closing it then mutes re-fires for the",
    "  operator suppression window.",
    "- The lock is intact: nothing was released out from under the holding run.",
    "- Cancelling here is the holder's decision, not the bridge's ([BLO-29908](/BLO/issues/BLO-29908)).",
  ].join("\n");
  await ctx.issues.createComment(issueId, body, companyId);
}

export async function handleResolved(
  ctx: PluginContext,
  config: AlertmanagerPluginConfig,
  alert: AlertmanagerAlert,
  fenceWaitPolicy?: Partial<AggregateFenceWaitPolicy>,
  fenceWedgedMemo?: AggregateFenceWedgedMemo,
): Promise<void> {
  // Same scoping rule as handleFiring: without a company there is no namespace
  // to look in, and `recoverStateFromIssue` could not query either.
  const companyId = config.defaultCompanyId;
  if (!companyId) {
    ctx.logger.warn(
      `Cannot resolve alert ${alert.fingerprint}: defaultCompanyId not configured`,
    );
    return;
  }
  // BLO-33168: a resolve invalidates any firing-replay marker for this
  // fingerprint. Deliberately before the state read and the unknown-fingerprint
  // drop, so it runs even on the paths that return early: the cheap wrong
  // reading here is to leave a stale marker, which would let a firing delivery
  // arriving moments later skip the re-open and strand the alert on a closed
  // issue. Dropping a marker that was not there costs nothing.
  //
  // Keyed on `startsAt`, which a resolve carries unchanged from the firing
  // episode it ends, so this clears the entry that episode created.
  forgetFiringCommit(ctx, companyId, alert);

  const { ref: stateRef, record: stateRecord } = await readAlertState(
    ctx,
    companyId,
    alert.fingerprint,
  );
  const existing = stateRecord ?? (await recoverStateFromIssue(ctx, config, alert));
  if (!existing) {
    ctx.logger.info(
      `Alertmanager: resolved for unknown fingerprint ${alert.fingerprint}, dropping`,
    );
    return;
  }

  const resolvedAt = alert.endsAt || new Date().toISOString();
  const alertname = existing.alertname;
  const storedAggregateKey =
    existing.aggregateKey ??
    (await findAggregateMemberKey(
      ctx,
      existing.paperclipCompanyId,
      existing.paperclipIssueId,
      alert.fingerprint,
    ));
  const aggregateKey = storedAggregateKey ?? aggregateKeyForAlert(alert);
  const aggregateResolution = await resolveAggregateMember(
    ctx,
    existing.paperclipCompanyId,
    aggregateKey,
    existing.paperclipIssueId,
    alert.fingerprint,
    config.autoCloseOnResolve !== false,
    fenceWaitPolicy,
    fenceWedgedMemo,
  );
  let cancellationToken: string | null = null;
  let cancelWithheldForRunId: string | null = null;
  // BLO-31736: authorship, recorded rather than inferred. Flipped only on the
  // branch where our own `status: "cancelled"` patch actually landed, so the
  // next re-fire can tell our close from an operator's.
  let pluginCancelLanded = false;

  try {
    if (config.autoCloseOnResolve !== false) {
      if (aggregateResolution.disposition === "finalization-pending") {
        // PEN-4405. Two things changed here, and the second is the one that
        // makes this arm countable at all.
        //
        // 1. The phase is READ, not asserted. `is already finalizing` was a
        //    fixed string covering three different blocking phases, and on the
        //    2026-10-18 burst it was almost certainly wrong on all 138 lines:
        //    zero firing claims were refused that day, which is what `firing`
        //    stealing from `finalizing` looks like from the resolve side.
        //    `memberReattached` is reported separately because it is not
        //    contention at all — a live member re-attached, so this aggregate
        //    is simply no longer last-member-resolved.
        //
        // 2. It emits a metric. The firing arm has had
        //    `alertmanager.aggregate.fence_blocked` since BLO-32113; this arm
        //    had NOTHING, which is why six weeks of 502 investigation
        //    (PEN-2988) folded it into the firing arm's family and never
        //    separated it — there was no series that could have shown it
        //    moving while the firing arm sat flat. Same two-series split and
        //    the same reasoning as that comment: an occurrence count plus a
        //    summed age, never one duration-valued counter.
        //
        // `phase` stays an unpromoted tag, matching the firing arm: promoting
        // it would multiply this metric's combination count inside its own
        // per-name label budget and starve `aggregate_key`, which is the label
        // that names what is actually stuck.
        const blockedPhase = aggregateResolution.memberReattached
          ? "member-reattached"
          : (aggregateResolution.blockingPhase ?? "unknown");
        const blockedHeldMs = aggregateResolution.heldMs ?? null;
        try {
          const tags = {
            alertname,
            aggregate_key: aggregateKey,
            phase: blockedPhase,
          };
          await ctx.metrics.write("alertmanager.aggregate.finalization_blocked", 1, tags);
          // Skipped rather than zero-filled when unknown, for the reason the
          // firing arm gives: a zero would drag the mean down and misreport a
          // wedge as brief.
          if (blockedHeldMs !== null) {
            await ctx.metrics.write(
              "alertmanager.aggregate.finalization_blocked_age_s",
              Math.round(blockedHeldMs / 1000),
              tags,
            );
          }
        } catch (metricErr) {
          ctx.logger.error(
            `paperclip-plugin-alertmanager: failed to record blocked-finalization metric for ${alert.fingerprint}: ${String(metricErr)}`,
          );
        }
        throw new Error(
          aggregateResolution.memberReattached
            ? `Alertmanager aggregate ${aggregateKey} re-attached a live member while this ` +
              `resolution was in flight, so it is no longer last-member-resolved; retrying ` +
              `resolution delivery. This is not fence contention and waiting cannot clear it — ` +
              `the retry re-reads the membership and will defer to the surviving member.`
            : `Alertmanager aggregate ${aggregateKey} finalization is held in phase ` +
              `'${blockedPhase}' by a delivery in progress; ` +
              (blockedHeldMs === null
                ? ""
                : `held for ${Math.round(blockedHeldMs / 1000)}s; `) +
              `retrying resolution delivery after a full ` +
              `${fenceWaitPolicy?.budgetMs ?? AGGREGATE_FENCE_WAIT_BUDGET_MS}ms wait. ` +
              `A fence abandoned by a dead process is released automatically by its slot's ` +
              `next worker, and any phase held past the abandonment backstop is released by ` +
              `the next firing claim or the periodic fence sweep (reconcile-active-alerts, ` +
              `every 5 min). If it persists past that, an operator can release it via the ` +
              `plugin's recover-aggregate-firing route using its resolution token.`,
        );
      }
      // Old per-fingerprint records have no aggregate key or member row, so
      // retain their historical close behavior. Aggregate-tracked records are
      // fail-closed: a missing membership never authorizes cancellation.
      const shouldCancel =
        aggregateResolution.disposition === "last-member-resolved" ||
        (!storedAggregateKey && aggregateResolution.disposition === "no-membership");
      if (shouldCancel) {
        if (aggregateResolution.disposition === "last-member-resolved") {
          const resolutionToken = aggregateResolution.resolutionToken;
          if (
            !resolutionToken ||
            !(await beginAggregateCancellation(
              ctx,
              existing.paperclipCompanyId,
              aggregateKey,
              resolutionToken,
            ))
          ) {
            throw new Error(
              `Alertmanager aggregate ${aggregateKey} firing invalidated finalization; retrying resolution delivery`,
            );
          }
          cancellationToken = resolutionToken;
        }
        const issue = await ctx.issues.get(
          aggregateResolution.issueId,
          existing.paperclipCompanyId,
        );
        if (issue && issue.status !== "done" && issue.status !== "cancelled") {
          try {
            await ctx.issues.update(
              aggregateResolution.issueId,
              {
                status: "cancelled",
                // Do not cancel a row while a checkout or execution run owns
                // it. The host evaluates both preconditions atomically.
                expectedCurrentCheckoutRunId: null,
                expectedCurrentExecutionRunId: null,
              },
              existing.paperclipCompanyId,
            );
            pluginCancelLanded = true;
            // BLO-40673: stamp authorship HERE, not only at the commit point
            // below. Everything between this line and that commit can throw —
            // `recordSourceResolvedAndCloseCovers` is deliberately placed ahead
            // of it, so a cover-cascade failure aborts the delivery *after* this
            // cancel has already landed. Alertmanager then retries, the retry
            // finds the row already `cancelled`, the guard above skips the
            // update, `pluginCancelLanded` stays false, and the commit-point
            // spread leaves `pluginClosedAt` at the `null` the last firing write
            // planted — while writing `resolvedAt`. Our own close is now
            // indistinguishable from an operator's, and `closedByPlugin` reads it
            // as one: the next re-fire is muted for the whole 24h BLO-24234
            // window instead of re-opening the row.
            //
            // Measured 2026-10-06 (BLO-40673): nine fingerprints, two of them
            // `critical`/`page`, sat active 10h+ with no open row. Worker log:
            // "Alert <name> (<fp>) still suppressed by operator close of issue
            // <id>", against closes `issue.updated` attributes to
            // `actorType: plugin`. The two states are identical in the record by
            // the time anyone looks, so this must be recorded when it happens
            // rather than reconstructed later.
            //
            // Narrow by construction: it fires only where the plugin's own
            // `status: "cancelled"` patch returned success, so an operator close
            // never reaches it and BLO-24234's suppression is unchanged. A
            // failure here is swallowed — the commit-point write below is still
            // the authoritative one, and letting a best-effort stamp fail the
            // delivery would trade a mute for a retry loop.
            try {
              await ctx.state.set(stateRef, { ...existing, pluginClosedAt: resolvedAt });
            } catch (stampErr) {
              ctx.logger.error(
                `paperclip-plugin-alertmanager: failed to stamp close authorship for ${alert.fingerprint}: ${String(stampErr)}`,
              );
              // Swallowing is right, but a stamp that fails *systematically*
              // degrades straight back to the muting this fix removes — and
              // does it invisibly, on the path that feeds alerting. The log
              // line above attributes a single failure; only a counter makes
              // the systematic case detectable. Its own `try` for the reason
              // every other metric write in this handler has one: a telemetry
              // outage must not convert a swallowed stamp failure into a
              // failed delivery, which is the retry loop the swallow exists
              // to avoid.
              try {
                await ctx.metrics.write("alertmanager.resolved.stamp_failed", 1, {
                  alertname,
                  severity: existing.severity,
                });
              } catch (metricErr) {
                ctx.logger.error(
                  `paperclip-plugin-alertmanager: failed to record stamp_failed metric for ${alert.fingerprint}: ${String(metricErr)}`,
                );
              }
            }
          } catch (err) {
            if (!isExecutionLockPreconditionFailure(err)) throw err;
            // The diagnostic read before update is racy. Re-read after the
            // failed CAS and only notify an owner that is still present.
            const currentIssue = await ctx.issues.get(
              aggregateResolution.issueId,
              existing.paperclipCompanyId,
            );
            cancelWithheldForRunId =
              currentIssue?.executionRunId ?? currentIssue?.checkoutRunId ?? null;
            if (cancelWithheldForRunId) {
              await ensureCancelWithheldComment(
                ctx,
                aggregateResolution.issueId,
                existing.paperclipCompanyId,
                resolvedAt,
                cancelWithheldForRunId,
              );
            }
            ctx.logger.info(
              `Alertmanager: withheld resolve-cancel for ${alertname} (${alert.fingerprint}) — issue ${aggregateResolution.issueId} is held by run ${cancelWithheldForRunId ?? "an unobserved owner"}`,
            );
            await ctx.metrics.write("alertmanager.resolved.cancel_withheld", 1, {
              alertname,
              severity: existing.severity,
            });
          }
        }
      } else if (aggregateResolution.disposition === "no-membership") {
        ctx.logger.warn(
          `Alertmanager: refusing to cancel aggregate issue ${aggregateResolution.issueId} for ${alert.fingerprint} because its membership is missing`,
        );
      }
    } else {
      await ensureResolutionComment(
        ctx,
        aggregateResolution.issueId,
        existing.paperclipCompanyId,
        resolvedAt,
      );
    }

    // BLO-42850 — AC3. This member is now `resolved_at`-stamped but its
    // siblings are still firing, so the row stays open. Nothing used to redraw
    // the body on this path, which is the whole wrong-close mechanism: the
    // description kept naming THIS alert, the documented triage protocol
    // falsified it against Alertmanager, Alertmanager said resolved, and a live
    // aggregate got closed on a correct reading of a stale body
    // (BLO-41538, reopened). Re-render from the survivors — `alert` is passed
    // as null precisely so the member that just cleared cannot be merged back
    // in as the representative.
    //
    // Tolerated, and placed ahead of the commit point for the same reason the
    // cover cascade is not: a body refresh is triage context, so it must not
    // abort a resolve whose member write has already landed. A failure here
    // leaves the pre-existing body, which is exactly the status quo ante.
    if (aggregateResolution.disposition === "has-unresolved-siblings") {
      try {
        const description = await describeAggregate(
          ctx,
          existing.paperclipCompanyId,
          aggregateKey,
          aggregateResolution.issueId,
          null,
        );
        if (description) {
          // PEN-6218: the only description write with no row already in hand.
          // One extra read, and `.catch` is load-bearing — without it a failed
          // read aborts to the handler below and the refresh never lands, so
          // the body goes on naming the alert that just cleared. That is the
          // BLO-42850 wrong-close mechanism, and this path used to write
          // unconditionally. Swallowing it degrades to the pre-PEN-6218 body
          // for this one sync instead: the rendered half is refreshed and the
          // notes half is lost, which the marker restores on the next sync.
          const row = await ctx.issues
            .get(aggregateResolution.issueId, existing.paperclipCompanyId)
            .catch((err: unknown) => {
              ctx.logger.warn(
                `Alertmanager: could not read issue ${aggregateResolution.issueId} before refreshing its aggregate body; agent notes below the marker are dropped for this sync: ${String(err)}`,
              );
              return null;
            });
          await ctx.issues.update(
            aggregateResolution.issueId,
            { description: composeDescription(description, row) },
            existing.paperclipCompanyId,
          );
        }
      } catch (err) {
        ctx.logger.warn(
          `Alertmanager: ${alert.fingerprint} resolved but the aggregate description on issue ${aggregateResolution.issueId} could not be refreshed; it may still name a cleared alert: ${String(err)}`,
        );
      }
    }

    // BLO-16120: mark this source resolved within every cover it's a member
    // of, and close each cover only once its last unresolved member resolves.
    // Runs unconditionally (independent of autoCloseOnResolve) — the ladder
    // exhausted because the alert kept firing, not because the underlying
    // issue's status policy says so, so a resolved alert means its membership
    // in the shared cover is done either way.
    //
    // Position is load-bearing: this sits AHEAD of the `ctx.state.set` below,
    // which is this delivery's commit point. Cover cleanup is therefore a
    // precondition of recording the resolution — a throwing cascade aborts the
    // delivery with `resolvedAt` still unwritten, so the retry re-runs every
    // side effect rather than stranding an uncleaned cover behind a record that
    // already claims the alert is over. Do not move it past the commit point;
    // the second call below exists precisely so this one does not have to.
    await recordSourceResolvedAndCloseCovers(
      ctx,
      existing.paperclipCompanyId,
      aggregateResolution.issueId,
      coverCloseHoldMinutes(config),
      // PEN-6236 — the resolve path is where defect A actually bites: this is
      // the delivery that marks the member resolved and starts the hold the
      // source rule cannot re-fire inside. Built per delivery rather than
      // hoisted, so the memoised read is scoped to this one close.
      buildCoverCloseGuard(config, new Date(), ctx.logger),
    );

    // BLO-31736: authorship is a property of the *issue*, but this record is
    // keyed by fingerprint — and in a multi-member aggregate those are not the
    // same thing, because every member points at one shared issue. Three cases:
    //
    //  - **Our cancel landed** → stamp it. This delivery closed the issue.
    //  - **We deferred the close to a sibling** (`has-unresolved-siblings`):
    //    this delivery decided nothing, so the `null` our own *firing* write
    //    planted is now a false assertion. The last member to resolve will
    //    close the shared issue on this member's behalf and cannot reach back
    //    to correct this row, so leaving `null` made every non-last member read
    //    its own aggregate's close as an operator close and suppress the next
    //    genuine recurrence — the muting direction this ticket exists to
    //    remove. Drop to `undefined` ("authorship unknown"), which falls back
    //    to `resolvedAt` exactly as a legacy row does: a spurious re-open is
    //    the cheap error, silence is the expensive one.
    //  - **Anything else** — the terminal guard declining to overwrite someone
    //    else's close, a withheld cancel, a missing membership,
    //    `autoCloseOnResolve` off — leaves the previous value untouched via the
    //    spread, because this delivery learned nothing new about who closed the
    //    row. Overwriting would break the recurrence contract on a repeated
    //    `resolved` notification: Alertmanager may re-deliver one, the guard
    //    would hold (we already cancelled it), and clearing the flag would then
    //    mute the next real re-fire.
    const closeDeferredToSibling =
      config.autoCloseOnResolve !== false &&
      aggregateResolution.disposition === "has-unresolved-siblings";
    const pluginClosureUpdate: Partial<Pick<AlertStateRecord, "pluginClosedAt">> =
      pluginCancelLanded
        ? { pluginClosedAt: resolvedAt }
        : closeDeferredToSibling
          ? { pluginClosedAt: undefined }
          : {};

    const updated: AlertStateRecord = {
      ...existing,
      aggregateKey,
      paperclipIssueId: aggregateResolution.issueId,
      resolvedAt,
      ...pluginClosureUpdate,
      nextEscalationAt: null,
      escalationComplete: true,
      cancelWithheldForRunId,
      cancelWithheldAt: cancelWithheldForRunId ? resolvedAt : null,
    };
    await ctx.state.set(stateRef, updated);

    // BLO-33497: cascade a SECOND time, behind the commit point. This is not a
    // duplicate of the call above — the two cover different failures, and
    // neither subsumes the other:
    //
    //  - the call AHEAD of the commit point makes cover cleanup a precondition
    //    of recording the resolution, so a cascade failure leaves nothing
    //    recorded and the retry redoes everything;
    //  - this one catches a cover that did not exist yet when that call ran.
    //
    // The escalation sweep's chain-exhausted rung creates its cover BEFORE its
    // compare-and-swap (see `escalation.ts`; claiming first would leave a
    // failed `createCover` permanently uncovered), so the two paths interleave.
    // The sweep compensates when its swap is REFUSED, which is the half where
    // this delivery had already stored `resolvedAt`. The other half had nothing
    // watching it: the cascade above ran while the cover did not yet exist —
    // no membership to mark — and `resolvedAt` landed only after the sweep's
    // swap, so the swap SUCCEEDED and the sweep's compensation never ran. That
    // stranded an open [user-cover] with an unresolved member for a cleared
    // alert, which no later resolve can ever cascade into again.
    //
    // A swap that succeeds means the sweep read, created its cover and claimed
    // all before the write above — so by the time we get here the cover exists
    // and this call sees it. Together the two halves leave no window.
    //
    // Cheap and idempotent: `recordSourceResolvedAndCloseCovers` early-returns
    // on `rowCount === 0` (the common case — most alerts never join a cover),
    // re-marking is `COALESCE(resolved_at, now())`, and the close is a
    // single-UPDATE claim only one caller can win. Failing here still fails the
    // delivery, and the retry's pre-commit cascade closes the cover, which by
    // then exists.
    await recordSourceResolvedAndCloseCovers(
      ctx,
      existing.paperclipCompanyId,
      aggregateResolution.issueId,
      coverCloseHoldMinutes(config),
      // PEN-6236 — the resolve path is where defect A actually bites: this is
      // the delivery that marks the member resolved and starts the hold the
      // source rule cannot re-fire inside. Built per delivery rather than
      // hoisted, so the memoised read is scoped to this one close.
      buildCoverCloseGuard(config, new Date(), ctx.logger),
    );

    await ctx.events.emit(
      "alertmanager.alert.resolved",
      existing.paperclipCompanyId,
      {
        fingerprint: alert.fingerprint,
        alertname,
        paperclipIssueId: aggregateResolution.issueId,
        resolvedAt,
        cancelWithheldForRunId,
      },
    );

    await ctx.metrics.write("alertmanager.resolved.handled", 1, {
      alertname,
      severity: existing.severity,
    });
  } finally {
    if (cancellationToken) {
      await releaseAggregateFinalization(
        ctx,
        existing.paperclipCompanyId,
        aggregateKey,
        cancellationToken,
      );
    }
  }
}

async function recoverStateFromIssue(
  ctx: PluginContext,
  config: AlertmanagerPluginConfig,
  alert: AlertmanagerAlert,
  includeTerminalIssue = false,
): Promise<AlertStateRecord | null> {
  const companyId = config.defaultCompanyId;
  if (!companyId) return null;

  const matches = await ctx.issues.list({
    companyId,
    originKind: ORIGIN_KIND,
    originId: alert.fingerprint,
    limit: 1,
  });
  const issue = matches[0];
  // The per-fingerprint lookup can find an older terminal issue even while a
  // newer aggregate member is still unresolved on the active winner. Do not
  // let that historical row mask the aggregate membership fallback: state
  // loss must recover the live aggregate binding, not conclude that the alert
  // is unknown merely because its first origin match is terminal.
  //
  // `includeTerminalIssue` is the one deliberate exception (BLO-24177). For a
  // terminal severity that ambiguity does not exist: the plugin closes those
  // rows itself on every delivery and never leaves them open, so a closed row
  // cannot encode an operator's intent to mute. Falling through would mint a
  // second permanent evidence row per state loss, so it adopts instead.
  if (
    !issue ||
    (!includeTerminalIssue &&
      (issue.status === "done" || issue.status === "cancelled"))
  ) {
    return recoverStateFromAggregateMember(ctx, config, alert);
  }

  return buildRecoveredStateRecord(companyId, issue, alert, config);
}

function buildRecoveredStateRecord(
  companyId: string,
  issue: IssueReference,
  alert: AlertmanagerAlert,
  config: AlertmanagerPluginConfig,
  aggregateKey?: string,
): AlertStateRecord {
  return {
    paperclipIssueId: issue.id,
    paperclipCompanyId: companyId,
    ...(aggregateKey ? { aggregateKey } : {}),
    assigneeUserId: issue.assigneeUserId ?? null,
    assigneeAgentId: issue.assigneeAgentId ?? null,
    alertname: alert.labels.alertname ?? "UnnamedAlert",
    severity: alert.labels.severity ?? "unknown",
    firstSeenAt: alert.startsAt || new Date().toISOString(),
    lastFiredAt: alert.startsAt || new Date().toISOString(),
    resolvedAt: null,
    // BLO-31736: reconstructed rows are built only from a *non-terminal* issue
    // (both callers reject `done`/`cancelled` before getting here), so no close
    // of ours can be outstanding. Explicit rather than `undefined` so a
    // reconstructed row does not enter the legacy authorship fallback.
    pluginClosedAt: null,
    // BLO-20467: arm the ladder on the recovered record. The firing path now
    // adopts this when state was lost, and the re-fire branch carries these
    // fields through unchanged for a still-firing alert — so leaving them unset
    // would silently disarm escalation for exactly the alert whose state we
    // just had to reconstruct. Ladder progress made before the state loss is
    // not recoverable from the issue, so this restarts the ladder rather than
    // resuming it: a late page beats no page. Inert on the resolved path, which
    // overwrites both fields.
    nextEscalationAt: (() => {
      const delay = escalationDeadlineMs(alert, config);
      return delay === null ? null : new Date(Date.now() + delay).toISOString();
    })(),
    escalationAttempt: 0,
    escalationComplete: false,
    escalationIntervalMs: escalationDeadlineMs(alert, config),
  };
}

/**
 * The API tier's worker-proxy deadline, mirrored here for reporting only.
 *
 * Deliberately a mirrored literal and not an import: it lives in
 * `PROXY_REQUEST_TIMEOUT_MS` (server/src/routes/worker-tier-proxy.ts), which is
 * host-side code this plugin worker cannot import. It labels a delivery that
 * has already blown past it, and `DELIVERY_BUDGET_MS` is derived from it.
 */
const WORKER_PROXY_DEADLINE_MS = 120_000;

/**
 * Elapsed time after which a delivery stops starting new alerts and fails
 * itself, so Alertmanager retries the remainder (BLO-37485).
 *
 * Without it the API tier abandons the request at 120s while this loop keeps
 * running: the invocation scope dies, every remaining alert throws a
 * `state.get` scope denial (BLO-42749's error storm), and the orphaned handler
 * competes with Alertmanager's retry of the same batch. Measured 2026-10-13: a
 * 113-alert `MasterGateQueueWedged` group at ~1–6s/alert crossed 120s three
 * times before converging. Processing is idempotent per fingerprint, so a
 * retry resumes cheaply and the batch still converges — just without the
 * abandoned tail.
 *
 * 30s of headroom covers the slowest single alert observed (~6s) plus
 * transport and queueing ahead of handler entry, which this clock cannot see.
 */
const DELIVERY_BUDGET_MS = WORKER_PROXY_DEADLINE_MS - 30_000;

/**
 * Elapsed wall-clock at which a single delivery logs which alert it is on.
 *
 * Half the proxy deadline, deliberately. Before `DELIVERY_BUDGET_MS` existed
 * this handler always ran the whole batch to completion, so the 504 Alertmanager
 * sees is emitted by the *API tier* while this loop is still running, and the
 * worker has never recorded what it was doing at the time. That is why
 * BLO-37485 read as "invisible from the worker side": the evidence was not
 * missing, it was never written. Warning at the halfway mark is what makes a
 * give-up attributable to a specific alert instead of inferred from the client.
 */
const SLOW_DELIVERY_WARN_MS = WORKER_PROXY_DEADLINE_MS / 2;

/**
 * The elapsed marks a delivery reports on, ascending. Each is reported once, by
 * the alert whose work carried the delivery across it, so a 29-alert batch
 * still logs at most one line per mark.
 *
 * The halfway mark alone is not enough: a later wedge would be masked by the
 * earlier crossing. The deadline mark names the alert that was in flight when
 * the API tier gave up, which is the one AC1 has to attribute.
 */
const SLOW_DELIVERY_MARKS_MS = [SLOW_DELIVERY_WARN_MS, WORKER_PROXY_DEADLINE_MS];

/**
 * Histogram of per-alert processing cost, in seconds (PEN-5140).
 *
 * The instrument that makes per-alert cost readable WITHOUT reconstruction.
 * Before it, the only per-alert duration this handler emitted was the `took
 * Xms` field of the `slow delivery` WARN line below — and that line fires only
 * once a delivery has already crossed {@link SLOW_DELIVERY_WARN_MS}. Every
 * per-alert number available to an operator was therefore conditioned on the
 * delivery being slow already, so a median computed over them is a median
 * among slow deliveries, not a median per-alert cost. PEN-4100 read ~8.0 s
 * p50 off that sample against a 1.65–1.88 s "baseline" taken from the
 * population, and concluded a 4–6× regression; the two numbers are not drawn
 * from the same population and are not comparable.
 *
 * The aggregate counters cannot close that gap either. `duration_ms` /
 * `alerts_received` is a MEAN, and the distinction between "uniformly slower"
 * and "same median, heavier tail" is exactly what a mean destroys — which
 * matters here because the delivery budget is spent by the tail, not by the
 * median.
 *
 * `observe`, not `write`: `write` is a counter increment, and quantiles need
 * bucket boundaries. Untagged for the same reason the timing counters are —
 * promoted tag keys share a per-name label budget, and this is read summed.
 * Per-alert attribution stays on the `slow delivery` log line, where
 * cardinality is free.
 *
 * ⚠ PROCESSED alerts only — an alert dropped by `acceptOnlyLabels` is NOT
 * observed. It costs microseconds, so including it would drag the median
 * toward zero in proportion to the filtered share and the headline number
 * would stop being "what an alert costs to process", which is the only
 * question this metric exists to answer. The filtered ones are already
 * counted by `alertmanager.webhook.filtered`, so nothing is lost:
 * `_count + filtered` reconstructs `alerts_received`, and that identity is
 * what keeps this comparable with the aggregate counters rather than
 * silently diverging from them.
 *
 * ⚠ That identity holds **for deliveries that COMPLETE**, and the exception
 * is not a defect in either counter. On the `DELIVERY_BUDGET_MS` break the
 * remaining alerts are counted in `alerts_received` (it reports
 * `body.alerts.length`) but are neither observed nor filtered, because they
 * were never started — so `_count + filtered < alerts_received` by exactly
 * the number handed back to Alertmanager, which then re-counts them on the
 * retry. Read a divergence as budget exhaustion, cross-check it against
 * `alertmanager.webhook.budget_exhausted`, and do not alert on the identity
 * itself.
 */
const ALERT_DURATION_METRIC = "alertmanager.webhook.alert_duration";

const ALERT_PHASE_METRICS = {
  db: "alertmanager.webhook.alert_phase_db",
  issues: "alertmanager.webhook.alert_phase_issues",
  metrics: "alertmanager.webhook.alert_phase_metrics",
  state: "alertmanager.webhook.alert_phase_state",
} as const;

type AlertPhase = keyof typeof ALERT_PHASE_METRICS;

/**
 * Measure time spent in the four external subsystems used by one alert.
 *
 * The phase metrics deliberately use separate metric names rather than a
 * `phase` tag: the plugin metric bridge already reserves the promoted-label
 * budget for alert identity and aggregate keys. The proxy is scoped to one
 * alert, so each phase observation is a sum of the calls made while handling
 * that alert and is not affected by the next alert in the batch.
 */
function phaseContext(
  ctx: PluginContext,
  durations: Record<AlertPhase, number>,
): PluginContext {
  const wrap = <T extends object>(client: T, phase: AlertPhase): T =>
    new Proxy(client, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const startedAt = performance.now();
          try {
            const result = Reflect.apply(value, target, args);
            if (result && typeof result.then === "function") {
              return Promise.resolve(result).finally(() => {
                durations[phase] += performance.now() - startedAt;
              });
            }
            durations[phase] += performance.now() - startedAt;
            return result;
          } catch (error) {
            durations[phase] += performance.now() - startedAt;
            throw error;
          }
        };
      },
    });

  const alertCtx = {
    ...ctx,
    db: wrap(ctx.db, "db"),
    issues: wrap(ctx.issues, "issues"),
    metrics: wrap(ctx.metrics, "metrics"),
    state: wrap(ctx.state, "state"),
  } as PluginContext;
  replayCacheOwnerByCtx.set(alertCtx, replayCacheOwner(ctx));
  return alertCtx;
}

/**
 * Top-level webhook handler. Pure-ish: takes ctx + config + an authentication
 * verdict + input, returns the delivery's disposition. Throws
 * `WebhookUnauthorizedError` when that verdict is `false` — the worker's
 * onWebhook re-throws this so the host
 * can surface a 401 / drop the delivery. Throws `AlertDeliveryIncompleteError`
 * when any alert in the batch failed to process, so the host records the
 * delivery `failed` and Alertmanager retries it.
 *
 * `authenticated` is a verdict, never a credential. `authenticateWebhook`
 * (config-scope.ts) owns every way a request can authenticate — inline token
 * and `webhookTokenRef` alike — so this function does no comparison and never
 * sees a secret. It also records no credential health: given only a verdict it
 * could not tell "no credential configured" from "wrong bearer presented", and
 * conflating those is exactly what credential-health.ts exists to prevent
 * (BLO-20572). `resolveCompanyScope` is the sole recorder.
 *
 * Returning normally is an acknowledgement: it makes the host answer HTTP 200
 * and ends Alertmanager's retries. Only do that when the delivery needs no
 * retry — a malformed or unsupported-version payload, or a filtered alert —
 * never when something that could succeed later has failed.
 *
 * The returned `PluginWebhookResult` is what makes that acknowledgement
 * *legible* to the sender. Real Alertmanager ignores it, but a hand-rolled
 * producer reading only the status code cannot otherwise tell an ingested page
 * from a destroyed one — which is how a malformed payload from the Prometheus
 * liveness checker went undetected for 36 days while every page it sent was
 * dropped here and reported delivered (BLO-38643).
 */
export async function handleWebhook(
  ctx: PluginContext,
  config: AlertmanagerPluginConfig,
  authenticated: boolean,
  input: PluginWebhookInput,
  fenceWaitPolicy?: Partial<AggregateFenceWaitPolicy>,
): Promise<PluginWebhookResult> {
  if (input.endpointKey !== WEBHOOK_KEYS.alertmanager) {
    ctx.logger.warn(
      `paperclip-plugin-alertmanager: ignoring webhook for unknown endpoint key "${input.endpointKey}"`,
    );
    return { accepted: 0, rejected: "unknown_endpoint" };
  }

  if (!authenticated) {
    ctx.logger.warn(
      "paperclip-plugin-alertmanager: rejecting webhook — bearer token missing or invalid",
    );
    await ctx.metrics.write("alertmanager.webhook.unauthorized", 1);
    throw new WebhookUnauthorizedError();
  }

  const body = input.parsedBody;
  if (!isAlertmanagerPayload(body)) {
    ctx.logger.warn(
      "paperclip-plugin-alertmanager: dropping webhook with malformed body",
    );
    await ctx.metrics.write("alertmanager.webhook.malformed", 1);
    return { accepted: 0, rejected: "malformed" };
  }

  if (!ACCEPTED_SCHEMA_VERSIONS.has(body.version)) {
    ctx.logger.warn(
      `paperclip-plugin-alertmanager: dropping webhook with unsupported schema version "${body.version}"`,
    );
    await ctx.metrics.write("alertmanager.webhook.unsupported_version", 1, {
      version: body.version,
    });
    return { accepted: 0, rejected: "unsupported_version" };
  }

  const failedFingerprints: string[] = [];
  // Alerts the receiver RECOGNISED AND PROCESSED, reported to the sender in the
  // 200 body: the count that answers "did my page reach your logic intact",
  // which a status code cannot (BLO-38643).
  //
  // One rule, because a signal with exceptions is not a signal. NOT counted =
  // the receiver refused the alert: excluded by the label filter, a malformed
  // `paperclip_issue`, an unknown status, or a permanent per-alert error.
  // Counted = a handler ran, whatever the policy outcome — so the severity
  // floor, a dedupe re-fire, an opt-out, and a resolve for an unknown
  // fingerprint all count.
  //
  // So `accepted` does NOT promise an issue was created. It promises the
  // payload was understood and routed. Claiming more than that is the exact
  // defect being fixed here, so it is stated rather than implied.
  let accepted = 0;
  // Scoped to this delivery — see CompanyRosterMemo. A storm is the case that
  // matters: without it, every alert in the batch repeats the same
  // company-wide agent lookup.
  const rosterMemo: CompanyRosterMemo = new Map();
  // Same scope, same reason — see AggregateFenceWedgedMemo. Bounds the fence
  // wait at one budget per aggregate key per delivery instead of one per alert,
  // so a wedged fence stays O(1) in batch size on the failure path.
  const fenceWedgedMemo: AggregateFenceWedgedMemo = new Set();

  // `performance.now()`, not `Date.now()`: every value derived from these
  // timestamps is a duration, and a wall-clock *step* mid-delivery corrupts
  // exactly the two numbers this instrumentation exists to produce. A backward
  // step writes a negative `duration_ms`, which `increase()` reads as a counter
  // reset rather than as a small value; a forward step fabricates a
  // `deadline_exceeded`, the counter AC3 is judged on. Slew over a 120s window
  // is immaterial either way, but a step is not, and NTP steps correlate with
  // the host pressure that makes deliveries slow in the first place. Clamping
  // at 0 would only cover the backward half.
  const deliveryStartedAt = performance.now();
  let slowMarksReported = 0;
  let inFlight:
    | {
      alertIndex: number;
      alert: AlertmanagerAlert;
      startedAt: number;
      /** Set when the label filter dropped this alert — see ALERT_DURATION_METRIC. */
      filtered?: boolean;
    }
    | undefined;
  // Latched so host/plugin version skew (a host without `metrics.observe`)
  // costs ONE log line per delivery rather than one per alert. A 284-alert
  // batch during a rolling deploy would otherwise emit 284 identical errors.
  let alertCostMetricFailed = false;

  // Evaluated after each alert's work, naming the alert just finished: the
  // first alert whose completion crosses a mark is the one in flight when the
  // mark passed. Sampling before an alert instead names whichever alert starts
  // next, and never sees the last alert's work at all.
  // Fire-and-forget: a metrics write must not be able to fail the delivery
  // carrying it, and must not add a round-trip to every alert on a path whose
  // latency is the thing being measured. `void` + `.catch` rather than `await`
  // for that second reason specifically — awaiting here would make the
  // instrument a contributor to the quantity it reports.
  const noteAlertCostMetricFailure = (metricErr: unknown): void => {
    if (alertCostMetricFailed) return;
    alertCostMetricFailed = true;
    ctx.logger.error(
      `paperclip-plugin-alertmanager: failed to record ${ALERT_DURATION_METRIC}`
      + ` (further failures in this delivery suppressed): ${String(metricErr)}`,
    );
  };

  const reportAlertCost = (finished: NonNullable<typeof inFlight>): void => {
    if (finished.filtered) return;
    const seconds = (performance.now() - finished.startedAt) / 1000;
    // `observe` is newer than `write` (PEN-5140), so a host client may not
    // carry it at all. ABSENCE and REJECTION are different failure modes and
    // only the second is caught by `.catch`: calling a missing method throws
    // SYNCHRONOUSLY, before there is a promise to attach a handler to, and
    // that throw propagates out of the delivery loop and fails the delivery.
    // Losing a histogram sample must never cost an alert (BLO-20467), so
    // absence is handled on the same latch as a rejection.
    const observe = (ctx.metrics as Partial<typeof ctx.metrics>).observe;
    if (typeof observe !== "function") {
      noteAlertCostMetricFailure(`host client does not implement metrics.observe`);
      return;
    }
    try {
      void observe
        .call(ctx.metrics, ALERT_DURATION_METRIC, seconds)
        .catch(noteAlertCostMetricFailure);
    } catch (metricErr) {
      // A present-but-throwing `observe` lands here for the same reason.
      noteAlertCostMetricFailure(metricErr);
    }
  };

  const reportAlertPhases = (
    durations: Record<AlertPhase, number>,
  ): void => {
    const observe = (ctx.metrics as Partial<typeof ctx.metrics>).observe;
    if (typeof observe !== "function") {
      noteAlertCostMetricFailure(`host client does not implement metrics.observe`);
      return;
    }
    for (const phase of Object.keys(ALERT_PHASE_METRICS) as AlertPhase[]) {
      const seconds = durations[phase] / 1000;
      try {
        void observe
          .call(ctx.metrics, ALERT_PHASE_METRICS[phase], seconds)
          .catch(noteAlertCostMetricFailure);
      } catch (metricErr) {
        noteAlertCostMetricFailure(metricErr);
      }
    }
  };

  const reportIfSlow = (finished: NonNullable<typeof inFlight>): void => {
    const finishedAt = performance.now();
    // Rounded once here: `performance.now()` is fractional, and both values
    // below are printed for an operator.
    const elapsedMs = Math.round(finishedAt - deliveryStartedAt);
    const crossed = SLOW_DELIVERY_MARKS_MS.filter((mark) => elapsedMs > mark).length;
    if (crossed <= slowMarksReported) return;
    slowMarksReported = crossed;
    const { alertIndex, alert, startedAt } = finished;
    const deadline =
      elapsedMs > WORKER_PROXY_DEADLINE_MS
        ? `The API tier abandoned this request at ${WORKER_PROXY_DEADLINE_MS}ms while this alert was in flight, so Alertmanager discards the whole batch.`
        : `The API tier abandons this request at ${WORKER_PROXY_DEADLINE_MS}ms, after which Alertmanager discards the whole batch.`;
    ctx.logger.warn(
      `paperclip-plugin-alertmanager: slow delivery: ${elapsedMs}ms elapsed after ${alertIndex + 1} of ${body.alerts.length} alerts; ${
        alert.labels.alertname ?? "unknown"
      } (${alert.fingerprint}) took ${Math.round(finishedAt - startedAt)}ms. ${deadline}`,
    );
  };

  for (const [alertIndex, alert] of body.alerts.entries()) {
    // The previous alert's work ends here. Checked before the label filter so
    // the warning fires on elapsed time rather than on reaching a billable
    // alert: a batch can be slow and then spend its last seconds on filtered
    // alerts, and that is still the delivery that gets abandoned.
    if (inFlight) {
      // Cost first, then the slow-mark check: every alert that finishes is
      // observed, where the WARN line is deliberately rate-limited to the
      // marks. That difference is the point of the histogram — see
      // ALERT_DURATION_METRIC.
      reportAlertCost(inFlight);
      reportIfSlow(inFlight);
    }
    if (performance.now() - deliveryStartedAt >= DELIVERY_BUDGET_MS) {
      const remaining = body.alerts.slice(alertIndex);
      ctx.logger.warn(
        `paperclip-plugin-alertmanager: delivery budget ${DELIVERY_BUDGET_MS}ms exhausted after ${alertIndex} of ${body.alerts.length} alerts; failing the delivery so Alertmanager retries the remaining ${remaining.length}`,
      );
      failedFingerprints.push(...remaining.map((a) => a.fingerprint));
      inFlight = undefined;
      try {
        await ctx.metrics.write("alertmanager.webhook.budget_exhausted", 1);
      } catch (metricErr) {
        ctx.logger.error(
          `paperclip-plugin-alertmanager: failed to record budget_exhausted metric: ${String(metricErr)}`,
        );
      }
      break;
    }
    inFlight = { alertIndex, alert, startedAt: performance.now() };

    if (!alertMatchesLabelFilter(alert, config.acceptOnlyLabels)) {
      // Marked, not cleared: the slow-delivery WARN line still needs to be
      // able to name this alert as the one in flight at a mark, because a
      // batch can spend its last seconds on filtered alerts and still be the
      // delivery that gets abandoned.
      inFlight.filtered = true;
      await ctx.metrics.write("alertmanager.webhook.filtered", 1, {
        alertname: alert.labels.alertname ?? "unknown",
      });
      continue;
    }

    const status = effectiveAlertStatus(alert, body);
    const alertname = alert.labels.alertname ?? "unknown";
    const phaseDurations: Record<AlertPhase, number> = {
      db: 0,
      issues: 0,
      metrics: 0,
      state: 0,
    };
    const alertCtx = phaseContext(ctx, phaseDurations);
    let phaseWorkStarted = false;
    try {
      // These policy values govern issue creation only. They are evaluated
      // before firing work, but must not prevent a resolved delivery from
      // closing an issue that was already created.
      const policyValues = [
        alert.labels.paperclip_issue,
        alert.annotations.paperclip_issue,
      ];
      const malformedPolicy = policyValues.some(
        (value) => value !== undefined && typeof value !== "string",
      );
      const optedOut = policyValues.some(
        (value) =>
          typeof value === "string" && value.trim().toLowerCase() === "false",
      );
      if (status === "firing") {
        if (malformedPolicy) {
          // A non-string here means the rule author wrote something structurally
          // wrong. Refusing to guess is safer than coercing: `paperclip_issue`
          // decides whether a page becomes an issue at all.
          ctx.logger.warn(
            `paperclip-plugin-alertmanager: dropping alert ${alert.fingerprint} because paperclip_issue must be a string when provided`,
          );
          try {
            await alertCtx.metrics.write("alertmanager.alert.malformed", 1, {
              alertname,
              label: "paperclip_issue",
            });
          } catch (metricErr) {
            ctx.logger.error(
              `paperclip-plugin-alertmanager: failed to record malformed alert metric for ${alert.fingerprint}: ${String(metricErr)}`,
            );
          }
          continue;
        }
        if (optedOut) {
          ctx.logger.info(
            `Alertmanager: ${alertname} opted out via paperclip_issue=false`,
          );
          try {
            await alertCtx.metrics.write("alertmanager.webhook.issue_opt_out", 1, {
              alertname,
            });
          } catch (metricErr) {
            // Best-effort for the same reason as the creation floor: a permanent
            // policy drop must stay acknowledged even if telemetry is down.
            ctx.logger.error(
              `paperclip-plugin-alertmanager: failed to record issue opt-out metric for ${alert.fingerprint}: ${String(metricErr)}`,
            );
          }
          // Counted: the receiver understood the alert and the operator's own
          // policy said do not file. Same class as the severity floor, which
          // counts by sitting inside handleFiring — this keeps the two
          // consistent rather than letting placement decide the answer.
          accepted += 1;
          continue;
        }
        phaseWorkStarted = true;
        await handleFiring(
          alertCtx,
          config,
          alert,
          rosterMemo,
          fenceWaitPolicy,
          fenceWedgedMemo,
        );
        accepted += 1;
      } else if (status === "resolved") {
        // Reached with BOTH policy gates above deliberately bypassed — this
        // path is creation-only, exactly like the severity floor in
        // handleFiring, and for the same reason. Gating it would strand any
        // issue the rule had *already* filed: handleResolved would never run,
        // so `state.resolvedAt` would stay null and the issue would never reach
        // done/cancelled. `advanceIssueLadder` (escalation.ts:377,380) returns
        // early only on resolvedAt, escalationComplete, or a terminal issue
        // status — none of which would ever happen — so the sweep would keep
        // advancing the ladder, waking agents, and eventually file a
        // [user-cover] board escalation for an alert that had already resolved.
        //
        // That is the modal adoption path for the opt-out, not an exotic one:
        // operators opt a rule out *because* it has been filing noisy issues,
        // so a tracked issue almost always exists at that moment. An opt-out is
        // meant to stop new noise, not to wedge the issues it already made.
        //
        // The malformed gate reaches the same conclusion by a shorter route: a
        // non-string `paperclip_issue` is a defect in a *creation* policy, and
        // dropping the resolve over it would convert a typo — a YAML `true`
        // where a `"true"` was meant — into a permanently escalating issue for
        // an alert that has cleared. The firing-side drop already refuses to
        // guess what the author meant; the resolve never had to guess, because
        // it does not read the value at all.
        //
        // This does not weaken the "no state side effect" guarantee for a rule
        // opted out from the start: with no issue ever filed there is no state
        // row, and handleResolved drops an unknown fingerprint without touching
        // anything.
        phaseWorkStarted = true;
        await handleResolved(
          alertCtx,
          config,
          alert,
          fenceWaitPolicy,
          fenceWedgedMemo,
        );
        accepted += 1;
      } else {
        ctx.logger.warn(
          `paperclip-plugin-alertmanager: unknown alert status "${status}" for fingerprint ${alert.fingerprint}`,
        );
      }
    } catch (err) {
      // Catch per alert so one failure cannot abandon the rest of the batch —
      // but record it, because the delivery is NOT complete. Spec §5.2 step 3's
      // "log + 200" applies to a *malformed payload*, which is handled above and
      // is permanent; these failures are issue-RPC, state-store, event, and
      // metric errors, which are transient. Swallowing them answered HTTP 200,
      // so Alertmanager stopped retrying and the alert was destroyed with no
      // durable issue or state row — the same silent-loss class as the outage
      // this plugin already suffered (BLO-20467).
      //
      // `PermanentAlertError` is the one documented exception to that taxonomy:
      // a config/roster fault no retry can fix, so it takes the same "log + 200"
      // route as the malformed payload above instead of the transient-retry
      // route. Retrying it burns Alertmanager's 15-17 attempts, drops the
      // delivery anyway, and storms the failure metric that transient faults
      // need to stay legible. See the class doc (PEN-2581).
      const permanent = err instanceof PermanentAlertError;
      ctx.logger.error(
        permanent
          ? `paperclip-plugin-alertmanager: permanently dropping alert ${alert.fingerprint}: ${String(err)} — no retry can resolve this, so the delivery is not failed`
          : `paperclip-plugin-alertmanager: error processing alert ${alert.fingerprint}: ${String(err)}`,
      );
      if (!permanent) {
        failedFingerprints.push(alert.fingerprint);
      }
      try {
        // `severity` is carried on both branches for the same reason the
        // `refusal` label exists on `alertmanager.owner.fallback_failed`:
        // without it, "did we drop a critical?" needs a join against another
        // series. It matters most on the permanent branch — that drop returns
        // 200, so it is by design invisible in Alertmanager's own failure
        // metrics and this series is the entire detection surface for it.
        await ctx.metrics.write(
          permanent
            ? "alertmanager.alert.permanent_error"
            : "alertmanager.alert.error",
          1,
          {
            alertname: alert.labels.alertname ?? "unknown",
            severity: alert.labels.severity ?? "unknown",
          },
        );
      } catch (metricErr) {
        // Telemetry is best-effort; a metrics outage must not be the thing that
        // aborts the remaining alerts. The delivery's outcome is already
        // decided either way — failed for a transient fault, 200 for a
        // permanent one.
        ctx.logger.error(
          `paperclip-plugin-alertmanager: failed to record alert error metric for ${alert.fingerprint}: ${String(metricErr)}`,
        );
      }
    } finally {
      if (phaseWorkStarted) reportAlertPhases(phaseDurations);
    }
  }

  // The last alert's work ends here; without this a one-alert delivery that
  // wedges past the deadline would never be attributed.
  // The last alert of the batch ends here, not at the top of a next iteration
  // that never runs. Load-bearing for the histogram in a way it is not for the
  // WARN line: batches are frequently size 1, so skipping this would leave the
  // single-alert case — the common one — entirely unobserved while still
  // counting in `alerts_received`, which would bias `_count` low against the
  // very denominator the histogram is meant to be comparable with.
  if (inFlight) {
    reportAlertCost(inFlight);
    reportIfSlow(inFlight);
  }

  // Per-delivery timing (BLO-37485).
  //
  // This runs even when the API tier gave up on the request long ago: nothing
  // aborts the handler when the proxy's fetch is abandoned, so a delivery that
  // blew the deadline still reaches this line and still reports. That is the
  // only case worth measuring here, and it is precisely the case the host-side
  // `plugin_webhook_deliveries.duration_ms` column records but does not expose
  // — that column is readable only through the board-gated plugin dashboard
  // route and is capped at the last 10 rows.
  //
  // Counters, not a histogram, because `ctx.metrics.write` is the only channel
  // a plugin has. Mean delivery cost is
  // `increase(duration_ms) / increase(completed)`; mean per-alert cost is
  // `increase(duration_ms) / increase(alerts_received)`, which is the number
  // that decides whether the deadline is mis-set for real batch cost.
  //
  // Untagged on purpose: promoted tag keys share a 50-slot per-name label
  // budget (see manifest `metricLabels`), and an `alertname` tag here would
  // spend it for an aggregate that is only ever read summed. The per-delivery
  // attribution lives in the log line above, where cardinality is free.
  const deliveryMs = Math.round(performance.now() - deliveryStartedAt);
  const timingMetrics: Array<[name: string, value: number]> = [
    ["alertmanager.webhook.duration_ms", deliveryMs],
    ["alertmanager.webhook.completed", 1],
    ["alertmanager.webhook.alerts_received", body.alerts.length],
  ];
  if (deliveryMs > WORKER_PROXY_DEADLINE_MS) {
    // A worker-side LOWER BOUND on destroyed batches, not a count of them.
    // `deliveryStartedAt` is handler entry, but the 120s deadline runs from
    // request arrival at the API tier: transport, worker-tier dispatch and
    // queueing, and host-side body parsing all happen first and are outside
    // this measurement. `PluginWebhookInput` carries no arrival time, so the
    // worker cannot see them. A batch destroyed after 25s of queueing plus 100s
    // of handler work records `duration_ms: 100000` and no breach, and queueing
    // shares its causes with slow deliveries, so the undercount is worst under
    // load. Read 0 as "no delivery spent the whole deadline inside the
    // handler", never as "no batch was destroyed". The Alertmanager-side grep
    // this issue shipped with errs the other way, counting retry attempts as
    // terminal give-ups.
    timingMetrics.push(["alertmanager.webhook.deadline_exceeded", 1]);
  }
  // One `catch` per write, not one around all of them: a shared `try` lets the
  // first failure skip every later write, dropping a denominator (`completed`)
  // or the breach counter itself, and telemetry trouble and slow deliveries
  // share causes. Best-effort, matching every other metric write in this
  // handler: a telemetry outage must not change a delivery's outcome.
  for (const [name, value] of timingMetrics) {
    try {
      await ctx.metrics.write(name, value);
    } catch (metricErr) {
      ctx.logger.error(
        `paperclip-plugin-alertmanager: failed to record delivery timing metric ${name}: ${String(metricErr)}`,
      );
    }
  }

  if (failedFingerprints.length > 0) {
    // Replaying the whole batch is safe: handleFiring/handleResolved both key
    // off the stored per-fingerprint alert state, so alerts that already
    // succeeded update their existing issue rather than filing a duplicate.
    throw new AlertDeliveryIncompleteError(failedFingerprints);
  }

  // Reached only when nothing in the batch failed transiently, so this count is
  // final. `accepted: 0` here means every alert was deliberately dropped — by
  // the label filter, by `paperclip_issue`, by an unknown status, or by a
  // permanent per-alert error — all of which answer 200 and would otherwise be
  // indistinguishable from ingestion at the sender.
  return { accepted };
}
