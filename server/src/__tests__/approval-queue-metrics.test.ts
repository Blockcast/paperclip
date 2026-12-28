import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { activityLog, agents, approvals, companies, createDb } from "@paperclipai/db";
import { APPROVAL_TYPES } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { truncateCompanyScopedTestState } from "./helpers/truncate-company-scoped-test-state.js";
import {
  __resetMetricsForTest,
  APPROVAL_LAST_DECISION_TIMESTAMP_METRIC,
  APPROVAL_OLDEST_PENDING_AGE_METRIC,
  APPROVAL_QUEUE_METRICS_REFRESH_SUCCESS_METRIC,
  APPROVALS_PENDING_METRIC,
  renderMetrics,
} from "../services/metrics.js";
import { refreshApprovalQueueMetrics } from "../services/approval-queue-metrics.js";
import { approvalService } from "../services/approvals.js";
import { resolveApprovalWithSideEffects } from "../services/approval-resolution.js";

/**
 * Value of the one series of `name` whose labels include `labels`, or null when
 * absent. Label order in the exposition is not part of the contract.
 */
function series(body: string, name: string, labels: Record<string, string>): number | null {
  const hits = body
    .split("\n")
    .filter((line) => line.startsWith(`${name}{`))
    .filter((line) => Object.entries(labels).every(([k, v]) => line.includes(`${k}="${v}"`)));
  if (hits.length > 1) throw new Error(`ambiguous ${name} ${JSON.stringify(labels)}: ${hits.join(" | ")}`);
  return hits.length ? Number(hits[0]!.split(" ").pop()) : null;
}

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("refreshApprovalQueueMetrics (BLO-29850)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-approval-queue-metrics-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
    await truncateCompanyScopedTestState(db);
    __resetMetricsForTest();
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  const NOW = new Date("2026-08-23T01:57:00.000Z");
  const board = { requester: "board" } as const;
  const agent = { requester: "agent" } as const;

  async function insertCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Approval Queue Co",
      issuePrefix: `AQC${companyId.slice(0, 4).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    return companyId;
  }

  async function insertAgent(companyId: string) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Requester",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
    });
    return agentId;
  }

  async function insertApproval(input: {
    companyId: string;
    status: string;
    type?: string;
    createdAt: Date;
    updatedAt?: Date;
    decidedAt?: Date | null;
    requestedByAgentId?: string;
    /** Attach a `payload.gate`, which is what the `gated` label reads (PEN-5885). */
    gate?: { kind: string; prNumber?: number; runId?: number };
    gateSatisfied?: boolean | null;
    decisionNote?: string;
  }) {
    const [row] = await db
      .insert(approvals)
      .values({
        companyId: input.companyId,
        requestedByAgentId: input.requestedByAgentId ?? null,
        type: input.type ?? "request_board_approval",
        status: input.status,
        payload: input.gate ? { gate: input.gate } : {},
        createdAt: input.createdAt,
        updatedAt: input.updatedAt ?? input.createdAt,
        decidedAt: input.decidedAt ?? null,
        gateSatisfied: input.gateSatisfied ?? null,
        decisionNote: input.decisionNote ?? null,
      })
      .returning({ id: approvals.id });
    return row!.id;
  }

  it("counts pending by type and ages the oldest off createdAt", async () => {
    const companyId = await insertCompany();
    await insertApproval({
      companyId,
      status: "pending",
      type: "request_board_approval",
      createdAt: new Date(NOW.getTime() - 600_000),
    });
    await insertApproval({
      companyId,
      status: "pending",
      type: "request_board_approval",
      createdAt: new Date(NOW.getTime() - 60_000),
    });
    await insertApproval({
      companyId,
      status: "pending",
      type: "hire_agent",
      createdAt: new Date(NOW.getTime() - 120_000),
    });

    await refreshApprovalQueueMetrics(db, NOW);
    const { body } = await renderMetrics();

    expect(series(body, APPROVALS_PENDING_METRIC, { ...board, type: "request_board_approval", gated: "false" })).toBe(2);
    expect(series(body, APPROVALS_PENDING_METRIC, { ...board, type: "hire_agent", gated: "false" })).toBe(1);
    // Oldest of the two, not the newest and not their sum.
    expect(series(body, APPROVAL_OLDEST_PENDING_AGE_METRIC, { ...board, type: "request_board_approval", gated: "false" })).toBe(600);
    expect(body).toContain(`${APPROVAL_QUEUE_METRICS_REFRESH_SUCCESS_METRIC} 1`);
  });

  // THE LOAD-BEARING CASE FOR PEN-5719. `resubmit` returns a row to `pending`
  // and KEEPS its original `created_at`, so dating the age from that column
  // bills the board both for the stretch the card sat in `revision_requested`
  // -- the requester's court, which the pending COUNT already excludes -- and
  // for the pre-revision stretch the board discharged by ruling on it. The live
  // instance: a card filed 10-30, sent back 11-03, resubmitted 11-04 read 7.2d
  // against a 7d threshold while its true pending age was 1.8d, and paged a
  // board that had answered. Reverting the query to `min(created_at)` must turn
  // this test red.
  it("ages a resubmitted card from its resubmission, not its original filing", async () => {
    const companyId = await insertCompany();
    const agentId = await insertAgent(companyId);
    // Filed 8 days ago, sent back, resubmitted 90 minutes ago.
    await insertApproval({
      companyId,
      status: "pending",
      requestedByAgentId: agentId,
      createdAt: new Date(NOW.getTime() - 8 * 86_400_000),
      updatedAt: new Date(NOW.getTime() - 5_400_000),
    });

    await refreshApprovalQueueMetrics(db, NOW);
    const { body } = await renderMetrics();

    const age = series(body, APPROVAL_OLDEST_PENDING_AGE_METRIC, {
      ...agent,
      type: "request_board_approval",
      gated: "false",
    });
    // 90 minutes of board-owned wait, not 8 days -- and specifically BELOW the
    // 7d (604800s) PaperclipApprovalStarved threshold this card used to trip.
    expect(age).toBe(5_400);
    expect(age!).toBeLessThan(604_800);
    expect(series(body, APPROVALS_PENDING_METRIC, { ...agent, type: "request_board_approval", gated: "false" })).toBe(1);
  });

  /**
   * PEN-6322. The two tests below drive the TWO REAL WRITERS that leave a row
   * `pending` while moving `updated_at`, which is the whole point of them: the
   * suite above seeds `updatedAt` by hand, so it cannot tell which writer moved
   * it and is structurally blind to this defect. The survey comment on
   * {@link PENDING_SINCE} was the only control; these replace it with a test.
   *
   * `updatePayload` is the in-place payload correction behind
   * `PATCH /approvals/{id}`. It exists precisely so a filer can fix stale
   * evidence WITHOUT moving the card in the queue, and company policy forbids
   * the withdraw-and-refile it replaces -- so re-dating the age from the
   * correction punishes the sanctioned repair. It degrades in the FLATTERING
   * direction: the queue reads healthier every time a filer does the diligent
   * thing, while a card left to rot preserves the signal perfectly.
   *
   * Observed in production before this fix: pending card `e1b6747a`, filed
   * 2026-10-30T08:15:10Z and corrected in place twice on 2026-11-10, was 11.9
   * days old and read 0.8 days on this gauge. Across the same queue 36 of 59
   * pending cards carried an in-place edit and the >=7d starvation band read 5
   * against a true 14.
   */
  it("ages a card corrected IN PLACE from its filing, not its correction (PEN-6322)", async () => {
    const companyId = await insertCompany();
    const agentId = await insertAgent(companyId);
    // Dated off the real clock, not `NOW`: `updatePayload` stamps `updated_at`
    // with `new Date()`, so anchoring the filing to the fixed `NOW` would make
    // the gap read as months rather than as the 8 days this case is about.
    const filedAt = new Date(Date.now() - 8 * 86_400_000);
    const approvalId = await insertApproval({
      companyId,
      status: "pending",
      requestedByAgentId: agentId,
      createdAt: filedAt,
    });

    // The real writer, not a hand-seeded column.
    await approvalService(db).updatePayload(approvalId, { corrected: "in place" }, { agentId });

    const row = await db
      .select({
        createdAt: approvals.createdAt,
        updatedAt: approvals.updatedAt,
        payloadEditedAt: approvals.payloadEditedAt,
      })
      .from(approvals)
      .where(eq(approvals.id, approvalId))
      .then((rows) => rows[0]!);
    // The discriminator's premise, asserted rather than assumed: this writer
    // sets both columns to the same instant, which is what distinguishes it
    // from `resubmit` (which leaves `payload_edited_at` null).
    expect(row.payloadEditedAt).not.toBeNull();
    expect(row.updatedAt!.getTime()).toBe(row.payloadEditedAt!.getTime());

    // Refresh a minute after the correction, so the expected values are exact
    // rather than dependent on wall-clock drift during the test.
    const refreshAt = new Date(row.updatedAt!.getTime() + 60_000);
    await refreshApprovalQueueMetrics(db, refreshAt);
    const { body } = await renderMetrics();

    const age = series(body, APPROVAL_OLDEST_PENDING_AGE_METRIC, {
      ...agent,
      type: "request_board_approval",
      gated: "false",
    });
    // Derived from the row's own stored `created_at` so the expectation is exact
    // rather than racing the millisecond the insert landed on. The gauge carries
    // sub-second precision, so compare to the millisecond rather than rounding.
    const sinceFiling = (refreshAt.getTime() - row.createdAt!.getTime()) / 1000;
    expect(age).toBeCloseTo(sinceFiling, 3);
    // ~8 days, not the ~60s the correction would have reset it to.
    expect(age).toBeGreaterThan(691_000);
    // And specifically still ABOVE the 7d PaperclipApprovalStarved threshold:
    // before this fix the correction reset it to 60s and cleared the page.
    expect(age!).toBeGreaterThan(604_800);
  });

  /**
   * The guard on the fix itself, and the reason the `else` branch must stay
   * `GREATEST(created_at, updated_at)` rather than collapsing to `created_at`.
   *
   * A genuine resubmission IS a new board-owned wait and must still reset the
   * clock -- that is BLO-29850/#3477's behaviour and this must not regress it.
   * Implementing PEN-6322 as a three-way partition in which "never edited"
   * ages from `created_at` re-introduces the exact overstatement #3477 removed,
   * and it does so while producing a LARGER, more alarming number, which is why
   * two seats reached for it independently on 2026-11-11 before measuring.
   */
  it("still ages a RESUBMITTED card from its resubmission, driving the real resubmit writer (PEN-6322)", async () => {
    const companyId = await insertCompany();
    const agentId = await insertAgent(companyId);
    const filedAt = new Date(NOW.getTime() - 8 * 86_400_000);
    const approvalId = await insertApproval({
      companyId,
      status: "revision_requested",
      requestedByAgentId: agentId,
      createdAt: filedAt,
      updatedAt: filedAt,
    });

    await approvalService(db).resubmit(approvalId);

    const row = await db
      .select({ updatedAt: approvals.updatedAt, payloadEditedAt: approvals.payloadEditedAt })
      .from(approvals)
      .where(eq(approvals.id, approvalId))
      .then((rows) => rows[0]!);
    // `resubmit` moves `updated_at` and leaves `payload_edited_at` null; that
    // asymmetry is the entire discriminator.
    expect(row.payloadEditedAt).toBeNull();

    const refreshAt = new Date(row.updatedAt!.getTime() + 60_000);
    await refreshApprovalQueueMetrics(db, refreshAt);
    const { body } = await renderMetrics();

    const age = series(body, APPROVAL_OLDEST_PENDING_AGE_METRIC, {
      ...agent,
      type: "request_board_approval",
      gated: "false",
    });
    expect(age).toBe(60);
    expect(age!).toBeLessThan(604_800);
  });

  // The guard on the fix itself: GREATEST must not let a backdated `updated_at`
  // anchor the gauge EARLIER than the filing (which would INFLATE the age), and
  // must leave the ordinary never-resubmitted card dated from its filing. Not a
  // hypothetical row shape -- pending approval `e1b6747a` carries an
  // `updated_at` 1 ms before its `created_at`.
  it("falls back to createdAt when updatedAt is older, so a backdated row cannot inflate the age", async () => {
    const companyId = await insertCompany();
    await insertApproval({
      companyId,
      status: "pending",
      createdAt: new Date(NOW.getTime() - 3_600_000),
      updatedAt: new Date(NOW.getTime() - 9_000_000),
    });

    await refreshApprovalQueueMetrics(db, NOW);
    const { body } = await renderMetrics();

    expect(series(body, APPROVAL_OLDEST_PENDING_AGE_METRIC, { ...board, type: "request_board_approval", gated: "false" })).toBe(3_600);
  });

  // THE LOAD-BEARING CASE. This is the defect the issue was filed on: the 8 most
  // recent transitions before filing were all `withdrawn` -- agents retiring their
  // own moot cards -- which a depth-only metric scores as the board serving the
  // queue. If a withdrawal advances the last-decision timestamp, the staleness
  // alert silently resets itself every time the backlog self-cleans, and the
  // stopped queue is never detected. Deleting the BOARD_DECISION_STATUSES filter
  // must turn this test red.
  //
  // The `cancelled` row here carries a null `gate_satisfied`: no gate adjudicated
  // it, so it is ordinary cleanup and stays excluded exactly as before. PEN-5885
  // narrows the exclusion to that case and to gate-DIED (`false`); the two tests
  // below pin both sides of that narrowing, and this one pins what it must not
  // touch.
  it("does NOT advance the last-decision timestamp on withdrawn or ungated cancelled cards", async () => {
    const companyId = await insertCompany();
    const boardDecidedAt = new Date("2026-08-19T20:52:50.000Z");
    const withdrawnAt = new Date("2026-08-22T23:00:00.000Z");

    await insertApproval({
      companyId,
      status: "approved",
      createdAt: new Date(boardDecidedAt.getTime() - 3_600_000),
      decidedAt: boardDecidedAt,
    });
    // Agent-side cleanup, much more recent than the real board decision.
    await insertApproval({
      companyId,
      status: "withdrawn",
      createdAt: new Date(withdrawnAt.getTime() - 3_600_000),
      decidedAt: withdrawnAt,
    });
    await insertApproval({
      companyId,
      status: "cancelled",
      createdAt: new Date(withdrawnAt.getTime() - 3_600_000),
      decidedAt: withdrawnAt,
    });
    await insertApproval({
      companyId,
      status: "pending",
      createdAt: new Date(NOW.getTime() - 86_400_000),
    });

    await refreshApprovalQueueMetrics(db, NOW);
    const { body } = await renderMetrics();

    expect(series(body, APPROVAL_LAST_DECISION_TIMESTAMP_METRIC, board)).toBe(boardDecidedAt.getTime() / 1000);
    // Backtest assertion from the issue's acceptance criteria: against this
    // recorded history the alert's staleness expression is far past its 6h
    // threshold while pending > 0, i.e. it would have paged at 2026-08-20T02:52Z.
    const stalenessSeconds = NOW.getTime() / 1000 - boardDecidedAt.getTime() / 1000;
    expect(stalenessSeconds).toBeGreaterThan(21_600);
    expect(series(body, APPROVALS_PENDING_METRIC, { ...board, type: "request_board_approval", gated: "false" })).toBe(1);
  });

  // THE LOAD-BEARING CASE FOR PEN-5885. A `payload.gate` card asks a human to
  // merge a pull request; when they do, the reconciler closes it `cancelled` with
  // no `decided_by_user_id`, because nobody touched the card UI. Excluding the
  // whole status read that as requester-side cleanup, so the board merging twenty
  // pull requests inside one 72h window left this gauge frozen and paged Platform
  // for 11 days against a board that was working. Reverting the filter to
  // BOARD_DECISION_STATUSES alone must turn this test red.
  it("advances the last-decision timestamp when a MERGE gate was satisfied", async () => {
    const companyId = await insertCompany();
    const agentId = await insertAgent(companyId);
    const boardDecidedAt = new Date("2026-08-19T20:52:50.000Z");
    const mergedAt = new Date("2026-08-22T23:00:00.000Z");

    await insertApproval({
      companyId,
      status: "approved",
      requestedByAgentId: agentId,
      createdAt: new Date(boardDecidedAt.getTime() - 3_600_000),
      decidedAt: boardDecidedAt,
    });
    // The gated PR merged: the board served this ask, through GitHub.
    await insertApproval({
      companyId,
      status: "cancelled",
      requestedByAgentId: agentId,
      gate: { kind: "github_pr_merged", prNumber: 3461 },
      gateSatisfied: true,
      createdAt: new Date(mergedAt.getTime() - 3_600_000),
      decidedAt: mergedAt,
    });

    await refreshApprovalQueueMetrics(db, NOW);
    const { body } = await renderMetrics();

    expect(series(body, APPROVAL_LAST_DECISION_TIMESTAMP_METRIC, agent)).toBe(mergedAt.getTime() / 1000);
  });

  // The other half, and the one that keeps the fix honest. A gate dies
  // unsatisfied when the pull request is CLOSED UNMERGED -- nobody served
  // anything, the ask simply evaporated. It lands in the same status, on the same
  // code path, with the same null `decided_by_user_id` as the case above, and the
  // only thing separating them is the column PEN-5885 adds. Reading
  // `gate_satisfied IS NOT FALSE`, or admitting `cancelled` wholesale, lets an
  // abandoned branch read as recovery -- the same false-recovery failure the
  // withdrawal exclusion exists to prevent, through a new door.
  it("does NOT advance the last-decision timestamp when a gate DIED unsatisfied", async () => {
    const companyId = await insertCompany();
    const agentId = await insertAgent(companyId);
    const boardDecidedAt = new Date("2026-08-19T20:52:50.000Z");
    const abandonedAt = new Date("2026-08-22T23:00:00.000Z");

    await insertApproval({
      companyId,
      status: "approved",
      requestedByAgentId: agentId,
      createdAt: new Date(boardDecidedAt.getTime() - 3_600_000),
      decidedAt: boardDecidedAt,
    });
    await insertApproval({
      companyId,
      status: "cancelled",
      requestedByAgentId: agentId,
      gate: { kind: "github_pr_merged", prNumber: 3461 },
      gateSatisfied: false,
      createdAt: new Date(abandonedAt.getTime() - 3_600_000),
      decidedAt: abandonedAt,
    });
    await insertApproval({
      companyId,
      status: "pending",
      requestedByAgentId: agentId,
      createdAt: new Date(NOW.getTime() - 86_400_000),
    });

    await refreshApprovalQueueMetrics(db, NOW);
    const { body } = await renderMetrics();

    expect(series(body, APPROVAL_LAST_DECISION_TIMESTAMP_METRIC, agent)).toBe(boardDecidedAt.getTime() / 1000);
  });

  // The third gate case, and the one `gate_satisfied` alone gets WRONG. On a
  // `github_actions_run` gate `satisfied` means only "the run this card named
  // finished green" -- `approval-gate-reconciler.ts` says so on
  // SUCCESS_CONCLUSION itself, and PEN-5103 exists because a card can name a run
  // on a pull request whose ask is "a human must REVIEW this". Nobody served
  // anything when CI went green, so admitting it here would let a build robot
  // push this gauge to now and silence PaperclipApprovalQueueNotServicing for a
  // full window against an idle board -- the same false recovery as a withdrawal
  // burst, through a third door. Dropping the kind conjunct from
  // MERGE_GATE_DECISION must turn this test red; note the row below is
  // `gate_satisfied = true`, so the boolean alone cannot save it.
  it("does NOT advance the last-decision timestamp when a satisfied gate is a CI run, not a merge", async () => {
    const companyId = await insertCompany();
    const agentId = await insertAgent(companyId);
    const boardDecidedAt = new Date("2026-08-19T20:52:50.000Z");
    const runWentGreenAt = new Date("2026-08-22T23:00:00.000Z");

    await insertApproval({
      companyId,
      status: "approved",
      requestedByAgentId: agentId,
      createdAt: new Date(boardDecidedAt.getTime() - 3_600_000),
      decidedAt: boardDecidedAt,
    });
    await insertApproval({
      companyId,
      status: "cancelled",
      requestedByAgentId: agentId,
      gate: { kind: "github_actions_run", runId: 40434542378 },
      gateSatisfied: true,
      createdAt: new Date(runWentGreenAt.getTime() - 3_600_000),
      decidedAt: runWentGreenAt,
    });
    await insertApproval({
      companyId,
      status: "pending",
      requestedByAgentId: agentId,
      createdAt: new Date(NOW.getTime() - 86_400_000),
    });

    await refreshApprovalQueueMetrics(db, NOW);
    const { body } = await renderMetrics();

    expect(series(body, APPROVAL_LAST_DECISION_TIMESTAMP_METRIC, agent)).toBe(boardDecidedAt.getTime() / 1000);
  });

  // PEN-5885 done-when #6. The pending population is two queues wearing one
  // label: a gated card retires itself when its PR merges, an ungated one can
  // leave only by a board verb no agent can use. Over this control plane's whole
  // history no gated card stayed pending past 2.35d while 80 ungated ones passed
  // 7d, so `{gated="false"}` is the depth the alerts actually fire on. `type`
  // cannot express it -- both cards below are `request_board_approval`, which is
  // what the whole measured backlog was.
  it("splits pending depth and oldest age by whether the card carries a gate", async () => {
    const companyId = await insertCompany();
    const agentId = await insertAgent(companyId);
    await insertApproval({
      companyId,
      status: "pending",
      requestedByAgentId: agentId,
      gate: { kind: "github_pr_merged", prNumber: 3461 },
      createdAt: new Date(NOW.getTime() - 3_600_000),
    });
    await insertApproval({
      companyId,
      status: "pending",
      requestedByAgentId: agentId,
      createdAt: new Date(NOW.getTime() - 86_400_000),
    });

    await refreshApprovalQueueMetrics(db, NOW);
    const { body } = await renderMetrics();

    const pending = (gated: string) =>
      series(body, APPROVALS_PENDING_METRIC, { ...agent, type: "request_board_approval", gated });
    const age = (gated: string) =>
      series(body, APPROVAL_OLDEST_PENDING_AGE_METRIC, { ...agent, type: "request_board_approval", gated });

    expect(pending("true")).toBe(1);
    expect(pending("false")).toBe(1);
    // The 24h ungated card is the one the starvation alert is about; the 1h
    // gated card must not dilute it, and the unsplit gauge could not say so.
    expect(age("false")).toBe(86_400);
    expect(age("true")).toBe(3_600);
  });

  // The depth gauge seeds BOTH halves, so a drained board-owned queue reads an
  // explicit `{gated="false"} 0` rather than dropping out of the vector --
  // "board-owned depth is zero" and "this label was never exported" are the two
  // readings a responder must never have to guess between. The age gauge is not
  // seeded, for the reason the drained-type test above gives.
  it("seeds both halves of the gated label so a drained half reads 0, not absent", async () => {
    const companyId = await insertCompany();
    const agentId = await insertAgent(companyId);
    await insertApproval({
      companyId,
      status: "pending",
      requestedByAgentId: agentId,
      gate: { kind: "github_pr_merged", prNumber: 3461 },
      createdAt: new Date(NOW.getTime() - 3_600_000),
    });

    await refreshApprovalQueueMetrics(db, NOW);
    const { body } = await renderMetrics();

    expect(series(body, APPROVALS_PENDING_METRIC, { ...agent, type: "request_board_approval", gated: "true" })).toBe(1);
    expect(series(body, APPROVALS_PENDING_METRIC, { ...agent, type: "request_board_approval", gated: "false" })).toBe(0);
    expect(
      series(body, APPROVAL_OLDEST_PENDING_AGE_METRIC, { ...agent, type: "request_board_approval", gated: "false" }),
    ).toBeNull();
  });

  it("treats revision_requested as a board decision but not as pending", async () => {
    const companyId = await insertCompany();
    const decidedAt = new Date("2026-08-22T12:00:00.000Z");
    await insertApproval({
      companyId,
      status: "revision_requested",
      createdAt: new Date(decidedAt.getTime() - 3_600_000),
      decidedAt,
    });

    await refreshApprovalQueueMetrics(db, NOW);
    const { body } = await renderMetrics();

    expect(series(body, APPROVAL_LAST_DECISION_TIMESTAMP_METRIC, board)).toBe(decidedAt.getTime() / 1000);
    // The card is back in the requester's court, so it must not hold the
    // board-unresponsiveness alert's pending>0 gate open.
    expect(series(body, APPROVALS_PENDING_METRIC, { ...board, type: "request_board_approval", gated: "false" })).toBe(0);
  });

  it("resets a drained type to an explicit 0 rather than leaving a stale series", async () => {
    const companyId = await insertCompany();
    await insertApproval({
      companyId,
      status: "pending",
      createdAt: new Date(NOW.getTime() - 600_000),
    });
    await refreshApprovalQueueMetrics(db, NOW);
    expect(
      series((await renderMetrics()).body, APPROVALS_PENDING_METRIC, {
        ...board,
        type: "request_board_approval",
        gated: "false",
      }),
    ).toBe(1);

    await db.execute(sql`UPDATE approvals SET status = 'approved', decided_at = now()`);
    await refreshApprovalQueueMetrics(db, NOW);
    const { body } = await renderMetrics();

    // An absent series is what "never exported" looks like, so drained must be a
    // real 0 -- for the drained type and for every type the queue could hold.
    for (const type of APPROVAL_TYPES) {
      expect(series(body, APPROVALS_PENDING_METRIC, { ...board, type, gated: "false" })).toBe(0);
    }
    // No pending card means no oldest card: absent, not a misleading 0.
    expect(body).not.toContain(`${APPROVAL_OLDEST_PENDING_AGE_METRIC}{`);
  });

  // A board `revision_requested` is a real board decision, but the requester's
  // cleanup erases it from the approval row: `withdraw` moves it to `withdrawn`
  // (and, with no board note, overwrites `decided_at`), `resubmit` nulls
  // `decided_at`. Each exit runs through the real service, so this pins that the
  // decision survives on the path that actually records it.
  it.each([
    ["withdrawn with the board note preserved", "Needs a rollback plan.", "withdraw"],
    ["withdrawn when the board left no note", null, "withdraw"],
    ["resubmitted back to pending", "Needs a rollback plan.", "resubmit"],
  ] as const)(
    "keeps a revision request as the last board decision after it is %s",
    async (_label, decisionNote, exit) => {
      const companyId = await insertCompany();
      // An older real decision: the value a row-only MAX falls back to.
      const olderDecisionAt = new Date("2026-08-19T20:52:50.000Z");
      await insertApproval({
        companyId,
        status: "approved",
        createdAt: new Date(olderDecisionAt.getTime() - 3_600_000),
        decidedAt: olderDecisionAt,
      });
      const [card] = await db
        .insert(approvals)
        .values({ companyId, type: "request_board_approval", status: "pending", payload: {} })
        .returning();

      await resolveApprovalWithSideEffects(db, {}, {
        approvalId: card!.id,
        decision: "revise",
        decidedByUserId: "board-user",
        decisionNote,
        actor: {
          activityActorType: "user",
          activityActorId: "board-user",
          requesterWakeActorType: "user",
          requesterWakeActorId: "board-user",
        },
      });
      const [revisionEvent] = await db
        .select({ createdAt: activityLog.createdAt })
        .from(activityLog)
        .where(and(eq(activityLog.entityId, card!.id), eq(activityLog.action, "approval.revision_requested")));
      expect(revisionEvent).toBeDefined();

      const svc = approvalService(db);
      if (exit === "withdraw") {
        await svc.withdraw(card!.id, "superseded", {
          userId: null,
          activity: { actorType: "agent", actorId: "requester-1", agentId: null },
        });
      } else {
        await svc.resubmit(card!.id);
      }

      await refreshApprovalQueueMetrics(db, NOW);
      const { body } = await renderMetrics();

      expect(series(body, APPROVAL_LAST_DECISION_TIMESTAMP_METRIC, board)).toBe(
        revisionEvent!.createdAt.getTime() / 1000,
      );
    },
  );

  // BLO-48410 / PEN-3652: the rules join on(company_id), so each company's
  // channel must carry its own decision clock. A board decision in one company,
  // or a board-filed decision in the same company, must never read as the
  // agent channel being served.
  it("splits last decision and pending by company and by requester", async () => {
    const companyA = await insertCompany();
    const companyB = await insertCompany();
    const agentA = await insertAgent(companyA);
    const agentB = await insertAgent(companyB);
    const agentDecidedA = new Date("2026-08-19T20:52:50.000Z");
    const boardDecidedA = new Date("2026-08-22T10:00:00.000Z");
    const boardDecidedB = new Date("2026-08-22T20:00:00.000Z");

    await insertApproval({
      companyId: companyA,
      requestedByAgentId: agentA,
      status: "approved",
      createdAt: new Date(agentDecidedA.getTime() - 3_600_000),
      decidedAt: agentDecidedA,
    });
    await insertApproval({
      companyId: companyA,
      status: "rejected",
      createdAt: new Date(boardDecidedA.getTime() - 3_600_000),
      decidedAt: boardDecidedA,
    });
    await insertApproval({
      companyId: companyA,
      requestedByAgentId: agentA,
      status: "pending",
      createdAt: new Date(NOW.getTime() - 600_000),
    });
    await insertApproval({
      companyId: companyB,
      status: "approved",
      createdAt: new Date(boardDecidedB.getTime() - 3_600_000),
      decidedAt: boardDecidedB,
    });
    await insertApproval({
      companyId: companyB,
      requestedByAgentId: agentB,
      status: "pending",
      type: "hire_agent",
      createdAt: new Date(NOW.getTime() - 120_000),
    });

    await refreshApprovalQueueMetrics(db, NOW);
    const { body } = await renderMetrics();
    const last = (companyId: string, requester: typeof agent | typeof board) =>
      series(body, APPROVAL_LAST_DECISION_TIMESTAMP_METRIC, { company_id: companyId, ...requester });

    expect(last(companyA, agent)).toBe(agentDecidedA.getTime() / 1000);
    expect(last(companyA, board)).toBe(boardDecidedA.getTime() / 1000);
    expect(last(companyB, board)).toBe(boardDecidedB.getTime() / 1000);
    // THE RULE CONTRACT: agent-filed history but never an agent decision is a
    // series at 0 (maximally stale), not an absent one that drops out of `and`.
    expect(last(companyB, agent)).toBe(0);
    // No unlabelled series left over from the old seed.
    expect(body).not.toMatch(new RegExp(`^${APPROVAL_LAST_DECISION_TIMESTAMP_METRIC} `, "m"));

    const pending = (companyId: string, requester: typeof agent | typeof board, type: string) =>
      series(body, APPROVALS_PENDING_METRIC, { company_id: companyId, ...requester, type, gated: "false" });
    expect(pending(companyA, agent, "request_board_approval")).toBe(1);
    expect(pending(companyA, board, "request_board_approval")).toBe(0);
    expect(pending(companyB, agent, "hire_agent")).toBe(1);
    expect(pending(companyB, agent, "request_board_approval")).toBe(0);
    expect(
      series(body, APPROVAL_OLDEST_PENDING_AGE_METRIC, { company_id: companyB, ...agent, type: "hire_agent", gated: "false" }),
    ).toBe(120);
  });

  it("keeps an agent card's revision request on its own company/requester after resubmit", async () => {
    const companyA = await insertCompany();
    const companyB = await insertCompany();
    const agentA = await insertAgent(companyA);
    const revisionAt = new Date("2026-08-21T09:00:00.000Z");
    const [card] = await db
      .insert(approvals)
      .values({
        companyId: companyA,
        requestedByAgentId: agentA,
        type: "request_board_approval",
        status: "revision_requested",
        payload: {},
        createdAt: new Date(revisionAt.getTime() - 3_600_000),
        decidedAt: revisionAt,
      })
      .returning();
    await db.insert(activityLog).values({
      companyId: companyA,
      actorType: "user",
      actorId: "board-user",
      action: "approval.revision_requested",
      entityType: "approval",
      entityId: card!.id,
      createdAt: revisionAt,
    });
    // A later board decision elsewhere must not leak into company A's agent clock.
    await insertApproval({
      companyId: companyB,
      status: "approved",
      createdAt: new Date(NOW.getTime() - 7_200_000),
      decidedAt: new Date(NOW.getTime() - 3_600_000),
    });

    await approvalService(db).resubmit(card!.id);
    const [row] = await db.select().from(approvals).where(eq(approvals.id, card!.id));
    expect(row!.status).toBe("pending");
    expect(row!.decidedAt).toBeNull();

    await refreshApprovalQueueMetrics(db, NOW);
    const { body } = await renderMetrics();

    expect(
      series(body, APPROVAL_LAST_DECISION_TIMESTAMP_METRIC, { company_id: companyA, ...agent }),
    ).toBe(revisionAt.getTime() / 1000);
    expect(series(body, APPROVAL_LAST_DECISION_TIMESTAMP_METRIC, { company_id: companyA, ...board })).toBeNull();
    expect(series(body, APPROVAL_LAST_DECISION_TIMESTAMP_METRIC, { company_id: companyB, ...agent })).toBeNull();
  });

  // Silence is not health: a failed refresh must not publish a healthy-looking
  // empty queue. The gauges keep their last real values and the freshness gate
  // goes to 0, which is what makes the stale sample ineligible for the alert.
  it("flags the refresh as failed without zeroing the last good sample", async () => {
    const companyId = await insertCompany();
    await insertApproval({
      companyId,
      status: "pending",
      createdAt: new Date(NOW.getTime() - 600_000),
    });
    await refreshApprovalQueueMetrics(db, NOW);

    const brokenDb = {
      select: () => {
        throw new Error("connection terminated");
      },
    } as unknown as ReturnType<typeof createDb>;

    await expect(refreshApprovalQueueMetrics(brokenDb, NOW)).rejects.toThrow(
      "connection terminated",
    );
    const { body } = await renderMetrics();

    expect(body).toContain(`${APPROVAL_QUEUE_METRICS_REFRESH_SUCCESS_METRIC} 0`);
    expect(series(body, APPROVALS_PENDING_METRIC, { ...board, type: "request_board_approval", gated: "false" })).toBe(1);
    expect(series(body, APPROVAL_OLDEST_PENDING_AGE_METRIC, { ...board, type: "request_board_approval", gated: "false" })).toBe(600);
  });
});
