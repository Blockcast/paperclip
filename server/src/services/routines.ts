import crypto from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, not, notInArray, or, sql, type SQLWrapper } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  activityLog,
  companies,
  companyMemberships,
  companySecretBindings,
  companySecretVersions,
  companySecrets,
  documentRevisions,
  documents,
  executionWorkspaces,
  folders,
  goals,
  heartbeatRuns,
  issueInboxArchives,
  issueReadStates,
  issueRecoveryActions,
  issueRelations,
  issues,
  pluginManagedResources,
  plugins,
  projects,
  routineRevisions,
  routineRuns,
  routineDocuments,
  routines,
  routineTriggers,
} from "@paperclipai/db";
import type {
  CreateRoutine,
  CreateRoutineTrigger,
  Routine,
  RoutineDetail,
  RoutineDescriptionDocument,
  RoutineListItem,
  RoutineManagedByPlugin,
  RoutineRevision,
  RoutineRevisionSnapshotV1,
  RoutineRunSummary,
  RoutineTrigger,
  RoutineTriggerSecretMaterial,
  RoutineVariable,
  RunRoutine,
  UpdateRoutine,
  UpdateRoutineTrigger,
} from "@paperclipai/shared";
import {
  WORKSPACE_BRANCH_ROUTINE_VARIABLE,
  getBuiltinRoutineVariableValues,
  extractRoutineVariableNames,
  interpolateRoutineTemplate,
  isUuidLike,
  isValidRoutineDateString,
  isPluginOperationIssueOriginKind,
  pluginOperationIssueOriginKind,
  stringifyRoutineVariableValue,
  syncRoutineVariablesWithTemplate,
} from "@paperclipai/shared";
import { trackRoutineRun } from "@paperclipai/shared/telemetry";
import { conflict, forbidden, notFound, unauthorized, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { getTelemetryClient } from "../telemetry.js";
import { getConfiguredSecretProvider } from "../secrets/configured-provider.js";
import { ACTIVE_RECOVERY_ACTION_STATUSES } from "./issue-recovery-actions.js";
import { postRoutineDispatchFailureHeartbeat } from "./recovery/routine-scheduler-heartbeat.js";
import { issueService } from "./issues.js";
import { assertAssignableAgent } from "./agent-assignability.js";
import { visibleIssueCondition } from "./issue-visibility.js";
import { secretService } from "./secrets.js";
import { getSecretProvider } from "../secrets/provider-registry.js";
import { parseCron, validateCron } from "./cron.js";
import { getZonedMinuteFormatter, getZonedMinuteParts, searchNextZonedCronTick } from "./zoned-cron.js";
import { heartbeatService } from "./heartbeat.js";
import {
  instanceSettingsService,
  isTruthyRuntimeEnvValue,
  resolveWorktreeRunExecutionActivationState,
  type WorktreeRunExecutionActivationState,
} from "./instance-settings.js";
import { queueIssueAssignmentWakeup, type IssueAssignmentWakeupDeps } from "./issue-assignment-wakeup.js";
import { logActivity } from "./activity-log.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { incrementRoutineDispatchMetric } from "./routine-dispatch-metrics.js";
import { restoreMaskedEnvBindings } from "../env-binding-mask.js";

const OPEN_ISSUE_STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked"];
const LIVE_HEARTBEAT_RUN_STATUSES = ["queued", "running", "scheduled_retry"];
// BLO-23379: a `scheduled_retry` heartbeat run only counts as "live" for
// routine dispatch gating (skip_if_active / coalesce_if_active) while its
// retry is due within this horizon. Provider-quota parks (`ccrotate_capacity`)
// routinely schedule `scheduledRetryAt` days out; treating that as "live"
// gated a routine's `skip_if_active` fire for the full park -- see BLO-23347,
// parked to +6d, which silently disabled routine 4756349d for that entire
// window. 6h mirrors STALE_PRE_CLAIM_ISSUE_LOCK_MS in recovery/service.ts,
// chosen there for the identical reasoning: a park's horizon must not be the
// thing that decides how long something else stays gated on it.
const ROUTINE_LIVE_SCHEDULED_RETRY_HORIZON_MS = 6 * 60 * 60 * 1000;
// BLO-25692: the same gating problem, in the two statuses the horizon above
// does not cover. A `queued` or `running` run counted as "live" for as long as
// it stayed in that status, with no bound at all -- so one long-lived execution
// run suppressed every subsequent fire. Measured on routine 4756349d:
// BLO-24323's run was live 2026-08-10T13:30:16Z -> 2026-08-11T06:17:29Z
// (~16h47m) with `scheduledRetry: null`, so the retry horizon never applied to
// it, and it gated three consecutive scheduled fires -- degrading a ~6h cadence
// to gaps of 12h/6h/24h/18h.
//
// This bounds run *age* rather than a retry time: a run older than this stops
// gating whether it is genuinely working or stranded (BLO-21116 is the upstream
// cause of the stranding, but an unbounded `running` gate is a latent
// single-execution outage for any `skip_if_active` routine even once that is
// fixed). Deliberately equal to the retry horizon: both answer "how long may
// one execution keep a routine switched off", and there is no reason for a
// stalled run to buy more silence than a quota park does.
//
// Age is measured from when the run entered its current phase -- `startedAt`
// for `running`, and `createdAt` for `queued`, where `startedAt` is still null.
// `scheduled_retry` keeps its own horizon above rather than also being aged
// out: that rule is already reviewed, and a run whose retry is imminent is
// about to make progress regardless of how long it has been retrying.
const ROUTINE_LIVE_RUN_AGE_HORIZON_MS = 6 * 60 * 60 * 1000;
// BLO-31996: the run-age horizon above bounds ONE run, and a fire is not one
// run -- a failed run is retried, and each retry is a fresh `heartbeat_runs`
// row whose `createdAt`/`startedAt` restart the age clock from zero. So the
// bound never accumulates across the fire, and a fire that keeps failing keeps
// its dispatch lock indefinitely in 6h increments while taking no measurement.
//
// Measured on routine d379fbc5 (cron `23 */6 * * *`, so a 6h interval) for the
// 2026-09-05T00:23Z fire BLO-31881, whose three runs were:
//   run 1  created 00:23:33  started 04:03:51  failed 04:06:06  job_failed
//   run 2  created 04:07:19  started 07:57:59  failed 08:13:01  process_lost
//   run 3  created 08:13:10  started 11:10:45  succeeded 11:24:53
// At the 06:23Z fire, run 2 was `queued` with `startedAt` still null, so its
// age was taken from its own `createdAt` of 04:07 -- 2.3h, inside the 6h
// horizon -- and the successor fire was `coalesced` into a run that had not
// started and would die. One fire held the lock ~11h on a 6h cadence.
//
// The fix is to age out the FIRE as well as the run. An execution issue's
// `createdAt` is the fire time and no retry can reset it, so this bound is
// retry-chain-proof where the per-run bound is not. Horizon is one fire
// interval where the trigger makes that derivable (a probe whose value has
// already expired must not suppress its own replacement), falling back to the
// run-age horizon for webhook/api fires that have no cadence to derive from.
const ROUTINE_FIRE_AGE_HORIZON_FALLBACK_MS = ROUTINE_LIVE_RUN_AGE_HORIZON_MS;
// Scheduling jitter means the successor fire can land a beat before the
// predecessor reaches exactly one interval of age. Without a margin that
// re-gates the very fire this bound exists to protect, so shave a minute off
// the derived interval. Also floors the horizon so a sub-minute cron cannot
// collapse it to zero and disable gating altogether.
const ROUTINE_FIRE_AGE_HORIZON_JITTER_MS = 60 * 1000;
const ROUTINE_FIRE_AGE_HORIZON_FLOOR_MS = 5 * 60 * 1000;
// BLO-23379: how many open execution issues to examine when deciding whether a
// routine fire is gated. Only the first genuinely-live one matters, but a
// quota-parked row can sort ahead of it, so a single-row lookup would report
// "nothing live" while a run is in flight. Bounded to keep the scan cheap.
const ROUTINE_LIVE_EXECUTION_ISSUE_SCAN_LIMIT = 10;
const TERMINAL_ISSUE_STATUSES = new Set(["done", "cancelled"]);
const MAX_CATCH_UP_RUNS = 25;
const MAX_ROUTINE_REVISIONS = 100;
const ACTIVITY_GATE_IGNORED_ACTIONS = [
  "issue.read_marked",
  "issue.read_unmarked",
  "issue.inbox_archived",
  "issue.inbox_unarchived",
];
const ACTIVITY_GATE_EVALUATION_KEY = "__paperclipActivityGateEvaluation";
// `activity_log.created_at` is stamped at transaction start, so a row this close behind `now` can
// still be uncommitted. An evaluation saves the ids it saw; any other id there later is a late commit.
// shortcut: a transaction (or app-ahead clock skew) longer than this is still missed (raise it), and
// a row that newly enters scope there (e.g. an issue moved into the project) fires once extra.
const ACTIVITY_GATE_SETTLE_MS = 60_000;
type ActivityGateEvaluation = { at: string; settling: string[] };
// For primary-key joins on a text id. A bare cast rejects values such as an issue identifier.
const uuidOrNull = (text: SQLWrapper) =>
  sql`case when ${text} ~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' then (${text})::uuid end`;
async function resolveCompanyDefaultResponsibleUserId(db: Db, companyId: string) {
  const company = await db
    .select({ defaultResponsibleUserId: companies.defaultResponsibleUserId })
    .from(companies)
    .where(eq(companies.id, companyId))
    .then((rows) => rows[0] ?? null);
  if (company?.defaultResponsibleUserId) return company.defaultResponsibleUserId;

  const owner = await db
    .select({ userId: companyMemberships.principalId })
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.status, "active"),
        eq(companyMemberships.membershipRole, "owner"),
      ),
    )
    .orderBy(asc(companyMemberships.createdAt), asc(companyMemberships.id))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  return owner?.userId ?? null;
}

async function resolveRoutineResponsibleUserId(db: Db, companyId: string, actorUserId: string | null | undefined, parentIssueId?: string | null) {
  if (actorUserId) return actorUserId;
  if (parentIssueId) {
    const parent = await db
      .select({ responsibleUserId: issues.responsibleUserId, createdByUserId: issues.createdByUserId })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, parentIssueId)))
      .then((rows) => rows[0] ?? null);
    if (parent?.responsibleUserId) return parent.responsibleUserId;
    if (parent?.createdByUserId) return parent.createdByUserId;
  }
  return resolveCompanyDefaultResponsibleUserId(db, companyId);
}

type Actor = { agentId?: string | null; userId?: string | null; runId?: string | null };
type RoutineRow = typeof routines.$inferSelect;
type RoutineTriggerRow = typeof routineTriggers.$inferSelect;

const ROUTINE_DESCRIPTION_DOCUMENT_KEY = "description" as const;

interface RoutineTriggerSecretRestoreMaterial extends RoutineTriggerSecretMaterial {
  triggerId: string;
}

function routineWebhookSecretConfigPath(secretId: string) {
  return `webhookSecret:${secretId}`;
}

function assertTimeZone(timeZone: string) {
  try {
    getZonedMinuteFormatter(timeZone).format(new Date());
  } catch {
    throw unprocessable(`Invalid timezone: ${timeZone}`);
  }
}

/**
 * The first UTC minute strictly after `after` whose wall clock in `timeZone`
 * matches the cron expression, or null when none falls within the five-year
 * search horizon. Throws `unprocessable` for an invalid timezone or cron, and
 * a RangeError for an invalid `after` or one outside the years
 * `searchNextZonedCronTick` supports (no caller comes near them).
 *
 * BLO-32638: this used to step one UTC minute at a time, re-parsing the cron
 * and calling `Intl` on every step -- ~527,000 steps for a yearly cron. The
 * routine fire-gap gauge called it seven times per trigger on every 15 s
 * scrape tick, and helm revision 798 spent 95-135 s of synchronous CPU per
 * tick until the liveness probe killed the pods. `searchNextZonedCronTick`
 * returns the same answer by jumping between candidate wall-clock times; see
 * zoned-cron.ts for how it stays exact across DST transitions.
 */
export function nextCronTickInTimeZone(expression: string, timeZone: string, after: Date) {
  const trimmed = expression.trim();
  assertTimeZone(timeZone);
  const error = validateCron(trimmed);
  if (error) {
    throw unprocessable(error);
  }

  const search = searchNextZonedCronTick(parseCron(trimmed), after, (ms) => getZonedMinuteParts(ms, timeZone));
  if (search.exhausted) {
    // Unreachable for any IANA zone (see ZONED_CRON_SEARCH_MAX_STEPS). If it
    // ever fires, the caller sees "no tick within the horizon", which every
    // caller already handles, rather than an unbounded search.
    logger.warn(
      { cronExpression: trimmed, timeZone, after: after.toISOString(), steps: search.steps, lookups: search.lookups },
      "cron next-tick search exhausted its step budget; treating it as no tick within the horizon",
    );
  }
  return search.tick;
}

// BLO-31996: how long one fire may hold the dispatch lock, derived from the
// trigger's own cadence. A scheduled fire is a point-in-time probe whose value
// expires when its replacement is due, so the horizon is one interval less a
// jitter margin. Non-schedule triggers (webhook/api) have no cadence to derive
// from and fall back to the run-age horizon.
//
// Sampled forward from `now` rather than read from stored state, so it needs no
// migration and self-corrects when a cron is edited.
//
// Ally review, BLO-31996: take the MINIMUM gap over several consecutive ticks,
// not the first one. A single sample is whichever gap the sampling instant
// happens to land in, and for a common weekday cron that is off by 3x in the
// dangerous direction: `0 9 * * 1-5` sampled any time before Friday's tick
// yields Fri->Mon = 72h, so a Thursday wedge would hold the lock until the
// following Tuesday. The minimum tracks the cadence that actually applies for
// most of the week. Erring short is the safe direction here because the horizon
// only ever makes the gate MORE willing to release a fire, and genuinely
// in-flight work is protected by the separate started-and-young waiver rather
// than by this number.
const ROUTINE_FIRE_AGE_HORIZON_SAMPLE_TICKS = 6;

/**
 * The trigger's sampled cadence in milliseconds -- the shortest AND the longest
 * gap between consecutive scheduled ticks over the sample -- or null when it
 * has none.
 *
 * BLO-32638 split this out of {@link deriveRoutineFireAgeHorizonMs} so the
 * dispatch bound and the fire-gap alert gauge read ONE derivation. They
 * answer different questions off the same sample and need OPPOSITE extremes
 * of it, so this returns both rather than picking one:
 *
 * - dispatch asks "may this fire still hold the lock?" and wants `minMs`
 *   (see the BLO-31996 note above: erring short only ever releases a fire);
 * - the gauge asks "how long may a healthy routine legitimately go between
 *   fires?" and wants `maxMs`. On an irregular cron the minimum is the wrong
 *   denominator for an alert: `0 15 * * 1-5` samples min 86400s, so
 *   `age > 2 * min` is 172800s, but the legitimate Fri 15:00 -> Mon 15:00 gap
 *   is 259200s -- a ~24h false page every weekend (Ally review on #2352).
 *   The price of `maxMs` is detection latency on such a cron: a dead weekday
 *   routine pages after 2 * 72h instead of 2 * 24h. Chosen deliberately --
 *   a rule that pages on healthy behaviour every week is noise, and the
 *   measured incident (a 1h cadence) is regular, so it is unaffected.
 *
 * If each caller sampled the cron itself they would silently drift apart on
 * the next edit to either.
 *
 * PEN-4711: the tick-bounded walk under-samples `maxMs` whenever the longest
 * gap recurs less often than once per ROUTINE_FIRE_AGE_HORIZON_SAMPLE_TICKS
 * gaps. That was NOT the exotic case the original note guessed at -- it is any
 * day-of-week cron firing more than ~6 times a week, e.g. the twice-daily
 * `0 9,14 * * 1-5`, which paged every weekend on a healthy routine.
 * {@link deriveDaySkipGapMs} now supplies that gap arithmetically, so every
 * weekly pattern is covered at zero extra search cost.
 *
 * ponytail: a cron whose longest gap is neither weekly nor within a day --
 * a daily cron restricted to some months, say -- is still under-sampled and
 * can page once at that gap, since the arithmetic path deliberately declines
 * any cron with a restricted day-of-month or month field. No such trigger
 * exists today. Upgrade path if one appears: publish a deadline (the second
 * scheduled tick after the last completed fire) instead of a cadence.
 *
 * Returns null rather than a fallback because the two callers want opposite
 * things from "no cadence": dispatch keeps gating on a flat horizon, while the
 * gauge must emit no interval series at all so the alert's vector match drops
 * the routine. A number here cannot express the second.
 *
 * Memoized per (timezone, cron) -- see {@link routineFireGapsMemo}. The gauge
 * re-derives every trigger on every 15 s scrape tick, so in steady state a
 * tick reads the memo and makes no `Intl` calls at all.
 */
export function deriveRoutineFireGapsMs(
  trigger: Pick<RoutineTriggerRow, "kind" | "cronExpression" | "timezone"> | null | undefined,
  now: Date,
): RoutineFireGaps | null {
  if (trigger?.kind !== "schedule" || !trigger.cronExpression || !trigger.timezone) return null;
  const nowMs = now.getTime();
  const key = `${trigger.timezone}\n${trigger.cronExpression}`;
  const memo = routineFireGapsMemo.get(key);
  if (memo && memo.computedAtMs <= nowMs && nowMs < memo.validUntilMs) {
    return memo.gaps === null ? null : { ...memo.gaps };
  }

  const sample = sampleRoutineFireGapsMs(trigger.cronExpression, trigger.timezone, now);
  routineFireGapsMemo.delete(key);
  if (routineFireGapsMemo.size >= ROUTINE_FIRE_GAPS_MEMO_MAX_ENTRIES) {
    const oldest = routineFireGapsMemo.keys().next();
    if (!oldest.done) routineFireGapsMemo.delete(oldest.value);
  }
  routineFireGapsMemo.set(key, {
    computedAtMs: nowMs,
    validUntilMs: sample.firstTickMs ?? nowMs + ROUTINE_FIRE_GAPS_NO_TICK_TTL_MS,
    gaps: sample.gaps,
  });
  return sample.gaps === null ? null : { ...sample.gaps };
}

type RoutineFireGaps = { minMs: number; maxMs: number };

/**
 * BLO-32638: {@link deriveRoutineFireGapsMs} results per (timezone, cron).
 *
 * The sample is the run of ticks that starts at the first tick after `now`, so
 * it stays the same until that tick passes. Reusing a result for any later
 * `now` before `validUntilMs` (the first tick) therefore gives exactly what a
 * fresh derivation would. When that tick passes, the entry is re-derived.
 * Results with no first tick (an unparseable cron or timezone, or no tick
 * within the search horizon) are kept for {@link ROUTINE_FIRE_GAPS_NO_TICK_TTL_MS}.
 * That also limits the "failed to derive" warning to one per hour per trigger,
 * instead of one per scrape tick. A `now` earlier than the one an entry was
 * derived at always re-derives.
 *
 * Bounded at {@link ROUTINE_FIRE_GAPS_MEMO_MAX_ENTRIES} entries, evicting the
 * oldest, so edited crons cannot grow it without limit.
 */
const routineFireGapsMemo = new Map<string, { computedAtMs: number; validUntilMs: number; gaps: RoutineFireGaps | null }>();
const ROUTINE_FIRE_GAPS_MEMO_MAX_ENTRIES = 1024;
const ROUTINE_FIRE_GAPS_NO_TICK_TTL_MS = 60 * 60 * 1000;

/** Test hook: forget every memoized {@link deriveRoutineFireGapsMs} result. */
export function resetRoutineFireGapsMemoForTests() {
  routineFireGapsMemo.clear();
}

/**
 * PEN-4711: the longest gap this cron's DAY pattern imposes, in milliseconds,
 * or null when it imposes none (every day is scheduled) or when the pattern is
 * not weekly.
 *
 * A cron's tick times within a day are identical on every scheduled day -- the
 * minute and hour fields do not vary by date -- so the longest gap across a
 * skipped run of days is fully determined by the parsed fields:
 *
 *   strideDays * 24h - (last tick-of-day offset - first tick-of-day offset)
 *
 * For `0 9,14 * * 1-5` the stride is Fri -> Mon = 3 days and the offsets are
 * 09:00 and 14:00, giving 72h - 5h = 67h: the exact Fri 14:00 -> Mon 09:00
 * gap, derived with no tick search at all.
 *
 * Why arithmetic rather than simply walking further: {@link
 * sampleRoutineFireGapsMs} spends a TICK budget, not a TIME budget, and
 * BLO-32638 caps this whole derivation at seven next-tick searches precisely
 * because its `Intl` cost took helm revision 798 down. Spanning a week costs 11
 * searches on a twice-daily cron and 169 on an hourly one, so lengthening the
 * walk trades this bug for that outage. This costs zero additional searches.
 *
 * Restricted to crons whose day-of-month and month fields are both
 * unrestricted; otherwise the day pattern is not weekly (`0 9 15 5 *` fires
 * yearly) and a stride over days-of-week would be meaningless. Those are left
 * to the walk, which already characterises them correctly because each of its
 * gaps spans a whole period.
 *
 * DST: the stride is counted in calendar days and converted at 24h each, so a
 * gap spanning a transition is off by an hour in one direction or the other.
 * That is immaterial against the alert's `2 *` multiplier -- 67h becoming 66h
 * moves the threshold by 2h in 134h -- and is why the result is folded in as a
 * `max` against the measured walk rather than replacing it.
 */
function deriveDaySkipGapMs(cronExpression: string): number | null {
  const cron = parseCron(cronExpression);
  // 31 and 12 are the full sets `parseField` produces for `*`. Both must be
  // unrestricted for the day pattern to repeat weekly.
  if (cron.daysOfMonth.length !== 31 || cron.months.length !== 12) return null;
  const days = cron.daysOfWeek;
  // Every day scheduled (or none) skips nothing, so the walk already sees every
  // gap this cron has.
  if (days.length === 0 || days.length === 7) return null;
  let strideDays = 0;
  for (let i = 0; i < days.length; i += 1) {
    // The last scheduled day of the week wraps to the first of the next one.
    const next = i + 1 < days.length ? days[i + 1]! : days[0]! + 7;
    const stride = next - days[i]!;
    if (stride > strideDays) strideDays = stride;
  }
  if (strideDays <= 1) return null;
  // `hours` and `minutes` are sorted and non-empty (`parseField` throws rather
  // than returning an empty field), so these are the day's first and last tick.
  const firstOffsetMin = cron.hours[0]! * 60 + cron.minutes[0]!;
  const lastOffsetMin =
    cron.hours[cron.hours.length - 1]! * 60 + cron.minutes[cron.minutes.length - 1]!;
  return (strideDays * 24 * 60 - (lastOffsetMin - firstOffsetMin)) * 60_000;
}

function sampleRoutineFireGapsMs(
  cronExpression: string,
  timeZone: string,
  now: Date,
): { gaps: RoutineFireGaps | null; firstTickMs: number | null } {
  try {
    let cursor = nextCronTickInTimeZone(cronExpression, timeZone, now);
    if (!cursor) return { gaps: null, firstTickMs: null };
    const firstTickMs = cursor.getTime();
    let gaps: RoutineFireGaps | null = null;
    for (let i = 0; i < ROUTINE_FIRE_AGE_HORIZON_SAMPLE_TICKS; i += 1) {
      const next = nextCronTickInTimeZone(cronExpression, timeZone, cursor);
      if (!next) break;
      const gapMs = next.getTime() - cursor.getTime();
      cursor = next;
      if (!Number.isFinite(gapMs) || gapMs <= 0) continue;
      if (gaps === null) gaps = { minMs: gapMs, maxMs: gapMs };
      else {
        if (gapMs < gaps.minMs) gaps.minMs = gapMs;
        if (gapMs > gaps.maxMs) gaps.maxMs = gapMs;
      }
    }
    // PEN-4711: the walk above is bounded in TICKS, so on a cron that fires
    // more often than ROUTINE_FIRE_AGE_HORIZON_SAMPLE_TICKS times a week it
    // never reaches the day-skip gap -- `0 9,14 * * 1-5` spans only Mon -> Thu.
    // `maxMs` then came back as the 19h overnight gap against a legitimate 67h
    // Fri -> Mon idle, and PaperclipRoutineFireGap false-paged for ~28h every
    // weekend on a healthy routine. Derive that gap arithmetically instead.
    //
    // ONLY `maxMs` is widened. `minMs` is the dispatch-lock horizon's input
    // (BLO-31996) and a day-skip gap is by construction never the shortest gap,
    // so that caller is untouched by this.
    const daySkipGapMs = deriveDaySkipGapMs(cronExpression);
    if (gaps !== null && daySkipGapMs !== null && daySkipGapMs > gaps.maxMs) {
      gaps.maxMs = daySkipGapMs;
    }
    // No usable gap at all (a cron that fires once and never again) means
    // there is no cadence.
    return { gaps, firstTickMs };
  } catch (err) {
    // A cron that no longer validates must not take routine dispatch (or the
    // metrics refresh) down with it.
    logger.warn({ err, cronExpression }, "failed to derive routine fire interval");
    return { gaps: null, firstTickMs: null };
  }
}

export function deriveRoutineFireAgeHorizonMs(
  trigger: Pick<RoutineTriggerRow, "kind" | "cronExpression" | "timezone"> | null | undefined,
  now: Date,
) {
  const gaps = deriveRoutineFireGapsMs(trigger, now);
  // No cadence to bound against -- a webhook/api trigger, an unparseable cron,
  // or a cron that fires once and never again -- so keep the flat fallback and
  // keep gating.
  if (gaps === null) return ROUTINE_FIRE_AGE_HORIZON_FALLBACK_MS;
  return Math.max(
    ROUTINE_FIRE_AGE_HORIZON_FLOOR_MS,
    gaps.minMs - ROUTINE_FIRE_AGE_HORIZON_JITTER_MS,
  );
}

function isSubHourlyCronExpression(expression: string, timeZone: string, after: Date) {
  const firstTick = nextCronTickInTimeZone(expression, timeZone, after);
  if (!firstTick) return false;

  const windowEnd = firstTick.getTime() + 24 * 60 * 60 * 1000;
  let occurrenceCount = 1;
  let cursor = firstTick;
  while (occurrenceCount <= 24) {
    const nextTick = nextCronTickInTimeZone(expression, timeZone, cursor);
    if (!nextTick || nextTick.getTime() >= windowEnd) return false;
    occurrenceCount += 1;
    cursor = nextTick;
  }
  return true;
}

function nextResultText(status: string, issueId?: string | null) {
  if (status === "issue_created" && issueId) return `Created execution issue ${issueId}`;
  if (status === "coalesced") return "Coalesced into an existing live execution issue";
  if (status === "skipped_paused") return "Skipped because the project is paused";
  if (status === "skipped") return "Skipped because a live execution issue already exists";
  if (status === "completed") return "Execution issue completed";
  // PEN-5281: `blocked` on this fleet is usually a temporary wait on a
  // dependency, not a failed firing. The run row still goes `failed` (it did
  // before this issue too), but the trigger is the carrier-health surface, and
  // reporting a waiting routine as failed there is the same habituation risk
  // that made the stale "Execution failed" expensive in the first place.
  if (status === "blocked") return "Execution issue blocked";
  if (status === "cancelled") return "Execution issue cancelled";
  if (status === "failed") return "Execution failed";
  return status;
}

function normalizeWebhookTimestampMs(rawTimestamp: string) {
  const parsed = Number(rawTimestamp);
  if (!Number.isFinite(parsed)) return null;
  return parsed > 1e12 ? parsed : parsed * 1000;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBooleanVariableValue(name: string, raw: unknown) {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number" && (raw === 0 || raw === 1)) return raw === 1;
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (["true", "1", "yes", "y", "on"].includes(normalized)) return true;
    if (["false", "0", "no", "n", "off"].includes(normalized)) return false;
  }
  throw unprocessable(`Variable "${name}" must be a boolean`);
}

function parseNumberVariableValue(name: string, raw: unknown) {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw unprocessable(`Variable "${name}" must be a number`);
}

function parseDateVariableValue(name: string, raw: unknown) {
  if (typeof raw !== "string") {
    throw unprocessable(`Variable "${name}" must be a YYYY-MM-DD date`);
  }
  const normalized = raw.trim();
  if (!isValidRoutineDateString(normalized)) {
    throw unprocessable(`Variable "${name}" must be a valid YYYY-MM-DD date`);
  }
  return normalized;
}

function normalizeRoutineVariableValue(variable: RoutineVariable, raw: unknown): string | number | boolean | null {
  if (raw == null) return null;
  if (variable.type === "boolean") return parseBooleanVariableValue(variable.name, raw);
  if (variable.type === "number") return parseNumberVariableValue(variable.name, raw);
  if (variable.type === "date") return parseDateVariableValue(variable.name, raw);

  const normalized = stringifyRoutineVariableValue(raw);
  if (variable.type === "select") {
    if (!variable.options.includes(normalized)) {
      throw unprocessable(`Variable "${variable.name}" must match one of: ${variable.options.join(", ")}`);
    }
  }
  return normalized;
}

function isMissingRoutineVariableValue(value: string | number | boolean | null) {
  return value == null || (typeof value === "string" && value.trim().length === 0);
}

function assertRoutineVariableDefinitions(variables: RoutineVariable[]) {
  for (const variable of variables) {
    if (variable.defaultValue != null) {
      normalizeRoutineVariableValue(variable, variable.defaultValue);
    }
    if (variable.type === "select" && variable.options.length === 0) {
      throw unprocessable(`Variable "${variable.name}" must define at least one option`);
    }
  }
}

function sanitizeRoutineVariableInputs(
  variables: Array<Partial<RoutineVariable> & Pick<RoutineVariable, "name">> | null | undefined,
): RoutineVariable[] {
  return (variables ?? []).map((variable) => ({
    name: variable.name,
    label: variable.label ?? null,
    type: variable.type ?? "text",
    defaultValue: variable.defaultValue ?? null,
    required: variable.required ?? true,
    options: variable.options ?? [],
  }));
}

function assertScheduleCompatibleVariables(variables: RoutineVariable[]) {
  const missingDefaults = variables
    .filter((variable) => variable.required)
    .filter((variable) => {
      try {
        return isMissingRoutineVariableValue(normalizeRoutineVariableValue(variable, variable.defaultValue));
      } catch {
        return true;
      }
    })
    .map((variable) => variable.name);
  if (missingDefaults.length > 0) {
    throw unprocessable(
      `Scheduled routines require defaults for required variables: ${missingDefaults.join(", ")}`,
    );
  }
}

function statusRequiresDefaultAgent(status: string) {
  return status === "active";
}

function normalizeDraftRoutineStatus(status: string, assigneeAgentId: string | null | undefined) {
  if (statusRequiresDefaultAgent(status) && !assigneeAgentId) {
    return "paused";
  }
  return status;
}

function assertRoutineCanEnable(status: string, assigneeAgentId: string | null | undefined) {
  if (statusRequiresDefaultAgent(status) && !assigneeAgentId) {
    throw unprocessable("Default agent required");
  }
}

function collectProvidedRoutineVariables(
  source: "schedule" | "manual" | "api" | "webhook",
  payload: Record<string, unknown> | null | undefined,
  variables: Record<string, unknown> | null | undefined,
) {
  const nestedVariables = isPlainRecord(payload) && isPlainRecord(payload.variables) ? payload.variables : {};
  const provided = {
    ...(source === "webhook" && payload ? payload : {}),
    ...nestedVariables,
    ...(variables ?? {}),
  };
  delete provided.variables;
  return provided;
}

function resolveRoutineVariableValues(
  variables: RoutineVariable[],
  input: {
    source: "schedule" | "manual" | "api" | "webhook";
    payload?: Record<string, unknown> | null;
    variables?: Record<string, unknown> | null;
    automaticVariables?: Record<string, string | number | boolean>;
  },
) {
  if (variables.length === 0) return {} as Record<string, string | number | boolean>;
  const provided = collectProvidedRoutineVariables(input.source, input.payload, input.variables);
  const automaticVariables = input.automaticVariables ?? {};
  const resolved: Record<string, string | number | boolean> = {};
  const missing: string[] = [];

  for (const variable of variables) {
    // Workspace-derived automatic values are authoritative for variables that
    // Paperclip manages from execution context, so callers cannot override them.
    const candidate = automaticVariables[variable.name] !== undefined
      ? automaticVariables[variable.name]
      : provided[variable.name] !== undefined
        ? provided[variable.name]
        : variable.defaultValue;
    const normalized = normalizeRoutineVariableValue(variable, candidate);
    if (normalized == null || (typeof normalized === "string" && normalized.trim().length === 0)) {
      if (variable.required) missing.push(variable.name);
      continue;
    }
    resolved[variable.name] = normalized;
  }

  if (missing.length > 0) {
    throw unprocessable(`Missing routine variables: ${missing.join(", ")}`);
  }

  return resolved;
}

function mergeRoutineRunPayload(
  payload: Record<string, unknown> | null | undefined,
  variables: Record<string, string | number | boolean>,
) {
  if (Object.keys(variables).length === 0) return payload ?? null;
  if (!payload) return { variables };
  const existingVariables = isPlainRecord(payload.variables) ? payload.variables : {};
  return {
    ...payload,
    variables: {
      ...existingVariables,
      ...variables,
    },
  };
}

function normalizeRoutineDispatchFingerprintValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (value == null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => normalizeRoutineDispatchFingerprintValue(item));
  if (isPlainRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, normalizeRoutineDispatchFingerprintValue(value[key])]),
    );
  }
  return String(value);
}

function createRoutineDispatchFingerprint(input: {
  payload: Record<string, unknown> | null;
  projectId: string | null;
  projectWorkspaceId: string | null;
  assigneeAgentId: string | null;
  routineRevisionId: string | null;
  routineEnvFingerprint: string | null;
  executionWorkspaceId?: string | null;
  executionWorkspacePreference?: string | null;
  executionWorkspaceSettings?: Record<string, unknown> | null;
  title: string;
  description: string | null;
}) {
  const canonical = JSON.stringify(normalizeRoutineDispatchFingerprintValue(input));
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function createRoutineEnvFingerprint(env: unknown) {
  const canonical = JSON.stringify(normalizeRoutineDispatchFingerprintValue(env ?? null));
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function readManagedRoutineIssueTemplate(defaultsJson: Record<string, unknown> | null | undefined) {
  const value = defaultsJson?.issueTemplate;
  if (!isPlainRecord(value)) return null;
  return {
    surfaceVisibility: typeof value.surfaceVisibility === "string" ? value.surfaceVisibility : null,
    originId: typeof value.originId === "string" && value.originId.trim() ? value.originId.trim() : null,
    billingCode: typeof value.billingCode === "string" && value.billingCode.trim() ? value.billingCode.trim() : null,
  };
}

function routineUsesWorkspaceBranch(routine: typeof routines.$inferSelect) {
  return (routine.variables ?? []).some((variable) => variable.name === WORKSPACE_BRANCH_ROUTINE_VARIABLE)
    || extractRoutineVariableNames([routine.title, routine.description]).includes(WORKSPACE_BRANCH_ROUTINE_VARIABLE);
}

function routineRevisionSnapshotRoutine(routine: RoutineRow): RoutineRevisionSnapshotV1["routine"] {
  return {
    id: routine.id,
    companyId: routine.companyId,
    projectId: routine.projectId,
    goalId: routine.goalId,
    parentIssueId: routine.parentIssueId,
    title: routine.title,
    description: routine.description,
    assigneeAgentId: routine.assigneeAgentId,
    priority: routine.priority as RoutineRevisionSnapshotV1["routine"]["priority"],
    status: routine.status as RoutineRevisionSnapshotV1["routine"]["status"],
    concurrencyPolicy: routine.concurrencyPolicy as RoutineRevisionSnapshotV1["routine"]["concurrencyPolicy"],
    catchUpPolicy: routine.catchUpPolicy as RoutineRevisionSnapshotV1["routine"]["catchUpPolicy"],
    variables: routine.variables ?? [],
    env: routine.env ?? null,
    responsibleUserId: routine.responsibleUserId ?? null,
  };
}

function routineRevisionSnapshotTrigger(trigger: RoutineTriggerRow): RoutineRevisionSnapshotV1["triggers"][number] {
  return {
    id: trigger.id,
    kind: trigger.kind as RoutineRevisionSnapshotV1["triggers"][number]["kind"],
    label: trigger.label,
    enabled: trigger.enabled,
    cronExpression: trigger.cronExpression,
    timezone: trigger.timezone,
    publicId: trigger.publicId,
    signingMode: trigger.signingMode as RoutineRevisionSnapshotV1["triggers"][number]["signingMode"],
    replayWindowSec: trigger.replayWindowSec,
  };
}

export async function buildRoutineRevisionSnapshot(
  executor: Db,
  routine: RoutineRow,
): Promise<RoutineRevisionSnapshotV1> {
  const triggers = await executor
    .select()
    .from(routineTriggers)
    .where(and(eq(routineTriggers.companyId, routine.companyId), eq(routineTriggers.routineId, routine.id)))
    .orderBy(asc(routineTriggers.createdAt), asc(routineTriggers.id));

  return {
    version: 1,
    routine: routineRevisionSnapshotRoutine(routine),
    triggers: triggers.map(routineRevisionSnapshotTrigger),
  };
}

function canonicalSnapshot(value: RoutineRevisionSnapshotV1) {
  return JSON.stringify(value);
}

function snapshotsMatch(left: RoutineRevisionSnapshotV1, right: RoutineRevisionSnapshotV1) {
  return canonicalSnapshot(left) === canonicalSnapshot(right);
}

function routineCurrentFieldsMatch(left: RoutineRow, right: RoutineRow) {
  return snapshotsMatch(
    { version: 1, routine: routineRevisionSnapshotRoutine(left), triggers: [] },
    { version: 1, routine: routineRevisionSnapshotRoutine(right), triggers: [] },
  );
}

// Pipeline saves once stored `triggers: []` whatever the routine had. Each trigger change appends
// its own revision, so the newest other revision before such a row holds the real list.
const PIPELINE_SAVE_SUMMARIES = ["Created pipeline automation", "Updated pipeline automation", "Updated pipeline stage secrets"];

/** `rows` must be one routine's revisions, newest first, without gaps. */
async function fillLegacyPipelineTriggers(executor: Db, rows: (typeof routineRevisions.$inferSelect)[]) {
  const filled = [...rows];
  let known: RoutineRevisionSnapshotV1["triggers"] | undefined;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    const snapshot = row.snapshot as RoutineRevisionSnapshotV1;
    if (snapshot.triggers.length > 0 || !PIPELINE_SAVE_SUMMARIES.includes(row.changeSummary ?? "")) {
      known = snapshot.triggers;
      continue;
    }
    if (!known) {
      const [older] = await executor
        .select({ snapshot: routineRevisions.snapshot })
        .from(routineRevisions)
        .where(
          and(
            eq(routineRevisions.companyId, row.companyId),
            eq(routineRevisions.routineId, row.routineId),
            lt(routineRevisions.revisionNumber, row.revisionNumber),
            or(
              sql`${routineRevisions.snapshot} -> 'triggers' <> '[]'`,
              isNull(routineRevisions.changeSummary),
              notInArray(routineRevisions.changeSummary, PIPELINE_SAVE_SUMMARIES),
            ),
          ),
        )
        .orderBy(desc(routineRevisions.revisionNumber))
        .limit(1);
      known = (older?.snapshot as RoutineRevisionSnapshotV1 | undefined)?.triggers ?? [];
    }
    filled[i] = { ...row, snapshot: { ...snapshot, triggers: known } };
  }
  return filled;
}

function mapRoutineRevision(row: typeof routineRevisions.$inferSelect): RoutineRevision {
  return {
    ...row,
    snapshot: row.snapshot as RoutineRevisionSnapshotV1,
  };
}

function mapRoutineDescriptionDocument(row: {
  id: string;
  companyId: string;
  routineId: string;
  key: string;
  title: string | null;
  format: string;
  latestBody: string;
  latestRevisionId: string | null;
  latestRevisionNumber: number;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  updatedByAgentId: string | null;
  updatedByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}): RoutineDescriptionDocument {
  return {
    id: row.id,
    companyId: row.companyId,
    routineId: row.routineId,
    key: ROUTINE_DESCRIPTION_DOCUMENT_KEY,
    title: row.title,
    format: "markdown",
    body: row.latestBody,
    latestRevisionId: row.latestRevisionId,
    latestRevisionNumber: row.latestRevisionNumber,
    createdByAgentId: row.createdByAgentId,
    createdByUserId: row.createdByUserId,
    updatedByAgentId: row.updatedByAgentId,
    updatedByUserId: row.updatedByUserId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// `issues.originRunId` is free text (plugins write their own) and a uuid column rejects anything
// else. `isUuidLike` trims before it matches, so bind the trimmed value: Postgres rejects a padded uuid.
function routineRunIdFrom(originRunId: string | null) {
  const id = originRunId?.trim();
  return id && isUuidLike(id) ? id : null;
}

// PEN-5281: carry a run's late-arriving terminal status back onto its
// trigger, so `lastResult` reports what the execution issue actually did
// rather than whatever the dispatch attempt last wrote there.
//
// This writes `lastResult` and NOTHING else, deliberately. It is a correction
// to a fire that is already recorded, not a new fire, so every "when did this
// last run" column has to be left alone: `lastFiredAt`, `nextRunAt`,
// `lastEnqueuedAt`, and -- the one that is easy to miss -- the ROUTINE row's
// `lastTriggeredAt`. That is why this does not go through
// `updateRoutineTouchedState`, which always writes `routines.lastTriggeredAt`
// unconditionally (`:1443`). A newer fire on the same routine can come from a
// path this trigger knows nothing about -- a manual or API run, which carries
// `triggerId: null` but still advances `lastTriggeredAt`, or a second trigger
// on the routine -- so routing a correction through that helper would rewind
// the routine to an older fire and make a live routine read as if it had not
// run since. That is this very defect, one table over (Ally review, #3276).
//
// The newest-fire test is the UPDATE's own predicate rather than a preceding
// SELECT: check-then-act would still lose to a fire landing in between, and
// this costs one round trip instead of two.
async function syncTriggerResultForFinalizedRun(
  executor: Db,
  run: typeof routineRuns.$inferSelect,
  status: string,
) {
  if (!run.triggerId) return;
  await executor
    .update(routineTriggers)
    .set({ lastResult: nextResultText(status), updatedAt: new Date() })
    .where(and(
      eq(routineTriggers.id, run.triggerId),
      or(
        isNull(routineTriggers.lastFiredAt),
        lte(routineTriggers.lastFiredAt, run.triggeredAt),
      ),
    ));
}

// For direct `issues` cancels, which bypass `syncRunStatusForIssue`. Call it in the cancel's transaction.
export async function closeRoutineRunsForCancelledIssues(
  executor: Db,
  companyId: string,
  originRunIds: (string | null)[],
  now: Date,
) {
  const runIds = originRunIds.map(routineRunIdFrom).filter((id): id is string => id !== null);
  if (runIds.length === 0) return;
  const closed = await executor
    .update(routineRuns)
    .set({
      status: "failed",
      failureReason: "Execution issue moved to cancelled",
      completedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(routineRuns.companyId, companyId),
        inArray(routineRuns.id, runIds),
        // Never rewrite an outcome the fire already recorded.
        eq(routineRuns.status, "issue_created"),
      ),
    )
    .returning();
  for (const run of closed) {
    await syncTriggerResultForFinalizedRun(executor, run, "cancelled");
  }
}

export function routineService(
  db: Db,
  deps: {
    heartbeat?: IssueAssignmentWakeupDeps;
    pluginWorkerManager?: PluginWorkerManager;
    runtimeEnv?: Record<string, string | undefined>;
  } = {},
) {
  const issueSvc = issueService(db);
  const secretsSvc = secretService(db);
  const instanceSettings = instanceSettingsService(db);
  const runtimeEnv = deps.runtimeEnv ?? process.env;
  const heartbeat = deps.heartbeat ?? heartbeatService(db, {
    pluginWorkerManager: deps.pluginWorkerManager,
  });

  async function getRoutineById(id: string) {
    return db
      .select()
      .from(routines)
      .where(eq(routines.id, id))
      .then((rows) => rows[0] ?? null);
  }

  async function getManagedRoutineBinding(routine: typeof routines.$inferSelect) {
    return db
      .select({
        pluginKey: pluginManagedResources.pluginKey,
        defaultsJson: pluginManagedResources.defaultsJson,
        manifestJson: plugins.manifestJson,
      })
      .from(pluginManagedResources)
      .innerJoin(plugins, eq(pluginManagedResources.pluginId, plugins.id))
      .where(
        and(
          eq(pluginManagedResources.companyId, routine.companyId),
          eq(pluginManagedResources.resourceKind, "routine"),
          eq(pluginManagedResources.resourceId, routine.id),
        ),
      )
      .then((rows) => rows[0] ?? null);
  }

  async function listManagedRoutineMetadata(routineIds: string[]) {
    if (routineIds.length === 0) return new Map<string, RoutineManagedByPlugin>();
    const rows = await db
      .select({
        id: pluginManagedResources.id,
        pluginId: pluginManagedResources.pluginId,
        pluginKey: pluginManagedResources.pluginKey,
        manifestJson: plugins.manifestJson,
        resourceKey: pluginManagedResources.resourceKey,
        resourceId: pluginManagedResources.resourceId,
        defaultsJson: pluginManagedResources.defaultsJson,
        createdAt: pluginManagedResources.createdAt,
        updatedAt: pluginManagedResources.updatedAt,
      })
      .from(pluginManagedResources)
      .innerJoin(plugins, eq(pluginManagedResources.pluginId, plugins.id))
      .where(
        and(
          eq(pluginManagedResources.resourceKind, "routine"),
          inArray(pluginManagedResources.resourceId, routineIds),
        ),
      );
    return new Map(rows.map((row) => [
      row.resourceId,
      {
        id: row.id,
        pluginId: row.pluginId,
        pluginKey: row.pluginKey,
        pluginDisplayName: row.manifestJson.displayName ?? row.pluginKey,
        resourceKind: "routine",
        resourceKey: row.resourceKey,
        defaultsJson: row.defaultsJson,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      } satisfies RoutineManagedByPlugin,
    ]));
  }

  async function getTriggerById(id: string) {
    return db
      .select()
      .from(routineTriggers)
      .where(eq(routineTriggers.id, id))
      .then((rows) => rows[0] ?? null);
  }

  async function getRoutineDescriptionDocument(
    routineId: string,
    executor: Db | any = db,
  ): Promise<RoutineDescriptionDocument | null> {
    const row = await executor
      .select({
        id: documents.id,
        companyId: documents.companyId,
        routineId: routineDocuments.routineId,
        key: routineDocuments.key,
        title: documents.title,
        format: documents.format,
        latestBody: documents.latestBody,
        latestRevisionId: documents.latestRevisionId,
        latestRevisionNumber: documents.latestRevisionNumber,
        createdByAgentId: documents.createdByAgentId,
        createdByUserId: documents.createdByUserId,
        updatedByAgentId: documents.updatedByAgentId,
        updatedByUserId: documents.updatedByUserId,
        createdAt: documents.createdAt,
        updatedAt: documents.updatedAt,
      })
      .from(routineDocuments)
      .innerJoin(documents, eq(routineDocuments.documentId, documents.id))
      .where(and(
        eq(routineDocuments.routineId, routineId),
        eq(routineDocuments.key, ROUTINE_DESCRIPTION_DOCUMENT_KEY),
      ))
      .then((rows: any[]) => rows[0] ?? null);
    return row ? mapRoutineDescriptionDocument(row) : null;
  }

  async function upsertRoutineDescriptionDocument(
    executor: Db | any,
    routine: RoutineRow,
    actor: Actor,
    options: { changeSummary?: string | null } = {},
  ): Promise<RoutineDescriptionDocument> {
    if (executor === db) {
      return db.transaction(async (tx) => (
        upsertRoutineDescriptionDocument(tx as unknown as Db, routine, actor, options)
      ));
    }

    const now = new Date();
    const body = routine.description ?? "";
    const existing = await getRoutineDescriptionDocument(routine.id, executor);

    if (existing) {
      if (existing.body === body) return existing;
      const nextRevisionNumber = existing.latestRevisionNumber + 1;
      const [revision] = await executor
        .insert(documentRevisions)
        .values({
          companyId: routine.companyId,
          documentId: existing.id,
          revisionNumber: nextRevisionNumber,
          title: "Routine description",
          format: "markdown",
          body,
          changeSummary: options.changeSummary ?? null,
          createdByAgentId: actor.agentId ?? null,
          createdByUserId: actor.userId ?? null,
          createdByRunId: actor.runId ?? null,
          createdAt: now,
        })
        .returning();

      await executor
        .update(documents)
        .set({
          title: "Routine description",
          format: "markdown",
          latestBody: body,
          latestRevisionId: revision.id,
          latestRevisionNumber: nextRevisionNumber,
          updatedByAgentId: actor.agentId ?? null,
          updatedByUserId: actor.userId ?? null,
          updatedAt: now,
        })
        .where(eq(documents.id, existing.id));
      await executor
        .update(routineDocuments)
        .set({ updatedAt: now })
        .where(eq(routineDocuments.documentId, existing.id));

      return {
        ...existing,
        title: "Routine description",
        body,
        latestRevisionId: revision.id,
        latestRevisionNumber: nextRevisionNumber,
        updatedByAgentId: actor.agentId ?? null,
        updatedByUserId: actor.userId ?? null,
        updatedAt: now,
      };
    }

    const [document] = await executor
      .insert(documents)
      .values({
        companyId: routine.companyId,
        title: "Routine description",
        format: "markdown",
        latestBody: body,
        latestRevisionId: null,
        latestRevisionNumber: 1,
        createdByAgentId: actor.agentId ?? null,
        createdByUserId: actor.userId ?? null,
        updatedByAgentId: actor.agentId ?? null,
        updatedByUserId: actor.userId ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    const [revision] = await executor
      .insert(documentRevisions)
      .values({
        companyId: routine.companyId,
        documentId: document.id,
        revisionNumber: 1,
        title: "Routine description",
        format: "markdown",
        body,
        changeSummary: options.changeSummary ?? null,
        createdByAgentId: actor.agentId ?? null,
        createdByUserId: actor.userId ?? null,
        createdByRunId: actor.runId ?? null,
        createdAt: now,
      })
      .returning();
    await executor
      .update(documents)
      .set({ latestRevisionId: revision.id })
      .where(eq(documents.id, document.id));
    await executor.insert(routineDocuments).values({
      companyId: routine.companyId,
      routineId: routine.id,
      documentId: document.id,
      key: ROUTINE_DESCRIPTION_DOCUMENT_KEY,
      createdAt: now,
      updatedAt: now,
    });

    return {
      id: document.id,
      companyId: routine.companyId,
      routineId: routine.id,
      key: ROUTINE_DESCRIPTION_DOCUMENT_KEY,
      title: document.title,
      format: "markdown",
      body,
      latestRevisionId: revision.id,
      latestRevisionNumber: 1,
      createdByAgentId: document.createdByAgentId,
      createdByUserId: document.createdByUserId,
      updatedByAgentId: document.updatedByAgentId,
      updatedByUserId: document.updatedByUserId,
      createdAt: document.createdAt,
      updatedAt: document.updatedAt,
    };
  }

  async function appendRoutineRevision(
    executor: Db,
    routine: RoutineRow,
    actor: Actor,
    options: {
      changeSummary?: string | null;
      restoredFromRevisionId?: string | null;
    } = {},
  ) {
    const snapshot = await buildRoutineRevisionSnapshot(executor, routine);
    const nextRevisionNumber = routine.latestRevisionId ? routine.latestRevisionNumber + 1 : 1;
    const now = new Date();
    const [revision] = await executor
      .insert(routineRevisions)
      .values({
        companyId: routine.companyId,
        routineId: routine.id,
        revisionNumber: nextRevisionNumber,
        title: snapshot.routine.title,
        description: snapshot.routine.description,
        snapshot,
        changeSummary: options.changeSummary ?? null,
        restoredFromRevisionId: options.restoredFromRevisionId ?? null,
        createdByAgentId: actor.agentId ?? null,
        createdByUserId: actor.userId ?? null,
        createdByRunId: actor.runId ?? null,
        responsibleUserId: snapshot.routine.responsibleUserId ?? null,
        createdAt: now,
      })
      .returning();

    const [updatedRoutine] = await executor
      .update(routines)
      .set({
        latestRevisionId: revision.id,
        latestRevisionNumber: nextRevisionNumber,
        updatedAt: now,
      })
      .where(eq(routines.id, routine.id))
      .returning();

    const routineForDocument = updatedRoutine ?? {
      ...routine,
      latestRevisionId: revision.id,
      latestRevisionNumber: nextRevisionNumber,
      updatedAt: now,
    };
    await upsertRoutineDescriptionDocument(executor, routineForDocument, actor, {
      changeSummary: options.changeSummary ?? null,
    });

    return {
      routine: routineForDocument,
      revision: mapRoutineRevision(revision),
    };
  }

  async function assertRoutineAccess(companyId: string, routineId: string) {
    const routine = await getRoutineById(routineId);
    if (!routine) throw notFound("Routine not found");
    if (routine.companyId !== companyId) throw forbidden("Routine must belong to same company");
    return routine;
  }

  async function assertRestorableAssignee(
    companyId: string,
    assigneeAgentId: string | null | undefined,
    actor: Actor,
  ) {
    await assertAssignableAgent(db, companyId, assigneeAgentId, { kind: "routine" });
    if (actor.agentId && assigneeAgentId !== actor.agentId) {
      throw forbidden("Agents can only restore routine revisions assigned to themselves");
    }
  }

  async function assertProject(companyId: string, projectId: string | null | undefined) {
    if (!projectId) return;
    const project = await db
      .select({ id: projects.id, companyId: projects.companyId })
      .from(projects)
      .where(eq(projects.id, projectId))
      .then((rows) => rows[0] ?? null);
    if (!project) throw notFound("Project not found");
    if (project.companyId !== companyId) throw unprocessable("Project must belong to same company");
  }

  async function assertGoal(companyId: string, goalId: string) {
    const goal = await db
      .select({ id: goals.id, companyId: goals.companyId })
      .from(goals)
      .where(eq(goals.id, goalId))
      .then((rows) => rows[0] ?? null);
    if (!goal) throw notFound("Goal not found");
    if (goal.companyId !== companyId) throw unprocessable("Goal must belong to same company");
  }

  async function assertParentIssue(companyId: string, issueId: string) {
    const parentIssue = await db
      .select({ id: issues.id, companyId: issues.companyId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    if (!parentIssue) throw notFound("Parent issue not found");
    if (parentIssue.companyId !== companyId) throw unprocessable("Parent issue must belong to same company");
  }

  async function assertRoutineFolder(companyId: string, folderId: string | null | undefined) {
    if (!folderId) return;
    const folder = await db
      .select({ id: folders.id, kind: folders.kind })
      .from(folders)
      .where(and(eq(folders.companyId, companyId), eq(folders.id, folderId)))
      .then((rows) => rows[0] ?? null);
    if (!folder) throw notFound("Folder not found");
    if (folder.kind !== "routine") throw unprocessable("Folder kind must match routine");
  }

  async function listTriggersForRoutineIds(companyId: string, routineIds: string[]) {
    if (routineIds.length === 0) return new Map<string, RoutineTrigger[]>();
    const rows = await db
      .select()
      .from(routineTriggers)
      .where(and(eq(routineTriggers.companyId, companyId), inArray(routineTriggers.routineId, routineIds)))
      .orderBy(asc(routineTriggers.createdAt), asc(routineTriggers.id));
    const map = new Map<string, RoutineTrigger[]>();
    for (const row of rows) {
      const list = map.get(row.routineId) ?? [];
      list.push(row);
      map.set(row.routineId, list);
    }
    return map;
  }

  async function listLatestRunByRoutineIds(companyId: string, routineIds: string[]) {
    if (routineIds.length === 0) return new Map<string, RoutineRunSummary>();
    const rows = await db
      .selectDistinctOn([routineRuns.routineId], {
        id: routineRuns.id,
        companyId: routineRuns.companyId,
        routineId: routineRuns.routineId,
        triggerId: routineRuns.triggerId,
        source: routineRuns.source,
        status: routineRuns.status,
        triggeredAt: routineRuns.triggeredAt,
        idempotencyKey: routineRuns.idempotencyKey,
        triggerPayload: routineRuns.triggerPayload,
        dispatchFingerprint: routineRuns.dispatchFingerprint,
        routineRevisionId: routineRuns.routineRevisionId,
        linkedIssueId: routineRuns.linkedIssueId,
        coalescedIntoRunId: routineRuns.coalescedIntoRunId,
        failureReason: routineRuns.failureReason,
        completedAt: routineRuns.completedAt,
        createdAt: routineRuns.createdAt,
        updatedAt: routineRuns.updatedAt,
        triggerKind: routineTriggers.kind,
        triggerLabel: routineTriggers.label,
        issueIdentifier: issues.identifier,
        issueTitle: issues.title,
        issueStatus: issues.status,
        issuePriority: issues.priority,
        issueUpdatedAt: issues.updatedAt,
      })
      .from(routineRuns)
      .leftJoin(routineTriggers, eq(routineRuns.triggerId, routineTriggers.id))
      .leftJoin(issues, eq(routineRuns.linkedIssueId, issues.id))
      .where(and(eq(routineRuns.companyId, companyId), inArray(routineRuns.routineId, routineIds)))
      .orderBy(routineRuns.routineId, desc(routineRuns.createdAt), desc(routineRuns.id));

    const map = new Map<string, RoutineRunSummary>();
    for (const row of rows) {
      map.set(row.routineId, {
        id: row.id,
        companyId: row.companyId,
        routineId: row.routineId,
        triggerId: row.triggerId,
        source: row.source as RoutineRunSummary["source"],
        status: row.status as RoutineRunSummary["status"],
        triggeredAt: row.triggeredAt,
        idempotencyKey: row.idempotencyKey,
        triggerPayload: row.triggerPayload as Record<string, unknown> | null,
        dispatchFingerprint: row.dispatchFingerprint,
        routineRevisionId: row.routineRevisionId,
        linkedIssueId: row.linkedIssueId,
        coalescedIntoRunId: row.coalescedIntoRunId,
        failureReason: row.failureReason,
        completedAt: row.completedAt,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        linkedIssue: row.linkedIssueId
          ? {
            id: row.linkedIssueId,
            identifier: row.issueIdentifier,
            title: row.issueTitle ?? "Routine execution",
            status: row.issueStatus ?? "todo",
            priority: row.issuePriority ?? "medium",
            updatedAt: row.issueUpdatedAt ?? row.updatedAt,
          }
          : null,
        trigger: row.triggerId
          ? {
            id: row.triggerId,
            kind: row.triggerKind as NonNullable<RoutineRunSummary["trigger"]>["kind"],
            label: row.triggerLabel,
          }
          : null,
      });
    }
    return map;
  }

  async function listLiveIssueByRoutineIds(companyId: string, routineIds: string[]) {
    if (routineIds.length === 0) return new Map<string, RoutineListItem["activeIssue"]>();
    const executionBoundRows = await db
      .selectDistinctOn([issues.originId], {
        originId: issues.originId,
        id: issues.id,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
        priority: issues.priority,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .innerJoin(
        heartbeatRuns,
        and(
          eq(heartbeatRuns.id, issues.executionRunId),
          inArray(heartbeatRuns.status, LIVE_HEARTBEAT_RUN_STATUSES),
        ),
      )
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, "routine_execution"),
          inArray(issues.originId, routineIds),
          inArray(issues.status, OPEN_ISSUE_STATUSES),
          visibleIssueCondition(),
        ),
      )
      .orderBy(issues.originId, desc(issues.updatedAt), desc(issues.createdAt));

    const rowsByOriginId = new Map<string, (typeof executionBoundRows)[number]>();
    for (const row of executionBoundRows) {
      if (!row.originId) continue;
      rowsByOriginId.set(row.originId, row);
    }

    const missingRoutineIds = routineIds.filter((routineId) => !rowsByOriginId.has(routineId));
    if (missingRoutineIds.length > 0) {
      const legacyRows = await db
        .selectDistinctOn([issues.originId], {
          originId: issues.originId,
          id: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          priority: issues.priority,
          updatedAt: issues.updatedAt,
        })
        .from(issues)
        .innerJoin(
          heartbeatRuns,
          and(
            eq(heartbeatRuns.companyId, issues.companyId),
            inArray(heartbeatRuns.status, LIVE_HEARTBEAT_RUN_STATUSES),
            sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = cast(${issues.id} as text)`,
          ),
        )
        .where(
          and(
            eq(issues.companyId, companyId),
            eq(issues.originKind, "routine_execution"),
            inArray(issues.originId, missingRoutineIds),
            inArray(issues.status, OPEN_ISSUE_STATUSES),
            visibleIssueCondition(),
          ),
        )
        .orderBy(issues.originId, desc(issues.updatedAt), desc(issues.createdAt));

      for (const row of legacyRows) {
        if (!row.originId) continue;
        rowsByOriginId.set(row.originId, row);
      }
    }

    const map = new Map<string, RoutineListItem["activeIssue"]>();
    for (const row of rowsByOriginId.values()) {
      if (!row.originId) continue;
      map.set(row.originId, {
        id: row.id,
        identifier: row.identifier,
        title: row.title,
        status: row.status,
        priority: row.priority,
        updatedAt: row.updatedAt,
      });
    }
    return map;
  }

  async function updateRoutineTouchedState(input: {
    routineId: string;
    triggerId?: string | null;
    triggeredAt: Date;
    status: string;
    issueId?: string | null;
    nextRunAt?: Date | null;
  }, executor: Db = db) {
    await executor
      .update(routines)
      .set({
        lastTriggeredAt: input.triggeredAt,
        lastEnqueuedAt: input.issueId ? input.triggeredAt : undefined,
        updatedAt: new Date(),
      })
      .where(eq(routines.id, input.routineId));

    if (input.triggerId) {
      await executor
        .update(routineTriggers)
        .set({
          lastFiredAt: input.triggeredAt,
          lastResult: nextResultText(input.status, input.issueId),
          nextRunAt: input.nextRunAt === undefined ? undefined : input.nextRunAt,
          updatedAt: new Date(),
        })
        .where(eq(routineTriggers.id, input.triggerId));
    }
  }

  async function getAutomaticRoutineDispatchEligibility(
    routine: typeof routines.$inferSelect,
    activation?: WorktreeRunExecutionActivationState,
  ) {
    if (!isTruthyRuntimeEnvValue(runtimeEnv.PAPERCLIP_IN_WORKTREE)) return { eligible: true };

    const resolvedActivation = activation ?? await resolveWorktreeRunExecutionActivationState({
      getExperimental: instanceSettings.getExperimental,
      runtimeEnv,
    });
    if (!resolvedActivation.armed) return { eligible: false };

    const cutoff = new Date(resolvedActivation.cutoff);
    if (Number.isNaN(cutoff.getTime()) || routine.createdAt < cutoff) return { eligible: false };
    return { eligible: true };
  }

  async function evaluateActivityGate(routine: typeof routines.$inferSelect, now: Date) {
    // Not `triggeredAt`: the first run after a resume carries the pre-pause cron slot, which would
    // reopen the window over activity already counted (BLO-65871).
    const latestDispatchedRun = (source?: "schedule") =>
      db
        .select({ id: routineRuns.id, createdAt: routineRuns.createdAt, triggerPayload: routineRuns.triggerPayload })
        .from(routineRuns)
        .where(
          and(
            eq(routineRuns.companyId, routine.companyId),
            eq(routineRuns.routineId, routine.id),
            sql`${routineRuns.status} not in ('skipped', 'coalesced')`,
            source ? eq(routineRuns.source, source) : undefined,
          ),
        )
        .orderBy(desc(routineRuns.createdAt), desc(routineRuns.id))
        .limit(1)
        .then((rows) => rows[0] ?? null);
    const lastRun = await latestDispatchedRun();
    // Schedule runs only: other sources persist caller-supplied payloads. It outlives a later manual
    // or webhook run, so a row that commits late is still found.
    const lastScheduledRun = await latestDispatchedRun("schedule");
    const previous = (lastScheduledRun?.triggerPayload as Record<string, unknown> | null)?.[
      ACTIVITY_GATE_EVALUATION_KEY
    ] as ActivityGateEvaluation | undefined;
    // Where the previous evaluation stopped, so nothing logged before the run row was inserted is skipped.
    const windowStart = previous && lastScheduledRun!.id === lastRun!.id
      ? new Date(previous.at)
      : lastRun?.createdAt ?? null;

    const projectScopeCondition = routine.activityGateScope === "project"
      ? routine.projectId
        ? sql`(
          (${activityLog.entityType} = 'project' and ${activityLog.entityId} = ${routine.projectId})
          or (${activityLog.details} ->> 'projectId') = ${routine.projectId}
          -- Scalar subqueries, not exists: Postgres can hash the latter and read the whole project.
          or (
            ${activityLog.entityType} = 'issue'
            and (
              select activity_issue.project_id
              from ${issues} activity_issue
              where activity_issue.company_id = ${routine.companyId}
                and activity_issue.id = ${uuidOrNull(activityLog.entityId)}
            ) = ${routine.projectId}
          )
          or (
            select run_issue.project_id
            from ${heartbeatRuns} activity_run
            inner join ${issues} run_issue
              on run_issue.company_id = ${routine.companyId}
              and run_issue.id = ${uuidOrNull(sql`activity_run.context_snapshot ->> 'issueId'`)}
            where activity_run.company_id = ${routine.companyId}
              and activity_run.id = ${activityLog.runId}
          ) = ${routine.projectId}
          or exists (
            select 1
            from ${routines} activity_routine
            where activity_routine.company_id = ${routine.companyId}
              and activity_routine.project_id = ${routine.projectId}
              and activity_routine.id::text = ${activityLog.entityId}
              and ${activityLog.entityType} = 'routine'
          )
          or (
            ${activityLog.entityType} = 'routine_run'
            and (
              select activity_routine.project_id
              from ${routineRuns} activity_routine_run
              inner join ${routines} activity_routine
                on activity_routine.company_id = ${routine.companyId}
                and activity_routine.id = activity_routine_run.routine_id
              where activity_routine_run.company_id = ${routine.companyId}
                and activity_routine_run.id = ${uuidOrNull(activityLog.entityId)}
            ) = ${routine.projectId}
          )
          )`
        : sql`false`
      : undefined;

    const countedBetween = (after: Date, upTo: Date) =>
      and(
        eq(activityLog.companyId, routine.companyId),
        gt(activityLog.createdAt, after),
        lte(activityLog.createdAt, upTo),
        sql`${activityLog.action} not in (${sql.join(ACTIVITY_GATE_IGNORED_ACTIONS.map((action) => sql`${action}`), sql`, `)})`,
        // Any routine's bookkeeping: otherwise two quiet gates keep waking each other. A failed or
        // superseded fire is news, unless its routine is gated too and could answer in kind.
        or(
          ne(activityLog.actorId, "routine-scheduler"),
          sql`(${activityLog.details} ->> 'status' = 'failed' or ${activityLog.action} = 'issue.cancelled')
            and exists (
              select 1
              from ${routines} source_routine
              where source_routine.company_id = ${routine.companyId}
                and source_routine.id::text = ${activityLog.details} ->> 'routineId'
                and source_routine.activity_gate_policy <> 'require_external_activity'
            )`,
        ),
        // Execution work of this routine, or of any gated one (they would keep waking each other).
        // The `routine_runs` link covers plugin-operation issues, which don't carry the routine id.
        sql`not exists (
          select 1
          from ${heartbeatRuns} work_run
          inner join ${issues} work_issue
            on work_issue.company_id = ${routine.companyId}
            and work_issue.id = ${uuidOrNull(sql`work_run.context_snapshot ->> 'issueId'`)}
          inner join ${routines} work_routine
            on work_routine.company_id = ${routine.companyId}
            and (work_routine.id = ${routine.id} or work_routine.activity_gate_policy = 'require_external_activity')
          where work_run.company_id = ${routine.companyId}
            and work_run.id = ${activityLog.runId}
            and (
              (work_issue.origin_kind = 'routine_execution' and work_issue.origin_id = work_routine.id::text)
              -- in, not exists: Postgres can hash the latter and read every routine run.
              or work_routine.id in (
                select work_fire.routine_id
                from ${routineRuns} work_fire
                where work_fire.linked_issue_id = work_issue.id
              )
            )
        )`,
        projectScopeCondition,
      );
    const settlingBefore = (at: Date) => countedBetween(new Date(at.getTime() - ACTIVITY_GATE_SETTLE_MS), at);

    // An evaluation saved in any other shape still dates the window; it has no ids to compare.
    const lateCommit = previous && Array.isArray(previous.settling)
      ? and(
        settlingBefore(new Date(previous.at)),
        // One array parameter: a parameter per id would hit Postgres's 65,535 limit.
        sql`not (${activityLog.id} = any(${sql.param(previous.settling)}::uuid[]))`,
      )
      : undefined;

    const matchedActivity = windowStart
      ? await db
        .select({
          id: activityLog.id,
          action: activityLog.action,
          createdAt: activityLog.createdAt,
        })
        .from(activityLog)
        .where(and(
          // Lower bound outside the `or`, so an ordered index scan stops before old history.
          gt(activityLog.createdAt, lateCommit
            ? new Date(Math.min(windowStart.getTime(), Date.parse(previous!.at) - ACTIVITY_GATE_SETTLE_MS))
            : windowStart),
          or(countedBetween(windowStart, now), lateCommit),
        ))
        .orderBy(asc(activityLog.createdAt), asc(activityLog.id))
        .limit(1)
        .then((rows) => rows[0] ?? null)
      : null;
    const fire = !windowStart || matchedActivity !== null;

    return {
      fire,
      windowStart,
      matchedActivity,
      // Read after the match, so a row committing between the two queries is never counted twice.
      evaluation: fire
        ? {
          at: now.toISOString(),
          settling: await db
            .select({ id: activityLog.id })
            .from(activityLog)
            .where(settlingBefore(now))
            .then((rows) => rows.map((row) => row.id)),
        }
        : null,
    };
  }

  // Records an automatic firing that was claimed but intentionally not dispatched. The
  // scheduler advances its tick before calling this helper, so suppressed work is never
  // replayed after a setting or project state changes.
  async function recordSuppressedAutomaticRun(input: {
    routine: typeof routines.$inferSelect;
    trigger: typeof routineTriggers.$inferSelect;
    source: "schedule" | "webhook";
    reason: string;
    nextRunAt?: Date | null;
    details?: Record<string, unknown> | null;
  }) {
    const triggeredAt = new Date();
    const run = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      const [createdRun] = await txDb
        .insert(routineRuns)
        .values({
          companyId: input.routine.companyId,
          routineId: input.routine.id,
          triggerId: input.trigger.id,
          source: input.source,
          status: "skipped",
          triggeredAt,
          failureReason: input.reason,
          completedAt: triggeredAt,
          linkedIssueId: null,
          routineRevisionId: input.routine.latestRevisionId,
          responsibleUserId: input.routine.responsibleUserId ?? null,
          triggerPayload: input.details ?? null,
        })
        .returning();
      await updateRoutineTouchedState({
        routineId: input.routine.id,
        triggerId: input.trigger.id,
        triggeredAt,
        status: input.reason === "paused"
          ? "skipped_paused"
          : input.reason === "no_external_activity"
            ? "skipped_no_activity"
            : "skipped_worktree_execution_cutoff",
        nextRunAt: input.nextRunAt,
      }, txDb);
      return createdRun;
    });

    try {
      await logActivity(db, {
        companyId: input.routine.companyId,
        actorType: "system",
        actorId: input.source === "schedule" ? "routine-scheduler" : "routine-webhook",
        action: "routine.run_skipped",
        entityType: "routine_run",
        entityId: run.id,
        details: {
          routineId: input.routine.id,
          triggerId: input.trigger.id,
          source: input.source,
          status: "skipped",
          reason: input.reason,
          ...(input.details ?? {}),
        },
      });
    } catch (err) {
      logger.warn({ err, routineId: input.routine.id, runId: run.id }, "failed to log skipped routine run");
    }

    return run;
  }

  function routineExecutionFingerprintCondition(dispatchFingerprint?: string | null) {
    if (!dispatchFingerprint) return null;
    // The "default" arm preserves coalescing against pre-migration open issues.
    // It becomes inert once those legacy routine execution issues drain out.
    return or(
      eq(issues.originFingerprint, dispatchFingerprint),
      eq(issues.originFingerprint, "default"),
    );
  }

  // BLO-23379 / BLO-25692: whether a joined heartbeat run still counts as
  // "live" for routine dispatch gating. `scheduled_retry` does while its retry
  // is due within ROUTINE_LIVE_SCHEDULED_RETRY_HORIZON_MS -- a park scheduled
  // further out is treated as not-live so it stops silently disabling
  // skip_if_active/coalesce_if_active dispatch for the whole park duration.
  // `queued`/`running` do while the run is younger than
  // ROUTINE_LIVE_RUN_AGE_HORIZON_MS, so one stalled or very long execution
  // cannot gate the routine indefinitely either.
  //
  // Expressed as SQL rather than a JS predicate so the live lookup can filter
  // in the database and take the first match: a JS predicate can only inspect
  // rows a bounded scan already returned, which is exactly how an older
  // running row got missed behind newer parked ones.
  //
  // BLO-31996: the run-age arm bounds one run, and a retry is a new run whose
  // clock restarts at zero, so a fire that keeps dying keeps the lock forever
  // in 6h increments. `fireAgeHorizonMs` bounds the FIRE via `issues.createdAt`,
  // which no retry can reset. It is deliberately an additional *necessary*
  // condition rather than a replacement, and it is waived while a run has
  // actually STARTED and is inside the run-age horizon -- otherwise a fast-cadence
  // routine would dispatch a duplicate alongside genuinely in-flight work. The
  // measured wedge fails that waiver exactly as it should: at the 06:23Z fire
  // the holding run was `queued` with `startedAt` still null, i.e. nothing was
  // running, and the successor should have proceeded.
  function liveHeartbeatRunConditionForRoutineDispatch(now: Date, fireAgeHorizonMs: number) {
    const horizonCutoff = new Date(now.getTime() + ROUTINE_LIVE_SCHEDULED_RETRY_HORIZON_MS);
    const runAgeCutoff = new Date(now.getTime() - ROUTINE_LIVE_RUN_AGE_HORIZON_MS);
    const fireAgeCutoff = new Date(now.getTime() - fireAgeHorizonMs);
    // Wrapped in a template because `or(...)` is typed `SQL | undefined` for
    // the zero-operand case and so cannot be handed straight to `not()`. The
    // operands stay drizzle operators so the cutoffs are encoded as timestamp
    // parameters rather than raw Dates the driver cannot bind -- which is also
    // why run age is two guarded column comparisons rather than the shorter
    // `coalesce(started_at, created_at) > $cutoff`.
    //
    // Every branch is NULL-safe (each nullable column is guarded by an
    // IS [NOT] NULL test) so the negation used by the bypass scan cannot go
    // three-valued and silently drop rows from the warning.
    return sql`(${and(
      or(
        and(
          eq(heartbeatRuns.status, "scheduled_retry"),
          or(
            isNull(heartbeatRuns.scheduledRetryAt),
            lte(heartbeatRuns.scheduledRetryAt, horizonCutoff),
          ),
        ),
        and(
          ne(heartbeatRuns.status, "scheduled_retry"),
          or(
            and(isNotNull(heartbeatRuns.startedAt), gt(heartbeatRuns.startedAt, runAgeCutoff)),
            and(isNull(heartbeatRuns.startedAt), gt(heartbeatRuns.createdAt, runAgeCutoff)),
          ),
        ),
      ),
      // Fire-age arm, waived for a run that has actually started and is still
      // inside the run-age horizon. `issues.createdAt` is NOT NULL, so this
      // stays two-valued and the bypass scan's `not(...)` cannot drop rows.
      or(
        gt(issues.createdAt, fireAgeCutoff),
        and(
          eq(heartbeatRuns.status, "running"),
          isNotNull(heartbeatRuns.startedAt),
          gt(heartbeatRuns.startedAt, runAgeCutoff),
        ),
      ),
    )})`;
  }

  function logBypassedExecutionIssue(params: {
    routineId: string;
    issueId: string;
    issueIdentifier: string | null;
    issueCreatedAt: Date;
    runStatus: string;
    runStartedAt: Date | null;
    runCreatedAt: Date;
    scheduledRetryAt: Date | null;
    fireAgeHorizonMs: number;
    now: Date;
  }) {
    // A `scheduled_retry` row was bypassed because its park is too far out; any
    // other live status was bypassed because the run is too old. They are
    // different operational problems -- provider quota versus a stalled or
    // overlong run (BLO-21116) -- so they get sibling labels rather than one
    // counter that cannot tell an operator which is happening.
    //
    // BLO-31996 adds a third: the run itself is inside its horizon but the FIRE
    // has outlived its own cadence, which is what a retry chain looks like. It
    // gets its own label because the operator response differs -- a stale run
    // means one execution stalled, a stale fire means the fire kept restarting
    // and took no measurement at all.
    const fireAgeMs = params.now.getTime() - params.issueCreatedAt.getTime();
    const parked = params.runStatus === "scheduled_retry";
    // Ally review, BLO-31996: `parked` is tested FIRST, so the new label can
    // only ever claim rows that previously counted as `..._stale_...`. The
    // other order looked more informative and silently regressed an existing
    // signal: a quota-parked row's fire is old too once the park outlives one
    // cadence, so `staleFire`-first would shadow the provider-quota label in
    // precisely the sustained-quota case it was added for -- and the longer the
    // quota outage, the more completely the signal disappears. Strictly
    // additive beats more-precise-but-regressive for a counter an alert reads.
    const staleFire = !parked && fireAgeMs > params.fireAgeHorizonMs;
    const metric = parked
      ? "routine_dispatch_bypassed_parked_execution_issue"
      : staleFire
        ? "routine_dispatch_bypassed_stale_fire_execution_issue"
        : "routine_dispatch_bypassed_stale_execution_issue";
    incrementRoutineDispatchMetric(metric);
    logger.warn(
      {
        routineId: params.routineId,
        issueId: params.issueId,
        issueIdentifier: params.issueIdentifier,
        runStatus: params.runStatus,
        scheduledRetryAt: params.scheduledRetryAt?.toISOString() ?? null,
        runPhaseStartedAt: (params.runStartedAt ?? params.runCreatedAt).toISOString(),
        fireCreatedAt: params.issueCreatedAt.toISOString(),
        fireAgeMs,
        // Same precedence as the counter above, so a log line and the metric it
        // accompanies can never name different horizons for the same bypass.
        horizonMs: parked
          ? ROUTINE_LIVE_SCHEDULED_RETRY_HORIZON_MS
          : staleFire
            ? params.fireAgeHorizonMs
            : ROUTINE_LIVE_RUN_AGE_HORIZON_MS,
      },
      parked
        ? "routine dispatch bypassing long-parked execution issue for skip_if_active/coalesce_if_active gating"
        : staleFire
          ? "routine dispatch bypassing execution issue whose fire outlived its own cadence for skip_if_active/coalesce_if_active gating"
          : "routine dispatch bypassing long-lived execution issue for skip_if_active/coalesce_if_active gating",
    );
  }

  // Ally review, BLO-31996: everything the supersede refuses to cancel lives
  // here, because the gate must read that same row as live -- otherwise the
  // fire proceeds beside a predecessor nothing will ever cancel. Both
  // functions read these from here so the refused set and the gated set
  // cannot drift apart. When you add a protection to the supersede, add it
  // here and give the gate a matching arm in the same commit.
  //
  // Statuses that keep their own wake path and must survive a supersede. A
  // routine execution parked here is waiting on a reviewer, an approval, or a
  // pending interaction, none of which are heartbeat runs.
  const SUPERSEDE_PROTECTED_STATUSES = ["in_review"];

  // The two wake paths an open routine execution can have that are not
  // heartbeat runs and are not visible in `issues.status`.
  //
  // The self-join is written as raw SQL rather than with drizzle's `alias()`
  // on purpose: interpolating an aliased table into a `sql` fragment emits
  // only the alias NAME, so the join reads `join "supersede_blocker"` -- a
  // table that does not exist. That is a runtime 42P01, not a type error, so
  // it compiles clean and only shows up when the predicate actually matches.
  // Aliasing is mandatory, not cosmetic: an unaliased second `issues` in the
  // subquery would shadow the outer statement's target and make `issues.id`
  // self-correlate. `cancelled` blockers do not count as resolved, matching
  // the dependency semantics used everywhere else.
  function hasUnresolvedBlockerEdge() {
    return sql`exists (
          select 1
          from ${issueRelations}
          join ${issues} as supersede_blocker
            on supersede_blocker.id = ${issueRelations.issueId}
          where ${issueRelations.relatedIssueId} = ${issues.id}
            and ${issueRelations.type} = 'blocks'
            and supersede_blocker.status <> 'done'
        )`;
  }

  // The live set is the recovery service's own (`active` + `escalated`,
  // recovery/service.ts waiting-path and hand-back drain queries): an
  // escalated action is still owned by an operator who resolves it.
  //
  // BLO-48716: but an escalated action past its horizon wakes nobody, so as an
  // unbounded protection it wedged `skip_if_active` until someone closed the
  // row by hand (BLO-47801 ~39h, BLO-48616). It keeps protecting for one
  // fire-age horizon past its `timeoutAt` (or `createdAt`, when it has none),
  // then stops. Not `updatedAt`: the recovery upsert keeps `escalated` sticky
  // but rewrites `updatedAt` on every sweep, so a stranded source the sweep
  // keeps re-visiting would never age out (Ally review). Guarded column
  // comparisons rather than `coalesce(...) > $cutoff`, so the cutoff binds as a
  // timestamp parameter (see the note on the fire-age arm above) and the
  // predicate stays two-valued (`status` and `created_at` are NOT NULL). Gate and supersede both call this with the same `now` and
  // horizon, so the gated set and the refused set still cannot drift apart.
  function hasLiveRecoveryAction(now: Date, fireAgeHorizonMs: number) {
    const escalatedCutoff = new Date(now.getTime() - fireAgeHorizonMs);
    return sql`exists (
          select 1
          from ${issueRecoveryActions}
          where ${issueRecoveryActions.sourceIssueId} = ${issues.id}
            and ${issueRecoveryActions.companyId} = ${issues.companyId}
            and ${inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES])}
            and ${or(
              ne(issueRecoveryActions.status, "escalated"),
              and(isNotNull(issueRecoveryActions.timeoutAt), gt(issueRecoveryActions.timeoutAt, escalatedCutoff)),
              and(isNull(issueRecoveryActions.timeoutAt), gt(issueRecoveryActions.createdAt, escalatedCutoff)),
            )}
        )`;
  }

  async function findLiveExecutionIssue(
    routine: typeof routines.$inferSelect,
    executor: Db = db,
    dispatchFingerprint?: string | null,
    origin?: { kind: string; id: string | null },
    // Only the dispatch path should emit the bypass warn/metric. The routine
    // read path calls this too (to surface `activeIssue`), and counting those
    // would turn a dispatch-bypass counter into a page-view counter.
    //
    // BLO-31996: `trigger` supplies the cadence the fire-age horizon is derived
    // from. Callers that have no trigger in hand (the routine read path) get the
    // flat fallback horizon, which is the pre-BLO-31996 behaviour for the
    // retry-chain case and never gates longer than it used to.
    options?: {
      observeBypass?: boolean;
      trigger?: Pick<RoutineTriggerRow, "kind" | "cronExpression" | "timezone"> | null;
      // Ally review, BLO-31996: the instant BOTH the gate and the supersede
      // measure the fire age from. It must be one value shared by the two, not
      // one each. `dispatchRoutineRun`'s `triggeredAt` is NOT usable for this:
      // it is `triggeredAtOverride ?? new Date()`, and the scheduled path
      // passes the cron tick -- in the catch-up loop, a historical missed tick,
      // up to MAX_CATCH_UP_RUNS of them. Measuring the gate from wall clock and
      // the supersede from an earlier `triggeredAt` makes the cancel set a
      // strict SUBSET of the bypass set, so a predecessor between the two
      // cutoffs is bypassed but not cancelled -- and then the successor's
      // INSERT hits `issues_open_routine_execution_uq`, the catch re-runs this
      // function, still finds nothing live, and rethrows. The run errors and no
      // measurement is taken: strictly worse than the wedge it replaces, on
      // exactly the catch-up-after-a-stall path this change exists to recover.
      now?: Date;
    },
  ) {
    const fingerprintCondition = routineExecutionFingerprintCondition(dispatchFingerprint);
    const originKind = origin?.kind ?? "routine_execution";
    const originId = origin?.id ?? routine.id;
    const now = options?.now ?? new Date();
    const fireAgeHorizonMs = deriveRoutineFireAgeHorizonMs(options?.trigger, now);
    const issueCondition = and(
      eq(issues.companyId, routine.companyId),
      eq(issues.originKind, originKind),
      eq(issues.originId, originId),
      inArray(issues.status, OPEN_ISSUE_STATUSES),
      visibleIssueCondition(),
      ...(fingerprintCondition ? [fingerprintCondition] : []),
    );
    const liveRunCondition = liveHeartbeatRunConditionForRoutineDispatch(now, fireAgeHorizonMs);

    const joinConditions = [
      and(
        eq(heartbeatRuns.id, issues.executionRunId),
        inArray(heartbeatRuns.status, LIVE_HEARTBEAT_RUN_STATUSES),
      ),
      and(
        eq(heartbeatRuns.companyId, issues.companyId),
        inArray(heartbeatRuns.status, LIVE_HEARTBEAT_RUN_STATUSES),
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = cast(${issues.id} as text)`,
      ),
    ];

    // BLO-23379: ask the database for a genuinely-live row directly, filtered
    // by `liveRunCondition` and taking the first match. This is deliberately
    // independent of the bounded parked-row scan below: ordering by
    // `updatedAt` and slicing the top N can push an older still-running row
    // out of the window once enough newer parked rows exist, which would let
    // dispatch proceed alongside in-flight work. Gating must never depend on
    // a truncatable window.
    for (const joinCondition of joinConditions) {
      const [liveRow] = await executor
        .select({ issue: issues })
        .from(issues)
        .innerJoin(heartbeatRuns, joinCondition)
        .where(and(issueCondition, liveRunCondition))
        .orderBy(desc(issues.updatedAt), desc(issues.createdAt))
        .limit(1);
      if (liveRow) return liveRow.issue;
    }

    // Ally review, BLO-31996: a row `supersedeStaleExecutionIssues` refuses to
    // cancel must gate the fire too. It stays open, so proceeding would put a
    // successor beside it (the INSERT carries no run yet, so the unique index
    // does not stop it) -- where before the fire-age arm this same row read as
    // live and the fire coalesced. Issue age is deliberately not a condition; the
    // only bound is the escalated-action horizon inside `hasLiveRecoveryAction`
    // (BLO-48716), shared with the supersede. A protection that commits
    // after this snapshot is caught by the second gate `dispatchRoutineRun`
    // runs after the supersede's row lock.
    //
    // Deliberately NOT scoped to `executionRunId` bound, unlike the supersede's
    // candidate set. That scope mirrors the unique index and answers "may this
    // row be cancelled?"; this answers "is there a row to coalesce onto?". A run
    // is bound only while it holds the lock, and a queued retry releases it
    // (heartbeat enqueue, BLO-21621), so an unbound row is the normal production
    // shape, and the supersede never cancels one. The invariant is inclusion,
    // not equality: every row the supersede refuses is gated here, and so is
    // every protected row it was never eligible to cancel.
    //
    // One arm per refusal `staleCondition` applies, in the same order. Adding a
    // fourth protection to the supersede without a fourth arm here re-opens the
    // gap this block exists to close.
    const [protectedRow] = await executor
      .select({ issue: issues })
      .from(issues)
      .where(
        and(
          issueCondition,
          or(
            inArray(issues.status, SUPERSEDE_PROTECTED_STATUSES),
            hasUnresolvedBlockerEdge(),
            hasLiveRecoveryAction(now, fireAgeHorizonMs),
          ),
        ),
      )
      .orderBy(desc(issues.updatedAt), desc(issues.createdAt))
      .limit(1);
    if (protectedRow) return protectedRow.issue;

    // Nothing genuinely live. Any bypassed rows -- parked past the retry
    // horizon, or older than the run-age horizon -- are the reason this fire is
    // about to proceed instead of being gated, so surface each one exactly once
    // (the two joins can return the same issue). This scan is observability
    // only, so a bounded window is fine: truncating it can under-report the
    // warning, never change the gating decision above.
    if (options?.observeBypass) {
      const loggedIssueIds = new Set<string>();
      for (const joinCondition of joinConditions) {
        const bypassedRows = await executor
          .select({
            issue: issues,
            runStatus: heartbeatRuns.status,
            runStartedAt: heartbeatRuns.startedAt,
            runCreatedAt: heartbeatRuns.createdAt,
            runScheduledRetryAt: heartbeatRuns.scheduledRetryAt,
          })
          .from(issues)
          .innerJoin(heartbeatRuns, joinCondition)
          .where(and(issueCondition, not(liveRunCondition)))
          .orderBy(desc(issues.updatedAt), desc(issues.createdAt))
          .limit(ROUTINE_LIVE_EXECUTION_ISSUE_SCAN_LIMIT);
        for (const row of bypassedRows) {
          if (loggedIssueIds.has(row.issue.id)) continue;
          loggedIssueIds.add(row.issue.id);
          logBypassedExecutionIssue({
            routineId: routine.id,
            issueId: row.issue.id,
            issueIdentifier: row.issue.identifier,
            issueCreatedAt: row.issue.createdAt,
            runStatus: row.runStatus,
            runStartedAt: row.runStartedAt,
            runCreatedAt: row.runCreatedAt,
            scheduledRetryAt: row.runScheduledRetryAt,
            fireAgeHorizonMs,
            now,
          });
        }
      }
    }
    return null;
  }

  /**
   * BLO-40337: a dispatch that fails before `issue_created` leaves a `failed`
   * run row with no linked issue, and the issue-keyed scheduler heartbeat takes
   * an execution issue -- so it cannot see this class at all and the routine's
   * window goes dark with nothing on its alert surface saying so. The run row
   * already carries everything the receipt needs.
   *
   * No try/catch here on purpose. `postRoutineDispatchFailureHeartbeat` swallows
   * and logs its own errors so a failed receipt can never make a dispatch
   * failure worse; wrapping it again only makes that guard untestable, because a
   * mutation that removes it is masked by this one.
   */
  async function postDispatchFailureHeartbeat(run: {
    companyId: string;
    routineId: string;
    id: string;
    triggeredAt: Date;
    status: string;
    linkedIssueId: string | null;
    failureReason: string | null;
  }) {
    if (run.status !== "failed" || run.linkedIssueId) return;
    await postRoutineDispatchFailureHeartbeat(
      { db, addComment: issueSvc.addComment, logger },
      { companyId: run.companyId, routineId: run.routineId, run },
    );
  }

  // The activity gate reads this row, so a fire that rolled back must write it too.
  async function logAutomatedRun(run: typeof routineRuns.$inferSelect) {
    if (run.source !== "schedule" && run.source !== "webhook") return;
    try {
      await logActivity(db, {
        companyId: run.companyId,
        actorType: "system",
        actorId: run.source === "schedule" ? "routine-scheduler" : "routine-webhook",
        action: "routine.run_triggered",
        entityType: "routine_run",
        entityId: run.id,
        details: {
          routineId: run.routineId,
          triggerId: run.triggerId,
          source: run.source,
          status: run.status,
        },
      });
    } catch (err) {
      logger.warn({ err, routineId: run.routineId, runId: run.id }, "failed to log automated routine run");
    }
  }

  // BLO-28952: `issueSvc.create` runs on its own connection, so the execution
  // issue commits independently of the dispatch transaction that owns the
  // `routine_runs` row pointing at it. The dispatch transaction's own catch
  // block cannot compensate for that: once any statement errors, Postgres
  // fails every later statement on the connection with 25P02, so the
  // compensating `delete(issues)`, `finalizeRun` and `updateRoutineTouchedState`
  // in that catch roll back alongside the run row. Net result is a durable
  // execution issue whose `originRunId` names a row that never existed, which
  // is unresolvable for anything that reads the run to identify the fire.
  //
  // Repair it here instead, on a fresh connection, after the rollback has
  // already happened. The run row is re-persisted under its original id so the
  // orphan's `originRunId` resolves, and the failed fire stays visible rather
  // than vanishing from the routine's history. The issue is deliberately left
  // in place: it is durable and assigned, so deleting it would discard work an
  // agent may already have been woken for, and re-persisting the run is enough
  // to restore the invariant.
  // Returns true when the run row survived, so the dispatch writes did commit.
  async function reconcileRolledBackDispatch(input: {
    run: typeof routineRuns.$inferSelect;
    issueId: string | null;
    nextRunAt?: Date | null;
    supersededIssueIds: string[];
    error: unknown;
  }) {
    const failureReason = input.error instanceof Error ? input.error.message : String(input.error);
    // A coalesced or skipped fire had already reached its terminal status
    // inside the transaction (finalizeRun ran before the abort), so re-persist
    // that status rather than relabelling the fire failed: those paths create
    // no issue, so a "failed" row with no linked issue would never self-correct.
    const reachedTerminal = input.run.status === "coalesced" || input.run.status === "skipped";
    const reinsert: typeof routineRuns.$inferInsert = reachedTerminal
      ? { ...input.run, updatedAt: new Date() }
      : {
          ...input.run,
          status: "failed",
          linkedIssueId: input.issueId,
          failureReason,
          completedAt: new Date(),
          updatedAt: new Date(),
        };
    let committed = false;
    try {
      const [reinserted] = await db
        .insert(routineRuns)
        .values(reinsert)
        // A failure raised by COMMIT itself leaves the outcome ambiguous, so
        // never clobber a row that did survive.
        .onConflictDoNothing({ target: routineRuns.id })
        .returning({ id: routineRuns.id });
      // The row survived, so that fire's outcome is already recorded on the
      // trigger; rewriting it here would clobber the successful fire's result.
      // Its failure receipt and `routine.run_triggered` never ran, so run those two off the stored row.
      if (!reinserted) {
        committed = true;
        const [survivor] = await db.select().from(routineRuns).where(eq(routineRuns.id, input.run.id));
        if (survivor) {
          await postDispatchFailureHeartbeat(survivor);
          await logAutomatedRun(survivor);
        }
        return committed;
      }
      await logAutomatedRun({ ...input.run, status: reinsert.status ?? "failed" });
      await updateRoutineTouchedState({
        routineId: input.run.routineId,
        triggerId: input.run.triggerId,
        triggeredAt: input.run.triggeredAt,
        status: reinsert.status ?? "failed",
        issueId: reachedTerminal ? input.run.linkedIssueId : undefined,
        nextRunAt: input.nextRunAt,
      });
      await postDispatchFailureHeartbeat({
        companyId: input.run.companyId,
        routineId: input.run.routineId,
        id: input.run.id,
        triggeredAt: input.run.triggeredAt,
        status: reinsert.status ?? "failed",
        linkedIssueId: reinsert.linkedIssueId ?? null,
        failureReason: reinsert.failureReason ?? null,
      });
    } catch (err) {
      // Best effort by construction — this must never mask the original abort.
      logger.error(
        {
          err,
          routineId: input.run.routineId,
          runId: input.run.id,
          issueId: input.issueId,
          supersededIssueIds: input.supersededIssueIds,
        },
        "failed to reconcile rolled-back routine dispatch",
      );
    }
    return committed;
  }

  // BLO-31996: aging a fire out of the *gate* is only half the fix. The partial
  // unique index `issues_open_routine_execution_uq` covers every open
  // routine-execution row with a non-null `execution_run_id`, so a bypassed row
  // still makes the successor's INSERT fail 23505 -- which the catch below turns
  // into a rethrow once the row no longer reads as live. The successor would
  // then error instead of coalescing, which is worse than the wedge it replaces.
  //
  // So the predecessor must be *disposed of*, not merely ignored. `cancelled` is
  // the correct disposition for a superseded point-in-time probe: it is terminal
  // (so the index frees), it is honest (no measurement was taken), and it is the
  // one disposition that does not create the BLO-27553 zero-wake-path strand
  // that `blocked` does. This also retires rows a prior recovery already parked
  // `blocked` with `blockedBy: []`, which is where the strands in this routine's
  // history came from.
  //
  // Scoped to the unique-index predicate plus the fire-age bound, and narrowed
  // further per Ally review (BLO-31996) because the index predicate alone is
  // WIDER than this change's stated intent: `OPEN_ISSUE_STATUSES` also admits
  // `in_review`, and `blocked` admits rows with a real unresolved dependency.
  // Both have a wake path that is not a heartbeat run, so `!activeIssue` says
  // nothing about whether they are dead, and cancelling them would be a
  // behaviour change in the unsafe direction -- previously they produced a loud
  // 23505 with the row preserved. Three exclusions below (status, blocker
  // edge, live recovery action); `in_progress` is deliberately NOT excluded,
  // because a row held by a dead run is the exact wedge this exists to clear.
  //
  // The caller must only invoke this when `findLiveExecutionIssue` returned
  // null -- the fire-age filter alone is NOT sufficient protection for
  // in-flight work, because a legitimately long-running fire is old by
  // definition and would match. See the call site's guard.
  //
  // The protections this refuses on are declared with the gate's shared
  // helpers above (`SUPERSEDE_PROTECTED_STATUSES`, `hasUnresolvedBlockerEdge`,
  // `hasLiveRecoveryAction`), so the two sets cannot drift apart.

  async function supersedeStaleExecutionIssues(input: {
    routine: typeof routines.$inferSelect;
    executor: Db;
    originKind: string;
    originId: string;
    dispatchFingerprint?: string | null;
    fireAgeHorizonMs: number;
    now: Date;
    supersededByRunId: string;
  }) {
    const fingerprintCondition = routineExecutionFingerprintCondition(input.dispatchFingerprint);
    const fireAgeCutoff = new Date(input.now.getTime() - input.fireAgeHorizonMs);
    const liveRunCondition = liveHeartbeatRunConditionForRoutineDispatch(input.now, input.fireAgeHorizonMs);
    // A row with a genuine unresolved blocker edge is dependency-parked,
    // not wedged: it self-drains via `issue_blockers_resolved_sweep` when
    // the blocker closes. Only the edge-less `blocked` row -- the
    // BLO-27553 zero-wake-path strand this change targets -- is retired.
    // `cancelled` blockers do not count as resolved, matching the
    // dependency semantics used everywhere else.
    const noUnresolvedBlocker = sql`not ${hasUnresolvedBlockerEdge()}`;
    // Ally review, BLO-31996: a live recovery action is an explicit wake path
    // too, but it lives in `issue_recovery_actions`, not `issue_relations`, so
    // the edge check above cannot see it. Cancelling the source row would
    // terminalise the work the recovery owner was handed while leaving the
    // action's own lifecycle untouched, so it could never resume. The live set
    // is the recovery service's own (`active` + `escalated`, recovery/service.ts
    // waiting-path and hand-back drain queries). An escalated action protects
    // its source only for one fire-age horizon past its own horizon -- see the
    // BLO-48716 note on `hasLiveRecoveryAction`. Do not restore unbounded
    // protection: an escalated action past its horizon wakes nobody.
    const noLiveRecoveryAction = sql`not ${hasLiveRecoveryAction(input.now, input.fireAgeHorizonMs)}`;
    const staleCondition = and(
      eq(issues.companyId, input.routine.companyId),
      eq(issues.originKind, input.originKind),
      eq(issues.originId, input.originId),
      inArray(issues.status, OPEN_ISSUE_STATUSES),
      not(inArray(issues.status, SUPERSEDE_PROTECTED_STATUSES)),
      visibleIssueCondition(),
      // Mirrors the unique index predicate: a row with no execution run is
      // not blocking the successor's INSERT and may simply be a fire that
      // has not been dispatched yet, so it must not be cancelled.
      isNotNull(issues.executionRunId),
      lte(issues.createdAt, fireAgeCutoff),
      noUnresolvedBlocker,
      noLiveRecoveryAction,
      ...(fingerprintCondition ? [fingerprintCondition] : []),
    );

    // Ally review, BLO-31996: the caller's `!activeIssue` guard is a snapshot
    // `findLiveExecutionIssue` took BEFORE this runs, and nothing re-read
    // `heartbeat_runs` in between. A heartbeat that checked the row out inside
    // that window had its execution cancelled out from under it -- exactly the
    // `running` + young `startedAt` shape the fire-age arm deliberately
    // protects. Re-stating the liveness predicate on the cancelling UPDATE is
    // NOT enough on its own: if that statement blocks on a row lock the
    // concurrent checkout already holds, its EvalPlanQual recheck re-reads the
    // updated `issues` tuple but keeps the statement's ORIGINAL snapshot for
    // `heartbeat_runs`, so the new run stays invisible and the cancel lands.
    //
    // So take the lock first and decide after. `for update` blocks until any
    // in-flight checkout of these rows commits; the liveness read below is then
    // a fresh statement snapshot taken while we hold them, so it sees that
    // checkout's run and cannot be raced by another. Checkout always writes the
    // issue row, which is what makes the issue lock the right one to serialise
    // on. Two statements instead of one is the cost of the cancellation
    // decision and the liveness decision being the same decision.
    //
    // The blocker-edge and recovery-action guards are re-evaluated by the
    // UPDATE too, for a different reason: neither write touches the `issues`
    // row (a recovery upsert inserts straight into `issue_recovery_actions`,
    // issue-recovery-actions.ts `upsertSourceScopedUnlocked`), so the issue
    // lock does not serialise them, and a `for update` that blocked on the
    // lock evaluated them under a snapshot taken before they committed. All
    // three protections are therefore decided by the post-lock statement.
    const locked = await input.executor
      .select({ id: issues.id })
      .from(issues)
      .where(staleCondition)
      .for("update");
    if (locked.length === 0) return [];

    const stale = await input.executor
      .update(issues)
      .set({
        status: "cancelled",
        cancelledAt: input.now,
        updatedAt: input.now,
        lastActivityAt: input.now,
      })
      .where(
        and(
          inArray(
            issues.id,
            locked.map((row) => row.id),
          ),
          // The two arms mirror the gate's two joins: the row's own
          // `executionRunId`, and a run whose context snapshot names the issue.
          // Mirroring is load-bearing -- the cancel set must stay exactly the
          // gate's bypass set, or dispatch hard-errors on 23505.
          sql`not exists (
            select 1
            from ${heartbeatRuns}
            where ${inArray(heartbeatRuns.status, LIVE_HEARTBEAT_RUN_STATUSES)}
              and (
                ${heartbeatRuns.id} = ${issues.executionRunId}
                or (
                  ${heartbeatRuns.companyId} = ${issues.companyId}
                  and ${heartbeatRuns.contextSnapshot} ->> 'issueId' = cast(${issues.id} as text)
                )
              )
              and ${liveRunCondition}
          )`,
          noUnresolvedBlocker,
          noLiveRecoveryAction,
        ),
      )
      .returning({
        id: issues.id,
        identifier: issues.identifier,
        createdAt: issues.createdAt,
        originRunId: issues.originRunId,
      });

    await closeRoutineRunsForCancelledIssues(
      input.executor,
      input.routine.companyId,
      stale.map((row) => row.originRunId),
      input.now,
    );

    return stale;
  }

  // Ally review, BLO-31996: a `logger.warn` plus an activity row leaves the
  // disposal invisible on the row a reviewer is actually looking at, so each
  // cancellation gets an on-row comment too. Same receipt principle as
  // BLO-27572.
  //
  // Written AFTER the dispatch transaction commits, and against `db` rather
  // than `txDb`, because a best-effort write inside that transaction is not
  // achievable with this driver. `savepoint` + `rollback to savepoint` is the
  // right instinct and it is not enough: postgres.js's `begin` handler records
  // the FIRST failed query of the scope in `uncaughtError`
  // (`postgres/src/index.js:295`) and rethrows it after the callback resolves
  // (`:265`), so a statement we caught and rolled back still aborts the whole
  // transaction at commit time -- taking the cancellation with it and returning
  // the wedge. The savepoint version of this passed typecheck and review and
  // was only caught by the DB-backed test that injects a real SQL error.
  //
  // Out here a failed receipt can only cost the receipt. The trade is that the
  // cancellation is briefly visible with no explanation on it, which is
  // strictly better than a cancellation that silently did not happen.
  //
  // The comment actor carries NO `runId`: `issue_comments.created_by_run_id` is
  // FK to `heartbeat_runs`, and `supersededByRunId` is a `routine_runs` id.
  // Passing it violated that FK on every supersede that actually fired. The
  // routine run is named in the body instead.
  async function writeSupersedeReceipts(input: {
    routine: typeof routines.$inferSelect;
    rows: { id: string; identifier: string | null; createdAt: Date }[];
    fireAgeHorizonMs: number;
    supersededByRunId: string;
  }) {
    for (const row of input.rows) {
      try {
        await issueSvc.addComment(
          row.id,
          [
            "Cancelled: this routine fire outlived its own cadence and was superseded.",
            "",
            `- Fire created: \`${row.createdAt.toISOString()}\``,
            `- Fire-age horizon: \`${Math.round(input.fireAgeHorizonMs / 1000)}s\``,
            `- Superseded by routine run: \`${input.supersededByRunId}\``,
            "",
            "A scheduled fire is a point-in-time probe, so once its replacement is due it can no",
            "longer take a useful measurement — and while it stayed open it held the single-owner",
            "dispatch lock and suppressed the next fire. It is cancelled rather than left `blocked`",
            "so it does not become a zero-wake-path strand.",
          ].join("\n"),
          {},
          { authorType: "system" },
        );
      } catch (err) {
        logger.warn({ err, issueId: row.id }, "failed to comment on superseded routine execution issue");
      }
      // Independently best-effort: a broken activity insert must not also erase
      // the on-row comment a reviewer is looking at.
      try {
        await logActivity(db, {
          companyId: input.routine.companyId,
          actorType: "system",
          actorId: "routine-scheduler",
          action: "issue.cancelled",
          entityType: "issue",
          entityId: row.id,
          details: {
            routineId: input.routine.id,
            reason: "routine_execution_fire_superseded",
            fireCreatedAt: row.createdAt.toISOString(),
            fireAgeHorizonMs: input.fireAgeHorizonMs,
            supersededByRunId: input.supersededByRunId,
          },
        });
      } catch (err) {
        logger.warn({ err, issueId: row.id }, "failed to log activity for superseded routine execution issue");
      }
    }
  }

  async function finalizeRun(runId: string, patch: Partial<typeof routineRuns.$inferInsert>, executor: Db = db) {
    return executor
      .update(routineRuns)
      .set({
        ...patch,
        updatedAt: new Date(),
      })
      .where(eq(routineRuns.id, runId))
      .returning()
      .then((rows) => rows[0] ?? null);
  }

  async function createWebhookSecret(
    companyId: string,
    routineId: string,
    actor: Actor,
    executor?: Db,
  ) {
    const secretValue = crypto.randomBytes(24).toString("hex");
    const providerId = getConfiguredSecretProvider();
    const input = {
      name: `routine-${routineId}-${crypto.randomBytes(6).toString("hex")}`,
      provider: providerId,
      value: secretValue,
      description: `Webhook auth for routine ${routineId}`,
    };
    const provider = getSecretProvider(input.provider);
    const prepared = await provider.createSecret({
      value: input.value,
      externalRef: null,
      context: {
        companyId,
        secretKey: input.name,
        secretName: input.name,
        version: 1,
      },
    });

    const insertSecret = async (secretDb: Db) => {
      const secret = await secretDb
        .insert(companySecrets)
        .values({
          companyId,
          key: input.name,
          name: input.name,
          provider: input.provider,
          status: "active",
          managedMode: "paperclip_managed",
          externalRef: prepared.externalRef,
          providerMetadata: null,
          latestVersion: 1,
          description: input.description,
          lastRotatedAt: new Date(),
          createdByAgentId: actor.agentId ?? null,
          createdByUserId: actor.userId ?? null,
        })
        .returning()
        .then((rows) => rows[0]);

      await secretDb.insert(companySecretVersions).values({
        secretId: secret.id,
        version: 1,
        material: prepared.material,
        valueSha256: prepared.valueSha256,
        fingerprintSha256: prepared.fingerprintSha256 ?? prepared.valueSha256,
        providerVersionRef: prepared.providerVersionRef ?? null,
        status: "current",
        createdByAgentId: actor.agentId ?? null,
        createdByUserId: actor.userId ?? null,
      });

      await secretDb.insert(companySecretBindings).values({
        companyId,
        secretId: secret.id,
        targetType: "routine",
        targetId: routineId,
        configPath: routineWebhookSecretConfigPath(secret.id),
      });

      return secret;
    };

    const secret = executor
      ? await insertSecret(executor)
      : await db.transaction(async (tx) => insertSecret(tx as unknown as Db));
    return { secret, secretValue };
  }

  async function resolveTriggerSecret(trigger: typeof routineTriggers.$inferSelect, companyId: string) {
    if (!trigger.secretId) throw notFound("Routine trigger secret not found");
    const secret = await db
      .select()
      .from(companySecrets)
      .where(eq(companySecrets.id, trigger.secretId))
      .then((rows) => rows[0] ?? null);
    if (!secret || secret.companyId !== companyId) throw notFound("Routine trigger secret not found");
    const value = await secretsSvc.resolveSecretValue(companyId, trigger.secretId, "latest", {
      consumerType: "routine",
      consumerId: trigger.routineId,
      actorType: "system",
      actorId: null,
      configPath: routineWebhookSecretConfigPath(trigger.secretId),
    });
    return value;
  }

  async function touchIssueForUserInbox(
    executor: Db,
    input: {
      companyId: string;
      issueId: string;
      userId: string;
      touchedAt: Date;
    },
  ) {
    await executor
      .insert(issueReadStates)
      .values({
        companyId: input.companyId,
        issueId: input.issueId,
        userId: input.userId,
        lastReadAt: input.touchedAt,
        updatedAt: input.touchedAt,
      })
      .onConflictDoUpdate({
        target: [issueReadStates.companyId, issueReadStates.issueId, issueReadStates.userId],
        set: {
          lastReadAt: input.touchedAt,
          updatedAt: input.touchedAt,
        },
      });

    await executor
      .delete(issueInboxArchives)
      .where(
        and(
          eq(issueInboxArchives.companyId, input.companyId),
          eq(issueInboxArchives.issueId, input.issueId),
          eq(issueInboxArchives.userId, input.userId),
        ),
      );
  }

  async function dispatchRoutineRun(input: {
    routine: typeof routines.$inferSelect;
    trigger: typeof routineTriggers.$inferSelect | null;
    source: "schedule" | "manual" | "api" | "webhook";
    payload?: Record<string, unknown> | null;
    variables?: Record<string, unknown> | null;
    projectId?: string | null;
    projectWorkspaceId?: string | null;
    assigneeAgentId?: string | null;
    idempotencyKey?: string | null;
    executionWorkspaceId?: string | null;
    executionWorkspacePreference?: string | null;
    executionWorkspaceSettings?: Record<string, unknown> | null;
    descriptionAppendix?: string | null;
    triggeredAtOverride?: Date | null;
    nextRunAtOverride?: Date | null;
    activityGateEvaluation?: ActivityGateEvaluation | null;
    actor?: Actor;
  }) {
    const projectId = input.projectId ?? input.routine.projectId ?? null;
    const projectWorkspaceId = input.projectWorkspaceId ?? null;
    const assigneeAgentId = input.assigneeAgentId ?? input.routine.assigneeAgentId ?? null;
    if (!assigneeAgentId) {
      throw unprocessable("Default agent required");
    }
    await assertAssignableAgent(db, input.routine.companyId, assigneeAgentId, { kind: "routine" });
    const automaticVariables: Record<string, string | number | boolean> = {};
    if (input.executionWorkspaceId && routineUsesWorkspaceBranch(input.routine)) {
      const workspace = await db
        .select({
          branchName: executionWorkspaces.branchName,
          mode: executionWorkspaces.mode,
        })
        .from(executionWorkspaces)
        .where(
          and(
            eq(executionWorkspaces.id, input.executionWorkspaceId),
            eq(executionWorkspaces.companyId, input.routine.companyId),
          ),
        )
        .then((rows) => rows[0] ?? null);
      const branchName = workspace?.branchName?.trim();
      if (workspace && workspace.mode !== "shared_workspace" && branchName) {
        automaticVariables[WORKSPACE_BRANCH_ROUTINE_VARIABLE] = branchName;
      }
    }
    const resolvedVariables = resolveRoutineVariableValues(input.routine.variables ?? [], {
      ...input,
      automaticVariables,
    });
    // Resolve the slot BEFORE interpolating: the built-ins render `triggeredAt`, not the
    // dispatch instant, so a late or multi-slot catch-up stamps each issue with its own window.
    const triggeredAt = input.triggeredAtOverride ?? new Date();
    const allVariables = {
      ...getBuiltinRoutineVariableValues(triggeredAt),
      ...automaticVariables,
      ...resolvedVariables,
    };
    const nextRunAt = input.nextRunAtOverride !== undefined
      ? input.nextRunAtOverride
      : input.trigger?.kind === "schedule" && input.trigger.cronExpression && input.trigger.timezone
        ? nextCronTickInTimeZone(input.trigger.cronExpression, input.trigger.timezone, triggeredAt)
        : undefined;
    const title = interpolateRoutineTemplate(input.routine.title, allVariables) ?? input.routine.title;
    const baseDescription = interpolateRoutineTemplate(input.routine.description, allVariables);
    const description = [baseDescription, input.descriptionAppendix]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join("\n\n");
    const triggerPayload = mergeRoutineRunPayload(input.payload, { ...automaticVariables, ...resolvedVariables });
    // Keep the window boundary attached to this run. The scheduler advances the
    // trigger before dispatching, so reading the trigger later can identify the
    // next window rather than the one that owns this execution.
    const persistedTriggerPayload = input.source === "schedule" && nextRunAt
      ? {
        ...(triggerPayload ?? {}),
        __paperclipRoutineWindowClosesAt: nextRunAt.toISOString(),
        ...(input.activityGateEvaluation
          ? { [ACTIVITY_GATE_EVALUATION_KEY]: input.activityGateEvaluation }
          : {}),
      }
      : triggerPayload;
    const managedRoutineBinding = await getManagedRoutineBinding(input.routine);
    const managedIssueTemplate = readManagedRoutineIssueTemplate(managedRoutineBinding?.defaultsJson);
    const issueOriginKind = managedIssueTemplate?.surfaceVisibility === "plugin_operation" && managedRoutineBinding
      ? pluginOperationIssueOriginKind(managedRoutineBinding.pluginKey)
      : "routine_execution";
    const issueOriginId = managedIssueTemplate?.originId ?? input.routine.id;
    const issueBillingCode = managedIssueTemplate?.billingCode ?? null;
    const dispatchFingerprint = createRoutineDispatchFingerprint({
      payload: triggerPayload,
      projectId,
      projectWorkspaceId,
      assigneeAgentId,
      routineRevisionId: input.routine.latestRevisionId,
      routineEnvFingerprint: createRoutineEnvFingerprint(input.routine.env),
      executionWorkspaceId: input.executionWorkspaceId ?? null,
      executionWorkspacePreference: input.executionWorkspacePreference ?? null,
      executionWorkspaceSettings: input.executionWorkspaceSettings ?? null,
      title,
      description,
    });
    // Captured so a rollback of the dispatch transaction can still be
    // reconciled from outside it — see reconcileRolledBackDispatch.
    let dispatchedRun: typeof routineRuns.$inferSelect | null = null;
    let dispatchedIssueId: string | null = null;
    // Ally review, BLO-31996: `fireAgeMs` is computed where `dispatchNow` is in
    // scope and carried on the row, rather than held as a separate instant the
    // read site subtracts. As a sibling `let supersededAtMs = 0` it was correct
    // only because the rows were non-empty exactly when the supersede branch
    // had run -- a coupling invisible at the read site, where a stray 0 would
    // publish a ~57-year `fireAgeMs` into an operator-facing warning. On the
    // row that is unrepresentable: no row exists without its own age.
    let supersededFires: {
      id: string;
      identifier: string | null;
      createdAt: Date;
      fireAgeMs: number;
    }[] = [];
    let supersededFireAgeHorizonMs = 0;
    // Ally review, BLO-31996: the counter and the log line are process-local
    // and do not roll back, so both are emitted only once the transaction
    // carrying the cancellation UPDATE has committed. Emitted inside the
    // supersede they attested a disposal that a later abort undid -- least
    // useful exactly when a wedge is recurring. The receipts below share the
    // guard for the same reason: they are best-effort attestations of a
    // cancellation that has already committed, and inside the transaction a
    // failed one would take the cancellation down with it.
    async function attestSupersededFires(supersededByRunId: string) {
      if (supersededFires.length === 0) return;
      for (const row of supersededFires) {
        incrementRoutineDispatchMetric("routine_dispatch_superseded_stale_execution_issue");
        logger.warn(
          {
            routineId: input.routine.id,
            issueId: row.id,
            issueIdentifier: row.identifier,
            fireCreatedAt: row.createdAt.toISOString(),
            fireAgeMs: row.fireAgeMs,
            fireAgeHorizonMs: supersededFireAgeHorizonMs,
          },
          "cancelled routine execution issue whose fire outlived its cadence so the successor fire can dispatch",
        );
      }
      await writeSupersedeReceipts({
        routine: input.routine,
        rows: supersededFires,
        fireAgeHorizonMs: supersededFireAgeHorizonMs,
        supersededByRunId,
      });
    }

    const run = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      await tx.execute(
        sql`select id from ${routines} where ${routines.id} = ${input.routine.id} and ${routines.companyId} = ${input.routine.companyId} for update`,
      );

      if (input.idempotencyKey) {
        const existing = await txDb
          .select()
          .from(routineRuns)
          .where(
            and(
              eq(routineRuns.companyId, input.routine.companyId),
              eq(routineRuns.routineId, input.routine.id),
              eq(routineRuns.source, input.source),
              eq(routineRuns.idempotencyKey, input.idempotencyKey),
              input.trigger ? eq(routineRuns.triggerId, input.trigger.id) : isNull(routineRuns.triggerId),
            ),
          )
          .orderBy(desc(routineRuns.createdAt))
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (existing) return existing;
      }

      const manualRunnerUserId = input.source === "manual" ? input.actor?.userId ?? null : null;
      const latestRevisionResponsibleUserId = input.routine.latestRevisionId
        ? await txDb
            .select({
              responsibleUserId: routineRevisions.responsibleUserId,
              snapshot: routineRevisions.snapshot,
            })
            .from(routineRevisions)
            .where(and(
              eq(routineRevisions.companyId, input.routine.companyId),
              eq(routineRevisions.routineId, input.routine.id),
              eq(routineRevisions.id, input.routine.latestRevisionId),
            ))
            .then((rows) => {
              const row = rows[0] ?? null;
              const snapshot = row?.snapshot as RoutineRevisionSnapshotV1 | undefined;
              return row?.responsibleUserId ?? snapshot?.routine.responsibleUserId ?? null;
            })
        : null;
      const responsibleUserId =
        manualRunnerUserId ?? latestRevisionResponsibleUserId ?? input.routine.responsibleUserId ?? null;
      const [createdRun] = await txDb
        .insert(routineRuns)
        .values({
          companyId: input.routine.companyId,
          routineId: input.routine.id,
          triggerId: input.trigger?.id ?? null,
          source: input.source,
          status: "received",
          triggeredAt,
          idempotencyKey: input.idempotencyKey ?? null,
          triggerPayload: persistedTriggerPayload,
          dispatchFingerprint,
          routineRevisionId: input.routine.latestRevisionId,
          responsibleUserId,
        })
        .returning();
      dispatchedRun = createdRun;

      let createdIssue: Awaited<ReturnType<typeof issueSvc.create>> | null = null;
      try {
        // `always_enqueue` never consults `activeIssue` to gate dispatch, so a
        // parked row it passes over was not bypassing any gate. Observing it
        // would report a bypass that never happened and turn the counter into
        // a "this routine has old open issues" gauge.
        const gatesOnActiveIssue = input.routine.concurrencyPolicy !== "always_enqueue";
        // Ally review, BLO-31996: ONE instant, derived once, shared by the gate
        // and the supersede below. Deliberately not `triggeredAt`, which on the
        // scheduled path is the cron tick and in the catch-up loop a historical
        // one -- see the `now` option on `findLiveExecutionIssue`. The horizon
        // is derived from this same instant for the same reason: two
        // derivations can disagree on an irregular cron even given one clock.
        const dispatchNow = new Date();
        const fireAgeHorizonMs = deriveRoutineFireAgeHorizonMs(input.trigger ?? null, dispatchNow);
        const activeIssue = await findLiveExecutionIssue(input.routine, txDb, dispatchFingerprint, {
          kind: issueOriginKind,
          id: issueOriginId,
        }, { observeBypass: gatesOnActiveIssue, trigger: input.trigger ?? null, now: dispatchNow });
        const coalesceOnto = async (heldIssue: NonNullable<typeof activeIssue>) => {
          const status = input.routine.concurrencyPolicy === "skip_if_active" ? "skipped" : "coalesced";
          if (manualRunnerUserId) {
            await touchIssueForUserInbox(txDb, {
              companyId: input.routine.companyId,
              issueId: heldIssue.id,
              userId: manualRunnerUserId,
              touchedAt: triggeredAt,
            });
          }
          const updated = await finalizeRun(createdRun.id, {
            status,
            linkedIssueId: heldIssue.id,
            coalescedIntoRunId: routineRunIdFrom(heldIssue.originRunId),
            completedAt: triggeredAt,
          }, txDb);
          await updateRoutineTouchedState({
            routineId: input.routine.id,
            triggerId: input.trigger?.id ?? null,
            triggeredAt,
            status,
            issueId: heldIssue.id,
            nextRunAt,
          }, txDb);
          dispatchedRun = updated ?? createdRun;
          return dispatchedRun;
        };
        if (activeIssue && gatesOnActiveIssue) return coalesceOnto(activeIssue);

        // Nothing live is holding the lock. Retire any open predecessor that has
        // outlived its cadence before inserting, so the partial unique index
        // does not turn this fire into a 23505 (BLO-31996).
        //
        // Guarded on `activeIssue` being null rather than on the early return
        // above, because those are NOT the same condition: `always_enqueue`
        // leaves `gatesOnActiveIssue` false, so it reaches here with a live
        // `activeIssue` still in hand. Superseding on that path would cancel a
        // genuinely running execution -- the fire-age filter alone does not
        // save it, since a long-running fire is old by definition. Skipping
        // keeps `always_enqueue`'s existing duplicate-suppression behaviour
        // untouched; stale rows are still retired on its no-live-issue path.
        if (!activeIssue) {
          const superseded = await supersedeStaleExecutionIssues({
            routine: input.routine,
            executor: txDb,
            originKind: issueOriginKind,
            originId: issueOriginId,
            dispatchFingerprint,
            // Same horizon and same instant the gate above used. If these two
            // ever diverge again, the cancel set stops matching the bypass set
            // and dispatch hard-errors on 23505 instead of recovering.
            fireAgeHorizonMs,
            now: dispatchNow,
            supersededByRunId: createdRun.id,
          });
          supersededFires = superseded.map((row) => ({
            ...row,
            fireAgeMs: dispatchNow.getTime() - row.createdAt.getTime(),
          }));
          supersededFireAgeHorizonMs = fireAgeHorizonMs;

          // Ally review, BLO-31996: gate again, after the supersede's row lock.
          // The supersede decides its protections post-lock, so a blocker edge
          // or recovery action that committed after the snapshot above can make
          // it refuse a row the first gate read as bypassable. The successor
          // INSERT does not trip the unique index (it carries no execution run
          // yet), so nothing else would stop the fire proceeding beside that
          // row. This read takes a fresh statement snapshot and sees it.
          if (gatesOnActiveIssue) {
            const heldIssue = await findLiveExecutionIssue(input.routine, txDb, dispatchFingerprint, {
              kind: issueOriginKind,
              id: issueOriginId,
            }, { trigger: input.trigger ?? null, now: dispatchNow });
            if (heldIssue) return coalesceOnto(heldIssue);
          }
        }

        try {
          createdIssue = await issueSvc.create(input.routine.companyId, {
            projectId,
            projectWorkspaceId,
            goalId: input.routine.goalId,
            parentId: input.routine.parentIssueId,
            title,
            description,
            status: "todo",
            priority: input.routine.priority,
            assigneeAgentId,
            createdByAgentId: input.source === "manual" ? input.actor?.agentId ?? null : null,
            createdByUserId: manualRunnerUserId,
            responsibleUserId,
            trustExplicitResponsibleUserId: true,
            originKind: issueOriginKind,
            originId: issueOriginId,
            originRunId: createdRun.id,
            originFingerprint: dispatchFingerprint,
            billingCode: issueBillingCode,
            executionWorkspaceId: input.executionWorkspaceId ?? null,
            executionWorkspacePreference: input.executionWorkspacePreference ?? null,
            executionWorkspaceSettings: input.executionWorkspaceSettings ?? null,
          });
        } catch (error) {
          // BLO-31996: this catch cannot fire on today's path. `issueSvc.create`
          // never sets `executionRunId` and `issues_open_routine_execution_uq`
          // is partial on `execution_run_id is not null`, so the INSERT is
          // outside the index; the conflict surfaces later, on the successor's
          // checkout, where the run is first bound. Kept as defence-in-depth
          // for a future that binds the run at creation -- NOT as a protection
          // anything currently relies on. The gates above are what stop a
          // duplicate open execution row, which is why they run twice.
          const isOpenExecutionConflict =
            !!error &&
            typeof error === "object" &&
            "code" in error &&
            (error as { code?: string }).code === "23505" &&
            "constraint" in error &&
            (error as { constraint?: string }).constraint === "issues_open_routine_execution_uq";
          if (!isOpenExecutionConflict || input.routine.concurrencyPolicy === "always_enqueue") {
            throw error;
          }

          const existingIssue = await findLiveExecutionIssue(input.routine, txDb, dispatchFingerprint, {
            kind: issueOriginKind,
            id: issueOriginId,
          }, { trigger: input.trigger ?? null, now: dispatchNow });
          if (!existingIssue) throw error;
          const status = input.routine.concurrencyPolicy === "skip_if_active" ? "skipped" : "coalesced";
          if (manualRunnerUserId) {
            await touchIssueForUserInbox(txDb, {
              companyId: input.routine.companyId,
              issueId: existingIssue.id,
              userId: manualRunnerUserId,
              touchedAt: triggeredAt,
            });
          }
          const updated = await finalizeRun(createdRun.id, {
            status,
            linkedIssueId: existingIssue.id,
            coalescedIntoRunId: routineRunIdFrom(existingIssue.originRunId),
            completedAt: triggeredAt,
          }, txDb);
          await updateRoutineTouchedState({
            routineId: input.routine.id,
            triggerId: input.trigger?.id ?? null,
            triggeredAt,
            status,
            issueId: existingIssue.id,
            nextRunAt,
          }, txDb);
          dispatchedRun = updated ?? createdRun;
          return dispatchedRun;
        }

        dispatchedIssueId = createdIssue.id;
        // Keep the dispatch lock until the issue is linked to a queued heartbeat run.
        await queueIssueAssignmentWakeup({
          heartbeat,
          issue: createdIssue,
          reason: "issue_assigned",
          mutation: "create",
          contextSource: "routine.dispatch",
          requestedByActorType: input.source === "schedule" ? "system" : undefined,
          rethrowOnError: true,
        });
        const updated = await finalizeRun(createdRun.id, {
          status: "issue_created",
          linkedIssueId: createdIssue.id,
        }, txDb);
        await updateRoutineTouchedState({
          routineId: input.routine.id,
          triggerId: input.trigger?.id ?? null,
          triggeredAt,
          status: "issue_created",
          issueId: createdIssue.id,
          nextRunAt,
        }, txDb);
        return updated ?? createdRun;
      } catch (error) {
        if (createdIssue) {
          await txDb.delete(issues).where(eq(issues.id, createdIssue.id));
        }
        const failureReason = error instanceof Error ? error.message : String(error);
        const failed = await finalizeRun(createdRun.id, {
          status: "failed",
          failureReason,
          completedAt: new Date(),
        }, txDb);
        await updateRoutineTouchedState({
          routineId: input.routine.id,
          triggerId: input.trigger?.id ?? null,
          triggeredAt,
          status: "failed",
          nextRunAt,
        }, txDb);
        return failed ?? createdRun;
      }
    }).catch(async (error: unknown) => {
      // The transaction rolled back, unless COMMIT itself reported the error. On
      // rollback anything it wrote is gone, including the catch block above; the
      // execution issue it created is not.
      if (dispatchedRun) {
        const committed = await reconcileRolledBackDispatch({
          run: dispatchedRun,
          issueId: dispatchedIssueId,
          nextRunAt,
          supersededIssueIds: supersededFires.map((row) => row.id),
          error,
        });
        if (committed) await attestSupersededFires(dispatchedRun.id);
      }
      throw error;
    });

    await attestSupersededFires(run.id);

    // BLO-40337: the in-transaction catch above commits a `failed` row with no
    // linked issue. Same receipt as the rollback path, same key -- after commit,
    // for the same reason the supersede receipts above are.
    await postDispatchFailureHeartbeat({
      companyId: input.routine.companyId,
      routineId: input.routine.id,
      id: run.id,
      triggeredAt: run.triggeredAt,
      status: run.status,
      linkedIssueId: run.linkedIssueId ?? null,
      failureReason: run.failureReason ?? null,
    });

    await logAutomatedRun(run);

    const telemetryClient = getTelemetryClient();
    if (telemetryClient) {
      trackRoutineRun(telemetryClient, {
        source: run.source,
        status: run.status,
      });
    }

    return run;
  }

  return {
    evaluateActivityGate,
    get: getRoutineById,
    getTrigger: getTriggerById,

    list: async (
      companyId: string,
      filters?: { projectId?: string | null },
    ): Promise<RoutineListItem[]> => {
      const conditions = [eq(routines.companyId, companyId)];
      if (filters?.projectId) conditions.push(eq(routines.projectId, filters.projectId));

      const rows = await db
        .select()
        .from(routines)
        .where(and(...conditions))
        .orderBy(desc(routines.updatedAt), asc(routines.title));
      const routineIds = rows.map((row) => row.id);
      const [triggersByRoutine, latestRunByRoutine, activeIssueByRoutine, managedByRoutine] = await Promise.all([
        listTriggersForRoutineIds(companyId, routineIds),
        listLatestRunByRoutineIds(companyId, routineIds),
        listLiveIssueByRoutineIds(companyId, routineIds),
        listManagedRoutineMetadata(routineIds),
      ]);
      return rows.map((row) => ({
        ...row,
        managedByPlugin: managedByRoutine.get(row.id) ?? null,
        triggers: (triggersByRoutine.get(row.id) ?? []).map((trigger) => ({
          id: trigger.id,
          kind: trigger.kind as RoutineListItem["triggers"][number]["kind"],
          label: trigger.label,
          enabled: trigger.enabled,
          cronExpression: trigger.cronExpression,
          timezone: trigger.timezone,
          nextRunAt: trigger.nextRunAt,
          lastFiredAt: trigger.lastFiredAt,
          lastResult: trigger.lastResult,
        })),
        lastRun: latestRunByRoutine.get(row.id) ?? null,
        activeIssue: activeIssueByRoutine.get(row.id) ?? null,
      }));
    },

    getDetail: async (id: string): Promise<RoutineDetail | null> => {
      const row = await getRoutineById(id);
      if (!row) return null;
      const [project, assignee, parentIssue, descriptionDocument, triggers, recentRuns, activeIssue, managedByRoutine] = await Promise.all([
        row.projectId
          ? db.select().from(projects).where(eq(projects.id, row.projectId)).then((rows) => rows[0] ?? null)
          : null,
        // PEN-3707: this was a bare full-row `db.select()`, returned as `detail.assignee` and
        // serialized verbatim — so `adapterConfig` (live `{type:"plain",value}` env bindings,
        // `apiKey`, `mcpServers.*.headers`), `runtimeConfig` and the free-form `metadata` bag all
        // crossed to every same-company agent. `redactAgentSecrets`' docblock (`routes/agents.ts`)
        // states the invariant this broke: every response serializing an agent must pass one of its
        // three redactors. None is reachable from here — all three are closure-private to
        // `agentRoutes` — so this projects the columns instead, which is the stronger answer: it
        // emits exactly the `RoutineAgentSummary` the type already declared, and so cannot regain a
        // credential-bearing column later the way a redactor-based fix would. Nothing reads the
        // dropped fields: `detail.assignee` has no consumer in `server/` or `ui/`.
        row.assigneeAgentId
          ? db
              .select({
                id: agents.id,
                name: agents.name,
                role: agents.role,
                title: agents.title,
              })
              .from(agents)
              .where(eq(agents.id, row.assigneeAgentId))
              .then((rows) => rows[0] ?? null)
          : null,
        row.parentIssueId ? issueSvc.getById(row.parentIssueId) : null,
        getRoutineDescriptionDocument(row.id),
        db.select().from(routineTriggers).where(eq(routineTriggers.routineId, row.id)).orderBy(asc(routineTriggers.createdAt)),
        db
          .select({
            id: routineRuns.id,
            companyId: routineRuns.companyId,
            routineId: routineRuns.routineId,
            triggerId: routineRuns.triggerId,
            source: routineRuns.source,
            status: routineRuns.status,
            triggeredAt: routineRuns.triggeredAt,
            idempotencyKey: routineRuns.idempotencyKey,
            triggerPayload: routineRuns.triggerPayload,
            dispatchFingerprint: routineRuns.dispatchFingerprint,
            routineRevisionId: routineRuns.routineRevisionId,
            linkedIssueId: routineRuns.linkedIssueId,
            coalescedIntoRunId: routineRuns.coalescedIntoRunId,
            failureReason: routineRuns.failureReason,
            completedAt: routineRuns.completedAt,
            createdAt: routineRuns.createdAt,
            updatedAt: routineRuns.updatedAt,
            triggerKind: routineTriggers.kind,
            triggerLabel: routineTriggers.label,
            issueIdentifier: issues.identifier,
            issueTitle: issues.title,
            issueStatus: issues.status,
            issuePriority: issues.priority,
            issueUpdatedAt: issues.updatedAt,
          })
          .from(routineRuns)
          .leftJoin(routineTriggers, eq(routineRuns.triggerId, routineTriggers.id))
          .leftJoin(issues, eq(routineRuns.linkedIssueId, issues.id))
          .where(eq(routineRuns.routineId, row.id))
          .orderBy(desc(routineRuns.createdAt))
          .limit(25)
          .then((runs) =>
            runs.map((run) => ({
              id: run.id,
              companyId: run.companyId,
              routineId: run.routineId,
              triggerId: run.triggerId,
              source: run.source as RoutineRunSummary["source"],
              status: run.status as RoutineRunSummary["status"],
              triggeredAt: run.triggeredAt,
              idempotencyKey: run.idempotencyKey,
              triggerPayload: run.triggerPayload as Record<string, unknown> | null,
              dispatchFingerprint: run.dispatchFingerprint,
              routineRevisionId: run.routineRevisionId,
              linkedIssueId: run.linkedIssueId,
              coalescedIntoRunId: run.coalescedIntoRunId,
              failureReason: run.failureReason,
              completedAt: run.completedAt,
              createdAt: run.createdAt,
              updatedAt: run.updatedAt,
              linkedIssue: run.linkedIssueId
                ? {
                  id: run.linkedIssueId,
                  identifier: run.issueIdentifier,
                  title: run.issueTitle ?? "Routine execution",
                  status: run.issueStatus ?? "todo",
                  priority: run.issuePriority ?? "medium",
                  updatedAt: run.issueUpdatedAt ?? run.updatedAt,
                }
                : null,
              trigger: run.triggerId
                ? {
                  id: run.triggerId,
                  kind: run.triggerKind as NonNullable<RoutineRunSummary["trigger"]>["kind"],
                  label: run.triggerLabel,
                }
                : null,
            })),
          ),
        findLiveExecutionIssue(row),
        listManagedRoutineMetadata([row.id]),
      ]);

      return {
        ...row,
        managedByPlugin: managedByRoutine.get(row.id) ?? null,
        project,
        assignee,
        parentIssue,
        descriptionDocument,
        triggers: triggers as RoutineTrigger[],
        recentRuns,
        activeIssue,
      };
    },

    getDescriptionDocument: async (routineId: string) => getRoutineDescriptionDocument(routineId),

    create: async (companyId: string, input: CreateRoutine, actor: Actor): Promise<Routine> => {
      await assertProject(companyId, input.projectId ?? null);
      await assertRoutineFolder(companyId, input.folderId ?? null);
      await assertAssignableAgent(db, companyId, input.assigneeAgentId ?? null, { kind: "routine" });
      if (input.goalId) await assertGoal(companyId, input.goalId);
      if (input.parentIssueId) await assertParentIssue(companyId, input.parentIssueId);
      const env = input.env === undefined || input.env === null
        ? null
        : await secretsSvc.normalizeEnvBindingsForPersistence(companyId, input.env, {
            strictMode: process.env.PAPERCLIP_SECRETS_STRICT_MODE === "true",
            fieldPath: "env",
          });
      const variables = syncRoutineVariablesWithTemplate(
        [input.title, input.description],
        sanitizeRoutineVariableInputs(input.variables),
      );
      assertRoutineVariableDefinitions(variables);
      const status = normalizeDraftRoutineStatus(input.status, input.assigneeAgentId);
      const responsibleUserId = await resolveRoutineResponsibleUserId(db, companyId, actor.userId, input.parentIssueId ?? null);
      if (!responsibleUserId) {
        throw unprocessable("Routine requires a responsible user");
      }
      const createdRoutine = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        const [created] = await txDb
          .insert(routines)
          .values({
            companyId,
            projectId: input.projectId ?? null,
            folderId: input.folderId ?? null,
            goalId: input.goalId ?? null,
            parentIssueId: input.parentIssueId ?? null,
            title: input.title,
            description: input.description ?? null,
            assigneeAgentId: input.assigneeAgentId ?? null,
            priority: input.priority,
            status,
            concurrencyPolicy: input.concurrencyPolicy,
            catchUpPolicy: input.catchUpPolicy,
            variables,
            env,
            responsibleUserId,
            createdByAgentId: actor.agentId ?? null,
            createdByUserId: actor.userId ?? null,
            updatedByAgentId: actor.agentId ?? null,
            updatedByUserId: actor.userId ?? null,
          })
          .returning();
        const { routine } = await appendRoutineRevision(txDb, created, actor, {
          changeSummary: "Created routine",
        });
        if (env) {
          await secretsSvc.syncEnvBindingsForTarget(
            companyId,
            { targetType: "routine", targetId: routine.id },
            env,
            { db: tx },
          );
        }
        return routine;
      });
      return createdRoutine;
    },

    update: async (id: string, patch: UpdateRoutine, actor: Actor): Promise<Routine | null> => {
      const existing = await getRoutineById(id);
      if (!existing) return null;
      const nextProjectId = patch.projectId === undefined ? existing.projectId : patch.projectId;
      const nextFolderId = patch.folderId === undefined ? existing.folderId : patch.folderId;
      const nextAssigneeAgentId = patch.assigneeAgentId === undefined ? existing.assigneeAgentId : patch.assigneeAgentId;
      const nextTitle = patch.title ?? existing.title;
      const nextDescription = patch.description === undefined ? existing.description : patch.description;
      const nextEnv = patch.env === undefined
        ? existing.env
        : patch.env === null
          ? null
          // PEN-3707: the read side masks plain values, and the routine env editor re-emits EVERY
          // row on save (`ui/src/components/routine-sections/editable-sections.tsx` hands the whole
          // map back), so an untouched row arrives carrying the placeholder it was rendered with.
          // Merged BEFORE normalization, so `normalizeEnvBindingsForPersistence` still sees — and
          // still refuses — a placeholder with no stored binding behind it. Without this the mask
          // would 422 every save that touched any other key, and the disclosure fix would read as a
          // credential-corruption bug. `existing.env` is the same pre-transaction read the
          // `patch.env === undefined` branch above already trusts.
          : await secretsSvc.normalizeEnvBindingsForPersistence(
              existing.companyId,
              restoreMaskedEnvBindings(patch.env, existing.env),
              {
                strictMode: process.env.PAPERCLIP_SECRETS_STRICT_MODE === "true",
                fieldPath: "env",
              },
            );
      const requestedStatus = patch.status ?? existing.status;
      if (patch.status === "active") {
        assertRoutineCanEnable(patch.status, nextAssigneeAgentId);
      }
      const nextStatus = patch.assigneeAgentId === undefined
        ? requestedStatus
        : normalizeDraftRoutineStatus(requestedStatus, nextAssigneeAgentId);
      const nextVariables = syncRoutineVariablesWithTemplate(
        [nextTitle, nextDescription],
        patch.variables === undefined ? existing.variables : sanitizeRoutineVariableInputs(patch.variables),
      );
      if (patch.projectId !== undefined) await assertProject(existing.companyId, nextProjectId);
      if (patch.folderId !== undefined) await assertRoutineFolder(existing.companyId, nextFolderId);
      if (patch.assigneeAgentId !== undefined || patch.status === "active") {
        await assertAssignableAgent(db, existing.companyId, nextAssigneeAgentId, { kind: "routine" });
      }
      if (patch.goalId) await assertGoal(existing.companyId, patch.goalId);
      if (patch.parentIssueId) await assertParentIssue(existing.companyId, patch.parentIssueId);
      assertRoutineVariableDefinitions(nextVariables);
      const enabledScheduleTriggers = await db
        .select({ id: routineTriggers.id })
        .from(routineTriggers)
        .where(
          and(
            eq(routineTriggers.routineId, existing.id),
            eq(routineTriggers.kind, "schedule"),
            eq(routineTriggers.enabled, true),
          ),
        )
        .limit(1)
        .then((rows) => rows.length > 0);
      if (enabledScheduleTriggers) {
        assertScheduleCompatibleVariables(nextVariables);
      }
      const responsibleUserId = await resolveRoutineResponsibleUserId(
        db,
        existing.companyId,
        actor.userId,
        patch.parentIssueId === undefined ? existing.parentIssueId : patch.parentIssueId,
      );
      if (!responsibleUserId) {
        throw unprocessable("Routine requires a responsible user");
      }
      const updatedRoutine = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await tx.execute(sql`select id from ${routines} where ${routines.id} = ${id} for update`);
        const locked = await txDb
          .select()
          .from(routines)
          .where(eq(routines.id, id))
          .then((rows) => rows[0] ?? null);
        if (!locked) return null;

        if (patch.baseRevisionId && patch.baseRevisionId !== locked.latestRevisionId) {
          throw conflict("Routine was updated by someone else", {
            currentRevisionId: locked.latestRevisionId,
          });
        }

        const candidate: RoutineRow = {
          ...locked,
          projectId: nextProjectId,
          folderId: nextFolderId,
          goalId: patch.goalId === undefined ? locked.goalId : patch.goalId,
          parentIssueId: patch.parentIssueId === undefined ? locked.parentIssueId : patch.parentIssueId,
          title: nextTitle,
          description: nextDescription,
          assigneeAgentId: nextAssigneeAgentId,
          priority: patch.priority ?? locked.priority,
          status: nextStatus,
          concurrencyPolicy: patch.concurrencyPolicy ?? locked.concurrencyPolicy,
          catchUpPolicy: patch.catchUpPolicy ?? locked.catchUpPolicy,
          variables: nextVariables,
          env: nextEnv,
          responsibleUserId: locked.responsibleUserId ?? responsibleUserId,
          updatedByAgentId: actor.agentId ?? null,
          updatedByUserId: actor.userId ?? null,
        };

        const folderChanged = patch.folderId !== undefined && locked.folderId !== candidate.folderId;
        if (locked.latestRevisionId && routineCurrentFieldsMatch(locked, candidate)) {
          if (!folderChanged) return locked;
          const [updated] = await txDb
            .update(routines)
            .set({
              folderId: candidate.folderId,
              updatedByAgentId: actor.agentId ?? null,
              updatedByUserId: actor.userId ?? null,
              updatedAt: new Date(),
            })
            .where(eq(routines.id, id))
            .returning();
          return updated ?? locked;
        }

        const nextSnapshot = await buildRoutineRevisionSnapshot(txDb, candidate);
        if (locked.latestRevisionId) {
          const latestRevision = await txDb
            .select({ snapshot: routineRevisions.snapshot })
            .from(routineRevisions)
            .where(
              and(
                eq(routineRevisions.companyId, locked.companyId),
                eq(routineRevisions.routineId, locked.id),
                eq(routineRevisions.id, locked.latestRevisionId),
              ),
            )
            .then((rows) => rows[0] ?? null);
          if (latestRevision && snapshotsMatch(nextSnapshot, latestRevision.snapshot as RoutineRevisionSnapshotV1)) {
            if (patch.env !== undefined) {
              await secretsSvc.syncEnvBindingsForTarget(
                locked.companyId,
                { targetType: "routine", targetId: locked.id },
                candidate.env,
                { db: tx },
              );
            }
            return locked;
          }
        }

        const [updated] = await txDb
          .update(routines)
          .set({
            projectId: candidate.projectId,
            folderId: candidate.folderId,
            goalId: candidate.goalId,
            parentIssueId: candidate.parentIssueId,
            title: candidate.title,
            description: candidate.description,
            assigneeAgentId: candidate.assigneeAgentId,
            priority: candidate.priority,
            status: candidate.status,
            concurrencyPolicy: candidate.concurrencyPolicy,
            catchUpPolicy: candidate.catchUpPolicy,
            variables: candidate.variables,
            env: candidate.env,
            responsibleUserId: candidate.responsibleUserId,
            updatedByAgentId: actor.agentId ?? null,
            updatedByUserId: actor.userId ?? null,
            updatedAt: new Date(),
          })
          .where(eq(routines.id, id))
          .returning();
        if (!updated) return null;
        const { routine } = await appendRoutineRevision(txDb, updated, actor, {
          changeSummary: "Updated routine",
        });
        if (patch.env !== undefined) {
          await secretsSvc.syncEnvBindingsForTarget(
            routine.companyId,
            { targetType: "routine", targetId: routine.id },
            routine.env,
            { db: tx },
          );
        }
        return routine;
      });
      return updatedRoutine;
    },

    createTrigger: async (
      routineId: string,
      input: CreateRoutineTrigger,
      actor: Actor,
    ): Promise<{ trigger: RoutineTrigger; secretMaterial: RoutineTriggerSecretMaterial | null; revision: RoutineRevision }> => {
      const routine = await getRoutineById(routineId);
      if (!routine) throw notFound("Routine not found");

      let secretMaterial: RoutineTriggerSecretMaterial | null = null;
      let secretId: string | null = null;
      let publicId: string | null = null;
      let nextRunAt: Date | null = null;

      if (input.kind === "schedule") {
        assertScheduleCompatibleVariables(routine.variables ?? []);
        const timeZone = input.timezone || "UTC";
        assertTimeZone(timeZone);
        const error = validateCron(input.cronExpression);
        if (error) throw unprocessable(error);
        nextRunAt = nextCronTickInTimeZone(input.cronExpression, timeZone, new Date());
      }

      if (input.kind === "webhook") {
        publicId = crypto.randomBytes(12).toString("hex");
        const created = await createWebhookSecret(routine.companyId, routine.id, actor);
        secretId = created.secret.id;
        secretMaterial = {
          webhookUrl: `${process.env.PAPERCLIP_API_URL}/api/routine-triggers/public/${publicId}/fire`,
          webhookSecret: created.secretValue,
        };
      }

      const { trigger, revision } = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await tx.execute(sql`select id from ${routines} where ${routines.id} = ${routine.id} for update`);
        const [createdTrigger] = await txDb
          .insert(routineTriggers)
          .values({
            companyId: routine.companyId,
            routineId: routine.id,
            kind: input.kind,
            label: input.label ?? null,
            enabled: input.enabled ?? true,
            cronExpression: input.kind === "schedule" ? input.cronExpression : null,
            timezone: input.kind === "schedule" ? (input.timezone || "UTC") : null,
            nextRunAt,
            publicId,
            secretId,
            signingMode: input.kind === "webhook" ? input.signingMode : null,
            replayWindowSec: input.kind === "webhook" ? input.replayWindowSec : null,
            lastRotatedAt: input.kind === "webhook" ? new Date() : null,
            createdByAgentId: actor.agentId ?? null,
            createdByUserId: actor.userId ?? null,
            updatedByAgentId: actor.agentId ?? null,
            updatedByUserId: actor.userId ?? null,
          })
          .returning();
        const latestRoutine = await txDb.select().from(routines).where(eq(routines.id, routine.id)).then((rows) => rows[0] ?? routine);
        const appended = await appendRoutineRevision(txDb, latestRoutine, actor, {
          changeSummary: `Created ${input.kind} trigger`,
        });
        return { trigger: createdTrigger, revision: appended.revision };
      });

      return {
        trigger: trigger as RoutineTrigger,
        secretMaterial,
        revision,
      };
    },

    updateTrigger: async (
      id: string,
      patch: UpdateRoutineTrigger,
      actor: Actor,
    ): Promise<{ trigger: RoutineTrigger; revision: RoutineRevision } | null> => {
      const existing = await getTriggerById(id);
      if (!existing) return null;

      let nextRunAt = existing.nextRunAt;
      let cronExpression = existing.cronExpression;
      let timezone = existing.timezone;

      if (existing.kind === "schedule") {
        const routine = await getRoutineById(existing.routineId);
        if (!routine) throw notFound("Routine not found");
        if (patch.cronExpression !== undefined) {
          if (patch.cronExpression == null) throw unprocessable("Scheduled triggers require cronExpression");
          const error = validateCron(patch.cronExpression);
          if (error) throw unprocessable(error);
          cronExpression = patch.cronExpression;
        }
        if (patch.timezone !== undefined) {
          if (patch.timezone == null) throw unprocessable("Scheduled triggers require timezone");
          assertTimeZone(patch.timezone);
          timezone = patch.timezone;
        }
        if (cronExpression && timezone) {
          nextRunAt = nextCronTickInTimeZone(cronExpression, timezone, new Date());
        }
        if ((patch.enabled ?? existing.enabled) === true) {
          assertScheduleCompatibleVariables(routine.variables ?? []);
        }
      }

      const result = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await tx.execute(sql`select id from ${routines} where ${routines.id} = ${existing.routineId} for update`);
        const [updated] = await txDb
          .update(routineTriggers)
          .set({
            label: patch.label === undefined ? existing.label : patch.label,
            enabled: patch.enabled ?? existing.enabled,
            cronExpression,
            timezone,
            nextRunAt,
            signingMode: patch.signingMode === undefined ? existing.signingMode : patch.signingMode,
            replayWindowSec: patch.replayWindowSec === undefined ? existing.replayWindowSec : patch.replayWindowSec,
            updatedByAgentId: actor.agentId ?? null,
            updatedByUserId: actor.userId ?? null,
            updatedAt: new Date(),
          })
          .where(eq(routineTriggers.id, id))
          .returning();
        if (!updated) return null;
        const routine = await txDb
          .select()
          .from(routines)
          .where(eq(routines.id, existing.routineId))
          .then((rows) => rows[0] ?? null);
        if (!routine) throw notFound("Routine not found");
        const appended = await appendRoutineRevision(txDb, routine, actor, {
          changeSummary: `Updated ${existing.kind} trigger`,
        });
        return { trigger: updated as RoutineTrigger, revision: appended.revision };
      });
      return result;
    },

    deleteTrigger: async (id: string, actor: Actor = {}): Promise<{ deleted: boolean; revision: RoutineRevision | null }> => {
      const existing = await getTriggerById(id);
      if (!existing) return { deleted: false, revision: null };
      const result = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await tx.execute(sql`select id from ${routines} where ${routines.id} = ${existing.routineId} for update`);
        await txDb.delete(routineTriggers).where(eq(routineTriggers.id, id));
        const routine = await txDb
          .select()
          .from(routines)
          .where(eq(routines.id, existing.routineId))
          .then((rows) => rows[0] ?? null);
        if (!routine) throw notFound("Routine not found");
        const appended = await appendRoutineRevision(txDb, routine, actor, {
          changeSummary: `Deleted ${existing.kind} trigger`,
        });
        return { deleted: true, revision: appended.revision };
      });
      if (result.deleted && existing.secretId) {
        try {
          await secretsSvc.remove(existing.secretId);
        } catch (err) {
          logger.warn(
            { err, routineId: existing.routineId, triggerId: existing.id, secretId: existing.secretId },
            "failed to remove routine trigger webhook secret after trigger deletion",
          );
        }
      }
      return result;
    },

    rotateTriggerSecret: async (
      id: string,
      actor: Actor,
    ): Promise<{ trigger: RoutineTrigger; secretMaterial: RoutineTriggerSecretMaterial; revision: RoutineRevision }> => {
      const existing = await getTriggerById(id);
      if (!existing) throw notFound("Routine trigger not found");
      if (existing.kind !== "webhook" || !existing.publicId || !existing.secretId) {
        throw unprocessable("Only webhook triggers can rotate secrets");
      }

      const secretValue = crypto.randomBytes(24).toString("hex");
      await secretsSvc.rotate(existing.secretId, { value: secretValue }, actor);
      const { trigger, revision } = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await tx.execute(sql`select id from ${routines} where ${routines.id} = ${existing.routineId} for update`);
        const [updated] = await txDb
          .update(routineTriggers)
          .set({
            lastRotatedAt: new Date(),
            updatedByAgentId: actor.agentId ?? null,
            updatedByUserId: actor.userId ?? null,
            updatedAt: new Date(),
          })
          .where(eq(routineTriggers.id, id))
          .returning();
        const routine = await txDb
          .select()
          .from(routines)
          .where(eq(routines.id, existing.routineId))
          .then((rows) => rows[0] ?? null);
        if (!routine) throw notFound("Routine not found");
        const appended = await appendRoutineRevision(txDb, routine, actor, {
          changeSummary: "Rotated webhook trigger secret",
        });
        return { trigger: updated, revision: appended.revision };
      });

      return {
        trigger: trigger as RoutineTrigger,
        secretMaterial: {
          webhookUrl: `${process.env.PAPERCLIP_API_URL}/api/routine-triggers/public/${existing.publicId}/fire`,
          webhookSecret: secretValue,
        },
        revision,
      };
    },

    listRevisions: async (routineId: string): Promise<RoutineRevision[]> => {
      const routine = await getRoutineById(routineId);
      if (!routine) throw notFound("Routine not found");
      const rows = await db
        .select()
        .from(routineRevisions)
        .where(and(eq(routineRevisions.companyId, routine.companyId), eq(routineRevisions.routineId, routine.id)))
        .orderBy(desc(routineRevisions.revisionNumber), desc(routineRevisions.createdAt))
        .limit(MAX_ROUTINE_REVISIONS);
      return (await fillLegacyPipelineTriggers(db, rows)).map(mapRoutineRevision);
    },

    restoreRevision: async (
      routineId: string,
      revisionId: string,
      actor: Actor,
    ): Promise<{
      routine: Routine;
      revision: RoutineRevision;
      restoredFromRevisionId: string;
      restoredFromRevisionNumber: number;
      secretMaterials: RoutineTriggerSecretRestoreMaterial[];
    }> => {
      const existingRoutine = await getRoutineById(routineId);
      if (!existingRoutine) throw notFound("Routine not found");
      const targetRevision = await db
        .select()
        .from(routineRevisions)
        .where(
          and(
            eq(routineRevisions.companyId, existingRoutine.companyId),
            eq(routineRevisions.routineId, existingRoutine.id),
            eq(routineRevisions.id, revisionId),
          ),
        )
        .then((rows) => rows[0] ?? null);
      if (!targetRevision) throw notFound("Routine revision not found");

      const [resolvedRevision] = await fillLegacyPipelineTriggers(db, [targetRevision]);
      const snapshot = resolvedRevision!.snapshot as RoutineRevisionSnapshotV1;
      const routineSnapshot = snapshot.routine;
      await assertRestorableAssignee(existingRoutine.companyId, routineSnapshot.assigneeAgentId, actor);

      const result = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await tx.execute(sql`select id from ${routines} where ${routines.id} = ${existingRoutine.id} for update`);
        const locked = await txDb
          .select()
          .from(routines)
          .where(eq(routines.id, existingRoutine.id))
          .then((rows) => rows[0] ?? null);
        if (!locked) throw notFound("Routine not found");
        if (locked.latestRevisionId === targetRevision.id) {
          throw conflict("Selected revision is already the latest revision", {
            currentRevisionId: locked.latestRevisionId,
          });
        }

        const currentTriggers = await txDb
          .select({ id: routineTriggers.id })
          .from(routineTriggers)
          .where(and(eq(routineTriggers.companyId, locked.companyId), eq(routineTriggers.routineId, locked.id)));
        const currentTriggerIds = new Set(currentTriggers.map((trigger) => trigger.id));
        const missingWebhookTriggers = snapshot.triggers
          .filter((trigger) => trigger.kind === "webhook" && !currentTriggerIds.has(trigger.id));
        const recreatedWebhookSecrets = new Map<string, { publicId: string; secretId: string; secretMaterial: RoutineTriggerSecretRestoreMaterial }>();
        for (const trigger of missingWebhookTriggers) {
          const publicId = crypto.randomBytes(12).toString("hex");
          const created = await createWebhookSecret(locked.companyId, locked.id, actor, txDb);
          recreatedWebhookSecrets.set(trigger.id, {
            publicId,
            secretId: created.secret.id,
            secretMaterial: {
              triggerId: trigger.id,
              webhookUrl: `${process.env.PAPERCLIP_API_URL}/api/routine-triggers/public/${publicId}/fire`,
              webhookSecret: created.secretValue,
            },
          });
        }

        const now = new Date();
        const [restoredRoutine] = await txDb
          .update(routines)
          .set({
            projectId: routineSnapshot.projectId,
            goalId: routineSnapshot.goalId,
            parentIssueId: routineSnapshot.parentIssueId,
            title: routineSnapshot.title,
            description: routineSnapshot.description,
            assigneeAgentId: routineSnapshot.assigneeAgentId,
            priority: routineSnapshot.priority,
            status: routineSnapshot.status,
            concurrencyPolicy: routineSnapshot.concurrencyPolicy,
            catchUpPolicy: routineSnapshot.catchUpPolicy,
            variables: routineSnapshot.variables,
            env: routineSnapshot.env,
            updatedByAgentId: actor.agentId ?? null,
            updatedByUserId: actor.userId ?? null,
            updatedAt: now,
          })
          .where(eq(routines.id, locked.id))
          .returning();

        const snapshotTriggerIds = new Set(snapshot.triggers.map((trigger) => trigger.id));
        if (snapshotTriggerIds.size === 0) {
          await txDb
            .delete(routineTriggers)
            .where(and(eq(routineTriggers.companyId, locked.companyId), eq(routineTriggers.routineId, locked.id)));
        } else {
          await txDb
            .delete(routineTriggers)
            .where(
              and(
                eq(routineTriggers.companyId, locked.companyId),
                eq(routineTriggers.routineId, locked.id),
                not(inArray(routineTriggers.id, snapshot.triggers.map((trigger) => trigger.id))),
              ),
            );
        }

        for (const triggerSnapshot of snapshot.triggers) {
          const current = await txDb
            .select()
            .from(routineTriggers)
            .where(and(eq(routineTriggers.companyId, locked.companyId), eq(routineTriggers.id, triggerSnapshot.id)))
            .then((rows) => rows[0] ?? null);
          const webhookSecret = recreatedWebhookSecrets.get(triggerSnapshot.id);
          const restoredNextRunAt = triggerSnapshot.kind === "schedule" && triggerSnapshot.enabled
            && triggerSnapshot.cronExpression && triggerSnapshot.timezone
            ? nextCronTickInTimeZone(triggerSnapshot.cronExpression, triggerSnapshot.timezone, now)
            : null;
          const baseValues = {
            companyId: locked.companyId,
            routineId: locked.id,
            kind: triggerSnapshot.kind,
            label: triggerSnapshot.label,
            enabled: triggerSnapshot.enabled,
            cronExpression: triggerSnapshot.kind === "schedule" ? triggerSnapshot.cronExpression : null,
            timezone: triggerSnapshot.kind === "schedule" ? triggerSnapshot.timezone : null,
            publicId: triggerSnapshot.kind === "webhook" ? (current?.publicId ?? webhookSecret?.publicId ?? triggerSnapshot.publicId) : null,
            secretId: triggerSnapshot.kind === "webhook" ? (current?.secretId ?? webhookSecret?.secretId ?? null) : null,
            signingMode: triggerSnapshot.kind === "webhook" ? triggerSnapshot.signingMode : null,
            replayWindowSec: triggerSnapshot.kind === "webhook" ? triggerSnapshot.replayWindowSec : null,
            nextRunAt: restoredNextRunAt,
            updatedByAgentId: actor.agentId ?? null,
            updatedByUserId: actor.userId ?? null,
            updatedAt: now,
          };
          if (current) {
            await txDb.update(routineTriggers).set(baseValues).where(eq(routineTriggers.id, triggerSnapshot.id));
          } else {
            await txDb.insert(routineTriggers).values({
              id: triggerSnapshot.id,
              ...baseValues,
              createdByAgentId: actor.agentId ?? null,
              createdByUserId: actor.userId ?? null,
              createdAt: now,
            });
          }
        }

        const appended = await appendRoutineRevision(txDb, restoredRoutine ?? locked, actor, {
          changeSummary: `Restored from revision ${targetRevision.revisionNumber}`,
          restoredFromRevisionId: targetRevision.id,
        });
        await secretsSvc.syncEnvBindingsForTarget(
          locked.companyId,
          { targetType: "routine", targetId: locked.id },
          routineSnapshot.env,
          { db: tx },
        );
        return {
          routine: appended.routine,
          revision: appended.revision,
          restoredFromRevisionId: targetRevision.id,
          restoredFromRevisionNumber: targetRevision.revisionNumber,
          secretMaterials: [...recreatedWebhookSecrets.values()].map((entry) => entry.secretMaterial),
        };
      });
      return result;
    },

    runRoutine: async (id: string, input: RunRoutine, actor?: Actor) => {
      const routine = await getRoutineById(id);
      if (!routine) throw notFound("Routine not found");
      if (routine.status === "archived") throw conflict("Routine is archived");
      await assertProject(routine.companyId, input.projectId ?? null);
      const assigneeAgentId = input.assigneeAgentId ?? routine.assigneeAgentId ?? null;
      await assertAssignableAgent(db, routine.companyId, assigneeAgentId, { kind: "routine" });
      const trigger = input.triggerId ? await getTriggerById(input.triggerId) : null;
      if (trigger && trigger.routineId !== routine.id) throw forbidden("Trigger does not belong to routine");
      if (trigger && !trigger.enabled) throw conflict("Routine trigger is not active");
      return dispatchRoutineRun({
        routine,
        trigger,
        source: input.source,
        payload: input.payload as Record<string, unknown> | null | undefined,
        variables: input.variables as Record<string, unknown> | null | undefined,
        projectId: input.projectId ?? null,
        projectWorkspaceId: input.projectWorkspaceId ?? null,
        assigneeAgentId: input.assigneeAgentId ?? null,
        idempotencyKey: input.idempotencyKey,
        executionWorkspaceId: input.executionWorkspaceId ?? null,
        executionWorkspacePreference: input.executionWorkspacePreference ?? null,
        executionWorkspaceSettings:
          (input.executionWorkspaceSettings as Record<string, unknown> | null | undefined) ?? null,
        actor,
      });
    },

    runPipelineStageEntryRoutine: async (id: string, input: RunRoutine & { descriptionAppendix?: string | null }, actor?: Actor) => {
      const routine = await getRoutineById(id);
      if (!routine) throw notFound("Routine not found");
      if (routine.status === "archived") throw conflict("Routine is archived");
      await assertProject(routine.companyId, input.projectId ?? null);
      const assigneeAgentId = input.assigneeAgentId ?? routine.assigneeAgentId ?? null;
      await assertAssignableAgent(db, routine.companyId, assigneeAgentId, { kind: "routine" });
      return dispatchRoutineRun({
        routine,
        trigger: null,
        source: "api",
        payload: input.payload as Record<string, unknown> | null | undefined,
        variables: input.variables as Record<string, unknown> | null | undefined,
        projectId: input.projectId ?? null,
        projectWorkspaceId: input.projectWorkspaceId ?? null,
        assigneeAgentId: input.assigneeAgentId ?? null,
        idempotencyKey: input.idempotencyKey,
        executionWorkspaceId: input.executionWorkspaceId ?? null,
        executionWorkspacePreference: input.executionWorkspacePreference ?? null,
        executionWorkspaceSettings:
          (input.executionWorkspaceSettings as Record<string, unknown> | null | undefined) ?? null,
        descriptionAppendix: input.descriptionAppendix ?? null,
        actor,
      });
    },

    firePublicTrigger: async (publicId: string, input: {
      authorizationHeader?: string | null;
      signatureHeader?: string | null;
      hubSignatureHeader?: string | null;
      timestampHeader?: string | null;
      idempotencyKey?: string | null;
      rawBody?: Buffer | null;
      payload?: Record<string, unknown> | null;
    }) => {
      const trigger = await db
        .select()
        .from(routineTriggers)
        .where(and(eq(routineTriggers.publicId, publicId), eq(routineTriggers.kind, "webhook")))
        .then((rows) => rows[0] ?? null);
      if (!trigger) throw notFound("Routine trigger not found");
      const routine = await getRoutineById(trigger.routineId);
      if (!routine) throw notFound("Routine not found");
      if (!trigger.enabled || routine.status !== "active") throw conflict("Routine trigger is not active");

      if (trigger.signingMode === "none") {
        // No authentication — the publicId in the URL acts as a shared secret.
      } else if (trigger.signingMode === "github_hmac") {
        const secretValue = await resolveTriggerSecret(trigger, routine.companyId);
        const rawBody = input.rawBody ?? Buffer.from(JSON.stringify(input.payload ?? {}));
        // Accept X-Hub-Signature-256 (GitHub/Sentry) or fall back to the
        // generic X-Paperclip-Signature header so operators can use github_hmac
        // mode with either header convention.
        const providedSignature = (input.hubSignatureHeader ?? input.signatureHeader)?.trim() ?? "";
        if (!providedSignature) throw unauthorized();
        const expectedHmac = crypto
          .createHmac("sha256", secretValue)
          .update(rawBody)
          .digest("hex");
        const normalizedSignature = providedSignature.replace(/^sha256=/, "");
        const normalizedBuf = Buffer.from(normalizedSignature);
        const expectedBuf = Buffer.from(expectedHmac);
        const valid =
          normalizedBuf.length === expectedBuf.length &&
          crypto.timingSafeEqual(normalizedBuf, expectedBuf);
        if (!valid) throw unauthorized();
      } else if (trigger.signingMode === "bearer") {
        const secretValue = await resolveTriggerSecret(trigger, routine.companyId);
        const expected = `Bearer ${secretValue}`;
        const provided = input.authorizationHeader?.trim() ?? "";
        const expectedBuf = Buffer.from(expected);
        const providedBuf = Buffer.alloc(expectedBuf.length);
        providedBuf.write(provided.slice(0, expectedBuf.length));
        const valid =
          provided.length === expected.length &&
          crypto.timingSafeEqual(providedBuf, expectedBuf);
        if (!valid) {
          throw unauthorized();
        }
      } else {
        const secretValue = await resolveTriggerSecret(trigger, routine.companyId);
        const rawBody = input.rawBody ?? Buffer.from(JSON.stringify(input.payload ?? {}));
        const providedSignature = input.signatureHeader?.trim() ?? "";
        const providedTimestamp = input.timestampHeader?.trim() ?? "";
        if (!providedSignature || !providedTimestamp) throw unauthorized();
        const tsMillis = normalizeWebhookTimestampMs(providedTimestamp);
        if (tsMillis == null) throw unauthorized();
        const replayWindowSec = trigger.replayWindowSec ?? 300;
        if (Math.abs(Date.now() - tsMillis) > replayWindowSec * 1000) {
          throw unauthorized();
        }
        const expectedHmac = crypto
          .createHmac("sha256", secretValue)
          .update(`${providedTimestamp}.`)
          .update(rawBody)
          .digest("hex");
        const normalizedSignature = providedSignature.replace(/^sha256=/, "");
        const valid =
          normalizedSignature.length === expectedHmac.length &&
          crypto.timingSafeEqual(Buffer.from(normalizedSignature), Buffer.from(expectedHmac));
        if (!valid) throw unauthorized();
      }

      const eligibility = await getAutomaticRoutineDispatchEligibility(routine);
      if (!eligibility.eligible) {
        return recordSuppressedAutomaticRun({
          routine,
          trigger,
          source: "webhook",
          reason: "worktree_execution_cutoff",
        });
      }

      return dispatchRoutineRun({
        routine,
        trigger,
        source: "webhook",
        payload: input.payload,
        variables: isPlainRecord(input.payload) && isPlainRecord(input.payload.variables)
          ? input.payload.variables
          : null,
        idempotencyKey: input.idempotencyKey,
      });
    },

    listRuns: async (routineId: string, limit = 50): Promise<RoutineRunSummary[]> => {
      const cappedLimit = Math.max(1, Math.min(limit, 200));
      const rows = await db
        .select({
          id: routineRuns.id,
          companyId: routineRuns.companyId,
          routineId: routineRuns.routineId,
          triggerId: routineRuns.triggerId,
          source: routineRuns.source,
          status: routineRuns.status,
          triggeredAt: routineRuns.triggeredAt,
          idempotencyKey: routineRuns.idempotencyKey,
          triggerPayload: routineRuns.triggerPayload,
          dispatchFingerprint: routineRuns.dispatchFingerprint,
          routineRevisionId: routineRuns.routineRevisionId,
          linkedIssueId: routineRuns.linkedIssueId,
          coalescedIntoRunId: routineRuns.coalescedIntoRunId,
          failureReason: routineRuns.failureReason,
          completedAt: routineRuns.completedAt,
          createdAt: routineRuns.createdAt,
          updatedAt: routineRuns.updatedAt,
          triggerKind: routineTriggers.kind,
          triggerLabel: routineTriggers.label,
          issueIdentifier: issues.identifier,
          issueTitle: issues.title,
          issueStatus: issues.status,
          issuePriority: issues.priority,
          issueUpdatedAt: issues.updatedAt,
        })
        .from(routineRuns)
        .leftJoin(routineTriggers, eq(routineRuns.triggerId, routineTriggers.id))
        .leftJoin(issues, eq(routineRuns.linkedIssueId, issues.id))
        .where(eq(routineRuns.routineId, routineId))
        .orderBy(desc(routineRuns.createdAt))
        .limit(cappedLimit);

      return rows.map((row) => ({
        id: row.id,
        companyId: row.companyId,
        routineId: row.routineId,
        triggerId: row.triggerId,
        source: row.source as RoutineRunSummary["source"],
        status: row.status as RoutineRunSummary["status"],
        triggeredAt: row.triggeredAt,
        idempotencyKey: row.idempotencyKey,
        triggerPayload: row.triggerPayload as Record<string, unknown> | null,
        dispatchFingerprint: row.dispatchFingerprint,
        routineRevisionId: row.routineRevisionId,
        linkedIssueId: row.linkedIssueId,
        coalescedIntoRunId: row.coalescedIntoRunId,
        failureReason: row.failureReason,
        completedAt: row.completedAt,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        linkedIssue: row.linkedIssueId
          ? {
            id: row.linkedIssueId,
            identifier: row.issueIdentifier,
            title: row.issueTitle ?? "Routine execution",
            status: row.issueStatus ?? "todo",
            priority: row.issuePriority ?? "medium",
            updatedAt: row.issueUpdatedAt ?? row.updatedAt,
          }
          : null,
        trigger: row.triggerId
          ? {
            id: row.triggerId,
            kind: row.triggerKind as NonNullable<RoutineRunSummary["trigger"]>["kind"],
            label: row.triggerLabel,
          }
          : null,
      }));
    },

    tickScheduledTriggers: async (now: Date = new Date()) => {
      const worktreeActivation = isTruthyRuntimeEnvValue(runtimeEnv.PAPERCLIP_IN_WORKTREE)
        ? await resolveWorktreeRunExecutionActivationState({
          getExperimental: instanceSettings.getExperimental,
          runtimeEnv,
        })
        : undefined;
      const due = await db
        .select({
          trigger: routineTriggers,
          routine: routines,
          projectPausedAt: projects.pausedAt,
        })
        .from(routineTriggers)
        .innerJoin(routines, eq(routineTriggers.routineId, routines.id))
        .leftJoin(projects, eq(routines.projectId, projects.id))
        .where(
          and(
            eq(routineTriggers.kind, "schedule"),
            eq(routineTriggers.enabled, true),
            eq(routines.status, "active"),
            isNotNull(routineTriggers.nextRunAt),
            lte(routineTriggers.nextRunAt, now),
          ),
        )
        .orderBy(asc(routineTriggers.nextRunAt), asc(routineTriggers.createdAt));

      let triggered = 0;
      for (const row of due) {
        if (!row.trigger.nextRunAt || !row.trigger.cronExpression || !row.trigger.timezone) continue;

        // Suppress scheduled firings while the routine's project is paused. The tick is still
        // claimed and advanced to the next single cron tick (no backfill), so resume continues
        // at the next cron boundary instead of replaying missed firings. Routines with no
        // project are never suppressed here.
        const projectPaused = !!(row.routine.projectId && row.projectPausedAt);
        const automaticEligibility = await getAutomaticRoutineDispatchEligibility(row.routine, worktreeActivation);
        const worktreeSuppressed = !automaticEligibility.eligible;

        let runCount = 1;
        let claimedNextRunAt = nextCronTickInTimeZone(row.trigger.cronExpression, row.trigger.timezone, now);
        let runTriggeredAtOverrides: Array<Date | null> = [row.trigger.nextRunAt];
        let runNextRunAtOverrides: Array<Date | null> = [claimedNextRunAt];

        if (!projectPaused && !worktreeSuppressed && row.routine.catchUpPolicy === "enqueue_missed_with_cap") {
          if (isSubHourlyCronExpression(row.trigger.cronExpression, row.trigger.timezone, now)) {
            claimedNextRunAt = nextCronTickInTimeZone(row.trigger.cronExpression, row.trigger.timezone, now);
          } else {
            let cursor: Date | null = row.trigger.nextRunAt;
            runCount = 0;
            runTriggeredAtOverrides = [];
            runNextRunAtOverrides = [];
            while (cursor && cursor <= now && runCount < MAX_CATCH_UP_RUNS) {
              const missedAt = cursor;
              runCount += 1;
              claimedNextRunAt = nextCronTickInTimeZone(row.trigger.cronExpression, row.trigger.timezone, cursor);
              runTriggeredAtOverrides.push(missedAt);
              runNextRunAtOverrides.push(claimedNextRunAt);
              cursor = claimedNextRunAt;
            }
          }
        }

        const claimed = await db
          .update(routineTriggers)
          .set({
            nextRunAt: claimedNextRunAt,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(routineTriggers.id, row.trigger.id),
              eq(routineTriggers.enabled, true),
              eq(routineTriggers.nextRunAt, row.trigger.nextRunAt),
            ),
          )
          .returning({ id: routineTriggers.id })
          .then((rows) => rows[0] ?? null);
        if (!claimed) continue;

        if (projectPaused || worktreeSuppressed) {
          await recordSuppressedAutomaticRun({
            routine: row.routine,
            trigger: row.trigger,
            source: "schedule",
            reason: worktreeSuppressed ? "worktree_execution_cutoff" : "paused",
            nextRunAt: claimedNextRunAt,
          });
          continue;
        }

        const activityGate = row.routine.activityGatePolicy === "require_external_activity"
          ? await evaluateActivityGate(row.routine, now)
          : null;
        if (activityGate && !activityGate.fire) {
          await recordSuppressedAutomaticRun({
            routine: row.routine,
            trigger: row.trigger,
            source: "schedule",
            reason: "no_external_activity",
            nextRunAt: claimedNextRunAt,
            details: {
              activityGate: {
                verdict: "quiet",
                windowStart: activityGate.windowStart?.toISOString() ?? null,
                matchedActivityId: null,
              },
            },
          });
          continue;
        }

        for (let i = 0; i < runCount; i += 1) {
          await dispatchRoutineRun({
            routine: row.routine,
            trigger: row.trigger,
            source: "schedule",
            triggeredAtOverride: runTriggeredAtOverrides[i] ?? row.trigger.nextRunAt,
            nextRunAtOverride: runNextRunAtOverrides[i] ?? claimedNextRunAt,
            activityGateEvaluation: activityGate?.evaluation ?? null,
          });
          triggered += 1;
        }
      }

      return { triggered };
    },

    syncRunStatusForIssue: async (issueId: string) => {
      const issue = await db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          status: issues.status,
          originKind: issues.originKind,
          originRunId: issues.originRunId,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue?.originRunId) return null;
      let runId = routineRunIdFrom(issue.originRunId);
      if (isPluginOperationIssueOriginKind(issue.originKind)) {
        // A plugin writes originRunId (free text) on its own issues: finalize only a run that links back.
        const linked = await db
          .select({ id: routineRuns.id })
          .from(routineRuns)
          .where(
            and(
              eq(routineRuns.companyId, issue.companyId),
              eq(routineRuns.linkedIssueId, issue.id),
              // text cast: originRunId may not be a UUID
              sql`${routineRuns.id}::text = ${issue.originRunId}`,
            ),
          )
          .limit(1);
        if (linked.length === 0) return null;
        runId = issue.originRunId; // matched routineRuns.id::text, so a uuid
      } else if (issue.originKind !== "routine_execution" || !runId) {
        return null;
      }
      if (!runId) return null;
      // PEN-5281: both arms must write `failureReason` explicitly and then
      // correct the trigger. `finalizeRun` is a bare `.set(patch)`, so a key it
      // is not handed keeps its old value -- a fire whose dispatch aborted
      // carries a `failureReason` from that abort, and omitting the key here
      // left the row reading `completed` with a stale failure string on it.
      //
      // `runStatus` and `triggerResult` are separate on purpose: the run row
      // records `blocked`/`cancelled` as `failed` (it did before this issue
      // too), while the trigger -- the carrier-health surface -- says which of
      // the two actually happened.
      const outcome = issue.status === "done"
        ? { runStatus: "completed", failureReason: null, triggerResult: "completed" }
        : issue.status === "blocked" || issue.status === "cancelled"
          ? {
              runStatus: "failed",
              failureReason: `Execution issue moved to ${issue.status}`,
              triggerResult: issue.status,
            }
          : null;
      if (!outcome) return null;
      const run = await finalizeRun(runId, {
        status: outcome.runStatus,
        failureReason: outcome.failureReason,
        completedAt: new Date(),
      });
      if (run) await syncTriggerResultForFinalizedRun(db, run, outcome.triggerResult);
      return run;
    },
  };
}
