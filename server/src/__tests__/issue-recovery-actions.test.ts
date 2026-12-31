import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  activityLog,
  approvals,
  companies,
  createDb,
  heartbeatRuns,
  issueApprovals,
  issueComments,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issueWorkProducts,
  issues,
  routines,
  routineRuns,
} from "@paperclipai/db";
import {
  ISSUE_STATUSES,
  RESTORED_EXECUTION_EVIDENCE_LAG_MS,
  RESTORED_EXECUTION_WATERMARK_MIN_ADVANCE_MS,
  renewedIssueMonitorMaxAttempts,
  type IssueStatus,
} from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { truncateCompanyScopedTestState } from "./helpers/truncate-company-scoped-test-state.js";
import { errorHandler } from "../middleware/index.js";
import { logger } from "../middleware/logger.js";
import { issueRoutes } from "../routes/issues.js";
import { approvalService } from "../services/approvals.js";
import { buildPaperclipWakePayload } from "../services/heartbeat.js";
import { computeIssueMonitorGateFingerprint } from "../services/issue-execution-policy.js";
import {
  RECOVERY_HANDOFF_COMMENT_GRANT_TTL_MS,
  RESTORED_EXECUTION_DISCHARGE_NOTE_PREFIX,
  issueRecoveryActionService,
  recoveryHandoffGrantIsWithinTtl,
} from "../services/issue-recovery-actions.js";
import { issueService } from "../services/issues.js";
import { recoveryObservabilityService } from "../services/recovery-observability.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import { BACKSTOP_CANDIDATES_SKIPPED_METRIC, renderMetrics } from "../services/metrics.js";
import { buildPullRequestWorkProductFields } from "../services/pull-request-work-products.js";
import { loadConfig } from "../config.js";
import {
  RECOVERY_SWEEP_COVERED_ISSUE_STATUSES,
  STRANDED_ASSIGNED_ISSUE_STATUSES,
  STRANDED_RECOVERY_WAKE_BACKSTOP_FOLD_ONLY_STATUSES,
  STRANDED_RECOVERY_WAKE_BACKSTOP_ISSUE_STATUSES,
  backstopSweepCompletionPath,
  isInfraClassStrandedFailure,
  recoveryService,
  strandedRecoveryWakeAttemptsExhausted,
  summarizeStrandedRecoveryHandBackPass,
} from "../services/recovery/service.js";
import { postRoutineDispatchFailureHeartbeat } from "../services/recovery/routine-scheduler-heartbeat.js";
import { workspaceValidationRecoveryCause } from "../services/recovery/workspace-validation-probe.js";

// BLO-19160: seam for the adoption-interleaving regression test. The stranded
// sweep reads its candidates as one bulk snapshot and only reaches the
// checkout-handover branch several awaits later, so an adoption committing in
// that window used to be followed with the snapshot's stale lock ids.
// `isAutomaticRecoverySuppressedByPauseHold` is the last await before
// `getLatestIssueRun`, which makes it the precise seam for "commit an adoption
// between the snapshot load and the handover branch". The mock delegates to the
// real implementation and the hook is null unless a test arms it, so every other
// test in this file is unaffected.
const pauseHoldSeam = vi.hoisted(() => ({
  onNextCheck: null as null | (() => Promise<void>),
}));
vi.mock("../services/recovery/pause-hold-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/recovery/pause-hold-guard.js")>();
  return {
    ...actual,
    isAutomaticRecoverySuppressedByPauseHold: async (
      ...args: Parameters<typeof actual.isAutomaticRecoverySuppressedByPauseHold>
    ) => {
      const hook = pauseHoldSeam.onNextCheck;
      pauseHoldSeam.onNextCheck = null;
      if (hook) await hook();
      return actual.isAutomaticRecoverySuppressedByPauseHold(...args);
    },
  };
});

describe("backstop sweep completion path", () => {
  it.each([
    ["page_drained", false],
    ["cursor_wrap", true],
  ] as const)("reports %s completion", (expected, cursorWasReset) => {
    expect(backstopSweepCompletionPath({
      useCursor: true,
      cursorBeforeQuery: "cursor-1",
      cursorWasReset,
      candidateLimitSkipped: 0,
    })).toBe(expected);
  });

  it("does not report an incomplete page or a non-cursor query as completion", () => {
    expect(backstopSweepCompletionPath({
      useCursor: true,
      cursorBeforeQuery: "cursor-1",
      cursorWasReset: false,
      candidateLimitSkipped: 1,
    })).toBeNull();
    expect(backstopSweepCompletionPath({
      useCursor: false,
      cursorBeforeQuery: null,
      cursorWasReset: false,
      candidateLimitSkipped: 0,
    })).toBeNull();
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const defaultRecoveryActionMaxAttempts = loadConfig().recoveryActionMaxAttempts;
const defaultRecoveryActionTimeoutMs = loadConfig().recoveryActionTimeoutMs;

/**
 * BLO-18996 (review follow-up): lets one test make `releaseWakeAttempt` fail.
 *
 * `recoveryService` builds its own `issueRecoveryActionService(db)` internally, so there is
 * no dependency seam to inject through. The mock below wraps the real factory and routes
 * `releaseWakeAttempt` through this hook; while the hook is null it is a pure pass-through,
 * so every other test in this file sees the unmodified service.
 */
let releaseWakeAttemptFailures: number | null = null;
vi.mock("../services/issue-recovery-actions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/issue-recovery-actions.js")>();
  return {
    ...actual,
    issueRecoveryActionService: (...args: Parameters<typeof actual.issueRecoveryActionService>) => {
      const svc = actual.issueRecoveryActionService(...args);
      return {
        ...svc,
        releaseWakeAttempt: async (input: Parameters<typeof svc.releaseWakeAttempt>[0]) => {
          if (releaseWakeAttemptFailures !== null && releaseWakeAttemptFailures > 0) {
            releaseWakeAttemptFailures -= 1;
            throw new Error("transient refund failure");
          }
          return svc.releaseWakeAttempt(input);
        },
      };
    },
  };
});

function makeRecoveryActionRow(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-05-09T19:30:00.000Z");
  return {
    id: randomUUID(),
    companyId: "company-1",
    sourceIssueId: "source-1",
    recoveryIssueId: null,
    kind: "missing_disposition",
    status: "active",
    ownerType: "agent",
    ownerAgentId: "agent-1",
    ownerUserId: null,
    previousOwnerAgentId: null,
    returnOwnerAgentId: null,
    cause: "successful_run_missing_issue_disposition",
    fingerprint: "missing-disposition:fingerprint",
    evidence: {},
    nextAction: "Choose a valid issue disposition.",
    wakePolicy: null,
    monitorPolicy: null,
    attemptCount: 1,
    nonDeliverySweepCount: 0,
    maxAttempts: null,
    timeoutAt: null,
    retiringBound: null,
    lastAttemptAt: now,
    outcome: null,
    resolutionNote: null,
    resolvedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("issueRecoveryActionService", () => {
  it("does not reactivate an action resolved between the active read and update", async () => {
    const existingRow = makeRecoveryActionRow({ id: "existing-action", attemptCount: 1 });
    const createdRow = makeRecoveryActionRow({ id: "new-action", attemptCount: 1 });
    const selectResults = [[existingRow], []];

    const makeSelectQuery = (rows: unknown[]) => ({
      from() {
        return this;
      },
      where() {
        return this;
      },
      orderBy() {
        return this;
      },
      limit() {
        return Promise.resolve(rows);
      },
    });

    const fakeDb = {
      select: vi.fn(() => makeSelectQuery(selectResults.shift() ?? [])),
      update: vi.fn(() => ({
        set: vi.fn(() => ({
          where: vi.fn(() => ({
            returning: vi.fn(async () => []),
          })),
        })),
      })),
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          returning: vi.fn(async () => [createdRow]),
        })),
      })),
    };

    const result = await issueRecoveryActionService(fakeDb as never).upsertSourceScoped({
      companyId: "company-1",
      sourceIssueId: "source-1",
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: "agent-1",
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:fingerprint",
      nextAction: "Choose a valid issue disposition.",
    });

    expect(result).toMatchObject({ id: "new-action", status: "active" });
    expect(fakeDb.update).toHaveBeenCalledTimes(1);
    expect(fakeDb.insert).toHaveBeenCalledTimes(1);
  });

  it("preserves a bounded wake horizon across ownerless upsert flaps", async () => {
    const originalHorizon = new Date("2026-05-09T23:30:00.000Z");
    const freshHorizon = new Date("2026-05-10T05:30:00.000Z");
    let row = makeRecoveryActionRow({
      id: "existing-action",
      maxAttempts: 5,
      timeoutAt: originalHorizon,
      attemptCount: 2,
      evidence: { latestRunId: "run-1" },
    });
    const updates: Record<string, unknown>[] = [];

    const makeSelectQuery = () => ({
      from() {
        return this;
      },
      where() {
        return this;
      },
      orderBy() {
        return this;
      },
      limit() {
        return Promise.resolve(row ? [row] : []);
      },
    });

    const fakeDb = {
      select: vi.fn(() => makeSelectQuery()),
      update: vi.fn(() => ({
        set: vi.fn((patch: Record<string, unknown>) => ({
          where: vi.fn(() => ({
            returning: vi.fn(async () => {
              updates.push(patch);
              row = { ...row, ...patch };
              return [row];
            }),
          })),
        })),
      })),
      insert: vi.fn(),
    };
    const svc = issueRecoveryActionService(fakeDb as never);

    const ownerless = await svc.upsertSourceScoped({
      companyId: "company-1",
      sourceIssueId: "source-1",
      kind: "stranded_assigned_issue",
      ownerType: "board",
      ownerAgentId: null,
      cause: "stranded_assigned_issue",
      fingerprint: "source-scoped:fingerprint:ownerless",
      evidence: { latestRunId: "run-2" },
      nextAction: "Wait for a recovery owner.",
      maxAttempts: null,
      timeoutAt: null,
    });

    expect(ownerless).toMatchObject({ ownerAgentId: null, maxAttempts: null });
    expect(new Date(ownerless.timeoutAt as unknown as string).getTime()).toBe(originalHorizon.getTime());
    expect(ownerless.evidence).toMatchObject({
      latestRunId: "run-2",
      sourceScopedWakeHorizonAt: originalHorizon.toISOString(),
    });

    const rebound = await svc.upsertSourceScoped({
      companyId: "company-1",
      sourceIssueId: "source-1",
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: "agent-1",
      cause: "stranded_assigned_issue",
      fingerprint: "source-scoped:fingerprint:bounded",
      evidence: { latestRunId: "run-3" },
      nextAction: "Wake the recovery owner.",
      maxAttempts: 5,
      timeoutAt: freshHorizon,
    });

    expect(rebound).toMatchObject({ ownerAgentId: "agent-1", maxAttempts: 5 });
    expect(new Date(rebound.timeoutAt as unknown as string).getTime()).toBe(originalHorizon.getTime());
    expect(rebound.evidence).toMatchObject({
      latestRunId: "run-3",
      sourceScopedWakeHorizonAt: originalHorizon.toISOString(),
    });
    expect(updates.at(-1)).toMatchObject({ timeoutAt: originalHorizon });
  });

  // BLO-40297 (review). The derived arm retires a legacy `maxAttempts: null` row as
  // `timeout_horizon` and announces "Paperclip has stopped waking anyone for it". If that row
  // later takes a waking cause, the upsert gives it `maxAttempts` and a FRESH horizon — at
  // which point `strandedRecoveryWakeAttemptsExhausted` returns false again and the owner IS
  // woken, on a row still marked retired. The notice is then false and
  // `resolveStrandedEscalationStatus` leaves the issue dispatchable mid-wake. The write that
  // makes the predicate false must therefore also lift the retirement.
  it("lifts a derived timeout_horizon retirement when the row takes its first real horizon", async () => {
    const freshHorizon = new Date("2026-06-01T00:00:00.000Z");
    // The derived-arm shape exactly: retired without ever persisting a horizon, so no
    // `sourceScopedWakeHorizonAt` evidence key and a null `maxAttempts`.
    let row = makeRecoveryActionRow({
      id: "derived-retired-action",
      status: "escalated",
      retiringBound: "timeout_horizon",
      // Pinned, not inherited from the helper default: the whole point of this fixture is
      // the UNCHANGED-owner path. If this ever drifts from the `ownerAgentId` in the upsert
      // below, `isNewOwnerSequence` goes true, resets `attemptCount` for a different reason,
      // and the test passes via the branch it is not trying to cover.
      ownerAgentId: "agent-1",
      // Above the input `maxAttempts` of 5. A legacy row climbs its counter un-refunded
      // while `maxAttempts` is null, so the real cohort arrives here well over any budget
      // it is about to be given. With the counter left at the helper default of 1 this
      // fixture cannot observe the lift returning an exhausted row to `active`.
      attemptCount: 9,
      maxAttempts: null,
      timeoutAt: null,
      evidence: { latestRunId: "run-1" },
    });
    const makeSelectQuery = () => ({
      from() { return this; },
      where() { return this; },
      orderBy() { return this; },
      limit() { return Promise.resolve(row ? [row] : []); },
    });
    const fakeDb = {
      select: vi.fn(() => makeSelectQuery()),
      update: vi.fn(() => ({
        set: vi.fn((patch: Record<string, unknown>) => ({
          where: vi.fn(() => ({
            returning: vi.fn(async () => {
              row = { ...row, ...patch };
              return [row];
            }),
          })),
        })),
      })),
      insert: vi.fn(),
    };

    const rebound = await issueRecoveryActionService(fakeDb as never).upsertSourceScoped({
      companyId: "company-1",
      sourceIssueId: "source-1",
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: "agent-1",
      cause: "stranded_assigned_issue",
      fingerprint: "source-scoped:fingerprint:rebound",
      evidence: { latestRunId: "run-2" },
      nextAction: "Wake the recovery owner.",
      maxAttempts: 5,
      timeoutAt: freshHorizon,
    });

    // Honestly bounded-and-active: the row now has a budget and a live horizon, so it must
    // not also claim to be retired. `escalateExpiredWakeHorizons`'s PERSISTED arm re-retires
    // it when `freshHorizon` burns, so this is not a way back into the unbounded loop.
    expect(rebound).toMatchObject({
      status: "active",
      retiringBound: null,
      maxAttempts: 5,
    });
    expect(new Date(rebound.timeoutAt as unknown as string).getTime()).toBe(freshHorizon.getTime());
    // The load-bearing half: un-retiring a row that is still over budget is WORSE than
    // leaving it retired. `resolveStrandedEscalationStatus` derives
    // `isWakeExhaustedEscalation` from `status === "escalated"`, so an `active` row counts as
    // a live owner and holds the source issue `blocked` — while this predicate says no wake
    // can fire. Lifting must therefore also refund the count spent under no budget.
    expect(rebound.attemptCount).toBe(1);
    expect(
      strandedRecoveryWakeAttemptsExhausted(rebound, new Date("2026-05-31T00:00:00.000Z")),
    ).toBe(false);
  });

  // Negative control for the lift above: BLO-24662's "owner churn must not restore a burned
  // horizon" is unchanged. A row that actually HAS a persisted horizon carries a non-null
  // `carriedWakeHorizonAt`, so `isNewlyBoundedSequence` is false and nothing is lifted. If
  // this test ever goes green on `active`, the lift has widened past the derived arm.
  it("keeps a persisted timeout_horizon retirement sticky across an owner change", async () => {
    const burnedHorizon = new Date("2026-05-01T00:00:00.000Z");
    let row = makeRecoveryActionRow({
      id: "persisted-retired-action",
      status: "escalated",
      retiringBound: "timeout_horizon",
      ownerAgentId: "agent-1",
      maxAttempts: 5,
      timeoutAt: burnedHorizon,
      evidence: { latestRunId: "run-1" },
    });
    const makeSelectQuery = () => ({
      from() { return this; },
      where() { return this; },
      orderBy() { return this; },
      limit() { return Promise.resolve(row ? [row] : []); },
    });
    const fakeDb = {
      select: vi.fn(() => makeSelectQuery()),
      update: vi.fn(() => ({
        set: vi.fn((patch: Record<string, unknown>) => ({
          where: vi.fn(() => ({
            returning: vi.fn(async () => {
              row = { ...row, ...patch };
              return [row];
            }),
          })),
        })),
      })),
      insert: vi.fn(),
    };

    const swept = await issueRecoveryActionService(fakeDb as never).upsertSourceScoped({
      companyId: "company-1",
      sourceIssueId: "source-1",
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: "agent-2",
      cause: "stranded_assigned_issue",
      fingerprint: "source-scoped:fingerprint:sticky",
      evidence: { latestRunId: "run-2" },
      nextAction: "Wake the recovery owner.",
      maxAttempts: 5,
      timeoutAt: new Date("2026-06-01T00:00:00.000Z"),
    });

    expect(swept).toMatchObject({ status: "escalated", retiringBound: "timeout_horizon" });
    expect(new Date(swept.timeoutAt as unknown as string).getTime()).toBe(burnedHorizon.getTime());
  });

  // Second negative control, for the `retiringBound === "timeout_horizon"` clause rather than
  // for `isNewlyBoundedSequence`. Becoming newly bounded is not on its own a reason to lift
  // SOME OTHER bound: an `attempt_budget` retirement is lifted by an owner CHANGE and by
  // nothing else (BLO-19124), because the budget belongs to the owner that spent it. A legacy
  // row can reach `maxAttempts: null` with no evidence key while retired on the budget (the
  // bounded -> ownerless -> bounded flap in the ROLLOUT NOTE), which is exactly where a lift
  // keyed only on `isNewlyBoundedSequence` would hand an unchanged owner a budget it never
  // earned back.
  it("does not lift an attempt_budget retirement just because the row becomes newly bounded", async () => {
    let row = makeRecoveryActionRow({
      id: "budget-retired-action",
      status: "escalated",
      retiringBound: "attempt_budget",
      ownerAgentId: "agent-1",
      maxAttempts: null,
      timeoutAt: null,
      evidence: { latestRunId: "run-1" },
    });
    const makeSelectQuery = () => ({
      from() { return this; },
      where() { return this; },
      orderBy() { return this; },
      limit() { return Promise.resolve(row ? [row] : []); },
    });
    const fakeDb = {
      select: vi.fn(() => makeSelectQuery()),
      update: vi.fn(() => ({
        set: vi.fn((patch: Record<string, unknown>) => ({
          where: vi.fn(() => ({
            returning: vi.fn(async () => {
              row = { ...row, ...patch };
              return [row];
            }),
          })),
        })),
      })),
      insert: vi.fn(),
    };

    const swept = await issueRecoveryActionService(fakeDb as never).upsertSourceScoped({
      companyId: "company-1",
      sourceIssueId: "source-1",
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      // SAME owner, so `liftsAttemptBudgetRetirement` does not fire either.
      ownerAgentId: "agent-1",
      cause: "stranded_assigned_issue",
      fingerprint: "source-scoped:fingerprint:budget",
      evidence: { latestRunId: "run-2" },
      nextAction: "Wake the recovery owner.",
      maxAttempts: 5,
      timeoutAt: new Date("2026-06-01T00:00:00.000Z"),
    });

    expect(swept).toMatchObject({ status: "escalated", retiringBound: "attempt_budget" });
  });

  // BLO-20263. The handoff comment grant's TTL is measured from this anchor, so if
  // ordinary sweep churn refreshed it the grant would never expire — which is the
  // failure mode the ticket exists to close, not a cosmetic detail.
  it("re-anchors the handoff grant on a real transfer but not on sweep churn", async () => {
    const staleAnchor = new Date("2026-05-01T00:00:00.000Z");
    let row = makeRecoveryActionRow({
      id: "existing-action",
      previousOwnerAgentId: "agent-previous",
      ownerAgentId: "agent-owner",
      evidence: { latestRunId: "run-1", recoveryHandoffGrantAnchorAt: staleAnchor.toISOString() },
    });
    const updates: Record<string, unknown>[] = [];
    const makeSelectQuery = () => ({
      from() {
        return this;
      },
      where() {
        return this;
      },
      orderBy() {
        return this;
      },
      limit() {
        return Promise.resolve(row ? [row] : []);
      },
    });
    const fakeDb = {
      select: vi.fn(() => makeSelectQuery()),
      update: vi.fn(() => ({
        set: vi.fn((patch: Record<string, unknown>) => ({
          where: vi.fn(() => ({
            returning: vi.fn(async () => {
              updates.push(patch);
              row = { ...row, ...patch };
              return [row];
            }),
          })),
        })),
      })),
      insert: vi.fn(),
    };
    const svc = issueRecoveryActionService(fakeDb as never);
    const sweep = (previousOwnerAgentId: string | null) => svc.upsertSourceScoped({
      companyId: "company-1",
      sourceIssueId: "source-1",
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: "agent-owner",
      previousOwnerAgentId,
      cause: "stranded_assigned_issue",
      fingerprint: `source-scoped:fingerprint:${randomUUID()}`,
      evidence: { latestRunId: "run-2" },
      nextAction: "Hand the diagnosis to the recovery owner.",
    });

    // A re-sweep naming the SAME previous owner is not a new transfer. The anchor
    // must survive it even though `evidence` is otherwise replaced wholesale and
    // `lastAttemptAt` is pushed forward on this very write.
    const resweep = await sweep("agent-previous");
    expect(resweep.evidence).toMatchObject({
      latestRunId: "run-2",
      recoveryHandoffGrantAnchorAt: staleAnchor.toISOString(),
    });
    expect(updates.at(-1)?.lastAttemptAt).toBeInstanceOf(Date);

    // An omitted previous owner carries the existing one forward, so it is also
    // not a transfer and must not re-anchor.
    const carried = await sweep(null);
    expect(carried.evidence).toMatchObject({
      recoveryHandoffGrantAnchorAt: staleAnchor.toISOString(),
    });

    // A production recovery re-sweep sees the issue assigned to the recovery owner
    // from the previous pass. That input must not make the owner the new grant
    // subject or refresh the TTL anchor.
    const recoveryOwnerChurn = await sweep("agent-owner");
    expect(recoveryOwnerChurn).toMatchObject({ previousOwnerAgentId: "agent-previous" });
    expect(recoveryOwnerChurn.evidence).toMatchObject({
      recoveryHandoffGrantAnchorAt: staleAnchor.toISOString(),
    });

    // Handing the issue away from a DIFFERENT agent is a real transfer: that agent
    // is owed a fresh channel, so the anchor moves to now.
    const transferred = await sweep("agent-second-previous");
    const anchor = (transferred.evidence as Record<string, unknown>).recoveryHandoffGrantAnchorAt;
    expect(typeof anchor).toBe("string");
    expect(new Date(anchor as string).getTime()).toBeGreaterThan(staleAnchor.getTime());
    expect(transferred).toMatchObject({ previousOwnerAgentId: "agent-second-previous" });
  });
});

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue recovery action tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("issue recovery actions", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-recovery-actions-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
    // Defensive: a test that arms the seam but never reaches it must not leak
    // the hook into the next test.
    pauseHoldSeam.onNextCheck = null;
    // BLO-33498: the hand-ordered DELETE list was correctly ordered (comments nine
    // statements before issues) and still failed, because ordering only helps while
    // nothing else is writing. `request(app)` resolves when the response is flushed,
    // not when the handler has settled, so a best-effort trailing write can still be
    // in flight when `afterEach` starts; landing between the child and parent delete
    // it broke `issue_comments_issue_id_issues_id_fk`. Ordering was never the bug.
    //
    // This is the shared helper, not a local TRUNCATE, and the difference is
    // load-bearing: a bare `TRUNCATE ... CASCADE` takes ACCESS EXCLUSIVE on the whole
    // cascade and deadlocks (40P01) against those same stragglers — a hand-rolled one
    // here failed 2/189 in a single run. The helper wraps it in a transaction-scoped
    // advisory lock plus transient-deadlock retry (the "v513 saga"). `environments`
    // declares no FK to `companies`, so the cascade cannot reach it and it has to be
    // named as a second root.
    // BLO-36017: `backstop_sweep_cursors` declares no FK to `companies` either, so it needs
    // naming here for the same reason as `environments`. The global-scope row
    // (`<sweep>:*`, written by any sweep called without a companyId) is shared across tests,
    // so a cursor left behind would start the next test's rotation mid-page.
    await truncateCompanyScopedTestState(db, {
      extraTruncateTables: ["environments", "backstop_sweep_cursors"],
    });
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    const managerId = randomUUID();
    const coderId = randomUUID();
    const sourceIssueId = randomUUID();
    const prefix = `RA${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Recovery Co",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      {
        id: managerId,
        companyId,
        name: "CTO",
        role: "cto",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: coderId,
        companyId,
        name: "Coder",
        role: "engineer",
        status: "idle",
        reportsTo: managerId,
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Implement backend recovery",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: coderId,
      issueNumber: 1,
      identifier: `${prefix}-1`,
    });
    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    return { companyId, managerId, coderId, sourceIssueId, prefix, sourceIssue: sourceIssue! };
  }

  async function seedPendingReviewRecovery() {
    const fixture = await seedCompany();
    const stageId = randomUUID();
    const executionState = {
      status: "pending" as const,
      currentStageId: stageId,
      currentStageIndex: 0,
      currentStageType: "review" as const,
      currentParticipant: { type: "agent" as const, agentId: fixture.managerId, userId: null },
      returnAssignee: { type: "agent" as const, agentId: fixture.coderId, userId: null },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    };
    await db.update(issues).set({
      status: "in_review",
      executionState,
    }).where(eq(issues.id, fixture.sourceIssueId));
    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, fixture.sourceIssueId))
      .then((rows) => rows[0]!);
    const latestRun = {
      id: randomUUID(),
      companyId: fixture.companyId,
      agentId: fixture.managerId,
      status: "failed",
      errorCode: "adapter_failed",
      error: "reviewer adapter failed",
      contextSnapshot: { issueId: fixture.sourceIssueId, executionStage: { stageId } },
      resultJson: null,
      usageJson: null,
      livenessState: null,
      createdAt: new Date(),
    } as const;
    return { ...fixture, stageId, issue, latestRun };
  }

  async function seedHeartbeatRun(input: {
    companyId: string;
    agentId: string;
    runId: string;
    issueId?: string;
    status?: string;
  }) {
    await db.insert(heartbeatRuns).values({
      id: input.runId,
      companyId: input.companyId,
      agentId: input.agentId,
      invocationSource: "manual",
      status: input.status ?? "running",
      startedAt: new Date("2026-05-13T18:00:00.000Z"),
      contextSnapshot: input.issueId ? { issueId: input.issueId } : undefined,
    });
  }

  function createApp(
    actor: any = { type: "board", source: "local_implicit" },
    opts: Parameters<typeof issueRoutes>[2] = {},
  ) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, opts));
    app.use(errorHandler);
    return app;
  }

  it("upserts one active source-scoped action per issue and keeps company scoping explicit", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);

    const first = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint: "recovery:fingerprint",
      evidence: { latestRunId: "run-1" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" },
    });
    const second = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint: "recovery:fingerprint",
      evidence: { latestRunId: "run-2" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" },
    });

    expect(second.id).toBe(first.id);
    expect(second.attemptCount).toBe(2);
    expect(second.evidence).toMatchObject({ latestRunId: "run-2" });
    expect(await svc.getActiveForIssue(companyId, sourceIssueId)).toMatchObject({ id: first.id });
    expect(await svc.getActiveForIssue(randomUUID(), sourceIssueId)).toBeNull();
  });

  it("does not refund a stale wake reservation after ownership or attempt changes", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const action = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint: "stale-refund:fingerprint",
      nextAction: "Restore a live execution path.",
      maxAttempts: 5,
    });

    // A replacement owner can start a fresh sequence at the same count. The old
    // failed wake must not debit that replacement sequence.
    await db
      .update(issueRecoveryActions)
      .set({ ownerAgentId: coderId, attemptCount: 1 })
      .where(eq(issueRecoveryActions.id, action.id));
    await svc.releaseWakeAttempt({
      companyId,
      actionId: action.id,
      expectedOwnerAgentId: managerId,
      expectedAttemptCount: action.attemptCount,
    });

    let [current] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(current).toMatchObject({ ownerAgentId: coderId, attemptCount: 1 });

    // The owner can also remain the same while a newer reservation advances
    // the counter. Its refund must not decrement the newer reservation.
    await db
      .update(issueRecoveryActions)
      .set({ ownerAgentId: managerId, attemptCount: action.attemptCount + 1 })
      .where(eq(issueRecoveryActions.id, action.id));
    await svc.releaseWakeAttempt({
      companyId,
      actionId: action.id,
      expectedOwnerAgentId: managerId,
      expectedAttemptCount: action.attemptCount,
    });

    [current] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(current).toMatchObject({ ownerAgentId: managerId, attemptCount: action.attemptCount + 1 });
  });

  it("refunds a wake reservation when owner and reserved attempt still match", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const action = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint: "matching-refund:fingerprint",
      nextAction: "Restore a live execution path.",
      maxAttempts: 5,
    });

    await svc.releaseWakeAttempt({
      companyId,
      actionId: action.id,
      expectedOwnerAgentId: managerId,
      expectedAttemptCount: action.attemptCount,
    });

    const [current] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(current).toMatchObject({ ownerAgentId: managerId, attemptCount: 0 });
  });

  it("atomically retires an exhausted reservation so the backstop cannot redeliver it", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "blocked", assigneeAgentId: managerId }).where(eq(issues.id, sourceIssueId));
    const svc = issueRecoveryActionService(db);
    const action = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint: "atomic-retire-refund:fingerprint",
      nextAction: "Wake the recovery owner.",
      maxAttempts: 5,
    });

    const retired = await svc.retireAndReleaseWakeAttempt({
      companyId,
      actionId: action.id,
      expectedOwnerAgentId: managerId,
      expectedAttemptCount: action.attemptCount,
      retiringBound: "attempt_budget",
    });
    // PEN-3989 (Ally review of #2607): the return value is the UPDATE's row match, and it is
    // the only evidence a caller has that this call did anything. See the CAS-miss test below.
    // PEN-4033: and it is the matched ROW, so the caller can describe the retirement from
    // what was written rather than from the pre-state it read beforehand.
    expect(retired).toMatchObject({
      id: action.id,
      status: "escalated",
      retiringBound: "attempt_budget",
      attemptCount: action.attemptCount - 1,
    });

    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const result = await recovery.reconcileStrandedRecoveryWakeBackstop({
      companyId,
      now: new Date("2026-08-26T00:00:00.000Z"),
      cooldownMs: 30 * 60 * 1000,
    });

    expect(result).toMatchObject({ checked: 0, exhaustedSkipped: 0, healed: 0 });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    const [current] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, action.id));
    expect(current).toMatchObject({
      status: "escalated",
      retiringBound: "attempt_budget",
      attemptCount: action.attemptCount - 1,
      nonDeliverySweepCount: 1,
    });
  });

  /**
   * PEN-3989 (Ally review of #2607): `retireAndReleaseWakeAttempt` resolves without error when
   * its reservation CAS matches NOTHING, so "the call did not throw" is not evidence of a
   * retirement. Its only caller used to read it that way and announced a retirement that had
   * not happened — a `paperclip_recovery_horizon_expired_total` increment feeding PEN-3322's
   * alert, a notice telling an operator a still-`active` row had moved to `escalated`, and a
   * dedup marker that then makes the REAL retirement's notice look like a duplicate.
   *
   * Both arms are asserted. The `true` arm alone would still pass against a function that
   * returned a hardcoded `true`, which is the shape this is guarding.
   */
  it("reports whether the retirement UPDATE matched a row", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "blocked", assigneeAgentId: managerId }).where(eq(issues.id, sourceIssueId));
    const svc = issueRecoveryActionService(db);
    const action = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint: "retire-cas:fingerprint",
      nextAction: "Wake the recovery owner.",
      maxAttempts: 5,
    });

    // The miss: another sweep re-homed the action between the reserve and this call, which is
    // what `isNewOwnerSequence` does on every ownership change.
    const missed = await svc.retireAndReleaseWakeAttempt({
      companyId,
      actionId: action.id,
      expectedOwnerAgentId: coderId,
      expectedAttemptCount: action.attemptCount,
      retiringBound: "timeout_horizon",
    });
    expect(missed).toBeNull();
    // Nothing was written — the whole point. A caller that announced here would be describing
    // a row that is still `active` with no bound.
    const [untouched] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, action.id));
    expect(untouched).toMatchObject({
      status: "active",
      retiringBound: null,
      ownerAgentId: managerId,
      attemptCount: action.attemptCount,
      nonDeliverySweepCount: 0,
    });

    // The hit, on the same row, differing only in the CAS inputs.
    const matched = await svc.retireAndReleaseWakeAttempt({
      companyId,
      actionId: action.id,
      expectedOwnerAgentId: managerId,
      expectedAttemptCount: action.attemptCount,
      retiringBound: "timeout_horizon",
    });
    expect(matched).toMatchObject({
      id: action.id,
      status: "escalated",
      retiringBound: "timeout_horizon",
      attemptCount: action.attemptCount - 1,
    });
    const [retiredRow] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, action.id));
    expect(retiredRow).toMatchObject({
      status: "escalated",
      retiringBound: "timeout_horizon",
      attemptCount: action.attemptCount - 1,
    });
  });

  /**
   * PEN-4033 (Ally review of #2703): the returned row reports what the `coalesce` and the
   * `CASE` RESOLVED TO, which is not always what the caller asked for.
   *
   * The racer is concrete, not hypothetical: `retireWakeAction` (the stranded-wake backstop)
   * writes `retiring_bound` and `status` WITHOUT touching `attemptCount`, so it can land
   * between a dispatch's pre-state read and its retire+refund UPDATE and leave the
   * reservation CAS matching anyway. The dispatch's caller used to announce from its own
   * ternary — `timeout_horizon`, because its pre-state said the budget was not reached — on a
   * row that by then carried `attempt_budget`.
   *
   * The refund still happens, which is why this cannot simply be refused: the reserve must
   * come back regardless of who won the bound.
   */
  it("returns the bound and status the row ended up carrying, not the ones it was asked for", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "blocked", assigneeAgentId: managerId }).where(eq(issues.id, sourceIssueId));
    const svc = issueRecoveryActionService(db);
    const action = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint: "retire-coalesce-racer:fingerprint",
      nextAction: "Wake the recovery owner.",
      maxAttempts: 5,
    });

    // The racer, in the shape the backstop actually writes it: bound and status only, so the
    // owner + attempt-count CAS below is untouched and still matches.
    await db
      .update(issueRecoveryActions)
      .set({ status: "escalated", retiringBound: "attempt_budget" })
      .where(eq(issueRecoveryActions.id, action.id));

    const outcome = await svc.retireAndReleaseWakeAttempt({
      companyId,
      actionId: action.id,
      expectedOwnerAgentId: managerId,
      expectedAttemptCount: action.attemptCount,
      retiringBound: "timeout_horizon",
    });

    // Matched — the CAS held — and yet the row carries the racer's bound. A caller that reads
    // the return value as a bare "did it work" cannot see the difference, which is the defect.
    expect(outcome).toMatchObject({
      status: "escalated",
      retiringBound: "attempt_budget",
      attemptCount: action.attemptCount - 1,
    });
    const [row] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, action.id));
    // `coalesce` means first writer wins PERMANENTLY, so the returned value is the durable
    // one, not a transient view of it.
    expect(row).toMatchObject({ retiringBound: "attempt_budget", attemptCount: action.attemptCount - 1 });
  });

  it.each([
    ["job_missing", "in_progress"],
    ["job_missing", "todo"],
    ["job_missing", "in_review"],
    ["k8s_pod_schedule_failed", "in_progress"],
    ["k8s_pod_schedule_failed", "todo"],
    ["k8s_pod_schedule_failed", "in_review"],
  ] as const)("does not enqueue recovery work after %s leaves an issue %s", async (errorCode, status) => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    let stageId: string | null = null;
    if (status === "in_review") {
      stageId = randomUUID();
      await db.update(issues).set({
        status,
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [{
            id: stageId,
            type: "review",
            approvalsNeeded: 1,
            participants: [{ id: randomUUID(), type: "agent", agentId: coderId, userId: null }],
          }],
        },
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: coderId, userId: null },
          returnAssignee: { type: "agent", agentId: coderId, userId: null },
          reviewRequest: null,
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      }).where(eq(issues.id, sourceIssueId));
    } else if (status === "todo") {
      await db.update(issues).set({ status }).where(eq(issues.id, sourceIssueId));
    }
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "automation",
      status: "failed",
      error: "External lifecycle Job is missing while heartbeat run is still running",
      errorCode,
      resultJson: {
        externalLifecycleRecovery: { adapterInvocationStarted: true },
      },
      contextSnapshot: {
        issueId: sourceIssueId,
        ...(stageId ? { executionStage: { stageId, stageType: "review" } } : {}),
      },
      startedAt: new Date("2026-07-26T13:45:00.000Z"),
      finishedAt: new Date("2026-07-26T13:52:00.000Z"),
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({
      continuationRequeued: 0,
      dispatchRequeued: 0,
      reviewParticipantRequeued: 0,
      escalated: 1,
    });
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
    expect(enqueueWakeup.mock.calls[0]?.[1]).toMatchObject({
      reason: "source_scoped_recovery_action",
      contextSnapshot: {
        allowDeliverableWork: false,
        recoveryIntent: "status_only",
      },
    });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({ status: "blocked" });
    const comments = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, sourceIssueId));
    expect(comments.some(({ body }) => body.includes("non-retryable failure"))).toBe(true);
  });

  it("does not escalate a stale review failure after the active stage advances", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const staleStageId = randomUUID();
    const activeStageId = randomUUID();
    const executionState = (stageId: string, participantAgentId: string) => ({
      status: "pending" as const,
      currentStageId: stageId,
      currentStageIndex: 0,
      currentStageType: "review" as const,
      currentParticipant: { type: "agent" as const, agentId: participantAgentId, userId: null },
      returnAssignee: { type: "agent" as const, agentId: coderId, userId: null },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });
    await db.update(issues).set({
      status: "in_review",
      executionState: executionState(staleStageId, managerId),
    }).where(eq(issues.id, sourceIssueId));
    const staleIssue = await db.select().from(issues).where(eq(issues.id, sourceIssueId)).then((rows) => rows[0]!);
    const staleRun = {
      id: randomUUID(),
      companyId,
      agentId: managerId,
      status: "failed",
      errorCode: "job_missing",
      error: "External lifecycle Job disappeared after adapter invocation",
      contextSnapshot: { issueId: sourceIssueId, executionStage: { stageId: staleStageId } },
      resultJson: null,
      usageJson: null,
      livenessState: null,
      createdAt: new Date(),
    } as const;

    await db.update(issues).set({
      executionState: executionState(activeStageId, coderId),
    }).where(eq(issues.id, sourceIssueId));
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const updated = await recovery.escalateStrandedAssignedIssue({
      issue: staleIssue,
      previousStatus: "in_review",
      latestRun: staleRun,
      recoveryCause: "execution_review_participant_recovery",
      recoveryOwnerAgentId: managerId,
      expectedReviewStage: {
        stageId: staleStageId,
        participantAgentId: managerId,
        executionRunId: null,
      },
    });

    expect(updated).toBeNull();
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
    const [freshIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(freshIssue).toMatchObject({
      status: "in_review",
      executionState: {
        currentStageId: activeStageId,
        currentParticipant: { type: "agent", agentId: coderId },
      },
    });
  });

  it("redelivers a review-stage recovery wake after post-commit dispatch failure", async () => {
    const { companyId, managerId, sourceIssueId, stageId, issue, latestRun } = await seedPendingReviewRecovery();
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
    enqueueWakeup.mockRejectedValueOnce(new Error("wake dispatch unavailable"));
    const recovery = recoveryService(db, { enqueueWakeup });

    await expect(recovery.escalateStrandedAssignedIssue({
      issue,
      previousStatus: "in_review",
      latestRun,
      recoveryCause: "execution_review_participant_recovery",
      recoveryOwnerAgentId: managerId,
      expectedReviewStage: {
        stageId,
        participantAgentId: managerId,
        executionRunId: null,
      },
    })).rejects.toThrow("wake dispatch unavailable");

    const [blockedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(blockedIssue).toMatchObject({ status: "blocked" });
    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    expect(action).toMatchObject({ status: "active", ownerAgentId: managerId });

    const retryNow = new Date();
    await db
      .update(issueRecoveryActions)
      .set({ lastAttemptAt: new Date(retryNow.getTime() - 31 * 60 * 1000) })
      .where(eq(issueRecoveryActions.id, action!.id));

    const repaired = await recovery.reconcileStrandedRecoveryWakeBackstop({
      companyId,
      now: retryNow,
      cooldownMs: 30 * 60 * 1000,
    });

    expect(repaired).toMatchObject({ healed: 1, issueIds: [sourceIssueId] });
    expect(enqueueWakeup).toHaveBeenCalledTimes(2);
    expect(enqueueWakeup.mock.calls[1]?.[1]).toMatchObject({
      reason: "source_scoped_recovery_action",
      payload: {
        issueId: sourceIssueId,
        recoveryActionId: action!.id,
        backstop: "stranded_recovery_wake_backstop",
      },
      contextSnapshot: {
        issueId: sourceIssueId,
        recoveryActionId: action!.id,
        backstop: "stranded_recovery_wake_backstop",
      },
      expectedLockOwnerState: {
        executionRunId: null,
        checkoutRunId: null,
        assigneeAgentId: managerId,
      },
    });
  });

  /**
   * BLO-19124. The all-skipped sweep is the diagnostic case and it used to emit nothing:
   * the backstop logged only on `healed > 0`, and both `reconcileIssueGraphLiveness`
   * callers in index.ts log only when `escalationsCreated`/`dependencyWakesHealed` move.
   * So the state where every candidate is gated — the state that leaves actions reaching
   * their horizon at attemptCount 0 — was invisible, and the per-gate counters that name
   * the responsible gate were computed and discarded.
   *
   * Asserting on the counter payload rather than just the message is what makes this a
   * regression test: dropping the `else if` branch, or logging a bare message without the
   * breakdown, both fail here.
   */
  it("reports the per-gate skip breakdown when a sweep redelivers nothing", async () => {
    const { companyId, sourceIssueId, managerId, issue, latestRun, stageId } =
      await seedPendingReviewRecovery();
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
    enqueueWakeup.mockRejectedValueOnce(new Error("wake dispatch unavailable"));
    const recovery = recoveryService(db, { enqueueWakeup });

    await expect(recovery.escalateStrandedAssignedIssue({
      issue,
      previousStatus: "in_review",
      latestRun,
      recoveryCause: "execution_review_participant_recovery",
      recoveryOwnerAgentId: managerId,
      expectedReviewStage: { stageId, participantAgentId: managerId, executionRunId: null },
    })).rejects.toThrow("wake dispatch unavailable");

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));

    // Inside the cooldown rather than past it, so the sweep selects the candidate and then
    // gates it: checked = 1, healed = 0 — the shape production is stuck in.
    const now = new Date();
    await db
      .update(issueRecoveryActions)
      .set({ lastAttemptAt: new Date(now.getTime() - 60 * 1000) })
      .where(eq(issueRecoveryActions.id, action!.id));

    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => logger);
    let calls: unknown[][] = [];
    let result: Awaited<ReturnType<typeof recovery.reconcileStrandedRecoveryWakeBackstop>>;
    try {
      result = await recovery.reconcileStrandedRecoveryWakeBackstop({
        companyId,
        now,
        cooldownMs: 30 * 60 * 1000,
      });
      // Snapshot before restoring: mockRestore() clears mock.calls.
      calls = infoSpy.mock.calls.map((call) => [...call]);
    } finally {
      infoSpy.mockRestore();
    }

    expect(result).toMatchObject({ checked: 1, healed: 0, cooldownSkipped: 1 });

    const reported = calls.find(
      (call) => call[1] === "stranded recovery wake backstop redelivered nothing this sweep",
    );
    expect(reported, "all-skipped sweep must emit its per-gate breakdown").toBeDefined();
    expect(reported?.[0]).toMatchObject({ checked: 1, cooldownSkipped: 1 });
    // Every gate is present even at zero, so the line is a usable time series rather than
    // a shape that changes with whichever gate happened to fire.
    expect(reported?.[0]).toMatchObject({
      livePathSkipped: expect.any(Number),
      // Both arms of the live-path gate, present even at zero. This log line is the
      // zero-safe surface for the split: the Prometheus series only exists once its arm
      // first fires, so an arm that never fires is absent there and indistinguishable
      // from an undeployed build (#1946 pre-seeds those counters; until it lands this
      // line is the only place a genuine zero is legible).
      livePathQueuedWakeSkipped: expect.any(Number),
      pauseHoldSkipped: expect.any(Number),
      exhaustedSkipped: expect.any(Number),
      candidateLimitSkipped: expect.any(Number),
      enqueueFailed: expect.any(Number),
    });
  });

  /**
   * BLO-19124. The live-path gate is two probes behind one `||` and used to be one counter.
   * Because `hasActiveExecutionPath` is evaluated first and short-circuits, a candidate held
   * by a live run never reaches `hasQueuedIssueWake` at all — so `live_path` could not say
   * whether the queued-wake arm was doing any work. That matters because the proposed fix
   * (age-bounding `hasQueuedIssueWake`, whose `queued` rows nothing reaps by age) moves
   * exactly zero candidates if the active-run arm dominates, and the old counter could not
   * have told anyone.
   *
   * Both arms are asserted because the halves must disagree: seeding only the queued wake
   * still passes a collapsed implementation if you assert the union, and seeding only the
   * live run cannot catch the two counters being swapped.
   *
   * The emitted Prometheus label is asserted alongside the sweep result, not instead of it,
   * because they can disagree. The result fields are computed at the two gates; the labels
   * are bound to them by a separate table at the end of the sweep. Swapping that table's two
   * rows leaves every result field, log line and type correct and inverts only the deployed
   * series — which is the series BLO-19124 is read from, i.e. the silent inversion this test
   * exists to prevent, displaced one layer out onto the read surface. Read through
   * `renderMetrics()` rather than a mock on the recorder: that is the exact text Prometheus
   * scrapes, so it also pins the label *names*, and it cannot drift from the real registry.
   * Deltas, not absolutes — the counter is process-wide and other cases in this file sweep too.
   */
  it("counts the live-run and queued-wake arms of the live-path gate apart", async () => {
    // Absent and zero are the same reading for a delta: a series that has never fired does
    // not exist yet, which is the very absent-vs-zero ambiguity #1946 fixes for the absolute.
    const skipLabel = async (reason: string): Promise<number> => {
      const { body } = await renderMetrics();
      const line = new RegExp(
        `^${BACKSTOP_CANDIDATES_SKIPPED_METRIC}\\{source="stranded_recovery_wake_backstop",reason="${reason}"\\} (\\d+)$`,
        "m",
      );
      return Number(body.match(line)?.[1] ?? 0);
    };
    const armDeltas = async <T>(run: () => Promise<T>): Promise<{ result: T; livePath: number; queuedWake: number }> => {
      const before = { livePath: await skipLabel("live_path"), queuedWake: await skipLabel("live_path_queued_wake") };
      const result = await run();
      return {
        result,
        livePath: (await skipLabel("live_path")) - before.livePath,
        queuedWake: (await skipLabel("live_path_queued_wake")) - before.queuedWake,
      };
    };
    const seedGatedCandidate = async (fingerprintSuffix: string) => {
      const seeded = await seedCompany();
      await db
        .update(issues)
        .set({ status: "blocked", assigneeAgentId: seeded.managerId })
        .where(eq(issues.id, seeded.sourceIssueId));
      await db.insert(issueRecoveryActions).values({
        companyId: seeded.companyId,
        sourceIssueId: seeded.sourceIssueId,
        kind: "stranded_assigned_issue",
        cause: "stranded_assigned_issue",
        status: "active",
        ownerType: "agent",
        ownerAgentId: seeded.managerId,
        returnOwnerAgentId: null,
        fingerprint: `source_scoped_recovery:${seeded.companyId}:${seeded.sourceIssueId}:${fingerprintSuffix}`,
        evidence: {},
        nextAction: "Wake the recovery owner.",
        attemptCount: 0,
        maxAttempts: defaultRecoveryActionMaxAttempts,
        timeoutAt: new Date("2026-12-31T00:00:00.000Z"),
        lastAttemptAt: null,
      });
      return seeded;
    };
    const sweep = (companyId: string) => {
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      return recoveryService(db, { enqueueWakeup }).reconcileStrandedRecoveryWakeBackstop({
        companyId,
        now: new Date("2026-08-26T00:00:00.000Z"),
        cooldownMs: 30 * 60 * 1000,
      });
    };

    // Arm 1: a live run, nothing queued. Pins the ordering — swapping the two counters
    // fails here, and swapping the two label rows fails on `livePath`/`queuedWake`.
    const liveRun = await seedGatedCandidate("live-run-arm");
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId: liveRun.companyId,
      agentId: liveRun.managerId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "running",
      contextSnapshot: { issueId: liveRun.sourceIssueId, wakeReason: "issue_assigned" },
    });
    const liveRunArm = await armDeltas(() => sweep(liveRun.companyId));
    expect(liveRunArm.result).toMatchObject({
      checked: 1,
      healed: 0,
      livePathSkipped: 1,
      livePathQueuedWakeSkipped: 0,
    });
    expect({ livePath: liveRunArm.livePath, queuedWake: liveRunArm.queuedWake }).toEqual({
      livePath: 1,
      queuedWake: 0,
    });

    // Arm 2: a queued wake, no run. Pins the split — collapsing back to one counter
    // attributes this to `livePathSkipped` and fails here. Dropping the
    // `live_path_queued_wake` label row leaves both deltas at 0 and fails here too.
    const queuedWake = await seedGatedCandidate("queued-wake-arm");
    await db.insert(agentWakeupRequests).values({
      companyId: queuedWake.companyId,
      agentId: queuedWake.managerId,
      source: "assignment",
      triggerDetail: "system",
      reason: "source_scoped_recovery_action",
      status: "queued",
      payload: { issueId: queuedWake.sourceIssueId },
    });
    const queuedWakeArm = await armDeltas(() => sweep(queuedWake.companyId));
    expect(queuedWakeArm.result).toMatchObject({
      checked: 1,
      healed: 0,
      livePathSkipped: 0,
      livePathQueuedWakeSkipped: 1,
    });
    expect({ livePath: queuedWakeArm.livePath, queuedWake: queuedWakeArm.queuedWake }).toEqual({
      livePath: 0,
      queuedWake: 1,
    });
  });

  it("skips an at-rest recovery action at its exact budget", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "blocked", assigneeAgentId: managerId }).where(eq(issues.id, sourceIssueId));
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      cause: "stranded_assigned_issue",
      status: "active",
      ownerType: "agent",
      ownerAgentId: managerId,
      returnOwnerAgentId: null,
      fingerprint: `source_scoped_recovery:${companyId}:${sourceIssueId}:exact-budget`,
      evidence: {},
      nextAction: "Wake the recovery owner.",
      attemptCount: defaultRecoveryActionMaxAttempts,
      maxAttempts: defaultRecoveryActionMaxAttempts,
      timeoutAt: new Date("2026-12-31T00:00:00.000Z"),
      lastAttemptAt: new Date("2026-05-01T00:00:00.000Z"),
    }).returning();

    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const result = await recovery.reconcileStrandedRecoveryWakeBackstop({
      companyId,
      now: new Date("2026-08-26T00:00:00.000Z"),
      cooldownMs: 30 * 60 * 1000,
    });

    expect(result).toMatchObject({ checked: 1, exhaustedSkipped: 1, healed: 0, issueIds: [] });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    const [unchanged] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, action!.id));
    expect(unchanged).toMatchObject({
      status: "escalated",
      attemptCount: defaultRecoveryActionMaxAttempts,
      maxAttempts: defaultRecoveryActionMaxAttempts,
      retiringBound: "attempt_budget",
    });
    expect(unchanged?.lastAttemptAt).toEqual(new Date("2026-05-01T00:00:00.000Z"));

    // Retirement is sticky: a later sweep must not reselect the escalated row
    // after the attempt count was refunded by the retirement CAS.
    const secondSweep = await recovery.reconcileStrandedRecoveryWakeBackstop({
      companyId,
      now: new Date("2026-08-26T00:30:00.000Z"),
      cooldownMs: 30 * 60 * 1000,
    });
    expect(secondSweep).toMatchObject({ checked: 0, exhaustedSkipped: 0, healed: 0 });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    const [stillRetired] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, action!.id));
    expect(stillRetired).toMatchObject({
      status: "escalated",
      attemptCount: defaultRecoveryActionMaxAttempts,
      retiringBound: "attempt_budget",
    });
  });

  it("defers an expired horizon while its wake run is still pending", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const createdAt = new Date("2026-08-25T00:00:00.000Z");
    const now = new Date("2026-08-25T12:00:00.000Z");
    await db.update(issues).set({ status: "blocked", assigneeAgentId: managerId }).where(eq(issues.id, sourceIssueId));
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      cause: "stranded_assigned_issue",
      status: "active",
      ownerType: "agent",
      ownerAgentId: managerId,
      fingerprint: `source_scoped_recovery:${companyId}:${sourceIssueId}:pending-wake-horizon`,
      evidence: {},
      nextAction: "Wake the recovery owner.",
      attemptCount: 0,
      maxAttempts: defaultRecoveryActionMaxAttempts,
      timeoutAt: new Date("2026-08-25T01:00:00.000Z"),
      createdAt,
      lastAttemptAt: null,
    }).returning();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: managerId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: { issueId: sourceIssueId, recoveryActionId: action!.id },
    });
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
    const result = await recoveryService(db, { enqueueWakeup }).reconcileStrandedRecoveryWakeBackstop({
      companyId,
      now,
      cooldownMs: 0,
    });

    expect(result).toMatchObject({ checked: 1, pendingWakeSkipped: 1, exhaustedSkipped: 0, healed: 0 });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    const [unchanged] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, action!.id));
    expect(unchanged).toMatchObject({ status: "active", retiringBound: null, attemptCount: 0 });
  });

  it("does not claim a candidate retired after selection", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "blocked", assigneeAgentId: managerId }).where(eq(issues.id, sourceIssueId));
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      cause: "stranded_assigned_issue",
      status: "active",
      ownerType: "agent",
      ownerAgentId: managerId,
      returnOwnerAgentId: null,
      fingerprint: `source_scoped_recovery:${companyId}:${sourceIssueId}:claim-race`,
      evidence: {},
      nextAction: "Wake the recovery owner.",
      attemptCount: 0,
      maxAttempts: defaultRecoveryActionMaxAttempts,
      timeoutAt: new Date("2026-12-31T00:00:00.000Z"),
      lastAttemptAt: new Date("2026-05-01T00:00:00.000Z"),
    }).returning();

    pauseHoldSeam.onNextCheck = async () => {
      await issueRecoveryActionService(db).retireWakeAction({
        companyId,
        actionId: action!.id,
        retiringBound: "timeout_horizon",
      });
    };
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedRecoveryWakeBackstop({
      companyId,
      now: new Date("2026-08-26T00:00:00.000Z"),
      cooldownMs: 30 * 60 * 1000,
    });

    expect(result).toMatchObject({ checked: 1, claimLost: 1, healed: 0 });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    const [retired] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, action!.id));
    expect(retired).toMatchObject({ status: "escalated", retiringBound: "timeout_horizon" });
    expect(retired?.lastAttemptAt).toEqual(new Date("2026-05-01T00:00:00.000Z"));
  });

  it("publishes the committed review-stage escalation activity", async () => {
    const { companyId, managerId, sourceIssueId, stageId, issue, latestRun } = await seedPendingReviewRecovery();
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const seen: unknown[] = [];
    const unsubscribe = subscribeCompanyLiveEvents(companyId, (event) => {
      seen.push(event);
    });

    try {
      await recovery.escalateStrandedAssignedIssue({
        issue,
        previousStatus: "in_review",
        latestRun,
        recoveryCause: "execution_review_participant_recovery",
        recoveryOwnerAgentId: managerId,
        expectedReviewStage: {
          stageId,
          participantAgentId: managerId,
          executionRunId: null,
        },
      });
    } finally {
      unsubscribe();
    }

    expect(seen).toContainEqual(expect.objectContaining({
      type: "activity.logged",
      payload: expect.objectContaining({
        action: "issue.updated",
        entityId: sourceIssueId,
        details: expect.objectContaining({
          status: "blocked",
          source: "recovery.reconcile_execution_review_participant",
        }),
      }),
    }));
    const activity = await db
      .select({ id: activityLog.id, action: activityLog.action, details: activityLog.details })
      .from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityId, sourceIssueId)));
    expect(activity).toContainEqual(expect.objectContaining({
      action: "issue.updated",
      details: expect.objectContaining({
        source: "recovery.reconcile_execution_review_participant",
      }),
    }));
  });

  it("escalates stranded assigned work into a source action instead of a recovery issue", async () => {
    const { companyId, managerId, coderId, sourceIssue } = await seedCompany();
    // A DELIVERED wake returns the queued run. Null models one of `enqueueWakeup`'s
    // non-delivery paths, which is refunded and spends no budget (BLO-18996 follow-up).
    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "agent is not invokable",
      errorCode: "agent_not_invokable",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });
    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const actionRows = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actionRows).toHaveLength(1);
    expect(actionRows[0]).toMatchObject({
      companyId,
      kind: "stranded_assigned_issue",
      status: "active",
      // BLO-20263: the CODER, not the manager — see the longer note on the
      // latest-run-IDs test above. Both sweeps replay the coder's own failed run, so
      // the second sweep is recovery observing its own reassignment and must leave the
      // grant subject alone. `managerId` here asserted the pre-fix behaviour.
      previousOwnerAgentId: coderId,
      // BLO-20933: the CODER here too. BLO-20263 fixed the sliding anchor for
      // `previousOwnerAgentId` but left `returnOwnerAgentId` reading the issue's
      // *current* assignee, which the first sweep has already escalated to the
      // manager — so a second sweep overwrote the return owner with the manager and
      // the original assignee was lost permanently. The manager never ran and never
      // failed; it is not a return-owner candidate for the same reason it is not a
      // handoff subject. `managerId` here asserted that residual pre-fix behaviour.
      returnOwnerAgentId: coderId,
      cause: "stranded_assigned_issue",
      attemptCount: 2,
    });

    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(updatedIssue).toMatchObject({
      status: "blocked",
    });
    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssues).toHaveLength(0);
    expect(enqueueWakeup).toHaveBeenCalledTimes(2);
    expect(enqueueWakeup.mock.calls[0]?.[1]?.payload).toMatchObject({
      issueId: sourceIssue.id,
      sourceIssueId: sourceIssue.id,
      recoveryCause: "stranded_assigned_issue",
    });
  });

  it("does not take a second pool connection while holding the issue-graph lock", async () => {
    const { coderId, sourceIssue } = await seedCompany();
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => ({ id: randomUUID() })) });
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "agent is not invokable",
      errorCode: "agent_not_invokable",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    // BLO-34207: the escalation holds `lockIssueParentMutationCompany` inside
    // its `db.transaction` callback. A pooled statement issued from inside that
    // callback needs a second connection; with POSTGRES_POOL_MAX = 10 and the
    // lock's waiters holding the rest of the pool, the holder idled until a
    // waiter hit lock_timeout and dispatch stalled fleet-wide. Record every
    // pooled statement issued while a transaction callback is open.
    type AnyFn = (...args: unknown[]) => unknown;
    const dbRecord = db as unknown as Record<string, AnyFn>;
    const pooledMethods = ["select", "insert", "update", "delete", "execute"] as const;
    const originals = new Map<string, { fn: AnyFn; own: boolean }>();
    for (const method of ["transaction", ...pooledMethods]) {
      originals.set(method, {
        fn: dbRecord[method]!.bind(db),
        own: Object.prototype.hasOwnProperty.call(db, method),
      });
    }
    let openTransactions = 0;
    const pooledInsideTransaction: string[] = [];
    dbRecord.transaction = async (...args: unknown[]) => {
      openTransactions += 1;
      try {
        return await originals.get("transaction")!.fn(...args);
      } finally {
        openTransactions -= 1;
      }
    };
    for (const method of pooledMethods) {
      dbRecord[method] = (...args: unknown[]) => {
        if (openTransactions > 0) {
          // Name the offending call site so a regression reads as a location,
          // not as a bare method name.
          const frames = (new Error().stack ?? "")
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.includes("/services/") && !line.includes("node_modules"))
            .slice(0, 2)
            .map((line) => line.replace(/^at /, "").replace(/ \(.*$/, ""));
          pooledInsideTransaction.push(`${method} @ ${frames.join(" <- ") || "unknown"}`);
        }
        return originals.get(method)!.fn(...args);
      };
    }
    try {
      await recovery.escalateStrandedAssignedIssue({
        issue: sourceIssue,
        previousStatus: "in_progress",
        latestRun,
        comment: "Automatic continuation recovery failed.",
      });
    } finally {
      for (const [method, original] of originals) {
        if (original.own) dbRecord[method] = original.fn;
        else delete dbRecord[method];
      }
    }

    // Fixed here: the escalation body's own `getCompanyIssuePrefix`, `getAgent`
    // and `getLatestIssueRun` reads now run on `tx`, and so does owner
    // resolution (BLO-34207: `resolveStrandedIssueRecoveryOwnerAgentId` ->
    // `getAgent` / `isAgentInvokable` / `budgets.getInvocationBlock` /
    // instance settings). This ratchet fails on any new pooled call site and
    // on a regression of any of them.
    // Empty on purpose: nothing may run pooled under the lock any more. Master
    // dropped `getLatestIssueRun` (29cdd6ab3) and this PR moved the last one,
    // `getOrCreateRow`, onto the caller tx (`readInstanceSettingsOn`); it is
    // asserted forbidden by name below, so it must not be allowlisted here.
    const knownPooledUnderLock: string[] = [];
    const unexpected = pooledInsideTransaction.filter(
      (entry) => !knownPooledUnderLock.some((name) => entry.includes(name)),
    );
    expect(unexpected).toEqual([]);
    expect(pooledInsideTransaction.filter((entry) => entry.includes("getCompanyIssuePrefix"))).toEqual([]);
    expect(
      pooledInsideTransaction.filter((entry) => entry.includes("getAgent <- escalateStrandedAssignedIssue")),
    ).toEqual([]);
    // Substring match, so this also covers `getLatestIssueRunForAgentStage` and
    // `getLatestIssueRunSince` — none of the three may run pooled under the lock.
    expect(pooledInsideTransaction.filter((entry) => entry.includes("getLatestIssueRun"))).toEqual([]);
    // BLO-34207. Named individually rather than relying on the `unexpected`
    // filter above: an allowlist entry is a substring match, so a future entry
    // that happens to contain one of these names would silently re-admit it.
    for (const name of [
      // BLO-34207: `issuesSvc.update` / `addComment` read instance settings on
      // the caller handle now (`instanceSettingsOn`), so the singleton read no
      // longer takes a second pool connection under the graph lock.
      "getOrCreateRow",
      "resolveStrandedIssueRecoveryOwnerAgentId",
      "resolveInvokableRecoveryAgentId",
      "isAgentInvokable",
      "evaluateAgentInvokabilityFromDb",
      "getInvocationBlock",
    ]) {
      expect(pooledInsideTransaction.filter((entry) => entry.includes(name))).toEqual([]);
    }
    const actionRows = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actionRows).toHaveLength(1);
  });

  // BLO-19924: what an unconfirmed workspace park leaves behind once its wake budget is
  // spent. The park takes `stranded_assigned_issue` (bounded wakes) instead of the no-wake
  // manual-repair cause, so `resolveStrandedEscalationStatus` can no longer see "manual
  // repair" in the cause. Released to `todo`, the row re-dispatches, the dispatch guard
  // refuses it pre-adapter, and it re-parks — a workspace binding re-dispatch cannot change.
  // The ordinary strand is the control: its `todo` is the BLO-27635/BLO-30743 self-heal.
  describe("post-exhaustion status of a re-routed workspace park (BLO-19924)", () => {
    async function escalateOverBurnedHorizon(latestRunOverrides: {
      errorCode: string;
      resultJson: Record<string, unknown> | null;
    }) {
      const { companyId, managerId, coderId, sourceIssue } = await seedCompany();
      await db.update(issues).set({ status: "todo" }).where(eq(issues.id, sourceIssue.id));
      // The shape `escalateExpiredWakeHorizons` leaves: escalated on a burned horizon, the
      // owner the ladder still routes to (coder's manager). The stale fingerprint keeps
      // `shouldReuseStrandedRecoveryAction` from short-circuiting, so the escalation reaches
      // the status write — and the persisted horizon keeps the retirement sticky through it.
      await db.insert(issueRecoveryActions).values({
        companyId,
        sourceIssueId: sourceIssue.id,
        kind: "stranded_assigned_issue",
        cause: "stranded_assigned_issue",
        status: "escalated",
        retiringBound: "timeout_horizon",
        ownerType: "agent",
        ownerAgentId: managerId,
        returnOwnerAgentId: null,
        fingerprint: `source_scoped_recovery:${companyId}:${sourceIssue.id}:stale`,
        evidence: {},
        nextAction: "Wake the recovery owner.",
        attemptCount: defaultRecoveryActionMaxAttempts,
        maxAttempts: defaultRecoveryActionMaxAttempts,
        timeoutAt: new Date("2026-05-01T00:00:00.000Z"),
        lastAttemptAt: new Date("2026-05-01T00:00:00.000Z"),
      });
      const latestRun = {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "run failed",
        contextSnapshot: { issueId: sourceIssue.id },
        livenessState: null,
        usageJson: null,
        createdAt: new Date(),
        ...latestRunOverrides,
      } as const;
      const workspaceValidation = latestRunOverrides.resultJson?.workspaceValidation as
        | Record<string, unknown>
        | undefined;
      const [freshIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
      await recovery.escalateStrandedAssignedIssue({
        issue: freshIssue!,
        previousStatus: "todo",
        latestRun,
        // Exactly what both heartbeat.ts park sites pass for a workspace run.
        recoveryCause: workspaceValidation
          ? workspaceValidationRecoveryCause(workspaceValidation)
          : undefined,
      });
      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
      return { action: action!, issue: issue! };
    }

    it("keeps an exhausted inconclusive-probe park `blocked`, not dispatchable", async () => {
      const { action, issue } = await escalateOverBurnedHorizon({
        errorCode: "workspace_validation_failed",
        resultJson: {
          workspaceValidation: {
            reason: "k8s_agent_home_git_bootstrap_unsupported",
            gitProbeState: "indeterminate",
            fingerprint: "workspace-validation:indeterminate",
          },
        },
      });
      // Precondition: this really is the re-routed shape on an exhausted action.
      expect(action).toMatchObject({ cause: "stranded_assigned_issue", status: "escalated" });
      expect(issue.status).toBe("blocked");
    });

    it("still releases an exhausted ordinary strand to `todo`", async () => {
      const { action, issue } = await escalateOverBurnedHorizon({
        errorCode: "adapter_failed",
        resultJson: null,
      });
      expect(action).toMatchObject({ cause: "stranded_assigned_issue", status: "escalated" });
      expect(issue.status).toBe("todo");
    });
  });

  it("does not mutate an ownerless action on repeated sweep passes", async () => {
    const { coderId, managerId, sourceIssue } = await seedCompany();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, coderId));
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, managerId));

    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "agent is not invokable",
      errorCode: "agent_not_invokable",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });
    const [firstAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(firstAction).toMatchObject({ ownerAgentId: null, attemptCount: 1, cause: "stranded_assigned_issue" });

    const [sweepIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    await recovery.escalateStrandedAssignedIssue({
      issue: sweepIssue!,
      previousStatus: "todo",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });
    const [secondAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(secondAction).toMatchObject({ id: firstAction!.id, ownerAgentId: null, attemptCount: 1 });
  });

  it("parks a repeated ownerless escalation when a blocker appears between sweeps", async () => {
    const { companyId, coderId, managerId, sourceIssue, prefix } = await seedCompany();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, coderId));
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, managerId));

    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "agent is not invokable",
      errorCode: "agent_not_invokable",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const blockerIssueId = randomUUID();
    await db.insert(issues).values({
      id: blockerIssueId,
      companyId,
      title: "Restore the missing recovery capacity",
      status: "todo",
      priority: "medium",
      assigneeAgentId: managerId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: sourceIssue.id,
      type: "blocks",
    });

    const [sweepIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    await recovery.escalateStrandedAssignedIssue({
      issue: sweepIssue!,
      previousStatus: "todo",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(updatedIssue).toMatchObject({ status: "blocked" });
    const relations = await db
      .select()
      .from(issueRelations)
      .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.relatedIssueId, sourceIssue.id)));
    expect(relations).toContainEqual(expect.objectContaining({ issueId: blockerIssueId, type: "blocks" }));
  });

  it("re-dispatches an issue reopened after terminal dispatch cancellation", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const queuedRunId = randomUUID();
    const queuedAt = new Date("2026-08-11T04:45:00.000Z");

    // Model the real order of events: a queued dispatch is cancelled because
    // the issue is terminal, then an operator legitimately reopens the issue.
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId: coderId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: { issueId: sourceIssueId, wakeReason: "issue_assigned" },
      createdAt: queuedAt,
    });
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, sourceIssueId));
    await db
      .update(heartbeatRuns)
      .set({
        status: "cancelled",
        errorCode: "issue_terminal_status",
        error: "Cancelled because issue reached terminal status (done) before the queued run could start",
        finishedAt: new Date("2026-08-11T04:46:00.000Z"),
      })
      .where(eq(heartbeatRuns.id, queuedRunId));
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, sourceIssueId));

    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ continuationRequeued: 1, escalated: 0 });
    expect(enqueueWakeup).toHaveBeenCalledWith(
      coderId,
      expect.objectContaining({
        reason: "issue_continuation_needed",
        contextSnapshot: expect.objectContaining({
          issueId: sourceIssueId,
          retryReason: "issue_continuation_needed",
          source: "issue.continuation_recovery",
        }),
      }),
    );
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    const [finalIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(finalIssue).toMatchObject({ status: "in_progress", assigneeAgentId: coderId });
  });

  // BLO-19954: paired with the test above. A routine-execution issue whose
  // only run was cancelled because another open routine-execution issue
  // already owns the dispatch lock is benign, intentional control flow under
  // `always_enqueue` + a single-owner dispatcher -- not a strand. It must
  // reach a terminal `cancelled` status directly, with zero recovery actions
  // and no owner wake, unlike the `adapter_failed` case above which still
  // escalates to `blocked` with one recovery action and one wake.
  it("cancels a duplicate-suppressed routine-execution run instead of creating a recovery action", async () => {
    const { sourceIssue } = await seedCompany();
    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const latestRun = {
      id: randomUUID(),
      agentId: sourceIssue.assigneeAgentId,
      status: "cancelled",
      error:
        "Cancelled because another open routine execution issue already owns this dispatch lock; " +
        "the owner run will continue the work",
      errorCode: "routine_execution_duplicate_suppressed",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: null,
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    const updated = await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });
    expect(updated).toMatchObject({ status: "cancelled" });

    const actionRows = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actionRows).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();

    const [finalIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(finalIssue).toMatchObject({ status: "cancelled", assigneeAgentId: sourceIssue.assigneeAgentId });
  });

  // BLO-20933: verified live on BLO-20321 — a run whose pod was evicted/removed
  // surfaced as `claude_truncated` and still transferred `ownerAgentId` to the
  // manager, even though `returnOwnerAgentId` already named the correct owner and
  // nothing about the work itself had failed. These two cases pin the narrowed
  // behavior: infra-class causes re-dispatch to the existing assignee and record
  // the classification in evidence; a non-infra `claude_truncated` still escalates.
  it("re-dispatches a pod-eviction claude_truncated failure to the existing assignee instead of the manager", async () => {
    const { managerId, coderId, sourceIssue } = await seedCompany();
    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "Claude run was truncated mid-stream — assistant produced content but no result " +
        "event arrived; pod is gone — Job pod was removed (eviction, preemption, or external " +
        "delete) before exit could be read",
      errorCode: "claude_truncated",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(action).toMatchObject({
      kind: "stranded_assigned_issue",
      cause: "stranded_assigned_issue",
      ownerAgentId: coderId,
      returnOwnerAgentId: coderId,
    });
    expect(action?.ownerAgentId).not.toBe(managerId);
    expect(action?.evidence).toMatchObject({ infraClassCause: true });

    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(updatedIssue).toMatchObject({
      status: "blocked",
      assigneeAgentId: coderId,
    });
    expect(enqueueWakeup).toHaveBeenCalledWith(coderId, expect.anything());
  });

  // BLO-33223: the same family, one pod-death reason later. A container killed by
  // the kernel OOM killer is read at exit (not found missing), so it carries the
  // `exit code 137 … reason=OOMKilled` shape rather than the pod-removal sentence,
  // and used to classify `infraClassCause: false` and escalate to the manager.
  // Measured live on recovery action `cf5f83a6-…`, which stranded BLO-31945 four
  // times. The negative control for this case is the test immediately below: an
  // agent-side crash is `exit code 1, reason=Error` and must still escalate.
  it("re-dispatches an OOMKilled claude_truncated failure to the existing assignee instead of the manager", async () => {
    const { managerId, coderId, sourceIssue } = await seedCompany();
    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "Claude run was truncated mid-stream — assistant produced content but no result " +
        "event arrived; exit code 137, SIGKILL (commonly OOMKilled), reason=OOMKilled",
      errorCode: "claude_truncated",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(action).toMatchObject({
      kind: "stranded_assigned_issue",
      cause: "stranded_assigned_issue",
      ownerAgentId: coderId,
      returnOwnerAgentId: coderId,
    });
    expect(action?.ownerAgentId).toBe(action?.returnOwnerAgentId);
    expect(action?.ownerAgentId).not.toBe(managerId);
    // BLO-33655: `claude_truncated` is in NEITHER error-code set, so the message arm is
    // the only thing that can carry this row. Asserting the arm (not just the union)
    // keeps BLO-33223's narrowing -- anchored on the kill, not on the `reason=` enum --
    // auditable from evidence alone.
    expect(action?.evidence).toMatchObject({
      infraClassCause: true,
      infraClassCauseByMessage: true,
    });
  });

  it("still escalates a claude_truncated failure without pod-removal evidence to the manager", async () => {
    const { managerId, coderId, sourceIssue } = await seedCompany();
    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "Claude run was truncated mid-stream — assistant produced content but no result " +
        "event arrived; exit code 1, reason=Error, message=panic: nil pointer dereference",
      errorCode: "claude_truncated",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(action).toMatchObject({
      kind: "stranded_assigned_issue",
      cause: "stranded_assigned_issue",
      ownerAgentId: managerId,
      returnOwnerAgentId: coderId,
    });
    // BLO-33655 negative control: a genuine agent-side fault matches NEITHER arm --
    // `claude_truncated` is absent from `ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES`, and
    // `exit code 1, reason=Error` is not a kill. If widening the recorded field into the
    // union had made it vacuously true, this is the assertion that fails.
    expect(action?.evidence).toMatchObject({
      infraClassCause: false,
      infraClassCauseByMessage: false,
    });

    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(updatedIssue).toMatchObject({
      status: "blocked",
      assigneeAgentId: managerId,
    });
    expect(enqueueWakeup).toHaveBeenCalledWith(managerId, expect.anything());
  });

  // BLO-33655: the OTHER arm of the routing union. `k8s_pod_schedule_failed` is
  // infra-class by error code ALONE -- it is in `ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES`,
  // and `isInfraClassStrandedFailure` never matches it (that predicate only fires on
  // `k8s_job_deleted_externally`, a git transport fault, or `claude_truncated` carrying
  // pod-lifecycle wording). So this run routes to the lane on the error-code arm while
  // matching no message marker at all.
  //
  // Until 2026-09-13 the evidence recorded only the message arm, so this exact row --
  // correctly returned to its assignee -- stamped `infraClassCause: false`. Two senior
  // lanes read that column on live queues, correctly inferred the classifier was not
  // discriminating, and escalated it; the remediation both proposed (widen the message
  // predicate over the whole error-code set) would have been a routing no-op that
  // re-added the false-collision surface BLO-20933 and BLO-33223 each narrowed away.
  //
  // Mutation check: `infraClassCause` is asserted `true` here and this fails against the
  // pre-fix code, so the fixture is known to exercise the defect rather than pass
  // vacuously. The error text is deliberately marker-free -- if it accidentally carried
  // pod-removal wording the message arm would carry the assertion and the error-code arm
  // would go untested. `infraClassCauseByMessage: false` pins that.
  it("records the error-code arm of the infra-class union in evidence (BLO-33655)", async () => {
    const { managerId, coderId, sourceIssue } = await seedCompany();
    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "Pod startup failed: Timed out waiting for pod containers to start (600s): " +
        "phase=Pending, init/write-prompt: waiting (PodInitializing), claude: waiting " +
        "(PodInitializing)",
      errorCode: "k8s_pod_schedule_failed",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    // The routing half, asserted first so the evidence assertion below is known to be
    // describing a row that really was returned to its lane.
    expect(action).toMatchObject({
      kind: "stranded_assigned_issue",
      cause: "stranded_assigned_issue",
      ownerAgentId: coderId,
      returnOwnerAgentId: coderId,
    });
    expect(action?.ownerAgentId).toBe(action?.returnOwnerAgentId);
    expect(action?.ownerAgentId).not.toBe(managerId);
    // The labelling half: the field an operator reads now agrees with that routing, and
    // the narrow message arm is still separately readable.
    expect(action?.evidence).toMatchObject({
      infraClassCause: true,
      infraClassCauseByMessage: false,
      latestRunErrorCode: "k8s_pod_schedule_failed",
    });
  });

  // BLO-27463 AC#2: provider-capacity terminations must be classified infra-class —
  // no org-chain reassignment. `rate_limit_exhausted` and `provider_throttled_no_progress`
  // both carry errorFamily `rate_limit_exhausted` (heartbeat.ts
  // `readHeartbeatRunErrorFamily`) and were absent from ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES,
  // so a provider declining to serve moved `ownerAgentId` up the manager ladder for an
  // event nobody on this side caused. Measured on the 4-week recovery-observability window
  // 2026-09-13: 9 `provider_throttled_no_progress` + 8 `rate_limit_exhausted` actions filed
  // under cause `stranded_assigned_issue`.
  //
  // Asserted per-code rather than in one case because the two are set members that can drift
  // apart, and asserted on ownership (the acceptance criterion) rather than on a counter.
  for (const errorCode of ["rate_limit_exhausted", "provider_throttled_no_progress"] as const) {
    it(`re-dispatches a ${errorCode} provider-capacity failure to the existing assignee instead of the manager`, async () => {
      const { managerId, coderId, sourceIssue } = await seedCompany();
      const enqueueWakeup = vi.fn<
        (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
      >(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });
      const latestRun = {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "provider capacity throttle (429) — the provider advertised availability no " +
          "earlier than 2026-09-13T01:17:00.262Z",
        errorCode,
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        resultJson: null,
        usageJson: null,
        createdAt: new Date(),
      } as const;

      await recovery.escalateStrandedAssignedIssue({
        issue: sourceIssue,
        previousStatus: "in_progress",
        latestRun,
        comment: "Automatic continuation recovery failed.",
      });

      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
      expect(action).toMatchObject({
        kind: "stranded_assigned_issue",
        ownerAgentId: coderId,
        returnOwnerAgentId: coderId,
      });
      expect(action?.ownerAgentId).not.toBe(managerId);

      const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
      expect(updatedIssue).toMatchObject({ assigneeAgentId: coderId });
      expect(enqueueWakeup).toHaveBeenCalledWith(coderId, expect.anything());
    });
  }

  it("keeps the original return owner after a temporary invocability fallback", async () => {
    const { companyId, managerId, coderId, sourceIssue } = await seedCompany();
    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "adapter failed",
      errorCode: "adapter_failed",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    // The first sweep must use the manager fallback, but the action must still
    // remember which assignee should receive the work when it recovers.
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, coderId));
    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const [firstAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(firstAction).toMatchObject({
      ownerAgentId: managerId,
      returnOwnerAgentId: coderId,
    });

    // A later sweep sees the manager on the issue, but must not replace the
    // durable return owner with that escalation artifact.
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, coderId));
    const [reassignedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    await recovery.escalateStrandedAssignedIssue({
      issue: reassignedIssue!,
      previousStatus: "in_progress",
      latestRun: { ...latestRun, id: randomUUID() },
      comment: "Automatic continuation recovery failed.",
    });

    const [secondAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(secondAction).toMatchObject({ returnOwnerAgentId: coderId });
  });

  // BLO-20933 (review finding 1): the return-owner pin above is correct ONLY when the
  // current assignee is recovery's own escalation artifact. Pinning it unconditionally
  // reverts a genuine third-party reassignment from the second sweep onward — a
  // laundering bug inside the laundering fix, re-introducing the exact misrouting this
  // issue exists to kill. The discriminator is whether the assignee still equals the
  // owner the previous action named.
  it("prefers a genuine reassignment over the recorded return owner on a later sweep", async () => {
    const { companyId, managerId, coderId, sourceIssue } = await seedCompany();
    const newOwnerId = randomUUID();
    await db.insert(agents).values({
      id: newOwnerId,
      companyId,
      name: "Successor",
      role: "engineer",
      status: "idle",
      reportsTo: managerId,
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const infraRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "Claude run was truncated mid-stream — assistant produced content but no result " +
        "event arrived; pod is gone — Job pod was removed (eviction, preemption, or external " +
        "delete) before exit could be read",
      errorCode: "claude_truncated",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    // Sweep 1: infra-class, so the coder keeps the work and is recorded as return owner.
    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: infraRun,
      comment: "Automatic continuation recovery failed.",
    });
    const [firstAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(firstAction).toMatchObject({ ownerAgentId: coderId, returnOwnerAgentId: coderId });

    // A human reassigns the issue to a different engineer. This is NOT recovery's own
    // artifact — the assignee no longer matches the action's recorded owner.
    await db.update(issues).set({ assigneeAgentId: newOwnerId }).where(eq(issues.id, sourceIssue.id));
    const [reassignedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));

    // Sweep 2: a second eviction must respect the reassignment, not revert it.
    await recovery.escalateStrandedAssignedIssue({
      issue: reassignedIssue!,
      previousStatus: "in_progress",
      latestRun: { ...infraRun, id: randomUUID() },
      comment: "Automatic continuation recovery failed.",
    });

    const [secondAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(secondAction).toMatchObject({
      ownerAgentId: newOwnerId,
      returnOwnerAgentId: newOwnerId,
    });
    expect(secondAction?.returnOwnerAgentId).not.toBe(coderId);

    const [finalIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(finalIssue?.assigneeAgentId).toBe(newOwnerId);
  });

  // PEN-4435: the sweep is not idempotent against its own writes. On 2026-07-29 two
  // passes fired on PEN-606 3.540s apart; the second read the ownership the first had
  // just installed, treated it as the pre-existing owner, and recorded it as
  // `returnOwnerAgentId`. The true pre-recovery owner was destroyed, drove a permanent
  // reassignment 74 days later, and became a false factual claim in a resolution note
  // ("Returning it to Ceo, who held it before recovery" — the platform's own event
  // records the note's author as that owner).
  //
  // Measured, from the two `issue.updated` event details on action `b0078c44`:
  //
  //            | pass 1 (19:47:29.206) | pass 2 (19:47:32.746)
  //   attempt  | 2                     | 3
  //   previous | Cto                   | Ceo   <-- pass 1's taker, read back as "previous"
  //   recovery | Ceo                   | Cto
  //   return   | Cto                   | Ceo   <-- the corruption
  //
  // This is NOT the shape `keeps the original return owner after a temporary
  // invocability fallback` covers. There the ladder has somewhere to go, so pass 2
  // re-derives the SAME manager and the pin is never asked a hard question. Here the
  // assignee after pass 1 is the CEO, who has no `reportsTo`, so
  // `resolveStrandedIssueRecoveryOwnerAgentId` falls through to its role candidates —
  // ordered cto-first — and the owner bounces back DOWN to the original agent. Pass 2
  // therefore computes a fresh, fully-inverted view of the world in which the taker
  // looks like the previous owner. The seeded ladder must be three deep for this to
  // reproduce at all.
  it("preserves the true pre-recovery owner when a second pass fires in the same cycle", async () => {
    const { companyId, managerId, coderId, sourceIssue } = await seedCompany();
    // The rung above the CTO that the live ladder had and `seedCompany` does not.
    const ceoId = randomUUID();
    await db.insert(agents).values({
      id: ceoId,
      companyId,
      name: "CEO",
      role: "ceo",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.update(agents).set({ reportsTo: ceoId }).where(eq(agents.id, managerId));
    // PEN-606 was assigned to the CTO, not to a leaf engineer.
    await db.update(issues)
      .set({ assigneeAgentId: managerId })
      .where(eq(issues.id, sourceIssue.id));
    const [ctoIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));

    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    // The live rows carried `issue_dependencies_blocked` — correctly-blocked rows the
    // sweep mislabelled as stranded (PEN-3275). That cause can no longer reach here:
    // BLO-19124/BLO-27463 refuse it outright at the transactional gate in
    // `escalateStrandedAssignedIssue`, so a replay using it creates no action at all.
    // The double-pass hazard is independent of the cause that opened the action — it
    // needs only a cause that routes up the manager ladder — so this uses the nearest
    // still-reachable one.
    //
    // The cause must be agent-side, and `claude_truncated` is agent-side only by its
    // MESSAGE: `isInfraClassStrandedFailure` promotes the same code to infra-class when
    // the text carries pod-removal or k8s-container wording, and `adapter_failed` and
    // `job_failed` are infra-class by code alone (`ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES`).
    // Any of those takes the `routeToOriginal` branch, which leaves the assignee in
    // place — so ownership never moves, pass 2 sees nothing new, and the replay would
    // pass vacuously no matter what the pin did. The plain mid-stream wording below is
    // what keeps this on the manager-ladder branch that creates the hazard.
    const latestRun = {
      id: randomUUID(),
      agentId: managerId,
      status: "failed",
      error: "Claude run was truncated mid-stream — assistant produced content but no " +
        "result event arrived",
      errorCode: "claude_truncated",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    // Pass 1 — ownership moves CTO -> CEO, and the CTO is recorded as the return owner.
    await recovery.escalateStrandedAssignedIssue({
      issue: ctoIssue!,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });
    const [firstAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(firstAction).toMatchObject({
      ownerAgentId: ceoId,
      returnOwnerAgentId: managerId,
    });
    const [afterFirst] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    // The precondition for the defect: pass 1 put its own taker on the issue, so pass 2
    // reads the CEO as the current assignee. Without this the replay proves nothing.
    expect(afterFirst?.assigneeAgentId).toBe(ceoId);

    // Pass 2 — the same sweep, ~3s later, re-reading the issue pass 1 just wrote. Same
    // run, so this is one failure observed twice, not a second failure.
    await recovery.escalateStrandedAssignedIssue({
      issue: afterFirst!,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const [secondAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    // The assertion the live data violated: the return owner must still name the agent
    // who held the issue BEFORE recovery touched it, not the one recovery installed.
    expect(secondAction?.returnOwnerAgentId).toBe(managerId);
    expect(secondAction?.returnOwnerAgentId).not.toBe(ceoId);
    // And it must be the same action row throughout — a second row would mean the
    // uniqueness slot moved and the assertion above was reading a different object.
    expect(secondAction?.id).toBe(firstAction?.id);
    expect(coderId).toBeTruthy();
  });

  // Recovery dispatch is post-commit. A reassignment performed by the injected
  // wake therefore cannot race the transactional issue UPDATE or be overwritten.
  it("keeps a post-commit reassignment from being overwritten by recovery", async () => {
    const { companyId, managerId, coderId, sourceIssue } = await seedCompany();
    const raceWinnerId = randomUUID();
    await db.insert(agents).values({
      id: raceWinnerId,
      companyId,
      name: "Race Winner",
      role: "engineer",
      status: "idle",
      reportsTo: managerId,
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    // The injected wake runs only after the transaction has committed, matching
    // the production dispatch ordering.
    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => {
      await db.update(issues).set({ assigneeAgentId: raceWinnerId }).where(eq(issues.id, sourceIssue.id));
      return { id: randomUUID() };
    });
    const recovery = recoveryService(db, { enqueueWakeup });
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "adapter failed",
      errorCode: "adapter_failed",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    await expect(recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    })).resolves.not.toThrow();

    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
    // The reassignment stands; recovery did not clobber it back to the manager.
    const [finalIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(finalIssue?.assigneeAgentId).toBe(raceWinnerId);
    expect(finalIssue?.status).toBe("blocked");
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(1);
  });

  // BLO-20933: the regex used to also match the bare words `eviction`, `preempt(ion|ed)`,
  // and `external delete` on their own. Those words only ever appear inside the same
  // fixed adapter sentence as the two stable markers below, so they added no true-positive
  // coverage — only a false-collision surface. Pin the narrowed regex directly.
  describe("isInfraClassStrandedFailure", () => {
    const baseRun = {
      id: "run-1",
      agentId: "agent-1",
      status: "failed",
      contextSnapshot: {},
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    it("is true for k8s_job_deleted_externally regardless of error text", () => {
      expect(
        isInfraClassStrandedFailure({
          ...baseRun,
          errorCode: "k8s_job_deleted_externally",
          error: "some unrelated wording that does not mention eviction at all",
        }),
      ).toBe(true);
    });

    it("is true for the adapter's fixed pod-removal sentence", () => {
      expect(
        isInfraClassStrandedFailure({
          ...baseRun,
          errorCode: "claude_truncated",
          error: "Claude run was truncated mid-stream — assistant produced content but no " +
            "result event arrived; pod is gone — Job pod was removed (eviction, preemption, " +
            "or external delete) before exit could be read",
        }),
      ).toBe(true);
    });

    it("does not false-collide on a claude_truncated failure that merely mentions eviction/preemption", () => {
      expect(
        isInfraClassStrandedFailure({
          ...baseRun,
          errorCode: "claude_truncated",
          error: "Claude run was truncated mid-stream — assistant produced content but no " +
            "result event arrived; exit code 1, reason=Error, message=node preempted the " +
            "eviction handler during shutdown and panicked",
        }),
      ).toBe(false);
    });

    it("is false for a non-truncated, non-deleted errorCode even with pod-removal wording", () => {
      expect(
        isInfraClassStrandedFailure({
          ...baseRun,
          errorCode: "adapter_failed",
          error: "pod is gone — Job pod was removed (eviction, preemption, or external delete)",
        }),
      ).toBe(false);
    });

    // BLO-33223. The live message is pinned verbatim; the two below it pin that
    // each marker carries on its own, since an adapter that reports the reason
    // without an exit code (or vice versa) must not fall back to escalation.
    it("is true for the adapter's OOMKilled termination sentence", () => {
      expect(
        isInfraClassStrandedFailure({
          ...baseRun,
          errorCode: "claude_truncated",
          error: "Claude run was truncated mid-stream — assistant produced content but no " +
            "result event arrived; exit code 137, SIGKILL (commonly OOMKilled), reason=OOMKilled",
        }),
      ).toBe(true);
    });

    it.each([
      ["exit code alone", "exit code 137, reason=Error"],
      ["reason alone", "reason=OOMKilled"],
      ["a live pod with lagging status", "container terminated state not yet observable (pod phase=Running)"],
    ])("is true for a killed container reported by %s", (_label, tail) => {
      expect(
        isInfraClassStrandedFailure({ ...baseRun, errorCode: "claude_truncated", error: tail }),
      ).toBe(true);
    });

    it("is false for lagging status on a terminal pod, which may be an agent crash", () => {
      expect(
        isInfraClassStrandedFailure({
          ...baseRun,
          errorCode: "claude_truncated",
          error: "container terminated state not yet observable (pod phase=Failed)",
        }),
      ).toBe(false);
    });

    // The discriminator is the KILL, not the pod death: an agent-side crash is
    // also a pod-lifecycle termination and must keep escalating. `exit code 13`
    // guards the word-boundary — a prefix match on "137" would swallow it. The
    // last two guard the kubelet's free-form `message=` tail: a marker-shaped
    // substring quoted there (agents in this fleet discuss OOMKills routinely)
    // must not decide routing, which a whole-string scan would let it do.
    it.each([
      ["an agent-side crash", "exit code 1, reason=Error, message=panic: nil pointer dereference"],
      ["an exit code that merely starts with 13", "exit code 13, reason=Error"],
      ["a message that merely mentions OOM", "exit code 2, reason=Error, message=parser hit an OOMKilled log line"],
      ["a message quoting the reason marker", "exit code 1, reason=Error, message=observed reason=OOMKilled in logs"],
      ["a message quoting the exit code marker", "exit code 1, reason=Error, message=child died with exit code 137 mid-parse"],
    ])("is false for %s", (_label, tail) => {
      expect(
        isInfraClassStrandedFailure({
          ...baseRun,
          errorCode: "claude_truncated",
          error: `Claude run was truncated mid-stream — ${tail}`,
        }),
      ).toBe(false);
    });

    // The cut must not cost a true positive: a real OOM kill still classifies
    // when the kubelet attaches its own diagnostic tail, which it routinely does.
    it("is true for a real OOM kill carrying a kubelet message tail", () => {
      expect(
        isInfraClassStrandedFailure({
          ...baseRun,
          errorCode: "claude_truncated",
          error: "Claude run was truncated mid-stream — assistant produced content but no " +
            "result event arrived; exit code 137, SIGKILL (commonly OOMKilled), " +
            "reason=OOMKilled, message=Memory cgroup out of memory",
        }),
      ).toBe(true);
    });
  });

  // BLO-20933: `resolveStrandedRecoveryRouting` computed a fresh, correctly-prioritized
  // `returnOwnerAgentId` from the issue's current `assigneeAgentId`, then discarded it in
  // the `routeToOriginal` branch in favor of the failed run's (possibly stale) `agentId`.
  // These pin the fix across every cause that re-dispatches "to the original assignee":
  // when the issue has been reassigned since the failing run, routing must follow the
  // current assignee, not whoever happened to be running when the pod/process died.
  it.each([
    [
      "stranded_assigned_issue infra-class (pod-eviction claude_truncated)",
      "claude_truncated",
      "Claude run was truncated mid-stream — assistant produced content but no result " +
        "event arrived; pod is gone — Job pod was removed (eviction, preemption, or " +
        "external delete) before exit could be read",
      undefined,
    ],
    [
      "stranded_assigned_issue infra-class (k8s_job_deleted_externally)",
      "k8s_job_deleted_externally",
      "Job was deleted out from under the run",
      undefined,
    ],
    ["process_lost", "process_lost", "process lost", undefined],
    ["codex_output_inactivity_monitor", "codex_output_inactivity_monitor", "no output", undefined],
    ["successful_run_missing_state", "adapter_failed", "adapter failed", "successful_run_missing_state"],
  ] as const)(
    "routes %s recovery to the issue's current assignee, not the stale run agent, when they've diverged",
    async (_label, errorCode, error, explicitCause) => {
      const { companyId, managerId, coderId, sourceIssue } = await seedCompany();
      const reassignedAgentId = randomUUID();
      await db.insert(agents).values({
        id: reassignedAgentId,
        companyId,
        name: "Reassigned Engineer",
        role: "engineer",
        status: "idle",
        reportsTo: managerId,
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      // Reassign the issue away from `coderId` (who owns the failed run) after the run
      // started - `escalateStrandedAssignedIssue` re-reads the issue under an advisory
      // lock, so this is the "lock-fresh" snapshot the routing decision must use.
      await db.update(issues).set({ assigneeAgentId: reassignedAgentId }).where(eq(issues.id, sourceIssue.id));
      const [reassignedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));

      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });
      const latestRun = {
        id: randomUUID(),
        agentId: coderId,
        status: errorCode === "adapter_failed" && explicitCause === "successful_run_missing_state"
          ? "succeeded"
          : "failed",
        error,
        errorCode,
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        resultJson: null,
        usageJson: null,
        createdAt: new Date(),
      } as const;

      await recovery.escalateStrandedAssignedIssue({
        issue: reassignedIssue!,
        previousStatus: "in_progress",
        latestRun,
        ...(explicitCause ? { recoveryCause: explicitCause } : {}),
      });

      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
      expect(action).toMatchObject({
        ownerAgentId: reassignedAgentId,
        returnOwnerAgentId: reassignedAgentId,
      });
      expect(action?.ownerAgentId).not.toBe(coderId);
      expect(action?.ownerAgentId).not.toBe(managerId);

      const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
      expect(updatedIssue).toMatchObject({ assigneeAgentId: reassignedAgentId });
      expect(enqueueWakeup).toHaveBeenCalledWith(reassignedAgentId, expect.anything());
    },
  );

  it.each([
    ["process_lost", undefined, "coder"],
    ["adapter_failed", "successful_run_missing_state", "coder"],
    ["codex_output_inactivity_monitor", undefined, "coder"],
    ["workspace_validation_failed", "workspace_validation_failed", "manager"],
    ["adapter_failed", undefined, "coder"],
    ["job_failed", undefined, "coder"],
    ["k8s_pod_schedule_failed", undefined, "coder"],
  ] as const)(
    "routes %s recovery through the cause-keyed playbook",
    async (errorCode, explicitCause, expectedOwner) => {
      const { managerId, coderId, sourceIssue } = await seedCompany();
      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });
      const latestRun = {
        id: randomUUID(),
        agentId: coderId,
        status: errorCode === "adapter_failed" && explicitCause === "successful_run_missing_state"
          ? "succeeded"
          : "failed",
        error: `${errorCode} failure`,
        errorCode,
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        resultJson: errorCode === "workspace_validation_failed"
          ? { workspaceValidation: { reason: "missing_workspace", fingerprint: "workspace:test" } }
          : null,
      } as const;

      await recovery.escalateStrandedAssignedIssue({
        issue: sourceIssue,
        previousStatus: "in_progress",
        latestRun,
        ...(explicitCause ? { recoveryCause: explicitCause } : {}),
      });

      const expectedOwnerId = expectedOwner === "coder" ? coderId : managerId;
      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
      expect(action?.ownerAgentId).toBe(expectedOwnerId);
      if (expectedOwner === "coder") {
        expect(action?.returnOwnerAgentId).toBe(coderId);
      }
      if (errorCode === "workspace_validation_failed") {
        expect(action?.wakePolicy).toMatchObject({
          type: "manual_repair_required",
          reason: "workspace_validation_failed",
          ownerAgentId: expectedOwnerId,
        });
        expect(enqueueWakeup).not.toHaveBeenCalled();
        return;
      }
      expect(enqueueWakeup).toHaveBeenCalledWith(
        expectedOwnerId,
        expect.objectContaining({
          reason: "source_scoped_recovery_action",
          payload: expect.objectContaining({
            recoveryCause: explicitCause ?? (
              errorCode === "process_lost" || errorCode === "codex_output_inactivity_monitor"
                ? errorCode
                : "stranded_assigned_issue"
            ),
          }),
        }),
      );
    },
  );

  // BLO-22660: the remediation half of "a pending card is a live wake path". The classifier
  // ages such a card out after 24h and mints a finding; this sweep has to age it out on the
  // same threshold, or it declines to act on exactly the rows the finding names.
  it.each([
    { name: "fresh", ageMs: 60 * 60 * 1000, providerQuotaMonitored: 0, skipped: 1 },
    { name: "older than 24h", ageMs: 25 * 60 * 60 * 1000, providerQuotaMonitored: 1, skipped: 0 },
  ])("$name pending wake interaction: providerQuotaMonitored=$providerQuotaMonitored (BLO-22660)", async ({
    ageMs,
    providerQuotaMonitored,
    skipped,
  }) => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      error: "You've hit your usage limit for GPT-5. Try again at 12:00 AM (UTC).",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    await db.insert(issueThreadInteractions).values({
      id: randomUUID(),
      companyId,
      issueId: sourceIssueId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: "wake_assignee",
      payload: { version: 1, prompt: "Proceed?" },
      createdAt: new Date(Date.now() - ageMs),
    });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ providerQuotaMonitored, skipped });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    // The card itself is never touched -- the sweep resumes the row, it does not resolve
    // or withdraw the interaction (BLO-22660 acceptance criterion).
    const [card] = await db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.issueId, sourceIssueId));
    expect(card?.status).toBe("pending");
    expect(updatedIssue?.monitorNextCheckAt === null).toBe(providerQuotaMonitored === 0);
  });

  // PEN-3636: a frozen clock for the sweep's three per-pass caches — the pause-hold
  // prefilter, the agent-roster memo and the attendance prefetch, all of which the sweep
  // constructs unconditionally off this one dep — shared by the two call-site tests
  // below. Both assert `liveReads === 1`, which is meant to be a claim about WIRING; against
  // the real clock it is also a claim about SPEED, because the TTL is wall-clock and
  // a sweep that stalls past it between two candidates re-reads. Embedded Postgres under
  // parallel vitest can stall that long, so the assertion could go red for a reason that has
  // nothing to do with what it tests. Frozen rather than a huge `ttlMs` on purpose: the
  // expiry arithmetic still runs against the real `DEFAULT_*_TTL_MS`, it just cannot advance.
  const frozenPerPassMemoClock = () => Date.parse("2026-07-15T20:30:00.000Z");

  // PEN-3636: pins the WIRING, which is the one part the prefilter's own suite cannot
  // reach. `recovery-pause-hold-prefilter.test.ts` constructs its own prefilter and
  // `isAutomaticRecoverySuppressedByPauseHold`'s no-prefilter path is deliberately
  // behaviour-preserving, so dropping the `activePauseHoldPrefilter` argument from the
  // sweep's guard call used to leave BOTH suites green while silently restoring the
  // O(candidates) company read this whole change exists to remove. The counters make that
  // observable: with two candidates in one company the company-scoped question is asked
  // once and answered from the memo thereafter, so a dropped argument reads 0/0 here.
  it("answers the sweep's per-candidate pause-hold guard from one company-scoped read", async () => {
    const { companyId, coderId, sourceIssueId, prefix } = await seedCompany();
    const secondIssueId = randomUUID();
    await db.insert(issues).values({
      id: secondIssueId,
      companyId,
      title: "Second stranded candidate",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: coderId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
    });
    for (const issueId of [sourceIssueId, secondIssueId]) {
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId: coderId,
        invocationSource: "manual",
        status: "failed",
        error: "adapter crashed",
        errorCode: "adapter_failed",
        startedAt: new Date("2026-07-15T20:00:00.000Z"),
        finishedAt: new Date("2026-07-15T20:01:00.000Z"),
        contextSnapshot: { issueId },
      });
    }
    const recovery = recoveryService(db, {
      enqueueWakeup: vi.fn(async () => null),
      perPassMemoClockForTest: frozenPerPassMemoClock,
    });

    const result = await recovery.reconcileStrandedAssignedIssues();

    // Both rows reached the guard, so the company question was genuinely asked twice.
    expect(result.candidatesScanned).toBeGreaterThanOrEqual(2);
    // Asked of the database exactly once, and served from the memo for every candidate
    // after the first. `liveReads === 1` is the assertion that goes red if the sweep stops
    // passing its prefilter; `memoHits` is what that saved.
    expect(result.pauseHoldPrefilterLiveReads).toBe(1);
    expect(result.pauseHoldPrefilterMemoHits).toBeGreaterThanOrEqual(1);
  });

  // PEN-3636: the same wiring assertion for the OTHER per-candidate company read. Ally's
  // review of #2202 reported this call site as untested and suggested documenting the gap
  // instead; the premise was wrong — the sibling test immediately above shows the pattern
  // already exists here, in the DB-backed suite rather than in the memo's own unit file.
  // So this is the gap closed rather than annotated.
  //
  // What it pins that `recovery-agent-roster-memo.test.ts` structurally cannot: that the
  // sweep PASSES its memo. That suite builds its own memo, and
  // `evaluateAgentInvokabilityFromDb`'s no-reader path is deliberately behaviour-preserving
  // (omitting the argument restores a live read per call and changes nothing observable),
  // so deleting `agentRosterMemo` from the `isAgentInvokable` call leaves every other test
  // in the repo green while silently restoring the O(candidates) roster read this change
  // exists to remove. The counters are the only witness: two candidates in one company ask
  // the company-scoped question twice, so an unwired sweep reads 0 live / 0 hits here.
  it("answers the sweep's per-candidate invokability roster read once per company", async () => {
    const { companyId, coderId, sourceIssueId, prefix } = await seedCompany();
    const secondIssueId = randomUUID();
    await db.insert(issues).values({
      id: secondIssueId,
      companyId,
      title: "Second stranded candidate",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: coderId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
    });
    for (const issueId of [sourceIssueId, secondIssueId]) {
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId: coderId,
        invocationSource: "manual",
        status: "failed",
        error: "adapter crashed",
        errorCode: "adapter_failed",
        startedAt: new Date("2026-07-15T20:00:00.000Z"),
        finishedAt: new Date("2026-07-15T20:01:00.000Z"),
        contextSnapshot: { issueId },
      });
    }
    const recovery = recoveryService(db, {
      enqueueWakeup: vi.fn(async () => null),
      perPassMemoClockForTest: frozenPerPassMemoClock,
    });

    const result = await recovery.reconcileStrandedAssignedIssues();

    // Both rows reached the agent-evaluation site, so the roster question was genuinely
    // asked twice. Asserted separately from the counters below because
    // `agentInvokabilityEvaluated` sizes the population that pays, and a fixture that
    // stopped reaching this site would otherwise satisfy `liveReads === 1` vacuously at 0.
    expect(result.agentInvokabilityEvaluated).toBeGreaterThanOrEqual(2);
    // Asked of the database exactly once; every candidate after the first is served from
    // the memo. `liveReads === 1` goes red if the sweep stops passing it (that path reads
    // N live and 0 hits), `memoHits` is what the memo removed.
    expect(result.agentRosterMemoLiveReads).toBe(1);
    expect(result.agentRosterMemoHits).toBeGreaterThanOrEqual(1);
  });

  it("schedules a provider-quota monitor for the original assignee without creating recovery work", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      error: "You've hit your usage limit for GPT-5. Try again at 12:00 AM (UTC).",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.providerQuotaMonitored).toBe(1);
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_progress",
      assigneeAgentId: coderId,
      monitorScheduledBy: "assignee",
      monitorNotes: "Provider usage quota reached; retry the original assignee at the provider reset time.",
    });
    expect(updatedIssue?.monitorNextCheckAt).toBeInstanceOf(Date);
    // PEN-3803: this arm used to pass `maxAttempts: null`, relying on the
    // arm-time validator never applying the scheduler's default ceiling. That
    // escape is gone (an arm the scheduler would clear is now refused 422), and
    // this call site has no error boundary, so the arm declares an explicit
    // budget above the attempts already made instead. On a never-polled row
    // that is exactly the fleet ceiling — same effective leash as before, now
    // recorded on the policy where a reader can see it.
    expect(updatedIssue?.executionPolicy).toMatchObject({
      monitor: {
        serviceName: "AI provider quota",
        externalRef: runId,
        maxAttempts: renewedIssueMonitorMaxAttempts(0),
        recoveryPolicy: "wake_owner",
      },
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun).toMatchObject({ errorCode: "provider_quota" });
    expect(updatedRun?.resultJson).toMatchObject({ errorFamily: "provider_quota" });
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();

    const secondResult = await recovery.reconcileStrandedAssignedIssues();
    expect(secondResult).toMatchObject({ providerQuotaMonitored: 0, skipped: 1 });
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
  });

  it("schedules another provider-quota monitor after a prior quota monitor fired", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const previousQuotaNotes = "Provider usage quota reached; retry the original assignee after the default recovery backoff.";
    const { fingerprint, source } = computeIssueMonitorGateFingerprint({ notes: previousQuotaNotes });
    await db.update(issues).set({
      monitorAttemptCount: 1,
      monitorLastTriggeredAt: new Date("2026-07-15T20:30:00.000Z"),
      monitorNotes: previousQuotaNotes,
      monitorScheduledBy: "assignee",
      executionState: {
        status: "idle",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: null,
        currentParticipant: null,
        returnAssignee: null,
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        monitor: {
          status: "triggered",
          nextCheckAt: null,
          lastTriggeredAt: "2026-07-15T20:30:00.000Z",
          attemptCount: 1,
          notes: previousQuotaNotes,
          scheduledBy: "assignee",
          kind: "external_service",
          serviceName: "AI provider quota",
          externalRef: "previous-run",
          timeoutAt: null,
          maxAttempts: null,
          recoveryPolicy: "wake_owner",
          gateSignals: null,
          gateFingerprint: fingerprint,
          gateSource: source,
          convergenceCount: 3,
          clearedAt: null,
          clearReason: null,
        },
      },
    }).where(eq(issues.id, sourceIssueId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T21:00:00.000Z"),
      finishedAt: new Date("2026-07-15T21:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.providerQuotaMonitored).toBe(1);
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue?.status).toBe("in_progress");
    expect(updatedIssue?.monitorNextCheckAt).toBeInstanceOf(Date);
    // PEN-3803: the renewal is computed from the attempts this row has ALREADY
    // made (seeded at 1 above), not from zero — that is what keeps the grant
    // strictly above the count and therefore acceptable to the arm.
    expect(updatedIssue?.executionPolicy).toMatchObject({
      monitor: {
        maxAttempts: renewedIssueMonitorMaxAttempts(1),
        externalRef: runId,
      },
    });
  });

  it("skips provider-quota monitor scheduling for todo issues without aborting reconciliation", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, sourceIssueId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ providerQuotaMonitored: 0, skipped: 1 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "todo",
      assigneeAgentId: coderId,
      monitorNextCheckAt: null,
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("adapter_failed");
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  // BLO-28931. The candidate loop had no per-issue error boundary, so any throw from
  // one issue's reconcile body propagated out of the entire sweep. Candidates are
  // ordered (companyId, assigneeAgentId, createdAt, id), which made the
  // surviving-vs-dropped split deterministic rather than random: every candidate after
  // the first thrower was silently left unreconciled, on every tick, for as long as
  // that issue kept throwing. The counters could not show it either -- unreached
  // candidates are simply absent from `issueIds` rather than counted as skipped or
  // failed, so a truncated sweep was indistinguishable from a clean one.
  it("continues reconciling later candidates when one issue's reconcile body throws", async () => {
    const { companyId, coderId, sourceIssueId, prefix } = await seedCompany();
    const laterIssueIds = [randomUUID(), randomUUID()];
    await db
      .update(issues)
      .set({ createdAt: new Date("2026-07-26T10:00:00.000Z") })
      .where(eq(issues.id, sourceIssueId));
    await db.insert(issues).values(
      laterIssueIds.map((id, index) => ({
        id,
        companyId,
        title: `Later stranded candidate ${index + 1}`,
        status: "in_progress" as const,
        priority: "medium" as const,
        assigneeAgentId: coderId,
        issueNumber: index + 2,
        identifier: `${prefix}-${index + 2}`,
        createdAt: new Date(`2026-07-26T1${index + 1}:00:00.000Z`),
      })),
    );
    for (const issueId of [sourceIssueId, ...laterIssueIds]) {
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId: coderId,
        invocationSource: "automation",
        status: "failed",
        error: "External lifecycle Job is missing while heartbeat run is still running",
        errorCode: "job_missing",
        resultJson: { externalLifecycleRecovery: { adapterInvocationStarted: true } },
        contextSnapshot: { issueId },
        startedAt: new Date("2026-07-26T13:45:00.000Z"),
        finishedAt: new Date("2026-07-26T13:52:00.000Z"),
      });
    }
    // Throw on the first wake only. Keyed on call order rather than on a named
    // internal call site, so this asserts the loop boundary itself and does not pin
    // the escalation path's current internals. Candidate ordering guarantees the
    // first call belongs to the first candidate.
    const enqueueWakeup = vi.fn(async () => {
      if (enqueueWakeup.mock.calls.length === 1) {
        throw new Error("synthetic non-409 failure raised by the first candidate");
      }
      return null;
    });
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.reconcileErrors).toBe(1);
    expect(result.escalated).toBe(2);
    expect(result.issueIds).toEqual(expect.arrayContaining(laterIssueIds));
    expect(result.issueIds).not.toContain(sourceIssueId);
    expect(enqueueWakeup).toHaveBeenCalledTimes(3);
    // The boundary sits outside every transaction on this path -- no `db.transaction`
    // appears lexically in the loop body, and the escalation's own transaction has
    // already committed by the time the wake is enqueued. So all three candidates hold
    // a committed recovery action and catching here converted nothing atomic into a
    // partial commit. The thrower's action-committed-but-wake-not-enqueued state is
    // pre-existing sequencing in that path, unchanged by the error boundary; it is
    // asserted here so a future move of the wake inside the transaction is caught.
    const actions = await db.select().from(issueRecoveryActions);
    expect(actions.map((action) => action.sourceIssueId).sort()).toEqual(
      [sourceIssueId, ...laterIssueIds].sort(),
    );
  });

  // PEN-2791. The sweep counted five attendance paths -- live run, deferred execution
  // wake, pending wake interaction, active monitor, unresolved blocker -- and none of
  // them was an external event wake. That put two platform controls in contradiction:
  // the convergence guard's whole job, against a gate it cannot move, is to stop
  // re-arming and clear `monitorNextCheckAt`, and on an issue with no blockers that
  // column WAS the only durable path. The guard behaving correctly is exactly what made
  // the row seizable, so an assignee reasoning correctly about when not to poll was the
  // assignee most likely to lose its issue.
  //
  // Reproduced from PEN-2370 (2026-09-01): a `stranded_assigned_issue` action moved a
  // `critical` security row from `in_progress` to `blocked` and took it from its owner,
  // on an evidence block naming no fault -- `latestRunStatus: succeeded`,
  // `latestRunErrorCode: null`, `infraClassCause: false` -- so it fired on the absence of
  // a counted path, not on a failure. (Those action-record fields are quoted from the
  // issue; the recovery-action API is not readable from an agent seat.) Directly
  // re-measured on the row itself: its monitor was cleared with `monitorAttemptCount: 8`
  // and it carried two `ready_for_review` PR work products written by the same webhook
  // that had already woken that owner from those PRs earlier the same day.
  // Shared by the PEN-2791 and PEN-3352 blocks below. Both measure exemptions from the
  // SAME seizable shape, so they must not seed subtly different rows -- PEN-3198's rule
  // that two gates asking one question must not answer it differently applies to the
  // fixtures that pin them just as much as to the predicates themselves.
  // The PEN-2370 shape: productive succeeded run, no monitor, no blockers. Without an
  // open PR this escalates -- which the first test below asserts, so the rest are
  // known to be measuring the exemption rather than a row that was never at risk.
  async function seedSeizableProductiveRow() {
    const seeded = await seedCompany();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "succeeded",
      livenessState: "advanced",
      startedAt: new Date(Date.now() - 45 * 60_000),
      finishedAt: new Date(Date.now() - 40 * 60_000),
      contextSnapshot: {
        issueId: seeded.sourceIssueId,
        retryReason: "issue_continuation_needed",
        source: "issue.productive_terminal_continuation_recovery",
      },
    });
    return seeded;
  }

  // The same row, except its continuation retry died on infrastructure instead of
  // exiting 0. Under the BLO-32679 ruling this population IS reached: the exemption is
  // consulted whenever the latest run never executed a model turn
  // (`isInfraFailureRun`), not only on the succeeded arm. The run below is seeded to
  // that never-executed shape, so the tests using this helper measure the exemption
  // itself rather than a row the predicate declines to look at. The one test that
  // varies it -- by giving the run real token usage -- is asserting the boundary, where
  // an interrupted turn stays seizable.
  //
  // `job_failed` specifically, because that is the sweep's own retry giving up:
  // `reconcileStrandedAssignedIssues` issues the `issue_continuation_needed`
  // continuation, the lifecycle Job exhausts its backoff, and the resulting
  // `latestRun.status = "failed"` is what disqualifies the row. Note the error code is
  // NOT in `isInfraClassStrandedFailure`, so `infraClassCause` reads false on it.
  async function seedSeizableFailedContinuationRow() {
    const seeded = await seedCompany();
    // Returned so callers that mutate this run address it by id. Scoping the update
    // by `agentId` instead would be correct only while this helper inserts exactly
    // one run for that agent -- an invariant of a shared helper two call sites away.
    const failedRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: failedRunId,
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "failed",
      // BLO-32679: `livenessState` and the usage/log pair are what
      // `isInfraFailureRun` reads, so they are the difference between a run that never
      // reached a model call and one interrupted mid-turn. Seeded to the measured
      // production shape: of 71 live `stranded_assigned_issue` actions on company
      // `aaced805` (2026-09-16), 71/71 carried `livenessState: "failed"`, and 49
      // carried null usage with logs at most 4,738 bytes against a 200,000 ceiling.
      // Leaving `livenessState` unset would make this row never-executed=false and
      // quietly turn the exemption test below into a test of a row the predicate never
      // looks at.
      livenessState: "failed",
      usageJson: null,
      logBytes: null,
      error: "BackoffLimitExceeded: Job has reached the specified backoff limit",
      errorCode: "job_failed",
      startedAt: new Date(Date.now() - 45 * 60_000),
      finishedAt: new Date(Date.now() - 40 * 60_000),
      contextSnapshot: {
        issueId: seeded.sourceIssueId,
        retryReason: "issue_continuation_needed",
        source: "issue.productive_terminal_continuation_recovery",
      },
    });
    return { ...seeded, failedRunId };
  }

  async function sweep() {
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    return recovery.reconcileStrandedAssignedIssues();
  }

  // Built through the real producer, not hand-written literals: the predicate filters
  // on the webhook's metadata source and system source-trust, so if either constant
  // moves, this seeding moves with it and a stale filter fails loudly instead of
  // silently matching nothing.
  //
  // Shared by the PEN-2791 and BLO-38061 blocks below, for the same reason
  // `seedSeizableProductiveRow` is shared: both measure exemptions keyed off the SAME
  // work-product row, and PEN-3198's rule that two gates asking one question must not
  // answer it differently applies to the fixtures that pin them too.
  async function insertPullRequestWorkProduct(input: {
    companyId: string;
    issueId: string;
    prNumber: number;
    merged?: boolean;
    updatedAt?: Date;
    /** Simulates a hand-created row: no webhook metadata, no system source-trust. */
    handCreated?: boolean;
    /**
     * BLO-38061. The identifiers the PR OWNS, as the webhook resolved them. Omitting the
     * key reproduces a row written before the field existed — the shape every PEN-2791
     * test seeds, and the one that must stay exempt.
     */
    owningIdentifiers?: readonly string[] | null;
    /**
     * BLO-38061. Deletes `owningIdentifiers` from the built metadata entirely, which is
     * NOT the same row as passing `null`. The current producer always emits the key with
     * an explicit JSON `null`, so `metadata->'owningIdentifiers'` yields `'null'::jsonb`
     * and `jsonb_typeof` returns the STRING `'null'`. A row written before the field
     * existed has no key at all, `->` yields SQL NULL, and `jsonb_typeof` returns SQL
     * NULL — which is what the predicate's `coalesce(..., 'null')` exists to normalise.
     * Seeding only the producer's shape would leave that coalesce untested, and 15 of the
     * 167 open PR work products measured on 2026-09-29 are exactly this older shape.
     */
    stripOwningIdentifiersKey?: boolean;
  }) {
    const fields = buildPullRequestWorkProductFields({
      repoFullName: "Blockcast/paperclip",
      prNumber: input.prNumber,
      prTitle: "Scrub secret material from k8s MCP responses",
      prUrl: `https://github.com/Blockcast/paperclip/pull/${input.prNumber}`,
      headSha: "0b11256d0a5dccad3d26bb9756d02294c231988f",
      prBranch: "security/scrub-k8s-mcp-env",
      prDraft: false,
      prMerged: input.merged === true,
      prUpdatedAt: new Date().toISOString(),
      action: input.merged === true ? "closed" : "synchronize",
      owningIdentifiers: input.owningIdentifiers,
    });
    const metadata = { ...fields.metadata };
    if (input.stripOwningIdentifiersKey) delete metadata.owningIdentifiers;
    await db.insert(issueWorkProducts).values({
      companyId: input.companyId,
      issueId: input.issueId,
      provider: "github",
      type: "pull_request",
      externalId: fields.externalId,
      title: fields.title,
      url: fields.url,
      status: fields.status,
      metadata: input.handCreated ? null : metadata,
      sourceTrust: input.handCreated ? null : fields.sourceTrust,
      ...(input.updatedAt ? { updatedAt: input.updatedAt } : {}),
    });
    return fields;
  }

  describe("PEN-2791 open pull request as an attendance path", () => {

    it("escalates the PEN-2370 shape when no pull request is recorded (control)", async () => {
      const { sourceIssueId } = await seedSeizableProductiveRow();

      const result = await sweep();

      expect(result.escalated).toBe(1);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("blocked");
    });

    it("does not escalate while an open pull request is recorded against the issue", async () => {
      const { companyId, coderId, sourceIssueId } = await seedSeizableProductiveRow();
      const fields = await insertPullRequestWorkProduct({
        companyId,
        issueId: sourceIssueId,
        prNumber: 1583,
      });
      // Guard the guard: if the producer ever stops emitting an open status here, this
      // test would pass for the wrong reason -- the row would be terminal and the
      // exemption untested.
      expect(fields.status).toBe("ready_for_review");

      const result = await sweep();

      expect(result.escalated).toBe(0);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("in_progress");
      expect(updated?.assigneeAgentId).toBe(coderId);
      expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    });

    it("still escalates when the only recorded pull request has merged", async () => {
      const { companyId, sourceIssueId } = await seedSeizableProductiveRow();
      const fields = await insertPullRequestWorkProduct({
        companyId,
        issueId: sourceIssueId,
        prNumber: 1574,
        merged: true,
      });
      expect(fields.status).toBe("merged");

      const result = await sweep();

      // A merged PR emits no further webhook, so it is not evidence of a future wake.
      expect(result.escalated).toBe(1);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("blocked");
    });

    it("still escalates for a hand-created pull request row the webhook did not write", async () => {
      const { companyId, sourceIssueId } = await seedSeizableProductiveRow();
      await insertPullRequestWorkProduct({
        companyId,
        issueId: sourceIssueId,
        prNumber: 1581,
        handCreated: true,
      });

      // Only a row the webhook itself wrote predicts that the webhook will fire again.
      // Someone pasting a PR URL onto an issue creates no wake path at all.
      const result = await sweep();

      expect(result.escalated).toBe(1);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("blocked");
    });

    it("stops believing an open pull request that has not moved within the grace", async () => {
      const { companyId, sourceIssueId } = await seedSeizableProductiveRow();
      const graceMs = loadConfig().openPullRequestAttendanceGraceMs;
      await insertPullRequestWorkProduct({
        companyId,
        issueId: sourceIssueId,
        prNumber: 1449,
        updatedAt: new Date(Date.now() - (graceMs + 60 * 60_000)),
      });

      // An open PR proves a wake arrives when the PR next MOVES, not that one arrives on
      // a schedule. Unbounded, this disjunct would hold an abandoned PR's issue
      // `in_progress` and unattended forever -- PEN-2791's own failure, entered from the
      // other side.
      const result = await sweep();

      expect(result.escalated).toBe(1);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("blocked");
    });

    // BLO-32679. These three pin the boundary of the exemption on the OTHER axis: not
    // "which PRs count" but "which runs let the question be asked at all". The control
    // establishes the shape is seizable; the second shows a never-executed run does not
    // void a fresh PR; the third shows an executed-then-died run still does.
    it("escalates the failed-continuation shape when no pull request is recorded (control)", async () => {
      const { sourceIssueId } = await seedSeizableFailedContinuationRow();

      const result = await sweep();

      // Establishes the row is genuinely at risk, so the next test measures the
      // exemption's reach rather than a row that was never seizable.
      expect(result.escalated).toBe(1);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("blocked");
    });

    it("skips a fresh webhook-written open pull request when the latest run never executed", async () => {
      const { companyId, sourceIssueId } = await seedSeizableFailedContinuationRow();
      const fields = await insertPullRequestWorkProduct({
        companyId,
        issueId: sourceIssueId,
        prNumber: 2434,
      });
      // Guard the guard, as above: an open status is what makes this a test of the
      // exemption and not of a terminal PR.
      expect(fields.status).toBe("ready_for_review");

      const result = await sweep();

      // BLO-32679, honoured. The seeded run failed before reaching a model call, so it
      // interrupted no turn and says nothing about whether anyone will come back to the
      // issue -- only that a runtime broke. The webhook-written open PR does answer that
      // question, and is bounded by its own freshness grace (asserted above).
      //
      // Measured 2026-09-08 on company `aaced805`: 38 of 70 live
      // `stranded_assigned_issue` actions were on rows matching this exact shape and
      // were seized anyway, because the predicate was never consulted on the failed arm.
      expect(result.escalated).toBe(0);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("in_progress");
    });

    it("still escalates a fresh webhook-written open pull request when the failed run had executed", async () => {
      const { companyId, sourceIssueId, failedRunId } = await seedSeizableFailedContinuationRow();
      // The boundary the BLO-32679 ruling draws, and the reason the exemption is keyed on
      // `isInfraFailureRun` rather than on the error code. This run burned tokens before
      // dying, so a turn WAS interrupted and its intent is unknown -- and if that
      // interrupted work was what would have moved the PR, the webhook wake never comes.
      //
      // Not hypothetical: this is the one row out of 71 live actions (company
      // `aaced805`, 2026-09-16) that had executed -- 6,531 input + 3,983 output tokens,
      // 158,380 log bytes, under an `adapter_failed` code. Every error code in that
      // population, including that one, is in `ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES`, so
      // a code-keyed exemption would have suppressed recovery on a genuinely interrupted
      // turn.
      //
      // Only the usage/log pair is varied off the shared seed, NOT the error code:
      // `adapter_failed` is in `TRANSIENT_INFRA_CONTINUATION_ERROR_CODES`, so copying
      // the live row's code verbatim would route this to the bounded-retry arm and the
      // test would read `escalated: 0` for a reason that has nothing to do with the
      // predicate under test. Holding the code at the control's `job_failed` keeps
      // execution the single variable between this test and the one above.
      await db.update(heartbeatRuns)
        .set({
          usageJson: { inputTokens: 6531, outputTokens: 3983 },
          logBytes: 158380,
        })
        .where(eq(heartbeatRuns.id, failedRunId));
      const fields = await insertPullRequestWorkProduct({
        companyId,
        issueId: sourceIssueId,
        prNumber: 2434,
      });
      expect(fields.status).toBe("ready_for_review");

      const result = await sweep();

      expect(result.escalated).toBe(1);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("blocked");
    });
  });

  // BLO-38061. A third axis, orthogonal to both blocks above: not "which PRs count" and
  // not "which runs let the question be asked", but "is this PR's wake aimed at THIS
  // issue at all".
  //
  // The predicate used to treat any open PR row as proof of a wake, on the premise that
  // whoever holds the row is by construction the actor the webhook will wake. That is
  // false. `routes/github-webhook.ts` writes a PR work product for EVERY issue the PR
  // references — the row is evidence about the PR, not a wake — but narrows the author
  // wake to `matched.filter((m) => owning.includes(m.identifier))`, and drops it outright
  // (`suppressionReason: "no_owning_reference"`) when the owning set is empty. So a row
  // mentioned by somebody else's PR was exempted from seizure while nothing would ever
  // wake it: a silent strand, which is the expensive direction and the same one BLO-32679
  // produced from the opposite side.
  //
  // Measured on company `aaced805` 2026-09-29 across 494 inbox rows: 116 satisfied every
  // other clause of the predicate, of which 82 (71%) were genuinely owned and 34 (29%)
  // were not — 32 mention-only plus 2 carrying an authoritative empty owner set.
  describe("BLO-38061 an open pull request must OWN the issue to be an attendance path", () => {
    // Seeds the PEN-2370-shaped seizable row and hangs one fresh, open, webhook-written PR
    // off it, varying ONLY the recorded owning set. Every other clause of the predicate is
    // held at its exempting value, so the owning set is the single variable across the
    // four tests below and each one measures the new clause rather than a row that was
    // never at risk (the control for which is the first test in the PEN-2791 block).
    async function sweepWithOwners(
      resolveOwners: (seeded: { prefix: string; identifier: string }) =>
        readonly string[] | null | undefined,
      options: { stripOwningIdentifiersKey?: boolean } = {},
    ) {
      const seeded = await seedSeizableProductiveRow();
      const identifier = seeded.sourceIssue.identifier!;
      const owningIdentifiers = resolveOwners({ prefix: seeded.prefix, identifier });
      const fields = await insertPullRequestWorkProduct({
        companyId: seeded.companyId,
        issueId: seeded.sourceIssueId,
        prNumber: 2087,
        // Spread rather than passed, so `undefined` reaches the producer as an ABSENT key
        // — the legacy shape — instead of an explicit undefined that would read the same
        // here but not in every caller.
        ...(owningIdentifiers === undefined ? {} : { owningIdentifiers }),
        ...options,
      });
      // Guard the guard, as in the PEN-2791 block: if the producer ever stops emitting an
      // open status, these pass for the wrong reason — a terminal row, not the owner
      // clause.
      expect(fields.status).toBe("ready_for_review");
      const result = await sweep();
      // ⚠️ THE LOAD-BEARING ASSERTION, and it is not defensive tidying. The sweep catches
      // per-candidate errors and counts them in `reconcileErrors` (see the boundary added
      // after a single thrower silently truncated every later candidate), so a query that
      // THROWS produces `escalated: 0` — indistinguishable at the call site from a row
      // that was deliberately exempted. While writing this block a malformed cast made the
      // predicate throw on every candidate, and the two exemption tests below passed
      // anyway, measuring nothing. Assert the sweep actually ran before reading its
      // verdict.
      expect(result.reconcileErrors).toBe(0);
      const [updated] = await db.select().from(issues).where(eq(issues.id, seeded.sourceIssueId));
      return { ...seeded, result, updated };
    }

    it("exempts a row whose open pull request names it as an owner", async () => {
      const { result, updated, coderId } = await sweepWithOwners(({ identifier }) => [identifier]);

      expect(result.escalated).toBe(0);
      expect(updated?.status).toBe("in_progress");
      expect(updated?.assigneeAgentId).toBe(coderId);
      expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    });

    it("seizes a row whose open pull request names ONLY another issue", async () => {
      // The 32-row bucket, and the defect itself. Every clause the predicate used to check
      // is satisfied — the PR is open, fresh and webhook-written — but its author wake is
      // addressed to `-2`, so this row is dark and must not be spared.
      const { result, updated } = await sweepWithOwners(({ prefix }) => [`${prefix}-2`]);

      expect(result.escalated).toBe(1);
      expect(updated?.status).toBe("blocked");
    });

    it("seizes a row whose open pull request recorded an authoritative EMPTY owner set", async () => {
      // The 2-row bucket, and the one the null arm below must never be collapsed into. An
      // empty ARRAY means the webhook resolved ownership and found none in the branch,
      // title or labeled body — exactly the `no_owning_reference` case where it drops the
      // author wake outright. Absence of the field is a different claim entirely.
      const { result, updated } = await sweepWithOwners(() => []);

      expect(result.escalated).toBe(1);
      expect(updated?.status).toBe("blocked");
    });

    it("still exempts a row whose open pull request recorded NO owner set at all", async () => {
      // The null arm, asserted on its own because it is the one that must NOT change.
      // `owningIdentifiers` is absent on rows written before the field existed, and
      // absence is evidence of nothing — seizing on it would be the same
      // reasoning-from-absence error this whole family of predicates exists to avoid.
      // Distinguished from the empty array above only by `jsonb_typeof`, which is what
      // makes that operator load-bearing rather than defensive.
      //
      // This is the CURRENT producer's null: the key is present carrying JSON `null`.
      const { result, updated, coderId } = await sweepWithOwners(() => undefined);

      expect(result.escalated).toBe(0);
      expect(updated?.status).toBe("in_progress");
      expect(updated?.assigneeAgentId).toBe(coderId);
    });

    it("still exempts a row written before `owningIdentifiers` existed at all", async () => {
      // The same claim as above but the OTHER null shape, and the two are not
      // interchangeable in SQL: a present-but-JSON-null key makes `jsonb_typeof` return
      // the string 'null', while a missing key makes it return SQL NULL, which would
      // render the whole disjunct NULL and silently drop the row from the exemption.
      // `coalesce(..., 'null')` is what collapses them, and without a test on this shape
      // that coalesce has no failing mutation. 15 of the 167 open PR work products
      // measured on 2026-09-29 predate the field, so this is a live population, not a
      // hypothetical one.
      const { result, updated, coderId } = await sweepWithOwners(
        () => undefined,
        { stripOwningIdentifiersKey: true },
      );

      expect(result.escalated).toBe(0);
      expect(updated?.status).toBe("in_progress");
      expect(updated?.assigneeAgentId).toBe(coderId);
    });
  });

  // PEN-3352. PEN-2791 gave an open PR a durable attendance path; a pending board
  // approval — the same class of object, a human gate on a queue measured in days — got
  // none. So a row whose only gate was a board card had the monitor as its sole path,
  // and the convergence guard retiring that monitor (correctly, against a gate the
  // assignee cannot move) is what made the row seizable.
  //
  // Live instance PEN-2727, seized 2026-09-17T12:56:20Z with `latestRunStatus:
  // succeeded` and `latestRunErrorCode: null` while linked to pending approval
  // `71e27d35`.
  //
  // The tests below are deliberately weighted toward the NEGATIVE cases, because the
  // hazard in this change is over-exemption: a row protected from seizure whose decision
  // wake goes to some other agent is darker than one that gets seized, not safer.
  describe("PEN-3352 pending board approval as an attendance path", () => {
    async function insertBoardApproval(input: {
      companyId: string;
      issueId: string | null;
      requestedByAgentId: string | null;
      status?: string;
      createdAt?: Date;
      updatedAt?: Date;
    }) {
      const approvalId = randomUUID();
      // `updated_at` follows `created_at` unless a caller moves it deliberately. Both
      // columns are `defaultNow()`, so the real insert path leaves them EQUAL at filing
      // and only `resubmit` separates them — back-dating `created_at` alone would seed a
      // row production cannot produce (filed two weeks ago, touched a moment ago) and
      // would make every aged-out test silently assert nothing once the predicate reads
      // `GREATEST(created_at, updated_at)`. Caught exactly that way: the pre-existing
      // grace test went green-to-red on the predicate change, because the fixture, not
      // the code, was wrong.
      const stamp = input.updatedAt ?? input.createdAt;
      await db.insert(approvals).values({
        id: approvalId,
        companyId: input.companyId,
        type: "request_board_approval",
        requestedByAgentId: input.requestedByAgentId,
        status: input.status ?? "pending",
        payload: { title: "Authorize the seat purchase" },
        ...(input.createdAt ? { createdAt: input.createdAt } : {}),
        ...(stamp ? { updatedAt: stamp } : {}),
      });
      // `issueId: null` seeds a card that exists but is linked to nothing, so the
      // issue-scoping clause can be measured without the link row confounding it.
      if (input.issueId) {
        await db.insert(issueApprovals).values({
          companyId: input.companyId,
          issueId: input.issueId,
          approvalId,
        });
      }
      return approvalId;
    }

    it("escalates the board-gated shape when no approval is linked (control)", async () => {
      const { sourceIssueId } = await seedSeizableProductiveRow();

      const result = await sweep();

      // Establishes the row is genuinely seizable, so every test below measures the
      // exemption rather than a row that was never at risk.
      expect(result.escalated).toBe(1);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("blocked");
    });

    it("does not escalate when the assignee's own pending board approval is linked", async () => {
      const { companyId, coderId, sourceIssueId } = await seedSeizableProductiveRow();
      await insertBoardApproval({
        companyId,
        issueId: sourceIssueId,
        requestedByAgentId: coderId,
      });

      const result = await sweep();

      // `approval-resolution.ts` wakes `requestedByAgentId` on approve, reject AND
      // revision-requested, and all three reasons are in
      // `RUNNING_ISSUE_WAKE_REASONS_REQUIRING_FOLLOWUP`, so the decision reaches this
      // agent even if a run is in flight when it lands.
      expect(result.escalated).toBe(0);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("in_progress");
      expect(updated?.assigneeAgentId).toBe(coderId);
      expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    });

    it("still escalates when the pending approval was filed by a different agent", async () => {
      const { companyId, managerId, coderId, sourceIssueId } = await seedSeizableProductiveRow();
      await insertBoardApproval({
        companyId,
        issueId: sourceIssueId,
        requestedByAgentId: managerId,
      });

      const result = await sweep();

      // THE case this predicate exists to get right, and the one a copy of the PR path
      // would get wrong. The PR webhook wakes the issue's assignee, so that predicate can
      // ignore identity; an approval decision wakes the REQUESTER. Measured 2026-09-17,
      // 8 of 20 linked (approval, issue) pairs in the reference company had requester !=
      // assignee — including PEN-2727 itself. Exempting this row would protect it from
      // recovery while leaving it genuinely dark.
      expect(result.escalated).toBe(1);
      expect(coderId).not.toBe(managerId);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("blocked");
    });

    it("still escalates for a pending approval with no requesting agent", async () => {
      const { companyId, sourceIssueId } = await seedSeizableProductiveRow();
      await insertBoardApproval({
        companyId,
        issueId: sourceIssueId,
        requestedByAgentId: null,
      });

      // `queueRequesterWake` returns immediately without a requester agent, so a
      // board- or system-filed card (every `budget_override_required` row) predicts no
      // agent wake at all. Same shape as the hand-created PR row above: a claim that
      // someone is waiting is not evidence that anyone will be woken.
      const result = await sweep();

      expect(result.escalated).toBe(1);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("blocked");
    });

    it("still escalates once the approval has been decided", async () => {
      const { companyId, coderId, sourceIssueId } = await seedSeizableProductiveRow();
      await insertBoardApproval({
        companyId,
        issueId: sourceIssueId,
        requestedByAgentId: coderId,
        status: "approved",
      });

      // A decided card has already spent its wake. Mirrors the merged-PR case: the
      // external event source has nothing further to emit.
      const result = await sweep();

      expect(result.escalated).toBe(1);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("blocked");
    });

    it("still escalates for a revision-requested approval", async () => {
      const { companyId, coderId, sourceIssueId } = await seedSeizableProductiveRow();
      await insertBoardApproval({
        companyId,
        issueId: sourceIssueId,
        requestedByAgentId: coderId,
        status: "revision_requested",
      });

      // Deliberately narrower than the issue-graph liveness classifier, which counts
      // `pending` and `revision_requested` alike. That gate asks "does anything own the
      // next action" — and a revision request is owned, by the requester. This gate asks
      // "will an external event wake this agent", and the board has already answered:
      // the next move is the assignee resubmitting, not an event arriving.
      const result = await sweep();

      expect(result.escalated).toBe(1);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("blocked");
    });

    it("stops believing a pending approval that has aged past the grace", async () => {
      const { companyId, coderId, sourceIssueId } = await seedSeizableProductiveRow();
      const graceMs = loadConfig().pendingBoardApprovalAttendanceGraceMs;
      await insertBoardApproval({
        companyId,
        issueId: sourceIssueId,
        requestedByAgentId: coderId,
        createdAt: new Date(Date.now() - (graceMs + 60 * 60_000)),
      });

      // The bound is the load-bearing half, exactly as on the PR path. Unbounded, this
      // disjunct would hold the issue of a card nobody will ever decide `in_progress`
      // and unattended forever — PEN-2791's own failure entered from the other side, and
      // the reason `kind: "external_service"` (which is exempt from the convergence
      // guard outright) is not the right escape hatch for a human gate.
      const result = await sweep();

      expect(result.escalated).toBe(1);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("blocked");
    });

    it("keeps believing a stale-filed approval that was resubmitted inside the grace", async () => {
      const { companyId, coderId, sourceIssueId } = await seedSeizableProductiveRow();
      const graceMs = loadConfig().pendingBoardApprovalAttendanceGraceMs;
      await insertBoardApproval({
        companyId,
        issueId: sourceIssueId,
        requestedByAgentId: coderId,
        // Filed well outside the grace, revision-requested, then resubmitted an hour ago.
        // `resubmit` is the one writer that returns a row to `pending` while moving
        // `updated_at` and leaving `created_at` at the original filing instant, so this is
        // the exact shape that `created_at`-only bounding got wrong: a fresh board
        // decision is owed, and the row would have read as a two-week-old dead card.
        createdAt: new Date(Date.now() - (graceMs + 7 * 24 * 60 * 60_000)),
        updatedAt: new Date(Date.now() - 60 * 60_000),
      });

      const result = await sweep();

      expect(result.escalated).toBe(0);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("in_progress");
    });

    it("keeps believing a card the real resubmit path returned to pending", async () => {
      const { companyId, coderId, sourceIssueId } = await seedSeizableProductiveRow();
      const graceMs = loadConfig().pendingBoardApprovalAttendanceGraceMs;
      const filedAt = new Date(Date.now() - (graceMs + 7 * 24 * 60 * 60_000));
      const approvalId = await insertBoardApproval({
        companyId,
        issueId: sourceIssueId,
        requestedByAgentId: coderId,
        createdAt: filedAt,
      });

      // The test above hand-writes the post-resubmit shape; this one DRIVES it through the
      // real producers, because the shape is only meaningful if production can still make
      // it. That is a cross-module invariant — the predicate lives in `recovery/service.ts`
      // and the writers in `services/approvals.ts` — and a hand-written fixture cannot fail
      // when the writers change underneath it.
      //
      // What this pins, verified by breaking each one and watching it go red: `created_at`
      // survives the round trip (so the aged-out tests above keep measuring something), and
      // the real two-step chain yields a row this predicate exempts.
      //
      // What it does NOT pin, stated because the obvious reading is wrong: it does not
      // catch `resubmit` ceasing to move `updated_at`. Measured — patch that write out and
      // this test still passes, because `requestRevision` moved `updated_at` one step
      // earlier and `GREATEST()` is already fresh. Freshness on a resubmitted row is
      // produced by the revision→resubmit chain JOINTLY, not by `resubmit` alone, so no
      // single-writer test can pin it.
      //
      // Residual hazard, deliberately left visible rather than papered over: a NEW writer
      // that bumps `updated_at` on a row it leaves `pending` would silently widen this
      // exemption by up to the full grace, and nothing here would catch it. The live
      // near-miss is `services/agents.ts`, which edits `payload` on rows explicitly scoped
      // to `pending` and is harmless for one reason only — it omits `updatedAt`.
      await approvalService(db).requestRevision(approvalId, "board-user", "Needs a cost line.");
      const resubmitted = await approvalService(db).resubmit(approvalId);

      // Guard the premise before measuring the behaviour, so a change to the producers
      // fails HERE with a legible cause rather than as an unexplained escalation count.
      expect(resubmitted.status).toBe("pending");
      expect(resubmitted.createdAt.getTime()).toBe(filedAt.getTime());
      expect(resubmitted.updatedAt.getTime()).toBeGreaterThan(filedAt.getTime());

      // The approval path must be the ONLY thing exempting this row, or the assertion
      // below would pass for a reason this test does not name. `services/approvals.ts`
      // never writes `agent_wakeup_requests` — wakes are queued from
      // `approval-resolution.ts`, which these two methods do not call — so this should be
      // empty, and it is asserted rather than assumed so a future wake-on-resubmit cannot
      // quietly take over as the thing keeping the row alive.
      const queuedWakes = await db
        .select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.companyId, companyId));
      expect(queuedWakes).toHaveLength(0);

      const result = await sweep();

      expect(result.escalated).toBe(0);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("in_progress");
    });

    /**
     * PEN-6322. This closes the residual the test above names as "deliberately left
     * visible": a NEW writer that bumps `updated_at` on a row it leaves `pending`
     * silently widens the exemption by up to the full grace. That writer shipped --
     * `updatePayload`, the in-place payload correction behind `PATCH /approvals/{id}`.
     *
     * An in-place correction exists precisely so a filer can fix stale evidence WITHOUT
     * moving the card in the queue, so it is NOT a fresh board-owned wait and must not
     * buy another grace window. Before the fix this row read as attended for up to 14
     * days on a decision that may not be coming.
     *
     * Driven through the real writer rather than hand-seeded, for the reason the
     * resubmit test above gives: the shape is only meaningful if production can still
     * make it, and a fixture cannot fail when the writer changes underneath it.
     */
    it("stops believing a stale-filed approval that was only corrected IN PLACE", async () => {
      const { companyId, coderId, sourceIssueId } = await seedSeizableProductiveRow();
      const graceMs = loadConfig().pendingBoardApprovalAttendanceGraceMs;
      const filedAt = new Date(Date.now() - (graceMs + 7 * 24 * 60 * 60_000));
      const approvalId = await insertBoardApproval({
        companyId,
        issueId: sourceIssueId,
        requestedByAgentId: coderId,
        createdAt: filedAt,
      });

      const edited = await approvalService(db).updatePayload(
        approvalId,
        { corrected: "in place" },
        { agentId: coderId },
      );

      // Guard the premise before measuring the behaviour, so a change to the writer
      // fails HERE with a legible cause rather than as an unexplained escalation count.
      // The card is still pending, still filed outside the grace, and its `updated_at`
      // is now fresh -- which is exactly what used to exempt it.
      expect(edited.status).toBe("pending");
      expect(edited.createdAt.getTime()).toBe(filedAt.getTime());
      expect(edited.updatedAt.getTime()).toBeGreaterThan(filedAt.getTime());
      expect(edited.payloadEditedAt).not.toBeNull();
      expect(edited.updatedAt.getTime()).toBe(edited.payloadEditedAt!.getTime());

      const result = await sweep();

      expect(result.escalated).toBe(1);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("blocked");
    });

    it("does not exempt a row whose fresh approval is linked to a different issue", async () => {
      const { companyId, coderId, sourceIssueId } = await seedSeizableProductiveRow();
      // Same company, same requester, same `pending` status, inside the grace — differing
      // only in that no `issue_approvals` row ties it to this issue. Without the
      // `issueApprovals.issueId` clause this would be an AGENT-level exemption: one open
      // card would shield every issue that agent holds. This test is what keeps the
      // exemption issue-level.
      await insertBoardApproval({
        companyId,
        issueId: null,
        requestedByAgentId: coderId,
      });

      const result = await sweep();

      expect(result.escalated).toBe(1);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("blocked");
    });

    it("does not escalate a fresh pending approval when the latest run never executed", async () => {
      const { companyId, coderId, sourceIssueId } = await seedSeizableFailedContinuationRow();
      await insertBoardApproval({
        companyId,
        issueId: sourceIssueId,
        requestedByAgentId: coderId,
      });

      const result = await sweep();

      // Follows the PR path onto the BLO-32679 gate rather than staying on the
      // succeeded-only one. That ruling landed while this branch was open and the earlier
      // revision of this test pre-committed to flipping with it, precisely so the two
      // gates stay one policy (PEN-3198). The argument transfers unchanged: a run that
      // never reached a model call cannot have decided a board card, so a card that was
      // pending before it started is still pending after — the run is evidence about the
      // runtime, not about attendance.
      expect(result.escalated).toBe(0);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("in_progress");
    });

    it("still escalates an aged-out approval when the latest run never executed", async () => {
      const { companyId, coderId, sourceIssueId } = await seedSeizableFailedContinuationRow();
      const graceMs = loadConfig().pendingBoardApprovalAttendanceGraceMs;
      await insertBoardApproval({
        companyId,
        issueId: sourceIssueId,
        requestedByAgentId: coderId,
        createdAt: new Date(Date.now() - (graceMs + 60 * 60_000)),
      });

      // The grace is what makes admitting this disjunct onto the infra-failure gate
      // bounded rather than an unbounded belief. Pinned separately from the succeeded-arm
      // grace test because the two gates are different call sites and only a test proves
      // the bound travelled with the disjunct.
      const result = await sweep();

      expect(result.escalated).toBe(1);
      const [updated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(updated?.status).toBe("blocked");
    });
  });

  it("does not create takeover recovery when a quota monitor cannot be scheduled", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, sourceIssueId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ providerQuotaMonitored: 0, skipped: 1 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_review",
      assigneeAgentId: coderId,
      monitorNextCheckAt: null,
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("adapter_failed");
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("schedules a quota monitor for a cross-agent active review participant", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const stageId = randomUUID();
    await db.update(issues).set({
      status: "in_review",
      assigneeAgentId: coderId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: managerId, userId: null }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: managerId, userId: null },
        returnAssignee: { type: "agent", agentId: coderId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, sourceIssueId));
    const [reviewIssueBeforeRecovery] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(reviewIssueBeforeRecovery).toMatchObject({
      assigneeAgentId: coderId,
      executionState: {
        currentParticipant: { type: "agent", agentId: managerId },
        returnAssignee: { type: "agent", agentId: coderId },
      },
    });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: managerId,
      invocationSource: "automation",
      status: "failed",
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId, executionStage: { stageId, stageType: "review" } },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ providerQuotaMonitored: 1, reviewParticipantRequeued: 0 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_review",
      assigneeAgentId: coderId,
      monitorNextCheckAt: expect.any(Date),
      monitorNotes: "Provider usage quota reached; retry the active review participant after the default recovery backoff.",
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("provider_quota");
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("does not restamp an in_review quota monitor when the assignee has a newer terminal run", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const stageId = randomUUID();
    await db.update(issues).set({
      status: "in_review",
      assigneeAgentId: coderId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: managerId, userId: null }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: managerId, userId: null },
        returnAssignee: { type: "agent", agentId: coderId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, sourceIssueId));
    const participantRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: participantRunId,
      companyId,
      agentId: managerId,
      invocationSource: "automation",
      status: "failed",
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId, executionStage: { stageId, stageType: "review" } },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const firstResult = await recovery.reconcileStrandedAssignedIssues();

    expect(firstResult).toMatchObject({ providerQuotaMonitored: 1 });
    const [monitoredIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    const firstNextCheckAt = monitoredIssue?.monitorNextCheckAt;
    expect(firstNextCheckAt).toBeInstanceOf(Date);
    expect(monitoredIssue?.executionPolicy).toMatchObject({
      monitor: {
        serviceName: "AI provider quota",
        externalRef: participantRunId,
      },
    });

    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: coderId,
      invocationSource: "automation",
      status: "failed",
      error: "Stale assignee wake fired after the issue entered review.",
      errorCode: "issue_assignee_changed",
      startedAt: new Date("2026-07-15T20:02:00.000Z"),
      finishedAt: new Date("2026-07-15T20:03:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });

    const secondResult = await recovery.reconcileStrandedAssignedIssues();

    expect(secondResult).toMatchObject({ providerQuotaMonitored: 0, skipped: 1 });
    const [unchangedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(unchangedIssue?.monitorNextCheckAt?.getTime()).toBe(firstNextCheckAt?.getTime());
    expect(unchangedIssue?.executionPolicy).toMatchObject({
      monitor: {
        serviceName: "AI provider quota",
        externalRef: participantRunId,
      },
    });
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("classifies review recovery from the active participant run instead of a newer assignee run", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const stageId = randomUUID();
    await db.update(issues).set({
      status: "in_review",
      assigneeAgentId: coderId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: managerId, userId: null }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: managerId, userId: null },
        returnAssignee: { type: "agent", agentId: coderId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, sourceIssueId));
    const participantRunId = randomUUID();
    const assigneeRunId = randomUUID();
    await db.insert(heartbeatRuns).values([{
      id: participantRunId,
      companyId,
      agentId: managerId,
      invocationSource: "automation",
      status: "failed",
      error: "review process exited unexpectedly",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId, executionStage: { stageId, stageType: "review" } },
    }, {
      id: assigneeRunId,
      companyId,
      agentId: coderId,
      invocationSource: "automation",
      status: "failed",
      error: "You've hit your usage limit. Try again at 11:00 PM (UTC)",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:02:00.000Z"),
      finishedAt: new Date("2026-07-15T20:03:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    }]);
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() } as never));
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ providerQuotaMonitored: 0, reviewParticipantRequeued: 1 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_review",
      assigneeAgentId: coderId,
      monitorNextCheckAt: null,
    });
    const [assigneeRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, assigneeRunId));
    expect(assigneeRun?.errorCode).toBe("adapter_failed");
    expect(enqueueWakeup).toHaveBeenCalledWith(managerId, expect.objectContaining({
      reason: "execution_review_participant_recovery",
      payload: expect.objectContaining({ issueId: sourceIssueId, retryOfRunId: participantRunId }),
    }));
  });

  it("blocks a cross-agent review participant with incomplete configuration", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const stageId = randomUUID();
    await db.update(issues).set({
      status: "in_review",
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: managerId, userId: null }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: managerId, userId: null },
        returnAssignee: { type: "agent", agentId: coderId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, sourceIssueId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: managerId,
      invocationSource: "automation",
      status: "failed",
      error: "model_not_found: requested review model does not exist",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId, executionStage: { stageId, stageType: "review" } },
    });
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() } as never));
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ escalated: 1, reviewParticipantRequeued: 0 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "blocked",
      assigneeAgentId: managerId,
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("configuration_incomplete");
    const [action] = await db.select().from(issueRecoveryActions);
    expect(action).toMatchObject({
      sourceIssueId,
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      cause: "configuration_incomplete",
      recoveryIssueId: null,
    });
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("uses the default quota backoff when the provider does not state a reset time", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.providerQuotaMonitored).toBe(1);
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_progress",
      assigneeAgentId: coderId,
      monitorNotes: "Provider usage quota reached; retry the original assignee after the default recovery backoff.",
    });
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
  });

  it("classifies model lookup failures as configuration incomplete without waking a recovery owner", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      error: "model_not_found: requested model does not exist",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ escalated: 1, skipped: 0 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue?.status).toBe("blocked");
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("configuration_incomplete");
    const [action] = await db.select().from(issueRecoveryActions);
    expect(action).toMatchObject({
      sourceIssueId,
      cause: "configuration_incomplete",
      recoveryIssueId: null,
    });
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  // BLO-31351: a git transport fault during workspace bootstrap escalates to
  // `workspace_validation_failed` rather than `configuration_incomplete`, and the
  // point of that routing is the wake-attempt budget: `wakesOwner` excludes the
  // cause, so `boundsAtCreation` is null and the action is created unbounded.
  //
  // This test is what proves the counter is untouched. `evidence.infraClassCause`
  // is asserted too, but it is audit-only — one write in
  // `buildStrandedRecoveryActionEvidence`, zero production readers — so it cannot
  // stand in for the exemption. Only the null bounds and the absent wake can.
  //
  // The error text is the incident's verbatim pod log, and `usageJson: null` is the
  // pre-model-call gate: no recorded usage means no model call, hence the failure
  // came from the bootstrap rather than from work the agent did.
  it("escalates a pre-model-call git transport failure without spending the recovery wake budget (BLO-31351)", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      error: [
        "Claude run failed: exit 128",
        "error: git upload-pack: git-pack-objects died with error.",
        "fatal: git upload-pack: aborting due to possible repository corruption on the remote side.",
        "fatal: early EOF",
        "fatal: fetch-pack: invalid index-pack output",
      ].join("\n"),
      errorCode: "adapter_failed",
      usageJson: null,
      startedAt: new Date("2026-09-02T20:00:00.000Z"),
      finishedAt: new Date("2026-09-02T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ escalated: 1, skipped: 0 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue?.status).toBe("blocked");

    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("workspace_validation_failed");
    expect(updatedRun?.resultJson).toMatchObject({
      errorFamily: "workspace_git_transport",
      recoveryClassification: "workspace_git_transport",
    });

    const [action] = await db.select().from(issueRecoveryActions);
    expect(action).toMatchObject({
      sourceIssueId,
      cause: "workspace_validation_failed",
      kind: "workspace_validation",
      recoveryIssueId: null,
      wakePolicy: { type: "manual_repair_required", reason: "workspace_validation_failed" },
    });
    // The budget exemption itself. Guarded against reading as vacuous: the
    // wake-owner shape would have been stamped with these defaults at creation,
    // and both are non-null, so `null` here is the exemption and not the default.
    expect(defaultRecoveryActionMaxAttempts).toBeGreaterThan(0);
    expect(defaultRecoveryActionTimeoutMs).toBeGreaterThan(0);
    expect(action?.maxAttempts).toBeNull();
    expect(action?.timeoutAt).toBeNull();

    expect(action?.evidence).toMatchObject({ infraClassCause: true });
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("does not classify stale configuration failures from a non-assignee run", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: managerId,
      invocationSource: "manual",
      status: "failed",
      error: "model_not_found: previous assignee model does not exist",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ escalated: 0, skipped: 1 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_progress",
      assigneeAgentId: coderId,
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("adapter_failed");
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("keeps the remembered Job holders when an escalation of another kind takes over the action", async () => {
    const { companyId, managerId, coderId, sourceIssue } = await seedCompany();
    const upsert = (kind: "stranded_assigned_issue" | "pr_review_non_convergence", evidence: Record<string, unknown>) =>
      issueRecoveryActionService(db).upsertSourceScoped({
        companyId,
        sourceIssueId: sourceIssue.id,
        kind,
        ownerType: "agent",
        ownerAgentId: managerId,
        cause: kind,
        fingerprint: `${kind}:${sourceIssue.id}`,
        evidence,
        nextAction: "Check it.",
      });
    // An emptied list is a memory too: a hand-back removed the holder.
    for (const jobHolderAgentIds of [[coderId], []]) {
      await upsert("stranded_assigned_issue", { jobHolderAgentIds });
      const action = await upsert("pr_review_non_convergence", { prNumber: 1 });
      expect(action.evidence).toMatchObject({ jobHolderAgentIds, prNumber: 1 });
    }
  });

  it("reuses the same source-scoped action when latest run IDs change while the cause stays the same", async () => {
    const { companyId, managerId, coderId, sourceIssue } = await seedCompany();
    // A DELIVERED wake returns the queued run. Null models one of `enqueueWakeup`'s
    // non-delivery paths, which is refunded and spends no budget (BLO-18996 follow-up).
    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const firstLatestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "agent is not invokable",
      errorCode: "agent_not_invokable",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;
    const secondLatestRun = {
      ...firstLatestRun,
      id: randomUUID(),
    };

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: firstLatestRun,
      comment: "Automatic continuation recovery failed.",
    });
    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: secondLatestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const actionRows = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actionRows).toHaveLength(1);
    expect(actionRows[0]).toMatchObject({
      companyId,
      kind: "stranded_assigned_issue",
      status: "active",
      // BLO-20263: the CODER, not the manager. Both sweeps replay a failure of the
      // coder's own run (`agentId: coderId` on both), and the second sweep only sees
      // recovery's own reassignment of the issue to the manager. The manager never ran
      // and never failed, so it is not a handoff subject and must not displace the
      // coder — the agent that actually lost `allow_self`. This expectation previously
      // read `managerId`, which encoded the sliding-anchor bug fixed on this branch.
      // Note the run IDs differ across the two sweeps here: the discriminator is whose
      // run failed, not which run, so a new run ID alone must not refresh the subject.
      previousOwnerAgentId: coderId,
      // BLO-20933: and the CODER for the return owner too, by exactly the argument
      // above — the manager never ran and never failed, so it must not displace the
      // coder here either. BLO-20263 applied that reasoning only to
      // `previousOwnerAgentId`; `returnOwnerAgentId` kept reading the issue's current
      // assignee, which sweep 1 had already escalated to the manager.
      returnOwnerAgentId: coderId,
      cause: "stranded_assigned_issue",
      attemptCount: 2,
    });
    expect(actionRows[0]?.evidence).toMatchObject({ latestRunId: secondLatestRun.id });
    expect(enqueueWakeup).toHaveBeenCalledTimes(2);
    expect(enqueueWakeup.mock.calls[1]?.[1]?.payload).toMatchObject({
      issueId: sourceIssue.id,
      sourceIssueId: sourceIssue.id,
      strandedRunId: secondLatestRun.id,
      recoveryCause: "stranded_assigned_issue",
    });
  });

  // BLO-18996: an owner who cannot discharge the action it was woken for (the reported
  // case: `issue:comment` 403'd it) leaves the action `active` forever, and every sweep
  // paid for another wake that could not possibly make progress. The wake budget turns
  // that silent infinite loop into a visible terminal state.
  it("stops waking the recovery owner once the wake budget is spent and says so on the source issue", async () => {
    const { coderId, sourceIssue } = await seedCompany();
    // A DELIVERED wake returns the queued run. Null models one of `enqueueWakeup`'s
    // non-delivery paths, which is refunded and spends no budget (BLO-18996 follow-up).
    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const baseRun = {
      agentId: coderId,
      status: "failed",
      error: "agent is not invokable",
      errorCode: "agent_not_invokable",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    // A literal, deliberately NOT derived from the exported budget: the assertion that
    // matters is that N escalations produce fewer than N wakes. On master there is no
    // budget at all, so all N fire and that comparison is what fails.
    const ESCALATIONS = 7;
    expect(defaultRecoveryActionMaxAttempts).toBeLessThan(ESCALATIONS);
    for (let attempt = 0; attempt < ESCALATIONS; attempt += 1) {
      await recovery.escalateStrandedAssignedIssue({
        issue: sourceIssue,
        previousStatus: "in_progress",
        latestRun: { ...baseRun, id: randomUUID() },
        comment: "Automatic continuation recovery failed.",
      });
    }

    // The unbounded-loop assertion: the sweep stopped paying for wakes that cannot make
    // progress, well before it ran out of escalations to perform.
    expect(enqueueWakeup.mock.calls.length).toBeLessThan(ESCALATIONS);
    expect(enqueueWakeup.mock.calls.length).toBe(defaultRecoveryActionMaxAttempts);

    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actionRow).toMatchObject({
      status: "escalated",
      attemptCount: Math.min(ESCALATIONS, defaultRecoveryActionMaxAttempts),
      maxAttempts: defaultRecoveryActionMaxAttempts,
      retiringBound: "attempt_budget",
    });

    const commentBodies = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, sourceIssue.id))
      .then((rows) => rows.map((row) => row.body ?? ""));
    const exhaustionComments = commentBodies.filter((body) =>
      body.includes(`Recovery wake budget exhausted for action \`${actionRow!.id}\``),
    );
    expect(exhaustionComments).toHaveLength(1);

    // Idempotent: a further sweep neither wakes anyone nor repeats the announcement.
    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: { ...baseRun, id: randomUUID() },
      comment: "Automatic continuation recovery failed.",
    });
    expect(enqueueWakeup.mock.calls.length).toBe(defaultRecoveryActionMaxAttempts);
    const repeatedAnnouncements = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, sourceIssue.id))
      .then((rows) =>
        rows.filter((row) =>
          (row.body ?? "").includes(`Recovery wake budget exhausted for action \`${actionRow!.id}\``)
        )
      );
    expect(repeatedAnnouncements).toHaveLength(1);
  });

  // BLO-19124 AC4 (burst safety): "creating N recovery actions for one owner in a short
  // window does not depend on that owner absorbing N wakes. Demonstrate with N >= 20
  // against an owner whose maxConcurrentRuns is 3."
  //
  // The burst is the load shape that produced the original defect: 59 one-shot wakes landed
  // on one owner in a day, the owner could absorb 3, and the rest were stranded forever. The
  // guarantee under test is that a wake the owner CANNOT absorb costs the action nothing —
  // the reserved attempt is refunded and the non-delivery is recorded in the separate
  // dimension, so the deferred actions still hold their whole budget when capacity frees.
  //
  // `enqueueWakeup` is the seam, and null is not a stand-in for capacity here: null is
  // literally how the real one reports every non-delivery path, capacity deferral included
  // (see `enqueueOrRefundAttempt`, recovery/service.ts:5799). What this does NOT cover is
  // whether the real dispatcher defers at exactly `maxConcurrentRuns` — that is the
  // heartbeat's contract and has its own tests. The agent is still seeded with the AC's
  // capacity so the mock's ceiling is read from the fixture rather than a magic literal.
  //
  // The capacity goes on the MANAGER, not the coder: this path routes the wake to
  // `resolveStrandedIssueRecoveryOwnerAgentId`, which takes the assignee's `reportsTo`
  // before the assignee. Seeding the coder would configure an agent this path never wakes,
  // and the test would still pass — the AC says "an owner whose maxConcurrentRuns is 3",
  // so the mock asserts it is that owner being woken before applying the ceiling.
  it("refunds a burst of wakes one owner cannot absorb instead of spending their budget (BLO-19124 AC4)", async () => {
    const BURST = 25;
    const MAX_CONCURRENT = 3;
    expect(BURST).toBeGreaterThanOrEqual(20);

    const { companyId, managerId, coderId, prefix, sourceIssue } = await seedCompany();
    await db
      .update(agents)
      .set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: MAX_CONCURRENT } } })
      .where(eq(agents.id, managerId));
    const [owner] = await db.select().from(agents).where(eq(agents.id, managerId));
    const capacity =
      (owner!.runtimeConfig as { heartbeat?: { maxConcurrentRuns?: number } })?.heartbeat
        ?.maxConcurrentRuns ?? 0;
    expect(capacity).toBe(MAX_CONCURRENT);

    // seedCompany already made issue #1; fill the burst out to BURST on the same owner.
    const extraIds = Array.from({ length: BURST - 1 }, () => randomUUID());
    await db.insert(issues).values(
      extraIds.map((id, index) => ({
        id,
        companyId,
        title: `Burst issue ${index + 2}`,
        status: "in_progress" as const,
        priority: "medium" as const,
        assigneeAgentId: coderId,
        issueNumber: index + 2,
        identifier: `${prefix}-${index + 2}`,
      })),
    );
    const burstIssues = [
      sourceIssue,
      ...(await db.select().from(issues).where(inArray(issues.id, extraIds))),
    ];
    expect(burstIssues).toHaveLength(BURST);

    let inFlight = 0;
    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string } | null>
    >(async (agentId) => {
      // The ceiling is only meaningful if it is the routed owner's ceiling.
      expect(agentId).toBe(managerId);
      if (inFlight >= capacity) return null; // owner is saturated — woke nobody
      inFlight += 1;
      return { id: randomUUID() };
    });
    const recovery = recoveryService(db, { enqueueWakeup });
    const escalate = (issue: (typeof burstIssues)[number]) =>
      recovery.escalateStrandedAssignedIssue({
        issue,
        previousStatus: "in_progress",
        latestRun: {
          id: randomUUID(),
          agentId: coderId,
          status: "failed",
          error: "agent is not invokable",
          errorCode: "agent_not_invokable",
          contextSnapshot: { retryReason: "issue_continuation_needed" },
          livenessState: "needs_followup",
          resultJson: null,
          usageJson: null,
          createdAt: new Date(),
        },
        comment: "Automatic continuation recovery failed.",
      });

    for (const issue of burstIssues) await escalate(issue);

    const readActions = async () =>
      db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, companyId));
    const afterBurst = await readActions();
    expect(afterBurst).toHaveLength(BURST);

    // (a) every action in the burst is bounded, so none can sit active forever.
    for (const action of afterBurst) {
      expect(action.maxAttempts !== null || action.timeoutAt !== null).toBe(true);
    }

    // The burst split exactly on what the owner could absorb.
    const delivered = afterBurst.filter((action) => action.attemptCount > 0);
    const deferred = afterBurst.filter((action) => action.attemptCount === 0);
    expect(delivered).toHaveLength(MAX_CONCURRENT);
    expect(deferred).toHaveLength(BURST - MAX_CONCURRENT);

    // The load-bearing assertion. Without the refund every one of these carries
    // attemptCount 1 for a wake that reached nobody, which is how a single burst used to
    // eat 1/5 of 22 budgets at once. The two dimensions must not be conflated: the
    // non-delivery is counted, just not against the budget.
    for (const action of deferred) {
      expect(action).toMatchObject({
        attemptCount: 0,
        nonDeliverySweepCount: 1,
        status: "active",
        retiringBound: null,
      });
    }
    for (const action of delivered) {
      expect(action).toMatchObject({ attemptCount: 1, nonDeliverySweepCount: 0 });
    }

    // AC4 itself: the burst must not have made the deferred work depend on having been
    // absorbed by that first pass. A real owner frees its slots as runs finish, so drain
    // the deferred set over successive sweep rounds with capacity released between them,
    // and count the rounds — that count is the thing the 6h horizon has to accommodate.
    const deferredIssueIds = new Set(deferred.map((action) => action.sourceIssueId));
    const roundCap = BURST; // generous; the real number is asserted below
    let rounds = 0;
    let outstanding = [...deferredIssueIds];
    while (outstanding.length > 0 && rounds < roundCap) {
      rounds += 1;
      inFlight = 0; // the owner's runs from the previous round have completed
      // Re-read every round: the first sweep moved these to `blocked`, and the production
      // sweep always reads current state. Passing the stale in_progress rows would be
      // testing a shape that never reaches this path.
      const refreshed = await db.select().from(issues).where(inArray(issues.id, outstanding));
      for (const issue of refreshed) await escalate(issue);
      const stillZero = await readActions();
      outstanding = stillZero
        .filter((row) => deferredIssueIds.has(row.sourceIssueId) && row.attemptCount === 0)
        .map((row) => row.sourceIssueId);
    }

    // Every deferred action was eventually reached, and the burst cost it nothing: exactly
    // one delivered wake out of a budget of `maxAttempts`, with every non-delivery it
    // absorbed on the way counted in the other dimension instead.
    const recovered = (await readActions()).filter((row) =>
      deferredIssueIds.has(row.sourceIssueId),
    );
    expect(recovered).toHaveLength(BURST - MAX_CONCURRENT);
    for (const action of recovered) {
      expect(action.status).toBe("active");
      expect(action.attemptCount).toBe(1);
      expect(action.attemptCount).toBeLessThan(action.maxAttempts ?? Number.POSITIVE_INFINITY);
      expect(action.nonDeliverySweepCount).toBeGreaterThanOrEqual(1);
    }

    // The number that matters to the horizon: draining a burst of N against capacity C
    // takes at most ceil((N - C) / C) rounds, and the action has to stay alive across all
    // of them. Bounded rather than pinned — a sweep that drains more per round is an
    // improvement, and pinning equality would assert this mock's drain policy instead.
    expect(rounds).toBeLessThanOrEqual(Math.ceil((BURST - MAX_CONCURRENT) / MAX_CONCURRENT));
    expect(rounds).toBeGreaterThan(1); // a burst this size cannot drain in one pass
    // BLO-33498: this test needs a per-test budget, and the default 60s is not it.
    // It performs 117 real escalations (25 in the burst + 92 draining it over 8
    // rounds), each a multi-statement transaction against embedded Postgres, measured
    // at ~0.92s each / ~110s total on an IDLE local box. There is no artificial delay
    // to remove — the cost is intrinsic to the load shape AC4 asks for, so no fix to
    // the recovery service could have brought it under 60s. Budget is set for the
    // contended ARC pool, which vitest.config.ts records as ~3-4x slower on
    // embedded-postgres work. Vitest honours a per-test timeout over the global.
  }, 600_000);

  it("stamps configured bounds when creating a wake-owner recovery action", async () => {
    const previousMaxAttempts = process.env.RECOVERY_ACTION_MAX_ATTEMPTS;
    const previousTimeoutMs = process.env.RECOVERY_ACTION_TIMEOUT_MS;
    const configuredMaxAttempts = 9;
    const configuredTimeoutMs = 2 * 60 * 60 * 1000;
    const now = new Date("2026-08-11T12:00:00.000Z");

    process.env.RECOVERY_ACTION_MAX_ATTEMPTS = String(configuredMaxAttempts);
    process.env.RECOVERY_ACTION_TIMEOUT_MS = String(configuredTimeoutMs);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    try {
      const { coderId, sourceIssue } = await seedCompany();
      const recovery = recoveryService(db, {
        enqueueWakeup: async () => ({ id: randomUUID() }),
      });

      await recovery.escalateStrandedAssignedIssue({
        issue: sourceIssue,
        previousStatus: "in_progress",
        latestRun: {
          id: randomUUID(),
          agentId: coderId,
          status: "failed",
          error: "adapter failed",
          errorCode: "adapter_failed",
          contextSnapshot: { retryReason: "issue_continuation_needed" },
          livenessState: "needs_followup",
          resultJson: null,
          usageJson: null,
          createdAt: now,
        },
        comment: "Automatic continuation recovery failed.",
      });

      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
      expect(action).toMatchObject({ maxAttempts: configuredMaxAttempts });
      expect(action?.timeoutAt).not.toBeNull();
      expect(new Date(action!.timeoutAt as unknown as string).getTime())
        .toBe(now.getTime() + configuredTimeoutMs);
    } finally {
      vi.useRealTimers();
      if (previousMaxAttempts === undefined) {
        delete process.env.RECOVERY_ACTION_MAX_ATTEMPTS;
      } else {
        process.env.RECOVERY_ACTION_MAX_ATTEMPTS = previousMaxAttempts;
      }
      if (previousTimeoutMs === undefined) {
        delete process.env.RECOVERY_ACTION_TIMEOUT_MS;
      } else {
        process.env.RECOVERY_ACTION_TIMEOUT_MS = previousTimeoutMs;
      }
    }
  });

  it("restores the wake budget for a replacement recovery owner and keeps the old owner's spent budget", async () => {
    // Ally's review of PR #837: the exhaustion test above calls the escalation helper
    // against one unchanging owner, so it cannot see what `upsertSourceScoped` does to
    // `attemptCount` when the OWNER changes on the active row. This drives the same
    // production path through a real post-exhaustion reassignment, which is the shape
    // that actually deadlocks: owner A burns the budget, the issue is handed to owner B,
    // and B must still be reachable. Before the fix B inherited A's spent counter and was
    // never woken, so the action stayed active and undischargeable forever.
    const { companyId, managerId, coderId, sourceIssue } = await seedCompany();
    // A second reporting line. `resolveStrandedIssueRecoveryOwnerAgentId` prefers the
    // assignee's `reportsTo`, so reassigning the source issue down this line is what
    // routes recovery ownership to a genuinely different owner.
    const secondManagerId = randomUUID();
    const secondCoderId = randomUUID();
    await db.insert(agents).values([
      {
        id: secondManagerId,
        companyId,
        name: "Second Manager",
        role: "engineer",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: secondCoderId,
        companyId,
        name: "Second Coder",
        role: "engineer",
        status: "idle",
        reportsTo: secondManagerId,
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);

    // A DELIVERED wake returns the queued run. Null models one of `enqueueWakeup`'s
    // non-delivery paths, which is refunded and spends no budget (BLO-18996 follow-up).
    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const baseRun = {
      agentId: coderId,
      status: "failed",
      error: "agent is not invokable",
      errorCode: "agent_not_invokable",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    // Count wakes addressed to a specific owner. Total call count is the wrong measure:
    // `enqueueSourceScopedStrandedRecoveryWake` also has an assignee-fallback branch that
    // wakes the assignee instead of the owner, and those calls are not owner wakes.
    const wakesTo = (agentId: string) =>
      enqueueWakeup.mock.calls.filter((call) => call[0] === agentId).length;

    // 1. Spend the whole budget against the first owner.
    const ESCALATIONS = defaultRecoveryActionMaxAttempts + 2;
    for (let attempt = 0; attempt < ESCALATIONS; attempt += 1) {
      await recovery.escalateStrandedAssignedIssue({
        issue: sourceIssue,
        previousStatus: "in_progress",
        latestRun: { ...baseRun, id: randomUUID() },
        comment: "Automatic continuation recovery failed.",
      });
    }
    expect(wakesTo(managerId)).toBe(defaultRecoveryActionMaxAttempts);
    const [exhaustedAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(exhaustedAction).toMatchObject({
      status: "escalated",
      ownerAgentId: managerId,
      retiringBound: "attempt_budget",
    });
    // BLO-19124: the counter FREEZES at the delivered-wake count. It used to read
    // `toBeGreaterThan(maxAttempts)` because the exhaustion gate returned without refunding
    // the unconditional reserve, so every post-exhaustion sweep added +1 forever — after
    // these `maxAttempts + 2` sweeps it read 7, and a live row reached 30. Now reserve and
    // return net zero, so it settles on exactly the number of wakes that were delivered.
    expect(exhaustedAction!.attemptCount).toBe(defaultRecoveryActionMaxAttempts);

    // 1b. And it STAYS there. This is the assertion the suite was missing: it asserted the
    //     gate reports `true`, never that the counter stops moving once it does. Sweeping
    //     again must deliver no further wakes AND leave the counter untouched — the pair is
    //     what makes an `attemptCount`/`maxAttempts` dimension safe to publish (AC6).
    for (let extra = 0; extra < 3; extra += 1) {
      await recovery.escalateStrandedAssignedIssue({
        issue: sourceIssue,
        previousStatus: "in_progress",
        latestRun: { ...baseRun, id: randomUUID() },
        comment: "Automatic continuation recovery failed.",
      });
      const [frozen] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
      expect(frozen!.attemptCount).toBe(defaultRecoveryActionMaxAttempts);
      expect(wakesTo(managerId)).toBe(defaultRecoveryActionMaxAttempts);
    }

    // 2. Hand the work to the other reporting line, then sweep again through the real path.
    await db
      .update(issues)
      .set({ assigneeAgentId: secondCoderId, status: "in_progress" })
      .where(eq(issues.id, sourceIssue.id));
    const [reassignedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    await recovery.escalateStrandedAssignedIssue({
      issue: reassignedIssue!,
      previousStatus: "in_progress",
      latestRun: { ...baseRun, id: randomUUID() },
      comment: "Automatic continuation recovery failed.",
    });

    // 3. The replacement owner is reachable again: the counter restarted, and the wake
    //    actually went to the new owner rather than being swallowed by the spent budget.
    //    This is the assertion that fails before the fix — B inherited A's spent counter,
    //    so `strandedRecoveryWakeAttemptsExhausted` short-circuited and B got nothing.
    const [reassignedAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(reassignedAction).toMatchObject({
      // BLO-19124: the owner change LIFTS the `attempt_budget` retirement, so the row comes
      // back as `active` with no bound. It must not stay `escalated` carrying that bound —
      // `shouldReuseStrandedRecoveryAction` reads `escalated` + an unchanged owner as a
      // standing escalation and returns before the upsert on every later sweep, so the
      // replacement owner would be woken exactly once and then starve on a budget it can
      // never spend. Step 4 is what proves it can spend it; this pins the shape that lets it.
      status: "active",
      ownerAgentId: secondManagerId,
      attemptCount: 1,
      retiringBound: null,
    });
    expect(wakesTo(secondManagerId)).toBe(1);

    // 4. The restored budget is still a budget: the new owner is bounded exactly as the
    //    first one was, so this cannot become a way to wake someone forever by churning
    //    the assignee. (The fingerprint ends in the assignee and changes on every sweep,
    //    which is why the reset keys on the owner instead.)
    //    Escalation reassigns the source issue to the recovery owner, and ownership routes
    //    through the assignee's `reportsTo` — so the assignee is put back on the second
    //    reporting line before each sweep. Without that the routing walks up to the CTO and
    //    this would measure owner churn rather than the wake budget.
    for (let attempt = 0; attempt < ESCALATIONS; attempt += 1) {
      await db
        .update(issues)
        .set({ assigneeAgentId: secondCoderId, status: "in_progress" })
        .where(eq(issues.id, sourceIssue.id));
      await recovery.escalateStrandedAssignedIssue({
        issue: reassignedIssue!,
        previousStatus: "in_progress",
        latestRun: { ...baseRun, id: randomUUID() },
        comment: "Automatic continuation recovery failed.",
      });
    }
    expect(wakesTo(secondManagerId)).toBe(defaultRecoveryActionMaxAttempts);
    // The first owner's budget stayed spent — the reset is scoped to the new owner.
    expect(wakesTo(managerId)).toBe(defaultRecoveryActionMaxAttempts);

    // 5. And the new owner's exhaustion is announced on its own terms, rather than being
    //    deduped away by the first owner's notice on the same reused action row.
    const exhaustionComments = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, sourceIssue.id))
      .then((rows) =>
        rows.filter((row) =>
          (row.body ?? "").includes(`Recovery wake budget exhausted for action \`${exhaustedAction!.id}\``)
        ).map((row) => row.body ?? "")
      );
    expect(exhaustionComments).toHaveLength(2);
    expect(exhaustionComments.some((body) => body.includes(`(owner \`${managerId}\`)`))).toBe(true);
    expect(exhaustionComments.some((body) => body.includes(`(owner \`${secondManagerId}\`)`))).toBe(true);
  });

  it("freezes the attempt counter across post-retirement sweeps that change the fingerprint", async () => {
    // BLO-19124, Ally's review of #1542. The exhaustion test above and the budget test
    // before it BOTH sweep an unchanged assignee, so `shouldReuseStrandedRecoveryAction`
    // sees an unchanged fingerprint plus a standing escalation and returns BEFORE
    // `upsertSourceScoped` reserves anything. Their freeze assertions therefore hold no
    // matter what the retire/refund CAS does — they are blind to it, which is why the
    // self-disarming predicate shipped green.
    //
    // This drives the one shape that clears that gate: a fingerprint that changes while the
    // ROUTED OWNER stays put. The stranded fingerprint ends in `issue.assigneeAgentId`, so
    // alternating the issue between two engineers who report to the SAME manager changes it
    // every sweep while routing keeps resolving that one manager. The reuse gate declines,
    // the reserve lands on an already-retired row, and the refund is the only thing standing
    // between this and `attemptCount` climbing +1 per sweep forever (a live row reached 30).
    const { companyId, managerId, coderId, sourceIssue } = await seedCompany();
    const siblingCoderId = randomUUID();
    await db.insert(agents).values({
      id: siblingCoderId,
      companyId,
      name: "Sibling Coder",
      role: "engineer",
      status: "idle",
      reportsTo: managerId,
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const baseRun = {
      agentId: coderId,
      status: "failed",
      error: "agent is not invokable",
      errorCode: "agent_not_invokable",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;
    const wakesTo = (agentId: string) =>
      enqueueWakeup.mock.calls.filter((call) => call[0] === agentId).length;

    // Escalation reassigns the issue to the recovery owner, so the assignee is put back on
    // one of the two engineers before every sweep. Alternating which one is what moves the
    // fingerprint without moving the owner.
    const sweepAs = async (assigneeAgentId: string) => {
      await db
        .update(issues)
        .set({ assigneeAgentId, status: "in_progress" })
        .where(eq(issues.id, sourceIssue.id));
      const [current] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
      await recovery.escalateStrandedAssignedIssue({
        issue: current!,
        previousStatus: "in_progress",
        latestRun: { ...baseRun, id: randomUUID() },
        comment: "Automatic continuation recovery failed.",
      });
    };
    const readAction = async () => {
      const [row] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
      return row!;
    };

    // Burn the budget, then retire. One extra sweep past `maxAttempts` trips the exhaustion
    // gate, which retires the row and refunds the reserve it did not spend.
    for (let attempt = 0; attempt <= defaultRecoveryActionMaxAttempts; attempt += 1) {
      await sweepAs(attempt % 2 === 0 ? coderId : siblingCoderId);
    }
    const retired = await readAction();
    expect(retired).toMatchObject({
      status: "escalated",
      ownerAgentId: managerId,
      retiringBound: "attempt_budget",
      attemptCount: defaultRecoveryActionMaxAttempts,
    });
    expect(wakesTo(managerId)).toBe(defaultRecoveryActionMaxAttempts);

    // Now the assertion the suite was missing. Every one of these sweeps reserves an attempt
    // on a row that is already `escalated` with a bound set, which is precisely where the
    // old CAS matched zero rows and stopped refunding. The counter must not move, the
    // retirement must not be rewritten, and nobody must be woken again.
    const retiredAt = retired.updatedAt;
    for (let extra = 0; extra < 4; extra += 1) {
      await sweepAs(extra % 2 === 0 ? siblingCoderId : coderId);
      const frozen = await readAction();
      expect(frozen.attemptCount).toBe(defaultRecoveryActionMaxAttempts);
      expect(frozen.status).toBe("escalated");
      expect(frozen.retiringBound).toBe("attempt_budget");
      expect(wakesTo(managerId)).toBe(defaultRecoveryActionMaxAttempts);
    }
    // The non-delivery dimension is the one that MUST keep moving: these sweeps really did
    // touch the row and really did wake nobody, and AC2 requires those be counted apart from
    // delivered wakes. A frozen `attemptCount` with a frozen sweep count would mean the
    // refund was never reached at all, which is the failure this test exists to tell apart.
    const settled = await readAction();
    expect(settled.nonDeliverySweepCount).toBeGreaterThan(retired.nonDeliverySweepCount);
    expect(settled.updatedAt.getTime()).toBeGreaterThan(retiredAt.getTime());
  });

  it("retires a legacy escalated row that predates the retiring-bound column exactly once", async () => {
    // BLO-19124, Ally's review of #1542. `0240` adds `retiring_bound` and backfills the rows
    // already `escalated` when it runs. This covers the shape from the other side: the CAS
    // must be able to retire an `escalated` row that reaches the sweep without a bound, so a
    // row arriving in that state by any route other than the backfill can still acquire one.
    //
    // Before the widening both retire predicates required `status = 'active'`, so a legacy
    // row matched zero rows and the return value was discarded at the call site. It stayed a
    // backstop candidate — `isNull(retiringBound)` keeps admitting it — on every future
    // sweep, incrementing `exhaustedSkipped` forever without ever being retired.
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const actionId = randomUUID();
    await db.insert(issueRecoveryActions).values({
      id: actionId,
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      status: "escalated",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "agent_not_invokable",
      fingerprint: `legacy:${actionId}`,
      evidence: {},
      nextAction: "Wake the recovery owner.",
      attemptCount: 0,
      maxAttempts: defaultRecoveryActionMaxAttempts,
      timeoutAt: new Date(Date.now() - 60 * 60 * 1000),
      retiringBound: null,
    });

    const first = await svc.retireWakeAction({
      companyId,
      actionId,
      retiringBound: "timeout_horizon",
    });
    expect(first).toMatchObject({ status: "escalated", retiringBound: "timeout_horizon" });

    // Idempotent: `retiring_bound IS NULL` is what carries that, and a second pass must not
    // relabel a row with a bound some other path already wrote.
    const second = await svc.retireWakeAction({
      companyId,
      actionId,
      retiringBound: "attempt_budget",
    });
    expect(second).toBeNull();
    const [settled] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, actionId));
    expect(settled).toMatchObject({ status: "escalated", retiringBound: "timeout_horizon" });
  });

  // PEN-4013. `resolveActiveForIssue`'s predicate is `ACTIVE_RECOVERY_ACTION_STATUSES`,
  // which is `["active", "escalated"]` — so a manual discharge matches rows that have
  // ALREADY been retired, and the unconditional `.set()` it used to carry overwrote the
  // bound recording that retirement. The `active` case is the one that always worked and
  // is exactly what hid this, so each arm below is paired with its `active` control.
  //
  // The erasure is unrecoverable: `resolvedAt` and `resolutionNote` are not projected by
  // the company-scoped route at all, and the discharge overwrites `updatedAt`. Measured
  // company-wide before the fix: 0 surviving `timeout_horizon` / `attempt_budget` bounds
  // across 1,695 rows, against 184 live-era rows whose horizon had demonstrably expired
  // before the resolve landed.
  async function seedRetiredActionForDischarge(bound: "timeout_horizon" | "attempt_budget") {
    const fixture = await seedCompany();
    const actionId = randomUUID();
    await db.insert(issueRecoveryActions).values({
      id: actionId,
      companyId: fixture.companyId,
      sourceIssueId: fixture.sourceIssueId,
      kind: "stranded_assigned_issue",
      status: "escalated",
      ownerType: "agent",
      ownerAgentId: fixture.managerId,
      cause: "agent_not_invokable",
      fingerprint: `retired:${actionId}`,
      evidence: {},
      nextAction: "Wake the recovery owner.",
      attemptCount: 0,
      maxAttempts: defaultRecoveryActionMaxAttempts,
      timeoutAt: new Date(Date.now() - 60 * 60 * 1000),
      retiringBound: bound,
    });
    return { ...fixture, actionId };
  }

  it("preserves a timeout_horizon retirement when an escalated action is discharged", async () => {
    const { companyId, sourceIssueId, actionId } = await seedRetiredActionForDischarge("timeout_horizon");
    const svc = issueRecoveryActionService(db);

    const resolved = await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId,
      status: "resolved",
      outcome: "restored",
      resolutionNote: "Owner discharged the stale action.",
    });

    // The discharge must still land — this is not a refusal, the disposal is recorded in
    // `status`/`outcome`/`resolvedAt` exactly as before. Only the retirement bound is kept.
    expect(resolved).toMatchObject({ id: actionId, status: "resolved", retiringBound: "timeout_horizon" });
    const [settled] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, actionId));
    expect(settled).toMatchObject({ status: "resolved", outcome: "restored", retiringBound: "timeout_horizon" });
    expect(settled!.resolvedAt).not.toBeNull();
  });

  it("preserves an attempt_budget retirement when an escalated action is discharged", async () => {
    const { companyId, sourceIssueId } = await seedRetiredActionForDischarge("attempt_budget");
    const svc = issueRecoveryActionService(db);

    const resolved = await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId,
      status: "resolved",
      outcome: "restored",
    });

    expect(resolved).toMatchObject({ status: "resolved", retiringBound: "attempt_budget" });
  });

  it("preserves a prior retirement bound when an escalated action is cancelled rather than discharged", async () => {
    // The cancel arm writes a different literal (`cancelled`), so it needs its own
    // coverage: a fix applied to only the discharge branch would pass the two above.
    const { companyId, sourceIssueId, actionId } = await seedRetiredActionForDischarge("timeout_horizon");
    const svc = issueRecoveryActionService(db);

    const resolved = await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId,
      status: "cancelled",
      outcome: "cancelled",
    });

    expect(resolved).toMatchObject({ status: "cancelled", retiringBound: "timeout_horizon" });
    const [settled] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, actionId));
    expect(settled).toMatchObject({ status: "cancelled", retiringBound: "timeout_horizon" });
  });

  it("still stamps discharged when an active action with no prior bound is resolved", async () => {
    // Negative control. This arm already worked and must keep working: with nothing to
    // preserve, `coalesce` has to fall through to the literal. A fix that simply stopped
    // writing the field would pass the three tests above and fail here.
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const actionId = randomUUID();
    await db.insert(issueRecoveryActions).values({
      id: actionId,
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      status: "active",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "agent_not_invokable",
      fingerprint: `live:${actionId}`,
      evidence: {},
      nextAction: "Wake the recovery owner.",
      attemptCount: 0,
      maxAttempts: defaultRecoveryActionMaxAttempts,
      retiringBound: null,
    });

    const resolved = await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId,
      status: "resolved",
      outcome: "restored",
    });

    expect(resolved).toMatchObject({ status: "resolved", retiringBound: "discharged" });
  });

  it("still stamps cancelled when an active action with no prior bound is cancelled", async () => {
    // Second negative control, for the cancel literal rather than the discharge one.
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const actionId = randomUUID();
    await db.insert(issueRecoveryActions).values({
      id: actionId,
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      status: "active",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "agent_not_invokable",
      fingerprint: `live:${actionId}`,
      evidence: {},
      nextAction: "Wake the recovery owner.",
      attemptCount: 0,
      maxAttempts: defaultRecoveryActionMaxAttempts,
      retiringBound: null,
    });

    const resolved = await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId,
      status: "cancelled",
      outcome: "cancelled",
    });

    expect(resolved).toMatchObject({ status: "cancelled", retiringBound: "cancelled" });
  });

  it("keeps a horizon-retired action countable through the recovery-actions projection after it is discharged", async () => {
    // PEN-4013 "Done when", reproduced as a test: a retrospective census of horizon
    // expiries must survive a discharge. This asserts through
    // `recoveryObservabilityService.listActions` — the same projection the company-scoped
    // `/companies/:id/recovery-actions` route serves — rather than against the table, so
    // dropping `retiringBound` from that projection fails here too. That projection is the
    // only live-API route to this fact: `updatedAt` is overwritten by the discharge, and
    // until PEN-5708 it carried neither `resolvedAt` nor `resolutionNote` either. Both are
    // projected now (asserted separately below), but `retiringBound` remains the field this
    // case is about, because a manual discharge may leave `resolutionNote` null.
    const { companyId, sourceIssueId, actionId } = await seedRetiredActionForDischarge("timeout_horizon");
    const svc = issueRecoveryActionService(db);

    await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId,
      status: "resolved",
      outcome: "restored",
    });

    const listed = await recoveryObservabilityService(db).listActions(companyId, { limit: 500 });
    const horizonRetired = listed.filter((action) => action.retiringBound === "timeout_horizon");
    expect(horizonRetired).toHaveLength(1);
    expect(horizonRetired[0]).toMatchObject({ id: actionId, status: "resolved" });
  });

  it("does not refresh the handoff grant when recovery sweeps through its own owner churn", async () => {
    const companyId = randomUUID();
    const ceoId = randomUUID();
    const ctoId = randomUUID();
    const emId = randomUUID();
    const engId = randomUUID();
    const sourceIssueId = randomUUID();
    const prefix = `HC${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Handoff Churn Co",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    const agentBase = {
      companyId,
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    } as const;
    await db.insert(agents).values([
      { ...agentBase, id: ceoId, name: "CEO", role: "ceo" },
      { ...agentBase, id: ctoId, name: "CTO", role: "cto", reportsTo: ceoId },
      { ...agentBase, id: emId, name: "EM", role: "engineer", reportsTo: ctoId },
      { ...agentBase, id: engId, name: "Eng", role: "engineer", reportsTo: emId },
    ]);
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Recovery owner churn should not refresh handoff grant",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: engId,
      issueNumber: 1,
      identifier: `${prefix}-1`,
    });

    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const sweep = async () => {
      const [fresh] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      await recovery.escalateStrandedAssignedIssue({
        issue: fresh!,
        previousStatus: "in_progress",
        latestRun: {
          id: randomUUID(),
          agentId: engId,
          status: "failed",
          error: "agent is not invokable",
          errorCode: "agent_not_invokable",
          contextSnapshot: { retryReason: "issue_continuation_needed" },
          livenessState: "needs_followup",
          resultJson: null,
          usageJson: null,
          createdAt: new Date(),
        },
        comment: "Automatic continuation recovery failed.",
      });
    };
    const handoffAnchor = (evidence: unknown) => {
      expect(evidence && typeof evidence === "object" && !Array.isArray(evidence)).toBe(true);
      return (evidence as Record<string, unknown>).recoveryHandoffGrantAnchorAt;
    };

    const firstSweepAt = new Date("2026-08-02T01:00:00.000Z");
    const secondSweepAt = new Date("2026-08-02T05:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(firstSweepAt);
      await sweep();
      const [firstAction] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      expect(firstAction).toMatchObject({
        previousOwnerAgentId: engId,
        ownerAgentId: emId,
        returnOwnerAgentId: engId,
      });
      const firstAnchor = handoffAnchor(firstAction!.evidence);
      expect(firstAnchor).toBe(firstSweepAt.toISOString());

      vi.setSystemTime(secondSweepAt);
      await sweep();
      const [secondAction] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      expect(secondAction).toMatchObject({
        previousOwnerAgentId: engId,
        ownerAgentId: ctoId,
        // BLO-20933: `ownerAgentId` walks the manager ladder a rung per sweep
        // (eng -> em -> cto), but `returnOwnerAgentId` must stay pinned to the agent
        // the work actually belongs to. This previously read `emId` — sweep 1 had
        // reassigned the issue to the EM, and the return owner was re-derived from
        // that fresh assignee, so it slid up the ladder one rung behind the owner and
        // the original assignee was unrecoverable after two sweeps.
        returnOwnerAgentId: engId,
      });
      expect(handoffAnchor(secondAction!.evidence)).toBe(firstAnchor);
    } finally {
      vi.useRealTimers();
    }

    expect(enqueueWakeup.mock.calls.map((call) => call[0])).toEqual([emId, ctoId]);
    const [sourceIssue] = await db
      .select({ assigneeAgentId: issues.assigneeAgentId })
      .from(issues)
      .where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.assigneeAgentId).toBe(ctoId);
  });

  it("refreshes the handoff grant onto a recovery owner that fails on its own run", async () => {
    // The companion to the churn test above, and the case owner identity alone cannot
    // see. Both sweeps here pass `previousOwnerAgentId === existing.ownerAgentId`; the
    // churn test's second sweep replays ENG's failure, this one has EM genuinely fail
    // on its own run after taking over. Suppressing the refresh here would leave ENG as
    // the grant subject on ENG's stale anchor while EM — the agent that just lost
    // `allow_self` holding the freshest diagnosis — is routed away with no comment
    // channel at all, which is the exact deprivation #827 exists to prevent.
    const companyId = randomUUID();
    const ceoId = randomUUID();
    const ctoId = randomUUID();
    const emId = randomUUID();
    const engId = randomUUID();
    const sourceIssueId = randomUUID();
    const prefix = `HT${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Handoff Takeover Co",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    const agentBase = {
      companyId,
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    } as const;
    await db.insert(agents).values([
      { ...agentBase, id: ceoId, name: "CEO", role: "ceo" },
      { ...agentBase, id: ctoId, name: "CTO", role: "cto", reportsTo: ceoId },
      { ...agentBase, id: emId, name: "EM", role: "engineer", reportsTo: ctoId },
      { ...agentBase, id: engId, name: "Eng", role: "engineer", reportsTo: emId },
    ]);
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Recovery owner failing on its own run earns the handoff grant",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: engId,
      issueNumber: 1,
      identifier: `${prefix}-1`,
    });

    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    // `runAgentId` is the whole point of this test: it is the only input that differs
    // between replay churn and a newly failed recovery owner.
    const sweep = async (runAgentId: string) => {
      const [fresh] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      await recovery.escalateStrandedAssignedIssue({
        issue: fresh!,
        previousStatus: "in_progress",
        latestRun: {
          id: randomUUID(),
          agentId: runAgentId,
          status: "failed",
          error: "agent is not invokable",
          errorCode: "agent_not_invokable",
          contextSnapshot: { retryReason: "issue_continuation_needed" },
          livenessState: "needs_followup",
          resultJson: null,
          usageJson: null,
          createdAt: new Date(),
        },
        comment: "Automatic continuation recovery failed.",
      });
    };
    const handoffAnchor = (evidence: unknown) => {
      expect(evidence && typeof evidence === "object" && !Array.isArray(evidence)).toBe(true);
      return (evidence as Record<string, unknown>).recoveryHandoffGrantAnchorAt;
    };
    const readAction = async () => {
      const [row] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      return row!;
    };

    const firstSweepAt = new Date("2026-08-02T01:00:00.000Z");
    const secondSweepAt = new Date("2026-08-02T05:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // A (ENG) fails; recovery hands the issue to B (EM) and reassigns it to B.
      vi.setSystemTime(firstSweepAt);
      await sweep(engId);
      const firstAction = await readAction();
      expect(firstAction).toMatchObject({
        previousOwnerAgentId: engId,
        ownerAgentId: emId,
      });
      expect(handoffAnchor(firstAction.evidence)).toBe(firstSweepAt.toISOString());
      const [afterFirst] = await db
        .select({ assigneeAgentId: issues.assigneeAgentId })
        .from(issues)
        .where(eq(issues.id, sourceIssueId));
      expect(afterFirst?.assigneeAgentId).toBe(emId);

      // B now fails on ITS OWN distinct run. The sweep still passes
      // `previousOwnerAgentId = EM` (the current assignee) and `existing.ownerAgentId`
      // is still EM — byte-identical to the churn case on owner identity alone.
      vi.setSystemTime(secondSweepAt);
      await sweep(emId);
      const secondAction = await readAction();
      expect(secondAction.evidence).toMatchObject({ latestRunAgentId: emId });
      // B becomes the grant subject, on a fresh anchor, while ownership routes to C.
      expect(secondAction).toMatchObject({
        previousOwnerAgentId: emId,
        ownerAgentId: ctoId,
      });
      expect(handoffAnchor(secondAction.evidence)).toBe(secondSweepAt.toISOString());
    } finally {
      vi.useRealTimers();
    }

    expect(enqueueWakeup.mock.calls.map((call) => call[0])).toEqual([emId, ctoId]);
  });

  // BLO-19123 F1. Infra faults clear on their own, so escalating them up the manager ladder
  // manufactures the re-home ratchet this issue exists to remove: the manager inherits a row
  // it cannot act on, and the IC who was actually doing the work is never woken again.
  // `seedRoutingCase` is shared by the route-back cases and the control so the ONLY variable
  // between them is the error code.
  const seedRoutingCase = async () => {
    const companyId = randomUUID();
    const ceoId = randomUUID();
    const ctoId = randomUUID();
    const emId = randomUUID();
    const engId = randomUUID();
    const sourceIssueId = randomUUID();
    const prefix = `RT${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Infra Routing Co",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    const agentBase = {
      companyId,
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    } as const;
    await db.insert(agents).values([
      { ...agentBase, id: ceoId, name: "CEO", role: "ceo" },
      { ...agentBase, id: ctoId, name: "CTO", role: "cto", reportsTo: ceoId },
      { ...agentBase, id: emId, name: "EM", role: "engineer", reportsTo: ctoId },
      { ...agentBase, id: engId, name: "Eng", role: "engineer", reportsTo: emId },
    ]);
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Infra fault routing",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: engId,
      issueNumber: 1,
      identifier: `${prefix}-1`,
    });
    const recovery = recoveryService(db, {
      enqueueWakeup: vi.fn(async () => ({ id: randomUUID() })),
    });
    const sweep = async (errorCode: string) => {
      const [fresh] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      await recovery.escalateStrandedAssignedIssue({
        issue: fresh!,
        previousStatus: "in_progress",
        latestRun: {
          id: randomUUID(),
          agentId: engId,
          status: "failed",
          error: errorCode,
          errorCode,
          contextSnapshot: { retryReason: "issue_continuation_needed" },
          livenessState: "needs_followup",
          resultJson: null,
          usageJson: null,
          createdAt: new Date(),
        },
        comment: "Automatic continuation recovery failed.",
      });
      const [row] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      return row!;
    };
    return { sweep, emId, engId };
  };

  it.each([
    "job_failed",
    "k8s_pod_schedule_failed",
    "adapter_failed",
    "external_lifecycle_stale_killed",
    "k8s_concurrency_guard_unreachable",
  ])("routes a %s strand back to the original agent instead of the manager ladder", async (errorCode) => {
    const { sweep, engId } = await seedRoutingCase();
    const action = await sweep(errorCode);
    // The AC's assertion: the infra class must not transfer ownership at all.
    expect(action.ownerAgentId).toBe(action.returnOwnerAgentId);
    expect(action).toMatchObject({ ownerAgentId: engId, returnOwnerAgentId: engId });
    expect(action.evidence).toMatchObject({ routingFallbackReason: null });
  });

  it("still escalates a non-infra strand to the manager ladder", async () => {
    // The control that makes the cases above load-bearing rather than vacuous: an identical
    // sweep whose only difference is a fault that does NOT clear on its own still transfers.
    const { sweep, emId, engId } = await seedRoutingCase();
    const action = await sweep("workspace_validation_failed");
    expect(action).toMatchObject({ ownerAgentId: emId, previousOwnerAgentId: engId });
    expect(action.ownerAgentId).not.toBe(action.returnOwnerAgentId);
  });

  it("re-anchors the handoff grant when the same agent is transferred away by a distinct failed run", async () => {
    // BLO-22127 defect 2. Keying freshness solely on the grant SUBJECT changing misses a
    // real second transfer of the same agent.
    //
    // Ownership can return to ENG out-of-band — a human reassignment, a manual takeback,
    // anything that is not a recovery sweep — so nothing ever records an intervening
    // `previousOwnerAgentId = EM`. When a DISTINCT ENG run then fails, the sweep passes
    // `previousOwnerAgentId = ENG`, which already equals the recorded subject, so the
    // transfer reads as churn and ENG keeps the anchor from the FIRST transfer. If that
    // first anchor is already older than the TTL, ENG loses the handoff channel at the
    // exact moment it has a fresh diagnosis to hand over — the deprivation #827 exists to
    // prevent, reintroduced by the freshness rule rather than by the grant itself.
    //
    // The two halves of this test are byte-identical except for the failed run's ID, which
    // is what proves the discriminator is load-bearing rather than incidental.
    const companyId = randomUUID();
    const ceoId = randomUUID();
    const ctoId = randomUUID();
    const emId = randomUUID();
    const engId = randomUUID();
    const sourceIssueId = randomUUID();
    const prefix = `RA${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Re-anchor Co",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    const agentBase = {
      companyId,
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    } as const;
    await db.insert(agents).values([
      { ...agentBase, id: ceoId, name: "CEO", role: "ceo" },
      { ...agentBase, id: ctoId, name: "CTO", role: "cto", reportsTo: ceoId },
      { ...agentBase, id: emId, name: "EM", role: "engineer", reportsTo: ctoId },
      { ...agentBase, id: engId, name: "Eng", role: "engineer", reportsTo: emId },
    ]);
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Same agent transferred away twice",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: engId,
      issueNumber: 1,
      identifier: `${prefix}-1`,
    });

    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    // Unlike the churn test's helper, the run ID is a parameter here: this test turns on
    // the difference between a distinct failure and a replay of the same one.
    const sweep = async (runAgentId: string, runId: string) => {
      const [fresh] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      await recovery.escalateStrandedAssignedIssue({
        issue: fresh!,
        previousStatus: "in_progress",
        latestRun: {
          id: runId,
          agentId: runAgentId,
          status: "failed",
          // The error code must stay OUT of `ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES` (BLO-19123
          // F1). This test's subject is the handoff-grant ANCHOR, and an anchor only exists
          // because ownership was transferred away — so it needs a fault that still takes the
          // manager ladder. `adapter_failed` was that before F1 reclassified it as a
          // self-clearing infra fault which now routes back to the original agent, leaving
          // nothing transferred and nothing to anchor. Do not "restore" it.
          error: "workspace validation failed",
          errorCode: "workspace_validation_failed",
          contextSnapshot: { retryReason: "issue_continuation_needed" },
          livenessState: "needs_followup",
          resultJson: null,
          usageJson: null,
          createdAt: new Date(),
        },
        comment: "Automatic continuation recovery failed.",
      });
    };
    // Models the out-of-band return of ownership that makes this reachable. Recovery never
    // sees it, so no sweep records `previousOwnerAgentId = EM` in between.
    const returnIssueTo = async (agentId: string) => {
      await db.update(issues).set({ assigneeAgentId: agentId }).where(eq(issues.id, sourceIssueId));
    };
    const handoffAnchor = (evidence: unknown) =>
      (evidence as Record<string, unknown>).recoveryHandoffGrantAnchorAt;
    const readAction = async () => {
      const [row] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      return row!;
    };

    const firstRunId = randomUUID();
    const secondRunId = randomUUID();
    const firstSweepAt = new Date("2026-08-02T01:00:00.000Z");
    const secondSweepAt = new Date("2026-08-04T01:00:00.000Z");
    const thirdSweepAt = new Date("2026-08-06T01:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // ENG fails; recovery transfers it away and reassigns the issue to EM.
      vi.setSystemTime(firstSweepAt);
      await sweep(engId, firstRunId);
      const firstAction = await readAction();
      expect(firstAction).toMatchObject({ previousOwnerAgentId: engId, ownerAgentId: emId });
      expect(handoffAnchor(firstAction.evidence)).toBe(firstSweepAt.toISOString());

      // Ownership returns to ENG without a sweep, then a DISTINCT ENG run fails.
      await returnIssueTo(engId);
      vi.setSystemTime(secondSweepAt);
      await sweep(engId, secondRunId);
      const secondAction = await readAction();
      // The subject is unchanged — that is the point. It is a genuine second transfer all
      // the same, so the anchor moves and the grant is live again for a fresh 24h.
      expect(secondAction).toMatchObject({ previousOwnerAgentId: engId, ownerAgentId: emId });
      expect(secondAction.evidence).toMatchObject({ latestRunId: secondRunId });
      expect(handoffAnchor(secondAction.evidence)).toBe(secondSweepAt.toISOString());

      // Same setup, same subject, SAME failed run: a replay, not a transfer. The anchor
      // must hold, or the TTL becomes the sliding window BLO-20263 was filed to remove.
      await returnIssueTo(engId);
      vi.setSystemTime(thirdSweepAt);
      await sweep(engId, secondRunId);
      const thirdAction = await readAction();
      expect(thirdAction).toMatchObject({ previousOwnerAgentId: engId, ownerAgentId: emId });
      expect(handoffAnchor(thirdAction.evidence)).toBe(secondSweepAt.toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves a present-but-unparseable handoff anchor across a sweep instead of dropping it", async () => {
    // BLO-22127 defect 1b, write side. `recoveryHandoffGrantIsWithinTtl` denies a grant
    // whose anchor is present but unreadable. That is only durable if a sweep does not
    // quietly delete the unreadable value: dropping it would rewrite "present but
    // unparseable" (denied) into "absent" (falls back to `createdAt`), so ordinary churn
    // would launder a fail-closed row back into a fail-open one.
    const companyId = randomUUID();
    const ceoId = randomUUID();
    const ctoId = randomUUID();
    const emId = randomUUID();
    const engId = randomUUID();
    const sourceIssueId = randomUUID();
    const prefix = `UA${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Unparseable Anchor Co",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    const agentBase = {
      companyId,
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    } as const;
    await db.insert(agents).values([
      { ...agentBase, id: ceoId, name: "CEO", role: "ceo" },
      { ...agentBase, id: ctoId, name: "CTO", role: "cto", reportsTo: ceoId },
      { ...agentBase, id: emId, name: "EM", role: "engineer", reportsTo: ctoId },
      { ...agentBase, id: engId, name: "Eng", role: "engineer", reportsTo: emId },
    ]);
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Unparseable handoff anchor survives churn",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: engId,
      issueNumber: 1,
      identifier: `${prefix}-1`,
    });

    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const sweep = async (runAgentId: string) => {
      const [fresh] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      await recovery.escalateStrandedAssignedIssue({
        issue: fresh!,
        previousStatus: "in_progress",
        latestRun: {
          id: randomUUID(),
          agentId: runAgentId,
          status: "failed",
          // Must stay out of `ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES` (BLO-19123 F1) for the same
          // reason as the re-anchoring test above: no transfer means no anchor to preserve.
          error: "workspace validation failed",
          errorCode: "workspace_validation_failed",
          contextSnapshot: { retryReason: "issue_continuation_needed" },
          livenessState: "needs_followup",
          resultJson: null,
          usageJson: null,
          createdAt: new Date(),
        },
        comment: "Automatic continuation recovery failed.",
      });
    };
    const readAction = async () => {
      const [row] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      return row!;
    };

    await sweep(engId);
    const created = await readAction();
    // Corrupt the anchor the way only an external writer could, then sweep as ordinary
    // churn (ENG's same failure re-observed while the issue sits with EM).
    await db
      .update(issueRecoveryActions)
      .set({ evidence: { ...(created.evidence as Record<string, unknown>), recoveryHandoffGrantAnchorAt: "not-a-date" } })
      .where(eq(issueRecoveryActions.id, created.id));
    await sweep(engId);

    const swept = await readAction();
    expect((swept.evidence as Record<string, unknown>).recoveryHandoffGrantAnchorAt).toBe("not-a-date");
    expect(recoveryHandoffGrantIsWithinTtl({ evidence: swept.evidence, createdAt: swept.createdAt }))
      .toBe(false);
  });

  it("bounds the wakes even when recovery ownership ping-pongs and never spends one owner's budget", async () => {
    // The per-owner attempt budget is not a bound on its own. Escalation reassigns the
    // source issue to the recovery owner, and `resolveStrandedIssueRecoveryOwnerAgentId`
    // routes from the new assignee's `reportsTo` — so in an org deeper than two levels
    // ownership ping-pongs (CTO -> CEO -> CTO -> ...): the CEO has no `reportsTo`, so the
    // role fallback picks the CTO again. Every sweep is then an owner change, `attemptCount`
    // never leaves 1, and `maxAttempts` is never reached. Measured on the owner-keyed reset
    // before the horizon existed: 30 wakes over 30 sweeps against a budget of 5.
    //
    // `timeoutAt` is the bound that holds here, because it is anchored to the action's
    // creation and `upsertSourceScoped` preserves it instead of re-deriving it per sweep.
    const companyId = randomUUID();
    const ceoId = randomUUID();
    const ctoId = randomUUID();
    const emId = randomUUID();
    const engId = randomUUID();
    const sourceIssueId = randomUUID();
    const prefix = `PP${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Pingpong Co",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    const agentBase = {
      companyId,
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    } as const;
    await db.insert(agents).values([
      { ...agentBase, id: ceoId, name: "CEO", role: "ceo" },
      { ...agentBase, id: ctoId, name: "CTO", role: "cto", reportsTo: ceoId },
      { ...agentBase, id: emId, name: "EM", role: "engineer", reportsTo: ctoId },
      { ...agentBase, id: engId, name: "Eng", role: "engineer", reportsTo: emId },
    ]);
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Deep org stranded work",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: engId,
      issueNumber: 1,
      identifier: `${prefix}-1`,
    });

    // A DELIVERED wake returns the queued run. Null models one of `enqueueWakeup`'s
    // non-delivery paths, which is refunded and spends no budget (BLO-18996 follow-up).
    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const baseRun = {
      agentId: engId,
      status: "failed",
      error: "agent is not invokable",
      errorCode: "agent_not_invokable",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    // Re-read the issue every sweep so routing sees the reassignment escalation just made.
    // That is what lets ownership actually churn, which is the whole point here.
    const sweep = async () => {
      const [fresh] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      await recovery.escalateStrandedAssignedIssue({
        issue: fresh!,
        previousStatus: "in_progress",
        latestRun: { ...baseRun, id: randomUUID() },
        comment: "Automatic continuation recovery failed.",
      });
    };

    const SWEEPS = defaultRecoveryActionMaxAttempts * 4;
    for (let i = 0; i < SWEEPS; i += 1) await sweep();

    // Ownership really is churning, and no single owner ever spent the attempt budget —
    // otherwise this test would be passing for the wrong reason.
    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    expect(action!.attemptCount).toBeLessThanOrEqual(defaultRecoveryActionMaxAttempts);
    const distinctOwnersWoken = new Set(enqueueWakeup.mock.calls.map((call) => call[0]));
    expect(distinctOwnersWoken.size).toBeGreaterThan(1);

    // The horizon is set, and pinned to creation rather than pushed forward each sweep.
    expect(action!.timeoutAt).not.toBeNull();
    const horizon = new Date(action!.timeoutAt as unknown as string).getTime();
    const created = new Date(action!.createdAt as unknown as string).getTime();
    expect(horizon - created).toBeLessThanOrEqual(defaultRecoveryActionTimeoutMs + 5_000);

    // Once past the horizon the loop stops for everyone, regardless of whose turn it is.
    const wakesBeforeHorizon = enqueueWakeup.mock.calls.length;
    // Rewind BOTH the column and the evidence key. Since the ownerless-flap fix the
    // horizon's source of truth is `evidence.sourceScopedWakeHorizonAt`, and every
    // `upsertSourceScoped` rewrites `timeoutAt` FROM that key — so rewinding the column
    // alone is undone by the very next sweep and the horizon never reads as reached.
    const pastHorizon = new Date(Date.now() - 1_000);
    await db
      .update(issueRecoveryActions)
      .set({
        timeoutAt: pastHorizon,
        evidence: {
          ...(action!.evidence && typeof action!.evidence === "object" && !Array.isArray(action!.evidence)
            ? (action!.evidence as Record<string, unknown>)
            : {}),
          sourceScopedWakeHorizonAt: pastHorizon.toISOString(),
        },
      })
      .where(eq(issueRecoveryActions.id, action!.id));
    for (let i = 0; i < SWEEPS; i += 1) await sweep();
    expect(enqueueWakeup.mock.calls.length).toBe(wakesBeforeHorizon);

    // And it is announced once, not once per ping-pong sweep — the horizon notice is keyed
    // on the horizon instant precisely because the owner keeps changing underneath it.
    const horizonNotices = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, sourceIssueId))
      .then((rows) =>
        rows.filter((row) =>
          (row.body ?? "").includes(`Recovery wake horizon reached for action \`${action!.id}\``)
        )
      );
    expect(horizonNotices).toHaveLength(1);
  }, 300_000);

  it("bounds provider-quota recovery once it falls through to a manager-ladder owner", async () => {
    // `provider_quota` is monitor-only ONLY when it has no owner. When the quota-hit agent
    // is not invokable, `resolveStrandedRecoveryRouting` falls through to the manager
    // ladder and hands the action a real `ownerAgentId` — which takes the `wake_owner`
    // branch and clears every early return in `enqueueSourceScopedStrandedRecoveryWake`.
    // The budget condition used to exclude the cause outright, so that shape woke its owner
    // on a null budget forever: an unbounded billable loop on the one cause whose whole
    // point is that the provider is refusing to serve us.
    const { managerId, coderId, sourceIssueId } = await seedCompany();
    // Pausing the quota-hit agent is what makes it non-invokable, which is the real-world
    // trigger for the fallback (a paused/terminated agent cannot be retried at reset time).
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, coderId));

    // A DELIVERED wake returns the queued run. Null models one of `enqueueWakeup`'s
    // non-delivery paths, which is refunded and spends no budget (BLO-18996 follow-up).
    const enqueueWakeup = vi.fn<
      (agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>
    >(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup });
    const quotaRun = {
      agentId: coderId,
      status: "failed",
      error: "Provider usage quota reached for this model.",
      errorCode: "provider_quota",
      contextSnapshot: { issueId: sourceIssueId },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;
    const sweep = async () => {
      const [fresh] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      await recovery.escalateStrandedAssignedIssue({
        issue: fresh!,
        previousStatus: "in_progress",
        latestRun: { ...quotaRun, id: randomUUID() },
        comment: "Provider quota recovery failed.",
      });
    };

    const ESCALATIONS = defaultRecoveryActionMaxAttempts + 3;
    for (let i = 0; i < ESCALATIONS; i += 1) await sweep();

    // Precondition: this really is the owned provider-quota shape, not the monitor-only one.
    // If routing ever stops falling through, the wake assertion below would pass vacuously.
    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    // BLO-37677 AC4: `provider_quota` is one of the four causes that reach the
    // `stranded_assigned_issue` kind. It used to reach it through a bare ternary
    // fallthrough and now reaches it through an explicit `Record` arm; pinning the kind
    // here is what makes that refactor a no-op rather than a trusted reading.
    expect(action).toMatchObject({
      cause: "provider_quota",
      kind: "stranded_assigned_issue",
      ownerAgentId: managerId,
    });
    expect(action!.wakePolicy).toMatchObject({ type: "wake_owner" });

    // The fix, asserted as behaviour first: the owner is woken a bounded number of times
    // rather than once per sweep. Before it, this was `ESCALATIONS` wakes and kept climbing
    // for as long as the sweep ran — the billable loop itself, which is why it is the
    // assertion that should fail if this regresses.
    const wakesToOwner = enqueueWakeup.mock.calls.filter((call) => call[0] === managerId).length;
    expect(wakesToOwner).toBeLessThan(ESCALATIONS);
    expect(wakesToOwner).toBe(defaultRecoveryActionMaxAttempts);

    // ...and the row carries the same budget and horizon as any other wake_owner action.
    expect(action!.maxAttempts).toBe(defaultRecoveryActionMaxAttempts);
    expect(action!.timeoutAt).not.toBeNull();
  }, 120_000);

  it("keeps the ownerless provider-quota monitor unbounded, and lets its retry horizon stand", async () => {
    // The other half of the same predicate, pinned so a future tightening of the budget
    // cannot silently manufacture an exhaustion here. An ownerless provider-quota action is
    // a monitor wait: it wakes nobody, is expected to sit open across many sweeps, and the
    // quota scheduler writes its own `timeoutAt = retryAt` on this row. A budget would make
    // `strandedRecoveryWakeAttemptsExhausted` start reading that column as a wake horizon
    // and mistake a normal quota wait for a spent action.
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T21:00:00.000Z"),
      finishedAt: new Date("2026-07-15T21:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    // The agent is invokable, so routing keeps `ownerAgentId` null and the reconcile path
    // schedules a monitor rather than opening an owned action.
    const result = await recovery.reconcileStrandedAssignedIssues();
    expect(result.providerQuotaMonitored).toBe(1);
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  }, 120_000);

  it("gives a newly bounded owner a fresh horizon instead of the quota wait's expired one", async () => {
    // The seam between the two provider-quota shapes, on ONE row. While the action is
    // ownerless the quota scheduler parks its `retryAt` in `timeoutAt` with `maxAttempts:
    // null`, which is inert — `strandedRecoveryWakeAttemptsExhausted` short-circuits on the
    // null budget before it reads the horizon. But the same active row gains a manager owner
    // and a budget the moment the quota-hit agent stops being invokable, and a quota
    // `retryAt` is minutes out, so it is in the past by then. Preserving it unconditionally
    // exhausted the new owner on its FIRST wake: the deadlock this ticket fixes, reached
    // through the shared column rather than through the attempt counter.
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const enqueueWakeup = vi.fn<(agentId: string, opts?: { payload?: unknown }) => Promise<null>>(
      async () => null,
    );
    const recovery = recoveryService(db, { enqueueWakeup });
    const quotaRun = {
      agentId: coderId,
      status: "failed",
      error: "Provider usage quota reached for this model.",
      errorCode: "provider_quota",
      contextSnapshot: { issueId: sourceIssueId },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;
    // The ownerless phase schedules a provider-quota retry run whose `retryOfRunId` points at
    // the stranded run, so that run has to actually exist for the FK to hold.
    const sweep = async () => {
      const runId = randomUUID();
      await seedHeartbeatRun({ companyId, agentId: coderId, runId, issueId: sourceIssueId, status: "failed" });
      const [fresh] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      await recovery.escalateStrandedAssignedIssue({
        issue: fresh!,
        previousStatus: "in_progress",
        latestRun: { ...quotaRun, id: runId },
        comment: "Provider quota recovery failed.",
      });
    };

    // Phase 1 — the agent is still invokable, so this is the ownerless monitor shape.
    await sweep();
    const [ownerless] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    expect(ownerless).toMatchObject({ cause: "provider_quota", ownerAgentId: null, maxAttempts: null });

    // The quota wait elapses. Pinned directly rather than slept through: this is exactly the
    // state the scheduler's `timeoutAt = retryAt` leaves behind once its retry instant passes.
    const expiredRetryAt = new Date(Date.now() - 60_000);
    await db
      .update(issueRecoveryActions)
      .set({ timeoutAt: expiredRetryAt })
      .where(eq(issueRecoveryActions.id, ownerless!.id));

    // Phase 2 — the quota-hit agent is no longer invokable, so routing falls through to the
    // manager ladder and this same row becomes an owner-waking, budgeted action.
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, coderId));
    await sweep();

    const [bounded] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, ownerless!.id));
    // Same row, now owned and budgeted — the precondition that makes the horizon load-bearing.
    expect(bounded).toMatchObject({
      ownerAgentId: managerId,
      maxAttempts: defaultRecoveryActionMaxAttempts,
    });

    // The fix, asserted as behaviour first: the new owner actually gets woken. Before it, the
    // inherited expired `retryAt` made this zero.
    expect(enqueueWakeup.mock.calls.filter((call) => call[0] === managerId).length).toBeGreaterThan(0);

    // ...because the horizon was re-anchored when the bound began, not inherited.
    expect(bounded!.timeoutAt).not.toBeNull();
    expect(new Date(bounded!.timeoutAt as unknown as string).getTime())
      .toBeGreaterThan(expiredRetryAt.getTime());
    expect(new Date(bounded!.timeoutAt as unknown as string).getTime()).toBeGreaterThan(Date.now());

    // Phase 3 — and the re-anchor is a ONE-TIME transition, not a per-sweep refresh. This is
    // the failure mode the horizon exists to avoid, so it has to be pinned on the branch that
    // writes it too: re-deriving from `now` on every pass pushes the horizon ahead of the
    // sweep forever and bounds nothing, which is how the attempt counter failed first.
    const anchored = new Date(bounded!.timeoutAt as unknown as string).getTime();
    await sweep();
    const [afterAnotherSweep] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, ownerless!.id));
    expect(new Date(afterAnotherSweep!.timeoutAt as unknown as string).getTime()).toBe(anchored);
  }, 120_000);

  it("does not refresh the wake horizon after a bounded action temporarily loses its owner", async () => {
    const { managerId, coderId, sourceIssueId } = await seedCompany();
    const enqueueWakeup = vi.fn<(agentId: string, opts?: { payload?: unknown }) => Promise<{ id: string }>>(
      async () => ({ id: randomUUID() }),
    );
    const recovery = recoveryService(db, { enqueueWakeup });
    const baseRun = {
      agentId: coderId,
      status: "failed",
      error: "agent is not invokable",
      errorCode: "agent_not_invokable",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;
    const sweep = async () => {
      const [fresh] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      await recovery.escalateStrandedAssignedIssue({
        issue: fresh!,
        previousStatus: fresh!.status as "todo" | "in_progress" | "in_review",
        latestRun: { ...baseRun, id: randomUUID(), createdAt: new Date() },
        comment: "Automatic continuation recovery failed.",
      });
    };
    const wakesToManager = () => enqueueWakeup.mock.calls.filter((call) => call[0] === managerId).length;

    await sweep();
    const [bounded] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    expect(bounded).toMatchObject({
      ownerAgentId: managerId,
      maxAttempts: defaultRecoveryActionMaxAttempts,
    });
    expect(wakesToManager()).toBe(1);
    const originalHorizonMs = new Date(bounded!.timeoutAt as unknown as string).getTime();
    expect(Number.isFinite(originalHorizonMs)).toBe(true);

    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, managerId));
    await sweep();
    const [ownerless] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, bounded!.id));
    expect(ownerless).toMatchObject({ ownerAgentId: null, maxAttempts: null });
    expect(new Date(ownerless!.timeoutAt as unknown as string).getTime()).toBe(originalHorizonMs);
    expect(wakesToManager()).toBe(1);

    // Fake ONLY `Date`. This block performs Postgres I/O (`db.update`, and the selects and
    // updates inside `sweep()`), and the pg driver depends on the real timer wheel for
    // pool acquisition and socket handling — installing the full fake-timer set here
    // deadlocks the query until the 120s test timeout and then wedges the cleanup hook
    // too, which is what stalled the whole `server 2/4` shard. Moving the clock is all
    // this test needs: the service reads the horizon off `Date.now()`.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // Rebinding before the fixed horizon is still allowed. The assertion
      // below is what proves that the ownerless interlude does not create a
      // fresh horizon; crossing the original horizon must then stop recovery.
      vi.setSystemTime(new Date(originalHorizonMs - 1_000));
      await db.update(agents).set({ status: "idle" }).where(eq(agents.id, managerId));
      await sweep();

      const [reboundedBeforeHorizon] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, bounded!.id));
      expect(reboundedBeforeHorizon).toMatchObject({
        ownerAgentId: managerId,
        maxAttempts: defaultRecoveryActionMaxAttempts,
      });
      expect(new Date(reboundedBeforeHorizon!.timeoutAt as unknown as string).getTime())
        .toBe(originalHorizonMs);

      vi.setSystemTime(new Date(originalHorizonMs + 1_000));
      await sweep();
    } finally {
      vi.useRealTimers();
    }

    const [rebounded] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, bounded!.id));
    expect(rebounded).toMatchObject({
      ownerAgentId: managerId,
      maxAttempts: defaultRecoveryActionMaxAttempts,
    });
    expect(new Date(rebounded!.timeoutAt as unknown as string).getTime()).toBe(originalHorizonMs);
    // The initial bounded owner wake and the pre-horizon rebound are both delivered;
    // only the post-horizon sweep is suppressed.
    expect(wakesToManager()).toBe(2);
    expect(strandedRecoveryWakeAttemptsExhausted(rebounded!, new Date(originalHorizonMs + 1_000))).toBe(true);

    const horizonNotices = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, sourceIssueId))
      .then((rows) =>
        rows.filter((row) =>
          (row.body ?? "").includes(`Recovery wake horizon reached for action \`${bounded!.id}\``)
        )
      );
    expect(horizonNotices).toHaveLength(1);
  }, 120_000);

  it("does not spend the wake budget on enqueue failures that woke nobody", async () => {
    // `upsertSourceScoped` increments `attemptCount` on the service's own connection, which
    // commits before the wake is enqueued and outside `escalateStrandedAssignedIssue`'s
    // transaction — so a rollback cannot take the attempt back. Transient enqueue failures
    // therefore used to retire the budget having woken nobody, after which the guard skipped
    // the enqueue permanently and the exhaustion notice claimed N wakes that never happened.
    const { managerId, coderId, sourceIssueId } = await seedCompany();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, coderId));

    // One more failure than the budget, deliberately. A count below the budget would prove
    // the counter moved but not the consequence: the point of the leak is that it drives the
    // action into exhaustion, after which the guard skips the enqueue permanently. Only
    // FAILURES > maxAttempts exercises that.
    const FAILURES = defaultRecoveryActionMaxAttempts + 1;
    let enqueueFails = true;
    // NOTE (BLO-18996 review follow-up): the delivered branch must return a RUN, not null.
    // `enqueueWakeup` returns null on all nine of its non-delivery paths, so a null-returning
    // "recovered" fixture would be asserting that a wake nobody received still spends budget
    // — the precise inversion of the invariant under test. A truthy run is the only outcome
    // that means the wake reached the queue.
    const queuedRun = { id: randomUUID() } as never;
    const enqueueWakeup = vi.fn(async () => {
      if (enqueueFails) throw new Error("transient wakeup enqueue failure");
      return queuedRun;
    });
    const recovery = recoveryService(db, { enqueueWakeup });
    const quotaRun = {
      agentId: coderId,
      status: "failed",
      error: "Provider usage quota reached for this model.",
      errorCode: "provider_quota",
      contextSnapshot: { issueId: sourceIssueId },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;
    const sweep = async () => {
      const [fresh] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      // The enqueue failure propagates out of the escalation by design — the point is that it
      // must not silently consume budget on its way out.
      await recovery.escalateStrandedAssignedIssue({
        issue: fresh!,
        previousStatus: "in_progress",
        latestRun: { ...quotaRun, id: randomUUID() },
        comment: "Provider quota recovery failed.",
      }).catch(() => null);
    };

    for (let i = 0; i < FAILURES; i += 1) await sweep();

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    // Precondition: this really is the budgeted owner-waking shape, so `attemptCount` here is
    // the wake budget and not some unbounded bookkeeping counter.
    expect(action).toMatchObject({
      ownerAgentId: managerId,
      maxAttempts: defaultRecoveryActionMaxAttempts,
    });
    // Every sweep tried to wake and every one of them threw, so the enqueue was genuinely
    // exercised — the assertion below is not passing because nothing happened. Pre-fix this
    // is FAILURES - 1: the last sweep found the budget already retired by the leaked
    // increments and skipped the enqueue entirely, for an action that had woken nobody.
    expect(enqueueWakeup.mock.calls.length).toBe(FAILURES);

    // The fix, stated as the invariant the reviewer named: a wake that never reached the
    // queue does not spend budget. Pre-fix each failed sweep left its increment committed, so
    // this was FAILURES and marched toward exhaustion without anyone ever being woken.
    expect(action!.attemptCount).toBe(0);
    expect(strandedRecoveryWakeAttemptsExhausted(action!)).toBe(false);

    // ...and the consequence that matters: the owner is still reachable once the transient
    // failure clears. Pre-fix the budget was already gone and this was zero further wakes,
    // permanently — the undischargeable action this ticket exists to prevent.
    enqueueFails = false;
    const callsBeforeRecovery = enqueueWakeup.mock.calls.length;
    await sweep();
    expect(enqueueWakeup.mock.calls.length).toBeGreaterThan(callsBeforeRecovery);

    // The refund is scoped to a wake that woke nobody, not a blanket exemption: a wake that
    // DID reach the queue still spends its attempt. Without this the loop would simply be
    // unbounded again. It lands on exactly 1 because the refunds floored at 0, so the first
    // delivered wake is the first counted attempt — which is what the floor is for.
    const [afterDelivery] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    expect(afterDelivery!.attemptCount).toBe(1);
  }, 180_000);

  it("does not spend the wake budget on deferred enqueues that queued no run", async () => {
    // BLO-18996 (review follow-up). The sibling test above covers the enqueue that THROWS.
    // This one covers the outcome that is far more common in production and looks like
    // success from the call site: `enqueueWakeup` resolving to null.
    //
    // Null is not an error — it is how the enqueue reports its non-delivery paths. Nine of
    // them: provider-capacity deferral via `checkPenstockAvailabilityForAgent`, an active
    // tree pause hold, heartbeat disabled, wake-on-demand disabled, cooldown active, the
    // no-actionable-timer-work skip, and the worktree-execution cutoff. Each writes a
    // *skipped* request row or nothing at all; none queues a run. Counting them against the
    // budget retires the action during ordinary deferral, having woken nobody — and the
    // exhaustion notice then reports N wakes that never happened.
    const { managerId, coderId, sourceIssueId } = await seedCompany();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, coderId));

    // Deliberately more than the budget: below it we would only prove the counter did not
    // move, not the consequence — that the deferrals never drive the action into exhaustion.
    const DEFERRALS = defaultRecoveryActionMaxAttempts + 2;
    let deferred = true;
    const queuedRun = { id: randomUUID() } as never;
    const enqueueWakeup = vi.fn(async () => (deferred ? null : queuedRun));
    const recovery = recoveryService(db, { enqueueWakeup });
    const quotaRun = {
      agentId: coderId,
      status: "failed",
      error: "Provider usage quota reached for this model.",
      errorCode: "provider_quota",
      contextSnapshot: { issueId: sourceIssueId },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;
    const sweep = async () => {
      const [fresh] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      await recovery.escalateStrandedAssignedIssue({
        issue: fresh!,
        previousStatus: "in_progress",
        latestRun: { ...quotaRun, id: randomUUID() },
        comment: "Provider quota recovery deferred.",
      });
    };

    for (let i = 0; i < DEFERRALS; i += 1) await sweep();

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    // Precondition: the budgeted owner-waking shape, so `attemptCount` here is the wake
    // budget rather than unbounded bookkeeping.
    expect(action).toMatchObject({
      ownerAgentId: managerId,
      maxAttempts: defaultRecoveryActionMaxAttempts,
    });
    // Every sweep genuinely reached the enqueue — the assertions below are not passing
    // because the guard skipped the call.
    expect(enqueueWakeup.mock.calls.length).toBe(DEFERRALS);
    // Note this deliberately asserts on rows and budget rather than on call count: an
    // invocation is not a queued wake, and counting invocations is what let the wrong
    // invariant through review in the first place.
    expect(action!.attemptCount).toBe(0);
    expect(strandedRecoveryWakeAttemptsExhausted(action!)).toBe(false);

    // The lifecycle assertion: once capacity frees up, the owner is still reachable AND the
    // first genuinely queued wake spends exactly one attempt. Pre-fix the budget was long
    // gone by here and this was zero further wakes, permanently.
    deferred = false;
    const callsBeforeDelivery = enqueueWakeup.mock.calls.length;
    await sweep();
    expect(enqueueWakeup.mock.calls.length).toBeGreaterThan(callsBeforeDelivery);
    const [afterDelivery] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    expect(afterDelivery!.attemptCount).toBe(1);
  }, 180_000);

  it("refunds a suppressed non-assignee wake when the source issue has no assignee fallback", async () => {
    const { managerId, coderId, sourceIssueId } = await seedCompany();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, coderId));

    const queuedRun = { id: randomUUID() } as never;
    const enqueueWakeup = vi.fn(async () => queuedRun);
    const recovery = recoveryService(db, { enqueueWakeup });
    const failedRun = {
      agentId: coderId,
      status: "failed",
      error: "adapter failed",
      errorCode: "adapter_failed",
      contextSnapshot: { issueId: sourceIssueId },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;
    const sweep = async () => {
      const [fresh] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      await recovery.escalateStrandedAssignedIssue({
        issue: fresh!,
        previousStatus: "in_progress",
        latestRun: { ...failedRun, id: randomUUID() },
        comment: "Automatic continuation recovery failed.",
        recoveryOwnerAgentId: managerId,
      });
    };

    await sweep();
    const [afterFirst] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    expect(afterFirst).toMatchObject({
      ownerAgentId: managerId,
      maxAttempts: defaultRecoveryActionMaxAttempts,
      attemptCount: 1,
    });
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);

    await db
      .update(issues)
      .set({
        assigneeAgentId: null,
        // Establish the unchanged-state precondition explicitly. The first escalation's
        // system comment otherwise counts as new activity and correctly permits another wake.
        lastActivityAt: new Date(afterFirst!.lastAttemptAt as Date | string),
      })
      .where(eq(issues.id, sourceIssueId));

    await sweep();

    const [afterSuppressed] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
    expect(afterSuppressed!.attemptCount).toBe(1);
    expect(strandedRecoveryWakeAttemptsExhausted(afterSuppressed!)).toBe(false);
  }, 180_000);

  it("still refunds the attempt when the first refund write fails", async () => {
    // BLO-18996 (review follow-up). The refund is itself a separate database write on the
    // service's own connection, so it can fail on its own. It must not rethrow — on the
    // throwing-enqueue path that would mask the enqueue's error, which is the more
    // diagnostic one — but discarding it silently recreates the accounting leak it exists to
    // compensate. One retry covers the transient blip; a final failure is logged under a
    // stable message rather than dropped.
    //
    // This pins the consequence: with the enqueue AND the first refund write both failing on
    // every sweep, the owner must still be reachable afterwards.
    const { managerId, coderId, sourceIssueId } = await seedCompany();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, coderId));

    const FAILURES = defaultRecoveryActionMaxAttempts + 1;
    let enqueueFails = true;
    const queuedRun = { id: randomUUID() } as never;
    const enqueueWakeup = vi.fn(async () => {
      if (enqueueFails) throw new Error("transient wakeup enqueue failure");
      return queuedRun;
    });
    const recovery = recoveryService(db, { enqueueWakeup });
    const quotaRun = {
      agentId: coderId,
      status: "failed",
      error: "Provider usage quota reached for this model.",
      errorCode: "provider_quota",
      contextSnapshot: { issueId: sourceIssueId },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;
    const sweep = async () => {
      const [fresh] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      await recovery.escalateStrandedAssignedIssue({
        issue: fresh!,
        previousStatus: "in_progress",
        latestRun: { ...quotaRun, id: randomUUID() },
        comment: "Provider quota recovery failed.",
      }).catch(() => null);
    };

    try {
      // Exactly one failure per sweep, so the retry is what has to save it. Arming two would
      // instead assert the give-up path, which by design leaves the attempt spent.
      for (let i = 0; i < FAILURES; i += 1) {
        releaseWakeAttemptFailures = 1;
        await sweep();
      }
    } finally {
      releaseWakeAttemptFailures = null;
    }

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    expect(action).toMatchObject({
      ownerAgentId: managerId,
      maxAttempts: defaultRecoveryActionMaxAttempts,
    });
    expect(enqueueWakeup.mock.calls.length).toBe(FAILURES);
    // The retry landed every time, so the budget is intact despite every first write failing.
    expect(action!.attemptCount).toBe(0);
    expect(strandedRecoveryWakeAttemptsExhausted(action!)).toBe(false);

    // The consequence Ally asked to see pinned: the owner is still reachable.
    enqueueFails = false;
    const callsBeforeRecovery = enqueueWakeup.mock.calls.length;
    await sweep();
    expect(enqueueWakeup.mock.calls.length).toBeGreaterThan(callsBeforeRecovery);
    const [afterDelivery] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    expect(afterDelivery!.attemptCount).toBe(1);
  }, 180_000);

  it("deduplicates workspace-incoherence recovery actions by the typed workspace fingerprint", async () => {
    const { companyId, coderId, sourceIssue } = await seedCompany();
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const workspaceFingerprint = `workspace_incoherence:v1:sha256:${"a".repeat(64)}`;
    const workspaceValidation = {
      reason: "git_worktree_branch_incoherence",
      fingerprint: workspaceFingerprint,
      sourceIssueId: sourceIssue.id,
      sourceIdentifier: sourceIssue.identifier,
      executionWorkspaceId: "execution-workspace-1",
      expectedBranch: "PAP-1-expected",
      actualBranch: "PAP-1-publish",
      cleanliness: "dirty",
      provenance: {
        expectedBranchExists: true,
        actualBranchExists: true,
        expectedHeadSha: "1111111111111111111111111111111111111111",
        actualHeadSha: "2222222222222222222222222222222222222222",
        sameHead: false,
      },
      safeRepair: {
        eligible: false,
        attempted: false,
        succeeded: false,
        reason: "worktree is not clean",
      },
    };
    const firstLatestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "workspace branch mismatch",
      errorCode: "workspace_validation_failed",
      contextSnapshot: {},
      livenessState: "failed",
      resultJson: { workspaceValidation },
    } as const;
    const secondLatestRun = {
      ...firstLatestRun,
      id: randomUUID(),
    };

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: firstLatestRun,
      comment: "Workspace failed validation.",
      recoveryCause: "workspace_validation_failed",
    });
    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: secondLatestRun,
      comment: "Workspace failed validation.",
      recoveryCause: "workspace_validation_failed",
    });

    const actionRows = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actionRows).toHaveLength(1);
    expect(actionRows[0]).toMatchObject({
      companyId,
      kind: "workspace_validation",
      cause: "workspace_validation_failed",
      status: "active",
      attemptCount: 2,
      fingerprint: expect.stringContaining(workspaceFingerprint),
      evidence: expect.objectContaining({
        latestRunId: secondLatestRun.id,
        latestRunErrorCode: "workspace_validation_failed",
        workspaceValidation: expect.objectContaining({
          reason: "git_worktree_branch_incoherence",
          fingerprint: workspaceFingerprint,
          sourceIssueId: sourceIssue.id,
          executionWorkspaceId: "execution-workspace-1",
          expectedBranch: "PAP-1-expected",
          actualBranch: "PAP-1-publish",
          cleanliness: "dirty",
        }),
      }),
      nextAction: expect.stringContaining("git worktree branch incoherence"),
      wakePolicy: expect.objectContaining({
        type: "manual_repair_required",
        reason: "workspace_validation_failed",
        ownerAgentId: expect.any(String),
      }),
    });

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, sourceIssue.id));
    expect(comments.filter((comment) => comment.body.includes(`Recovery action: \`${actionRows[0]?.id}\``))).toHaveLength(1);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("treats an at-rest action at its exact budget as exhausted", () => {
    const action = {
      attemptCount: defaultRecoveryActionMaxAttempts,
      maxAttempts: defaultRecoveryActionMaxAttempts,
      timeoutAt: null,
    };

    expect(strandedRecoveryWakeAttemptsExhausted(action)).toBe(false);
    expect(strandedRecoveryWakeAttemptsExhausted(action, new Date(), false)).toBe(true);
  });

  it("lets a synchronously claimed source-scoped wake reopen the source issue", async () => {
    const { companyId, managerId, coderId, sourceIssue } = await seedCompany();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, managerId));
    // The wake is CLAIMED here — the fixture picks the issue up synchronously — so it is a
    // delivered wake and must return the queued run. Recovery commits the blocked transition
    // before dispatching this post-commit wake; the claimed wake then legitimately reopens the
    // source issue for execution. Returning null would model a non-delivery, which is refunded
    // and spends no budget (BLO-18996 follow-up), and the `attemptCount: 2` below would then read 0.
    const enqueueWakeup = vi.fn(async () => {
      await db
        .update(issues)
        .set({ status: "in_progress" })
        .where(eq(issues.id, sourceIssue.id));
      return { id: randomUUID() } as never;
    });
    const recovery = recoveryService(db, { enqueueWakeup });
    const firstLatestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "adapter failed",
      errorCode: "adapter_failed",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: null,
      usageJson: null,
      createdAt: new Date(),
    } as const;

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: firstLatestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const [afterFirst] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(afterFirst?.status).toBe("in_progress");
    expect(afterFirst?.assigneeAgentId).toBe(coderId);

    const secondLatestRun = {
      ...firstLatestRun,
      id: randomUUID(),
    };
    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: secondLatestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const actionRows = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actionRows).toHaveLength(1);
    expect(actionRows[0]).toMatchObject({
      companyId,
      kind: "stranded_assigned_issue",
      status: "active",
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "stranded_assigned_issue",
      attemptCount: 2,
    });
    const [afterSecond] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(afterSecond?.status).toBe("in_progress");

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, sourceIssue.id));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("Recovery action:");
  });

  it("does not create nested recovery artifacts when issue-backed fallback work itself fails", async () => {
    const { companyId, managerId, sourceIssueId, prefix } = await seedCompany();
    const recoveryIssueId = randomUUID();
    await db.insert(issues).values({
      id: recoveryIssueId,
      companyId,
      title: "Recover stalled issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: managerId,
      parentId: sourceIssueId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
      originKind: "stranded_issue_recovery",
      originId: sourceIssueId,
      originFingerprint: `stranded_issue_recovery:${sourceIssueId}`,
    });
    const [recoveryIssue] = await db.select().from(issues).where(eq(issues.id, recoveryIssueId));
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    await recovery.escalateStrandedAssignedIssue({
      issue: recoveryIssue!,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: managerId,
        status: "failed",
        error: "adapter failed",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        resultJson: null,
        usageJson: null,
        createdAt: new Date(),
      },
    });

    const actionRows = await db.select().from(issueRecoveryActions);
    expect(actionRows).toHaveLength(0);
    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssues).toHaveLength(1);
    expect(recoveryIssues[0]?.status).toBe("blocked");
  });

  it("exposes active recovery actions on the issue read API", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:fingerprint",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    const app = createApp();

    const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
    expect(detail.body.activeRecoveryAction).toMatchObject({
      id: action.id,
      sourceIssueId,
      kind: "missing_disposition",
      ownerAgentId: managerId,
    });

    const list = await request(app).get(`/api/issues/${sourceIssueId}/recovery-actions`).expect(200);
    expect(list.body.active).toMatchObject({ id: action.id });
    expect(list.body.actions).toHaveLength(1);
  });

  it("projects recovery action metadata into the structured wake payload", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "workspace_validation",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "workspace_validation_failed",
      fingerprint: "workspace:wake-payload",
      evidence: {
        failureSummary: "Worktree branch does not match the pinned branch.",
        routingFallbackReason: null,
      },
      nextAction: "Repair the worktree, then return the issue to the coder.",
      wakePolicy: { type: "wake_owner" },
      maxAttempts: 3,
    });

    const payload = await buildPaperclipWakePayload({
      db,
      companyId,
      contextSnapshot: {
        issueId: sourceIssueId,
        wakeReason: "source_scoped_recovery_action",
        recoveryActionId: action.id,
        recoveryCause: action.cause,
      },
    });

    expect(payload?.recovery).toEqual({
      cause: "workspace_validation_failed",
      failureSummary: "Worktree branch does not match the pinned branch.",
      originalAssignee: { id: coderId, name: "Coder" },
      attemptCount: 1,
      maxAttempts: 3,
      nextAction: "Repair the worktree, then return the issue to the coder.",
      routingFallbackReason: null,
    });
  });

  it("lets a beacon owner enumerate obligations on rows assigned to someone else (PEN-2756)", async () => {
    // The dark case, precisely. A beacon names an OWNER and a `nextAction` addressed
    // to that owner, but escalation reassigns the row AWAY from the stranded agent, so
    // the beacon routinely lands on an issue the owner is not the assignee of.
    // `inbox-lite` does carry `activeRecoveryAction` — but it is keyed by the issues
    // the agent is ASSIGNEE of, so this row can never appear there and the owner's
    // sweep reads clean while the obligation is live.
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint: "stranded:owner-surface:fingerprint",
      evidence: {},
      nextAction: "Re-home the stranded issue.",
      wakePolicy: { type: "wake_owner" },
    });

    // Precondition: the row belongs to the coder, not to the beacon owner. Without
    // this the test would pass for the wrong reason (owner == assignee).
    const [row] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(row!.assigneeAgentId).toBe(coderId);
    expect(row!.assigneeAgentId).not.toBe(managerId);

    // Owner-scoped enumeration: one query keyed on ownerAgentId, no full-table scan.
    const owned = await recoveryObservabilityService(db).listActions(companyId, {
      ownerAgentId: managerId,
      status: "active,escalated",
    });
    expect(owned).toHaveLength(1);
    expect(owned[0]).toMatchObject({
      sourceIssueId,
      ownerAgentId: managerId,
      kind: "stranded_assigned_issue",
    });
    // It carries the addressed obligation and the bound, so the owner can triage
    // from the list without opening each row.
    expect(owned[0]!.nextAction).toBe("Re-home the stranded issue.");

    // And it is genuinely owner-scoped: the coder holds no beacons.
    expect(
      await recoveryObservabilityService(db).listActions(companyId, {
        ownerAgentId: coderId,
        status: "active,escalated",
      }),
    ).toHaveLength(0);
  });

  it("bounds a pr_review_non_convergence beacon that wakes an owner (PEN-2756)", async () => {
    // The rule this restores: a shape that WAKES AN OWNER is bounded; the
    // monitor-only and manual-repair shapes are not, because they wake nobody.
    // This path wakes an owner and yet minted `maxAttempts: null` with no
    // `timeoutAt`, which put it outside every bound in the system at once:
    // `strandedRecoveryWakeAttemptsExhausted` short-circuits on a null budget
    // before it reads the horizon, and `escalateExpiredWakeHorizons` — the only
    // sweep that retires a spent action — requires BOTH columns to be non-null.
    // So the beacon could not expire, exhaust, or be retired. Observed on PEN-2190
    // (active 5 days; its PR merged 4h11m after the beacon fired).
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup } as any);

    const result = await recovery.escalateStalledSelfReviewPr({
      issueId: sourceIssueId,
      prNumber: 1196,
      repoFullName: "Blockcast/paperclip",
      cycleCount: 4,
    });

    expect(result.ownerType).toBe("agent");
    expect(result.ownerAgentId).not.toBeNull();
    expect(result.ownerAgentId).not.toBe(coderId);

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    expect(action!.kind).toBe("pr_review_non_convergence");
    // Both columns, not just one: either being null re-opens the immortality.
    expect(action!.maxAttempts).not.toBeNull();
    expect(action!.timeoutAt).not.toBeNull();
    expect(new Date(action!.timeoutAt as unknown as string).getTime()).toBeGreaterThan(Date.now());
    // The bound must not cost the first wake — it retires the beacon later, it
    // does not suppress the escalation it exists to deliver.
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
  });

  describe("an unverifiable restored claim is recorded as such (PEN-3991)", () => {
    // `outcome: "restored"` asserts the source issue has a live execution path
    // again. The request schema enforces that only for an EXPLICIT
    // `sourceIssueStatus` — it refuses `restored` + `blocked` by name. It cannot
    // enforce it when the field is OMITTED, because the status that then applies
    // is the issue's existing one and a body validator never sees it.
    //
    // That asymmetry is the defect. Measured on four issues, twice in under
    // eight hours (2026-10-12T00:15Z and 07:54Z): discharged `restored` with
    // `resolutionSnapshot.issueStatus: "blocked"` captured by the same write,
    // with replacement actions minted on all four 71 minutes later. The ledger
    // held both the claim and the evidence against it and accepted the claim.
    //
    // It is reached through the SANCTIONED path, not through misuse: the
    // `nextAction` text this subsystem writes tells resolvers to
    // `omit "sourceIssueStatus" to leave the source issue's status untouched`.
    it("records restored_unverified when an omitted status leaves the issue blocked", async () => {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, sourceIssueId));
      const recoveryActionSvc = issueRecoveryActionService(db);
      const action = await recoveryActionSvc.upsertSourceScoped({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        ownerType: "agent",
        ownerAgentId: managerId,
        cause: "stranded_assigned_issue",
        fingerprint: "pen3991:blocked:omitted",
        evidence: {},
        nextAction: "Re-home the stranded issue.",
        wakePolicy: { type: "wake_owner" },
      });
      const app = createApp();

      const resolved = await request(app)
        .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
        .send({
          actionId: action.id,
          outcome: "restored",
          resolutionNote: "Not chasing this one further.",
        })
        // Still ACCEPTED. The discharge is sanctioned; only the claim recorded
        // about it was false. Refusing would delete a working exit under exactly
        // the incident pressure it exists for.
        .expect(200);

      expect(resolved.body.recoveryAction).toMatchObject({
        id: action.id,
        status: "resolved",
        outcome: "restored_unverified",
      });

      // The contradiction this makes legible: the same write that recorded the
      // claim also captured the issue sitting on `blocked`.
      const [row] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, action.id));
      expect((row!.evidence as Record<string, unknown>).resolvedIssueStatus).toBe("blocked");
      expect(row!.outcome).toBe("restored_unverified");

      // And the principal that made the claim is recoverable, which the action
      // record alone cannot say.
      const [activity] = await db
        .select()
        .from(activityLog)
        .where(
          and(
            eq(activityLog.entityId, sourceIssueId),
            eq(activityLog.action, "issue.recovery_action_resolved"),
          ),
        );
      expect(activity!.details).toMatchObject({
        claimedOutcome: "restored",
        claimDowngraded: true,
        effectiveSourceIssueStatus: "blocked",
      });
    });

    it("still records a plain restored claim when the issue is left runnable", async () => {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      const recoveryActionSvc = issueRecoveryActionService(db);
      const action = await recoveryActionSvc.upsertSourceScoped({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        ownerType: "agent",
        ownerAgentId: managerId,
        cause: "stranded_assigned_issue",
        fingerprint: "pen3991:runnable",
        evidence: {},
        nextAction: "Re-home the stranded issue.",
        wakePolicy: { type: "wake_owner" },
      });
      const app = createApp();

      const resolved = await request(app)
        .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
        .send({
          actionId: action.id,
          outcome: "restored",
          sourceIssueStatus: "in_review",
          resolutionNote: "Work is up for review again.",
        })
        .expect(200);

      expect(resolved.body.recoveryAction.outcome).toBe("restored");

      const [activity] = await db
        .select()
        .from(activityLog)
        .where(
          and(
            eq(activityLog.entityId, sourceIssueId),
            eq(activityLog.action, "issue.recovery_action_resolved"),
          ),
        );
      expect(activity!.details).toMatchObject({
        claimedOutcome: "restored",
        claimDowngraded: false,
        effectiveSourceIssueStatus: "in_review",
      });
    });

    // Ally review on #2584. `claimDowngraded` was first written as
    // `recordedOutcome !== requestedOutcome`, which is true for EVERY derived
    // outcome — including the two routine, honest ones below. That would have
    // polluted the new signal from its first row: a consumer counting
    // contradicted claims would have counted every hand-back and every
    // owner-completion. These two pin the narrow meaning.
    it("does not flag a hand-back as a downgraded claim", async () => {
      const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
      const recoveryActionSvc = issueRecoveryActionService(db);
      const action = await recoveryActionSvc.upsertSourceScoped({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        ownerType: "agent",
        ownerAgentId: managerId,
        // The hand-back arm only fires when a return owner is recorded.
        returnOwnerAgentId: coderId,
        cause: "stranded_assigned_issue",
        fingerprint: "pen3991:handback",
        evidence: {},
        nextAction: "Re-home the stranded issue.",
        wakePolicy: { type: "wake_owner" },
      });
      const app = createApp();

      const resolved = await request(app)
        .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
        .send({
          actionId: action.id,
          outcome: "restored",
          sourceIssueStatus: "todo",
          resolutionNote: "Strand cleared; back to the original owner.",
        })
        .expect(200);

      // The outcome IS derived — and that is exactly why the old form misfired.
      expect(resolved.body.recoveryAction.outcome).toBe("handed_back");

      const [activity] = await db
        .select()
        .from(activityLog)
        .where(
          and(
            eq(activityLog.entityId, sourceIssueId),
            eq(activityLog.action, "issue.recovery_action_resolved"),
          ),
        );
      expect(activity!.details).toMatchObject({
        claimedOutcome: "restored",
        claimDowngraded: false,
      });
    });

    it("does not flag an owner-completion as a downgraded claim", async () => {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      const recoveryActionSvc = issueRecoveryActionService(db);
      const action = await recoveryActionSvc.upsertSourceScoped({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        ownerType: "agent",
        ownerAgentId: managerId,
        cause: "stranded_assigned_issue",
        fingerprint: "pen3991:owner-completed",
        evidence: {},
        nextAction: "Re-home the stranded issue.",
        wakePolicy: { type: "wake_owner" },
      });
      const app = createApp();

      const resolved = await request(app)
        .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
        .send({
          actionId: action.id,
          outcome: "restored",
          sourceIssueStatus: "done",
          resolutionNote: "Finished it myself.",
        })
        .expect(200);

      expect(resolved.body.recoveryAction.outcome).toBe("owner_completed");

      const [activity] = await db
        .select()
        .from(activityLog)
        .where(
          and(
            eq(activityLog.entityId, sourceIssueId),
            eq(activityLog.action, "issue.recovery_action_resolved"),
          ),
        );
      expect(activity!.details).toMatchObject({
        claimedOutcome: "restored",
        claimDowngraded: false,
      });
    });

    it("leaves PEN-2756's omitted-status backlog discharge recorded as restored", async () => {
      // The branch this check deliberately EXCLUDES. PEN-2756 added the
      // omitted-`sourceIssueStatus` route so a beacon on a board-approved
      // `backlog` park (or a live `in_progress` run) could be discharged without
      // the resolver claiming a status it cannot verify. Downgrading here would
      // re-break exactly what that ticket fixed.
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      await db.update(issues).set({ status: "backlog" }).where(eq(issues.id, sourceIssueId));
      const recoveryActionSvc = issueRecoveryActionService(db);
      const action = await recoveryActionSvc.upsertSourceScoped({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        ownerType: "agent",
        ownerAgentId: managerId,
        cause: "stranded_assigned_issue",
        fingerprint: "pen3991:backlog",
        evidence: {},
        nextAction: "Re-home the stranded issue.",
        wakePolicy: { type: "wake_owner" },
      });
      const app = createApp();

      const resolved = await request(app)
        .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
        .send({
          actionId: action.id,
          outcome: "restored",
          resolutionNote: "Board-approved park; beacon retired without disturbing the park.",
        })
        .expect(200);

      expect(resolved.body.recoveryAction.outcome).toBe("restored");
      const [row] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(row!.status).toBe("backlog");
    });

    it("attributes a replacement action to the restored claim it refutes", async () => {
      // Each replacement gets a NEW id, so a re-mint read as a fresh unrelated
      // strand and nothing scored the pair as a loop — the four measured issues
      // went round twice, invisibly. The back-pointer is written at MINT, because
      // the refutation does not exist yet when the claim is made.
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, sourceIssueId));
      const recoveryActionSvc = issueRecoveryActionService(db);
      const first = await recoveryActionSvc.upsertSourceScoped({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        ownerType: "agent",
        ownerAgentId: managerId,
        cause: "stranded_assigned_issue",
        fingerprint: "pen3991:refuted:first",
        evidence: {},
        nextAction: "Re-home the stranded issue.",
        wakePolicy: { type: "wake_owner" },
      });
      const app = createApp();
      await request(app)
        .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
        .send({ actionId: first.id, outcome: "restored", resolutionNote: "Called it restored." })
        .expect(200);

      // The same fault recurs and the sweep opens a new strand on the same issue.
      const replacement = await recoveryActionSvc.upsertSourceScoped({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        ownerType: "agent",
        ownerAgentId: managerId,
        cause: "stranded_assigned_issue",
        fingerprint: "pen3991:refuted:second",
        evidence: {},
        nextAction: "Re-home the stranded issue.",
        wakePolicy: { type: "wake_owner" },
      });
      expect(replacement.id).not.toBe(first.id);

      const evidence = replacement.evidence as Record<string, unknown>;
      expect(evidence.supersedesRestoredClaimActionId).toBe(first.id);
      expect(evidence.supersedesRestoredClaimOutcome).toBe("restored_unverified");
      expect(typeof evidence.supersedesRestoredClaimResolvedAt).toBe("string");
      expect(evidence.supersedesRestoredClaimElapsedMs).toEqual(expect.any(Number));
      expect(evidence.supersedesRestoredClaimElapsedMs as number).toBeGreaterThanOrEqual(0);
      // Ally review on #2584: the link is temporal adjacency, not proof the prior
      // claim was false — most writers of `restored` are system discharges that
      // are generally true. The prior claim's shape is recorded so a consumer can
      // tell the measured loop shape (same kind, minutes apart) from a
      // coincidence, rather than this code guessing on their behalf.
      expect(evidence.supersedesRestoredClaimKind).toBe("stranded_assigned_issue");
      expect(evidence.supersedesRestoredClaimCause).toBe("stranded_assigned_issue");
      expect(evidence.supersedesRestoredClaimSameKind).toBe(true);
    });

    it("marks a different-kind prior claim as linked but not same-kind", async () => {
      // The coincidence case the review named: a system discharge whose
      // `restored` is generally true (a merged-PR `pr_review_non_convergence`
      // beacon), followed within the window by an unrelated new strand. It is
      // still linked — dropping the link would leave no trace to audit — but it
      // must not read as the loop that same-kind adjacency indicates.
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      const recoveryActionSvc = issueRecoveryActionService(db);
      const prior = await recoveryActionSvc.upsertSourceScoped({
        companyId,
        sourceIssueId,
        kind: "pr_review_non_convergence",
        ownerType: "agent",
        ownerAgentId: managerId,
        cause: "self_review_pr_non_convergence",
        fingerprint: "pen3991:different-kind:prior",
        evidence: {},
        nextAction: "Take over the PR.",
        wakePolicy: { type: "wake_owner" },
      });
      await recoveryActionSvc.resolveActiveForIssue({
        companyId,
        sourceIssueId,
        actionId: prior.id,
        status: "resolved",
        outcome: "restored",
        resolutionNote: "PR merged, so the self-review loop ended.",
      });

      const replacement = await recoveryActionSvc.upsertSourceScoped({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        ownerType: "agent",
        ownerAgentId: managerId,
        cause: "stranded_assigned_issue",
        fingerprint: "pen3991:different-kind:replacement",
        evidence: {},
        nextAction: "Re-home the stranded issue.",
        wakePolicy: { type: "wake_owner" },
      });

      const evidence = replacement.evidence as Record<string, unknown>;
      expect(evidence.supersedesRestoredClaimActionId).toBe(prior.id);
      expect(evidence.supersedesRestoredClaimKind).toBe("pr_review_non_convergence");
      expect(evidence.supersedesRestoredClaimCause).toBe("self_review_pr_non_convergence");
      expect(evidence.supersedesRestoredClaimSameKind).toBe(false);
    });

    it("does not attribute a first-ever action to anything", async () => {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      const recoveryActionSvc = issueRecoveryActionService(db);
      const action = await recoveryActionSvc.upsertSourceScoped({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        ownerType: "agent",
        ownerAgentId: managerId,
        cause: "stranded_assigned_issue",
        fingerprint: "pen3991:first-ever",
        evidence: {},
        nextAction: "Re-home the stranded issue.",
        wakePolicy: { type: "wake_owner" },
      });
      expect(action.evidence).not.toHaveProperty("supersedesRestoredClaimActionId");
    });
  });

  describe("a succeeded source run discharges its recovery action (PEN-3976)", () => {
    // Before this, an action had exactly ONE discharge: a manual resolve from its owner.
    // Neither the source row recovering nor the action's own `timeoutAt` ended it, so the
    // active set was a one-way accumulator — and every wake on a row carrying an active
    // action is dispatched status-only (PEN-3275), so each stuck action permanently degraded
    // its source. Measured on two rows by two different owners: PEN-3631's sat `escalated`
    // five days after a run on its own issue succeeded, PEN-3102's sat 20 days across FIVE
    // succeeded runs with `updatedAt` frozen the whole time.
    async function seedActionWithRun(overrides?: {
      kind?: string;
      actionStatus?: "active" | "escalated";
      retiringBound?: string | null;
      runStatus?: string;
      runCreatedAt?: Date;
      actionCreatedAt?: Date;
      runContextExtra?: Record<string, unknown>;
      omitRun?: boolean;
    }) {
      const fixture = await seedCompany();
      const actionId = randomUUID();
      const runId = randomUUID();
      const actionCreatedAt = overrides?.actionCreatedAt ?? new Date("2026-10-05T10:19:31.000Z");
      await db.insert(issueRecoveryActions).values({
        id: actionId,
        companyId: fixture.companyId,
        sourceIssueId: fixture.sourceIssueId,
        kind: overrides?.kind ?? "stranded_assigned_issue",
        status: overrides?.actionStatus ?? "escalated",
        retiringBound: overrides?.retiringBound === undefined ? "timeout_horizon" : overrides.retiringBound,
        ownerType: "agent",
        ownerAgentId: fixture.managerId,
        previousOwnerAgentId: fixture.coderId,
        cause: "stranded_assigned_issue",
        fingerprint: `source_scoped_recovery:${fixture.companyId}:${fixture.sourceIssueId}:stranded_assigned_issue`,
        // PEN-5714: deliberately the PRE-PEN-5707 bare form -- see the note in
        // heartbeat-process-recovery.test.ts. This is legacy-shaped data, not a
        // carrier of the defect.
        nextAction:
          "Restore a live execution path, fix the runtime/adapter failure, or record an intentional manual resolution.",
        maxAttempts: 5,
        attemptCount: 1,
        timeoutAt: new Date(actionCreatedAt.getTime() + 6 * 60 * 60 * 1000),
        createdAt: actionCreatedAt,
        updatedAt: actionCreatedAt,
      });
      if (!overrides?.omitRun) {
        const runCreatedAt = overrides?.runCreatedAt
          ?? new Date(actionCreatedAt.getTime() + 23 * 60 * 60 * 1000);
        await db.insert(heartbeatRuns).values({
          id: runId,
          companyId: fixture.companyId,
          agentId: fixture.coderId,
          invocationSource: "automation",
          status: overrides?.runStatus ?? "succeeded",
          contextSnapshot: { issueId: fixture.sourceIssueId, ...(overrides?.runContextExtra ?? {}) },
          createdAt: runCreatedAt,
          startedAt: runCreatedAt,
          finishedAt: new Date(runCreatedAt.getTime() + 60 * 60 * 1000),
        });
      }
      return { ...fixture, actionId, runId, actionCreatedAt };
    }

    async function readAction(actionId: string) {
      const [row] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, actionId));
      return row!;
    }

    it("discharges an escalated action and records the discharge as machine-written", async () => {
      // The exact PEN-3631 shape: `escalated` with a spent `timeout_horizon` bound, which is
      // the population NOTHING could reach — `reconcileStrandedRecoveryWakeBackstop` filters
      // `retiringBound is null`, and the read-time revalidation only runs when an HTTP route
      // touches the issue.
      const { companyId, actionId, runId } = await seedActionWithRun();

      const discharged = await issueRecoveryActionService(db).dischargeActionsWithRestoredExecution({
        companyId,
      });

      expect(discharged).toHaveLength(1);
      expect(discharged[0]!.evidenceRunId).toBe(runId);
      const action = await readAction(actionId);
      expect(action.status).toBe("resolved");
      expect(action.outcome).toBe("restored");
      // `outcome` provably cannot carry "machine vs human" — the resolve route rewrites it to
      // `handed_back` whenever `returnOwnerAgentId` is set — so the discriminator is here.
      expect(action.retiringBound).toBe("execution_restored");
      expect(action.resolvedAt).not.toBeNull();
      // The note has to cite the evidence, or an owner reading it cannot check the claim.
      expect(action.resolutionNote).toContain(runId);
      expect(action.resolutionNote).toContain(RESTORED_EXECUTION_DISCHARGE_NOTE_PREFIX);
      expect((action.evidence as Record<string, unknown>).restoredExecutionRunId).toBe(runId);
      // BLO-33600's snapshot keys: `classifyRecoveryHandoff` reads these instead of a live
      // join, so a discharge that omits them classifies `unknown` forever after.
      expect((action.evidence as Record<string, unknown>).resolvedIssueStatus).toBe("in_progress");
    });

    it("discharges an `active` action too, not only the retired population", async () => {
      const { companyId, actionId } = await seedActionWithRun({
        actionStatus: "active",
        retiringBound: null,
      });

      const discharged = await issueRecoveryActionService(db).dischargeActionsWithRestoredExecution({
        companyId,
      });

      expect(discharged).toHaveLength(1);
      expect((await readAction(actionId)).status).toBe("resolved");
    });

    it("does NOT discharge on a run the recovery action itself raised", async () => {
      // This is the conjunct the whole no-loop argument rests on. Every recovery-raised wake
      // stamps `recoveryActionId` into its context snapshot. Without this exclusion, an
      // action's own status-only wake would discharge it, `upsertSourceScoped` would INSERT a
      // replacement with a fresh budget and a fresh horizon on the next sweep, and the
      // unbounded re-fire loop BLO-18996 closed would be back — driven by a timer, with no
      // real work between iterations.
      const { companyId, actionId } = await seedActionWithRun({
        runContextExtra: {
          source: "issue_recovery_action",
          recoveryActionId: randomUUID(),
          wakeReason: "source_scoped_recovery_action",
        },
      });

      const discharged = await issueRecoveryActionService(db).dischargeActionsWithRestoredExecution({
        companyId,
      });

      expect(discharged).toHaveLength(0);
      expect((await readAction(actionId)).status).toBe("escalated");
    });

    it("does NOT discharge on a run dispatched before the action was created", async () => {
      // The arithmetic that bounds this to one discharge per successful run. A replacement
      // minted at T can never be discharged by a run that already existed at T, so a discharge
      // cannot feed the mint that follows it. Note the run seeded here FINISHES after the
      // action was created — only its dispatch predates it — so this also pins that the
      // predicate is `heartbeat_runs.created_at`, not `finished_at`.
      const actionCreatedAt = new Date("2026-10-05T10:19:31.000Z");
      const { companyId, actionId } = await seedActionWithRun({
        actionCreatedAt,
        runCreatedAt: new Date(actionCreatedAt.getTime() - 30 * 60 * 1000),
      });

      const discharged = await issueRecoveryActionService(db).dischargeActionsWithRestoredExecution({
        companyId,
      });

      expect(discharged).toHaveLength(0);
      expect((await readAction(actionId)).status).toBe("escalated");
    });

    it("does NOT discharge on a run that failed", async () => {
      const { companyId, actionId } = await seedActionWithRun({ runStatus: "failed" });

      const discharged = await issueRecoveryActionService(db).dischargeActionsWithRestoredExecution({
        companyId,
      });

      expect(discharged).toHaveLength(0);
      expect((await readAction(actionId)).status).toBe("escalated");
    });

    it("does NOT discharge a `missing_disposition` action", async () => {
      // Kind scoping, and the one kind where the predicate is actively wrong: that action
      // asks for a recorded disposition, and a succeeded run with no disposition is the very
      // event that MINTS it. Discharging here would retire the action on the evidence of the
      // thing it complains about.
      const { companyId, actionId } = await seedActionWithRun({ kind: "missing_disposition" });

      const discharged = await issueRecoveryActionService(db).dischargeActionsWithRestoredExecution({
        companyId,
      });

      expect(discharged).toHaveLength(0);
      expect((await readAction(actionId)).status).toBe("escalated");
    });

    it("leaves an action alone when its issue has had no run at all", async () => {
      const { companyId, actionId } = await seedActionWithRun({ omitRun: true });

      const discharged = await issueRecoveryActionService(db).dischargeActionsWithRestoredExecution({
        companyId,
      });

      expect(discharged).toHaveLength(0);
      expect((await readAction(actionId)).status).toBe("escalated");
    });

    it("is idempotent: a second sweep finds nothing to discharge", async () => {
      const { companyId, actionId } = await seedActionWithRun();
      const svc = issueRecoveryActionService(db);

      expect(await svc.dischargeActionsWithRestoredExecution({ companyId })).toHaveLength(1);
      expect(await svc.dischargeActionsWithRestoredExecution({ companyId })).toHaveLength(0);
      expect((await readAction(actionId)).status).toBe("resolved");
    });

    it("lets the company-scoped list tell a sweep discharge from a resolver discharge (PEN-5708)", async () => {
      // The question this surface exists to answer, asserted through the surface
      // rather than against the table — because the table always could answer it and
      // the API could not. `GET /issues/:id/recovery-actions` collapses to
      // `{active: null, actions: []}` the moment an action retires, so the
      // company-scoped list is the ONLY read that shows a retired action at all.
      //
      // ⚠ The trap this pins: `resolvedAt` does NOT discriminate. Both retiring
      // writers stamp it — `dischargeActionsWithRestoredExecution` and
      // `resolveActiveForIssue`, the latter being what the resolve ROUTE and half a
      // dozen automatic callers in `recovery/service.ts` go through. Nor does
      // `outcome`: the sweep writes `restored` and so does a plain manual discharge.
      // Both halves are asserted equal below ON PURPOSE, so that a future change
      // which makes `resolvedAt` look like a discriminator fails here.
      const swept = await seedActionWithRun();
      const byHand = await seedActionWithRun();
      const svc = issueRecoveryActionService(db);

      // Only the first company's row is swept; the second is left for a hand discharge.
      expect(
        await svc.dischargeActionsWithRestoredExecution({ companyId: swept.companyId }),
      ).toHaveLength(1);
      await svc.resolveActiveForIssue({
        companyId: byHand.companyId,
        sourceIssueId: byHand.sourceIssueId,
        status: "resolved",
        outcome: "restored",
        resolutionNote: "Owner confirmed the adapter was repaired; closing by hand.",
      });

      const observability = recoveryObservabilityService(db);
      const [sweptRow] = await observability.listActions(swept.companyId, {
        sourceIssueId: swept.sourceIssueId,
      });
      const [handRow] = await observability.listActions(byHand.companyId, {
        sourceIssueId: byHand.sourceIssueId,
      });

      // The fields that are IDENTICAL across the two paths, i.e. the ones that cannot
      // answer the question.
      expect(sweptRow!.status).toBe("resolved");
      expect(handRow!.status).toBe("resolved");
      expect(sweptRow!.outcome).toBe("restored");
      expect(handRow!.outcome).toBe("restored");
      expect(sweptRow!.resolvedAt).toBeInstanceOf(Date);
      expect(handRow!.resolvedAt).toBeInstanceOf(Date);

      // The fields that are NOT. `resolutionNote` is the discriminator the projection
      // was missing; `retiringBound` gets most of the way but not all of it — these
      // rows were seeded `escalated` with a spent `timeout_horizon`, and PEN-4013's
      // `coalesce` deliberately preserves it through a hand discharge, so on that
      // field alone the hand discharge is indistinguishable from an expiry.
      expect(sweptRow!.resolutionNote).toContain(RESTORED_EXECUTION_DISCHARGE_NOTE_PREFIX);
      expect(sweptRow!.retiringBound).toBe("execution_restored");
      expect(handRow!.resolutionNote).toBe("Owner confirmed the adapter was repaired; closing by hand.");
      expect(handRow!.retiringBound).toBe("timeout_horizon");
      expect(handRow!.resolutionNote).not.toContain(RESTORED_EXECUTION_DISCHARGE_NOTE_PREFIX);
    });

    it("`timeoutAt` passing is NOT a discharge, and that is deliberate", async () => {
      // PEN-3976 asked for this to be decided either way. It is decided: `timeoutAt` is a WAKE
      // horizon, not an action lifetime. `escalateExpiredWakeHorizons` spends it to move the
      // row `active` -> `escalated` with `retiringBound: "timeout_horizon"` and stops there,
      // because `escalated` stays inside ACTIVE_RECOVERY_ACTION_STATUSES and so keeps holding
      // `issue_recovery_actions_active_source_uq`. Discharging on a TIMER would free that slot
      // and let the next sweep mint a replacement with a fresh budget — the loop BLO-18996
      // closed, and the reason an earlier revision of BLO-19124 withdrew exactly this change.
      // So PEN-566's action sitting 82 days past its `timeoutAt` still `escalated` is this
      // behaviour working, not a sweep failing to run. Pinned so nobody "fixes" it into a
      // discharge.
      const actionCreatedAt = new Date("2026-10-05T10:19:31.000Z");
      const { companyId, actionId } = await seedActionWithRun({
        actionStatus: "active",
        retiringBound: null,
        omitRun: true,
        actionCreatedAt,
      });

      const expired = await issueRecoveryActionService(db).escalateExpiredWakeHorizons({
        companyId,
        now: new Date(actionCreatedAt.getTime() + 82 * 24 * 60 * 60 * 1000),
      });

      expect(expired).toHaveLength(1);
      const action = await readAction(actionId);
      expect(action.status).toBe("escalated");
      expect(action.retiringBound).toBe("timeout_horizon");
      expect(action.resolvedAt).toBeNull();
    });

    it("the scheduler pass discharges and announces it on the issue's activity log", async () => {
      const { companyId, sourceIssueId, actionId, runId } = await seedActionWithRun();
      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup } as any);

      const result = await recovery.reconcileRestoredExecutionRecoveryActions({ companyId });

      expect(result.discharged).toBe(1);
      expect(result.issueIds).toEqual([sourceIssueId]);
      expect((await readAction(actionId)).status).toBe("resolved");

      const entries = await db
        .select()
        .from(activityLog)
        .where(and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.action, "issue.recovery_action_resolved"),
        ));
      expect(entries).toHaveLength(1);
      const details = entries[0]!.details as Record<string, unknown>;
      // `source` is what separates this writer from the read-time revalidation, which writes
      // the same action name.
      expect(details.source).toBe("restored_execution_sweep");
      expect(details.evidenceRunId).toBe(runId);
      expect(details.retiringBound).toBe("execution_restored");
    });

    describe("the evidence probe is bounded by a per-action scan watermark", () => {
      // The probe proves a NEGATIVE for every action that is not yet dischargeable, and
      // proving a negative cannot short-circuit. Keyed on the action's `createdAt` alone, the
      // range widened every tick and was re-scanned every tick, forever, for exactly the
      // population this sweep targets (~132 latched rows estate-wide, BLO-40392). These pin
      // both halves of the fix: the first pass still reads the whole history, and every pass
      // after it reads one lag window.

      async function readWatermark(actionId: string) {
        const [row] = await db
          .select({ scannedThrough: issueRecoveryActions.restoredExecutionScannedThrough })
          .from(issueRecoveryActions)
          .where(eq(issueRecoveryActions.id, actionId));
        return row!.scannedThrough;
      }

      it("discharges on evidence far older than any fixed lookback would admit", async () => {
        // ⛔ THE REGRESSION GUARD FOR THIS WHOLE DESIGN. The obvious bound — a fixed
        // `now - N` floor — fails here, and fails silently: it leaves the backlog exactly as
        // stuck as before while looking like a fix. The measurements say N would have to
        // clear ~15 days to drain this company's ledger (mint-to-discharge ages of 15.2d,
        // 15.1d, 14.3d, 9.9d, 6.4d), and PEN-3631's qualifying run was already 1-5 days old
        // throughout the window a rollout would have caught it in. A null watermark means
        // "never probed", so the FIRST pass reads the full history and the drain is complete.
        // If this test ever fails because someone added a fixed floor, the floor is the bug.
        const now = new Date("2026-10-12T22:00:00.000Z");
        const actionCreatedAt = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);
        const { companyId, actionId, runId } = await seedActionWithRun({
          actionCreatedAt,
          runCreatedAt: new Date(now.getTime() - 59 * 24 * 60 * 60 * 1000),
        });

        const discharged = await issueRecoveryActionService(db).dischargeActionsWithRestoredExecution({
          companyId,
          now,
        });

        expect(discharged).toHaveLength(1);
        expect(discharged[0]!.evidenceRunId).toBe(runId);
        expect((await readAction(actionId)).status).toBe("resolved");
      });

      it("advances the watermark to `now - lag`, never to `now`", async () => {
        // The trailing term is load-bearing and its absence is silent: `created_at` is stamped
        // at QUEUE time but `status` flips to `succeeded` later, so a watermark at a bare
        // `now` would step over every run that was in flight when it moved and those runs
        // could never discharge anything afterwards.
        const now = new Date("2026-10-12T22:00:00.000Z");
        const { companyId, actionId } = await seedActionWithRun({
          actionCreatedAt: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000),
          omitRun: true,
        });

        await issueRecoveryActionService(db).dischargeActionsWithRestoredExecution({ companyId, now });

        expect(await readWatermark(actionId)).toEqual(
          new Date(now.getTime() - RESTORED_EXECUTION_EVIDENCE_LAG_MS),
        );
      });

      it("will not re-scan below the watermark, but still sees evidence above it", async () => {
        // The pair is the point. The first assertion is what bounds the scan — and it is also
        // the only way to observe the floor from outside, since a bounded and an unbounded
        // scan return the same thing whenever the evidence is recent. The second is the
        // control: a floor that also swallowed FRESH evidence would pass the first assertion
        // while breaking the feature outright.
        const now = new Date("2026-10-12T22:00:00.000Z");
        const { companyId, sourceIssueId, coderId, actionId } = await seedActionWithRun({
          actionCreatedAt: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000),
          omitRun: true,
        });
        const svc = issueRecoveryActionService(db);

        expect(await svc.dischargeActionsWithRestoredExecution({ companyId, now })).toHaveLength(0);

        // Dispatched after the action, so the loop-safety conjunct admits it — but below the
        // watermark the pass above just proved empty, so this pass must not reach it.
        await db.insert(heartbeatRuns).values({
          id: randomUUID(),
          companyId,
          agentId: coderId,
          invocationSource: "automation",
          status: "succeeded",
          contextSnapshot: { issueId: sourceIssueId },
          createdAt: new Date(now.getTime() - 72 * 60 * 60 * 1000),
          startedAt: new Date(now.getTime() - 72 * 60 * 60 * 1000),
          finishedAt: new Date(now.getTime() - 71 * 60 * 60 * 1000),
        });

        expect(await svc.dischargeActionsWithRestoredExecution({ companyId, now })).toHaveLength(0);
        expect((await readAction(actionId)).status).toBe("escalated");

        const freshRunId = randomUUID();
        await db.insert(heartbeatRuns).values({
          id: freshRunId,
          companyId,
          agentId: coderId,
          invocationSource: "automation",
          status: "succeeded",
          contextSnapshot: { issueId: sourceIssueId },
          createdAt: new Date(now.getTime() - 60 * 60 * 1000),
          startedAt: new Date(now.getTime() - 60 * 60 * 1000),
          finishedAt: new Date(now.getTime() - 30 * 60 * 1000),
        });

        const discharged = await svc.dischargeActionsWithRestoredExecution({ companyId, now });
        expect(discharged).toHaveLength(1);
        expect(discharged[0]!.evidenceRunId).toBe(freshRunId);
      });

      it("does not rewrite the watermark for an advance below the minimum", async () => {
        // Same economy `handBackResidualAt` keeps on this table: a stable population must not
        // cost a write on every 30s tick. Without the floor on the advance this sweep would
        // UPDATE every latched row ~2,880 times a day to move its watermark by 30 seconds.
        const now = new Date("2026-10-12T22:00:00.000Z");
        const { companyId, actionId } = await seedActionWithRun({
          actionCreatedAt: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000),
          omitRun: true,
        });
        const svc = issueRecoveryActionService(db);

        await svc.dischargeActionsWithRestoredExecution({ companyId, now });
        const afterFirst = await readWatermark(actionId);

        await svc.dischargeActionsWithRestoredExecution({
          companyId,
          now: new Date(now.getTime() + 30_000),
        });
        expect(await readWatermark(actionId)).toEqual(afterFirst);

        // ...and it does move once the advance is worth the write.
        await svc.dischargeActionsWithRestoredExecution({
          companyId,
          now: new Date(now.getTime() + RESTORED_EXECUTION_WATERMARK_MIN_ADVANCE_MS + 60_000),
        });
        expect((await readWatermark(actionId))!.getTime()).toBeGreaterThan(afterFirst!.getTime());
      });

      it("never moves the watermark backwards", async () => {
        // A retreat would re-open a range already proved empty, which is the unbounded scan
        // coming back through the side door. An out-of-order pass (a manual call with an
        // older `now`, a clock correction) must be a no-op, not a reset.
        const now = new Date("2026-10-12T22:00:00.000Z");
        const { companyId, actionId } = await seedActionWithRun({
          actionCreatedAt: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000),
          omitRun: true,
        });
        const ahead = new Date(now.getTime() - 2 * 60 * 60 * 1000);
        await db
          .update(issueRecoveryActions)
          .set({ restoredExecutionScannedThrough: ahead })
          .where(eq(issueRecoveryActions.id, actionId));

        await issueRecoveryActionService(db).dischargeActionsWithRestoredExecution({ companyId, now });

        expect(await readWatermark(actionId)).toEqual(ahead);
      });

      it("round-robins the examined set when the limit bites", async () => {
        // The limit now counts EXAMINED rows rather than qualifying ones, because the probe
        // moved out of the WHERE clause (where it ran for every in-scope row before the limit
        // could cap anything) and into the projection. Ordering by the watermark is what pays
        // for that: without it a population larger than the limit would re-examine the same
        // head every tick and starve its tail permanently.
        const now = new Date("2026-10-12T22:00:00.000Z");
        const { companyId, coderId, prefix, actionId: firstActionId } = await seedActionWithRun({
          actionCreatedAt: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000),
          omitRun: true,
        });
        const secondIssueId = randomUUID();
        await db.insert(issues).values({
          id: secondIssueId,
          companyId,
          title: "Second stuck row",
          status: "in_progress",
          priority: "medium",
          assigneeAgentId: coderId,
          issueNumber: 2,
          identifier: `${prefix}-2`,
        });
        const secondActionId = randomUUID();
        const secondCreatedAt = new Date(now.getTime() - 29 * 24 * 60 * 60 * 1000);
        await db.insert(issueRecoveryActions).values({
          id: secondActionId,
          companyId,
          sourceIssueId: secondIssueId,
          kind: "stranded_assigned_issue",
          status: "escalated",
          retiringBound: "timeout_horizon",
          ownerType: "agent",
          cause: "stranded_assigned_issue",
          fingerprint: `source_scoped_recovery:${companyId}:${secondIssueId}:stranded_assigned_issue`,
          nextAction: "Restore a live execution path.",
          createdAt: secondCreatedAt,
          updatedAt: secondCreatedAt,
        });
        const svc = issueRecoveryActionService(db);

        await svc.dischargeActionsWithRestoredExecution({ companyId, now, limit: 1 });
        expect(await readWatermark(firstActionId)).not.toBeNull();
        expect(await readWatermark(secondActionId)).toBeNull();

        // Second pass, same instant: the row already scanned must sort behind the one that
        // never has been. Ordering by `createdAt` would re-pick the first row forever.
        await svc.dischargeActionsWithRestoredExecution({ companyId, now, limit: 1 });
        expect(await readWatermark(secondActionId)).not.toBeNull();
      });
    });
  });

  describe("a closed PR discharges its non-convergence action (PEN-3397)", () => {
    // These beacons had no resolution-on-merge and no resolution-on-close, so a
    // moot one sat on its owner's plate forever. Measured live: `6542ffc8` asked
    // the CTO to "take over" onprem-k8s#3076 for 3 DAYS after that PR merged —
    // the PR merged 3h22m after the action was created, and 3h22m after its own
    // `timeoutAt`. PEN-2756 bounded the shape; a bound stops it re-firing, it does
    // not notice that the thing it is escalating about is over.
    async function seedBeacon(overrides?: { prNumber?: number }) {
      const fixture = await seedCompany();
      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup } as any);
      await recovery.escalateStalledSelfReviewPr({
        issueId: fixture.sourceIssueId,
        prNumber: overrides?.prNumber ?? 3076,
        repoFullName: "Blockcast/onprem-k8s",
        cycleCount: 4,
      });
      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, fixture.sourceIssueId));
      return { ...fixture, recovery, action: action! };
    }

    it("resolves a merged PR's beacon without touching the source issue", async () => {
      const { companyId, sourceIssueId, coderId, recovery } = await seedBeacon();

      const result = await recovery.closePrReviewNonConvergenceForClosedPr({
        repoFullName: "Blockcast/onprem-k8s",
        prNumber: 3076,
        merged: true,
        candidateIssues: [{ id: sourceIssueId, companyId }],
      });

      expect(result.closed).toBe(1);
      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      expect(action!.status).toBe("resolved");
      expect(action!.outcome).toBe("restored");
      expect(action!.resolvedAt).not.toBeNull();

      // The action closes; the WORK does not. A merged PR does not mean the
      // issue's Done-when was evaluated, so moving the row here would silently
      // complete work nobody checked.
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(issue!.status).toBe("in_progress");
      expect(issue!.assigneeAgentId).toBe(coderId);
    });

    it("discharges a beacon that has already gone escalated", async () => {
      // This is the population that was actually stuck. `escalated` is where
      // `escalateExpiredWakeHorizons` parks a spent beacon, and it is deliberately
      // NOT terminal — it stays in ACTIVE_RECOVERY_ACTION_STATUSES so the row keeps
      // holding `issue_recovery_actions_active_source_uq`. Both live instances were
      // in exactly this state. A discharge that only handled `active` would have
      // left them precisely as stuck as before.
      const { companyId, sourceIssueId, recovery, action } = await seedBeacon();
      await db
        .update(issueRecoveryActions)
        .set({ status: "escalated", retiringBound: "timeout_horizon" })
        .where(eq(issueRecoveryActions.id, action.id));

      const result = await recovery.closePrReviewNonConvergenceForClosedPr({
        repoFullName: "Blockcast/onprem-k8s",
        prNumber: 3076,
        merged: true,
        candidateIssues: [{ id: sourceIssueId, companyId }],
      });

      expect(result.closed).toBe(1);
      const [after] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, action.id));
      expect(after!.status).toBe("resolved");
    });

    it("cancels rather than resolves when the PR closed unmerged", async () => {
      const { companyId, sourceIssueId, recovery } = await seedBeacon();

      const result = await recovery.closePrReviewNonConvergenceForClosedPr({
        repoFullName: "Blockcast/onprem-k8s",
        prNumber: 3076,
        merged: false,
        candidateIssues: [{ id: sourceIssueId, companyId }],
      });

      expect(result.closed).toBe(1);
      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      // The loop ended, but it did not converge — recording `restored` here would
      // assert a success that never happened.
      expect(action!.status).toBe("cancelled");
      expect(action!.outcome).toBe("cancelled");
    });

    it("leaves a beacon for a DIFFERENT PR on the same issue untouched", async () => {
      // The guard that makes a wide candidate list safe. The webhook passes every
      // issue the PR mentions OR was ever linked to, so without fingerprint
      // matching this would close an unrelated PR's live escalation. Seeded on the
      // same issue and same repo, differing only in PR number.
      const { companyId, sourceIssueId, recovery } = await seedBeacon({ prNumber: 4242 });

      const result = await recovery.closePrReviewNonConvergenceForClosedPr({
        repoFullName: "Blockcast/onprem-k8s",
        prNumber: 3076,
        merged: true,
        candidateIssues: [{ id: sourceIssueId, companyId }],
      });

      expect(result.closed).toBe(0);
      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      expect(action!.status).toBe("active");
      expect(action!.resolvedAt).toBeNull();
    });

    it("names the discharge route in nextAction, with the action id in the body", async () => {
      // The omission this replaces cost two agents an investigation and produced a
      // filed finding that NO agent-facing discharge route exists. The old text
      // ended at "or record a disposition" — an outcome with no mechanism. Both
      // agents inferred a REST shape, put the action id in the path, and got a
      // uniform 404 that reads as route-absence rather than a wrong URL.
      const { action } = await seedBeacon();
      expect(action.nextAction).toContain("/recovery-actions/resolve");
      expect(action.nextAction).toContain("BODY");
      // The exact trap: the id must not appear as a path segment.
      expect(action.nextAction).not.toContain(`/recovery-actions/${action.id}`);
    });
  });

  it("clears a beacon on an in_progress row without writing a status (PEN-2756)", async () => {
    // The row seeded here is `in_progress` and assigned to the coder — the exact
    // shape 4 of the 6 beacons found in the fleet census sat on. `in_progress` is
    // not in the `sourceIssueStatus` enum, so every resolution available before
    // this asserted something false about the row: `todo`/`done` contradict a live
    // run, `blocked` invents a gate, `in_review` drops the row out of inbox-lite.
    // The cheapest correct action was therefore to leave the beacon active, which
    // is what made them accumulate.
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "pr_review_non_convergence",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "self_review_pr_non_convergence",
      fingerprint: "pr-review-non-convergence:fingerprint",
      evidence: { prNumber: 1196 },
      nextAction: "Take over the PR or record a disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    const app = createApp();

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        resolutionNote: "PR merged 4h11m after the beacon fired; the run is still live.",
      })
      .expect(200);

    // The beacon is gone and NOTHING else moved: not the status, not the assignee.
    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "in_progress",
      assigneeAgentId: coderId,
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "restored",
    });
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();

    const [row] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(row!.status).toBe("in_progress");
    expect(row!.assigneeAgentId).toBe(coderId);
  });

  it("clears a beacon on a board-approved backlog park without un-parking it (PEN-2756)", async () => {
    // PEN-989 was strictly undisposable: every enum value moved a board-approved
    // PARK back out of `backlog` and into recovery/stall scope — recreating the
    // re-checkout loop the park existed to break. Omitting the status is the only
    // disposal that does not undo the park.
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "backlog", assigneeAgentId: null })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint: "stranded:parked:fingerprint",
      evidence: {},
      nextAction: "Re-home the stranded issue.",
      wakePolicy: { type: "wake_owner" },
    });
    const app = createApp();

    await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        resolutionNote: "Board-approved park; beacon retired without disturbing the park.",
      })
      .expect(200);

    const [row] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(row!.status).toBe("backlog");
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();
  });

  it("resolves an active recovery action and removes it from active projections", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:fingerprint",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    const app = createApp();

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Operator confirmed the source issue is complete.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "done",
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "owner_completed",
      resolutionNote: "Operator confirmed the source issue is complete.",
    });
    expect(resolved.body.recoveryAction.resolvedAt).toBeTruthy();
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();

    const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
    expect(detail.body.activeRecoveryAction).toBeNull();

    const activityRows = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, sourceIssueId));
    expect(activityRows.map((row) => row.action)).toEqual(
      expect.arrayContaining(["issue.updated", "issue.recovery_action_resolved"]),
    );
  });

  it("hands restored work back to the recorded return owner and records the outcome", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: managerId })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "workspace_validation",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "workspace_validation_failed",
      fingerprint: "workspace:fingerprint",
      evidence: { latestRunId: "run-1" },
      nextAction: "Repair the workspace and hand the issue back.",
      wakePolicy: { type: "wake_owner" },
    });

    const enqueueRecoveryActionWakeup = vi.fn(async () => null);
    const resolved = await request(createApp(undefined, {
      recoveryActionEnqueueWakeup: enqueueRecoveryActionWakeup,
    }))
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "todo",
        resolutionNote: "Workspace repaired.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "todo",
      assigneeAgentId: coderId,
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "handed_back",
    });
    expect(enqueueRecoveryActionWakeup).toHaveBeenCalledWith(
      coderId,
      expect.objectContaining({
        reason: "issue_recovery_action_restored",
        payload: expect.objectContaining({ issueId: sourceIssueId, recoveryActionId: action.id }),
      }),
    );
  });

  it("does not enqueue a restored wake when todo status and assignee are unchanged", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "todo", assigneeAgentId: coderId })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "workspace_validation",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "workspace_validation_failed",
      fingerprint: "workspace:already-restored",
      evidence: { latestRunId: "run-1" },
      nextAction: "Confirm the workspace remains healthy.",
      wakePolicy: { type: "wake_owner" },
    });

    const enqueueRecoveryActionWakeup = vi.fn(async () => null);
    await request(createApp(undefined, {
      recoveryActionEnqueueWakeup: enqueueRecoveryActionWakeup,
    }))
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "todo",
        resolutionNote: "Workspace was already restored.",
      })
      .expect(200);

    expect(enqueueRecoveryActionWakeup).not.toHaveBeenCalled();
  });

  it("resolves an active recovery action by returning the source issue to todo", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:try-again",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "todo",
        resolutionNote: "Try the source issue again.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "todo",
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "restored",
      resolutionNote: "Try the source issue again.",
    });
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();
  });

  it("hands stale recovery back when a blocked source issue is manually moved to todo", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: managerId, assigneeUserId: null })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:manual-restore",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    const patched = await request(app)
      .patch(`/api/issues/${sourceIssueId}`)
      .send({ status: "todo" })
      .expect(200);

    expect(patched.body).toMatchObject({
      id: sourceIssueId,
      status: "todo",
      assigneeAgentId: coderId,
      assigneeUserId: null,
      activeRecoveryAction: null,
    });

    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "cancelled",
      outcome: "cancelled",
      resolutionNote: "Recovery action became stale because the source issue was manually moved from blocked to todo.",
    });
    expect(actionRow?.resolvedAt).toBeTruthy();
    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue).toMatchObject({ status: "todo", assigneeAgentId: coderId, assigneeUserId: null });
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();

    const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
    expect(detail.body.activeRecoveryAction).toBeNull();

    const activityRows = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, sourceIssueId));
    expect(activityRows.map((row) => row.action)).toEqual(
      expect.arrayContaining(["issue.updated", "issue.recovery_action_resolved"]),
    );
    expect(activityRows.find((row) => row.action === "issue.recovery_action_resolved")?.details).toMatchObject({
      source: "source_revalidation",
      trigger: "issue_update",
    });
  });

  it("does not hand a user-assigned blocked issue to a recovery return owner", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "board",
      ownerAgentId: null,
      previousOwnerAgentId: managerId,
      returnOwnerAgentId: coderId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:user-owned-blocked",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Leave the human-owned issue alone.",
      wakePolicy: { type: "manual" },
    });

    const patched = await request(createApp())
      .patch(`/api/issues/${sourceIssueId}`)
      .send({ status: "todo" })
      .expect(200);

    expect(patched.body).toMatchObject({
      status: "todo",
      assigneeAgentId: null,
      assigneeUserId: "board-user",
    });
  });

  it("rejects a blocked-to-todo hand-back to a terminated return owner", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: managerId, assigneeUserId: null })
      .where(eq(issues.id, sourceIssueId));
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, coderId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:terminated-return-owner",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });

    await request(createApp())
      .patch(`/api/issues/${sourceIssueId}`)
      .send({ status: "todo" })
      .expect(409);

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue).toMatchObject({
      status: "blocked",
      assigneeAgentId: managerId,
      assigneeUserId: null,
    });
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toMatchObject({
      id: action.id,
      status: "active",
      returnOwnerAgentId: coderId,
    });
  });

  it("folds stale recovery during read projection after the source issue reaches done", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:done-projection",
      evidence: { latestIssueStatus: "in_progress" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, sourceIssueId));
    const app = createApp();

    const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);

    expect(detail.body).toMatchObject({
      id: sourceIssueId,
      status: "done",
      activeRecoveryAction: null,
    });
    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "cancelled",
      outcome: "cancelled",
      resolutionNote: "Recovery action became stale because the source issue reached done.",
    });
    expect(actionRow?.resolvedAt).toBeTruthy();

    const activityRows = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, sourceIssueId));
    expect(activityRows.find((row) => row.action === "issue.recovery_action_resolved")?.details).toMatchObject({
      source: "source_revalidation",
      trigger: "read_projection",
      recoveryActionId: action.id,
    });
  });

  // BLO-37677. `classifySourceRecoveryRevalidation`'s lower half is a family of
  // wake-path-EXISTENCE tests: "the source issue now has its own way of being re-driven, so
  // this action is redundant". True for the kinds whose action IS a wake-path restoration;
  // false for `pr_review_non_convergence`, which escalates a quality condition to a
  // *different* owner and deliberately leaves the source issue `in_progress` with the
  // looping author still assigned (`escalateStalledSelfReviewPr`). That kind was therefore
  // born matching the agent-owner predicate with no reachable state in which it stops
  // matching — measured 0 escalations and 0 owner-completions across 118 actions in 8 weeks.
  //
  // The negative controls are the point of this block. Without them the primary case passes
  // on a "fix" that simply stops cancelling everything, which reinstates BLO-16074.
  describe("BLO-37677 source revalidation is kind-aware", () => {
    const MONITOR_ARM = {
      executionPolicy: {
        monitor: { nextCheckAt: "2099-12-01T12:30:00.000Z", scheduledBy: "assignee" as const },
      },
    };

    async function seedPrNonConvergence(kind: "pr_review_non_convergence" | "stranded_assigned_issue") {
      const fixture = await seedCompany();
      const recoveryActionSvc = issueRecoveryActionService(db);
      const action = await recoveryActionSvc.upsertSourceScoped({
        companyId: fixture.companyId,
        sourceIssueId: fixture.sourceIssueId,
        kind,
        ownerType: "agent",
        // The escalation deliberately goes to the manager, NOT back to the assignee, and
        // does not reassign the issue — which is why the source issue stays `in_progress`
        // with an agent owner as a structural property of this kind.
        ownerAgentId: fixture.managerId,
        previousOwnerAgentId: fixture.coderId,
        returnOwnerAgentId: fixture.coderId,
        cause: kind === "pr_review_non_convergence" ? "self_review_pr_non_convergence" : "stranded_assigned_issue",
        fingerprint: `${kind}:blo-37677`,
        evidence: { prNumber: 2065, cycleCount: 10 },
        nextAction: "Take over the PR or record a disposition.",
        wakePolicy: { type: "wake_owner", reason: "self_review_pr_non_convergence" },
      });
      return { ...fixture, recoveryActionSvc, action };
    }

    // The exact BLO-37010 shape: a monitor arm carrying no `status` key, on an issue that is
    // `in_progress` with an agent owner. Before the fix this cancelled the action 2h20m
    // after it was minted, without the owner ever acting on it.
    it("keeps a pr_review_non_convergence action active across a monitor-arm PATCH with no status key", async () => {
      const { companyId, sourceIssueId, recoveryActionSvc, action } =
        await seedPrNonConvergence("pr_review_non_convergence");

      const app = createApp();
      const patched = await request(app)
        .patch(`/api/issues/${sourceIssueId}`)
        .send(MONITOR_ARM)
        .expect(200);

      // The monitor really was armed — otherwise this asserts nothing about the trigger.
      // (The PATCH projection only injects `activeRecoveryAction` when it CANCELS one, so
      // the surviving action is read back off the detail projection below.)
      expect(patched.body).toMatchObject({ status: "in_progress", monitorNextCheckAt: expect.any(String) });

      const [actionRow] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, action.id));
      expect(actionRow).toMatchObject({ status: "active", resolutionNote: null, resolvedAt: null });
      expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toMatchObject({
        id: action.id,
        status: "active",
      });

      // Still eligible to wake its owner on the detail projection. Note what does NOT protect
      // this path: `classifySourceRecoveryRevalidation` returns null for `read_projection` at
      // the trigger gate, before either the backlog fold or the kind guard runs, so this holds
      // for every kind with or without the carve-out. It pins the trigger gate, not the guard.
      const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
      expect(detail.body.activeRecoveryAction).toMatchObject({ id: action.id, status: "active" });

      const activityRows = await db
        .select()
        .from(activityLog)
        .where(eq(activityLog.entityId, sourceIssueId));
      expect(activityRows.map((row) => row.action)).not.toContain("issue.recovery_action_resolved");
    });

    // Negative control. Same issue shape, same PATCH, different kind — still cancels, with
    // the agent-owner note. A fix that widened into "stop cancelling" fails here.
    it("still cancels a stranded_assigned_issue action on the same monitor-arm PATCH", async () => {
      const { companyId, sourceIssueId, recoveryActionSvc, action } =
        await seedPrNonConvergence("stranded_assigned_issue");

      const patched = await request(createApp())
        .patch(`/api/issues/${sourceIssueId}`)
        .send(MONITOR_ARM)
        .expect(200);

      expect(patched.body).toMatchObject({ status: "in_progress", activeRecoveryAction: null });
      const [actionRow] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, action.id));
      expect(actionRow).toMatchObject({
        status: "cancelled",
        outcome: "cancelled",
        resolutionNote: "Recovery action became stale because the source issue is in_progress with an agent owner.",
      });
      expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();
    });

    // Second negative control. The carve-out sits BELOW the terminal branches, so a source
    // issue that reaches `done` still retires the action — no kind is exempt from that.
    it("still cancels a pr_review_non_convergence action once the source issue reaches done", async () => {
      const { companyId, sourceIssueId, recoveryActionSvc, action } =
        await seedPrNonConvergence("pr_review_non_convergence");

      await request(createApp())
        .patch(`/api/issues/${sourceIssueId}`)
        .send({ status: "done" })
        .expect(200);

      const [actionRow] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, action.id));
      expect(actionRow).toMatchObject({
        status: "cancelled",
        outcome: "cancelled",
        resolutionNote: "Recovery action became stale because the source issue reached done.",
      });
      expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();
    });

    // Third negative control, and the one that pins the guard's POSITION rather than its
    // existence. `backlog` is not a sibling of the wake-path-existence family — it cancels
    // because the issue CANNOT be driven, the exact inverse test — so it sits above the kind
    // guard and stays kind-blind. Move the guard above that branch and this goes red while
    // the primary case still passes.
    it("still cancels a pr_review_non_convergence action when the source issue is parked in backlog", async () => {
      const { companyId, sourceIssueId, recoveryActionSvc, action } =
        await seedPrNonConvergence("pr_review_non_convergence");

      await request(createApp())
        .patch(`/api/issues/${sourceIssueId}`)
        .send({ status: "backlog" })
        .expect(200);

      const [actionRow] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, action.id));
      expect(actionRow).toMatchObject({
        status: "cancelled",
        outcome: "cancelled",
        resolutionNote:
          "Recovery action became stale because the source issue was parked in backlog, which is not dispatchable.",
      });
      expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();
    });

    // The sixth branch below the kind guard, and the only carve-out member that had no
    // coverage: an unresolved first-class blocker edge is a genuine wake path (the issue
    // drains via `issue_blockers_resolved_sweep`), so it belongs with its siblings and the
    // carve-out must cover it. This is a real behaviour change for this kind — before the
    // fix a `blocked` source issue with unresolved blockers cancelled the action.
    //
    // Seeded by writing the `blocked` status and the blocker edge STRAIGHT TO THE DB, then
    // triggering revalidation with an execution-policy write (see the note at the PATCH
    // below for why this case cannot use the primary case's MONITOR_ARM). Deliberately
    // not a `PATCH {status:"blocked", blockedByIssueIds:[...]}`: that shape also drives the
    // blocked-transition machinery at `routes/issues.ts:13279`, whose detached
    // `getDependencyReadiness` continuation outlives the request and rejects unhandled once
    // the fixture is truncated. That is a real pre-existing hazard in code this PR does not
    // touch (BLO-38008) — seeding directly keeps this case a test of the
    // classifier branch and nothing else.
    async function blockSourceOnFreshIssue(fixture: Awaited<ReturnType<typeof seedPrNonConvergence>>) {
      const blockerId = randomUUID();
      await db.insert(issues).values({
        id: blockerId,
        companyId: fixture.companyId,
        title: "Upstream blocker",
        status: "todo",
        priority: "medium",
        issueNumber: 2,
        identifier: `${fixture.prefix}-2`,
      });
      await db.insert(issueRelations).values({
        companyId: fixture.companyId,
        issueId: blockerId,
        relatedIssueId: fixture.sourceIssueId,
        type: "blocks",
      });
      await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, fixture.sourceIssueId));
      // An execution-policy write rather than MONITOR_ARM: a monitor cannot be armed on a
      // `blocked` issue (422), and `executionPolicyChanged` is a durable source change in the
      // same 9-flag OR, so it reaches the classifier identically.
      return request(createApp())
        .patch(`/api/issues/${fixture.sourceIssueId}`)
        .send({ executionPolicy: { commentRequired: false } })
        .expect(200);
    }

    it("keeps a pr_review_non_convergence action active when the source issue gains unresolved blockers", async () => {
      const fixture = await seedPrNonConvergence("pr_review_non_convergence");
      const { companyId, sourceIssueId, recoveryActionSvc, action } = fixture;

      await blockSourceOnFreshIssue(fixture);

      const [actionRow] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, action.id));
      expect(actionRow).toMatchObject({ status: "active", resolutionNote: null, resolvedAt: null });
      expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toMatchObject({
        id: action.id,
        status: "active",
      });
    });

    // Instrument check for the case above, and it is not optional. Both cases assert on a
    // branch that only fires when `getDependencyReadiness` reports a live blocker, so if the
    // seeded edge were malformed or invisible to that query the branch would never run and
    // the case above would pass vacuously — green for the wrong reason. This arm proves the
    // branch is reached, by pinning the note only it can write, and that `kind` is the sole
    // thing that decides the outcome between the two.
    it("still cancels a stranded_assigned_issue action when the source issue gains unresolved blockers", async () => {
      const fixture = await seedPrNonConvergence("stranded_assigned_issue");
      const { companyId, sourceIssueId, recoveryActionSvc, action } = fixture;

      await blockSourceOnFreshIssue(fixture);

      const [actionRow] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, action.id));
      expect(actionRow).toMatchObject({
        status: "cancelled",
        outcome: "cancelled",
        resolutionNote:
          "Recovery action became stale because the source issue now has unresolved first-class blockers.",
      });
      expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();
    });

    // The carve-out keys on `kind`, which is MUTABLE: `upsertSourceScoped` holds one active
    // action per (companyId, sourceIssueId) and its existing-row UPDATE sets `kind:
    // input.kind` unconditionally. `shouldReuseStrandedRecoveryAction` gates reuse on
    // status/owner/`isUnchangedAction` and not on kind, and `isUnchangedAction` compares a
    // `self_review_pr_non_convergence` cause + fingerprint against a stranded one, so it is
    // always false here and a stranded sweep falls through to the upsert.
    //
    // This case asserts what actually happens rather than what should: a second recovery
    // producer REWRITES the beacon's kind in place, after which the carve-out stops applying
    // and the next durable source update cancels it exactly as it did before this fix.
    // Nothing in this PR prevents that. Whether a specific escalation beacon should outrank
    // the generic stranded sweep for the single active-action slot is a design call with its
    // own blast radius — the obvious guard (refuse the clobber) can deadlock the board-shaped
    // beacon, which is unbounded by design (`maxAttempts: null`, no `timeoutAt`). Tracked as
    // BLO-37934; this exists so the hazard is visible and so that changing it is a
    // deliberate act that turns this assertion red.
    it("records that a stranded upsert rewrites a live pr_review_non_convergence kind in place", async () => {
      const { companyId, sourceIssueId, recoveryActionSvc, action, managerId, coderId } =
        await seedPrNonConvergence("pr_review_non_convergence");

      const clobbered = await recoveryActionSvc.upsertSourceScoped({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        ownerType: "agent",
        ownerAgentId: managerId,
        previousOwnerAgentId: coderId,
        returnOwnerAgentId: coderId,
        cause: "stranded_assigned_issue",
        fingerprint: "source_scoped_recovery:blo-37677:stranded",
        evidence: {},
        nextAction: "Re-drive the stranded issue.",
        wakePolicy: { type: "wake_owner", reason: "stranded_assigned_issue" },
      });

      // Same row, not a second action: the slot is unique per (companyId, sourceIssueId).
      expect(clobbered.id).toBe(action.id);
      expect(clobbered.kind).toBe("stranded_assigned_issue");
      expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toMatchObject({
        id: action.id,
        kind: "stranded_assigned_issue",
        status: "active",
      });

      // With the kind rewritten, the carve-out no longer covers the row: the same PATCH the
      // primary case survives now cancels it. Pre-fix behaviour, reachable with no write to
      // the classifier.
      await request(createApp())
        .patch(`/api/issues/${sourceIssueId}`)
        .send(MONITOR_ARM)
        .expect(200);

      // Pin the note, not just the absence of an active row: the claim is specifically that
      // the AGENT-OWNER branch reclaims the row once the kind is rewritten. Without this a
      // future unrelated cancellation path would satisfy the case while the demotion it
      // exists to characterize had stopped happening.
      const [clobberedRow] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, action.id));
      expect(clobberedRow).toMatchObject({
        status: "cancelled",
        outcome: "cancelled",
        resolutionNote: "Recovery action became stale because the source issue is in_progress with an agent owner.",
      });
      expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();
    });
  });

  it("keeps active recovery visible when a plain comment does not create a live path", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:plain-comment",
      evidence: { latestIssueStatus: "in_progress" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    await request(app)
      .post(`/api/issues/${sourceIssueId}/comments`)
      .send({ body: "I am looking at this, but not changing the disposition." })
      .expect(201);

    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toMatchObject({
      id: action.id,
      status: "active",
    });
    const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
    expect(detail.body.activeRecoveryAction).toMatchObject({ id: action.id });
  });

  it("folds stale recovery when a structured resume comment restores todo dispatch", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:resume-comment",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    await request(app)
      .post(`/api/issues/${sourceIssueId}/comments`)
      .send({ body: "Resume this now.", resume: true })
      .expect(201);

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("todo");
    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "cancelled",
      outcome: "cancelled",
      resolutionNote: "Recovery action became stale because the source issue was manually moved from blocked to todo.",
    });
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();

    const activityRows = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, sourceIssueId));
    expect(activityRows.find((row) => row.action === "issue.recovery_action_resolved")?.details).toMatchObject({
      source: "source_revalidation",
      trigger: "comment",
      recoveryActionId: action.id,
    });
  });

  it("rejects peer-agent source issue updates that would hide another owner's recovery action", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:peer-status-update",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp({
      type: "agent",
      agentId: coderId,
      companyId,
      runId: randomUUID(),
      source: "agent_jwt",
    });

    await request(app)
      .patch(`/api/issues/${sourceIssueId}`)
      .send({ status: "todo" })
      .expect(403);

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("blocked");
    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "active",
      outcome: null,
      resolvedAt: null,
    });
  });

  it("rejects peer-agent recovery action resolution on a board-owned source issue", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:peer-resolution",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp({
      type: "agent",
      agentId: coderId,
      companyId,
      runId: randomUUID(),
      source: "agent_jwt",
    });

    await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Peer agent should not be able to clear this recovery.",
      })
      .expect(403);

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("blocked");
    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "active",
      outcome: null,
      resolvedAt: null,
    });
  });

  it("allows the named recovery owner to resolve a board-owned source recovery action", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:owner-resolution",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const runId = randomUUID();
    const app = createApp({
      type: "agent",
      agentId: managerId,
      companyId,
      runId,
      source: "agent_jwt",
    });
    await seedHeartbeatRun({
      companyId,
      agentId: managerId,
      runId,
      issueId: sourceIssueId,
    });

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Recovery owner verified the work was intentionally completed.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "done",
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "owner_completed",
    });
  });

  it("allows the named recovery owner to resolve another assignee's review-waiting source issue", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({
        status: "blocked",
        assigneeAgentId: coderId,
        monitorNextCheckAt: new Date(Date.now() + 60_000),
      })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:review-waiting-owner-resolution",
      evidence: { latestIssueStatus: "blocked", latestRunErrorCode: "issue_continuation_waiting_on_review" },
      nextAction: "Set the source issue to an explicit review-waiting disposition.",
      wakePolicy: { type: "manual" },
    });
    const runId = randomUUID();
    await seedHeartbeatRun({
      companyId,
      agentId: managerId,
      runId,
      issueId: sourceIssueId,
    });
    const app = createApp({
      type: "agent",
      agentId: managerId,
      companyId,
      runId,
      source: "agent_jwt",
    });

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "in_review",
        resolutionNote: "Recovery owner verified this issue is waiting on PR review/CI and has an active monitor.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "in_review",
      assigneeAgentId: coderId,
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "restored",
    });
  });

  it("allows the named recovery owner to resolve another assignee's checked-out source issue", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ monitorNextCheckAt: new Date(Date.now() + 60_000) })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:checked-out-owner-resolution",
      evidence: { latestIssueStatus: "in_progress", latestRunErrorCode: "issue_continuation_waiting_on_review" },
      nextAction: "Set the source issue to an explicit review-waiting disposition.",
      wakePolicy: { type: "manual" },
    });
    const runId = randomUUID();
    await seedHeartbeatRun({
      companyId,
      agentId: managerId,
      runId,
      issueId: sourceIssueId,
    });
    const app = createApp({
      type: "agent",
      agentId: managerId,
      companyId,
      runId,
      source: "agent_jwt",
    });

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "in_review",
        resolutionNote: "Recovery owner verified this issue is waiting on PR review/CI and has an active monitor.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "in_review",
      assigneeAgentId: coderId,
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "restored",
    });
  });

  it("rejects blocked recovery resolution when the source issue has no first-class blockers", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:blocked-without-blocker",
      evidence: { latestIssueStatus: "in_progress" },
      nextAction: "Choose a disposition with a live continuation path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    const rejected = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "blocked",
        sourceIssueStatus: "blocked",
      })
      .expect(422);

    expect(rejected.body.error).toContain("requires an unresolved first-class blocker");

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("in_progress");

    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "active",
      outcome: null,
      resolvedAt: null,
    });
  });

  it("refuses the ownership-only hand-back when the blocked status is not backed by a real blocker", async () => {
    // The ownership-only restore is deliberately hung on `outcome: "blocked"` so it
    // inherits the unresolved-first-class-blocker guard; `restored` + `blocked` would
    // have returned ownership without ever proving the row is genuinely blocked. That
    // makes the guard load-bearing rather than incidental, so pin it against the path
    // that has something to gain from skipping it: a resolvable `returnOwnerAgentId`
    // present, i.e. a hand-back sitting right there to be performed.
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    // Mirror the production shape this issue exists to drain: re-homed onto the
    // manager, reading `blocked`, with the original agent recorded as return owner —
    // but no `blocks` relation actually backing that status.
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: managerId })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "issue_dependencies_blocked",
      fingerprint: "graph-liveness:ownership-only-without-blocker",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Return ownership only if the blocker is real.",
      wakePolicy: { type: "manual" },
    });

    const rejected = await request(createApp())
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "blocked",
        sourceIssueStatus: "blocked",
        resolutionNote: "Attempted ownership-only restore without a real blocker.",
      })
      .expect(422);

    expect(rejected.body.error).toContain("requires an unresolved first-class blocker");

    // The whole resolution is refused, so ownership must NOT go home either. A row
    // that reads `blocked` without a blocker is an artifact needing a disposition,
    // not a row to quietly hand back while leaving the false status in place.
    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue).toMatchObject({ status: "blocked", assigneeAgentId: managerId });

    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "active",
      outcome: null,
      resolvedAt: null,
    });
  });

  it("allows blocked recovery resolution when the source issue has an unresolved first-class blocker", async () => {
    const { companyId, managerId, sourceIssueId, prefix } = await seedCompany();
    const blockerIssueId = randomUUID();
    await db.insert(issues).values({
      id: blockerIssueId,
      companyId,
      title: "Unblock recovery disposition",
      status: "todo",
      priority: "medium",
      assigneeAgentId: managerId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: sourceIssueId,
      type: "blocks",
    });
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:blocked-with-blocker",
      evidence: { latestIssueStatus: "in_progress" },
      nextAction: "Wait for the blocker before continuing.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "blocked",
        sourceIssueStatus: "blocked",
        resolutionNote: "The source issue is explicitly blocked by a follow-up.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "blocked",
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "blocked",
      resolutionNote: "The source issue is explicitly blocked by a follow-up.",
    });
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();
  });

  it("returns ownership to the return owner while the source issue stays blocked", async () => {
    const { companyId, managerId, coderId, sourceIssueId, prefix } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: managerId })
      .where(eq(issues.id, sourceIssueId));
    const blockerIssueId = randomUUID();
    await db.insert(issues).values({
      id: blockerIssueId,
      companyId,
      title: "Real blocker that is still open",
      status: "todo",
      priority: "medium",
      assigneeAgentId: managerId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: sourceIssueId,
      type: "blocks",
    });
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "issue_dependencies_blocked",
      fingerprint: "graph-liveness:ownership-only-restore",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Return ownership; the blocker is real.",
      wakePolicy: { type: "manual" },
    });

    const enqueueRecoveryActionWakeup = vi.fn(async () => null);
    const resolved = await request(createApp(undefined, {
      recoveryActionEnqueueWakeup: enqueueRecoveryActionWakeup,
    }))
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "blocked",
        sourceIssueStatus: "blocked",
        resolutionNote: "Blocker is real; ownership returned to the original agent.",
      })
      .expect(200);

    // Ownership goes home, but the status still reflects reality. Moving this row
    // to `todo` to achieve the hand-back would falsify state — the blocker is real.
    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "blocked",
      assigneeAgentId: coderId,
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "handed_back",
    });
    // No wake: the row is still blocked, so the blockers-resolved sweep is what
    // should wake the return owner later. Waking now would be pure churn.
    expect(enqueueRecoveryActionWakeup).not.toHaveBeenCalled();
  });

  it("leaves a user-assigned blocked issue with its human owner", async () => {
    const { companyId, managerId, coderId, sourceIssueId, prefix } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const blockerIssueId = randomUUID();
    await db.insert(issues).values({
      id: blockerIssueId,
      companyId,
      title: "Real blocker that is still open",
      status: "todo",
      priority: "medium",
      assigneeAgentId: managerId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: sourceIssueId,
      type: "blocks",
    });
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "issue_dependencies_blocked",
      fingerprint: "graph-liveness:user-owned-ownership-only",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Leave the human-owned issue alone.",
      wakePolicy: { type: "manual" },
    });

    const resolved = await request(createApp())
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "blocked",
        sourceIssueStatus: "blocked",
        resolutionNote: "Human owns this row.",
      })
      .expect(200);

    // A human holding the issue outranks the recorded return owner. Handing back
    // here would leave assigneeUserId AND assigneeAgentId both set.
    expect(resolved.body.issue).toMatchObject({
      status: "blocked",
      assigneeAgentId: null,
      assigneeUserId: "board-user",
    });
    expect(resolved.body.recoveryAction).toMatchObject({ outcome: "blocked" });
  });

  it("rejects an ownership-only restore to a terminated return owner", async () => {
    const { companyId, managerId, coderId, sourceIssueId, prefix } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: managerId })
      .where(eq(issues.id, sourceIssueId));
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, coderId));
    const blockerIssueId = randomUUID();
    await db.insert(issues).values({
      id: blockerIssueId,
      companyId,
      title: "Real blocker that is still open",
      status: "todo",
      priority: "medium",
      assigneeAgentId: managerId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: sourceIssueId,
      type: "blocks",
    });
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "issue_dependencies_blocked",
      fingerprint: "graph-liveness:terminated-ownership-only",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Return ownership; the blocker is real.",
      wakePolicy: { type: "manual" },
    });

    await request(createApp())
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "blocked",
        sourceIssueStatus: "blocked",
        resolutionNote: "Return owner is gone.",
      })
      .expect(409);

    // The action must survive so the row stays visible to the next sweep rather
    // than being resolved onto an agent that can never run it.
    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue).toMatchObject({ status: "blocked", assigneeAgentId: managerId });
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toMatchObject({
      id: action.id,
      status: "active",
    });
  });

  it("rejects false-positive recovery resolution without an explicit source issue status", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:fingerprint",
      evidence: { latestIssueStatus: "in_progress" },
      nextAction: "Confirm whether the issue is actually stranded.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "false_positive",
        resolutionNote: "The source issue still has a live execution path.",
      })
      .expect(400);

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("in_progress");

    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "active",
      outcome: null,
      resolutionNote: null,
    });
  });

  it("allows false-positive recovery resolution to restore a blocked source issue in the same request", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:false-positive-unblock",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Confirm whether the issue is actually stranded.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "false_positive",
        sourceIssueStatus: "in_review",
        resolutionNote: "Recovery signal was stale; return to review.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "in_review",
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "false_positive",
      resolutionNote: "Recovery signal was stale; return to review.",
    });
  });

  it("enforces company scope when resolving recovery actions", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:fingerprint",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    const app = createApp({
      type: "agent",
      agentId: randomUUID(),
      companyId: randomUUID(),
      runId: randomUUID(),
      source: "agent_jwt",
    });

    await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "done",
      })
      .expect(404);

    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow?.status).toBe("active");
  });

  // BLO-18860: adopting a stale checkout is a HANDOVER, not a failure.
  // Reproduces the live BLO-18237 sequence: the assignee PATCHes an issue whose
  // checkout is held by its own dead run, the PATCH adopts the checkout and
  // cancels the issue's queued context run with `issue_checkout_adopted`, and
  // the recovery sweep then read that cancellation as evidence the issue was
  // stranded — reassigning it up the org chart and taking the annotating
  // agent's write access with it.
  describe("checkout adoption is not stranding evidence", () => {
    // The adopting run is deliberately scoped to a DIFFERENT issue: that is the
    // hazardous shape (an agent touching a stale issue from a run dispatched
    // for other work), and it is invisible to `hasActiveExecutionPath`, which
    // matches on `contextSnapshot ->> 'issueId'`.
    async function seedAdoptedCheckout(input: { adoptingRunStatus: string }) {
      const seeded = await seedCompany();
      const deadCheckoutRunId = randomUUID();
      const queuedContextRunId = randomUUID();
      const adoptingRunId = randomUUID();
      const otherIssueId = randomUUID();

      await db.insert(heartbeatRuns).values([
        {
          id: deadCheckoutRunId,
          companyId: seeded.companyId,
          agentId: seeded.coderId,
          invocationSource: "automation",
          status: "failed",
          errorCode: "process_lost",
          contextSnapshot: { issueId: seeded.sourceIssueId },
          createdAt: new Date("2026-07-29T10:00:00.000Z"),
          finishedAt: new Date("2026-07-29T10:05:00.000Z"),
        },
        {
          id: queuedContextRunId,
          companyId: seeded.companyId,
          agentId: seeded.coderId,
          invocationSource: "automation",
          status: "queued",
          // The sweep's own continuation retry — this is what makes the
          // pre-fix path escalate rather than re-dispatch: the cancellation
          // counts as a spent continuation attempt (maxAttempts 1).
          contextSnapshot: {
            issueId: seeded.sourceIssueId,
            retryReason: "issue_continuation_needed",
          },
          createdAt: new Date("2026-07-29T11:00:00.000Z"),
        },
        {
          id: adoptingRunId,
          companyId: seeded.companyId,
          agentId: seeded.coderId,
          invocationSource: "timer",
          status: input.adoptingRunStatus,
          contextSnapshot: { issueId: otherIssueId },
          createdAt: new Date("2026-07-29T12:00:00.000Z"),
          startedAt: new Date("2026-07-29T12:00:00.000Z"),
        },
      ]);
      await db
        .update(issues)
        .set({
          checkoutRunId: deadCheckoutRunId,
          executionRunId: deadCheckoutRunId,
          executionAgentNameKey: "coder",
          executionLockedAt: new Date("2026-07-29T10:00:00.000Z"),
        })
        .where(eq(issues.id, seeded.sourceIssueId));

      return { ...seeded, deadCheckoutRunId, queuedContextRunId, adoptingRunId, otherIssueId };
    }

    function agentActor(companyId: string, agentId: string, runId: string) {
      return { type: "agent", agentId, companyId, runId, source: "agent_jwt" } as const;
    }

    it("keeps the assignee after its own PATCH adopts a dead same-agent checkout", async () => {
      const { companyId, coderId, sourceIssueId, queuedContextRunId, adoptingRunId } =
        await seedAdoptedCheckout({ adoptingRunStatus: "running" });

      const res = await request(createApp(agentActor(companyId, coderId, adoptingRunId)))
        .patch(`/api/issues/${sourceIssueId}`)
        .send({ title: "Annotated while stalled" });

      // (a)+(b): the assignee's write on its own stale issue succeeds and
      // adopts the checkout, cancelling the older context run.
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const [adoptedContextRun] = await db
        .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, queuedContextRunId));
      expect(adoptedContextRun).toEqual({
        status: "cancelled",
        errorCode: "issue_checkout_adopted",
      });
      const [afterPatch] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(afterPatch).toMatchObject({
        executionRunId: adoptingRunId,
        checkoutRunId: adoptingRunId,
        assigneeAgentId: coderId,
      });

      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });
      const result = await recovery.reconcileStrandedAssignedIssues();

      // (c): the handover produces no recovery action, no reassignment, and no
      // status change — the live same-assignee run is continuity.
      expect(result).toMatchObject({ escalated: 0, continuationRequeued: 0 });
      expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
      expect(enqueueWakeup).not.toHaveBeenCalled();
      const [reconciled] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(reconciled).toMatchObject({
        status: "in_progress",
        assigneeAgentId: coderId,
      });
    });

    it("re-dispatches to the assignee instead of escalating when the adopting run also died", async () => {
      const { companyId, coderId, sourceIssueId, adoptingRunId } = await seedAdoptedCheckout({
        adoptingRunStatus: "running",
      });

      const res = await request(createApp(agentActor(companyId, coderId, adoptingRunId)))
        .patch(`/api/issues/${sourceIssueId}`)
        .send({ title: "Annotated while stalled" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);

      // The adopting run then dies without clearing the lock, so the handover
      // marker is still the newest run scoped to this issue. Recovery must judge
      // the issue on the adopting run's own outcome — which here is a plain
      // failure with no spent continuation budget, so the assignee gets another
      // run rather than losing the issue to its manager.
      await db
        .update(heartbeatRuns)
        .set({
          status: "failed",
          error: "adopting run died",
          finishedAt: new Date("2026-07-29T12:30:00.000Z"),
        })
        .where(eq(heartbeatRuns.id, adoptingRunId));

      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });
      const result = await recovery.reconcileStrandedAssignedIssues();

      expect(result.escalated).toBe(0);
      expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
      // The assignee is woken for another continuation attempt instead of
      // losing the issue to its manager on the strength of the handover marker.
      expect(enqueueWakeup).toHaveBeenCalledWith(
        coderId,
        expect.objectContaining({
          reason: "issue_continuation_needed",
          payload: expect.objectContaining({ issueId: sourceIssueId }),
        }),
      );
      const [reconciled] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(reconciled).toMatchObject({
        status: "in_progress",
        assigneeAgentId: coderId,
      });
    });

    // Ally's review of PR #824: the sibling test above deliberately leaves the
    // dead adopter holding the lock, so it never exercises what production
    // actually does next. Terminal cleanup now clears both lock columns and
    // restores the queue status captured by checkout (BLO-20649). For a legacy
    // in-progress row with no marker, adoption captures `todo` as the fallback,
    // so recovery must use the normal assigned-todo dispatch instead of reading
    // the cancelled handover marker as a spent continuation or stranding the
    // issue with no successor.
    it("restores and re-dispatches the adopted issue after the adopter terminates", async () => {
      const { companyId, coderId, sourceIssueId, adoptingRunId } = await seedAdoptedCheckout({
        adoptingRunStatus: "running",
      });

      const res = await request(createApp(agentActor(companyId, coderId, adoptingRunId)))
        .patch(`/api/issues/${sourceIssueId}`)
        .send({ title: "Annotated while stalled" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);

      // The adopter finishes NORMALLY — not the "died holding the lock" shape.
      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded", finishedAt: new Date("2026-07-29T12:30:00.000Z") })
        .where(eq(heartbeatRuns.id, adoptingRunId));

      // Drive the real cleanup helper rather than nulling the columns by hand,
      // so the test fails if that helper's clearing behaviour ever changes.
      await expect(issueService(db).clearCheckoutRunIfTerminal(sourceIssueId)).resolves.toBe(true);
      const [afterCleanup] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(afterCleanup).toMatchObject({
        status: "todo",
        checkoutRunId: null,
        checkoutRestoreStatus: null,
        executionRunId: null,
      });

      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });
      const result = await recovery.reconcileStrandedAssignedIssues();

      // Recovered, not skipped: restoration puts the issue back through normal
      // assigned-todo liveness. The wake call is the signal because the mocked
      // `enqueueWakeup` returns null and the counter only moves on a truthy
      // queue result.
      expect(result).toMatchObject({ escalated: 0 });
      expect(enqueueWakeup).toHaveBeenCalledWith(
        coderId,
        expect.objectContaining({
          source: "assignment",
          reason: "issue_assigned",
          payload: expect.objectContaining({
            issueId: sourceIssueId,
            mutation: "assigned_todo_liveness_dispatch",
          }),
          contextSnapshot: expect.objectContaining({
            issueId: sourceIssueId,
            source: "issue.assigned_todo_liveness_dispatch",
          }),
        }),
      );
      // And still no escalation citing the handover marker as the cause.
      expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
      const [afterSweep] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(afterSweep).toMatchObject({
        status: "todo",
        assigneeAgentId: coderId,
      });
    });

    // BLO-19160 finding 1: once the adopter is terminal it is, by construction,
    // scoped to a DIFFERENT issue — `getLatestIssueRun` could not see it
    // otherwise. Substituting it as this issue's `latestRun` handed every
    // downstream classifier (error code, workspace result, quota state,
    // liveness, retry budget) evidence describing someone else's work. The
    // sibling test above only covers a plain failure, which classifies as
    // retryable and happens to land on the same re-dispatch either way; these
    // two cover the outcomes where the foreign verdict actually changes what
    // happens to the adopted issue.
    it("does not block the adopted issue on a foreign adopter's non-retryable failure", async () => {
      const { companyId, coderId, sourceIssueId, adoptingRunId, otherIssueId, queuedContextRunId } =
        await seedAdoptedCheckout({ adoptingRunStatus: "running" });

      const res = await request(createApp(agentActor(companyId, coderId, adoptingRunId)))
        .patch(`/api/issues/${sourceIssueId}`)
        .send({ title: "Annotated while stalled" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);

      // The adopter dies on a workspace defect belonging to the OTHER issue it
      // was dispatched for — `workspace_repo_mismatch` is non-retryable, so
      // reading it as this issue's evidence blocks and reassigns this issue for
      // a condition that was never true of it.
      await db
        .update(heartbeatRuns)
        .set({
          status: "failed",
          error: "workspace repo does not match the issue's project",
          errorCode: "workspace_repo_mismatch",
          contextSnapshot: { issueId: otherIssueId },
          finishedAt: new Date("2026-07-29T12:30:00.000Z"),
        })
        .where(eq(heartbeatRuns.id, adoptingRunId));

      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });
      const result = await recovery.reconcileStrandedAssignedIssues();

      // Neither blocked nor reassigned, and no recovery action citing a foreign
      // run as this issue's evidence.
      expect(result.escalated).toBe(0);
      expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
      const [reconciled] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(reconciled).toMatchObject({ status: "in_progress", assigneeAgentId: coderId });
      // Instead: neutral continuation recovery. The retry parent is the handover
      // marker (scoped to THIS issue), never the foreign adopter.
      expect(enqueueWakeup).toHaveBeenCalledWith(
        coderId,
        expect.objectContaining({
          reason: "issue_continuation_needed",
          payload: expect.objectContaining({ issueId: sourceIssueId }),
        }),
      );
      const [wakeCall] = enqueueWakeup.mock.calls as unknown as [
        [string, { payload: Record<string, unknown> }],
      ];
      // Assert the marker run positively, not just "not the foreign adopter":
      // `!== adoptingRunId` also passes when provenance is dropped entirely, so
      // it does not actually prove the promised marker provenance.
      expect(wakeCall[1].payload.retryOfRunId).toBe(queuedContextRunId);
    });

    it("does not suppress recovery on a foreign adopter's quota exhaustion", async () => {
      const { companyId, coderId, sourceIssueId, adoptingRunId, otherIssueId } =
        await seedAdoptedCheckout({ adoptingRunStatus: "running" });

      const res = await request(createApp(agentActor(companyId, coderId, adoptingRunId)))
        .patch(`/api/issues/${sourceIssueId}`)
        .send({ title: "Annotated while stalled" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);

      await db
        .update(heartbeatRuns)
        .set({
          status: "failed",
          error: "provider usage limit reached",
          errorCode: "provider_quota_exhausted",
          contextSnapshot: { issueId: otherIssueId },
          finishedAt: new Date("2026-07-29T12:30:00.000Z"),
        })
        .where(eq(heartbeatRuns.id, adoptingRunId));
      // A provider-quota monitor armed against that same foreign run — the
      // downstream consequence of the same substitution, and the second way the
      // adopted issue's recovery got suppressed on another issue's quota state.
      await db
        .update(issues)
        .set({
          monitorNextCheckAt: new Date(Date.now() + 60 * 60 * 1000),
          executionPolicy: {
            mode: "normal",
            commentRequired: true,
            stages: [],
            monitor: {
              nextCheckAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
              scheduledBy: "assignee",
              kind: "external_service",
              serviceName: "provider_quota_recovery",
              externalRef: adoptingRunId,
            },
          },
        })
        .where(eq(issues.id, sourceIssueId));

      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });
      const result = await recovery.reconcileStrandedAssignedIssues();

      // Recovery runs rather than being suppressed by a quota condition that
      // belongs to another issue's run, and still does not escalate.
      expect(result.escalated).toBe(0);
      expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
      expect(enqueueWakeup).toHaveBeenCalledWith(
        coderId,
        expect.objectContaining({
          reason: "issue_continuation_needed",
          payload: expect.objectContaining({ issueId: sourceIssueId }),
        }),
      );
      const [reconciled] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(reconciled).toMatchObject({ status: "in_progress", assigneeAgentId: coderId });
    });

    // BLO-19160 finding 2: the handover branch used to read `executionRunId` /
    // `checkoutRunId` off the pre-loop candidate snapshot. An adoption that
    // commits inside that window leaves the sweep observing the new handover
    // marker while following the OLD lock ids — resolving the previous terminal
    // owner instead of the live adopter, and escalating the issue out from under
    // a run that holds both current locks. That is a narrow-window re-entry into
    // the exact BLO-18860 failure mode.
    it("resolves the live adopter when an adoption commits after the candidate snapshot", async () => {
      const { companyId, coderId, sourceIssueId, adoptingRunId } = await seedAdoptedCheckout({
        adoptingRunStatus: "running",
      });

      // First adoption: run A takes the checkout and produces the handover
      // marker, then goes terminal. Preserve the in-progress status marker so
      // current master can clean up A's stale ownership without restoring the
      // issue to `todo`; B can then adopt the unowned in-progress checkout in
      // the seam below.
      const first = await request(createApp(agentActor(companyId, coderId, adoptingRunId)))
        .patch(`/api/issues/${sourceIssueId}`)
        .send({ title: "Annotated while stalled" });
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      await db
        .update(heartbeatRuns)
        .set({
          status: "failed",
          error: "adopter A died",
          finishedAt: new Date("2026-07-29T12:30:00.000Z"),
        })
        .where(eq(heartbeatRuns.id, adoptingRunId));
      await db
        .update(issues)
        .set({ checkoutRestoreStatus: "in_progress" })
        .where(eq(issues.id, sourceIssueId));

      // Run B: the assignee's next live run, scoped to yet another issue.
      const liveAdopterRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: liveAdopterRunId,
        companyId,
        agentId: coderId,
        invocationSource: "timer",
        status: "running",
        contextSnapshot: { issueId: randomUUID() },
        createdAt: new Date("2026-07-29T13:00:00.000Z"),
        startedAt: new Date("2026-07-29T13:00:00.000Z"),
      });

      // B adopts *during* the sweep — after the candidate snapshot is taken,
      // before the handover branch runs (see `pauseHoldSeam`).
      pauseHoldSeam.onNextCheck = async () => {
        const second = await request(createApp(agentActor(companyId, coderId, liveAdopterRunId)))
          .patch(`/api/issues/${sourceIssueId}`)
          .send({ title: "Annotated again by the live run" });
        expect(second.status, JSON.stringify(second.body)).toBe(200);
        const [afterSecond] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
        expect(afterSecond).toMatchObject({
          executionRunId: liveAdopterRunId,
          checkoutRunId: liveAdopterRunId,
        });
      };

      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });
      const result = await recovery.reconcileStrandedAssignedIssues();

      expect(pauseHoldSeam.onNextCheck).toBeNull();
      // The sweep followed the CURRENT lock to the live adopter B and read
      // continuity — no escalation, no reassignment, no competing wake.
      expect(result.escalated).toBe(0);
      expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
      expect(enqueueWakeup).not.toHaveBeenCalled();
      const [reconciled] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(reconciled).toMatchObject({
        status: "in_progress",
        assigneeAgentId: coderId,
        executionRunId: liveAdopterRunId,
        checkoutRunId: liveAdopterRunId,
      });
    });

    it("still escalates a genuinely stranded issue after a spent continuation retry", async () => {
      const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
      const failedRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: failedRunId,
        companyId,
        agentId: coderId,
        invocationSource: "automation",
        status: "failed",
        error: "worker crashed before reporting a disposition",
        errorCode: "run_crashed",
        contextSnapshot: {
          issueId: sourceIssueId,
          retryReason: "issue_continuation_needed",
        },
        createdAt: new Date("2026-07-29T11:00:00.000Z"),
        finishedAt: new Date("2026-07-29T11:05:00.000Z"),
      });
      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });

      const result = await recovery.reconcileStrandedAssignedIssues();

      expect(result.escalated).toBe(1);
      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      expect(action).toMatchObject({
        kind: "stranded_assigned_issue",
        ownerAgentId: managerId,
        previousOwnerAgentId: coderId,
      });
      // The dashboard invariant: a real escalation cites the real failure, never
      // the checkout-handover marker.
      expect(action?.evidence).toMatchObject({ latestRunErrorCode: "run_crashed" });
      const [escalated] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(escalated).toMatchObject({ status: "blocked", assigneeAgentId: managerId });
      // The transfer is legible in the issue history, not only in
      // `activeRecoveryAction`: the comment names the action, the cause, and who
      // the issue was taken from.
      const comments = await db
        .select({ body: issueComments.body })
        .from(issueComments)
        .where(eq(issueComments.issueId, sourceIssueId));
      const escalationComment = comments.find((row) =>
        (row.body ?? "").includes(`Reassigned by recovery action \`${action!.id}\``),
      );
      expect(escalationComment?.body).toContain("cause `stranded_assigned_issue`");
      expect(escalationComment?.body).toContain(`to owner \`${managerId}\``);

      // BLO-19124: the announcement must not contradict the grant the same
      // codebase gives the previous owner. `agentHasRecoveryHandoffGrantOnIssue`
      // (BLO-18906, TTL BLO-20263) keeps `issue:comment` open to exactly
      // `previousOwnerAgentId` for RECOVERY_HANDOFF_COMMENT_GRANT_TTL_MS after
      // this transfer — the grant itself is covered in
      // `authorization-service.test.ts`. What this pins is that the only
      // agent-facing sentence about it AGREES: the old text said "can no longer
      // PATCH or comment", so on BLO-33322 the previous owner completed the work
      // and recorded nothing, believing it had no channel.
      expect(escalationComment?.body).not.toContain("no longer PATCH or comment");
      expect(escalationComment?.body).toContain("CAN still comment here");
      // The quoted window is derived, so raising the TTL without re-reading this
      // prose fails here rather than shipping a sentence that under-states it.
      const ttlHours = Math.round(RECOVERY_HANDOFF_COMMENT_GRANT_TTL_MS / (60 * 60 * 1000));
      expect(escalationComment?.body).toContain(`for ${ttlHours} hours after this transfer`);
    });
  });

  // BLO-21395: the scheduler-side failure heartbeat. A routine execution issue
  // that strands before user code ever ran gets a deduplicated cross-post to
  // the routine's alert surface (`routines.parentIssueId`), because the
  // runbook's own pre-flight heartbeat never had a chance to run.
  describe("scheduler-side failure heartbeat for routine executions", () => {
    async function seedRoutineWithAlertSurface(input: {
      companyId: string;
      prefix: string;
      assigneeAgentId: string;
      routineCreatedAt?: Date;
    }) {
      const alertIssueId = randomUUID();
      await db.insert(issues).values({
        id: alertIssueId,
        companyId: input.companyId,
        title: "[Sweep] Agent health & stalled-issue alerts",
        status: "in_progress",
        priority: "medium",
        issueNumber: 500,
        identifier: `${input.prefix}-500`,
      });
      const routineId = randomUUID();
      await db.insert(routines).values({
        id: routineId,
        companyId: input.companyId,
        parentIssueId: alertIssueId,
        title: "Agent health & stalled-issue check",
        assigneeAgentId: input.assigneeAgentId,
        // Keep historical test windows after the routine boundary so the
        // lower-bound floor is exercised against realistic data.
        createdAt: input.routineCreatedAt ?? new Date("2026-01-01T00:00:00.000Z"),
      });
      return { alertIssueId, routineId };
    }

    async function seedRoutineExecutionIssue(input: {
      companyId: string;
      prefix: string;
      assigneeAgentId: string;
      routineId: string;
      triggeredAt: Date;
      issueNumber: number;
      // BLO-28871: other runs of the same routine. The window a run owns is
      // bounded by its neighbours rather than by a hard-coded cron interval, so
      // any test that exercises the receipt-absence predicate against a
      // floored key needs at least the preceding run to exist.
      siblingTriggeredAt?: Date[];
      // A first run can have only a following row. Keep this separate from
      // siblingTriggeredAt so the test can reach the mirror-backwards branch.
      followingTriggeredAt?: Date[];
    }) {
      const routineRunId = randomUUID();
      for (const triggeredAt of input.siblingTriggeredAt ?? []) {
        await db.insert(routineRuns).values({
          id: randomUUID(),
          companyId: input.companyId,
          routineId: input.routineId,
          source: "schedule",
          status: "received",
          triggeredAt,
        });
      }
      await db.insert(routineRuns).values({
        id: routineRunId,
        companyId: input.companyId,
        routineId: input.routineId,
        source: "schedule",
        status: "received",
        triggeredAt: input.triggeredAt,
      });
      for (const triggeredAt of input.followingTriggeredAt ?? []) {
        await db.insert(routineRuns).values({
          id: randomUUID(),
          companyId: input.companyId,
          routineId: input.routineId,
          source: "schedule",
          status: "received",
          triggeredAt,
        });
      }
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId: input.companyId,
        title: "Agent health & stalled-issue check",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: input.assigneeAgentId,
        issueNumber: input.issueNumber,
        identifier: `${input.prefix}-${input.issueNumber}`,
        originKind: "routine_execution",
        originId: input.routineId,
        originRunId: routineRunId,
      });
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      return { issue: issue!, routineRunId };
    }

    it("survives a capacity-park then stale-kill sequence and posts exactly one heartbeat (BLO-21235)", async () => {
      const { companyId, managerId, coderId, prefix } = await seedCompany();
      const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
        companyId,
        prefix,
        assigneeAgentId: managerId,
      });
      const triggeredAt = new Date("2026-08-03T00:00:00.000Z");
      const { issue } = await seedRoutineExecutionIssue({
        companyId,
        prefix,
        assigneeAgentId: coderId,
        routineId,
        triggeredAt,
        issueNumber: 501,
      });
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });

      // Phase 1: transient provider-capacity park (`ccrotate_capacity`). The
      // window may still recover once capacity reopens, so this must not post
      // a scheduler heartbeat.
      const capacityRunId = randomUUID();
      // The ownerless provider-quota path schedules a retry run whose
      // `retryOfRunId` FK points at the stranded run, so it has to actually
      // exist as a row (mirrors the precedent in "gives a newly bounded owner
      // a fresh horizon..." above).
      await seedHeartbeatRun({
        companyId,
        agentId: coderId,
        runId: capacityRunId,
        issueId: issue.id,
        status: "failed",
      });
      const capacityRun = {
        id: capacityRunId,
        agentId: coderId,
        status: "failed",
        error: "quota exceeded, try again after reset",
        errorCode: "provider_quota",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: null,
        resultJson: null,
        usageJson: null,
        createdAt: new Date(),
      } as const;
      await recovery.escalateStrandedAssignedIssue({
        issue,
        previousStatus: "in_progress",
        latestRun: capacityRun,
      });

      const afterCapacityPark = await db
        .select({ id: issueComments.id })
        .from(issueComments)
        .where(eq(issueComments.issueId, alertIssueId));
      expect(afterCapacityPark).toHaveLength(0);

      // Phase 2: the job is force-terminated as stale
      // (`external_lifecycle_stale_killed`) -- the window is now confirmed
      // stranded before user code ever ran.
      const staleKillRun = {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "External lifecycle Job stale-killed",
        errorCode: "external_lifecycle_stale_killed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: null,
        resultJson: null,
        usageJson: null,
        createdAt: new Date(),
      } as const;
      await recovery.escalateStrandedAssignedIssue({
        issue,
        previousStatus: "in_progress",
        latestRun: staleKillRun,
      });
      // A later sweep re-observing the same stranded window must not duplicate
      // the receipt.
      await recovery.escalateStrandedAssignedIssue({
        issue,
        previousStatus: "in_progress",
        latestRun: staleKillRun,
      });

      const heartbeatComments = await db
        .select({ body: issueComments.body, idempotencyKey: issueComments.idempotencyKey })
        .from(issueComments)
        .where(eq(issueComments.issueId, alertIssueId));
      expect(heartbeatComments).toHaveLength(1);
      const windowKey = triggeredAt.toISOString();
      expect(heartbeatComments[0]!.idempotencyKey).toBe(
        `scheduler-heartbeat:${routineId}:${windowKey}`,
      );
      expect(heartbeatComments[0]!.body).toContain("Scheduler-side failure heartbeat");
      expect(heartbeatComments[0]!.body).toContain(windowKey);
      expect(heartbeatComments[0]!.body).toContain(issue.identifier!);
      expect(heartbeatComments[0]!.body).toContain("external_lifecycle_stale_killed");
    });

    // BLO-24543: `lastUsefulActionAt` is too permissive to gate this on -- a
    // single early activity event (e.g. checkout) sets it without the run ever
    // reaching the runbook's own emission step. This is the literal BLO-21235
    // shape and must post a receipt: it fails against #1203's original
    // `lastUsefulActionAt IS NOT NULL` predicate (which returned early and
    // posted nothing here) and passes against the receipt-absence predicate.
    it("posts a heartbeat when lastUsefulActionAt is set but no receipt exists on the alert surface (BLO-21235 shape)", async () => {
      const { companyId, managerId, coderId, prefix } = await seedCompany();
      const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
        companyId,
        prefix,
        assigneeAgentId: managerId,
      });
      const triggeredAt = new Date("2026-08-05T06:00:00.000Z");
      const { issue } = await seedRoutineExecutionIssue({
        companyId,
        prefix,
        assigneeAgentId: coderId,
        routineId,
        triggeredAt,
        issueNumber: 502,
      });

      // A single early activity event sets `lastUsefulActionAt` -- almost
      // certainly the checkout, not an emission -- and the run still strands
      // without ever reaching the runbook's emission step.
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId: coderId,
        invocationSource: "automation",
        status: "failed",
        errorCode: "run_crashed",
        contextSnapshot: { issueId: issue.id },
        lastUsefulActionAt: new Date("2026-08-05T06:03:00.000Z"),
        createdAt: new Date("2026-08-05T06:01:00.000Z"),
      });

      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });
      const crashRun = {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "worker crashed mid-run",
        errorCode: "run_crashed",
        contextSnapshot: { issueId: issue.id, retryReason: "issue_continuation_needed" },
        livenessState: null,
        resultJson: null,
        usageJson: null,
        createdAt: new Date(),
      } as const;
      await recovery.escalateStrandedAssignedIssue({
        issue,
        previousStatus: "in_progress",
        latestRun: crashRun,
      });

      // The source issue still gets the ordinary recovery-owner escalation
      // comment, in addition to the scheduler receipt on the alert surface.
      const sourceComments = await db
        .select({ id: issueComments.id })
        .from(issueComments)
        .where(eq(issueComments.issueId, issue.id));
      expect(sourceComments.length).toBeGreaterThan(0);

      const alertSurfaceComments = await db
        .select({ body: issueComments.body, idempotencyKey: issueComments.idempotencyKey })
        .from(issueComments)
        .where(eq(issueComments.issueId, alertIssueId));
      expect(alertSurfaceComments).toHaveLength(1);
      const windowKey = triggeredAt.toISOString();
      expect(alertSurfaceComments[0]!.idempotencyKey).toBe(
        `scheduler-heartbeat:${routineId}:${windowKey}`,
      );
      expect(alertSurfaceComments[0]!.body).toContain("carried no");
      // BLO-28871: the receipt names the interval it searched, not a single
      // raw-timestamp key it never actually looked for.
      expect(alertSurfaceComments[0]!.body).toContain("`agent-health:*` receipt keyed");
      expect(alertSurfaceComments[0]!.body).toContain(`at or before \`${windowKey}\``);
      expect(alertSurfaceComments[0]!.body).toContain("run_crashed");
    });

    // Control case for the receipt-absence predicate: a window that already
    // has the runbook's own normal emission on the alert surface must not get
    // a second, scheduler-side receipt -- regardless of `lastUsefulActionAt`.
    it("does not post a heartbeat when the window already carries a normal agent-health receipt", async () => {
      const { companyId, managerId, coderId, prefix } = await seedCompany();
      const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
        companyId,
        prefix,
        assigneeAgentId: managerId,
      });
      const triggeredAt = new Date("2026-08-06T12:00:00.000Z");
      const { issue } = await seedRoutineExecutionIssue({
        companyId,
        prefix,
        assigneeAgentId: coderId,
        routineId,
        triggeredAt,
        issueNumber: 503,
      });
      const windowKey = triggeredAt.toISOString();

      // The runbook already emitted its own normal receipt for this window
      // before the issue stranded (e.g. a retry ran the runbook to
      // completion, then a later duplicate sweep still stranded the original
      // issue).
      await db.insert(issueComments).values({
        id: randomUUID(),
        companyId,
        issueId: alertIssueId,
        authorType: "system",
        body: "Agent health sweep completed normally for this window.",
        idempotencyKey: `agent-health:${windowKey}:c722100afingerprint`,
      });

      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });
      const staleKillRun = {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "External lifecycle Job stale-killed",
        errorCode: "external_lifecycle_stale_killed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: null,
        resultJson: null,
        usageJson: null,
        createdAt: new Date(),
      } as const;
      await recovery.escalateStrandedAssignedIssue({
        issue,
        previousStatus: "in_progress",
        latestRun: staleKillRun,
      });

      const alertSurfaceComments = await db
        .select({ idempotencyKey: issueComments.idempotencyKey })
        .from(issueComments)
        .where(eq(issueComments.issueId, alertIssueId));
      // Only the pre-seeded normal emission -- no scheduler receipt added,
      // and no window ever carries both a normal emission that pre-dates the
      // strand and a scheduler receipt.
      expect(alertSurfaceComments).toHaveLength(1);
      expect(alertSurfaceComments[0]!.idempotencyKey).toBe(`agent-health:${windowKey}:c722100afingerprint`);
    });

    // BLO-27572: retiring a stranded window by cancelling its execution issue is
    // a correct call, but it must still leave a receipt -- otherwise disposition
    // becomes a second way to manufacture silence, which is the exact failure
    // this alarm exists to remove. The strand-time sweep is not involved here:
    // this goes through the ordinary issue-update path, as an agent or a human
    // would.
    it("posts a heartbeat when a routine execution is cancelled through the ordinary issue-update path", async () => {
      const { companyId, managerId, coderId, prefix } = await seedCompany();
      const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
        companyId,
        prefix,
        assigneeAgentId: managerId,
      });
      const triggeredAt = new Date("2026-08-07T00:00:00.000Z");
      const { issue } = await seedRoutineExecutionIssue({
        companyId,
        prefix,
        assigneeAgentId: coderId,
        routineId,
        triggeredAt,
        issueNumber: 504,
      });

      await issueService(db).update(issue.id, { status: "cancelled" });

      const alertSurfaceComments = await db
        .select({ body: issueComments.body, idempotencyKey: issueComments.idempotencyKey })
        .from(issueComments)
        .where(eq(issueComments.issueId, alertIssueId));
      expect(alertSurfaceComments).toHaveLength(1);
      const windowKey = triggeredAt.toISOString();
      expect(alertSurfaceComments[0]!.idempotencyKey).toBe(
        `scheduler-heartbeat:${routineId}:${windowKey}`,
      );
      // The receipt names the routine, the window, the execution issue and the
      // disposition, and stays a timestamped observation rather than a terminal
      // claim about the window.
      expect(alertSurfaceComments[0]!.body).toContain(routineId);
      expect(alertSurfaceComments[0]!.body).toContain(windowKey);
      expect(alertSurfaceComments[0]!.body).toContain(issue.identifier!);
      expect(alertSurfaceComments[0]!.body).toContain("carried no");
      // BLO-28871: the receipt names the interval it searched, not a single
      // raw-timestamp key it never actually looked for.
      expect(alertSurfaceComments[0]!.body).toContain("`agent-health:*` receipt keyed");
      expect(alertSurfaceComments[0]!.body).toContain(`at or before \`${windowKey}\``);
      expect(alertSurfaceComments[0]!.body).toContain("retired to `cancelled`");
      expect(alertSurfaceComments[0]!.body).toContain("from `in_progress`");
    });

    // Control for the cancel-time path: the receipt-absence predicate is the
    // same one the strand-time path uses, so a window that already emitted
    // normally gets no scheduler row no matter how its execution issue ends.
    it("does not post a heartbeat when a cancelled window already carries a normal agent-health receipt", async () => {
      const { companyId, managerId, coderId, prefix } = await seedCompany();
      const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
        companyId,
        prefix,
        assigneeAgentId: managerId,
      });
      const triggeredAt = new Date("2026-08-07T06:00:00.000Z");
      const { issue } = await seedRoutineExecutionIssue({
        companyId,
        prefix,
        assigneeAgentId: coderId,
        routineId,
        triggeredAt,
        issueNumber: 505,
      });
      const windowKey = triggeredAt.toISOString();
      await db.insert(issueComments).values({
        id: randomUUID(),
        companyId,
        issueId: alertIssueId,
        authorType: "system",
        body: "Agent health sweep completed normally for this window.",
        idempotencyKey: `agent-health:${windowKey}:c722100afingerprint`,
      });

      await issueService(db).update(issue.id, { status: "cancelled" });

      const alertSurfaceComments = await db
        .select({ idempotencyKey: issueComments.idempotencyKey })
        .from(issueComments)
        .where(eq(issueComments.issueId, alertIssueId));
      expect(alertSurfaceComments).toHaveLength(1);
      expect(alertSurfaceComments[0]!.idempotencyKey).toBe(`agent-health:${windowKey}:c722100afingerprint`);
    });

    // BLO-19954 + BLO-27572: the one cancellation that must stay silent. This
    // issue was cancelled *because* another open execution issue already owns
    // the dispatch lock and is doing the work -- the window is not dark, so a
    // receipt here would manufacture a false dark-window alarm.
    it("does not post a heartbeat when a duplicate-suppressed routine execution is cancelled", async () => {
      const { companyId, managerId, coderId, prefix } = await seedCompany();
      const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
        companyId,
        prefix,
        assigneeAgentId: managerId,
      });
      const triggeredAt = new Date("2026-08-07T12:00:00.000Z");
      const { issue } = await seedRoutineExecutionIssue({
        companyId,
        prefix,
        assigneeAgentId: coderId,
        routineId,
        triggeredAt,
        issueNumber: 506,
      });

      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });
      const duplicateSuppressedRun = {
        id: randomUUID(),
        agentId: coderId,
        status: "cancelled",
        error: "another open routine-execution issue owns this dispatch lock",
        errorCode: "routine_execution_duplicate_suppressed",
        contextSnapshot: { issueId: issue.id },
        livenessState: null,
        resultJson: null,
        usageJson: null,
        createdAt: new Date(),
      } as const;
      await recovery.escalateStrandedAssignedIssue({
        issue,
        previousStatus: "in_progress",
        latestRun: duplicateSuppressedRun,
      });

      // The cancellation itself still happened -- this asserts silence, not
      // inaction, so a regression that stopped cancelling would not pass here.
      const [afterCancel] = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, issue.id));
      expect(afterCancel!.status).toBe("cancelled");

      const alertSurfaceComments = await db
        .select({ id: issueComments.id })
        .from(issueComments)
        .where(eq(issueComments.issueId, alertIssueId));
      expect(alertSurfaceComments).toHaveLength(0);
    });

    // BLO-27572 AC4: strand-time and cancel-time receipts share the
    // `scheduler-heartbeat:<routineId>:<windowKey>` key, so a window that
    // stranded and was then retired keeps exactly one row rather than raising
    // the same dark window twice.
    it("collapses a strand-time and a later cancel-time receipt onto one row", async () => {
      const { companyId, managerId, coderId, prefix } = await seedCompany();
      const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
        companyId,
        prefix,
        assigneeAgentId: managerId,
      });
      const triggeredAt = new Date("2026-08-07T18:00:00.000Z");
      const { issue } = await seedRoutineExecutionIssue({
        companyId,
        prefix,
        assigneeAgentId: coderId,
        routineId,
        triggeredAt,
        issueNumber: 507,
      });

      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });
      const staleKillRun = {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "External lifecycle Job stale-killed",
        errorCode: "external_lifecycle_stale_killed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: null,
        resultJson: null,
        usageJson: null,
        createdAt: new Date(),
      } as const;
      await recovery.escalateStrandedAssignedIssue({
        issue,
        previousStatus: "in_progress",
        latestRun: staleKillRun,
      });

      const afterStrand = await db
        .select({ idempotencyKey: issueComments.idempotencyKey })
        .from(issueComments)
        .where(eq(issueComments.issueId, alertIssueId));
      expect(afterStrand).toHaveLength(1);

      // An owner now retires the stranded window. The receipt already exists,
      // so this must not add a second one.
      await issueService(db).update(issue.id, { status: "cancelled" });

      const windowKey = triggeredAt.toISOString();
      const afterCancel = await db
        .select({ body: issueComments.body, idempotencyKey: issueComments.idempotencyKey })
        .from(issueComments)
        .where(eq(issueComments.issueId, alertIssueId));
      expect(afterCancel).toHaveLength(1);
      expect(afterCancel[0]!.idempotencyKey).toBe(`scheduler-heartbeat:${routineId}:${windowKey}`);
      // The surviving row is the original strand-time one, not a rewrite.
      expect(afterCancel[0]!.body).toContain("external_lifecycle_stale_killed");
    });

    // BLO-40337 AC3: the dispatch-failure receipt shares that same key, so a
    // window whose dispatch failed and whose *later* catch-up fire then
    // stranded still carries at most one scheduler receipt in total.
    it("collapses a dispatch-failure and a later strand-time receipt onto one row", async () => {
      const { companyId, managerId, coderId, prefix } = await seedCompany();
      const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
        companyId,
        prefix,
        assigneeAgentId: managerId,
      });
      const triggeredAt = new Date("2026-09-21T00:07:11.010Z");
      const { issue, routineRunId } = await seedRoutineExecutionIssue({
        companyId,
        prefix,
        assigneeAgentId: coderId,
        routineId,
        triggeredAt,
        siblingTriggeredAt: [
          new Date("2026-09-20T18:07:11.010Z"),
          new Date("2026-09-20T12:07:11.010Z"),
        ],
        issueNumber: 520,
      });

      await postRoutineDispatchFailureHeartbeat(
        { db, addComment: issueService(db).addComment, logger },
        {
          companyId,
          routineId,
          run: {
            id: routineRunId,
            triggeredAt,
            // The live shape from the six measured windows.
            failureReason: "Failed query: select pg_advisory_xact_lock(hashtextextended($1, 0))",
          },
        },
      );

      const windowKey = triggeredAt.toISOString();
      const afterDispatchFailure = await db
        .select({ body: issueComments.body, idempotencyKey: issueComments.idempotencyKey })
        .from(issueComments)
        .where(eq(issueComments.issueId, alertIssueId));
      expect(afterDispatchFailure).toHaveLength(1);
      expect(afterDispatchFailure[0]!.idempotencyKey).toBe(
        `scheduler-heartbeat:${routineId}:${windowKey}`,
      );
      expect(afterDispatchFailure[0]!.body).toContain("pg_advisory_xact_lock");

      await issueService(db).update(issue.id, { status: "cancelled" });

      const afterCancel = await db
        .select({ body: issueComments.body, idempotencyKey: issueComments.idempotencyKey })
        .from(issueComments)
        .where(eq(issueComments.issueId, alertIssueId));
      expect(afterCancel).toHaveLength(1);
      // The surviving row is the dispatch-failure one, not a rewrite.
      expect(afterCancel[0]!.body).toContain("pg_advisory_xact_lock");
    });

    /**
     * BLO-28871. Every test above stamps `triggeredAt` exactly on a slot
     * boundary, so the raw key and the runbook's floored key happen to be the
     * same string and the suppression guard looked correct. Production is not
     * like that: the live cron fires at minute 7 of every sixth hour, so runs
     * trigger at `:07:xx` while every receipt on the alert surface is keyed to
     * the floored UTC slot. These use the real shape.
     */
    describe("window identity is the routine's window, not the raw trigger timestamp", () => {
      // The BLO-28387 shape, measured live: window `2026-08-18T00:00:00.000Z`
      // carried `agent-health:2026-08-18T00:00:00.000Z:missed_window`, but its
      // run triggered at `00:07:06.458Z`. Cancelling that row used to post a
      // receipt asserting the window carried no `agent-health:` receipt -- onto
      // the very issue holding one.
      it("suppresses a cancel-time receipt when the runbook keyed its emission to the floored slot", async () => {
        const { companyId, managerId, coderId, prefix } = await seedCompany();
        const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
          companyId,
          prefix,
          assigneeAgentId: managerId,
        });
        const { issue } = await seedRoutineExecutionIssue({
          companyId,
          prefix,
          assigneeAgentId: coderId,
          routineId,
          triggeredAt: new Date("2026-08-18T00:07:06.458Z"),
          siblingTriggeredAt: [
            new Date("2026-08-17T18:07:06.101Z"),
            new Date("2026-08-17T12:07:06.101Z"),
          ],
          issueNumber: 508,
        });
        await db.insert(issueComments).values({
          id: randomUUID(),
          companyId,
          issueId: alertIssueId,
          authorType: "system",
          body: "Agent health sweep: missed window reported.",
          idempotencyKey: "agent-health:2026-08-18T00:00:00.000Z:missed_window",
        });

        await issueService(db).update(issue.id, { status: "cancelled" });

        const alertSurfaceComments = await db
          .select({ idempotencyKey: issueComments.idempotencyKey })
          .from(issueComments)
          .where(eq(issueComments.issueId, alertIssueId));
        expect(alertSurfaceComments).toHaveLength(1);
        expect(alertSurfaceComments[0]!.idempotencyKey).toBe(
          "agent-health:2026-08-18T00:00:00.000Z:missed_window",
        );
      });

      // Same suppression on the strand path, which reaches the predicate
      // through `recovery/service.ts` rather than the issue-update transition.
      it("suppresses a strand-time receipt when the runbook keyed its emission to the floored slot", async () => {
        const { companyId, managerId, coderId, prefix } = await seedCompany();
        const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
          companyId,
          prefix,
          assigneeAgentId: managerId,
        });
        const { issue } = await seedRoutineExecutionIssue({
          companyId,
          prefix,
          assigneeAgentId: coderId,
          routineId,
          triggeredAt: new Date("2026-08-15T06:07:21.003Z"),
          siblingTriggeredAt: [
            new Date("2026-08-15T00:07:18.771Z"),
            new Date("2026-08-14T18:07:18.771Z"),
          ],
          issueNumber: 509,
        });
        await db.insert(issueComments).values({
          id: randomUUID(),
          companyId,
          issueId: alertIssueId,
          authorType: "system",
          body: "Agent health sweep: missed window reported.",
          idempotencyKey: "agent-health:2026-08-15T06:00:00.000Z:missed_window",
        });

        const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
        const staleKillRun = {
          id: randomUUID(),
          agentId: coderId,
          status: "failed",
          error: "External lifecycle Job stale-killed",
          errorCode: "external_lifecycle_stale_killed",
          contextSnapshot: { retryReason: "issue_continuation_needed" },
          livenessState: null,
          resultJson: null,
          usageJson: null,
          createdAt: new Date(),
        } as const;
        await recoveryService(db, { enqueueWakeup }).escalateStrandedAssignedIssue({
          issue,
          previousStatus: "in_progress",
          latestRun: staleKillRun,
        });

        const alertSurfaceComments = await db
          .select({ idempotencyKey: issueComments.idempotencyKey })
          .from(issueComments)
          .where(eq(issueComments.issueId, alertIssueId));
        expect(alertSurfaceComments).toHaveLength(1);
        expect(alertSurfaceComments[0]!.idempotencyKey).toBe(
          "agent-health:2026-08-15T06:00:00.000Z:missed_window",
        );
      });

      // The older convention observed on the live alert surface: seconds
      // precision, no milliseconds, and an opaque hash fingerprint. Parsed, not
      // string-matched, so a format drift the runbook owns cannot silently
      // re-break the guard.
      it("suppresses on the older seconds-precision key format", async () => {
        const { companyId, managerId, coderId, prefix } = await seedCompany();
        const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
          companyId,
          prefix,
          assigneeAgentId: managerId,
        });
        const { issue } = await seedRoutineExecutionIssue({
          companyId,
          prefix,
          assigneeAgentId: coderId,
          routineId,
          triggeredAt: new Date("2026-08-03T18:07:04.909Z"),
          siblingTriggeredAt: [
            new Date("2026-08-03T12:07:11.010Z"),
            new Date("2026-08-03T06:07:11.010Z"),
          ],
          issueNumber: 510,
        });
        await db.insert(issueComments).values({
          id: randomUUID(),
          companyId,
          issueId: alertIssueId,
          authorType: "system",
          body: "Agent health sweep completed normally for this window.",
          idempotencyKey: "agent-health:2026-08-03T18:00:00Z:c722100afingerprint",
        });

        await issueService(db).update(issue.id, { status: "cancelled" });

        const alertSurfaceComments = await db
          .select({ idempotencyKey: issueComments.idempotencyKey })
          .from(issueComments)
          .where(eq(issueComments.issueId, alertIssueId));
        expect(alertSurfaceComments).toHaveLength(1);
        expect(alertSurfaceComments[0]!.idempotencyKey).toBe(
          "agent-health:2026-08-03T18:00:00Z:c722100afingerprint",
        );
      });

      it("does not let one stale prior run suppress an intervening dark window", async () => {
        const { companyId, managerId, coderId, prefix } = await seedCompany();
        const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
          companyId,
          prefix,
          assigneeAgentId: managerId,
        });
        const triggeredAt = new Date("2026-08-19T00:07:26.722Z");
        const { issue } = await seedRoutineExecutionIssue({
          companyId,
          prefix,
          assigneeAgentId: coderId,
          routineId,
          triggeredAt,
          siblingTriggeredAt: [new Date("2026-08-17T00:07:26.722Z")],
          issueNumber: 514,
        });
        // This receipt belongs to the skipped intervening window. Accepting the
        // one prior row as an uncapped lower bound would suppress this window.
        await db.insert(issueComments).values({
          id: randomUUID(),
          companyId,
          issueId: alertIssueId,
          authorType: "system",
          body: "Agent health sweep: missed window reported.",
          idempotencyKey: "agent-health:2026-08-18T00:00:00.000Z:missed_window",
        });

        await issueService(db).update(issue.id, { status: "cancelled" });

        const receipts = await db
          .select({ idempotencyKey: issueComments.idempotencyKey })
          .from(issueComments)
          .where(eq(issueComments.issueId, alertIssueId))
          .then((rows) => rows.filter((row) => row.idempotencyKey?.startsWith("scheduler-heartbeat:")));
        expect(receipts).toHaveLength(1);
        expect(receipts[0]!.idempotencyKey).toBe(
          `scheduler-heartbeat:${routineId}:${triggeredAt.toISOString()}`,
        );
      });

      // The true positive must stay true. This is the live BLO-20930 shape:
      // window `2026-08-02T12:07:15.190Z`, nothing keyed inside it. The
      // pre-convention emissions that fill the alert surface before
      // `2026-07-31` carry no `idempotencyKey` at all, and an emission that
      // cannot be attributed to a window must not suppress one.
      it("still emits exactly one receipt for a genuinely dark window", async () => {
        const { companyId, managerId, coderId, prefix } = await seedCompany();
        const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
          companyId,
          prefix,
          assigneeAgentId: managerId,
        });
        const triggeredAt = new Date("2026-08-02T12:07:15.190Z");
        const { issue } = await seedRoutineExecutionIssue({
          companyId,
          prefix,
          assigneeAgentId: coderId,
          routineId,
          triggeredAt,
          siblingTriggeredAt: [
            new Date("2026-08-02T06:07:09.220Z"),
            new Date("2026-08-02T00:07:09.220Z"),
          ],
          issueNumber: 511,
        });
        await db.insert(issueComments).values({
          id: randomUUID(),
          companyId,
          issueId: alertIssueId,
          authorType: "system",
          body: "Agent health sweep ran in this window but stamped no idempotency key.",
          idempotencyKey: null,
        });

        await issueService(db).update(issue.id, { status: "cancelled" });

        const alertSurfaceComments = await db
          .select({ body: issueComments.body, idempotencyKey: issueComments.idempotencyKey })
          .from(issueComments)
          .where(eq(issueComments.issueId, alertIssueId));
        const receipts = alertSurfaceComments.filter((row) =>
          row.idempotencyKey?.startsWith("scheduler-heartbeat:")
        );
        expect(receipts).toHaveLength(1);
        expect(receipts[0]!.idempotencyKey).toBe(
          `scheduler-heartbeat:${routineId}:${triggeredAt.toISOString()}`,
        );
        // The receipt states the interval it searched, bounded below by the
        // preceding run rather than by a hard-coded 6-hour interval.
        expect(receipts[0]!.body).toContain("after `2026-08-02T06:07:15.190Z`");
        expect(receipts[0]!.body).toContain("at or before `2026-08-02T12:07:15.190Z`");
      });

      // The interval must not be so wide that the *previous* window's receipt
      // suppresses this one -- that would trade the false alarm this issue
      // fixes for silence on a real dark window, which is worse.
      it("does not let the preceding window's receipt suppress this window", async () => {
        const { companyId, managerId, coderId, prefix } = await seedCompany();
        const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
          companyId,
          prefix,
          assigneeAgentId: managerId,
        });
        const triggeredAt = new Date("2026-08-19T00:07:26.722Z");
        const { issue } = await seedRoutineExecutionIssue({
          companyId,
          prefix,
          assigneeAgentId: coderId,
          routineId,
          triggeredAt,
          siblingTriggeredAt: [new Date("2026-08-18T18:07:02.500Z")],
          issueNumber: 512,
        });
        // Belongs to the 18:00 window, which is entirely before this one.
        await db.insert(issueComments).values({
          id: randomUUID(),
          companyId,
          issueId: alertIssueId,
          authorType: "system",
          body: "Agent health sweep: missed window reported.",
          idempotencyKey: "agent-health:2026-08-18T18:00:00.000Z:missed_window",
        });

        await issueService(db).update(issue.id, { status: "cancelled" });

        const receipts = await db
          .select({ idempotencyKey: issueComments.idempotencyKey })
          .from(issueComments)
          .where(eq(issueComments.issueId, alertIssueId))
          .then((rows) => rows.filter((row) => row.idempotencyKey?.startsWith("scheduler-heartbeat:")));
        expect(receipts).toHaveLength(1);
        expect(receipts[0]!.idempotencyKey).toBe(
          `scheduler-heartbeat:${routineId}:${triggeredAt.toISOString()}`,
        );
      });

      it("fails closed when one prior run and a delayed following run cannot bound the interval", async () => {
        const { companyId, managerId, coderId, prefix } = await seedCompany();
        const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
          companyId,
          prefix,
          assigneeAgentId: managerId,
        });
        const triggeredAt = new Date("2026-08-19T00:07:26.722Z");
        const { issue } = await seedRoutineExecutionIssue({
          companyId,
          prefix,
          assigneeAgentId: coderId,
          routineId,
          triggeredAt,
          siblingTriggeredAt: [new Date("2026-08-17T00:07:26.722Z")],
          followingTriggeredAt: [new Date("2026-08-20T12:07:26.722Z")],
          issueNumber: 517,
        });
        // The receipt belongs to an intervening window. With only one prior
        // row, the delayed following row cannot establish a trustworthy bound.
        await db.insert(issueComments).values({
          id: randomUUID(),
          companyId,
          issueId: alertIssueId,
          authorType: "system",
          body: "Agent health sweep: missed window reported.",
          idempotencyKey: "agent-health:2026-08-18T00:00:00.000Z:missed_window",
        });

        await issueService(db).update(issue.id, { status: "cancelled" });

        const receipts = await db
          .select({ idempotencyKey: issueComments.idempotencyKey })
          .from(issueComments)
          .where(eq(issueComments.issueId, alertIssueId))
          .then((rows) => rows.filter((row) => row.idempotencyKey?.startsWith("scheduler-heartbeat:")));
        expect(receipts).toHaveLength(1);
        expect(receipts[0]!.idempotencyKey).toBe(
          `scheduler-heartbeat:${routineId}:${triggeredAt.toISOString()}`,
        );
      });

      // A receipt keyed to a *later* window cannot vouch for this one either.
      it("does not let a following window's receipt suppress this window", async () => {
        const { companyId, managerId, coderId, prefix } = await seedCompany();
        const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
          companyId,
          prefix,
          assigneeAgentId: managerId,
        });
        const triggeredAt = new Date("2026-08-19T06:07:19.400Z");
        const { issue } = await seedRoutineExecutionIssue({
          companyId,
          prefix,
          assigneeAgentId: coderId,
          routineId,
          triggeredAt,
          siblingTriggeredAt: [
            new Date("2026-08-19T00:07:26.722Z"),
            new Date("2026-08-19T12:07:03.118Z"),
          ],
          issueNumber: 513,
        });
        await db.insert(issueComments).values({
          id: randomUUID(),
          companyId,
          issueId: alertIssueId,
          authorType: "system",
          body: "Agent health sweep: missed window reported.",
          idempotencyKey: "agent-health:2026-08-19T12:00:00.000Z:missed_window",
        });

        await issueService(db).update(issue.id, { status: "cancelled" });

        const receipts = await db
          .select({ idempotencyKey: issueComments.idempotencyKey })
          .from(issueComments)
          .where(eq(issueComments.issueId, alertIssueId))
          .then((rows) => rows.filter((row) => row.idempotencyKey?.startsWith("scheduler-heartbeat:")));
        expect(receipts).toHaveLength(1);
        expect(receipts[0]!.idempotencyKey).toBe(
          `scheduler-heartbeat:${routineId}:${triggeredAt.toISOString()}`,
        );
      });

      it("caps the interval when an intervening run row is missing", async () => {
        const { companyId, managerId, coderId, prefix } = await seedCompany();
        const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
          companyId,
          prefix,
          assigneeAgentId: managerId,
          routineCreatedAt: new Date("2026-08-01T00:00:00.000Z"),
        });
        const triggeredAt = new Date("2026-08-19T12:07:15.000Z");
        const { issue } = await seedRoutineExecutionIssue({
          companyId,
          prefix,
          assigneeAgentId: coderId,
          routineId,
          triggeredAt,
          // The 06:07 run is absent. The two rows six hours apart let the
          // scheduler cap the lower bound at the missing run's slot.
          siblingTriggeredAt: [
            new Date("2026-08-19T00:07:15.000Z"),
            new Date("2026-08-18T18:07:15.000Z"),
          ],
          issueNumber: 514,
        });
        await db.insert(issueComments).values({
          id: randomUUID(),
          companyId,
          issueId: alertIssueId,
          authorType: "system",
          body: "Agent health sweep: missed window reported.",
          idempotencyKey: "agent-health:2026-08-19T06:00:00.000Z:missed_window",
        });

        await issueService(db).update(issue.id, { status: "cancelled" });

        const receipts = await db
          .select({ body: issueComments.body, idempotencyKey: issueComments.idempotencyKey })
          .from(issueComments)
          .where(eq(issueComments.issueId, alertIssueId))
          .then((rows) => rows.filter((row) => row.idempotencyKey?.startsWith("scheduler-heartbeat:")));
        expect(receipts).toHaveLength(1);
        expect(receipts[0]!.idempotencyKey).toBe(
          `scheduler-heartbeat:${routineId}:${triggeredAt.toISOString()}`,
        );
        expect(receipts[0]!.body).toContain("after `2026-08-19T06:07:15.000Z`");
      });

      it("floors a first window with no prior run at routine creation", async () => {
        const { companyId, managerId, coderId, prefix } = await seedCompany();
        const routineCreatedAt = new Date("2026-08-19T12:00:00.000Z");
        const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
          companyId,
          prefix,
          assigneeAgentId: managerId,
          routineCreatedAt,
        });
        const triggeredAt = new Date("2026-08-19T12:07:15.000Z");
        const { issue } = await seedRoutineExecutionIssue({
          companyId,
          prefix,
          assigneeAgentId: coderId,
          routineId,
          triggeredAt,
          issueNumber: 515,
        });
        // This receipt predates the routine and must not vouch for its first
        // window when there is no neighbouring run to provide a bound.
        await db.insert(issueComments).values({
          id: randomUUID(),
          companyId,
          issueId: alertIssueId,
          authorType: "system",
          body: "Agent health sweep: stale receipt from an older routine.",
          idempotencyKey: "agent-health:2026-08-19T06:00:00.000Z:old_routine",
        });

        await issueService(db).update(issue.id, { status: "cancelled" });

        const receipts = await db
          .select({ body: issueComments.body, idempotencyKey: issueComments.idempotencyKey })
          .from(issueComments)
          .where(eq(issueComments.issueId, alertIssueId));
        const schedulerReceipts = receipts.filter((row) =>
          row.idempotencyKey?.startsWith("scheduler-heartbeat:")
        );
        expect(schedulerReceipts).toHaveLength(1);
        expect(schedulerReceipts[0]!.idempotencyKey).toBe(
          `scheduler-heartbeat:${routineId}:${triggeredAt.toISOString()}`,
        );
        expect(schedulerReceipts[0]!.body).toContain(`after \`${routineCreatedAt.toISOString()}\``);
      });

      it("floors a first window with only a following run at routine creation", async () => {
        const { companyId, managerId, coderId, prefix } = await seedCompany();
        const routineCreatedAt = new Date("2026-08-19T12:00:00.000Z");
        const { alertIssueId, routineId } = await seedRoutineWithAlertSurface({
          companyId,
          prefix,
          assigneeAgentId: managerId,
          routineCreatedAt,
        });
        const triggeredAt = new Date("2026-08-19T12:07:15.000Z");
        const { issue } = await seedRoutineExecutionIssue({
          companyId,
          prefix,
          assigneeAgentId: coderId,
          routineId,
          triggeredAt,
          followingTriggeredAt: [new Date("2026-08-24T12:07:15.000Z")],
          issueNumber: 516,
        });
        // A delayed following run would mirror the lower bound back five
        // days. This older receipt must stay outside the first window.
        await db.insert(issueComments).values({
          id: randomUUID(),
          companyId,
          issueId: alertIssueId,
          authorType: "system",
          body: "Agent health sweep: stale receipt from an older routine.",
          idempotencyKey: "agent-health:2026-08-19T06:00:00.000Z:old_routine",
        });

        await issueService(db).update(issue.id, { status: "cancelled" });

        const receipts = await db
          .select({ body: issueComments.body, idempotencyKey: issueComments.idempotencyKey })
          .from(issueComments)
          .where(eq(issueComments.issueId, alertIssueId));
        const schedulerReceipts = receipts.filter((row) =>
          row.idempotencyKey?.startsWith("scheduler-heartbeat:")
        );
        expect(schedulerReceipts).toHaveLength(1);
        expect(schedulerReceipts[0]!.idempotencyKey).toBe(
          `scheduler-heartbeat:${routineId}:${triggeredAt.toISOString()}`,
        );
        expect(schedulerReceipts[0]!.body).toContain(`after \`${routineCreatedAt.toISOString()}\``);
      });
    });
  });

  /**
   * BLO-25907 / BLO-16074 gap 3. An assigned `backlog` issue carrying an active recovery
   * action used to be selected by no sweep at all: `reconcileStrandedAssignedIssues` filters
   * to todo/in_progress/in_review and the wake backstop filtered to blocked. The action stayed
   * active forever and the issue stayed silent — BLO-16074 itself sat that way for 27 days.
   */
  describe("backlog recovery actions are folded, not stranded", () => {
    async function seedBacklogRecovery() {
      const fixture = await seedCompany();
      await db
        .update(issues)
        .set({ status: "backlog", assigneeAgentId: fixture.coderId })
        .where(eq(issues.id, fixture.sourceIssueId));
      const [action] = await db
        .insert(issueRecoveryActions)
        .values({
          companyId: fixture.companyId,
          sourceIssueId: fixture.sourceIssueId,
          kind: "stranded_assigned_issue",
          cause: "stranded_assigned_issue",
          status: "active",
          ownerType: "agent",
          ownerAgentId: fixture.managerId,
          returnOwnerAgentId: fixture.coderId,
          fingerprint: `source_scoped_recovery:${fixture.companyId}:${fixture.sourceIssueId}:backlog`,
          evidence: {},
          nextAction: "Wake the owner to re-drive the stranded issue.",
        })
        .returning();
      return { ...fixture, action: action! };
    }

    it("folds the action to cancelled with a note naming backlog, without waking the owner", async () => {
      const { companyId, sourceIssueId, action } = await seedBacklogRecovery();
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });

      const result = await recovery.reconcileStrandedRecoveryWakeBackstop({ companyId });

      // Selected by the sweep (it is no longer invisible) but folded rather than woken:
      // `backlog` is deliberately not dispatchable.
      expect(result).toMatchObject({
        checked: 1,
        healed: 0,
        backlogParkedResolved: 1,
        issueIds: [sourceIssueId],
      });
      expect(enqueueWakeup).not.toHaveBeenCalled();

      const [folded] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, action.id));
      expect(folded).toMatchObject({ status: "cancelled", outcome: "cancelled" });
      expect(folded?.resolvedAt).toBeTruthy();
      expect(folded?.resolutionNote).toContain("backlog");

      // The issue itself is left parked. Folding retires the action; it does not
      // resurrect work the owner deliberately shelved.
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(issue).toMatchObject({ status: "backlog" });
    });

    it("is folded by exactly one sweep — the stranded-assigned sweep still ignores backlog", async () => {
      const { sourceIssueId, action } = await seedBacklogRecovery();
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });

      const result = await recovery.reconcileStrandedAssignedIssues();

      expect(result.issueIds).not.toContain(sourceIssueId);
      expect(enqueueWakeup).not.toHaveBeenCalled();
      const [untouched] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, action.id));
      expect(untouched).toMatchObject({ status: "active" });
    });

    it("is idempotent — a second pass finds nothing left to fold", async () => {
      const { companyId, action } = await seedBacklogRecovery();
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });

      await recovery.reconcileStrandedRecoveryWakeBackstop({ companyId });
      const second = await recovery.reconcileStrandedRecoveryWakeBackstop({ companyId });

      expect(second).toMatchObject({ checked: 0, backlogParkedResolved: 0 });
      const [stillFolded] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, action.id));
      expect(stillFolded).toMatchObject({ status: "cancelled" });
    });
  });

  /**
   * BLO-32566. A status-only recovery wake cannot write an issue document. So once a run on
   * the issue has been refused exactly that write, re-dispatching status-only guarantees the
   * identical 403 — and because only a recorded disposition clears the recovery action, while
   * the action is active *every* wake on the issue is status-only, the issue can never produce
   * the deliverable that would clear it. Reproduced four times (BLO-31222 x3, then on
   * BLO-32566 itself, where a completed and verified instrument revision could not be landed).
   *
   * BLO-23197 applied this escalation to the successful-run-handoff lane and explicitly scoped
   * the stranded lane out as follow-up; these are the follow-up's assertions.
   *
   * These run against embedded Postgres deliberately. The failure mode being guarded is a
   * `select()` that omits `statusOnlyDocumentWriteRefusedAt` — which disables the escalation in
   * production while a unit test built from a row *literal* still passes. Only a test that
   * reads the column back through the real projection can catch it.
   */
  describe("stranded recovery wakes escalate off status-only after a refused document write", () => {
    /** Newest run for the issue, optionally carrying the refusal stamp. */
    async function seedNewestIssueRun(input: {
      companyId: string;
      agentId: string;
      issueId: string;
      refusedAt: Date | null;
    }) {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId: input.companyId,
        agentId: input.agentId,
        invocationSource: "automation",
        status: "succeeded",
        contextSnapshot: { issueId: input.issueId },
        statusOnlyDocumentWriteRefusedAt: input.refusedAt,
        startedAt: new Date("2026-09-07T16:10:00.000Z"),
        finishedAt: new Date("2026-09-07T16:15:00.000Z"),
      });
      return runId;
    }

    async function seedBlockedRecovery() {
      const fixture = await seedCompany();
      await db
        .update(issues)
        .set({ status: "blocked", assigneeAgentId: fixture.coderId })
        .where(eq(issues.id, fixture.sourceIssueId));
      const [action] = await db
        .insert(issueRecoveryActions)
        .values({
          companyId: fixture.companyId,
          sourceIssueId: fixture.sourceIssueId,
          kind: "stranded_assigned_issue",
          cause: "stranded_assigned_issue",
          status: "active",
          ownerType: "agent",
          ownerAgentId: fixture.managerId,
          returnOwnerAgentId: fixture.coderId,
          fingerprint: `source_scoped_recovery:${fixture.companyId}:${fixture.sourceIssueId}:blocked`,
          evidence: {},
          nextAction: "Wake the owner to re-drive the stranded issue.",
        })
        .returning();
      return { ...fixture, action: action! };
    }

    /**
     * The `job_missing` shape this suite already proves escalates to exactly one stranded
     * recovery wake through `reconcileStrandedAssignedIssues`, optionally carrying the
     * refusal stamp. Returns the run id so a test can assert which run the rows name.
     */
    async function seedStrandedJobMissingRun(input: {
      companyId: string;
      agentId: string;
      issueId: string;
      refusedAt: Date | null;
    }) {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId: input.companyId,
        agentId: input.agentId,
        invocationSource: "automation",
        status: "failed",
        error: "External lifecycle Job is missing while heartbeat run is still running",
        errorCode: "job_missing",
        resultJson: {
          externalLifecycleRecovery: { adapterInvocationStarted: true },
        },
        contextSnapshot: { issueId: input.issueId },
        statusOnlyDocumentWriteRefusedAt: input.refusedAt,
        startedAt: new Date("2026-09-07T16:10:00.000Z"),
        finishedAt: new Date("2026-09-07T16:15:00.000Z"),
      });
      return runId;
    }

    /** `details` of every activity row on the issue, oldest first, optionally filtered on `details.source`. */
    async function issueActivityDetails(companyId: string, issueId: string, source?: string) {
      const rows = await db
        .select({ details: activityLog.details })
        .from(activityLog)
        .where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityId, issueId)))
        .orderBy(activityLog.createdAt);
      return rows
        .map((row) => (row.details ?? {}) as Record<string, unknown>)
        .filter((details) => source === undefined || details.source === source);
    }

    const DISPATCHED = "recovery.stranded_recovery_wake_dispatched";
    const ESCALATED = "recovery.reconcile_stranded_assigned_issue";

    // The wake backstop is the only re-wake path for an action whose issue is `blocked`
    // (STRANDED_RECOVERY_WAKE_BACKSTOP_ISSUE_STATUSES), and it was absent from the audit that
    // produced this issue — which named only the two paths inside
    // `enqueueSourceScopedStrandedRecoveryWake`. Gating those and not this one would leave the
    // trap intact for every blocked issue.
    it("wake backstop escalates to planning_only when the newest run was refused a document write", async () => {
      const { companyId, coderId, sourceIssueId } = await seedBlockedRecovery();
      const refusedRunId = await seedNewestIssueRun({
        companyId,
        agentId: coderId,
        issueId: sourceIssueId,
        refusedAt: new Date("2026-09-07T16:15:00.000Z"),
      });
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });

      const result = await recovery.reconcileStrandedRecoveryWakeBackstop({ companyId });

      expect(result).toMatchObject({ checked: 1, healed: 1 });
      expect(enqueueWakeup).toHaveBeenCalledTimes(1);
      const opts = enqueueWakeup.mock.calls[0]?.[1] as any;
      // `planning_only` is the minimum escalation that clears the trap: document writes are
      // allowed again while deliverable/annotation writes stay barred.
      expect(opts).toMatchObject({
        reason: "source_scoped_recovery_action",
        contextSnapshot: {
          recoveryIntent: "planning_only",
          allowDocumentUpdates: true,
          allowDeliverableWork: false,
          resumeRequiresNormalModel: false,
        },
        payload: { recoveryIntent: "planning_only", allowDocumentUpdates: true },
      });
      // The cheap profile is what binds the run to the status-only lane, so its ABSENCE is the
      // load-bearing assertion — a `planning_only` intent that still carried `modelProfile:
      // cheap` would re-enter the same refusal.
      expect(opts.contextSnapshot.modelProfile).toBeUndefined();
      expect(opts.payload.modelProfile).toBeUndefined();

      // Discoverable without reading the blocked issue's own documents — the surface the first
      // two occurrences were reported on and lost.
      const [entry] = await db
        .select({ details: activityLog.details })
        .from(activityLog)
        .where(and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityId, sourceIssueId),
          eq(activityLog.actorId, "stranded_recovery_wake_backstop"),
        ));
      expect(entry?.details).toMatchObject({
        recoveryWorkClass: "planning_only",
        escalatedAfterDocumentWriteRefusal: true,
        documentWriteRefusedRunId: refusedRunId,
      });
    });

    // Guards the SIGN of the check. Without this, a fix that escalated unconditionally would
    // pass the test above while silently moving every stranded recovery wake onto the normal
    // model — the failure in the expensive direction.
    it("wake backstop stays status-only when no document write was refused", async () => {
      const { companyId, coderId, sourceIssueId } = await seedBlockedRecovery();
      await seedNewestIssueRun({
        companyId,
        agentId: coderId,
        issueId: sourceIssueId,
        refusedAt: null,
      });
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });

      const result = await recovery.reconcileStrandedRecoveryWakeBackstop({ companyId });

      expect(result).toMatchObject({ checked: 1, healed: 1 });
      const opts = enqueueWakeup.mock.calls[0]?.[1] as any;
      expect(opts).toMatchObject({
        contextSnapshot: {
          recoveryIntent: "status_only",
          allowDocumentUpdates: false,
          modelProfile: "cheap",
        },
      });
      const [entry] = await db
        .select({ details: activityLog.details })
        .from(activityLog)
        .where(and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityId, sourceIssueId),
          eq(activityLog.actorId, "stranded_recovery_wake_backstop"),
        ));
      expect(entry?.details).toMatchObject({
        recoveryWorkClass: "status_only",
        escalatedAfterDocumentWriteRefusal: false,
        documentWriteRefusedRunId: null,
      });
    });

    // The escalation-time path, which covers the todo/in_progress/in_review statuses the
    // backstop does not select — the statuses the reported BLO-31222 occurrences were in.
    //
    // The seed is the `job_missing` shape this suite already proves escalates to exactly one
    // status-only recovery wake. The stamp is placed on that swept run so the gate is
    // exercised end-to-end through the real sweep and the real projection; in production it
    // arrives on a later status-only recovery run, which the next sweep then reads as
    // `latestRun`. What is asserted here is the wiring — that the wake's work class is derived
    // from the stamp rather than hardcoded.
    it("escalation-time wake escalates to planning_only after a refused document write", async () => {
      const { companyId, coderId, sourceIssueId } = await seedCompany();
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId: coderId,
        invocationSource: "automation",
        status: "failed",
        error: "External lifecycle Job is missing while heartbeat run is still running",
        errorCode: "job_missing",
        resultJson: {
          externalLifecycleRecovery: { adapterInvocationStarted: true },
        },
        contextSnapshot: { issueId: sourceIssueId },
        statusOnlyDocumentWriteRefusedAt: new Date("2026-09-07T16:15:00.000Z"),
        startedAt: new Date("2026-09-07T16:10:00.000Z"),
        finishedAt: new Date("2026-09-07T16:15:00.000Z"),
      });
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });

      const result = await recovery.reconcileStrandedAssignedIssues();

      expect(result).toMatchObject({ escalated: 1 });
      const recoveryWake = enqueueWakeup.mock.calls
        .map((call) => call[1] as any)
        .find((opts) => opts?.reason === "source_scoped_recovery_action");
      expect(recoveryWake).toBeDefined();
      expect(recoveryWake.contextSnapshot).toMatchObject({
        recoveryIntent: "planning_only",
        allowDocumentUpdates: true,
        allowDeliverableWork: false,
      });
      expect(recoveryWake.contextSnapshot.modelProfile).toBeUndefined();
    });

    // Sign guard for the escalation-time path: the same seed without the stamp must stay
    // status-only. This is the pairing that proves the stamp is the variable — the identical
    // sweep, one field different.
    it("escalation-time wake stays status-only when no document write was refused", async () => {
      const { companyId, coderId, sourceIssueId } = await seedCompany();
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId: coderId,
        invocationSource: "automation",
        status: "failed",
        error: "External lifecycle Job is missing while heartbeat run is still running",
        errorCode: "job_missing",
        resultJson: {
          externalLifecycleRecovery: { adapterInvocationStarted: true },
        },
        contextSnapshot: { issueId: sourceIssueId },
        statusOnlyDocumentWriteRefusedAt: null,
        startedAt: new Date("2026-09-07T16:10:00.000Z"),
        finishedAt: new Date("2026-09-07T16:15:00.000Z"),
      });
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });

      const result = await recovery.reconcileStrandedAssignedIssues();

      expect(result).toMatchObject({ escalated: 1 });
      const recoveryWake = enqueueWakeup.mock.calls
        .map((call) => call[1] as any)
        .find((opts) => opts?.reason === "source_scoped_recovery_action");
      expect(recoveryWake).toBeDefined();
      expect(recoveryWake.contextSnapshot).toMatchObject({
        recoveryIntent: "status_only",
        allowDocumentUpdates: false,
        modelProfile: "cheap",
      });
      // And the dispatch row agrees — the same sign guard on the delivery telemetry.
      const [dispatched] = await issueActivityDetails(companyId, sourceIssueId, DISPATCHED);
      expect(dispatched).toMatchObject({
        recoveryWorkClass: "status_only",
        escalatedAfterDocumentWriteRefusal: false,
        documentWriteRefusedRunId: null,
      });
    });

    /**
     * Path B — the `assignee_fallback` branch (`attemptCount > 1`, owner != assignee, no new
     * activity). This is the branch BLO-31836's reopen bar was specifically about: it exists to
     * wake the **source assignee** when the upward owner has gone quiet, and it dispatched them
     * status-only unconditionally. Asserted separately from Path A because the two differ in
     * both the woken agent and the idempotency key, and only this one wakes the assignee.
     */
    it("assignee_fallback wake escalates to planning_only and targets the assignee", async () => {
      const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
      // hasNewActivitySinceLastAttempt must be false: issue activity older than the action's
      // last attempt. Both are pinned so the branch condition does not depend on wall clock.
      await db
        .update(issues)
        .set({ lastActivityAt: new Date("2026-09-07T10:00:00.000Z") })
        .where(eq(issues.id, sourceIssueId));
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId: coderId,
        invocationSource: "automation",
        status: "failed",
        error: "External lifecycle Job is missing while heartbeat run is still running",
        errorCode: "job_missing",
        resultJson: {
          externalLifecycleRecovery: { adapterInvocationStarted: true },
        },
        contextSnapshot: { issueId: sourceIssueId },
        statusOnlyDocumentWriteRefusedAt: new Date("2026-09-07T09:30:00.000Z"),
        startedAt: new Date("2026-09-07T09:00:00.000Z"),
        finishedAt: new Date("2026-09-07T09:30:00.000Z"),
      });
      // Owner is the manager, assignee is the coder -> ownerIsNonAssignee. `attemptCount` above
      // 1 and a `lastAttemptAt` after the issue's activity put the sweep on Path B.
      await db.insert(issueRecoveryActions).values({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        cause: "stranded_assigned_issue",
        status: "active",
        ownerType: "agent",
        ownerAgentId: managerId,
        returnOwnerAgentId: coderId,
        attemptCount: 2,
        lastAttemptAt: new Date("2026-09-07T11:00:00.000Z"),
        fingerprint: `source_scoped_recovery:${companyId}:${sourceIssueId}:stale-fingerprint`,
        evidence: {},
        nextAction: "Wake the owner to re-drive the stranded issue.",
      });
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });

      await recovery.reconcileStrandedAssignedIssues();

      const fallback = enqueueWakeup.mock.calls
        .find(([, opts]) => typeof (opts as any)?.idempotencyKey === "string"
          && (opts as any).idempotencyKey.endsWith(":assignee_fallback"));
      expect(fallback).toBeDefined();
      // The assignee, not the owner -- that is what makes this branch the one the reopen bar named.
      expect(fallback![0]).toBe(coderId);
      expect((fallback![1] as any).contextSnapshot).toMatchObject({
        suppressedNonAssigneeWake: true,
        recoveryIntent: "planning_only",
        allowDocumentUpdates: true,
      });
      expect((fallback![1] as any).contextSnapshot.modelProfile).toBeUndefined();
    });

    /**
     * Sign guard for Path B, paired with the case above: the identical seed minus the
     * refusal stamp must stay status-only. Without it a Path B gate wired to escalate
     * unconditionally would pass the positive case, which is the failure in the expensive
     * direction — every assignee_fallback wake onto the normal model.
     */
    it("assignee_fallback wake stays status-only when no document write was refused", async () => {
      const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
      await db
        .update(issues)
        .set({ lastActivityAt: new Date("2026-09-07T10:00:00.000Z") })
        .where(eq(issues.id, sourceIssueId));
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId: coderId,
        invocationSource: "automation",
        status: "failed",
        error: "External lifecycle Job is missing while heartbeat run is still running",
        errorCode: "job_missing",
        resultJson: {
          externalLifecycleRecovery: { adapterInvocationStarted: true },
        },
        contextSnapshot: { issueId: sourceIssueId },
        statusOnlyDocumentWriteRefusedAt: null,
        startedAt: new Date("2026-09-07T09:00:00.000Z"),
        finishedAt: new Date("2026-09-07T09:30:00.000Z"),
      });
      await db.insert(issueRecoveryActions).values({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        cause: "stranded_assigned_issue",
        status: "active",
        ownerType: "agent",
        ownerAgentId: managerId,
        returnOwnerAgentId: coderId,
        attemptCount: 2,
        lastAttemptAt: new Date("2026-09-07T11:00:00.000Z"),
        fingerprint: `source_scoped_recovery:${companyId}:${sourceIssueId}:stale-fingerprint`,
        evidence: {},
        nextAction: "Wake the owner to re-drive the stranded issue.",
      });
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });

      await recovery.reconcileStrandedAssignedIssues();

      const fallback = enqueueWakeup.mock.calls
        .find(([, opts]) => typeof (opts as any)?.idempotencyKey === "string"
          && (opts as any).idempotencyKey.endsWith(":assignee_fallback"));
      expect(fallback).toBeDefined();
      expect(fallback![0]).toBe(coderId);
      expect((fallback![1] as any).contextSnapshot).toMatchObject({
        suppressedNonAssigneeWake: true,
        recoveryIntent: "status_only",
        allowDocumentUpdates: false,
        modelProfile: "cheap",
      });
    });

    /**
     * BLO-32566 (review): the escalation activity row is written inside a transaction that
     * commits BEFORE the wake is enqueued, so the only thing it can honestly record is the
     * gate's INPUT — the issue's newest run was refused a document write. Whether a
     * planning-capable wake actually went out because of it is written by
     * `enqueueSourceScopedStrandedRecoveryWake` on a separate row, after `enqueueWakeup`
     * returned a queued run. Both rows are read from the same locked newest-run read, which
     * this asserts by checking they name the same refused run; `input.latestRun` (the sweep's
     * classification run, nulled or scope-narrowed on four caller paths) has no path to
     * either.
     */
    it("records the refusal on the escalation row and the delivered work class on the dispatch row", async () => {
      const { companyId, coderId, sourceIssueId } = await seedCompany();
      const refusedRunId = await seedStrandedJobMissingRun({
        companyId,
        agentId: coderId,
        issueId: sourceIssueId,
        refusedAt: new Date("2026-09-07T16:15:00.000Z"),
      });
      const wakeRunId = randomUUID();
      const enqueueWakeup = vi.fn(async () => ({ id: wakeRunId }));
      const recovery = recoveryService(db, { enqueueWakeup });

      await recovery.reconcileStrandedAssignedIssues();

      const [escalation] = await issueActivityDetails(companyId, sourceIssueId, ESCALATED);
      expect(escalation).toMatchObject({ documentWriteRefusedRunId: refusedRunId });
      // The delivery claim is NOT here: this row committed before the enqueue ran.
      expect(escalation).not.toHaveProperty("recoveryWorkClass");
      expect(escalation).not.toHaveProperty("escalatedAfterDocumentWriteRefusal");

      const dispatched = await issueActivityDetails(companyId, sourceIssueId, DISPATCHED);
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]).toMatchObject({
        wakeupRunId: wakeRunId,
        recoveryWorkClass: "planning_only",
        escalatedAfterDocumentWriteRefusal: true,
        documentWriteRefusedRunId: refusedRunId,
      });
    });

    /**
     * BLO-32566 (review): `enqueueWakeup` returns null on its non-delivery paths (capacity
     * deferral, pause hold, cooldown, …) and the attempt is refunded. No wake reached anyone,
     * so nothing may claim a planning-capable wake went out. The transaction-time claim this
     * replaces did exactly that — it could not see the enqueue's result because it committed
     * before the enqueue ran.
     */
    it("records no delivered escalation when the wake is not delivered", async () => {
      const { companyId, coderId, sourceIssueId } = await seedCompany();
      const refusedRunId = await seedStrandedJobMissingRun({
        companyId,
        agentId: coderId,
        issueId: sourceIssueId,
        refusedAt: new Date("2026-09-07T16:15:00.000Z"),
      });
      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });

      const result = await recovery.reconcileStrandedAssignedIssues();

      expect(result).toMatchObject({ escalated: 1 });
      // The wake WAS attempted, at the escalated class — it just was not delivered.
      const recoveryWake = enqueueWakeup.mock.calls
        .map((call) => call[1] as any)
        .find((opts) => opts?.reason === "source_scoped_recovery_action");
      expect(recoveryWake?.contextSnapshot).toMatchObject({ recoveryIntent: "planning_only" });
      const [escalation] = await issueActivityDetails(companyId, sourceIssueId, ESCALATED);
      expect(escalation).toMatchObject({ documentWriteRefusedRunId: refusedRunId });
      expect(escalation).not.toHaveProperty("recoveryWorkClass");
      expect(await issueActivityDetails(companyId, sourceIssueId, DISPATCHED)).toHaveLength(0);
    });

    /**
     * PEN-3983: `enqueueWakeup` returning null is NOT proof that no run was queued, and the
     * refund must not treat it as such. The provider-capacity gate POSTPONES a wake rather
     * than declining it — it commits a durable `scheduled_retry` run and then returns null
     * (`heartbeat.ts`, BLO-31344). That run is later promoted, dispatched through the
     * recovery lane, and executed.
     *
     * Before this fix the refund fired anyway, so the action dropped back to
     * `attemptCount: 0` while its wake was still on its way. That reading is what the
     * horizon then retired as wake-exhausted and labelled `never_delivered`. Measured on
     * the live fleet 2026-10-12: of the 100 most recent recovery actions, 49 sat at
     * `attemptCount: 0` and all 49 carried `nonDeliverySweepCount >= 1` — every zero in
     * the population was minted by this refund. On the four actions PEN-3983 was filed
     * from, three of the parked wakes later ran and SUCCEEDED, 2.3-2.7h after their
     * actions had already been retired for never being woken.
     *
     * The mock reproduces the gate exactly: commit a `scheduled_retry` run carrying the
     * wake's own `contextSnapshot` (which is where `recoveryActionId` lives), then return
     * null.
     */
    it("keeps the attempt spent when the capacity gate parked a run and returned null", async () => {
      const { companyId, coderId, sourceIssueId } = await seedCompany();
      await seedStrandedJobMissingRun({
        companyId,
        agentId: coderId,
        issueId: sourceIssueId,
        refusedAt: null,
      });
      const parkedRunIds: string[] = [];
      const enqueueWakeup = vi.fn(async (agentId: string, opts: any) => {
        const snapshot = opts?.contextSnapshot ?? {};
        if (snapshot.source === "issue_recovery_action") {
          const runId = randomUUID();
          parkedRunIds.push(runId);
          await db.insert(heartbeatRuns).values({
            id: runId,
            companyId,
            agentId,
            invocationSource: "assignment",
            status: "scheduled_retry",
            scheduledRetryAt: new Date("2026-09-07T18:00:00.000Z"),
            scheduledRetryReason: "ccrotate_capacity",
            errorCode: "rate_limit_exhausted",
            contextSnapshot: snapshot,
          });
        }
        return null;
      });
      const recovery = recoveryService(db, { enqueueWakeup });

      await recovery.reconcileStrandedAssignedIssues();

      // The gate really did commit a run — without this the assertion below would pass for
      // the wrong reason, on a sweep that never reached the recovery wake at all.
      expect(parkedRunIds).toHaveLength(1);
      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      expect(action).toMatchObject({ attemptCount: 1, nonDeliverySweepCount: 0 });
    });

    /**
     * PEN-4024 (Ally review of #2588). The probe is scoped to the agent being woken, and this
     * is the kill for that predicate: drop `eq(heartbeatRuns.agentId, agentId)` from
     * `hasPendingWakeRunForRecoveryAction` and this test fails while the rest of the file
     * still passes.
     *
     * Unscoped, the probe answers "is a wake for this action pending ANYWHERE" rather than
     * "is THIS wake still on its way". The two come apart wherever the agent being woken is
     * not the one the previous attempt woke — `assignee_fallback` wakes the assignee while the
     * owner holds the park, and an owner change restarts `attemptCount` while the previous
     * owner's pending run outlives the restart. In both the attempt stays charged for a wake
     * that reached nobody.
     *
     * The fixture is that shape reduced to its mechanism: a pending `scheduled_retry` run
     * carrying THIS action's `recoveryActionId`, owned by an agent other than the one this
     * enqueue is waking, while the enqueue itself delivers nothing (a pause hold, a cooldown,
     * heartbeat disabled). The foreign agent is derived from the agent actually passed in
     * rather than hardcoded, so the test keeps testing the predicate rather than today's
     * owner-routing choice.
     */
    it("refunds when the only pending wake for the action belongs to a different agent", async () => {
      const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
      await seedStrandedJobMissingRun({
        companyId,
        agentId: coderId,
        issueId: sourceIssueId,
        refusedAt: null,
      });
      const parked: { runId: string; wokenAgentId: string; foreignAgentId: string }[] = [];
      const enqueueWakeup = vi.fn(async (agentId: string, opts: any) => {
        const snapshot = opts?.contextSnapshot ?? {};
        if (snapshot.source === "issue_recovery_action") {
          // Whichever agent recovery routed to, park under the OTHER one.
          const foreignAgentId = agentId === managerId ? coderId : managerId;
          const runId = randomUUID();
          parked.push({ runId, wokenAgentId: agentId, foreignAgentId });
          await db.insert(heartbeatRuns).values({
            id: runId,
            companyId,
            agentId: foreignAgentId,
            invocationSource: "assignment",
            status: "scheduled_retry",
            scheduledRetryAt: new Date("2026-09-07T18:00:00.000Z"),
            scheduledRetryReason: "ccrotate_capacity",
            errorCode: "rate_limit_exhausted",
            contextSnapshot: snapshot,
          });
        }
        return null;
      });
      const recovery = recoveryService(db, { enqueueWakeup });

      await recovery.reconcileStrandedAssignedIssues();

      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      // Positive control on the fixture: a row an UNSCOPED probe would have matched really was
      // committed — right action id, pending status — and it belongs to a different agent.
      // Without this the refund assertion below could pass because no row existed at all,
      // which would prove nothing about the agent predicate.
      expect(parked).toHaveLength(1);
      expect(parked[0]!.foreignAgentId).not.toBe(parked[0]!.wokenAgentId);
      const [parkedRun] = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, parked[0]!.runId));
      expect(parkedRun).toMatchObject({
        agentId: parked[0]!.foreignAgentId,
        status: "scheduled_retry",
      });
      expect((parkedRun!.contextSnapshot as any).recoveryActionId).toBe(action.id);

      // The agent actually being woken got nothing, so the attempt comes back.
      expect(action.attemptCount).toBe(0);
      expect(action.nonDeliverySweepCount).toBeGreaterThanOrEqual(1);
    });

    /**
     * PEN-4024 (Ally review of #2588). Two attempts, ONE parked run — the case #2588's own
     * test never reached, because its mock commits a fresh pending row on every call.
     *
     * In production the second wake does not commit a second row: `persistProviderCapacityRetry`
     * coalesces a later same-task wake into the existing `scheduled_retry` row via
     * `coalescePendingTaskScopeWake` and still returns `{coalesced: true, deferred: true}`, so
     * `enqueueWakeup` returns null again against a park that already exists. The mock
     * reproduces exactly that — park once, return null every time — which is what makes this a
     * different assertion rather than a rerun of the test above.
     *
     * The behaviour pinned here is that BOTH attempts stay spent against that single parked
     * run. That is deliberate, and this test exists so the next reader does not have to infer
     * it from the absence of a test:
     *
     *   - Refunding the second attempt would be the PEN-3983 defect again. The wake IS still
     *     on its way, and the coalesce merged this attempt's intent into it rather than
     *     discarding it, so "never delivered" is exactly as false the second time as the first.
     *   - The cost is bounded and legible. Worst case the whole budget is spent against one
     *     park, so the action retires `retiringBound: "attempt_budget"` rather than
     *     `"timeout_horizon"` — a distinguishable label, not a silent loss. Note that
     *     `attempt_budget` is written by `retireAndReleaseWakeAttempt` at the exhaustion gate,
     *     which consults no pending-wake evidence, so it does NOT take PEN-4006's horizon
     *     deferral (that lives in `escalateExpiredWakeHorizons`, which only ever selects
     *     `status = 'active'` rows and so cannot see a row this gate already escalated).
     *
     * It is also not every sweep. `shouldReuseStrandedRecoveryAction` returns
     * `unchangedWithoutWakeBudget` for an unchanged action whose routed owner is unchanged, and
     * the caller bails before reserving anything — so a repeat only reaches the refund site
     * when the fingerprint, the owner, or the status changed. A fresh `latestRun` id per call
     * moves the fingerprint, which is how the file's existing multi-attempt tests drive this
     * and why the attempts here land rather than being reused away.
     */
    it("keeps both attempts when two attempts coalesce into one parked run", async () => {
      const { companyId, coderId, sourceIssue, sourceIssueId } = await seedCompany();
      const parkedRunIds: string[] = [];
      const wokenAgentIds: string[] = [];
      const enqueueWakeup = vi.fn(async (agentId: string, opts: any) => {
        const snapshot = opts?.contextSnapshot ?? {};
        if (snapshot.source === "issue_recovery_action") {
          wokenAgentIds.push(agentId);
          // Park on the FIRST recovery wake only. Every later one coalesces into that row and
          // returns null without committing anything — the real gate's behaviour.
          if (parkedRunIds.length === 0) {
            const runId = randomUUID();
            parkedRunIds.push(runId);
            await db.insert(heartbeatRuns).values({
              id: runId,
              companyId,
              agentId,
              invocationSource: "assignment",
              status: "scheduled_retry",
              scheduledRetryAt: new Date("2026-09-07T18:00:00.000Z"),
              scheduledRetryReason: "ccrotate_capacity",
              errorCode: "rate_limit_exhausted",
              contextSnapshot: snapshot,
            });
          }
        }
        return null;
      });
      const recovery = recoveryService(db, { enqueueWakeup });
      const baseRun = {
        agentId: coderId,
        status: "failed",
        error: "agent is not invokable",
        errorCode: "agent_not_invokable",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        resultJson: null,
        usageJson: null,
        createdAt: new Date(),
      } as const;

      for (let attempt = 0; attempt < 2; attempt += 1) {
        await recovery.escalateStrandedAssignedIssue({
          issue: sourceIssue,
          previousStatus: "in_progress",
          latestRun: { ...baseRun, id: randomUUID() },
          comment: "Automatic continuation recovery failed.",
        });
      }

      // Two attempts really did reach the enqueue, against exactly one committed run. Both
      // halves matter: a second parked row would make this the one-park-per-attempt case the
      // test above already covers, and a second attempt that never reached the enqueue would
      // make the `attemptCount` assertion vacuous.
      expect(parkedRunIds).toHaveLength(1);
      expect(wokenAgentIds).toHaveLength(2);
      // Same agent both times, which is why the agent-scoped probe still sees the park. The
      // scoping added for PEN-4024 narrows the probe without blinding it here, because
      // `enqueueWakeup` coalesces on `(companyId, agentId, taskKey)`.
      expect(new Set(wokenAgentIds).size).toBe(1);
      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      expect(action).toMatchObject({ attemptCount: 2, nonDeliverySweepCount: 0 });
      const [parkedRun] = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, parkedRunIds[0]!));
      expect((parkedRun!.contextSnapshot as any).recoveryActionId).toBe(action.id);
    });

    /**
     * PEN-3983 control. The refund still has to fire on the paths that genuinely queue
     * nothing — a pause hold, a cooldown, wake-on-demand disabled. Without this the fix
     * above could be "never refund", which would restore the unbounded budget BLO-18996
     * and BLO-19124 closed. Same sweep, same null return, no committed run.
     */
    it("still refunds the attempt when the null return queued nothing", async () => {
      const { companyId, coderId, sourceIssueId } = await seedCompany();
      await seedStrandedJobMissingRun({
        companyId,
        agentId: coderId,
        issueId: sourceIssueId,
        refusedAt: null,
      });
      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });

      await recovery.reconcileStrandedAssignedIssues();

      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      expect(action.attemptCount).toBe(0);
      expect(action.nonDeliverySweepCount).toBeGreaterThanOrEqual(1);
    });

    /**
     * BLO-32566 (review): the exhaustion gate inside `enqueueSourceScopedStrandedRecoveryWake`
     * refuses to enqueue once the action's wake budget is spent, so a refused newest run on an
     * exhausted action must produce no delivered-escalation telemetry. The transaction-time
     * derivation this replaces predicted delivery from owner + cause alone, did not know the
     * exhaustion gate existed, and claimed `planning_only` for wakes the gate then refused to
     * send. Drives the real escalation helper past the budget against one owner, as the
     * BLO-18996 exhaustion tests do, and asserts delivered claims == delivered wakes.
     */
    it("records no delivered escalation once the wake budget is exhausted", async () => {
      const { companyId, coderId, sourceIssue, sourceIssueId } = await seedCompany();
      const refusedRunId = await seedNewestIssueRun({
        companyId,
        agentId: coderId,
        issueId: sourceIssueId,
        refusedAt: new Date("2026-09-07T16:15:00.000Z"),
      });
      // The mock queues no run row, so the refused run stays the issue's newest throughout:
      // every sweep below sees the stamp and would escalate if it dispatched at all.
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });
      const baseRun = {
        agentId: coderId,
        status: "failed",
        error: "agent is not invokable",
        errorCode: "agent_not_invokable",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        resultJson: null,
        usageJson: null,
        createdAt: new Date(),
      } as const;

      for (let attempt = 0; attempt < defaultRecoveryActionMaxAttempts + 2; attempt += 1) {
        await recovery.escalateStrandedAssignedIssue({
          issue: sourceIssue,
          previousStatus: "in_progress",
          latestRun: { ...baseRun, id: randomUUID() },
          comment: "Automatic continuation recovery failed.",
        });
      }

      const deliveredWakes = enqueueWakeup.mock.calls
        .filter(([, opts]) => (opts as any)?.reason === "source_scoped_recovery_action");
      expect(deliveredWakes).toHaveLength(defaultRecoveryActionMaxAttempts);
      // One dispatch row per delivered wake, each escalated — and not one more.
      const dispatched = await issueActivityDetails(companyId, sourceIssueId, DISPATCHED);
      expect(dispatched).toHaveLength(defaultRecoveryActionMaxAttempts);
      for (const row of dispatched) {
        expect(row).toMatchObject({
          recoveryWorkClass: "planning_only",
          escalatedAfterDocumentWriteRefusal: true,
          documentWriteRefusedRunId: refusedRunId,
        });
      }
      // The exhausted sweeps still recorded the refusal — the fact stays queryable — but
      // carry no delivery claim.
      const exhausted = (await issueActivityDetails(companyId, sourceIssueId))
        .filter((row) => row.recoveryWakeBudgetExhausted === true);
      expect(exhausted.length).toBeGreaterThan(0);
      for (const row of exhausted) {
        expect(row).toMatchObject({ documentWriteRefusedRunId: refusedRunId });
        expect(row).not.toHaveProperty("recoveryWorkClass");
        expect(row).not.toHaveProperty("escalatedAfterDocumentWriteRefusal");
      }
    });

    /**
     * BLO-32566 (review): `workspace_validation_failed` and `configuration_incomplete`
     * dispatch no stranded wake at all, so a refused document write on those causes is a
     * refusal that was RECORDED, not an escalation that was DELIVERED. The escalation row
     * keeps the raw fact — still queryable — and no dispatch row exists to claim a work class
     * for it.
     */
    it("does not report an escalation after refusal when the cause dispatches no wake", async () => {
      const { companyId, coderId, sourceIssue, sourceIssueId } = await seedCompany();
      const refusedRunId = await seedNewestIssueRun({
        companyId,
        agentId: coderId,
        issueId: sourceIssueId,
        refusedAt: new Date("2026-09-07T16:15:00.000Z"),
      });
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const recovery = recoveryService(db, { enqueueWakeup });

      await recovery.escalateStrandedAssignedIssue({
        issue: sourceIssue,
        previousStatus: "in_progress",
        latestRun: {
          id: randomUUID(),
          agentId: coderId,
          status: "failed",
          error: "workspace branch mismatch",
          errorCode: "workspace_validation_failed",
          contextSnapshot: {},
          livenessState: "failed",
          resultJson: {},
        } as any,
        comment: "Workspace failed validation.",
        recoveryCause: "workspace_validation_failed",
      });

      const [escalation] = await issueActivityDetails(
        companyId,
        sourceIssueId,
        "recovery.reconcile_workspace_validation_failed",
      );
      // The refusal itself stays on the row; only the "was escalated" claim is absent.
      expect(escalation).toMatchObject({ documentWriteRefusedRunId: refusedRunId });
      expect(escalation).not.toHaveProperty("recoveryWorkClass");
      expect(escalation).not.toHaveProperty("escalatedAfterDocumentWriteRefusal");
      expect(await issueActivityDetails(companyId, sourceIssueId, DISPATCHED)).toHaveLength(0);
      expect(
        enqueueWakeup.mock.calls.some(([, opts]) => (opts as any)?.reason === "source_scoped_recovery_action"),
      ).toBe(false);
    });
  });

  describe("recovery sweep status coverage", () => {
    /**
     * The invariant, not the instance. Every non-terminal status must be selectable by some
     * sweep; otherwise an active recovery action on it is a zombie no reconciler can service.
     * Adding a status to `ISSUE_STATUSES` without routing it fails here rather than silently
     * reopening BLO-16074 gap 3.
     */
    it("covers every non-terminal issue status across the union of sweep filters", () => {
      const terminal: readonly IssueStatus[] = ["done", "cancelled"];
      const nonTerminal = ISSUE_STATUSES.filter((status) => !terminal.includes(status));
      const covered = new Set<IssueStatus>(RECOVERY_SWEEP_COVERED_ISSUE_STATUSES);

      const uncovered = nonTerminal.filter((status) => !covered.has(status));
      expect(uncovered).toEqual([]);

      // ...and each is claimed by exactly one sweep, so a status cannot be both woken and
      // folded by two passes racing each other.
      for (const status of nonTerminal) {
        const claimants = [
          STRANDED_ASSIGNED_ISSUE_STATUSES,
          STRANDED_RECOVERY_WAKE_BACKSTOP_ISSUE_STATUSES,
        ].filter((filter) => (filter as readonly IssueStatus[]).includes(status));
        expect(claimants).toHaveLength(1);
      }

      // Fold-only statuses must be a subset of what the backstop actually selects, or the
      // fold branch is unreachable.
      for (const status of STRANDED_RECOVERY_WAKE_BACKSTOP_FOLD_ONLY_STATUSES) {
        expect(STRANDED_RECOVERY_WAKE_BACKSTOP_ISSUE_STATUSES as readonly IssueStatus[])
          .toContain(status);
      }
    });
  });

  describe("reconcileStrandedRecoveryHandBacks (BLO-19123 drain)", () => {
    const NOW = new Date("2026-08-29T18:00:00.000Z");

    /**
     * Builds the exact production shape the drain exists for: a row re-homed onto the
     * manager, correctly `blocked` behind a real unresolved blocker, with the IC that was
     * doing the work recorded as `returnOwnerAgentId`.
     */
    async function seedMisownedBlockedRow(overrides?: {
      targetDate?: string | null;
      assigneeUserId?: string | null;
      returnOwnerStatus?: string;
      withRunEvidence?: boolean;
      priorHandBacks?: number;
      kind?: string;
      cause?: string;
      actionCreatedAt?: Date;
      holdsJob?: boolean;
    }) {
      const seeded = await seedCompany();
      const { companyId, managerId, coderId, sourceIssueId, prefix } = seeded;

      await db
        .update(issues)
        .set({
          status: "blocked",
          assigneeAgentId: managerId,
          ...(overrides?.assigneeUserId ? { assigneeUserId: overrides.assigneeUserId } : {}),
          ...(overrides?.targetDate !== undefined ? { targetDate: overrides.targetDate } : {}),
        })
        .where(eq(issues.id, sourceIssueId));

      // A real first-class blocker, so the row's `blocked` status is truthful and the
      // drain's truthfulness precondition is satisfied.
      const blockerIssueId = randomUUID();
      await db.insert(issues).values({
        id: blockerIssueId,
        companyId,
        title: "Upstream blocker",
        status: "in_progress",
        priority: "medium",
        issueNumber: 2,
        identifier: `${prefix}-2`,
      });
      await db.insert(issueRelations).values({
        companyId,
        issueId: blockerIssueId,
        relatedIssueId: sourceIssueId,
        type: "blocks",
      });

      if (overrides?.returnOwnerStatus) {
        await db
          .update(agents)
          .set({ status: overrides.returnOwnerStatus })
          .where(eq(agents.id, coderId));
      }

      if (overrides?.withRunEvidence !== false) {
        await db.insert(heartbeatRuns).values({
          id: randomUUID(),
          companyId,
          agentId: coderId,
          invocationSource: "manual",
          status: "succeeded",
          livenessState: "completed",
          startedAt: new Date(NOW.getTime() - 60 * 60 * 1000),
          finishedAt: new Date(NOW.getTime() - 30 * 60 * 1000),
          lastUsefulActionAt: new Date(NOW.getTime() - 31 * 60 * 1000),
        });
      }

      // Spent-budget rows are prior *resolved* actions on the same source issue. The active
      // action is inserted after them so the partial unique index stays satisfied.
      for (let i = 0; i < (overrides?.priorHandBacks ?? 0); i += 1) {
        await db.insert(issueRecoveryActions).values({
          companyId,
          sourceIssueId,
          kind: "stranded_assigned_issue",
          cause: "stranded_assigned_issue",
          status: "resolved",
          outcome: "handed_back",
          ownerType: "agent",
          ownerAgentId: managerId,
          returnOwnerAgentId: coderId,
          fingerprint: `source_scoped_recovery:${companyId}:${sourceIssueId}:prior-${i}`,
          evidence: {},
          nextAction: "wake_owner",
          resolvedAt: new Date(NOW.getTime() - (i + 2) * 24 * 60 * 60 * 1000),
        });
      }

      const [action] = await db
        .insert(issueRecoveryActions)
        .values({
          companyId,
          sourceIssueId,
          // The values the production path actually writes: `strandedRecoveryActionKind`
          // returns the canonical `stranded_assigned_issue` kind (`source_scoped_recovery`
          // is the fingerprint prefix, not a kind — it is not in ISSUE_RECOVERY_ACTION_KINDS),
          // and the cause is the default bucket a dependency-blocked strand falls into.
          // The drain filters on both, so seeding anything else would not exercise it.
          kind: overrides?.kind ?? "stranded_assigned_issue",
          cause: overrides?.cause ?? "stranded_assigned_issue",
          status: "active",
          ownerType: "agent",
          ownerAgentId: managerId,
          previousOwnerAgentId: coderId,
          returnOwnerAgentId: coderId,
          fingerprint: `source_scoped_recovery:${companyId}:${sourceIssueId}:drain`,
          evidence: overrides?.holdsJob ? { jobHolderAgentIds: [coderId] } : {},
          nextAction: "wake_owner",
          // Backdated past the run-evidence window, which is what the real population
          // looks like — the drain exists for rows that have been mis-owned for weeks.
          // It also has to be set explicitly: the column defaults to the DATABASE clock,
          // which is real wall time and therefore ahead of the injected `NOW`, so a
          // defaulted row would sit in the future relative to every seeded run.
          createdAt: overrides?.actionCreatedAt ?? new Date(NOW.getTime() - 10 * 24 * 60 * 60 * 1000),
        })
        .returning();

      return { ...seeded, blockerIssueId, action: action! };
    }

    it("returns ownership to the return owner while the issue stays blocked", async () => {
      const { companyId, coderId, sourceIssueId } = await seedMisownedBlockedRow();
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

      const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });

      expect(result).toMatchObject({ checked: 1, handedBack: 1, failed: 0, claimLost: 0 });
      expect(result.residual).toEqual([]);

      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      // Ownership moved; status did NOT. Falsifying `blocked` is the failure this whole
      // design exists to avoid, so both halves are asserted together.
      expect(issue!.assigneeAgentId).toBe(coderId);
      expect(issue!.status).toBe("blocked");

      const [resolved] = await db
        .select()
        .from(issueRecoveryActions)
        .where(and(
          eq(issueRecoveryActions.sourceIssueId, sourceIssueId),
          eq(issueRecoveryActions.status, "resolved"),
        ));
      expect(resolved).toMatchObject({ status: "resolved", outcome: "handed_back" });
    });

    it("does not hand back to a return owner whose k8s Job may still exist", async () => {
      const { companyId, managerId, sourceIssueId } = await seedMisownedBlockedRow({ holdsJob: true });
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

      const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });

      expect(result).toMatchObject({ checked: 1, handedBack: 0, jobMayExistSkipped: 1 });
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(issue!.assigneeAgentId).toBe(managerId);
    });

    // Ally review on #1549: the candidate query previously filtered only on
    // "active action + non-null returnOwnerAgentId + blocked + mis-owned", which also
    // matches recovery shapes this drain's guards were never designed for. Both
    // non-target shapes below are otherwise byte-identical to a drainable row, so a
    // regression that drops either predicate fails here rather than in production
    // against ~360 live rows.
    it("leaves a provider_quota action untouched even though its row is blocked and mis-owned", async () => {
      const { companyId, managerId, sourceIssueId } = await seedMisownedBlockedRow({
        cause: "provider_quota",
      });
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

      const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });

      expect(result).toMatchObject({ checked: 0, handedBack: 0 });
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(issue!.assigneeAgentId).toBe(managerId);
      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      expect(action).toMatchObject({ status: "active", outcome: null });
    });

    it("leaves a pr_review_non_convergence action untouched", async () => {
      const { companyId, managerId, sourceIssueId } = await seedMisownedBlockedRow({
        kind: "pr_review_non_convergence",
        cause: "self_review_pr_non_convergence",
      });
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

      const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });

      expect(result).toMatchObject({ checked: 0, handedBack: 0 });
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(issue!.assigneeAgentId).toBe(managerId);
      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      expect(action).toMatchObject({ status: "active", outcome: null });
    });

    // Ally review on #1549: the run-evidence guard is anchored to the candidate action,
    // not to a flat window, so an owner that has not completed anything since the strand
    // it caused cannot take the row back yet.
    it("skips when the return owner's only positive run predates the strand", async () => {
      // The action is RECENT, so the anchored floor is its `createdAt` rather than the
      // 7-day window. The seeded run then sits comfortably inside the window but before
      // the strand — so a skip here can only be the anchor, not the window.
      const strandedAt = new Date(NOW.getTime() - 2 * 60 * 60 * 1000);
      const { companyId, coderId, sourceIssueId } = await seedMisownedBlockedRow({
        withRunEvidence: false,
        actionCreatedAt: strandedAt,
      });
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId: coderId,
        invocationSource: "manual",
        status: "succeeded",
        livenessState: "completed",
        startedAt: new Date(strandedAt.getTime() - 2 * 60 * 60 * 1000),
        finishedAt: new Date(strandedAt.getTime() - 60 * 60 * 1000),
        lastUsefulActionAt: new Date(strandedAt.getTime() - 60 * 60 * 1000),
      });
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

      const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });

      expect(result).toMatchObject({ checked: 1, handedBack: 0, noRunEvidenceSkipped: 1 });
      expect(result.residual).toContainEqual(
        expect.objectContaining({ issueId: sourceIssueId, reason: "no_positive_run_evidence" }),
      );
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(issue!.assigneeAgentId).not.toBe(coderId);
    });

    // PEN-6735: `classifyRunLiveness` returns `completed` from its
    // `issueStatus === "done" || issueStatus === "cancelled"` branch, which short-circuits
    // ABOVE the first consultation of `concreteEvidence`. So a succeeded run that merely
    // woke onto an already-terminal row is classified `completed` whether or not it did
    // anything, and the classification writes a null `lastUsefulActionAt` alongside it.
    // The recency `coalesce` then falls through to `finishedAt`, so before the fix this
    // no-op satisfied the gate and the strand was handed back to an owner that had not
    // recovered. The terminal row is a DIFFERENT row from the one being handed back — the
    // predicate is agent-scoped by design — so "a done row has nothing to recover" does
    // not reach this.
    it("skips when the return owner's only positive run is a no-op classified `completed` on a terminal row", async () => {
      const { companyId, coderId, sourceIssueId } = await seedMisownedBlockedRow({
        withRunEvidence: false,
      });
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId: coderId,
        invocationSource: "manual",
        status: "succeeded",
        livenessState: "completed",
        startedAt: new Date(NOW.getTime() - 60 * 60 * 1000),
        finishedAt: new Date(NOW.getTime() - 30 * 60 * 1000),
        lastOutputAt: new Date(NOW.getTime() - 30 * 60 * 1000),
        // What `classifyAndPersistRunLiveness` writes in the SAME `UPDATE` as
        // `livenessState` when `concreteEvidence` is false, whatever the terminal state
        // (PEN-4035). Recent `finishedAt` and `lastOutputAt` are the point: the run is
        // inside the window on every clock the recency check can reach, and is still
        // not evidence of work.
        lastUsefulActionAt: null,
      });
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

      const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });

      expect(result).toMatchObject({ checked: 1, handedBack: 0, noRunEvidenceSkipped: 1 });
      expect(result.residual).toContainEqual(
        expect.objectContaining({ issueId: sourceIssueId, reason: "no_positive_run_evidence" }),
      );
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(issue!.assigneeAgentId).not.toBe(coderId);
    });

    // The must-pass arm of the same change, and the reason the PEN-6735 conjunct sits
    // INSIDE the `completed` arm rather than beside it. `advanced` is reachable from
    // `if (concreteEvidence)` and from `if (planExempt && usefulOutput)`; neither is the
    // no-op class, since the second still requires non-empty useful output. The case
    // seeded below IS that second arm: `withRunEvidence: false` plus `advanced` is the
    // plan-exempt shape, so this test was already exercising it. And the recency
    // `coalesce` is what keeps this arm honest for adapters (`opencode_k8s`) that never
    // stamp `lastUsefulActionAt` during the run. A regression that hoists the conjunct up
    // to the whole predicate would silently exclude every agent on those adapters, and
    // fails here rather than in production.
    it("still accepts an `advanced` run whose `lastUsefulActionAt` was never stamped", async () => {
      const { companyId, coderId, sourceIssueId } = await seedMisownedBlockedRow({
        withRunEvidence: false,
      });
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId: coderId,
        invocationSource: "manual",
        status: "succeeded",
        livenessState: "advanced",
        startedAt: new Date(NOW.getTime() - 60 * 60 * 1000),
        finishedAt: new Date(NOW.getTime() - 30 * 60 * 1000),
        lastOutputAt: new Date(NOW.getTime() - 30 * 60 * 1000),
        lastUsefulActionAt: null,
      });
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

      const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });

      expect(result).toMatchObject({ checked: 1, handedBack: 1, failed: 0 });
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(issue!.assigneeAgentId).toBe(coderId);
    });

    it("enqueues no wake, leaving the blockers-resolved sweep to wake the new owner", async () => {
      const { companyId } = await seedMisownedBlockedRow();
      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup } as any);

      await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });

      // Waking here would re-drive an issue that is still legitimately blocked — the churn
      // the ownership-only path was chosen to avoid.
      expect(enqueueWakeup).not.toHaveBeenCalled();
      const wakes = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.companyId, companyId));
      expect(wakes).toEqual([]);
    });

    it("refuses a third auto-return once the per-issue hand-back budget is spent", async () => {
      const { companyId, managerId, sourceIssueId } = await seedMisownedBlockedRow({ priorHandBacks: 2 });
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

      const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });

      expect(result).toMatchObject({ checked: 1, handedBack: 0, budgetExhaustedSkipped: 1 });
      expect(result.residual).toEqual([
        expect.objectContaining({ issueId: sourceIssueId, reason: "hand_back_budget_exhausted" }),
      ]);
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(issue!.assigneeAgentId).toBe(managerId);
    });

    it("skips a terminated return owner and names the failing reason", async () => {
      const { companyId, managerId, coderId, sourceIssueId } = await seedMisownedBlockedRow({
        returnOwnerStatus: "terminated",
      });
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

      const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });

      expect(result).toMatchObject({ checked: 1, handedBack: 0, returnOwnerIneligibleSkipped: 1 });
      expect(result.residual).toEqual([
        expect.objectContaining({
          issueId: sourceIssueId,
          returnOwnerAgentId: coderId,
          reason: "return_owner_ineligible",
          detail: "terminated",
        }),
      ]);
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(issue!.assigneeAgentId).toBe(managerId);
    });

    it("requires positive run evidence, not mere liveness, before handing back", async () => {
      const { companyId, coderId, managerId, sourceIssueId } = await seedMisownedBlockedRow({
        withRunEvidence: false,
      });
      // Alive and heartbeating, and its last run even "succeeded" — but the classifier says
      // the run accomplished nothing. That is exactly the case `lastHeartbeatAt` cannot see.
      await db.update(agents).set({ lastHeartbeatAt: NOW }).where(eq(agents.id, coderId));
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId: coderId,
        invocationSource: "manual",
        status: "succeeded",
        livenessState: "empty_response",
        startedAt: new Date(NOW.getTime() - 20 * 60 * 1000),
        finishedAt: new Date(NOW.getTime() - 10 * 60 * 1000),
        lastUsefulActionAt: new Date(NOW.getTime() - 11 * 60 * 1000),
      });

      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);
      const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });

      expect(result).toMatchObject({ checked: 1, handedBack: 0, noRunEvidenceSkipped: 1 });
      expect(result.residual).toEqual([
        expect.objectContaining({ issueId: sourceIssueId, reason: "no_positive_run_evidence" }),
      ]);
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(issue!.assigneeAgentId).toBe(managerId);
    });

    it("reports work past its validity window as lost instead of returning it late", async () => {
      const { companyId, managerId, sourceIssueId } = await seedMisownedBlockedRow({
        targetDate: "2026-08-20",
      });
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

      const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });

      expect(result).toMatchObject({ checked: 1, handedBack: 0, windowExpiredSkipped: 1 });
      expect(result.residual).toEqual([
        expect.objectContaining({
          issueId: sourceIssueId,
          reason: "validity_window_expired",
          detail: "2026-08-20",
        }),
      ]);
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(issue!.assigneeAgentId).toBe(managerId);
    });

    it("hands back work whose validity window closes today", async () => {
      // A `date` deadline is a calendar day, not an instant: "due today" is still inside the
      // window, so an off-by-one here would silently strand same-day work.
      const { companyId, coderId, sourceIssueId } = await seedMisownedBlockedRow({
        targetDate: "2026-08-29",
      });
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

      const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });

      expect(result).toMatchObject({ handedBack: 1, windowExpiredSkipped: 0 });
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(issue!.assigneeAgentId).toBe(coderId);
    });

    it("leaves a row whose blocked status has no real blocker behind it", async () => {
      const { companyId, managerId, sourceIssueId, blockerIssueId } = await seedMisownedBlockedRow();
      // Blocker resolved, so nothing backs the `blocked` status any more. Handing this row
      // back would launder a false status into the IC's queue.
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, blockerIssueId));

      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);
      const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });

      expect(result).toMatchObject({ checked: 1, handedBack: 0, blockerMissingSkipped: 1 });
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(issue!.assigneeAgentId).toBe(managerId);
    });

    it("leaves a user-assigned row with its human owner", async () => {
      const { companyId, managerId, sourceIssueId } = await seedMisownedBlockedRow({
        assigneeUserId: "human-owner",
      });
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

      const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });

      expect(result).toMatchObject({ checked: 1, handedBack: 0, userAssignedSkipped: 1 });
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(issue!.assigneeAgentId).toBe(managerId);
      expect(issue!.assigneeUserId).toBe("human-owner");
    });

    it("ignores a row already owned by its return owner", async () => {
      const { companyId, coderId, sourceIssueId } = await seedMisownedBlockedRow();
      await db.update(issues).set({ assigneeAgentId: coderId }).where(eq(issues.id, sourceIssueId));

      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);
      const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });

      // Not a candidate at all — the SQL predicate excludes it, so it never consumes budget.
      expect(result).toMatchObject({ checked: 0, handedBack: 0 });
    });

    it("paces re-returns with a source-scoped cooldown", async () => {
      // The cooldown is keyed on the last hand-back for the ISSUE, not on the action: a
      // successful hand-back resolves its action, so the next strand always arrives with
      // `lastAttemptAt: null` and an action-scoped cooldown would never fire.
      const { companyId, managerId, sourceIssueId } = await seedMisownedBlockedRow({ priorHandBacks: 1 });
      await db
        .update(issueRecoveryActions)
        .set({ resolvedAt: new Date(NOW.getTime() - 60 * 60 * 1000) })
        .where(and(
          eq(issueRecoveryActions.sourceIssueId, sourceIssueId),
          eq(issueRecoveryActions.outcome, "handed_back"),
        ));
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

      const cooled = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });
      expect(cooled).toMatchObject({ checked: 1, handedBack: 0, cooldownSkipped: 1 });
      const [held] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(held!.assigneeAgentId).toBe(managerId);

      // Past the cooldown the same row becomes eligible again, so the guard paces rather
      // than permanently strands.
      const elapsed = await recovery.reconcileStrandedRecoveryHandBacks({
        companyId,
        now: new Date(NOW.getTime() + 7 * 60 * 60 * 1000),
      });
      expect(elapsed).toMatchObject({ handedBack: 1, cooldownSkipped: 0 });
    });

    it("spends the budget at most once per issue across repeated passes", async () => {
      const { companyId, managerId, sourceIssueId, coderId } = await seedMisownedBlockedRow();
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);
      // Cooldown is exercised by its own test above; zero it here so this one isolates the
      // budget and does not depend on the database clock relative to the injected `now`.
      const pass = () => recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW, cooldownMs: 0 });

      const restrand = async (suffix: string) => {
        await db.update(issues).set({ assigneeAgentId: managerId }).where(eq(issues.id, sourceIssueId));
        // `resolveActiveForIssue` stamps `resolvedAt` from the database clock, which is real
        // wall time and therefore ahead of the injected `now`. Backdate the prior hand-backs
        // so the source-scoped cooldown cannot fire here — that guard has its own test, and
        // this one is about the budget.
        await db
          .update(issueRecoveryActions)
          .set({ resolvedAt: new Date(NOW.getTime() - 48 * 60 * 60 * 1000) })
          .where(and(
            eq(issueRecoveryActions.sourceIssueId, sourceIssueId),
            eq(issueRecoveryActions.outcome, "handed_back"),
          ));
        await db.insert(issueRecoveryActions).values({
          companyId,
          sourceIssueId,
          kind: "stranded_assigned_issue",
          cause: "stranded_assigned_issue",
          status: "active",
          ownerType: "agent",
          ownerAgentId: managerId,
          returnOwnerAgentId: coderId,
          fingerprint: `source_scoped_recovery:${companyId}:${sourceIssueId}:${suffix}`,
          evidence: {},
          nextAction: "wake_owner",
          createdAt: new Date(NOW.getTime() - 10 * 24 * 60 * 60 * 1000),
        });
      };

      expect(await pass()).toMatchObject({ handedBack: 1, budgetExhaustedSkipped: 0 });

      // Simulate the row re-stranding onto the manager, which is the oscillation the budget
      // guard exists to bound.
      await restrand("drain-2");
      expect(await pass()).toMatchObject({ handedBack: 1, budgetExhaustedSkipped: 0 });

      // Third strand: budget is now spent, so the drain must stop rather than oscillate.
      await restrand("drain-3");
      expect(await pass()).toMatchObject({ handedBack: 0, budgetExhaustedSkipped: 1 });
      const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(issue!.assigneeAgentId).toBe(managerId);
    });

    /**
     * Ally review on #1549: an over-limit pass used to represent everything past the page as a
     * bare `candidateLimitSkipped` count, so the rows that stayed mis-owned had no identifier
     * and no reason — the residual stopped being the operator repair list at exactly the
     * backlog size that needs one.
     *
     * Exercised through the injectable `limit` rather than by seeding 501 rows. The production
     * limit is a parameter, not a branch: `limit: 1` against 4 candidates drives the identical
     * `candidateLimitSkipped > 0` path, and seeding a real 500-row page would cost minutes of
     * suite time to prove nothing extra.
     */
    async function seedAdditionalDrainableRow(
      seeded: { companyId: string; managerId: string; coderId: string; prefix: string },
      n: number,
    ) {
      const { companyId, managerId, coderId, prefix } = seeded;
      const sourceIssueId = randomUUID();
      const blockerIssueId = randomUUID();
      await db.insert(issues).values([
        {
          id: sourceIssueId,
          companyId,
          title: `Mis-owned blocked row ${n}`,
          status: "blocked",
          priority: "medium",
          assigneeAgentId: managerId,
          issueNumber: 100 + n * 2,
          identifier: `${prefix}-${100 + n * 2}`,
        },
        {
          id: blockerIssueId,
          companyId,
          title: `Upstream blocker ${n}`,
          status: "in_progress",
          priority: "medium",
          issueNumber: 101 + n * 2,
          identifier: `${prefix}-${101 + n * 2}`,
        },
      ]);
      await db.insert(issueRelations).values({
        companyId,
        issueId: blockerIssueId,
        relatedIssueId: sourceIssueId,
        type: "blocks",
      });
      await db.insert(issueRecoveryActions).values({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        cause: "stranded_assigned_issue",
        status: "active",
        ownerType: "agent",
        ownerAgentId: managerId,
        previousOwnerAgentId: coderId,
        returnOwnerAgentId: coderId,
        fingerprint: `source_scoped_recovery:${companyId}:${sourceIssueId}:drain`,
        evidence: {},
        nextAction: "wake_owner",
        createdAt: new Date(NOW.getTime() - 10 * 24 * 60 * 60 * 1000),
      });
      return sourceIssueId;
    }

    it("enumerates every candidate the processing limit deferred, with an explicit reason", async () => {
      const seeded = await seedMisownedBlockedRow();
      const { companyId, coderId, sourceIssueId } = seeded;
      const extraIssueIds = [
        await seedAdditionalDrainableRow(seeded, 1),
        await seedAdditionalDrainableRow(seeded, 2),
        await seedAdditionalDrainableRow(seeded, 3),
      ];
      const allIssueIds = new Set([sourceIssueId, ...extraIssueIds]);
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

      const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW, limit: 1 });

      expect(result).toMatchObject({ checked: 1, candidateLimitSkipped: 3 });

      const deferred = result.residual.filter((row) => row.reason === "candidate_limit_deferred");
      expect(deferred).toHaveLength(3);
      // Individually identifiable, which is the whole point: a count cannot be repaired from.
      for (const row of deferred) {
        expect(row.issueId).toBeTruthy();
        expect(row.identifier).toBeTruthy();
        expect(row.returnOwnerAgentId).toBe(coderId);
      }

      // The completeness assertion. Every candidate the pass saw is accounted for exactly
      // once, either as handed back or as a named residual row — no candidate is represented
      // only by an aggregate counter.
      const accountedFor = [...result.issueIds, ...result.residual.map((row) => row.issueId)];
      expect(new Set(accountedFor)).toEqual(allIssueIds);
      expect(accountedFor).toHaveLength(allIssueIds.size);
    });

    /**
     * Ally review on #1549, second pass: a *capped* enumeration only moved the unnamed-rows
     * problem to a higher threshold. The enumeration now pages until the deferred set is
     * exhausted, so completeness must hold when the deferred population is larger than one
     * enumeration page — the case a single bounded query silently got wrong.
     */
    it("pages through deferred candidates so completeness does not depend on page size", async () => {
      const seeded = await seedMisownedBlockedRow();
      const { companyId, sourceIssueId } = seeded;
      const extraIssueIds = [
        await seedAdditionalDrainableRow(seeded, 1),
        await seedAdditionalDrainableRow(seeded, 2),
        await seedAdditionalDrainableRow(seeded, 3),
        await seedAdditionalDrainableRow(seeded, 4),
      ];
      const allIssueIds = new Set([sourceIssueId, ...extraIssueIds]);
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

      // 4 deferred rows against a 1-row enumeration page: four round trips, not one truncated
      // query. A capped implementation names 1 of 4 here and reports the rest as an aggregate.
      const result = await recovery.reconcileStrandedRecoveryHandBacks({
        companyId,
        now: NOW,
        limit: 1,
        residualPageSize: 1,
      });

      expect(result.candidateLimitSkipped).toBe(4);
      expect(result.residual.filter((row) => row.reason === "candidate_limit_deferred")).toHaveLength(4);

      const accountedFor = [...result.issueIds, ...result.residual.map((row) => row.issueId)];
      expect(new Set(accountedFor)).toEqual(allIssueIds);
      expect(accountedFor).toHaveLength(allIssueIds.size);
    });

    /**
     * Ally review on #1549, third pass. The in-memory enumeration was complete, but the
     * scheduler is the only production caller and it logs a bounded sample before dropping
     * the array — so beyond the sample the inventory existed nowhere an operator could reach.
     * These lock the durable record that closes that gap.
     */
    describe("durable residual inventory", () => {
      const readMarkers = async (companyId: string) =>
        db
          .select({
            sourceIssueId: issueRecoveryActions.sourceIssueId,
            reason: issueRecoveryActions.handBackResidualReason,
            detail: issueRecoveryActions.handBackResidualDetail,
            at: issueRecoveryActions.handBackResidualAt,
          })
          .from(issueRecoveryActions)
          .where(eq(issueRecoveryActions.companyId, companyId));

      it("persists the skip reason on the recovery action, not just in the returned array", async () => {
        // A human owner outranks the return owner, so this row is skipped `user_assigned`.
        const { companyId, sourceIssueId } = await seedMisownedBlockedRow({ assigneeUserId: "user-1" });
        const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

        const result = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });
        expect(result).toMatchObject({ handedBack: 0, userAssignedSkipped: 1, residualPersisted: 1 });

        const markers = await readMarkers(companyId);
        expect(markers).toHaveLength(1);
        expect(markers[0]).toMatchObject({
          sourceIssueId,
          reason: "user_assigned",
          detail: "user-1",
        });
        expect(markers[0]!.at).toBeInstanceOf(Date);
      });

      /**
       * The finding's exact shape: rows past the processing limit are the ones the log sample
       * is least likely to carry, so they are the ones that most need a durable record.
       */
      it("persists a marker for every candidate deferred past the processing limit", async () => {
        const seeded = await seedMisownedBlockedRow();
        const { companyId } = seeded;
        const allIssueIds = new Set([
          seeded.sourceIssueId,
          await seedAdditionalDrainableRow(seeded, 1),
          await seedAdditionalDrainableRow(seeded, 2),
          await seedAdditionalDrainableRow(seeded, 3),
        ]);
        const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

        const result = await recovery.reconcileStrandedRecoveryHandBacks({
          companyId,
          now: NOW,
          limit: 1,
          residualPageSize: 1,
        });
        expect(result).toMatchObject({ checked: 1, handedBack: 1, candidateLimitSkipped: 3 });

        // Candidates are ordered by action id (a random uuid), so which row the limit admits
        // is not the seed order — read it back rather than assuming.
        const [handedBackIssueId] = result.issueIds;
        const markers = await readMarkers(companyId);
        const deferred = markers.filter((row) => row.reason === "candidate_limit_deferred");
        // Every deferred row is individually recoverable from the database alone — no
        // dependence on the log sample, which by construction cannot be relied on here.
        expect(new Set(deferred.map((row) => row.sourceIssueId))).toEqual(
          new Set([...allIssueIds].filter((id) => id !== handedBackIssueId)),
        );
        // The row that WAS handed back carries no stale diagnosis.
        const handedBack = markers.find((row) => row.sourceIssueId === handedBackIssueId);
        expect(handedBack!.reason).toBeNull();
        expect(handedBack!.at).toBeNull();
      });

      /**
       * The write is change-gated, which is what makes it affordable on a 30s tick against a
       * population that is stable by definition. A re-run must cost zero row writes while the
       * inventory itself stays complete.
       */
      it("rewrites nothing when the diagnosis is unchanged, and moves the timestamp only when it changes", async () => {
        const { companyId } = await seedMisownedBlockedRow({ assigneeUserId: "user-1" });
        const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) } as any);

        const first = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: NOW });
        expect(first.residualPersisted).toBe(1);
        const [afterFirst] = await readMarkers(companyId);

        const later = new Date(NOW.getTime() + 60_000);
        const second = await recovery.reconcileStrandedRecoveryHandBacks({ companyId, now: later });
        // Same reason, same detail: no write, so the timestamp keeps reading as "stuck since",
        // not "last swept".
        expect(second.residualPersisted).toBe(0);
        const [afterSecond] = await readMarkers(companyId);
        expect(afterSecond!.at!.getTime()).toBe(afterFirst!.at!.getTime());

        // Change the diagnosis: the human owner steps off, so the next gate takes over.
        await db.update(issues).set({ assigneeUserId: null }).where(eq(issues.companyId, companyId));
        const third = await recovery.reconcileStrandedRecoveryHandBacks({
          companyId,
          now: later,
          // Force a different terminal gate rather than a hand-back, so there is a new
          // reason to observe.
          maxHandBacksPerIssue: 0,
        });
        expect(third.residualPersisted).toBe(1);
        const [afterThird] = await readMarkers(companyId);
        expect(afterThird!.reason).toBe("hand_back_budget_exhausted");
        expect(afterThird!.at!.getTime()).toBe(later.getTime());
      });
    });
  });
});

/**
 * BLO-19123. The scheduler's reporting decision, tested here rather than at the scheduler
 * because nothing imports `src/index.ts` under test. The case that matters is the pass that
 * hands nothing back: its residual is the operator's repair list, and reporting only on
 * `handedBack > 0` made that inventory unrecoverable.
 */
describe("summarizeStrandedRecoveryHandBackPass", () => {
  const residualRow = (reason: string, n: number) => ({
    issueId: `issue-${reason}-${n}`,
    identifier: `BLO-${n}`,
    returnOwnerAgentId: `agent-${n}`,
    reason,
  });

  it("reports an all-skipped pass, with every residual reason enumerated", () => {
    const summary = summarizeStrandedRecoveryHandBackPass({
      checked: 3,
      handedBack: 0,
      failed: 0,
      returnOwnerIneligibleSkipped: 2,
      budgetExhaustedSkipped: 1,
      residual: [
        residualRow("return_owner_ineligible", 1),
        residualRow("return_owner_ineligible", 2),
        residualRow("budget_exhausted", 3),
      ],
    });

    expect(summary).not.toBeNull();
    // Warn, not info: nothing was returned, so this is the line an operator goes looking for.
    expect(summary!.level).toBe("warn");
    expect(summary!.message).toContain("enumerated in residual");
    expect(summary!.payload.residualCount).toBe(3);
    expect(summary!.payload.residualByReason).toEqual({
      return_owner_ineligible: 2,
      budget_exhausted: 1,
    });
    // The sample carries the rows themselves, so a small residual is fully readable from the
    // log line. The authoritative record is the per-action marker asserted above.
    expect(summary!.payload.residual).toHaveLength(3);
    expect(summary!.payload.residualTruncated).toBe(false);
    expect(summary!.payload.checked).toBe(3);
  });

  it("stays silent only when the pass had nothing to say", () => {
    expect(
      summarizeStrandedRecoveryHandBackPass({ checked: 0, handedBack: 0, failed: 0, residual: [] }),
    ).toBeNull();
  });

  it("reports a successful pass at info while still carrying its residual", () => {
    const summary = summarizeStrandedRecoveryHandBackPass({
      checked: 2,
      handedBack: 1,
      failed: 0,
      residual: [residualRow("cooldown", 1)],
    });

    expect(summary!.level).toBe("info");
    expect(summary!.message).toContain("returned ownership");
    expect(summary!.payload.residualByReason).toEqual({ cooldown: 1 });
  });

  it("warns when a row failed, even though others were handed back", () => {
    const summary = summarizeStrandedRecoveryHandBackPass({
      checked: 2,
      handedBack: 1,
      failed: 1,
      residual: [residualRow("error", 1)],
    });

    expect(summary!.level).toBe("warn");
  });

  it("bounds the logged sample and says so rather than implying it is complete", () => {
    const residual = Array.from({ length: 120 }, (_, i) => residualRow("cooldown", i));
    const summary = summarizeStrandedRecoveryHandBackPass(
      { checked: 120, handedBack: 0, failed: 0, residual },
      { residualSampleLimit: 50 },
    );

    expect(summary!.payload.residual).toHaveLength(50);
    expect(summary!.payload.residualTruncated).toBe(true);
    // The aggregate stays complete even when the sample does not, so the count never lies.
    expect(summary!.payload.residualCount).toBe(120);
    expect(summary!.payload.residualByReason).toEqual({ cooldown: 120 });
  });
});
