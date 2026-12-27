import { describe, expect, it } from "vitest";
import { classifyIssueGraphLiveness as classifyIssueGraphLivenessCompat } from "../services/issue-liveness.js";
import { decideRunLivenessContinuation as decideRunLivenessContinuationCompat } from "../services/run-continuations.js";
import {
  DETERMINISTIC_SKILL_FAILURE_ERROR_CODE,
  RECOVERY_KEY_PREFIXES,
  RECOVERY_ORIGIN_KINDS,
  RECOVERY_REASON_KINDS,
  ZERO_TOKEN_STARTUP_FAILURE_ERROR_CODES,
  buildIssueGraphLivenessIncidentKey,
  buildIssueGraphLivenessLeafKey,
  buildRunLivenessContinuationIdempotencyKey,
  classifyIssueGraphLiveness,
  decideRunLivenessContinuation,
  isLegacySessionUnavailableAdapterMismatch,
  isStrandedIssueRecoveryOriginKind,
  isZeroTokenStartupFailureRun,
  isZeroTokenSessionResetRetryRun,
  parseIssueGraphLivenessIncidentKey,
  runUsageHasNoModelTokens,
} from "../services/recovery/index.js";
import {
  classifyContinuationFailure,
  isContinuationAttemptRetryReason,
} from "../services/recovery/service.js";

const companyId = "company-1";
const agentId = "agent-1";
const managerId = "manager-1";
const issueId = "issue-1";
const blockerId = "blocker-1";
const runId = "run-1";

describe("recovery classifier boundary", () => {
  it("keeps issue graph liveness classifier parity with the compatibility export", () => {
    const input = {
      issues: [
        {
          id: issueId,
          companyId,
          identifier: "PAP-2073",
          title: "Centralize recovery classifiers",
          status: "blocked",
          assigneeAgentId: agentId,
          assigneeUserId: null,
          createdByAgentId: null,
          createdByUserId: null,
          executionState: null,
        },
        {
          id: blockerId,
          companyId,
          identifier: "PAP-2074",
          title: "Move recovery side effects",
          status: "todo",
          assigneeAgentId: null,
          assigneeUserId: null,
          createdByAgentId: null,
          createdByUserId: null,
          executionState: null,
        },
      ],
      relations: [{ companyId, blockerIssueId: blockerId, blockedIssueId: issueId }],
      agents: [
        {
          id: agentId,
          companyId,
          name: "Coder",
          role: "engineer",
          status: "idle",
          reportsTo: managerId,
        },
        {
          id: managerId,
          companyId,
          name: "CTO",
          role: "cto",
          status: "idle",
          reportsTo: null,
        },
      ],
    };

    expect(classifyIssueGraphLiveness(input)).toEqual(classifyIssueGraphLivenessCompat(input));
  });

  // Ally flagged the original version of this test as non-discriminating, and
  // that was correct: with errorCode "skill_not_found",
  // isLegacySessionUnavailableAdapterFailure hard-requires "adapter_failed", so
  // the explicit early return in isZeroTokenStartupFailureRun is unreachable and
  // deleting it changes nothing. The exclusion holds in production by *set
  // non-membership*, so that is what this asserts — it fails loudly if anyone
  // adds the code to the set.
  it("excludes a missing skill from the zero-token startup family by set non-membership", () => {
    expect(ZERO_TOKEN_STARTUP_FAILURE_ERROR_CODES.has(DETERMINISTIC_SKILL_FAILURE_ERROR_CODE)).toBe(false);
    expect(isZeroTokenStartupFailureRun({
      status: "failed",
      errorCode: DETERMINISTIC_SKILL_FAILURE_ERROR_CODE,
      usageJson: { inputTokens: 0, outputTokens: 0 },
    })).toBe(false);
  });

  // The early return is kept as a backstop for exactly the case the assertion
  // above forbids. This is the only test in which it is load-bearing: with the
  // code temporarily in the set, removing the guard flips this to true.
  it("keeps excluding a missing skill even if it joins the zero-token set", () => {
    ZERO_TOKEN_STARTUP_FAILURE_ERROR_CODES.add(DETERMINISTIC_SKILL_FAILURE_ERROR_CODE);
    try {
      expect(isZeroTokenStartupFailureRun({
        status: "failed",
        errorCode: DETERMINISTIC_SKILL_FAILURE_ERROR_CODE,
        usageJson: { inputTokens: 0, outputTokens: 0 },
      })).toBe(false);
    } finally {
      ZERO_TOKEN_STARTUP_FAILURE_ERROR_CODES.delete(DETERMINISTIC_SKILL_FAILURE_ERROR_CODE);
    }
    // Restored, so the production invariant above still holds for other tests.
    expect(ZERO_TOKEN_STARTUP_FAILURE_ERROR_CODES.has(DETERMINISTIC_SKILL_FAILURE_ERROR_CODE)).toBe(false);
  });

  // BLO-29842: cache writes moved out of `inputTokens` into their own column.
  // A run that wrote a large prompt to cache and died before emitting output
  // reports input=0/output=0 with creation>0 — before this predicate counted
  // cache creation, that read as "never reached the model" and fed
  // poisoned-session detection, so a real model turn could pull session
  // rotation forward. The negative assertion is the point: it fails if anyone
  // narrows the predicate back to input+output.
  it("does not call a cache-write-only run zero-token", () => {
    expect(runUsageHasNoModelTokens({
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 24_000,
    })).toBe(false);
    expect(isZeroTokenStartupFailureRun({
      status: "failed",
      errorCode: "context_overflow",
      usageJson: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 24_000 },
    })).toBe(false);
  });

  // Serving a turn from cache is still a model turn, so a read-only run is not
  // "never executed" either. Keeps this predicate in agreement with the
  // heartbeat's zeroTokenUsage/isZeroTokenCompletedRun, which test all four.
  it("does not call a cache-read-only run zero-token", () => {
    expect(runUsageHasNoModelTokens({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 45_000 })).toBe(false);
  });

  it("reads cache creation under snake_case and raw spellings", () => {
    expect(runUsageHasNoModelTokens({ input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 9 })).toBe(false);
    // usage_json carries only the raw* twins when normalizedUsage was null.
    expect(runUsageHasNoModelTokens({ rawCacheCreationInputTokens: 9 })).toBe(false);
  });

  it("still reports a genuinely tokenless run as zero-token", () => {
    expect(runUsageHasNoModelTokens({
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
    })).toBe(true);
    expect(runUsageHasNoModelTokens(null)).toBe(true);
    expect(isZeroTokenStartupFailureRun({
      status: "failed",
      errorCode: "context_overflow",
      usageJson: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0 },
    })).toBe(true);
  });

  it("routes a missing skill to blocked escalation instead of retry", () => {
    expect(classifyContinuationFailure({
      status: "failed",
      errorCode: "skill_not_found",
      error: 'Skill "verification-before-completion" not found',
      resultJson: null,
    } as never)).toMatchObject({
      kind: "non_retryable",
      maxAttempts: 0,
      errorCode: "skill_not_found",
    });
  });

  it.each([
    ["this run may already have a Job (see the run log)", "non_retryable"],
    ["An earlier Job create in this run may have landed, so x on relaunch is not retried", "non_retryable"],
    ["Failed to create Kubernetes Job: HTTP-Code: 503", "default"],
  ])("classifies a k8s_job_create_failed continuation reading %s as %s", (error, kind) => {
    expect(classifyContinuationFailure({
      status: "failed",
      errorCode: "k8s_job_create_failed",
      error,
      resultJson: null,
    } as never).kind).toBe(kind);
  });

  // BLO-32055. A run killed while a declared skill's `__runtime__` tree was
  // mid-refresh is the OPPOSITE of a missing-skill config fault: the sweep
  // completes on its own (measured live at 43m36s), so the next attempt succeeds.
  // This pair is the whole point of giving it a separate code — the two must not
  // converge on one classification.
  it("keeps a mid-materialization skill fault retryable, unlike a missing skill", () => {
    const materializationPending = classifyContinuationFailure({
      status: "failed",
      errorCode: "skill_materialization_pending",
      error: 'Skill "garrytan/gstack/investigate" source is incomplete',
      resultJson: null,
    } as never);
    expect(materializationPending).toMatchObject({
      kind: "transient_infra",
      errorCode: "skill_materialization_pending",
    });
    expect(materializationPending.maxAttempts).toBeGreaterThan(0);

    // It replaced `adapter_failed`, which is already transient_infra, so naming
    // the fault must preserve retryability exactly rather than widen it.
    expect(materializationPending.maxAttempts).toBe(
      classifyContinuationFailure({
        status: "failed",
        errorCode: "adapter_failed",
        error: "ENOENT: no such file or directory",
        resultJson: null,
      } as never).maxAttempts,
    );
  });

  // The AC's second half. Stated precisely, because the intuitive reading is
  // backwards and acting on it would undo this whole change: like the
  // `adapter_failed` it replaces, this code is ABSENT from
  // ZERO_TOKEN_STARTUP_FAILURE_ERROR_CODES, so `isZeroTokenStartupFailureRun`
  // stays false and the run is NOT escalated as a structural startup wedge — it
  // takes ordinary transient recovery instead. That set marks wedges the sweep
  // escalates straight to `blocked` (service.ts, the `isZeroTokenStartupFailureRun`
  // branch), and a self-healing materialization race is the opposite of one.
  // It is separately not the DETERMINISTIC_SKILL_FAILURE_ERROR_CODE, so nothing
  // else excludes it either — but that non-membership does NOT imply zero-token
  // eligibility; the two tests are independent.
  it("is not treated as a structural zero-token wedge", () => {
    expect("skill_materialization_pending").not.toBe(DETERMINISTIC_SKILL_FAILURE_ERROR_CODE);
    expect(ZERO_TOKEN_STARTUP_FAILURE_ERROR_CODES.has("skill_materialization_pending")).toBe(false);
    // Parity with the code being replaced is the actual invariant: neither is a
    // zero-token startup failure, so this change moves nothing.
    expect(ZERO_TOKEN_STARTUP_FAILURE_ERROR_CODES.has("adapter_failed")).toBe(false);
    expect(isZeroTokenStartupFailureRun({
      status: "failed",
      errorCode: "skill_materialization_pending",
      usageJson: { inputTokens: 0, outputTokens: 0 },
    })).toBe(false);
  });

  it("treats a scheduled monitor as an explicit review action path", () => {
    const findings = classifyIssueGraphLiveness({
      now: "2026-04-30T18:00:00.000Z",
      issues: [
        {
          id: issueId,
          companyId,
          identifier: "PAP-2945",
          title: "Wait for external review",
          status: "in_review",
          assigneeAgentId: agentId,
          assigneeUserId: null,
          createdByAgentId: null,
          createdByUserId: null,
          executionState: null,
          monitorNextCheckAt: "2026-04-30T19:00:00.000Z",
        },
      ],
      relations: [],
      agents: [
        {
          id: agentId,
          companyId,
          name: "Coder",
          role: "engineer",
          status: "idle",
          reportsTo: managerId,
        },
      ],
    });

    expect(findings).toEqual([]);
  });

  it("does not treat overdue or exhausted monitors as explicit waiting paths", () => {
    const baseIssue = {
      id: issueId,
      companyId,
      identifier: "PAP-2945",
      title: "Wait for external review",
      status: "in_review",
      assigneeAgentId: agentId,
      assigneeUserId: null,
      createdByAgentId: null,
      createdByUserId: null,
    };
    const agents = [
      {
        id: agentId,
        companyId,
        name: "Coder",
        role: "engineer",
        status: "idle",
        reportsTo: managerId,
      },
    ];

    const overdue = classifyIssueGraphLiveness({
      now: "2026-04-30T20:00:00.000Z",
      issues: [
        {
          ...baseIssue,
          executionState: null,
          monitorNextCheckAt: "2026-04-30T19:00:00.000Z",
        },
      ],
      relations: [],
      agents,
    });

    const exhausted = classifyIssueGraphLiveness({
      now: "2026-04-30T18:00:00.000Z",
      issues: [
        {
          ...baseIssue,
          executionPolicy: {
            monitor: {
              nextCheckAt: "2026-04-30T19:00:00.000Z",
              maxAttempts: 1,
            },
          },
          executionState: null,
          monitorNextCheckAt: "2026-04-30T19:00:00.000Z",
          monitorAttemptCount: 1,
        },
      ],
      relations: [],
      agents,
    });

    expect(overdue[0]?.state).toBe("in_review_without_action_path");
    expect(exhausted[0]?.state).toBe("in_review_without_action_path");
  });

  describe("PEN-3198 open pull request as an in-review action path", () => {
    const inReviewIssue = {
      id: issueId,
      companyId,
      identifier: "PEN-3006",
      title: "Awaiting review on a linked PR",
      status: "in_review",
      assigneeAgentId: agentId,
      assigneeUserId: null,
      createdByAgentId: null,
      createdByUserId: null,
      executionState: null,
    };
    const agents = [
      {
        id: agentId,
        companyId,
        name: "Coder",
        role: "engineer",
        status: "idle",
        reportsTo: managerId,
      },
    ];

    // Control. Without this the next test could pass against a row that was never
    // escalating in the first place, which would make the suppression untested.
    it("escalates an in-review row with no open pull request recorded", () => {
      const findings = classifyIssueGraphLiveness({
        issues: [inReviewIssue],
        relations: [],
        agents,
      });

      expect(findings[0]?.state).toBe("in_review_without_action_path");
    });

    it("treats a recent open pull request on the row as the action path", () => {
      const findings = classifyIssueGraphLiveness({
        issues: [inReviewIssue],
        relations: [],
        agents,
        openPullRequestAttendance: [
          { companyId, issueId, status: "ready_for_review" },
        ],
      });

      expect(findings).toEqual([]);
    });

    // The attendance list is indexed by `(companyId, issueId)`. A PR on a DIFFERENT row
    // must not silence this one -- a leak here would suppress the invariant graph-wide
    // off a single open PR, which is the failure mode that would be hardest to notice
    // precisely because it makes the alarm stop.
    it("does not let a pull request on another issue silence this row", () => {
      const findings = classifyIssueGraphLiveness({
        issues: [inReviewIssue],
        relations: [],
        agents,
        openPullRequestAttendance: [
          { companyId, issueId: "some-other-issue", status: "ready_for_review" },
        ],
      });

      expect(findings[0]?.state).toBe("in_review_without_action_path");
    });

    it("does not let a pull request in another company silence this row", () => {
      const findings = classifyIssueGraphLiveness({
        issues: [inReviewIssue],
        relations: [],
        agents,
        openPullRequestAttendance: [
          { companyId: "company-2", issueId, status: "ready_for_review" },
        ],
      });

      expect(findings[0]?.state).toBe("in_review_without_action_path");
    });

    // The staleness bound lives in the caller's SQL, not here -- this classifier is pure
    // and receives only rows that already passed `openPullRequestWakePathConditions`. An
    // empty list is therefore how an EXPIRED PR arrives, and it must escalate: that is
    // the bounded half of the ruling on PEN-3198, and the reason bare openness was
    // rejected.
    it("escalates when the attendance list is empty because the grace has expired", () => {
      const findings = classifyIssueGraphLiveness({
        issues: [inReviewIssue],
        relations: [],
        agents,
        openPullRequestAttendance: [],
      });

      expect(findings[0]?.state).toBe("in_review_without_action_path");
    });
  });

  it("keeps run liveness continuation decision parity with the compatibility export", () => {
    const input = {
      run: {
        id: runId,
        companyId,
        agentId,
        continuationAttempt: 0,
      } as never,
      issue: {
        id: issueId,
        companyId,
        identifier: "PAP-2073",
        title: "Centralize recovery classifiers",
        status: "in_progress",
        assigneeAgentId: agentId,
        executionState: null,
        projectId: null,
      } as never,
      agent: {
        id: agentId,
        companyId,
        status: "idle",
      } as never,
      livenessState: "plan_only" as const,
      livenessReason: "Planned without acting",
      nextAction: "Take the first concrete action.",
      budgetBlocked: false,
      idempotentWakeExists: false,
    };

    expect(decideRunLivenessContinuation(input)).toEqual(decideRunLivenessContinuationCompat(input));
  });

  it("keeps recovery origin and idempotency keys stable", () => {
    expect(RECOVERY_ORIGIN_KINDS).toMatchObject({
      issueGraphLivenessEscalation: "harness_liveness_escalation",
      strandedIssueRecovery: "stranded_issue_recovery",
      staleActiveRunEvaluation: "stale_active_run_evaluation",
    });
    expect(RECOVERY_REASON_KINDS.runLivenessContinuation).toBe("run_liveness_continuation");
    expect(RECOVERY_KEY_PREFIXES.issueGraphLivenessIncident).toBe("harness_liveness");
    expect(RECOVERY_KEY_PREFIXES.issueGraphLivenessLeaf).toBe("harness_liveness_leaf");

    const incidentKey = buildIssueGraphLivenessIncidentKey({
      companyId,
      issueId,
      state: "blocked_by_unassigned_issue",
      blockerIssueId: blockerId,
    });
    expect(incidentKey).toBe(
      "harness_liveness:company-1:issue-1:blocked_by_unassigned_issue:blocker-1",
    );
    expect(parseIssueGraphLivenessIncidentKey(incidentKey)).toEqual({
      companyId,
      issueId,
      state: "blocked_by_unassigned_issue",
      leafIssueId: blockerId,
    });
    expect(buildIssueGraphLivenessLeafKey({
      companyId,
      state: "blocked_by_unassigned_issue",
      leafIssueId: blockerId,
    })).toBe("harness_liveness_leaf:company-1:blocked_by_unassigned_issue:blocker-1");
    expect(buildRunLivenessContinuationIdempotencyKey({
      issueId,
      sourceRunId: runId,
      livenessState: "plan_only",
      nextAttempt: 1,
    })).toBe("run_liveness_continuation:issue-1:run-1:plan_only:1");
  });

  it("classifies stranded recovery origins as recovery-owned work", () => {
    expect(isStrandedIssueRecoveryOriginKind("stranded_issue_recovery")).toBe(true);
    expect(isStrandedIssueRecoveryOriginKind("harness_liveness_escalation")).toBe(false);
    expect(isStrandedIssueRecoveryOriginKind("manual")).toBe(false);
    expect(isStrandedIssueRecoveryOriginKind(null)).toBe(false);
  });
});

describe("zero-token startup-failure classifier (BLO-5681)", () => {
  it("flags terminal zero-token pre-model startup failures (camelCase usage)", () => {
    expect(
      isZeroTokenStartupFailureRun({
        status: "failed",
        errorCode: "context_overflow",
        usageJson: { inputTokens: 0, outputTokens: 0 },
      }),
    ).toBe(true);
  });

  it("flags zero-token failures with snake_case usage keys", () => {
    expect(
      isZeroTokenStartupFailureRun({
        status: "failed",
        errorCode: "context_overflow",
        usageJson: { input_tokens: 0, output_tokens: 0 },
      }),
    ).toBe(true);
  });

  it("treats an absent usage blob as zero work", () => {
    expect(isZeroTokenStartupFailureRun({ status: "failed", errorCode: "context_overflow" })).toBe(true);
    expect(
      isZeroTokenStartupFailureRun({ status: "failed", errorCode: "context_overflow", usageJson: null }),
    ).toBe(true);
  });

  it("flags every member of the pre-model startup-failure family across terminal statuses", () => {
    expect(isZeroTokenStartupFailureRun({ status: "failed", errorCode: "context_length_exceeded" })).toBe(true);
    expect(isZeroTokenStartupFailureRun({ status: "failed", errorCode: "session_unavailable" })).toBe(true);
    expect(isZeroTokenStartupFailureRun({ status: "timed_out", errorCode: "startup_error_pre_model" })).toBe(true);
    expect(isZeroTokenStartupFailureRun({ status: "cancelled", errorCode: "context_overflow" })).toBe(true);
  });

  it("recognizes legacy generic failures carrying the production session-unavailable message", () => {
    expect(
      isZeroTokenStartupFailureRun({
        adapterType: "opencode_k8s",
        status: "failed",
        errorCode: "adapter_failed",
        error: "Session unavailable",
      }),
    ).toBe(true);
    expect(
      isZeroTokenStartupFailureRun({
        adapterType: "opencode_k8s",
        status: "failed",
        errorCode: "adapter_failed",
        error: "Provider unavailable",
      }),
    ).toBe(false);
    expect(
      isZeroTokenStartupFailureRun({
        adapterType: "claude_k8s",
        status: "failed",
        errorCode: "adapter_failed",
        error: "Session unavailable",
      }),
    ).toBe(false);
  });

  it("detects legacy session-unavailable failures whose recorded adapter no longer matches the current agent", () => {
    expect(
      isLegacySessionUnavailableAdapterMismatch({
        run: {
          adapterType: "claude_k8s",
          status: "failed",
          errorCode: "adapter_failed",
          error: "Session unavailable",
        },
        currentAdapterType: "opencode_k8s",
      }),
    ).toBe(true);
    expect(
      isLegacySessionUnavailableAdapterMismatch({
        run: {
          adapterType: "opencode_k8s",
          status: "failed",
          errorCode: "adapter_failed",
          error: "Session unavailable",
        },
        currentAdapterType: "opencode_k8s",
      }),
    ).toBe(false);
    expect(
      isLegacySessionUnavailableAdapterMismatch({
        run: {
          adapterType: "claude_k8s",
          status: "failed",
          errorCode: "adapter_failed",
          error: "Provider unavailable",
        },
        currentAdapterType: "opencode_k8s",
      }),
    ).toBe(false);
  });

  it("trims surrounding whitespace on the error code", () => {
    expect(isZeroTokenStartupFailureRun({ status: "failed", errorCode: "  context_overflow  " })).toBe(true);
  });

  it("does NOT flag a run that actually burned tokens", () => {
    expect(
      isZeroTokenStartupFailureRun({
        status: "failed",
        errorCode: "context_overflow",
        usageJson: { inputTokens: 5000, outputTokens: 0 },
      }),
    ).toBe(false);
    expect(
      isZeroTokenStartupFailureRun({
        status: "failed",
        errorCode: "context_overflow",
        usageJson: { input_tokens: 0, output_tokens: 12 },
      }),
    ).toBe(false);
  });

  it("does NOT flag transient failure codes (recovery wrapper still applies)", () => {
    for (const errorCode of ["rate_limit_exhausted", "mcp_timeout", "adapter_failed", "process_lost"]) {
      expect(isZeroTokenStartupFailureRun({ status: "failed", errorCode, usageJson: { inputTokens: 0, outputTokens: 0 } })).toBe(false);
    }
  });

  it("does NOT flag non-terminal-unsuccessful or empty runs", () => {
    expect(isZeroTokenStartupFailureRun({ status: "succeeded", errorCode: "context_overflow" })).toBe(false);
    expect(isZeroTokenStartupFailureRun({ status: "running", errorCode: "context_overflow" })).toBe(false);
    expect(isZeroTokenStartupFailureRun({ status: "failed", errorCode: null })).toBe(false);
    expect(isZeroTokenStartupFailureRun(null)).toBe(false);
    expect(isZeroTokenStartupFailureRun(undefined)).toBe(false);
  });
});

describe("zero-token session-reset retry marker (BLO-10889 / BLO-10866 WS2)", () => {
  it("flags a run dispatched with the reset-and-retry retryReason", () => {
    expect(
      isZeroTokenSessionResetRetryRun({
        contextSnapshot: { retryReason: "zero_token_session_reset" },
      }),
    ).toBe(true);
  });

  it("does not flag a run with a different or missing retryReason", () => {
    expect(
      isZeroTokenSessionResetRetryRun({ contextSnapshot: { retryReason: "assignment_recovery" } }),
    ).toBe(false);
    expect(isZeroTokenSessionResetRetryRun({ contextSnapshot: {} })).toBe(false);
    expect(isZeroTokenSessionResetRetryRun({ contextSnapshot: null })).toBe(false);
    expect(isZeroTokenSessionResetRetryRun(null)).toBe(false);
    expect(isZeroTokenSessionResetRetryRun(undefined)).toBe(false);
  });
});
describe("classifyContinuationFailure — process_lost reclassify (BLO-16182)", () => {
  it("classifies process_lost as retryable transient-infra (3 attempts + 60s backoff), not default", () => {
    const c = classifyContinuationFailure({ errorCode: "process_lost" } as never);
    expect(c.kind).toBe("transient_infra");
    expect(c.maxAttempts).toBe(3);
    expect(c.baseBackoffMs).toBe(60_000);
  });

  it("keeps the pre-existing transient-infra codes classified as transient", () => {
    for (const code of ["adapter_failed", "timeout", "codex_transient_upstream", "claude_transient_upstream"]) {
      expect(classifyContinuationFailure({ errorCode: code } as never).kind).toBe("transient_infra");
    }
  });

  it("still classifies an unknown code as default (1 attempt, no backoff)", () => {
    const c = classifyContinuationFailure({ errorCode: "some_unknown_code" } as never);
    expect(c.kind).toBe("default");
    expect(c.maxAttempts).toBe(1);
    expect(c.baseBackoffMs).toBe(0);
  });

  it("still classifies a genuinely non-retryable code as non_retryable", () => {
    expect(classifyContinuationFailure({ errorCode: "budget_exhausted" } as never).kind).toBe("non_retryable");
  });
});

describe("isContinuationAttemptRetryReason — combined process_lost attempt cap (BLO-16182)", () => {
  // process_lost has two automatic retry engines: the continuation sweep
  // (retryReason 'issue_continuation_needed') and the in-reaper
  // enqueueProcessLossRetry (retryReason 'process_lost'). Once process_lost is
  // reclassified as transient_infra (3 attempts), both engines' retries must
  // count toward the SAME bounded budget — otherwise the sweep would grant a
  // fresh 3 attempts on top of the reaper's retry, tripling re-dispatch during
  // an infra storm.
  it("counts continuation-sweep retries toward any matched error code's budget", () => {
    expect(isContinuationAttemptRetryReason("issue_continuation_needed", "process_lost")).toBe(true);
    expect(isContinuationAttemptRetryReason("issue_continuation_needed", "adapter_failed")).toBe(true);
    expect(isContinuationAttemptRetryReason("issue_continuation_needed", null)).toBe(true);
  });

  it("counts in-reaper process_lost retries toward the process_lost budget", () => {
    expect(isContinuationAttemptRetryReason("process_lost", "process_lost")).toBe(true);
  });

  it("does NOT let a process_lost-reason retry shorten a different error code's separate budget", () => {
    expect(isContinuationAttemptRetryReason("process_lost", "adapter_failed")).toBe(false);
    expect(isContinuationAttemptRetryReason("process_lost", null)).toBe(false);
  });

  it("does not count first-generation or unrelated retry reasons", () => {
    expect(isContinuationAttemptRetryReason(null, "process_lost")).toBe(false);
    expect(isContinuationAttemptRetryReason("assignment_recovery", "process_lost")).toBe(false);
    expect(isContinuationAttemptRetryReason("zero_token_session_reset", "process_lost")).toBe(false);
  });
});

/**
 * BLO-33225. The recovery backstop tick cost a fixed ~2.1-2.8 s synchronous event-loop
 * stall on the worker, load-independent and only 2.2 s under the 5 s readiness timeout
 * (BLO-31945). `reconcileIssueGraphLiveness` runs `classifyIssueGraphLiveness` twice per
 * tick over EVERY visible issue, and a CPU profile at 40k issues attributed the stall to
 * two per-candidate call sites in here: `isInvokableAgent` re-walking the org chain (and
 * re-materializing the whole agent list) on every owner candidate, and
 * `hasExplicitWaitingPath` linear-scanning five waiting-path arrays per issue.
 *
 * These assert ATTRIBUTION, not a wall-clock total — following #1715's precedent, and for
 * the same reason: a duration assertion is flaky on shared CI runners and would not name
 * which call site regressed. The shape asserted is "work per pass is a function of the
 * agent/path input size, NOT of the issue count", so quadrupling the graph must not move
 * the counters at all. On the pre-fix code both counters scale with the issue count.
 */
describe("issue graph liveness classifier does per-pass work, not per-candidate work", () => {
  const perfCompany = "company-perf";

  /**
   * Counts reads of `props` only. For agents that is deliberately narrow: `id`,
   * `companyId` and `reportsTo` are read by the per-finding owner-candidate assembly,
   * which legitimately scales with findings, so counting them would measure the wrong
   * thing. `status` is read by `getAgentWorkEligibility` — the org-chain walk this
   * memoizes — and by nothing else on the hot path, so it isolates exactly the
   * regression. Measured on the pre-fix code: `status` reads went 900 -> 3600 across
   * these two graphs; post-fix they are 18 -> 18.
   */
  function countingProxy<T extends object>(
    target: T,
    counter: { reads: number },
    props: readonly (string | symbol)[] | null = null,
  ): T {
    return new Proxy(target, {
      get(obj, prop, receiver) {
        if (!props || props.includes(prop)) counter.reads += 1;
        return Reflect.get(obj, prop, receiver);
      },
    });
  }

  /** A graph of `issueCount` blocked issues, each behind its own unassigned blocker. */
  function buildGraph(issueCount: number) {
    const agentCounter = { reads: 0 };
    const pathCounter = { reads: 0 };

    const issues = [];
    const relations = [];
    for (let i = 0; i < issueCount; i++) {
      issues.push({
        id: `perf-blocked-${i}`,
        companyId: perfCompany,
        identifier: `PERF-${i}`,
        title: `blocked ${i}`,
        status: "blocked",
        assigneeAgentId: "perf-agent-0",
        assigneeUserId: null,
        createdByAgentId: "perf-agent-0",
        createdByUserId: null,
        executionState: null,
      });
      issues.push({
        id: `perf-blocker-${i}`,
        companyId: perfCompany,
        identifier: `PERF-B${i}`,
        title: `blocker ${i}`,
        status: "todo",
        assigneeAgentId: null,
        assigneeUserId: null,
        createdByAgentId: "perf-agent-0",
        createdByUserId: null,
        executionState: null,
      });
      relations.push({
        companyId: perfCompany,
        blockerIssueId: `perf-blocker-${i}`,
        blockedIssueId: `perf-blocked-${i}`,
      });
    }

    // Fixed-size regardless of `issueCount`: these are the inputs the per-pass cost is
    // allowed to scale with.
    const agents = [0, 1, 2, 3].map((i) => countingProxy({
      id: `perf-agent-${i}`,
      companyId: perfCompany,
      name: `agent ${i}`,
      role: i === 0 ? "cto" : "engineer",
      status: "idle",
      reportsTo: i === 0 ? null : "perf-agent-0",
    }, agentCounter, ["status"]));

    const openRecoveryIssues = [0, 1, 2, 3, 4].map((i) => ({
      companyId: perfCompany,
      // Deliberately satisfies nothing in the graph, so the classifier must read every
      // entry rather than short-circuiting on an early hit.
      issueId: `perf-unrelated-${i}`,
      status: "todo",
    }));

    return {
      agentCounter,
      pathCounter,
      input: {
        issues,
        relations,
        agents,
        openRecoveryIssues: countingProxy(openRecoveryIssues, pathCounter),
      },
    };
  }

  function measure(issueCount: number) {
    const graph = buildGraph(issueCount);
    graph.agentCounter.reads = 0;
    graph.pathCounter.reads = 0;
    const findings = classifyIssueGraphLiveness(graph.input as never);
    return {
      findings: findings.length,
      agentReads: graph.agentCounter.reads,
      pathReads: graph.pathCounter.reads,
    };
  }

  it("reads the agent set and the waiting-path set a fixed number of times per pass", () => {
    const small = measure(25);
    const large = measure(100);

    // Control: the larger graph really does produce more findings, so the pass is doing
    // strictly more classification work. Without this the counters below could be equal
    // because nothing was classified at all.
    expect(small.findings).toBe(25);
    expect(large.findings).toBe(100);

    // 4x the issues and 4x the findings, byte-identical cost on both hot inputs.
    expect(large.agentReads).toBe(small.agentReads);
    expect(large.pathReads).toBe(small.pathReads);
  });
});
