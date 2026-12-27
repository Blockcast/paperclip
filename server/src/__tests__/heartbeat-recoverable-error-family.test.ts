// BLO-28924 — every error code `finalizeAgentStatus` calls "recoverable" must
// actually be recoverable.
//
// Raised by Ally as an Important finding on paperclip#1407. Two lists had drifted
// apart:
//
//   finalizeAgentStatus       keys "keep the agent idle + fire the quota hook"
//                             on the run's errorCODE.
//   shouldScheduleAutomaticRunRetry
//                             keys "schedule a retry that resumes the work"
//                             on the run's errorFAMILY, via
//                             readHeartbeatRunErrorFamily.
//
// `provider_quota_exhausted` was in the first list and absent from the second, so
// a run carrying it was parked `idle` with nothing scheduled to resume it — and,
// since #1407 stopped re-waking an agent whose debounced quota hook failed, no
// recovery wake either. An agent with a heartbeat interval limps to its next
// timer tick; an interval-less, event-driven agent never recovers at all.
//
// The code is emitted by the first-party `claude-local` adapter
// (packages/adapters/claude-local/src/server/execute.ts), which also extracts a
// provider-supplied `retryNotBefore` — so the emit side was already complete and
// only the family mapping was missing.
//
// The set-wide invariant below is the regression guard: it iterates
// RECOVERABLE_AGENT_STATUS_ERROR_CODES rather than a hand-copied list, so adding
// a fourth recoverable code without a matching family arm fails CI instead of
// silently re-opening this gap.
import { describe, expect, it } from "vitest";
import {
  isInfraClassErrorCodeRun,
  ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES,
} from "../services/recovery/zero-token-startup-failure.js";
import {
  countsTowardAdapterFailedCircuitBreaker,
  JOB_FAILED_EQUIVALENT_ERROR_CODES,
  RECOVERABLE_AGENT_STATUS_ERROR_CODES,
  readHeartbeatRunErrorFamily,
  readPrReviewProviderCapacityRefusalRetryNotBefore,
  readServerJobFailedProviderCapacityNotBefore,
  readTransientRecoveryContractFromRun,
  shouldScheduleAutomaticRunRetry,
} from "../services/heartbeat.js";

describe("BLO-28924: recoverable error codes resolve to a retry family", () => {
  it("maps provider_quota_exhausted to the provider_quota family", () => {
    expect(
      readHeartbeatRunErrorFamily({
        errorCode: "provider_quota_exhausted",
        resultJson: null,
      }),
    ).toBe("provider_quota");
  });

  // The whole point of the fix: absent a persisted errorFamily, a run finalized
  // with this code must still yield a transient-recovery contract, because that
  // contract is what shouldScheduleAutomaticRunRetry gates the retry on.
  it("yields a transient recovery contract with no persisted errorFamily", () => {
    const run = { errorCode: "provider_quota_exhausted", resultJson: null };

    const contract = readTransientRecoveryContractFromRun(run);

    expect(contract).not.toBeNull();
    expect(contract?.errorFamily).toBe("provider_quota");
    expect(
      shouldScheduleAutomaticRunRetry({ ...run, contextSnapshot: null }),
    ).toBe(true);
  });

  // claude-local populates retryNotBefore from the provider's own reset instant.
  // provider_quota is deliberately excluded from clampTransientHorizon, so that
  // floor must survive onto the contract verbatim rather than being clamped to a
  // per-attempt capacity ceiling.
  it("carries the adapter-supplied retryNotBefore onto the contract", () => {
    const retryNotBefore = "2026-08-19T18:30:00.000Z";

    const contract = readTransientRecoveryContractFromRun({
      errorCode: "provider_quota_exhausted",
      resultJson: { retryNotBefore },
    });

    expect(contract?.errorFamily).toBe("provider_quota");
    expect(contract?.retryNotBefore?.toISOString()).toBe(retryNotBefore);
  });

  // A persisted family is authoritative and must keep winning over the
  // errorCode fallback — the new arm is a fallback, not an override.
  it("still prefers a persisted errorFamily over the errorCode fallback", () => {
    expect(
      readHeartbeatRunErrorFamily({
        errorCode: "provider_quota_exhausted",
        resultJson: { errorFamily: "rate_limit_exhausted" },
      }),
    ).toBe("rate_limit_exhausted");
  });

  // THE INVARIANT. Iterates the exported set so the two lists cannot drift
  // again: a code added to RECOVERABLE_AGENT_STATUS_ERROR_CODES without a
  // family arm fails here. Fails on the parent commit, where
  // provider_quota_exhausted resolves to null.
  it.each([...RECOVERABLE_AGENT_STATUS_ERROR_CODES])(
    "recoverable code %s resolves to a non-null family and schedules a retry",
    (errorCode) => {
      const run = { errorCode, resultJson: null };

      expect(readHeartbeatRunErrorFamily(run)).not.toBeNull();
      expect(readTransientRecoveryContractFromRun(run)).not.toBeNull();
      expect(
        shouldScheduleAutomaticRunRetry({ ...run, contextSnapshot: null }),
      ).toBe(true);
    },
  );

  // Guards the inverse: the fix must not turn every unmapped code into a
  // retryable one. An unrelated hard failure stays terminal.
  it("leaves an unrelated non-recoverable code unmapped", () => {
    expect(
      readHeartbeatRunErrorFamily({ errorCode: "adapter_failed", resultJson: null }),
    ).toBeNull();
    expect(
      readTransientRecoveryContractFromRun({ errorCode: "adapter_failed", resultJson: null }),
    ).toBeNull();
  });
});

// PEN-2462 — the same drift shape, one code over.
//
// `provider_throttled_no_progress` and `rate_limit_exhausted` are written from
// the same two booleans in the same statement in `finalizeAgentStatus`, and
// both are tagged `errorFamily: "rate_limit_exhausted"` there. But only
// `rate_limit_exhausted` appeared in the errorCode fallback ladder in
// `readHeartbeatRunErrorFamily`, so its twin was load-bearing on a single
// field with no second line of defence.
//
// Not a live bug: because the two fields are co-written, no row exists today
// with the code and without the tag, and the tag is consulted first. This is a
// backstop for a row written by a future path that sets the code alone, or one
// whose `resultJson` is dropped downstream. The tests below are written with
// `resultJson: null` precisely because that is the only state that
// discriminates — with the tag present, both codes already pass.
describe("PEN-2462: provider_throttled_no_progress resolves from errorCode alone", () => {
  it("maps to the rate_limit_exhausted family with no persisted errorFamily", () => {
    expect(
      readHeartbeatRunErrorFamily({
        errorCode: "provider_throttled_no_progress",
        resultJson: null,
      }),
    ).toBe("rate_limit_exhausted");
  });

  // The family is what selects the retry curve, so the fallback is only worth
  // anything if it carries through to a contract and a scheduled retry.
  it("yields a rate-limit recovery contract and schedules a retry", () => {
    const run = { errorCode: "provider_throttled_no_progress", resultJson: null };

    expect(readTransientRecoveryContractFromRun(run)?.errorFamily).toBe(
      "rate_limit_exhausted",
    );
    expect(
      shouldScheduleAutomaticRunRetry({ ...run, contextSnapshot: null }),
    ).toBe(true);
  });

  // The asymmetry this closes: both codes are interchangeable at the point of
  // write, so they must be interchangeable at the point of read.
  it("resolves identically to its twin", () => {
    expect(
      readHeartbeatRunErrorFamily({
        errorCode: "provider_throttled_no_progress",
        resultJson: null,
      }),
    ).toBe(
      readHeartbeatRunErrorFamily({
        errorCode: "rate_limit_exhausted",
        resultJson: null,
      }),
    );
  });

  // A persisted tag still wins; this arm is a fallback, not an override.
  it("still prefers a persisted errorFamily", () => {
    expect(
      readHeartbeatRunErrorFamily({
        errorCode: "provider_throttled_no_progress",
        resultJson: { errorFamily: "transient_upstream" },
      }),
    ).toBe("transient_upstream");
  });
});

// BLO-35668 — the same drift as BLO-28924 above, one engine over.
//
// `skill_materialization_pending` (BLO-32055, #1669) replaced `adapter_failed` at
// the claude-k8s emit site. The PR argued retryability was "preserved exactly"
// because the new code joined TRANSIENT_INFRA_CONTINUATION_ERROR_CODES, and
// recovery-classifiers.test.ts asserts that parity — in the issue CONTINUATION
// sweep. That sweep is issue-scoped. A pr_review run is not an issue run, so
// `shouldScheduleAutomaticRunRetry` is its ONLY retry path, and there
// `adapter_failed` is admitted by a literal that the rename did not update.
//
// Net effect measured 2026-10-01 over 18h of Ally runs: 13 failures, 0 retries,
// against 24 `transient_failure_retry` runs for its sibling codes in the same
// window. The PR under-specified its own claim and the test followed it, so the
// parity below is asserted in BOTH engines deliberately — classification in one
// is not enrolment in the other.
describe("BLO-35668: skill_materialization_pending retries wherever adapter_failed does", () => {
  const prReview = { reviewKind: "pr_review" };

  it("schedules a retry for a pr_review run", () => {
    expect(
      shouldScheduleAutomaticRunRetry({
        errorCode: "skill_materialization_pending",
        resultJson: null,
        contextSnapshot: prReview,
      }),
    ).toBe(true);
  });

  // The actual invariant the #1669 comment asserts. Written as a comparison
  // rather than a literal `true` so it keeps holding if `adapter_failed`'s own
  // gating is ever narrowed — the two must move together or not at all.
  // Issue context is deliberately absent: BLO-44931 below diverges there.
  it.each([
    ["pr_review context", prReview],
    ["neither", {}],
  ] as const)("matches adapter_failed exactly (%s)", (_label, contextSnapshot) => {
    expect(
      shouldScheduleAutomaticRunRetry({
        errorCode: "skill_materialization_pending",
        resultJson: null,
        contextSnapshot,
      }),
    ).toBe(
      shouldScheduleAutomaticRunRetry({
        errorCode: "adapter_failed",
        resultJson: null,
        contextSnapshot,
      }),
    );
  });

  // Negative control. `skill_not_found` is the non-catalog-backed half of the
  // same adapter ternary and is a permanent configuration fault; if the fix above
  // had been written as "any skill_* code retries", this is what it would break.
  it("does not extend to the permanent skill_not_found", () => {
    expect(
      shouldScheduleAutomaticRunRetry({
        errorCode: "skill_not_found",
        resultJson: null,
        contextSnapshot: prReview,
      }),
    ).toBe(false);
  });

  // The THIRD enrolment site of the same rename, raised by Ally as an Important
  // finding on #2159. This one is routing, not retry: ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES
  // decides owner-vs-manager for a `stranded_assigned_issue`, and the routing
  // union's other arm (`isInfraClassStrandedFailure`) is scoped to
  // `k8s_job_deleted_externally`, git transport, and `claude_truncated` +
  // pod-removal wording — a ClaudeSkillSourceUnavailableError matches none. So
  // the miss handed an assignee's issue UP the manager ladder for a
  // materialization race they had no part in: the BLO-20933 hazard that set
  // exists to prevent.
  //
  // By comparison rather than a literal `true`, for the same reason as above: if
  // `adapter_failed` is ever removed from that set, this code should follow it
  // out rather than fail.
  //
  // NOT folded into one set shared with the retry gate (Ally's suggestion 2).
  // The two are different populations, not one drifted list:
  // `shouldScheduleAutomaticRunRetry` also admits `session_unavailable` and
  // `process_lost`, and neither belongs in the routing set — BLO-27463's scope
  // note above it deliberately keeps routing and the attempt budget separate,
  // and merging them would widen routing onto codes it argued out. The invariant
  // that actually holds is the narrower one asserted here and above: these two
  // codes name ONE fault at ONE emit site, so they move together.
  it("is routed infra-class wherever adapter_failed is", () => {
    expect(ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES.has("skill_materialization_pending")).toBe(
      ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES.has("adapter_failed"),
    );
  });

  // Both consumers on purpose: the productivity review drops what this predicate accepts.
  it("treats exit_137 as infra-class, like the job_failed it relabels (BLO-68255)", () => {
    expect(ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES.has("exit_137")).toBe(true);
    expect(isInfraClassErrorCodeRun({ errorCode: "exit_137" })).toBe(true);
  });

  it("routes k8s_job_identity_unacknowledged infra-class (BLO-65517)", () => {
    expect(ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES.has("k8s_job_identity_unacknowledged")).toBe(true);
  });

  it.each([
    "k8s_prompt_secret_create_failed",
    "k8s_env_secret_create_failed",
    "k8s_mcp_config_secret_create_failed",
    "k8s_shared_docs_secret_create_failed",
    "k8s_prompt_bundle_secret_create_failed",
    "k8s_pod_log_unlink_pending",
  ])("routes %s infra-class (BLO-65793)", (code) => {
    expect(ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES.has(code)).toBe(true);
  });

  it("routes oom_killed infra-class, like the job_failed it relabels (BLO-68235)", () => {
    expect(ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES.has("oom_killed")).toBe(true);
  });

  // Ambiguous by code alone; see the note in the set before changing this.
  it("does not route the catch-all k8s_job_create_failed infra-class (BLO-65793)", () => {
    expect(ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES.has("k8s_job_create_failed")).toBe(false);
  });
});

// BLO-44931 — the non-PR sibling. The issue continuation sweep re-dispatches to
// the issue's ASSIGNEE, so a wake for any other agent (here a mention on a row it
// does not own) had no retry path in either engine: measured on run 4b505e43,
// 2026-10-11, a blocking CEO decision lost for ~2h. The code is raised before the
// CLI is spawned, so issue runs may retry it without an invocation proof — which
// is exactly what `adapter_failed` lacks, hence the deliberate divergence.
describe("BLO-44931: skill_materialization_pending retries a non-PR issue wake", () => {
  const mentionWake = {
    issueId: "issue-owned-by-someone-else",
    taskKey: "issue-owned-by-someone-else",
    wakeReason: "issue_comment_mentioned",
    wakeCommentId: "comment-a",
  };

  it("schedules a retry for a mention wake with no invocation proof", () => {
    expect(
      shouldScheduleAutomaticRunRetry({
        errorCode: "skill_materialization_pending",
        resultJson: null,
        contextSnapshot: mentionWake,
      }),
    ).toBe(true);
  });

  // Controls: the siblings on the same arm stay PR-scoped (no pre-spawn
  // guarantee), and a run with no issue and no PR context stays terminal.
  it.each(["adapter_failed", "process_lost"])("leaves %s terminal on an issue wake", (errorCode) => {
    expect(
      shouldScheduleAutomaticRunRetry({ errorCode, resultJson: null, contextSnapshot: mentionWake }),
    ).toBe(false);
  });

  it("stays terminal with neither issue nor PR context", () => {
    expect(
      shouldScheduleAutomaticRunRetry({
        errorCode: "skill_materialization_pending",
        resultJson: null,
        contextSnapshot: { wakeReason: "heartbeat_timer" },
      }),
    ).toBe(false);
  });
});

// The same enrolment gap as the skill_materialization_pending block above, in
// the arm just before it in shouldScheduleAutomaticRunRetry.
// `JOB_FAILED_EQUIVALENT_ERROR_CODES` gated on `isIssueRun` alone while every
// sibling arm before it admits a pr_review run (the capacity-refusal arm
// directly above reads `isIssueRun || isPrReviewRetryContext`), so a pr_review
// run was terminal on a failed external-lifecycle Job however safe the retry
// provably was.
//
// Measured in production 2026-10-09, after the fix for the arm above had
// deployed, over 13.9h of Ally runs (531 pr_review runs / 391 PRs). The control
// is WITHIN the error code rather than across sibling codes: two `job_failed`
// runs, identical `BackoffLimitExceeded`, the issue run retried and the
// pr_review run did not — leaving Blockcast/multicast#938 with zero reviews on
// both surfaces and its review gate reading the fail-open "no comment attests
// to reviewing this head". Every other transient class in that window retried
// 100%, so the zero was enrolment, not a fleet outage.
describe("BLO-35668: job_failed retries a pr_review run once invocation is disproved", () => {
  const proved = { externalLifecycleRecovery: { adapterInvocationStarted: false } };
  const prReview = { reviewKind: "pr_review" };
  const issue = { issueId: "issue-a" };

  // Iterates the exported set rather than a hand-copied list, so a member added
  // later is covered here without anyone remembering to add it.
  it.each([...JOB_FAILED_EQUIVALENT_ERROR_CODES])(
    "%s on a pr_review run matches the issue run it is gated beside",
    (errorCode) => {
      const issueVerdict = shouldScheduleAutomaticRunRetry({
        errorCode,
        resultJson: proved,
        contextSnapshot: issue,
      });
      // Anchored, not just relative: a symmetric narrowing (`return false`, or a
      // conjunct false for both run kinds) would keep the parity below green.
      expect(issueVerdict).toBe(true);
      expect(
        shouldScheduleAutomaticRunRetry({ errorCode, resultJson: proved, contextSnapshot: prReview }),
      ).toBe(issueVerdict);
    },
  );

  // The point of the arm. Widening the run-kind scope must not widen this, so
  // it is asserted on BOTH run kinds and every member: an unproved invocation
  // may have performed non-idempotent external work and stays terminal.
  const unproved = [
    ["null", null],
    ["{}", {}],
    ["empty recovery", { externalLifecycleRecovery: {} }],
    ["invocation started", { externalLifecycleRecovery: { adapterInvocationStarted: true } }],
  ] as const;
  const runKinds = [
    ["pr_review", prReview],
    ["issue", issue],
  ] as const;
  it.each(
    [...JOB_FAILED_EQUIVALENT_ERROR_CODES].flatMap((errorCode) =>
      runKinds.flatMap(([kind, contextSnapshot]) =>
        unproved.map(([shape, resultJson]) => [errorCode, kind, shape, contextSnapshot, resultJson] as const),
      ),
    ),
  )("%s stays terminal on %s when resultJson is %s", (errorCode, _kind, _shape, contextSnapshot, resultJson) => {
    expect(shouldScheduleAutomaticRunRetry({ errorCode, resultJson, contextSnapshot })).toBe(false);
  });
});

// BLO-45251: a pr_review Job the provider refused with a 429 is booked
// `job_failed` with a server-parsed reset instant and no `errorFamily`
// (PEN-3129). Its adapter had started, so the invocation proof above can never
// admit it. Measured 2026-10-12 on Ally: run fd6dce90 and two siblings were
// never retried. The retry is admitted only on the reconciler's
// review-absent-at-head probe.
describe("BLO-45251: a pr_review 429 park retries once no review exists at head", () => {
  const resetAt = "2026-10-12T19:48:32.000Z";
  const fd6dce90 = (recovery: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
    providerCapacityResetAt: resetAt,
    providerCapacityResetProvenance: {
      source: "server_parse_provider_capacity_horizon",
      errorFamily: "rate_limit_exhausted",
      observedStatusCode: 429,
    },
    externalLifecycleRecovery: {
      reason: "job_failed",
      jobReason: "BackoffLimitExceeded",
      adapterInvocationStarted: true,
      providerRefusalStatusCode: 429,
      providerRefusalHorizon: "usable",
      reviewEvidenceFound: false,
      ...recovery,
    },
    ...extra,
  });
  const prReview = { reviewKind: "pr_review" };

  it("retries the fd6dce90 shape, floored at the parsed reset instant", () => {
    const run = { errorCode: "job_failed", resultJson: fd6dce90(), contextSnapshot: prReview };
    expect(shouldScheduleAutomaticRunRetry(run)).toBe(true);
    expect(readPrReviewProviderCapacityRefusalRetryNotBefore(run)?.toISOString()).toBe(resetAt);
  });

  it.each([
    ["a review exists at head", fd6dce90({ reviewEvidenceFound: true }), prReview],
    ["the probe was unproven", fd6dce90({ reviewEvidenceFound: undefined }), prReview],
    ["no 429 evidence (f02576ba)", fd6dce90({ providerRefusalStatusCode: undefined }), prReview],
    ["a non-429 refusal", fd6dce90({ providerRefusalStatusCode: 529 }), prReview],
    ["no parsed reset instant", fd6dce90({}, { providerCapacityResetAt: undefined }), prReview],
    ["adapter-forged provenance", fd6dce90({}, { providerCapacityResetProvenance: { source: "adapter" } }), prReview],
    ["an issue run", fd6dce90(), { issueId: "issue-a" }],
  ])("stays terminal when %s", (_label, resultJson, contextSnapshot) => {
    const run = { errorCode: "job_failed", resultJson, contextSnapshot };
    expect(shouldScheduleAutomaticRunRetry(run)).toBe(false);
    expect(readPrReviewProviderCapacityRefusalRetryNotBefore(run)).toBeNull();
  });

  // BLO-58923: the issue-continuation park reads the same server-written
  // reset without the pr_review legs, and nothing else.
  it("reads the server-recorded reset for an issue run", () => {
    const run = { errorCode: "job_failed", resultJson: fd6dce90({ reviewEvidenceFound: undefined }) };
    expect(readServerJobFailedProviderCapacityNotBefore(run)?.toISOString()).toBe(resetAt);
  });

  it.each([
    ["no 429 evidence", "job_failed", fd6dce90({ providerRefusalStatusCode: undefined })],
    ["a non-429 refusal", "job_failed", fd6dce90({ providerRefusalStatusCode: 529 })],
    ["no parsed reset instant", "job_failed", fd6dce90({}, { providerCapacityResetAt: undefined })],
    ["adapter-forged provenance", "job_failed", fd6dce90({}, { providerCapacityResetProvenance: { source: "adapter" } })],
    ["another error code", "adapter_failed", fd6dce90()],
  ])("reads no server reset when %s", (_label, errorCode, resultJson) => {
    expect(readServerJobFailedProviderCapacityNotBefore({ errorCode, resultJson })).toBeNull();
  });
});


// PEN-5424 — `run_log_unwritable` is the same shape of rename as BLO-35668's:
// one new code REPLACING `adapter_failed` at one emit site (`executeRun`, when
// the run log cannot be opened). That post-mortem's lesson is that the enrolment
// sites a test cannot reach are the ones a rename drifts at, so the two reachable
// ones are pinned here, by COMPARISON against `adapter_failed` rather than a
// literal `true` — if that code is ever removed from a set, this one should
// follow it out rather than fail.
describe("PEN-5424: run_log_unwritable is enrolled where adapter_failed is", () => {
  // The site Ally raised as Important, and the one with teeth: the breaker
  // counter is RESET by any code that is not counted, so a rename that stops
  // short here does not merely fail to enrol — it disarms the control. A
  // run-log permission fault does not heal on its own and the run is not
  // retried, so without this every timer tick spawns another doomed run.
  it("counts toward the crashloop circuit breaker", () => {
    expect(countsTowardAdapterFailedCircuitBreaker("run_log_unwritable")).toBe(
      countsTowardAdapterFailedCircuitBreaker("adapter_failed"),
    );
  });

  // Replaces `adapter_failed` on a repeat fault, so it must not reset the breaker.
  it("counts a standing gateway allocation fault toward the breaker", () => {
    expect(countsTowardAdapterFailedCircuitBreaker("allocation_missing_standing")).toBe(true);
  });

  it("does not count an unrelated terminal code toward the breaker", () => {
    // The negative control: without it the assertion above passes vacuously the
    // day the predicate is widened to return true for everything.
    expect(countsTowardAdapterFailedCircuitBreaker("succeeded")).toBe(false);
    expect(countsTowardAdapterFailedCircuitBreaker("job_failed")).toBe(false);
    expect(countsTowardAdapterFailedCircuitBreaker(null)).toBe(false);
    expect(countsTowardAdapterFailedCircuitBreaker(undefined)).toBe(false);
  });

  // The routing site. Without membership, an issue stranded by an unwritable
  // run-log root is billed to the assignee and sent UP the manager ladder for a
  // storage fault they had no part in — the BLO-20933 hazard the set exists for,
  // and the exact failure BLO-35668 recorded for the previous rename.
  it("is routed infra-class wherever adapter_failed is", () => {
    expect(ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES.has("run_log_unwritable")).toBe(
      ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES.has("adapter_failed"),
    );
  });

  // The deliberate NON-enrolment, asserted so the divergence is a decision on
  // the record rather than a second drift. Retrying re-attempts an identical
  // mkdir against an identical root: the attempts buy nothing and the run ends
  // in the same place later. Infra-class ROUTING and RETRYABILITY are separate
  // questions, and this code answers them differently on purpose.
  it("is not retried, unlike adapter_failed", () => {
    expect(
      shouldScheduleAutomaticRunRetry({
        errorCode: "run_log_unwritable",
        resultJson: null,
        contextSnapshot: { reviewKind: "pr_review" },
      }),
    ).toBe(false);
  });
});
