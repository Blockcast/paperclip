// Pre-model startup failures: a run that fails before the agent does any
// model work. `context_overflow` / `context_length_exceeded` mean the session
// was already too large to prime the model; `startup_error_pre_model` covers
// other crashes that happen before the first model turn. When such a run also
// burned zero tokens (input + output), the wedge is *structural* — a poisoned
// or oversized session DB, or a model-config mismatch — and re-running it
// inherits the exact same failure mode.
//
// A `stranded_issue_recovery` wrapper is only useful when the failure is
// *transient* (rate limit, network, MCP timeout): a wrapper re-invokes the
// same wedged session, so for this family it just produces another zero-token
// failed run and loops. Observed concretely on BLO-5378 → wrapper BLO-5676 →
// productivity review BLO-5678: 9 consecutive zero-token failed runs in ~1h
// before a human cancelled the wrapper. See BLO-5681.
export const ZERO_TOKEN_STARTUP_FAILURE_ERROR_CODES = new Set<string>([
  "context_overflow",
  "context_length_exceeded",
  "session_unavailable",
  "startup_error_pre_model",
]);

// A missing configured skill is deterministic and must not consume the
// one-shot session reset retry reserved for structural startup wedges.
export const DETERMINISTIC_SKILL_FAILURE_ERROR_CODE = "skill_not_found";

const LEGACY_SESSION_UNAVAILABLE_ERROR_RE = /\bsession\s+unavailable\b/i;
const OPENCODE_ADAPTER_TYPES = new Set(["opencode_local", "opencode_k8s"]);

// Heartbeat-run terminal statuses that represent an unsuccessful outcome.
// Mirrors UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES in heartbeat.ts /
// recovery/service.ts; kept local so this module stays a dependency-free
// pure classifier that can be unit-tested in isolation.
const UNSUCCESSFUL_TERMINAL_STATUSES = new Set<string>([
  "failed",
  "cancelled",
  "timed_out",
]);

export type ZeroTokenStartupFailureRunInput =
  | {
    adapterType?: string | null;
    status?: string | null;
    error?: string | null;
    errorCode?: string | null;
    usageJson?: Record<string, unknown> | null;
  }
  | null
  | undefined;

// Read a token count from a heartbeat-run `usage_json` blob. Adapters write
// either camelCase (`inputTokens`) or snake_case (`input_tokens`) — see the
// coalesce in services/activity.ts — so both spellings are accepted. A missing
// or non-finite value counts as 0, so an absent usage blob reads as zero work.
function readTokenCount(
  usage: Record<string, unknown> | null | undefined,
  keys: readonly string[],
): number {
  if (!usage) return 0;
  for (const key of keys) {
    const raw = usage[key];
    const value = typeof raw === "string" ? Number(raw) : raw;
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return 0;
}

// Extract input/output token counts from a heartbeat-run `usage_json` blob,
// tolerating both camelCase and snake_case key spellings.
//
// BLO-29842: also reports the two cache classes. The `raw*` arms are DEFENSIVE,
// not reachable from this repo's writer, and mirror the shape the input/output
// legs already carry rather than making cache the one leg of four that drops
// them. `usage_json` has exactly one writer (see the comment above its build in
// heartbeat.ts): it gates the `raw*` twins on `rawUsage`, and `normalizedUsage`
// is null exactly when `rawUsage` is null, so a blob carrying
// `rawCacheCreationInputTokens` always also carries `cacheCreationInputTokens`.
// Normalized is listed first because this reader asks what a single run billed,
// i.e. the per-run delta — the opposite of `heartbeatRunTokenUsage`, which
// prefers the `raw*` twins on every leg because it wants the session-cumulative
// basis. That ordering is the load-bearing difference between the two readers.
// Key spellings per leg, in precedence order. Exported so a SQL mirror of
// `runUsageHasNoModelTokens` (productivity-review's churn count) reads the
// same keys rather than a hand-copied list that drifts.
export const RUN_USAGE_TOKEN_KEYS = {
  inputTokens: ["inputTokens", "input_tokens"],
  outputTokens: ["outputTokens", "output_tokens"],
  cachedInputTokens: ["cachedInputTokens", "cached_input_tokens", "rawCachedInputTokens"],
  cacheCreationInputTokens: [
    "cacheCreationInputTokens",
    "cache_creation_input_tokens",
    "rawCacheCreationInputTokens",
  ],
} as const;

export function runUsageTokenCounts(
  usage: Record<string, unknown> | null | undefined,
): {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
} {
  return {
    inputTokens: readTokenCount(usage, RUN_USAGE_TOKEN_KEYS.inputTokens),
    outputTokens: readTokenCount(usage, RUN_USAGE_TOKEN_KEYS.outputTokens),
    cachedInputTokens: readTokenCount(usage, RUN_USAGE_TOKEN_KEYS.cachedInputTokens),
    cacheCreationInputTokens: readTokenCount(usage, RUN_USAGE_TOKEN_KEYS.cacheCreationInputTokens),
  };
}

// BLO-22097: `usageJson: null` means usage was never *recorded*, not that
// zero tokens were consumed — a post-model failure whose result event never
// arrives leaves usage null even though the model produced output. Treating
// null the same as an explicit `{inputTokens: 0, outputTokens: 0}` (which
// `runUsageTokenCounts` does, since it exists to parse the blob once it
// exists) misclassifies that run as never-executed. `logBytes` corroborates
// the unknown case: every run log opens with ~15-20KB of session boilerplate
// before any model turn, and explicit-zero-usage runs sampled across
// BLO-19924/BLO-21091/BLO-21025 topped out at 111,337 bytes (still no model
// turn — likely a slow upstream timeout inflating the pre-failure log). A
// run that genuinely executed but lost its usage accounting (BLO-19924's
// `claude_truncated` case) logged 844,801 bytes, two orders of magnitude
// above that ceiling. The floor below is set with wide margin above the
// observed boilerplate ceiling and well below the observed executed-run
// floor — see BLO-22097 for the full sample tables.
const NEVER_EXECUTED_UNKNOWN_USAGE_LOG_BYTES_CEILING = 200_000;

// The fields `isInfraFailureRun` reads. Structural rather than a `Pick` off the
// schema row so this module stays dependency-free and unit-testable in isolation,
// matching `ZeroTokenStartupFailureRunInput` above. Unlike that sibling, the fields
// are REQUIRED: structural and required are orthogonal, and here optionality is
// load-bearing rather than cosmetic. `isInfraFailureRun` reads `(logBytes ?? 0)`,
// so an omitted column falls into the *permissive* arm and every failed run with
// missing telemetry reads as never-executed -- widening the exemption silently
// while every unit test still passes (the BLO-32566 projection-omission shape).
// `ZeroTokenStartupFailureRunInput` can afford `?` because an absent field there
// makes its predicate return false. Requiring these four makes a caller that
// forgets a projection column a compile error instead of a behaviour change.
export type NeverExecutedRunInput = {
  livenessState: string | null;
  usageJson: Record<string, unknown> | null;
  logBytes: number | null;
  errorCode: string | null;
};

// True when the dependency gate cancelled a queued run before dispatch (see
// `cancelQueuedRunForBlockedDependencies` in heartbeat.ts). The run never
// reached the adapter, so it is disjoint from `isInfraFailureRun` below even
// though both are zero-token: this one is a graph-state fact about the issue
// (an unresolved `blockedBy` edge), not an infrastructure fault, and it must
// not be reported as one (BLO-22436).
export function isDependencyBlockedRun(run: Pick<NeverExecutedRunInput, "errorCode">): boolean {
  return run.errorCode === "issue_dependencies_blocked";
}

// The external-wait slot yield (#1195 / PEN-2074): the run cancels ITSELF, by
// calling `yieldCurrentRunForExternalWait` (routes/issues.ts), after it has
// durably persisted an external-service wait monitor. Nothing failed. The run
// gave its execution slot back precisely so the wait would not hold a runtime
// seat, and the wake path it left behind is the monitor it just armed.
export const EXTERNAL_WAIT_YIELD_ERROR_CODE = "external_wait_yield";

// True for that yield. Disjoint from `isInfraFailureRun` below for the same
// reason `isDependencyBlockedRun` is — a deliberate control-plane cancellation
// is not an infrastructure fault — but on the opposite side of the adapter: the
// dependency gate cancels a run that never reached one, while a yield is emitted
// BY a run that reached the adapter and executed.
//
// PEN-6528: recovery/service.ts has understood this since BLO-27463; the
// productivity review did not, and it is the layer that bills an agent. A yield
// satisfies every arm of `isInfraFailureRun` by accident — the code is not
// `issue_dependencies_blocked`, `classifyRunLiveness` stamps any non-`succeeded`
// run `failed`, and the cancellation precedes the telemetry flush so `usageJson`
// and `logBytes` are both null — so a correctly parked agent accrued a
// `runtime_failure_streak` at exactly the rate it behaved well. Measured on
// PEN-6381: 21 consecutive yields reported as "no evidence of a model turn",
// while one of them (3e7c4d58 on PEN-6206) had posted an 8,822-character
// comment. Null usage on this path is unflushed telemetry, not silence.
//
// Spelled as a literal rather than imported, like every other code in this
// module: it stays a dependency-free pure classifier. recovery/service.ts
// imports THIS const so the two layers cannot drift on the spelling.
export function isExternalWaitYieldRun(run: Pick<NeverExecutedRunInput, "errorCode">): boolean {
  return run.errorCode === EXTERNAL_WAIT_YIELD_ERROR_CODE;
}

// Error codes that name an infrastructure fault by the code ALONE: the run
// never got to succeed or fail on its own merits, and the assignee had no part
// in it.
//
// BLO-36535 moved this here from recovery/service.ts, where it was private, so
// the productivity review can ask the same question the recovery router already
// answers. Two definitions would drift in the dangerous direction — the review
// billing a provider outage to an agent whose run the router had *already*
// stamped `infraClassCause: true` on the very same review row. Same reasoning
// as BLO-32679's move of `isInfraFailureRun` below.
export const ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES = new Set([
  "job_failed",
  // BLO-68255: a `job_failed` relabelled for a SIGKILL (exit 137) with no `OOMKilled` reason.
  "exit_137",
  // BLO-33441: a `job_failed` that the pod's own diagnostics proved was the
  // Caveman readiness timeout. It was a member of this set until it got its own
  // code (`CAVEMAN_PROXY_NOT_READY_ERROR_CODE` in services/metrics.ts), and it is
  // the same class of fault (the agent never started), so it stays — the relabel
  // is for the census, not a routing decision. Spelled as a literal like every
  // other member: this module has no imports, and pulling in metrics.js would
  // drag prom-client into productivity-review's graph for one string.
  "caveman_proxy_not_ready",
  // A kernel OOM kill, whether the adapter reports it or the reaper relabels a `job_failed`.
  "oom_killed",
  "k8s_pod_schedule_failed",
  "adapter_failed",
  // PEN-5424: `run_log_unwritable` is the RENAME of the `adapter_failed` above
  // at the `executeRun` catch site, for the case where the run log could not be
  // opened. It inherits that membership for this set's own reason: the log is
  // opened BEFORE the adapter is spawned, so the run never got to succeed or
  // fail on its own merits and the assignee had no part in it. A literal like
  // every other member — this module has no imports, and pulling in
  // run-log-store.js would drag the storage provider graph in for one string.
  //
  // Deliberately NOT added to recovery/service.ts's
  // TRANSIENT_INFRA_CONTINUATION_ERROR_CODES: that set schedules a RETRY, and a
  // retry re-attempts an identical mkdir against an identical root. Infra-class
  // routing and retryability are separate questions here, and this code answers
  // them differently on purpose.
  "run_log_unwritable",
  // BLO-35668: `skill_materialization_pending` (BLO-32055 / #1669) is not a new
  // fault — it is the RENAME of the `adapter_failed` directly above, at the one
  // claude-k8s emit site that names a skill-source fault
  // (vendor/paperclip-adapter-claude-k8s/src/server/execute.ts, the sole emitter).
  // It therefore inherits `adapter_failed`'s membership here for the same
  // BLO-20933 reason: the throw is pre-`buildJobManifest`, so no Job, no Secret
  // and no CLI spawn ever happened and the assignee had no part in it.
  //
  // Missing it was the third and last site of this rename's drift. Consequence,
  // for issue runs rather than the pr_review ones the rest of BLO-35668 covers:
  // once the three continuation attempts are exhausted the run strands as
  // `stranded_assigned_issue`, and the routing union at recovery/service.ts
  // `resolveStrandedRecoveryRouting` is this set OR `isInfraClassStrandedFailure`
  // — whose arms are `k8s_job_deleted_externally`, the git-transport predicate,
  // and `claude_truncated` + pod-removal wording. A `ClaudeSkillSourceUnavailableError`
  // matches none, so `ownerAgentId` transferred UP the manager ladder for a
  // materialization race nobody on this side caused, and stamped
  // `infraClassCauseByErrorCode: false` into the recovery audit row.
  //
  // Membership has a THIRD consequence, in this file: `isInfraClassErrorCodeRun`
  // below is a `.has()` on this set and nothing else, so adding a code also
  // reclassifies it for the productivity review. Correct here — the throw is
  // pre-`buildJobManifest`, so a run that left no comment was killed before it
  // could write one, which is infrastructure rather than agent silence. Check all
  // three consumers before adding a code, not the two above.
  //
  // Raised by Ally as an Important finding on #2159. The pairing is asserted in
  // heartbeat-recoverable-error-family.test.ts so the next rename fails CI.
  "skill_materialization_pending",
  "external_lifecycle_stale_killed",
  "k8s_concurrency_guard_unreachable",
  // PEN-4932 stage 4b. The per-agent workspace claim could not be read or
  // created. Enrolled by MIRRORING the sibling directly above rather than by
  // re-deriving a class, because it is raised from the same position by the
  // same argument: a fail-closed refusal BEFORE `buildJobManifest`, so no Job,
  // no Secret, no CLI spawn, and the assignee had no part in it. Both of the
  // sibling's two enrolment sites get it (here, and the retry-arm literal in
  // heartbeat.ts); the sibling is NOT in
  // TRANSIENT_INFRA_CONTINUATION_ERROR_CODES, so neither is this.
  //
  // Unreachable in production today — the gate that produces it defaults off
  // and nothing has opted in — which is exactly why it is enrolled NOW. An
  // un-enrolled code that only becomes reachable later is the #1669 shape: the
  // gates stay mutually consistent and green while production emits a code none
  // of them admits.
  "k8s_agent_workspace_pvc_failed",
  // BLO-65517: the server or cluster did not let the adapter record the Job's
  // identity, so the run was aborted through no action of the assignee.
  "k8s_job_identity_unacknowledged",
  // BLO-65793: a per-run Secret could not be created, so no Job was launched.
  // Seen live as server disk-full (ENOSPC), 2026-12-19/20.
  "k8s_prompt_secret_create_failed",
  "k8s_env_secret_create_failed",
  "k8s_mcp_config_secret_create_failed",
  "k8s_shared_docs_secret_create_failed",
  "k8s_prompt_bundle_secret_create_failed",
  // BLO-68177: an earlier attempt's pod-log unlink was stalled on the shared volume.
  "k8s_pod_log_unlink_pending",
  // `k8s_job_create_failed` stays OUT: the code alone does not name a cluster
  // fault. It also covers an invalid Job spec from the agent's own config and a
  // 409 against a Job that may still be live, where re-dispatching to the same
  // assignee repeats the failure.
  // BLO-27463: provider capacity throttling. Both codes carry errorFamily
  // `rate_limit_exhausted` (see heartbeat.ts `readHeartbeatRunErrorFamily`) — the
  // provider refused to serve, which is infra-class by exactly the BLO-20933
  // argument used for a vanished pod: the run never got to succeed or fail on its
  // own merits, and the assignee had no part in it. Moving `ownerAgentId` up the
  // manager ladder for a provider's capacity decision concentrates load on the
  // manager for an event nobody on this side caused.
  //
  // Their sibling `provider_quota` never reaches the routing union — recovery's
  // `resolveStrandedRecoveryCause` re-causes it via `isProviderQuotaRecovery` —
  // because it carries an authoritative reset instant and so gets the quota
  // monitor/retry path. These two do not carry one, so they stay
  // `stranded_assigned_issue` and are corrected at the routing decision rather
  // than by widening that quota predicate onto runs whose retry horizon it
  // cannot resolve.
  //
  // Scope note: this fixes ROUTING only, not the attempt budget. Deliberately not
  // added to TRANSIENT_INFRA_CONTINUATION_ERROR_CODES — BLO-5681's counterfactual
  // asserts a `rate_limit_exhausted` continuation retry still produces a recovery
  // action at zero tokens, and granting bounded retries here makes that (and two
  // adjacent retry-count guards) fail. Changing the budget is a separate decision
  // against those guards, not a side effect of fixing ownership.
  "rate_limit_exhausted",
  "provider_throttled_no_progress",
  // PEN-3442: the provider's own transient upstream failure (a 503/529 from
  // Anthropic/OpenAI mid-turn), which is the same "the provider refused to
  // serve" category as the two codes above and is already paired with
  // `adapter_failed` — a member of this set since BLO-20933 — in
  // `TRANSIENT_INFRA_CONTINUATION_ERROR_CODES` and in heartbeat's own retry
  // classifier. The membership rule this set states is met: the run never got
  // to succeed or fail on its own merits, and the assignee had no part in it.
  //
  // These were the one measured infra-class population the BLO-36535 sweep left
  // behind, and the gap was invisible from the zero-token side. Re-measured
  // 2026-10-01 over the 400 most recent runs of agent `29033747` (window
  // 2026-09-27T21:33Z → 2026-10-01T17:24Z): 2 `claude_transient_upstream` runs,
  // BOTH billed, 61,230 output tokens at the worst and $12.92 across the pair.
  // A billed run has a real `usageJson`, so `isInfraFailureRun`'s zero-token
  // test reads false and — absent this membership — `no_comment_streak` reads
  // the missing run comment as assignee silence. Compare the same window's
  // `provider_throttled_no_progress` (109 runs, zero billed), which the
  // zero-token predicate already caught whether or not it was enumerated here:
  // that asymmetry is exactly why a code can look covered and not be.
  //
  // `codex_transient_upstream` is the identical adapter-side classification for
  // the other provider (`claude-local-execute` / `codex-local-execute` emit them
  // from the same branch) and is enumerated with it everywhere else in this
  // codebase. Splitting the pair here would leave a drift seam for no reason —
  // it had zero occurrences in the measured window purely because that agent
  // does not run the codex adapter.
  //
  // Scope note, same shape as the one above: this changes ROUTING and the
  // review's exclusion, not the attempt budget. Both codes are ALREADY in
  // `TRANSIENT_INFRA_CONTINUATION_ERROR_CODES`, so their bounded-retry
  // behaviour is untouched by this line; what changes is that a run which
  // exhausts those retries and strands is re-dispatched to the existing
  // assignee instead of moving `ownerAgentId` up the manager ladder for a
  // provider outage.
  //
  // The family's third member, `provider_transient_upstream`, is deliberately
  // NOT added, and the exclusion rests on measurement, not on BLO-18285's
  // "normally parked in `scheduled_retry`": it IS reachable on a billed run
  // (heartbeat's finalization assigns it to an `outcome === "failed"` run with
  // no zero-token gate).
  //
  // The number that carries the exclusion is the COMPANY-wide one: ZERO
  // occurrences, billed or not, across the Penstock company's 1000 most recent
  // runs (2026-09-28T20:32Z → 2026-10-01T20:24Z). That window spans many
  // adapters, which is the property this exclusion actually needs and the one
  // a single-agent window structurally cannot supply.
  //
  // Agent `29033747` is also zero — over the 400-run window above and over its
  // own 1000 most recent (2026-09-25T02:19Z → 2026-10-01T20:09Z) — but read
  // those as corroboration, not as the load-bearing evidence they were first
  // written as. This code is assigned ONLY when the adapter set no `errorCode`
  // of its own: heartbeat's arm is guarded on `transientUpstreamOverride &&
  // !adapterResult.errorCode && !silentFailureMessage`, and
  // `claude_transient_upstream` IS such a code, emitted by the `claude_k8s`
  // adapter that agent runs. So on that agent the adapter pre-empts the branch
  // whenever it classifies the fault itself, and part of its zero is
  // structural rather than observed. Ally's non-blocking suggestion on #2171,
  // carried by PEN-3698; the conclusion is unchanged, because the company
  // window never depended on it.
  //
  // Membership here is per code, not per family: the first billed
  // `provider_transient_upstream` run observed puts it in this set, and the
  // PEN-3442 negative control then needs a different subject.
  "claude_transient_upstream",
  "codex_transient_upstream",
]);

// True when a run died of an infrastructure fault, REGARDLESS of how much work
// it did first. This is the strict complement of `isInfraFailureRun` below,
// which is a zero-token test and therefore blind to the population BLO-36535
// was opened for: a run that burned 20,957 output tokens / $4.92 and was then
// killed by a provider 403 (`adapter_failed`) has a real `usageJson`, so
// `isInfraFailureRun` returns false and the productivity review reads the
// missing run comment as agent silence. Infrastructure killed it mid-flight.
//
// Membership is by CODE ONLY, and that is load-bearing in both directions:
//
//   - Never widen this to `isInfraClassStrandedFailure`'s message arm
//     (recovery/service.ts). That arm matches `claude_truncated`, which is a run
//     that executed a long turn and COULD have commented; its own note there
//     documents it as audit-only for exactly this reason.
//   - Never add a `livenessState` guard. BLO-23096 showed that one inert —
//     `classifyRunLiveness` returns `"failed"` for every non-`succeeded` run and
//     never returns null, so a liveness test disqualifies the population it was
//     written to catch.
//
// The bias is `isNeverInvokedRun`'s: prefer counting. Wrongly excluding a run
// recreates BLO-26165's fleet-wide false negative (a genuinely silent agent
// reads clean); wrongly counting one produces a review a manager can dismiss
// from the evidence block. A closed enumerated set is the only shape that keeps
// that bias honest — no heuristic, no inference.
export function isInfraClassErrorCodeRun(run: Pick<NeverExecutedRunInput, "errorCode">): boolean {
  return ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES.has(run.errorCode ?? "");
}

// True when a run's most recent classification is `failed` liveness AND it
// burned zero input+output tokens. That combination means the agent never
// got a model turn — the runtime crashed, the process was killed, or every
// model call errored before producing output. Observed causes include a K8s
// crashloop (`BackoffLimitExceeded`), an inference-gateway 503 storm, a
// provider capacity 429 kill, and retry-budget exhaustion with no error code
// at all (`error: "unknown"`, `error_status: null`). Keying on token usage
// rather than error code/status/dispatch-state is deliberate: it is the one
// signature all four causes share (BLO-21769). Excludes dependency-gate
// cancellations (BLO-22436) — those never reached the adapter at all, so they
// are a graph-state fact rather than an infrastructure fault, and are counted
// separately.
//
// `usageJson: null` is unknown, not a measured zero (BLO-22097): it is only
// read as never-executed when `logBytes` also stays at or under the
// boilerplate-only ceiling. An *explicit* zero-usage blob is never
// second-guessed by `logBytes` — a large log with confirmed zero tokens
// (observed up to 111,337 bytes) is still never-executed, since the
// corroboration only fills in for missing telemetry, not disputed telemetry.
//
// The two narrowings compose without collapsing: BLO-22097 narrows *within*
// this predicate (which failed runs count as infra), while BLO-22436 widens
// the *union* in productivity-review's `isNeverExecutedRun` (which populations
// count as never-executed). Keep them disjoint — folding the dependency gate
// into the usage test would let a blocker edge masquerade as an infrastructure
// fault.
//
// BLO-32679 moved this here from productivity-review.ts, where it was private,
// so the stranded-assigned-issue sweep can ask the same question without a
// second definition. Two definitions of "never executed" would drift silently
// in the dangerous direction: the sweep suppressing a seizure the review
// treats as agent silence, or the reverse. Same reasoning as
// `openPullRequestWakePathConditions`, which was extracted for the same hazard.
export function isInfraFailureRun(run: NeverExecutedRunInput): boolean {
  if (isDependencyBlockedRun(run)) return false;
  if (isExternalWaitYieldRun(run)) return false;
  if (run.livenessState !== "failed") return false;
  if (run.usageJson == null) {
    return (run.logBytes ?? 0) <= NEVER_EXECUTED_UNKNOWN_USAGE_LOG_BYTES_CEILING;
  }
  return runUsageHasNoModelTokens(run.usageJson);
}

// True when a run's usage blob shows it never reached the model at all.
//
// BLO-29842 is why this exists as one predicate instead of `inputTokens === 0 &&
// outputTokens === 0` repeated at each call site. Cache writes used to be folded
// into `inputTokens`; once they got their own column, a run that wrote a large
// prompt to cache and died before emitting output reports input=0/output=0 with
// creation>0 and would read as "never executed" — feeding poisoned-session
// detection and pulling session rotation forward for a run that did reach the
// model. Cache READS count for the same reason: serving a turn from cache is
// still a model turn.
//
// Keep this the single definition. The heartbeat's `zeroTokenUsage` and
// `isZeroTokenCompletedRun` test the same four classes; a call site that spells
// the check out by hand is how the fifth predicate drifts out of agreement.
export function runUsageHasNoModelTokens(
  usage: Record<string, unknown> | null | undefined,
): boolean {
  const counts = runUsageTokenCounts(usage);
  return (
    counts.inputTokens === 0 &&
    counts.outputTokens === 0 &&
    counts.cachedInputTokens === 0 &&
    counts.cacheCreationInputTokens === 0
  );
}

function readAdapterType(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function isLegacySessionUnavailableAdapterFailure(
  run: Pick<NonNullable<ZeroTokenStartupFailureRunInput>, "error" | "errorCode"> | null | undefined,
): boolean {
  const errorCode = typeof run?.errorCode === "string" ? run.errorCode.trim() : "";
  return (
    errorCode === "adapter_failed" &&
    typeof run?.error === "string" &&
    LEGACY_SESSION_UNAVAILABLE_ERROR_RE.test(run.error)
  );
}

export function isLegacySessionUnavailableAdapterMismatch(input: {
  run: ZeroTokenStartupFailureRunInput;
  currentAdapterType?: string | null;
}): boolean {
  const historicalAdapterType = readAdapterType(input.run?.adapterType);
  const currentAdapterType = readAdapterType(input.currentAdapterType);
  return Boolean(
    historicalAdapterType &&
      currentAdapterType &&
      historicalAdapterType !== currentAdapterType &&
      isLegacySessionUnavailableAdapterFailure(input.run),
  );
}

// True when a run's most recent terminal failure is a structural, pre-model
// startup wedge that produced zero token usage. The recovery sweep uses this
// to gate `stranded_issue_recovery` wrapper creation: for this family the
// source issue is escalated straight to `blocked` instead of spawning a
// wrapper that would re-run the same wedged session.
export function isZeroTokenStartupFailureRun(
  run: ZeroTokenStartupFailureRunInput,
): boolean {
  if (!run) return false;
  if (!run.status || !UNSUCCESSFUL_TERMINAL_STATUSES.has(run.status)) return false;
  const errorCode = typeof run.errorCode === "string" ? run.errorCode.trim() : "";
  if (errorCode === DETERMINISTIC_SKILL_FAILURE_ERROR_CODE) return false;
  const isLegacySessionUnavailable =
    OPENCODE_ADAPTER_TYPES.has(readAdapterType(run.adapterType) ?? "") &&
    isLegacySessionUnavailableAdapterFailure(run);
  if (!isLegacySessionUnavailable && (!errorCode || !ZERO_TOKEN_STARTUP_FAILURE_ERROR_CODES.has(errorCode))) {
    return false;
  }
  return runUsageHasNoModelTokens(run.usageJson);
}

// BLO-10889 (BLO-10866 WS2): marker written into the wake `contextSnapshot`
// (as `retryReason`) when the recovery sweep dispatches its one bounded
// reset-and-retry attempt for a zero-token startup failure (see
// resetSessionAndRetryZeroTokenFailure in recovery/service.ts).
export const ZERO_TOKEN_SESSION_RESET_RETRY_REASON = "zero_token_session_reset";
export const SESSION_UNAVAILABLE_RECOVERY_RETRY_REASON = "session_unavailable";
export const SESSION_UNAVAILABLE_RECOVERY_MAX_ATTEMPTS = 2;

// True when the latest run was itself dispatched as that one-shot
// reset-and-retry attempt and failed again with the same zero-token
// signature — i.e. clearing the persisted task session already happened
// once for this failure streak and didn't help. The recovery sweep uses
// this to fall back to `blocked` escalation instead of resetting forever
// when the wedge isn't actually session-poisoning (e.g. a genuinely
// oversized workspace tripping context_overflow every time).
export function isZeroTokenSessionResetRetryRun(
  run: {
    contextSnapshot?: Record<string, unknown> | null;
    scheduledRetryAttempt?: number | null;
  } | null | undefined,
): boolean {
  const context = run?.contextSnapshot;
  if (!context || typeof context !== "object") return false;
  const retryReason = context.retryReason;
  if (retryReason === ZERO_TOKEN_SESSION_RESET_RETRY_REASON) return true;
  return (
    retryReason === SESSION_UNAVAILABLE_RECOVERY_RETRY_REASON &&
    (run?.scheduledRetryAttempt ?? 0) >= SESSION_UNAVAILABLE_RECOVERY_MAX_ATTEMPTS
  );
}
