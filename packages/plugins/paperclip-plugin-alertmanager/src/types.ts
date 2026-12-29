/**
 * Type definitions for paperclip-plugin-alertmanager.
 *
 * Mirrors the structure of `paperclip-plugin-slack/src/types.ts`: a config
 * interface, plus payload types for the foreign system the plugin integrates
 * with (here, the Alertmanager v2 webhook envelope).
 */

import type { IssuePriority, PluginIssueOriginKind } from "@paperclipai/shared";

/**
 * Severity levels mapped from `alert.labels.severity` to a Paperclip issue
 * priority. Anything outside this enum falls back to the default priority.
 */
export type AlertSeverity = "critical" | "warning" | "info" | string;

/**
 * Paperclip issue priority values accepted by `ctx.issues.create`. Aliased to
 * the server's own `IssuePriority` rather than re-declared: `resolveAlertPriority`
 * validates against `ISSUE_PRIORITIES` and then casts to this type, and a local
 * copy of the union would make that cast widen silently if shared ever gains a
 * member.
 */
export type PaperclipPriority = IssuePriority;

/**
 * Owner-map config: per-instance mapping from a label-key (e.g. `team`) to a
 * value→email map (e.g. `{ platform: "alice@blockcast.net" }`). Resolution
 * order is defined in §7.7 of the spec.
 */
export type OwnerMap = Record<string, Record<string, string>>;

export type IssueRouteStatus =
  | "backlog"
  | "todo"
  | "in_progress"
  | "in_review"
  | "done"
  | "blocked"
  | "cancelled";

/**
 * Optional Paperclip issue routing fields applied when an alert's labels match
 * a configured label-key/value route.
 */
export interface IssueRoute {
  projectId?: string;
  goalId?: string;
  status?: IssueRouteStatus;
  assigneeAgentId?: string;
  assigneeUserId?: string | null;
  escalationDeadlineMinutes?: number;
}

/**
 * Per-label issue routing map. Shape mirrors ownerMap:
 * `{ class: { physical_infra_bmc: { projectId, goalId, assigneeAgentId }}}`.
 */
export type IssueRouteMap = Record<string, Record<string, IssueRoute>>;

/**
 * Plugin instance config. Validated by the host against the manifest's
 * `instanceConfigSchema` before being passed to the worker.
 */
export interface AlertmanagerPluginConfig {
  /** Company that receives alerts when no company-routing label is present. */
  defaultCompanyId: string;
  /**
    * Secret reference to the static bearer token Alertmanager uses when posting
    * webhooks. The host compares credentials without returning the secret value
    * to the worker.
   */
  webhookTokenRef?: string;
  /**
   * Inline bearer token accepted by the worker-side webhook path. Prefer
   * `webhookTokenRef` for production deployments.
   */
  webhookToken?: string;
  /**
   * If set, only alerts whose labels match all of these key=value pairs are
   * accepted. Use to scope a shared-tenancy AM cluster.
   */
  acceptOnlyLabels?: Record<string, string>;
  /**
   * Map from Alertmanager severity label (e.g. `critical`, `warning`, `info`)
   * to a Paperclip issue priority. Defaults are merged with this map.
   */
  severityToPriority?: Record<string, PaperclipPriority>;
  /**
   * If true or omitted, transitions the issue to status=cancelled when AM sends
   * status=resolved. If false, posts a "resolved at <ts>" comment and leaves
   * status alone.
   */
  autoCloseOnResolve?: boolean;
  /**
   * Per-instance owner map. e.g. `{ team: { platform: "alice@blockcast.net" }}`.
   */
  ownerMap?: OwnerMap;
  /** Exact named agent used when owner and issue-route resolution produce no assignee. */
  fallbackAgentName?: string;
  /**
   * Per-instance issue route map. Matches alert labels and applies project,
   * goal, status, and queue defaults to created issues.
   */
  issueRouteMap?: IssueRouteMap;
  /**
   * How long (hours) an operator-closed issue suppresses re-fires of its
   * fingerprint before the plugin re-opens it anyway (BLO-24234).
   *
   * Closing an alert issue by hand means "stop nagging me about this", so the
   * plugin honours it — but only for a bounded window. Without an expiry the
   * suppression is permanent and silent: the fingerprint is muted forever, and
   * because Alertmanager fingerprints are `hash(sorted(labels))`, a
   * provider-agnostic alert re-uses one fingerprint across every future root
   * cause. One operator closing a noisy issue would mute an unrelated outage
   * months later.
   *
   * Defaults to `DEFAULT_OPERATOR_SUPPRESSION_HOURS`. Set to `0` to suppress
   * indefinitely (the pre-BLO-24234 behaviour) — only safe for alerts you are
   * willing to never hear from again.
   */
  operatorSuppressionHours?: number;
  escalationDeadlineMinutes?: Record<string, number>;
  /**
   * Base URL of the Alertmanager this instance receives webhooks from, e.g.
   * `http://alertmanager.monitoring.svc.cluster.local:9093` (BLO-40739).
   *
   * Used by the escalation sweep to PULL alert state before a ladder rung
   * posts or reassigns. The push path cannot answer that question on its own:
   * `resolvedAt` is written only when Alertmanager DELIVERS a resolve webhook,
   * and that delivery is at-most-once. When it is lost, `resolvedAt: null`
   * silently means "we never heard" rather than "still firing".
   *
   * Unset is a supported state, not a broken one — the ladder then says it did
   * not verify liveness instead of asserting it.
   */
  alertmanagerApiUrl?: string;
  /**
   * Alertmanager receiver names whose alerts belong to this company
   * (BLO-44820). When set, the `reconcile-active-alerts` job reads the alerts
   * Alertmanager holds active at `alertmanagerApiUrl` and files any routed to
   * one of these receivers that has no state row — the backfill for a webhook
   * Alertmanager gave up on while the control plane was down. Unset disables
   * the job, because without it there is no way to tell which tenant an
   * active alert was delivered to.
   */
  reconcileReceivers?: string[];
  /**
   * Width (minutes) of the board-cover dedup window (BLO-15982). Concurrent
   * same-alertname escalation ladders that reach the cover rung within the
   * same window bucket share one retained cover instead of each opening
   * their own. Defaults to `DEFAULT_COVER_DEDUP_WINDOW_MINUTES`.
   */
  coverDedupWindowMinutes?: number;
  /**
   * Minutes every source alert of a board cover must stay resolved before the
   * cover closes (BLO-42259). Defaults to `DEFAULT_COVER_CLOSE_HOLD_MINUTES`.
   */
  coverCloseHoldMinutes?: number;
  /**
   * Prometheus base URL (PEN-6236), e.g. `http://prometheus:9090`. Read by
   * the cover CLOSE path only, to ask whether a source alertname still has any
   * `ALERTS` series — `pending` or `firing`. `pending` is the state
   * Alertmanager cannot represent at all, and the close was therefore blind to
   * it. Falls back to `PAPERCLIP_PROMETHEUS_API_URL`.
   *
   * Unset is a supported state: the close then records the verdict
   * `liveness_check_unconfigured` instead of asserting the source was clear.
   * It is NOT read by the escalation ladder, whose question ("is this incident
   * live?") Alertmanager already answers.
   */
  prometheusApiUrl?: string;
  /**
   * Per-call timeout for that read. Defaults to
   * `DEFAULT_PROMETHEUS_READ_TIMEOUT_MS`.
   */
  prometheusReadTimeoutMs?: number;
  /**
   * Minutes past the close hold that a LIVE or unreadable Prometheus answer may
   * keep deferring a cover's close (PEN-6236), measured from the newest member
   * `resolved_at`. Past it the cover closes with the verdict
   * recorded. Defaults to `DEFAULT_COVER_LIVENESS_RECHECK_LIMIT_MINUTES`.
   *
   * This is the bound that keeps a fail-closed guard from becoming an
   * unbounded freeze; see the constant's own note for why a longer hold is not
   * the alternative.
   */
  coverLivenessRecheckLimitMinutes?: number;
}

// ---------------------------------------------------------------------------
// Alertmanager v2 webhook payload — see spec §5 and Prometheus docs:
// https://prometheus.io/docs/alerting/latest/configuration/#webhook_config
// https://prometheus.io/docs/alerting/latest/notifications/
// ---------------------------------------------------------------------------

/** Alert status as reported by Alertmanager. */
export type AlertmanagerAlertStatus = "firing" | "resolved";

/**
 * One element of the `alerts[]` array in an AM v2 webhook payload.
 *
 * Notes:
 * - `endsAt` is set to `0001-01-01T00:00:00Z` (Go zero time) for firing alerts.
 * - `fingerprint` is `hash(sorted(labels))`; stable across firings of the
 *   same labels, different across pods/nodes.
 */
export interface AlertmanagerAlert {
  status: AlertmanagerAlertStatus;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  startsAt: string;
  endsAt: string;
  generatorURL?: string;
  fingerprint: string;
}

/** Top-level AM v2 webhook envelope. */
export interface AlertmanagerWebhookPayload {
  /** Schema version. Currently always `"4"`. */
  version: string;
  groupKey?: string;
  truncatedAlerts?: number;
  status: AlertmanagerAlertStatus;
  receiver?: string;
  groupLabels?: Record<string, string>;
  commonLabels?: Record<string, string>;
  commonAnnotations?: Record<string, string>;
  externalURL?: string;
  alerts: AlertmanagerAlert[];
}

// ---------------------------------------------------------------------------
// State shapes
// ---------------------------------------------------------------------------

/**
 * Per-fingerprint state row. Lives at `alert:<fingerprint>` in the instance
 * scope. See spec §6.
 */
export interface AlertStateRecord {
  paperclipIssueId: string;
  paperclipCompanyId: string;
  /**
   * Aggregate identity captured when this fingerprint first fired. Routing
   * annotations are mutable, so resolution must not recompute this from a
   * later payload and accidentally act on a different aggregate.
   */
  aggregateKey?: string;
  assigneeUserId: string | null;
  /**
   * Set when ownerMap routes to an agent via the `agent:<id>` value syntax.
   * Mutually exclusive with `assigneeUserId` — at most one is non-null.
   */
  assigneeAgentId: string | null;
  alertname: string;
  severity: string;
  firstSeenAt: string;
  lastFiredAt: string;
  resolvedAt: string | null;
  /**
   * When the plugin itself last closed this issue — i.e. a resolve delivery's
   * `status: "cancelled"` patch actually landed (BLO-31736).
   *
   * This is the authorship record that `resolvedAt` was previously (and
   * wrongly) read as. `resolvedAt` says only "the alert cleared", which is
   * also true when the plugin's terminal guard *declined* to close an issue an
   * agent had already closed by hand — so keying the re-fire decision on it
   * resurrected agent-authored `done` rows one cycle later and made
   * BLO-24234's operator suppression unreachable for any alert that had ever
   * resolved.
   *
   * `null` means the last terminal transition we know about was NOT the
   * plugin's, so an operator close stands. `undefined` means authorship is
   * genuinely unknown: the row predates this field, or it is a member of an
   * aggregate whose close this member deferred to a sibling (only the last
   * member to resolve lands the shared issue's cancel, and it cannot reach
   * back to this row). See `closedByPlugin` in webhook-handler.ts for how
   * that is resolved without muting live alerts.
   */
  pluginClosedAt?: string | null;
  /**
   * When the plugin FIRST saw this fingerprint re-fire against an issue that
   * an operator (not the plugin) had closed — i.e. terminal status that
   * `closedByPlugin` does not attribute to the plugin (BLO-24234, BLO-31736).
   * Anchors the `operatorSuppressionHours` window. Stamped with the issue's own
   * close time (`completedAt`/`cancelledAt`) when known, so the window counts
   * from the close rather than from a recurrence days later (BLO-57636).
   *
   * Cleared whenever the issue is observed open again, so a close/re-open
   * cycle restarts the window rather than carrying a stale anchor forward.
   * Optional: rows written before BLO-24234 do not have it, and `undefined`
   * is treated as "suppression starts now".
   */
  operatorSuppressedAt?: string | null;
  /**
   * PEN-7554: carried only while a firing delivery could not apply its decision.
   * That delivery clears the member's `resolved_at` regardless, so `clearedAt`
   * keeps the `rowClearedAt` value for the retry. It answers only for a close
   * made by `firedAt`: a later close was made while the alert was firing.
   */
  unappliedClear?: { clearedAt: string; firedAt: string } | null;
  nextEscalationAt?: string | null;
  escalationAttempt?: number;
  escalationComplete?: boolean;
  /**
   * Deadline interval captured at firing time (route/severity-resolved).
   * Each ladder rung re-arms by this much — the route override is not
   * recomputable in the sweep because alert labels are not persisted.
   */
  escalationIntervalMs?: number | null;
  /**
   * BLO-29908: set when a resolve arrived while a run held the issue's
   * execution lock, so the auto-cancel was withheld rather than evicting that
   * run. Names the holding run; null once a resolve cancels cleanly.
   *
   * Diagnostic, not control state — nothing reconciles off it. It exists so
   * that "this row is open even though its alert cleared" is answerable from
   * the state row instead of only from the issue thread.
   */
  cancelWithheldForRunId?: string | null;
  cancelWithheldAt?: string | null;
  /**
   * PEN-6121 — the agent whose rung wake the host did NOT deliver, so the next
   * sweep can retry that delivery instead of climbing past someone who was
   * never actually woken.
   *
   * Measured before this existed: 23 of 29 rung wakes (79.3%) never reached a
   * run, over 11 alert rows, every one with the alert still firing — and two
   * rows ran the full three-rung ladder with every rung undelivered. The ladder
   * swallowed each drop by design (a dropped wake must not repeat the rung),
   * which correctly prevented a comment storm and incorrectly spent the whole
   * escalation chain on wakes nobody received.
   *
   * Set to the agent we tried to wake; `null`/absent once a wake is delivered
   * or the retry budget is spent. Compared against the issue's CURRENT
   * assignee, so an operator reassignment retires the marker on its own rather
   * than retrying a wake for someone who no longer owns the row.
   */
  escalationWakePendingAgentId?: string | null;
  /**
   * PEN-6121 — consecutive undelivered wakes for `escalationWakePendingAgentId`
   * at the rung already announced. Bounded by `MAX_WAKE_DELIVERY_RETRIES`.
   *
   * ⛔ The bound is what makes this safe without the host telling us whether the
   * cause is recoverable. `agent.not_invokable` covers `paused` (clears when
   * someone resumes the seat) and `terminated` (never clears) under one token,
   * and the host deliberately does not forward the finer status to a worker. An
   * unbounded retry would therefore pin the ladder on a dead seat forever. A
   * bounded one costs a terminated seat two extra rung intervals and then
   * climbs exactly as before.
   *
   * ⛔ PEN-6719 — this counts HELD sweeps as well as retried ones. When
   * `escalationWakeDeferred` is set the ladder spends a sweep of this same
   * budget WITHOUT re-attempting the wake, so the bound is unchanged (two
   * extra rung intervals) and only the per-sweep action differs. The field
   * name predates that split and is kept rather than renamed: it is persisted
   * state, and a rename would make every row written before PEN-6719
   * unreadable to gain one more accurate noun.
   */
  escalationWakeRetries?: number;
  /**
   * PEN-6719 — the prior attempt at `escalationWakePendingAgentId`'s rung was
   * a provider-capacity DEFERRAL, not an undelivered wake. Set alongside the
   * marker; cleared with it.
   *
   * ⛔ This is the THIRD predicate. `UNDELIVERED_WAKE_OUTCOMES` asks *was the
   * wake dropped?*, `WAKE_OUTCOMES_WITHOUT_A_RUN_AT_THIS_RUNG` asks *can the
   * ladder show a run for this rung?*, and this one asks *should the ladder
   * RE-ATTEMPT the wake?*. For a deferral the answer to the second is no and
   * to the third is ALSO no, and until PEN-6719 the two were fused: the rung
   * was correctly held and the wake was incorrectly re-sent, on top of a
   * `scheduled_retry` run the host had already committed. The host's own
   * quota-recovery path calls that shape a "double-wake bug" and excludes the
   * deferral from its unscoped retry for exactly this reason
   * (`server/src/services/heartbeat.ts`, `QUOTA_RECOVERY_SCOPE_ATTRIBUTABLE_SKIP_REASONS`).
   *
   * ⚠️ The marker carried only the retry COUNT before this field existed, so
   * the re-attempt site could not tell a deferral from a decline. That is the
   * whole reason this field exists; it carries no other information and must
   * not be read as a general "what happened last time" channel.
   *
   * Read `=== true`, never for truthiness: a record written before PEN-6719
   * omits it and is making no claim, so it keeps the old re-attempt behaviour
   * rather than having a hold read into its silence. Same discipline as
   * `deferredForCapacity` on the host's own reply.
   */
  escalationWakeDeferred?: boolean;
}

/**
 * Origin kind tag we stamp onto created issues. Plugin-namespaced so that
 * future Paperclip features (e.g. inbox grouping) can recognize alerts.
 */
export const ORIGIN_KIND: PluginIssueOriginKind =
  "plugin:paperclip-plugin-alertmanager";

/**
 * Reserved annotation keys rendered as drill-in links. Keys not in this list
 * are NOT rendered as links — see spec §7.6 "Why a fixed key allowlist".
 */
export interface ObservabilityUrls {
  dashboard_url?: string;
  trace_url?: string;
  profile_url?: string;
  logs_url?: string;
  flow_query_url?: string;
  runbook_url?: string;
  generator_url?: string;
}

/**
 * Result of the owner-resolution pipeline (§7.7). Carries the email OR
 * the agentId that matched (so the caller can log it) plus which step
 * produced it. `email` and `agentId` are mutually exclusive — at most one
 * is set on any non-`no-match` resolution.
 *
 * ownerMap values prefixed with `agent:<uuid>` (case-insensitive prefix)
 * resolve to `agentId` and bypass the `users.findByEmail` cache lookup.
 * Plain email values resolve to `email` and follow the original §7.7
 * email → user-id flow.
 */
export interface OwnerResolution {
  email: string | null;
  agentId: string | null;
  source:
    | "label-override"
    | "owner-map"
    | "annotation-override"
    | "no-match";
}
