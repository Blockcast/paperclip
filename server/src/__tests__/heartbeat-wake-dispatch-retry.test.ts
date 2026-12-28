// BLO-14395: webhook-triggered wakes (github-webhook.ts) call heartbeat.wakeup()
// synchronously and always 200 the delivery back to GitHub regardless of the
// dispatch outcome, so GitHub never redelivers on our behalf. Before this fix,
// any exception out of enqueueWakeup for a webhook wake was logged and dropped
// forever with no retry and no durable record -- a transient hiccup silently
// ate a review request (or any other webhook-driven wake) with nothing left to
// investigate or recover. These tests cover the two halves of the fix:
//   - wakeupWithDispatchRetry: business-rule HttpErrors (already durably
//     logged via writeSkippedRequest) pass straight through with no added
//     retry delay and no `dispatch_failed` record; only a genuinely
//     unexpected (non-HttpError) failure gets retried and, on exhaustion,
//     durably recorded.
//   - reconcileFailedWakeDispatches: the periodic sweep that retries
//     `dispatch_failed` rows, recovering them once the underlying condition
//     clears, or marking them `dispatch_superseded` if a retry now resolves
//     into a business-rule outcome instead.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../middleware/logger.js";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import {
  CCROTATE_CAPACITY_RETRY_REASON,
  GITHUB_REVIEW_DELIVERY_COUNT_KEY,
  JOB_FAILED_HEARTBEAT_RETRY_REASON,
  heartbeatService,
} from "../services/heartbeat.js";
import {
  GITHUB_REVIEW_REQUEST_DEAD_LETTER_UNRESOLVED_METRIC,
  GITHUB_REVIEW_REQUEST_DELIVERY_METRIC,
  GITHUB_REVIEW_REQUEST_SUPPRESSION_METRIC,
  WAKE_REDELIVERY_SUPPRESSED_METRIC,
  __resetMetricsForTest,
  getMetricsRegistry,
  recordGithubReviewRequestDelivery,
} from "../services/metrics.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { truncateCompanyScopedTestState } from "./helpers/truncate-company-scoped-test-state.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres wake-dispatch-retry tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("heartbeat wake dispatch retry (BLO-14395)", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-wake-dispatch-retry-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db, { skipQueuedRunDispatch: true });
  });

  afterEach(async () => {
    await truncateCompanyScopedTestState(db);
  });

  // BLO-18859: the delivery counter is process-global, so each test starts from
  // a clean registry rather than inheriting another test's increments.
  beforeEach(() => {
    __resetMetricsForTest();
  });

  /**
   * Sum {@link GITHUB_REVIEW_REQUEST_DELIVERY_METRIC} across every `reason`
   * series for one funnel state. Summing (rather than reading a single series)
   * keeps these assertions independent of which wake reason the fixture used
   * and of the zero-initialized grid.
   */
  async function deliveryCount(state: string): Promise<number> {
    const metric = getMetricsRegistry().getSingleMetric(GITHUB_REVIEW_REQUEST_DELIVERY_METRIC);
    expect(metric, `${GITHUB_REVIEW_REQUEST_DELIVERY_METRIC} must be registered`).toBeTruthy();
    const data = (await metric!.get()) as { values: Array<{ labels: Record<string, string>; value: number }> };
    return data.values
      .filter((entry) => entry.labels.state === state)
      .reduce((sum, entry) => sum + entry.value, 0);
  }

  /**
   * Sum {@link GITHUB_REVIEW_REQUEST_SUPPRESSION_METRIC} for one suppression
   * cause, or across every cause when `cause` is omitted. The all-causes sum is
   * what pins the cross-counter invariant these two metrics exist to keep:
   * `sum(suppression_total) == delivery_total{state="suppressed"}`.
   */
  async function suppressionCount(cause?: string): Promise<number> {
    const metric = getMetricsRegistry().getSingleMetric(GITHUB_REVIEW_REQUEST_SUPPRESSION_METRIC);
    expect(metric, `${GITHUB_REVIEW_REQUEST_SUPPRESSION_METRIC} must be registered`).toBeTruthy();
    const data = (await metric!.get()) as { values: Array<{ labels: Record<string, string>; value: number }> };
    return data.values
      .filter((entry) => cause === undefined || entry.labels.cause === cause)
      .reduce((sum, entry) => sum + entry.value, 0);
  }

  /**
   * Wrap a drizzle db so the next `failures` inserts throw a plain Error —
   * the non-HttpError class that wakeupWithDispatchRetry treats as a transient
   * dispatch failure and retries. `enqueueWakeup` performs its durable write
   * inside `db.transaction`, so the transaction callback's `tx` is wrapped too;
   * intercepting only the outer db would never see the insert that matters.
   *
   * `failures: 1` models a transient blip (first attempt fails, retry
   * succeeds); a large value models a hard outage that exhausts the chain.
   *
   * `transactionsOnly` fails only inserts made through a transaction's `tx`,
   * leaving the outer db healthy. That is the fault where enqueueWakeup's
   * transaction fails but wakeupWithDispatchRetry's safety-net insert (on the
   * outer db) still lands; without it the safety net fails too.
   */
  function dbWithFailingInserts(
    target: typeof db,
    failures: number,
    makeError: () => unknown = () => new Error("simulated transient dispatch failure (BLO-18859)"),
    { transactionsOnly = false }: { transactionsOnly?: boolean } = {},
  ) {
    let remaining = failures;
    const wrap = (obj: object, inTransaction: boolean): typeof db => new Proxy(obj, {
      get(rawTarget, prop) {
        if (prop === "insert" && (inTransaction || !transactionsOnly)) {
          return (...args: unknown[]) => {
            if (remaining > 0) {
              remaining -= 1;
              throw makeError();
            }
            return (rawTarget as Record<string, (...a: unknown[]) => unknown>).insert(...args);
          };
        }
        if (prop === "transaction") {
          return (callback: (tx: unknown) => unknown, ...rest: unknown[]) =>
            (rawTarget as Record<string, (...a: unknown[]) => unknown>).transaction(
              (tx: object) => callback(wrap(tx, true)),
              ...rest,
            );
        }
        const value = Reflect.get(rawTarget, prop);
        // Bind to the raw target, not the proxy: drizzle methods reach for
        // private internals and break if `this` is the Proxy.
        return typeof value === "function" ? value.bind(rawTarget) : value;
      },
    }) as unknown as typeof db;
    return wrap(target as unknown as object, false);
  }

  /**
   * BLO-18877: the exact shape drizzle surfaces for a failed write -- a
   * "Failed query" wrapper with every bind param inlined, and the SQLSTATE
   * reachable only through `.cause`. Persisting the wrapper's `message` raw
   * (what both dispatch failure records used to do) keeps the params and
   * drops the one field that explains the failure.
   *
   * The statement is the one from the 2026-07-23 dead letters this fixes. The
   * SQLSTATE on it is REPRESENTATIVE, not a claim about that incident: a
   * foreign-key violation exercises both halves of what gets rendered (code AND
   * constraint name). The real cause of those rows is not recoverable -- which
   * is the whole point of this fix -- and is in fact unlikely to have been
   * 23503, since the checkout takes `SELECT ... FOR UPDATE` on the
   * `heartbeat_runs` row and bails unless it is `running`, so the FK referent
   * provably exists inside that transaction.
   */
  const DEAD_LETTER_BIND_PARAM = "0bd09565-bf06-4ee2-bbcd-5f9ede813348";
  function makeDrizzlePgError() {
    const cause = Object.assign(new Error("insert or update on table \"issues\" violates foreign key constraint"), {
      code: "23503",
      constraint: "issues_execution_run_id_heartbeat_runs_id_fk",
      table: "issues",
      detail: "Key (execution_run_id)=(dbc2ea65-d76b-4826-a4d7-bd9c4b8972eb) is not present in table \"heartbeat_runs\".",
    });
    return Object.assign(
      new Error(
        'Failed query: update "issues" set "execution_run_id" = $1, "execution_agent_name_key" = $2, '
        + '"execution_locked_at" = $3, "updated_at" = $4 where "issues"."id" = $5\n'
        + `params: dbc2ea65-d76b-4826-a4d7-bd9c4b8972eb,devops,2026-07-23T09:52:40.425Z,2026-07-23T09:52:40.425Z,${DEAD_LETTER_BIND_PARAM}`,
      ),
      { cause },
    );
  }

  const GITHUB_REVIEW_PAYLOAD = {
    taskKey: "pr_review:blockcast/paperclip#18859",
    source: "github",
    reviewKind: "pr_review",
  } as const;

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompanyAndAgent(opts?: { agentStatus?: string; companyStatus?: string }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Test",
      issuePrefix: "BLO",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
      ...(opts?.companyStatus ? { status: opts.companyStatus } : {}),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Ally",
      role: "engineer",
      status: opts?.agentStatus ?? "idle",
      adapterType: "claude_k8s",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return { companyId, agentId };
  }

  it("still enqueues normally on the happy path (no behavior change when nothing fails)", async () => {
    const { agentId } = await seedCompanyAndAgent();
    const run = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "github_pr_opened",
      payload: { taskKey: "pr_review:blockcast/test#1" },
    });
    expect(run).not.toBeNull();

    const dispatchFailedRows = await db
      .select()
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "dispatch_failed")));
    expect(dispatchFailedRows).toHaveLength(0);
  });

  it("durably skips a recovery wake when issue ownership changes before enqueueWakeup locks it", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    const expectedLockOwnerState = {
      executionRunId: null,
      checkoutRunId: null,
      assigneeAgentId: agentId,
    };

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Ownership changes before recovery wake",
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: null,
      executionRunId: null,
    });

    const racingHeartbeat = heartbeatService(db, {
      skipQueuedRunDispatch: true,
      beforeIssueWakeLockForTest: async ({ issueId: lockingIssueId }) => {
        expect(lockingIssueId).toBe(issueId);
        await db
          .update(issues)
          .set({ assigneeAgentId: null, updatedAt: new Date() })
          .where(eq(issues.id, issueId));
      },
    });

    const run = await racingHeartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_assignment_recovery",
      payload: { issueId },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assignment_recovery" },
      expectedLockOwnerState,
    });

    expect(run).toBeNull();
    const skippedRows = await db
      .select({ reason: agentWakeupRequests.reason })
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.companyId, companyId),
        eq(agentWakeupRequests.agentId, agentId),
        eq(agentWakeupRequests.status, "skipped"),
      ));
    expect(skippedRows).toEqual([{ reason: "issue_execution_ownership_changed" }]);

    const issueRuns = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
    expect(issueRuns).toHaveLength(0);
  });

  it("passes a business-rule HttpError straight through with no retry delay and no durable dispatch_failed record", async () => {
    const { agentId } = await seedCompanyAndAgent({ agentStatus: "paused" });

    const startedAt = Date.now();
    await expect(
      heartbeat.wakeup(agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "github_pr_opened",
      }),
    ).rejects.toMatchObject({ status: 409 });
    const elapsedMs = Date.now() - startedAt;
    // The bounded in-process retry backoff is 300ms + 1200ms; a paused-agent
    // conflict must bypass it entirely (HttpErrors are never retried).
    expect(elapsedMs).toBeLessThan(1000);

    const dispatchFailedRows = await db
      .select()
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "dispatch_failed")));
    expect(dispatchFailedRows).toHaveLength(0);

    // enqueueWakeup's own gate durably records the business-rule skip.
    const skippedRows = await db
      .select()
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "skipped")));
    expect(skippedRows.length).toBeGreaterThan(0);
  });

  it("retries a genuinely unexpected (non-HttpError) dispatch failure and persists a durable dispatch_failed record on exhaustion", async () => {
    const { agentId } = await seedCompanyAndAgent();

    // A circular payload cannot be JSON-serialized by the underlying pg
    // driver -- a deterministic, non-HttpError failure deep inside
    // enqueueWakeup's insert, standing in for a transient DB hiccup.
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(
      heartbeat.wakeup(agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "github_pr_review_requested",
        payload: circular,
      }),
    ).rejects.toThrow();

    const dispatchFailedRows = await db
      .select()
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "dispatch_failed")));
    expect(dispatchFailedRows).toHaveLength(1);
    const row = dispatchFailedRows[0]!;
    expect(row.reason).toBe("github_pr_review_requested");
    const dispatchRetry = (row.payload as Record<string, unknown>).dispatchRetry as Record<string, unknown>;
    expect(dispatchRetry.attempts).toBe(0);
    expect(typeof dispatchRetry.nextAttemptAt).toBe("string");
    expect(dispatchRetry.originalOpts).toMatchObject({ reason: "github_pr_review_requested" });
  });

  it("reconcileFailedWakeDispatches recovers a dispatch_failed row once the underlying condition clears", async () => {
    const { agentId } = await seedCompanyAndAgent();
    const wakeupRequestId = randomUUID();
    const now = new Date();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId: (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!.companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "github_pr_opened",
      payload: {
        dispatchRetry: {
          attempts: 1,
          nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
          originalOpts: {
            source: "automation",
            triggerDetail: "system",
            reason: "github_pr_opened",
            payload: { taskKey: "pr_review:blockcast/test#42" },
          },
        },
      },
      status: "dispatch_failed",
    });

    const result = await heartbeat.reconcileFailedWakeDispatches(now);
    expect(result.recovered).toBe(1);

    const [updated] = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    expect(updated?.status).toBe("dispatch_recovered");

    const queuedRows = await db
      .select()
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "queued")));
    expect(queuedRows.length).toBeGreaterThan(0);
  });

  it("reconcileFailedWakeDispatches leaves a not-yet-due row untouched", async () => {
    const { agentId, companyId } = await seedCompanyAndAgent();
    const wakeupRequestId = randomUUID();
    const now = new Date();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "github_pr_opened",
      payload: {
        dispatchRetry: {
          attempts: 1,
          nextAttemptAt: new Date(now.getTime() + 60_000).toISOString(),
          originalOpts: { source: "automation", triggerDetail: "system", reason: "github_pr_opened" },
        },
      },
      status: "dispatch_failed",
    });

    const result = await heartbeat.reconcileFailedWakeDispatches(now);
    expect(result.recovered).toBe(0);
    expect(result.superseded).toBe(0);
    expect(result.exhausted).toBe(0);
    expect(result.stillFailing).toBe(0);

    const [row] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeupRequestId));
    expect(row?.status).toBe("dispatch_failed");
  });

  it("reconcileFailedWakeDispatches marks a row dispatch_superseded when the retry now resolves to a business-rule outcome", async () => {
    const { agentId, companyId } = await seedCompanyAndAgent({ agentStatus: "paused" });
    const wakeupRequestId = randomUUID();
    const now = new Date();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "github_pr_opened",
      payload: {
        dispatchRetry: {
          attempts: 1,
          nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
          originalOpts: { source: "automation", triggerDetail: "system", reason: "github_pr_opened" },
        },
      },
      status: "dispatch_failed",
    });

    const result = await heartbeat.reconcileFailedWakeDispatches(now);
    expect(result.superseded).toBe(1);

    const [row] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeupRequestId));
    expect(row?.status).toBe("dispatch_superseded");
  });

  // BLO-18859: the four-state delivery counter. These assert the two states
  // that live on the heartbeat side of the funnel (`retried`, `dead_lettered`);
  // `received`/`queued` are emitted by the receiver route and covered in
  // github-webhook.test.ts.
  describe("GitHub review-request delivery counters (BLO-18859)", () => {
    it("counts one `retried` per re-dispatch attempt and does not dead-letter while a durable row survives", async () => {
      const { agentId } = await seedCompanyAndAgent();
      const circular: Record<string, unknown> = { ...GITHUB_REVIEW_PAYLOAD };
      circular.self = circular;

      await expect(
        heartbeat.wakeup(agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "github_pr_review_requested",
          payload: circular,
        }),
      ).rejects.toThrow();

      // The in-process backoff is [300ms, 1200ms] => two re-dispatch attempts
      // after the initial one. Pinning 2 (not >= 1) catches an off-by-one that
      // double-counts the first attempt as a retry.
      expect(await deliveryCount("retried")).toBe(2);
      // A durable dispatch_failed row exists, so reconciliation still owns this
      // wake — it is retry-pending, NOT terminally lost.
      expect(await deliveryCount("dead_lettered")).toBe(0);
      const failedRows = await db
        .select()
        .from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "dispatch_failed")));
      expect(failedRows).toHaveLength(1);
    });

    it("counts `coalesced` when a review request merges into an existing queued run (BLO-31961)", async () => {
      const { agentId } = await seedCompanyAndAgent();
      const wake = () =>
        heartbeat.wakeup(agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "github_pr_review_requested",
          payload: GITHUB_REVIEW_PAYLOAD,
        });
      const first = await wake();
      expect(await deliveryCount("coalesced")).toBe(0);
      const second = await wake();
      expect(second?.id).toBe(first?.id);
      expect(await deliveryCount("coalesced")).toBe(1);
    });

    it("leaves the counter untouched for a non-GitHub wake that fails the same way", async () => {
      const { agentId } = await seedCompanyAndAgent();
      // Same failure, but no source/reviewKind markers: wakeupWithDispatchRetry
      // is the generic wake path, so without scoping this would count every
      // issue-assigned and monitor wake as a review-request delivery.
      const circular: Record<string, unknown> = { taskKey: "issue:BLO-1" };
      circular.self = circular;

      await expect(
        heartbeat.wakeup(agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "issue_assigned",
          payload: circular,
        }),
      ).rejects.toThrow();

      expect(await deliveryCount("retried")).toBe(0);
      expect(await deliveryCount("dead_lettered")).toBe(0);
    });

    it("counts exactly one `retried` for a transient failure that recovers, with no duplicate run", async () => {
      const { agentId, companyId } = await seedCompanyAndAgent();
      const wakeupRequestId = randomUUID();
      const now = new Date();
      // A due dispatch_failed row is exactly what a transient dispatch failure
      // leaves behind; one reconcile pass is one re-dispatch attempt.
      await db.insert(agentWakeupRequests).values({
        id: wakeupRequestId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "github_pr_review_requested",
        payload: {
          dispatchRetry: {
            attempts: 1,
            nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
            originalOpts: {
              source: "automation",
              triggerDetail: "system",
              reason: "github_pr_review_requested",
              payload: GITHUB_REVIEW_PAYLOAD,
            },
          },
        },
        status: "dispatch_failed",
      });

      const result = await heartbeat.reconcileFailedWakeDispatches(now);
      expect(result.recovered).toBe(1);
      expect(result.exhausted).toBe(0);

      expect(await deliveryCount("retried")).toBe(1);
      expect(await deliveryCount("dead_lettered")).toBe(0);
      // The delivery reached the queued state, just via the reconciler rather
      // than inline — so the funnel closes instead of showing phantom loss.
      expect(await deliveryCount("queued")).toBe(1);

      const [reconciled] = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeupRequestId));
      expect(reconciled?.status).toBe("dispatch_recovered");

      // "No duplicate run": the recovery produced exactly one queued wake, not
      // one per retry attempt.
      const queuedRows = await db
        .select()
        .from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "queued")));
      expect(queuedRows).toHaveLength(1);
    });

    it("marks a scheduling-gate-declined re-dispatch superseded, not recovered, and counts suppressed instead of queued", async () => {
      // A paused company makes the reconciler's enqueueWakeup call resolve
      // *null* instead of throwing. The pre-fix code treated any non-throwing
      // return as success: it stamped `dispatch_recovered` and incremented
      // `queued`, so a permanently undelivered review read as recovered and the
      // funnel invariant (received = queued + suppressed + dead_lettered +
      // in-flight) silently balanced on a run that never existed.
      const { agentId, companyId } = await seedCompanyAndAgent({ companyStatus: "paused" });
      const wakeupRequestId = randomUUID();
      const now = new Date();
      await db.insert(agentWakeupRequests).values({
        id: wakeupRequestId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "github_pr_review_requested",
        payload: {
          dispatchRetry: {
            attempts: 1,
            nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
            originalOpts: {
              source: "automation",
              triggerDetail: "system",
              reason: "github_pr_review_requested",
              payload: GITHUB_REVIEW_PAYLOAD,
            },
          },
        },
        status: "dispatch_failed",
      });

      const result = await heartbeat.reconcileFailedWakeDispatches(now);
      expect(result.recovered).toBe(0);
      expect(result.superseded).toBe(1);
      expect(result.exhausted).toBe(0);

      // The pass itself is still a re-dispatch attempt, so `retried` moves.
      expect(await deliveryCount("retried")).toBe(1);
      // ...but the delivery did NOT reach the queued state.
      expect(await deliveryCount("queued")).toBe(0);
      expect(await deliveryCount("suppressed")).toBe(1);
      // The cause is the literal skip reason enqueueWakeup wrote on the durable
      // skipped row, so an operator can join the firing series straight back to
      // `agent_wakeup_requests where status = 'skipped'`. A paused company is an
      // EXPECTED decline, so this cause is excluded from the outage alert.
      expect(await suppressionCount("company.inactive")).toBe(1);
      expect(await suppressionCount()).toBe(1);
      // Suppressed is a deliberate decline, not a dispatch failure.
      expect(await deliveryCount("dead_lettered")).toBe(0);

      const [reconciled] = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeupRequestId));
      expect(reconciled?.status).toBe("dispatch_superseded");

      // No run was queued for this agent by the recovery attempt.
      const queuedRows = await db
        .select()
        .from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "queued")));
      expect(queuedRows).toHaveLength(0);
    });

    it("dead-letters exactly once when the retry chain exhausts, alongside exactly one dispatch_failed_exhausted row", async () => {
      const { agentId, companyId } = await seedCompanyAndAgent();
      const wakeupRequestId = randomUUID();
      const now = new Date();
      // attempts: 4 => this pass computes attempts = 5 = DISPATCH_RETRY_MAX_ATTEMPTS,
      // so it is the pass that exhausts the chain.
      await db.insert(agentWakeupRequests).values({
        id: wakeupRequestId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "github_pr_review_requested",
        payload: {
          dispatchRetry: {
            attempts: 4,
            nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
            originalOpts: {
              source: "automation",
              triggerDetail: "system",
              reason: "github_pr_review_requested",
              payload: GITHUB_REVIEW_PAYLOAD,
            },
          },
        },
        status: "dispatch_failed",
      });

      // Seeded with the real db above; the reconcile pass runs against a db
      // whose inserts all fail, so the re-dispatch throws a non-HttpError while
      // the status update itself still commits.
      const failingHeartbeat = heartbeatService(dbWithFailingInserts(db, Number.MAX_SAFE_INTEGER), {
        skipQueuedRunDispatch: true,
      });
      const result = await failingHeartbeat.reconcileFailedWakeDispatches(now);
      expect(result.exhausted).toBe(1);
      expect(result.recovered).toBe(0);

      expect(await deliveryCount("dead_lettered")).toBe(1);
      // The exhausting pass is still a re-dispatch attempt.
      expect(await deliveryCount("retried")).toBe(1);

      const exhaustedRows = await db
        .select()
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.agentId, agentId),
            eq(agentWakeupRequests.status, "dispatch_failed_exhausted"),
          ),
        );
      expect(exhaustedRows).toHaveLength(1);
      expect(exhaustedRows[0]!.id).toBe(wakeupRequestId);
    });

    // BLO-18877: the dead-letter queue's only three occupants (2026-07-23) each
    // recorded the failing SQL and its bind params and nothing else, so the
    // incident could never be classified -- constraint violation, lock timeout
    // and serialization failure are indistinguishable from that text. Both
    // records a failed dispatch leaves behind are pinned here.
    it("records the driver SQLSTATE, not the bind params, when the exhausting failure is a db error", async () => {
      const { agentId, companyId } = await seedCompanyAndAgent();
      const wakeupRequestId = randomUUID();
      const now = new Date();
      await db.insert(agentWakeupRequests).values({
        id: wakeupRequestId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "github_pr_review_submitted",
        payload: {
          dispatchRetry: {
            attempts: 4,
            nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
            originalOpts: {
              source: "automation",
              triggerDetail: "system",
              reason: "github_pr_review_submitted",
              payload: GITHUB_REVIEW_PAYLOAD,
            },
          },
        },
        status: "dispatch_failed",
      });

      const failingHeartbeat = heartbeatService(
        dbWithFailingInserts(db, Number.MAX_SAFE_INTEGER, makeDrizzlePgError),
        { skipQueuedRunDispatch: true },
      );
      const result = await failingHeartbeat.reconcileFailedWakeDispatches(now);
      expect(result.exhausted).toBe(1);

      const exhaustedRows = await db
        .select()
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.agentId, agentId),
            eq(agentWakeupRequests.status, "dispatch_failed_exhausted"),
          ),
        );
      // AC3: one exhausted delivery still yields exactly one terminal row.
      expect(exhaustedRows).toHaveLength(1);

      const error = exhaustedRows[0]!.error ?? "";
      expect(error).toContain("SQLSTATE 23503");
      expect(error).toContain("issues_execution_run_id_heartbeat_runs_id_fk");
      // The params are the part that made the original rows unreadable (and in
      // the BLO-19085 case 605KB long); they must not survive into the column.
      expect(error).not.toContain(DEAD_LETTER_BIND_PARAM);
    });

    it("records the driver SQLSTATE on the reconciler re-arm's lastError, which the exhausted row keeps", async () => {
      const { agentId, companyId } = await seedCompanyAndAgent();
      const wakeupRequestId = randomUUID();
      const now = new Date();
      await db.insert(agentWakeupRequests).values({
        id: wakeupRequestId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "github_pr_review_submitted",
        payload: {
          dispatchRetry: {
            // attempts: 2 => this pass computes 3 < DISPATCH_RETRY_MAX_ATTEMPTS and re-arms.
            attempts: 2,
            nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
            originalOpts: {
              source: "automation",
              triggerDetail: "system",
              reason: "github_pr_review_submitted",
              payload: GITHUB_REVIEW_PAYLOAD,
            },
          },
        },
        status: "dispatch_failed",
      });

      const failingHeartbeat = heartbeatService(
        dbWithFailingInserts(db, Number.MAX_SAFE_INTEGER, makeDrizzlePgError),
        { skipQueuedRunDispatch: true },
      );
      const result = await failingHeartbeat.reconcileFailedWakeDispatches(now);
      expect(result.stillFailing).toBe(1);

      const [row] = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeupRequestId));
      expect(row!.status).toBe("dispatch_failed");
      const retryState = (row!.payload as { dispatchRetry?: { lastError?: string } } | null)?.dispatchRetry;
      // The terminal write sets only `error`, so this payload field survives
      // onto the dispatch_failed_exhausted row; it must not carry the params.
      expect(retryState?.lastError ?? "").toContain("SQLSTATE 23503");
      expect(retryState?.lastError ?? "").not.toContain(DEAD_LETTER_BIND_PARAM);
    });

    it("records the driver SQLSTATE on the inline safety-net row's lastError", async () => {
      const { agentId } = await seedCompanyAndAgent();
      const failingHeartbeat = heartbeatService(
        dbWithFailingInserts(db, Number.MAX_SAFE_INTEGER, makeDrizzlePgError, { transactionsOnly: true }),
        { skipQueuedRunDispatch: true },
      );

      // Every enqueue attempt fails inside enqueueWakeup's transaction, so the
      // chain exhausts and falls through to the safety-net insert on the outer
      // db, which `transactionsOnly` leaves healthy. wakeupWithDispatchRetry
      // then rethrows the last dispatch error to its caller (the same contract
      // the exhaustion tests above pin with `.rejects`), with the driver code
      // still on `.cause`.
      await expect(
        failingHeartbeat.wakeup(agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "github_pr_review_submitted",
          payload: GITHUB_REVIEW_PAYLOAD,
        }),
      ).rejects.toMatchObject({ cause: { code: "23503" } });

      const rows = await db
        .select()
        .from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "dispatch_failed")));
      expect(rows).toHaveLength(1);
      const retryState = (rows[0]!.payload as { dispatchRetry?: { lastError?: string } }).dispatchRetry;
      expect(retryState?.lastError ?? "").toContain("SQLSTATE 23503");
      expect(retryState?.lastError ?? "").not.toContain(DEAD_LETTER_BIND_PARAM);
    });

    // The two HttpError holes Ally's review of 901a4009 found. Both are
    // *durable business-rule skips*: enqueueWakeup writes a status="skipped" row
    // and then throws, so the delivery is terminally undelivered while the
    // pre-fix accounting -- which only handled `enqueueWakeup` resolving null --
    // left it at `received = 1` with no terminal state, forever. The funnel
    // invariant `received == queued + suppressed + dead_lettered` is the thing
    // being restored here, so each test pins the whole terminal row, not just
    // the state that moved.
    describe("terminal HttpError refusals (BLO-18859 review follow-up)", () => {
      it("counts `suppressed` when the agent goes non-invokable during inline dispatch", async () => {
        // A paused agent makes getAgentInvokability decline: enqueueWakeup
        // writes the durable agent.not_invokable skipped row and then throws a
        // 409. wakeupWithDispatchRetry rethrows an HttpError without retrying,
        // so the *only* record of this delivery's fate used to be that row.
        const { agentId } = await seedCompanyAndAgent({ agentStatus: "paused" });

        await expect(
          heartbeat.wakeup(agentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "github_pr_review_submitted",
            payload: GITHUB_REVIEW_PAYLOAD,
          }),
        ).rejects.toThrow();

        expect(await deliveryCount("suppressed")).toBe(1);
        // Labelled with the real gate, not a generic bucket -- this is what the
        // outage alert filters on, and `agent.not_invokable` is an expected
        // decline (an operator paused the reviewer) so it must NOT page.
        expect(await suppressionCount("agent.not_invokable")).toBe(1);
        expect(await suppressionCount()).toBe(1);
        // An HttpError is a business-rule refusal, never a transient dispatch
        // failure: nothing is retried and nothing is dead-lettered.
        expect(await deliveryCount("retried")).toBe(0);
        expect(await deliveryCount("dead_lettered")).toBe(0);
        expect(await deliveryCount("queued")).toBe(0);

        // The durable evidence the cause label points at.
        const skipped = await db
          .select()
          .from(agentWakeupRequests)
          .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "skipped")));
        expect(skipped).toHaveLength(1);
        expect(skipped[0]!.reason).toBe("agent.not_invokable");
        // No run was queued for a delivery that reported as suppressed.
        const queuedRows = await db
          .select()
          .from(agentWakeupRequests)
          .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "queued")));
        expect(queuedRows).toHaveLength(0);
      });

      it("falls back to `dispatch_rejected` when the refusal wrote no durable skipped row", async () => {
        // An unresolvable agent throws notFound before any gate can write a
        // skipped row, so there is no reason to read off the sink. The delivery
        // is still terminal, and `dispatch_rejected` IS pageable: the receiver
        // resolved a reviewer that the dispatch path then refused, which no
        // amount of waiting fixes.
        await expect(
          heartbeat.wakeup(randomUUID(), {
            source: "automation",
            triggerDetail: "system",
            reason: "github_pr_review_submitted",
            payload: GITHUB_REVIEW_PAYLOAD,
          }),
        ).rejects.toThrow();

        expect(await deliveryCount("suppressed")).toBe(1);
        expect(await suppressionCount("dispatch_rejected")).toBe(1);
        expect(await suppressionCount()).toBe(1);
        expect(await deliveryCount("dead_lettered")).toBe(0);
        expect(await deliveryCount("retried")).toBe(0);
      });

      it("counts `suppressed` when the agent goes non-invokable before reconciliation", async () => {
        // Same refusal, other dispatch site: the reconciler's HttpError branch
        // stamps dispatch_superseded, which its own query never picks up again.
        // Terminal, and previously uncounted.
        const { agentId, companyId } = await seedCompanyAndAgent({ agentStatus: "paused" });
        const wakeupRequestId = randomUUID();
        const now = new Date();
        await db.insert(agentWakeupRequests).values({
          id: wakeupRequestId,
          companyId,
          agentId,
          source: "automation",
          triggerDetail: "system",
          reason: "github_pr_review_submitted",
          payload: {
            dispatchRetry: {
              attempts: 1,
              nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
              originalOpts: {
                source: "automation",
                triggerDetail: "system",
                reason: "github_pr_review_submitted",
                payload: GITHUB_REVIEW_PAYLOAD,
              },
            },
          },
          status: "dispatch_failed",
        });

        const warn = vi.spyOn(logger, "warn");
        let result: Awaited<ReturnType<typeof heartbeat.reconcileFailedWakeDispatches>>;
        let warnCalls: unknown[][];
        try {
          result = await heartbeat.reconcileFailedWakeDispatches(now);
        } finally {
          // Snapshot before restore: mockRestore() clears mock.calls in Vitest 4.
          warnCalls = [...warn.mock.calls];
          warn.mockRestore();
        }
        expect(result.superseded).toBe(1);
        expect(result.recovered).toBe(0);
        expect(result.exhausted).toBe(0);
        // BLO-48170: the rejection must be attributable from logs alone.
        expect(warnCalls).toContainEqual([
          expect.objectContaining({ wakeupRequestId, taskKey: GITHUB_REVIEW_PAYLOAD.taskKey }),
          expect.stringContaining("redelivery rejected"),
        ]);

        // The pass is a re-dispatch attempt, so `retried` still moves...
        expect(await deliveryCount("retried")).toBe(1);
        // ...and now the terminal outcome is recorded too.
        expect(await deliveryCount("suppressed")).toBe(1);
        expect(await suppressionCount("agent.not_invokable")).toBe(1);
        expect(await deliveryCount("queued")).toBe(0);
        expect(await deliveryCount("dead_lettered")).toBe(0);

        const [reconciled] = await db
          .select()
          .from(agentWakeupRequests)
          .where(eq(agentWakeupRequests.id, wakeupRequestId));
        expect(reconciled?.status).toBe("dispatch_superseded");
      });

      it("leaves both counters untouched for a non-GitHub wake refused the same way", async () => {
        // The scoping guard, on the new code path: without it every paused-agent
        // issue-assigned and monitor wake in the fleet would show up as a
        // suppressed review-request delivery.
        const { agentId } = await seedCompanyAndAgent({ agentStatus: "paused" });

        await expect(
          heartbeat.wakeup(agentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "issue_assigned",
            payload: { taskKey: "issue:BLO-1" },
          }),
        ).rejects.toThrow();

        expect(await deliveryCount("suppressed")).toBe(0);
        expect(await suppressionCount()).toBe(0);
      });
    });

    // The provider-capacity gate is the one `return null` out of enqueueWakeup
    // that is NOT a durable skip: it commits a `heartbeat_runs` row with
    // status="scheduled_retry" and the scheduler re-drives the wake when
    // capacity returns. Counting it as terminal `suppressed` claims a review
    // was permanently declined when it is merely late, and because it writes no
    // skipped row its cause falls through to `other` — which the
    // suppression-outage alert pages on. A provider rate-limit would therefore
    // page as "reviews are being dropped".
    describe("provider-capacity deferral is late, not lost", () => {
      /** heartbeatService with the injectable penstock gate forced to deny. */
      function heartbeatWithCapacityDenied() {
        return heartbeatService(db, {
          skipQueuedRunDispatch: true,
          penstockAvailabilityGate: {
            async checkAdapter() {
              return {
                allow: false as const,
                provider: "anthropic" as const,
                reason: "penstock.model_capacity_unavailable" as const,
                model: "claude-opus-4-8",
                probePath: "capacity" as const,
                resumeAt: null,
                retryAfterSeconds: 60,
              };
            },
            _resetForTesting() {},
          },
        });
      }

      async function insertDueGithubReviewRetryRun(input: {
        companyId: string;
        agentId: string;
        issueId: string;
      }) {
        const runId = randomUUID();
        const now = new Date();
        await db.insert(heartbeatRuns).values({
          id: runId,
          companyId: input.companyId,
          agentId: input.agentId,
          invocationSource: "automation",
          triggerDetail: "system",
          status: "scheduled_retry",
          scheduledRetryAt: new Date(now.getTime() - 60_000),
          scheduledRetryReason: JOB_FAILED_HEARTBEAT_RETRY_REASON,
          scheduledRetryAttempt: 0,
          contextSnapshot: {
            issueId: input.issueId,
            taskKey: GITHUB_REVIEW_PAYLOAD.taskKey,
            wakeReason: "github_pr_review_submitted",
            githubReviewWakeReason: "github_pr_review_submitted",
            [GITHUB_REVIEW_DELIVERY_COUNT_KEY]: 1,
          },
        });
        await db.insert(issues).values({
          id: input.issueId,
          companyId: input.companyId,
          title: "Retry target",
          status: "in_progress",
          priority: "high",
          assigneeAgentId: input.agentId,
          executionRunId: runId,
          executionAgentNameKey: "ally",
          executionLockedAt: now,
        });
        recordGithubReviewRequestDelivery({ state: "deferred", reason: "github_pr_review_submitted" });
        return runId;
      }

      it("counts `deferred`, not `suppressed`, and never lands on an alerting cause", async () => {
        const { agentId } = await seedCompanyAndAgent();

        const run = await heartbeatWithCapacityDenied().wakeup(agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "github_pr_review_submitted",
          payload: GITHUB_REVIEW_PAYLOAD,
        });
        // The gate declines *this* dispatch and returns null, same shape as a
        // durable skip — which is exactly why it needs distinguishing.
        expect(run).toBeNull();

        expect(await deliveryCount("deferred")).toBe(1);
        // Not terminal: a retry is already scheduled.
        expect(await deliveryCount("suppressed")).toBe(0);
        expect(await deliveryCount("dead_lettered")).toBe(0);
        // Nothing on the suppression counter at all, so no cause — least of all
        // the `other` bucket the outage alert selects — can page on it.
        expect(await suppressionCount()).toBe(0);
        expect(await suppressionCount("other")).toBe(0);

        // Ground it against the durable record: no skipped row, and a
        // scheduled_retry run the scheduler will pick up.
        const skippedRows = await db
          .select()
          .from(agentWakeupRequests)
          .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "skipped")));
        expect(skippedRows).toHaveLength(0);
        const retryRuns = await db
          .select({ status: heartbeatRuns.status })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.agentId, agentId));
        expect(retryRuns.map((row) => row.status)).toContain("scheduled_retry");
      });

      it("leaves the counters untouched for a non-GitHub wake deferred the same way", async () => {
        const { agentId } = await seedCompanyAndAgent();

        const run = await heartbeatWithCapacityDenied().wakeup(agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "issue_assigned",
          payload: { taskKey: "issue:BLO-1" },
        });
        expect(run).toBeNull();

        expect(await deliveryCount("deferred")).toBe(0);
        expect(await deliveryCount("suppressed")).toBe(0);
        expect(await suppressionCount()).toBe(0);
      });

      it("coalesces a capacity-denied delivery onto an existing queued run as queued, not deferred", async () => {
        const { agentId } = await seedCompanyAndAgent();
        const firstRun = await heartbeat.wakeup(agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "github_pr_review_submitted",
          payload: GITHUB_REVIEW_PAYLOAD,
        });
        expect(firstRun).not.toBeNull();

        const coalescedRun = await heartbeatWithCapacityDenied().wakeup(agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "github_pr_review_submitted",
          payload: GITHUB_REVIEW_PAYLOAD,
        });

        expect(coalescedRun?.id).toBe(firstRun?.id);
        // A queued run already exists, so the webhook caller will record the
        // truthy wake result as `queued`; the capacity path must not park a
        // phantom scheduled retry or count this delivery as `deferred`.
        expect(await deliveryCount("deferred")).toBe(0);
        expect(await deliveryCount("suppressed")).toBe(0);
        const runs = await db
          .select({ status: heartbeatRuns.status })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.agentId, agentId));
        expect(runs.filter((row) => row.status === "queued")).toHaveLength(1);
        expect(runs.filter((row) => row.status === "scheduled_retry")).toHaveLength(0);
      });

      it("counts the first GitHub delivery coalesced onto a non-GitHub scheduled retry as one", async () => {
        const { agentId, companyId } = await seedCompanyAndAgent();
        const runId = randomUUID();
        await db.insert(heartbeatRuns).values({
          id: runId,
          companyId,
          agentId,
          invocationSource: "automation",
          triggerDetail: "system",
          status: "scheduled_retry",
          scheduledRetryAt: new Date(Date.now() + 60_000),
          scheduledRetryReason: CCROTATE_CAPACITY_RETRY_REASON,
          scheduledRetryAttempt: 0,
          contextSnapshot: {
            taskKey: GITHUB_REVIEW_PAYLOAD.taskKey,
            wakeReason: "issue_assigned",
          },
        });

        expect(
          await heartbeatWithCapacityDenied().wakeup(agentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "github_pr_review_submitted",
            payload: GITHUB_REVIEW_PAYLOAD,
          }),
        ).toBeNull();

        expect(await deliveryCount("deferred")).toBe(1);
        const [parked] = await db
          .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, runId));
        expect((parked!.contextSnapshot as Record<string, unknown>)[GITHUB_REVIEW_DELIVERY_COUNT_KEY]).toBe(1);

        await db
          .update(heartbeatRuns)
          .set({ scheduledRetryAt: new Date(Date.now() - 60_000) })
          .where(eq(heartbeatRuns.id, runId));
        await heartbeatService(db, { skipQueuedRunDispatch: true }).promoteDueScheduledRetries(new Date());

        expect(await deliveryCount("queued")).toBe(1);
        expect(await deliveryCount("suppressed")).toBe(0);
        expect(await deliveryCount("dead_lettered")).toBe(0);
      });

      it("settles a deferred delivery as `queued` when its scheduled retry is promoted", async () => {
        const { agentId } = await seedCompanyAndAgent();

        expect(
          await heartbeatWithCapacityDenied().wakeup(agentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "github_pr_review_submitted",
            payload: GITHUB_REVIEW_PAYLOAD,
          }),
        ).toBeNull();
        expect(await deliveryCount("deferred")).toBe(1);
        // The gap this test exists for: before the promotion path counted the
        // settle, a successfully-delayed review sat here permanently, reading
        // `deferred=1, queued=0` — arithmetically identical to a lost delivery.
        expect(await deliveryCount("queued")).toBe(0);

        // Make the parked retry due. The gate returned resumeAt=null, so it was
        // scheduled a full backoff into the future.
        await db
          .update(heartbeatRuns)
          .set({ scheduledRetryAt: new Date(Date.now() - 60_000) })
          .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "scheduled_retry")));

        // A pass with capacity available (the default gate allows) promotes it.
        await heartbeatService(db, { skipQueuedRunDispatch: true }).promoteDueScheduledRetries(new Date());

        const runs = await db
          .select({ status: heartbeatRuns.status })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.agentId, agentId));
        expect(runs.map((row) => row.status)).toContain("queued");

        // Funnel closed, and closed exactly once — no terminal-loss state was
        // reached on the way.
        expect(await deliveryCount("queued")).toBe(1);
        expect(await deliveryCount("suppressed")).toBe(0);
        expect(await deliveryCount("dead_lettered")).toBe(0);
      });

      it("settles a delivery that coalesces after the due-run read when promotion wins", async () => {
        const { agentId } = await seedCompanyAndAgent();
        const capacityDenied = heartbeatWithCapacityDenied();

        expect(
          await capacityDenied.wakeup(agentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "github_pr_review_submitted",
            payload: GITHUB_REVIEW_PAYLOAD,
          }),
        ).toBeNull();
        expect(await deliveryCount("deferred")).toBe(1);

        await db
          .update(heartbeatRuns)
          .set({ scheduledRetryAt: new Date(Date.now() - 60_000) })
          .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "scheduled_retry")));

        let coalescedDuringPromotion = false;
        await heartbeatService(db, {
          skipQueuedRunDispatch: true,
          beforeScheduledRetryPromotionUpdateForTest: async () => {
            if (coalescedDuringPromotion) return;
            coalescedDuringPromotion = true;
            expect(
              await capacityDenied.wakeup(agentId, {
                source: "automation",
                triggerDetail: "system",
                reason: "github_pr_review_submitted",
                payload: GITHUB_REVIEW_PAYLOAD,
              }),
            ).toBeNull();
          },
        }).promoteDueScheduledRetries(new Date());

        expect(coalescedDuringPromotion).toBe(true);
        expect(await deliveryCount("deferred")).toBe(2);
        expect(await deliveryCount("queued")).toBe(2);
        expect(await deliveryCount("suppressed")).toBe(0);
        expect(await deliveryCount("dead_lettered")).toBe(0);
      });

      it("settles every coalesced delivery, not just the run, when three defer onto one retry", async () => {
        const { agentId } = await seedCompanyAndAgent();
        const capacityDenied = heartbeatWithCapacityDenied();

        // Three deliveries for the same PR land while the pool is exhausted.
        // They share a task key, so later deliveries coalesce onto the run the
        // first parked — that dedup is intended and must stay.
        for (const _ of [0, 1, 2]) {
          expect(
            await capacityDenied.wakeup(agentId, {
              source: "automation",
              triggerDetail: "system",
              reason: "github_pr_review_submitted",
              payload: GITHUB_REVIEW_PAYLOAD,
            }),
          ).toBeNull();
        }

        // Every delivery was deferred; exactly one run holds them.
        expect(await deliveryCount("deferred")).toBe(3);
        expect(await deliveryCount("queued")).toBe(0);
        const parked = await db
          .select({ id: heartbeatRuns.id, contextSnapshot: heartbeatRuns.contextSnapshot })
          .from(heartbeatRuns)
          .where(
            and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "scheduled_retry")),
          );
        expect(parked).toHaveLength(1);
        expect((parked[0]!.contextSnapshot as Record<string, unknown>)[GITHUB_REVIEW_DELIVERY_COUNT_KEY]).toBe(3);

        await db
          .update(heartbeatRuns)
          .set({ scheduledRetryAt: new Date(Date.now() - 60_000) })
          .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "scheduled_retry")));
        await heartbeatService(db, { skipQueuedRunDispatch: true }).promoteDueScheduledRetries(new Date());

        // The regression this pins: promotion used to emit one `queued` per
        // *run*, so N coalesced deliveries closed as a single settle and left a
        // permanent received-without-queued gap — arithmetically identical to
        // the loss the alert is supposed to catch. The rest of the funnel counts
        // per delivery (the inline webhook path records `queued` for a coalesced
        // run too), so this path has to as well.
        expect(await deliveryCount("queued")).toBe(3);
        expect(await deliveryCount("suppressed")).toBe(0);
        expect(await deliveryCount("dead_lettered")).toBe(0);
      });

      it("settles every coalesced delivery as `suppressed` on a non-alerting cause when promotion is gated", async () => {
        const { agentId } = await seedCompanyAndAgent();
        const capacityDenied = heartbeatWithCapacityDenied();

        for (const _ of [0, 1, 2]) {
          expect(
            await capacityDenied.wakeup(agentId, {
              source: "automation",
              triggerDetail: "system",
              reason: "github_pr_review_submitted",
              payload: GITHUB_REVIEW_PAYLOAD,
            }),
          ).toBeNull();
        }
        expect(await deliveryCount("deferred")).toBe(3);

        await db
          .update(heartbeatRuns)
          .set({ scheduledRetryAt: new Date(Date.now() - 60_000) })
          .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "scheduled_retry")));
        // Pause the agent out from under the parked retry: the promotion gate
        // cancels the run rather than promoting it, which is the other way a
        // deferral ends.
        await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));

        await heartbeatService(db, { skipQueuedRunDispatch: true }).promoteDueScheduledRetries(new Date());

        expect(await deliveryCount("queued")).toBe(0);
        expect(await deliveryCount("suppressed")).toBe(3);
        // A gate decline is policy, not an outage, so it must land on a cause
        // the suppression-outage alert does not select — otherwise every
        // routine reassign/cancel would page and the rule would get silenced.
        expect(await suppressionCount("scheduled_retry_gate_declined")).toBe(3);
        expect(await suppressionCount("other")).toBe(0);
        expect(await suppressionCount("dispatch_rejected")).toBe(0);
      });

      it("settles a delivery that coalesces after the due-run read when the issue gate cancels", async () => {
        const { agentId, companyId } = await seedCompanyAndAgent();
        const issueId = randomUUID();
        await insertDueGithubReviewRetryRun({ companyId, agentId, issueId });
        expect(await deliveryCount("deferred")).toBe(1);

        let coalescedDuringPromotion = false;
        await heartbeatService(db, {
          skipQueuedRunDispatch: true,
          beforeScheduledRetryPromotionUpdateForTest: async () => {
            if (coalescedDuringPromotion) return;
            coalescedDuringPromotion = true;
            expect(
              await heartbeatWithCapacityDenied().wakeup(agentId, {
                source: "automation",
                triggerDetail: "system",
                reason: "github_pr_review_submitted",
                payload: GITHUB_REVIEW_PAYLOAD,
              }),
            ).toBeNull();
            await db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));
          },
        }).promoteDueScheduledRetries(new Date());

        expect(coalescedDuringPromotion).toBe(true);
        expect(await deliveryCount("deferred")).toBe(2);
        expect(await deliveryCount("queued")).toBe(0);
        expect(await deliveryCount("suppressed")).toBe(2);
        expect(await suppressionCount("scheduled_retry_gate_declined")).toBe(2);
        expect(await deliveryCount("dead_lettered")).toBe(0);
      });

      // Ally review (c13ff527) proposed a narrower race than the two above: a
      // promoter winning between the coalesce *lookup* and the tally UPDATE,
      // leaving the delivery counted `deferred` with no matching settlement.
      // The two tests above park the promoter and let the whole coalesce run
      // inside that pause, so neither covers this ordering. This one inverts
      // the nesting -- it parks the *deferring* transaction mid-flight and
      // starts a real concurrent promoter into the exact window -- and asserts
      // the delivery still settles. It holds because coalescePendingTaskScopeWake
      // ends in an `UPDATE ... RETURNING`, so a non-null return means this
      // transaction owns the row's write lock until it commits; the promoter's
      // conditional UPDATE blocks rather than interleaving.
      it("holds the coalescing tally lock against a promoter racing the count update", async () => {
        const { agentId } = await seedCompanyAndAgent();
        const capacityDenied = heartbeatWithCapacityDenied();

        expect(
          await capacityDenied.wakeup(agentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "github_pr_review_submitted",
            payload: GITHUB_REVIEW_PAYLOAD,
          }),
        ).toBeNull();
        expect(await deliveryCount("deferred")).toBe(1);

        await db
          .update(heartbeatRuns)
          .set({ scheduledRetryAt: new Date(Date.now() - 60_000) })
          .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "scheduled_retry")));

        let signalParked!: () => void;
        const parked = new Promise<void>((resolve) => {
          signalParked = resolve;
        });
        let releaseTally!: () => void;
        const tallyGate = new Promise<void>((resolve) => {
          releaseTally = resolve;
        });
        let hookFired = false;

        // Second delivery: coalesces onto the parked run, then stops holding
        // the row lock, before bumping the tally.
        const deferring = heartbeatService(db, {
          skipQueuedRunDispatch: true,
          penstockAvailabilityGate: {
            async checkAdapter() {
              return {
                allow: false as const,
                provider: "anthropic" as const,
                reason: "penstock.model_capacity_unavailable" as const,
                model: "claude-opus-4-8",
                probePath: "capacity" as const,
                resumeAt: null,
                retryAfterSeconds: 60,
              };
            },
            _resetForTesting() {},
          },
          beforeGithubReviewCoalescedTallyUpdateForTest: async () => {
            if (hookFired) return;
            hookFired = true;
            signalParked();
            await tallyGate;
          },
        }).wakeup(agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "github_pr_review_submitted",
          payload: GITHUB_REVIEW_PAYLOAD,
        });

        await parked;

        const promoting = heartbeatService(db, { skipQueuedRunDispatch: true }).promoteDueScheduledRetries(
          new Date(),
        );

        // The promoter must not be able to consume the pre-bump tally: its
        // conditional UPDATE is stuck behind the deferring transaction's row
        // lock. This is the assertion that actually pins the serialization --
        // without the lock it would race ahead and settle a tally of 1.
        expect(
          await Promise.race([
            promoting.then(() => "settled" as const),
            new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 500)),
          ]),
        ).toBe("blocked");

        releaseTally();
        expect(await deferring).toBeNull();
        await promoting;

        expect(hookFired).toBe(true);
        expect(await deliveryCount("deferred")).toBe(2);
        expect(await deliveryCount("queued")).toBe(2);
        expect(await deliveryCount("suppressed")).toBe(0);
        expect(await deliveryCount("dead_lettered")).toBe(0);
      });
    });
    describe("dead-letter gauge survives restart and first scrape", () => {
      /**
       * The gauge exists because the `dead_lettered` counter cannot be alerted
       * on reliably at the process boundaries: `increase()` needs a
       * pre-increment sample, and a replaced pod retires its series. So these
       * assert the property that fixes that — the value is *re-derived from
       * committed rows* every time it is published, not accumulated in memory.
       *
       * Since BLO-31335 that publish happens on the heartbeat scheduler tick
       * rather than at the tail of `reconcileFailedWakeDispatches`, which is
       * why the cases below call `publishGithubReviewDeadLetterGauge`
       * explicitly after the reconcile instead of relying on it as the
       * emission vehicle. The reconcile is still called where a case needs the
       * row transitions it performs.
       */
      async function deadLetterGauge(): Promise<number> {
        const metric = getMetricsRegistry().getSingleMetric(
          GITHUB_REVIEW_REQUEST_DEAD_LETTER_UNRESOLVED_METRIC,
        );
        expect(
          metric,
          `${GITHUB_REVIEW_REQUEST_DEAD_LETTER_UNRESOLVED_METRIC} must be registered`,
        ).toBeTruthy();
        const data = (await metric!.get()) as {
          values: Array<{ labels: Record<string, string>; value: number }>;
        };
        return data.values.reduce((sum, entry) => sum + entry.value, 0);
      }

      it("republishes an existing dead letter on a pass that recorded no new one", async () => {
        const { agentId, companyId } = await seedCompanyAndAgent();
        const now = new Date();
        // A committed terminal row written by some *earlier* process — exactly
        // what a restarted pod inherits, and exactly what the in-memory counter
        // can no longer tell you about.
        await db.insert(agentWakeupRequests).values({
          id: randomUUID(),
          companyId,
          agentId,
          source: "automation",
          triggerDetail: "system",
          reason: "github_pr_review_submitted",
          payload: {
            dispatchRetry: {
              attempts: 5,
              originalOpts: {
                source: "automation",
                triggerDetail: "system",
                reason: "github_pr_review_submitted",
                payload: GITHUB_REVIEW_PAYLOAD,
              },
            },
          },
          status: "dispatch_failed_exhausted",
          finishedAt: now,
        });

        // This pass has nothing due, so it increments the counter zero times.
        const result = await heartbeat.reconcileFailedWakeDispatches(now);
        expect(result.exhausted).toBe(0);
        expect(await deliveryCount("dead_lettered")).toBe(0);
        // ...and yet the loss is still visible. That difference is the whole
        // point of the gauge.
        await heartbeat.publishGithubReviewDeadLetterGauge(now);
        expect(await deadLetterGauge()).toBe(1);
      });

      it("counts a cancelled provider-capacity retry, which never writes a wakeup-request row", async () => {
        const { agentId, companyId } = await seedCompanyAndAgent();
        const now = new Date();
        // The capacity path is the other durable dead-letter source, and it
        // looks nothing like the first: it parks the delivery on a heartbeat run
        // and *cancels that run* when the pool never recovers, without ever
        // touching agent_wakeup_requests. Just as terminal — nothing re-drives a
        // cancelled run — so a gauge that only scanned wakeup requests let a
        // restart before the first scrape, or during the alert's `for` window,
        // erase the loss completely.
        await db.insert(heartbeatRuns).values({
          id: randomUUID(),
          companyId,
          agentId,
          invocationSource: "automation",
          triggerDetail: "system",
          status: "cancelled",
          errorCode: "rate_limit_exhausted",
          scheduledRetryReason: CCROTATE_CAPACITY_RETRY_REASON,
          finishedAt: now,
          contextSnapshot: {
            githubReviewWakeReason: "github_pr_review_submitted",
            // Two deliveries had coalesced onto this run before it died.
            [GITHUB_REVIEW_DELIVERY_COUNT_KEY]: 2,
          },
        });

        const result = await heartbeat.reconcileFailedWakeDispatches(now);
        expect(result.exhausted).toBe(0);
        expect(await deliveryCount("dead_lettered")).toBe(0);
        // Both buried deliveries are visible to the alert after the restart.
        await heartbeat.publishGithubReviewDeadLetterGauge(now);
        expect(await deadLetterGauge()).toBe(2);
      });

      it("ignores an ordinary cancelled run that carries no capacity-retry reason", async () => {
        const { agentId, companyId } = await seedCompanyAndAgent();
        const now = new Date();
        // Scoping matters: operators cancel runs routinely, and a gauge that
        // counted every cancelled GitHub run would page on normal operation.
        await db.insert(heartbeatRuns).values({
          id: randomUUID(),
          companyId,
          agentId,
          invocationSource: "automation",
          triggerDetail: "system",
          status: "cancelled",
          finishedAt: now,
          contextSnapshot: { githubReviewWakeReason: "github_pr_review_submitted" },
        });

        await heartbeat.reconcileFailedWakeDispatches(now);
        await heartbeat.publishGithubReviewDeadLetterGauge(now);
        expect(await deadLetterGauge()).toBe(0);
      });

      it("stays at zero for a non-GitHub wake that dead-lettered", async () => {
        const { agentId, companyId } = await seedCompanyAndAgent();
        const now = new Date();
        await db.insert(agentWakeupRequests).values({
          id: randomUUID(),
          companyId,
          agentId,
          source: "automation",
          triggerDetail: "system",
          reason: "issue_assigned",
          payload: {
            dispatchRetry: {
              attempts: 5,
              originalOpts: {
                source: "automation",
                triggerDetail: "system",
                reason: "issue_assigned",
                payload: { taskKey: "issue:BLO-1" },
              },
            },
          },
          status: "dispatch_failed_exhausted",
          finishedAt: now,
        });

        await heartbeat.reconcileFailedWakeDispatches(now);
        await heartbeat.publishGithubReviewDeadLetterGauge(now);
        expect(await deadLetterGauge()).toBe(0);
      });
    });
  });

  // BLO-25726: wake delivery was not idempotent at enqueue time. Three distinct
  // ways one wake became two agent runs, each covered below. Every assertion
  // here counts `heartbeat_runs` rows, not `agent_wakeup_requests` rows -- the
  // defect is a duplicate RUN (an agent actually executing twice); a duplicate
  // bookkeeping row would be harmless.
  describe("enqueue-time wake idempotency (BLO-25726)", () => {
    async function runsForAgent(agentId: string) {
      return db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    }

    /**
     * Sum {@link WAKE_REDELIVERY_SUPPRESSED_METRIC} for one cause.
     *
     * This counter is the issue's field signal, so the tests assert on it in
     * BOTH directions: the two suppressing shapes must bump their own cause,
     * and the deliberately-not-suppressed recurring-key shape must leave both
     * at zero. A counter that only ever goes up is indistinguishable from one
     * wired to the wrong branch.
     */
    async function redeliverySuppressedCount(cause: string): Promise<number> {
      const metric = getMetricsRegistry().getSingleMetric(WAKE_REDELIVERY_SUPPRESSED_METRIC);
      expect(metric, `${WAKE_REDELIVERY_SUPPRESSED_METRIC} must be registered`).toBeTruthy();
      const data = (await metric!.get()) as { values: Array<{ labels: Record<string, string>; value: number }> };
      return data.values
        .filter((entry) => entry.labels.cause === cause)
        .reduce((sum, entry) => sum + entry.value, 0);
    }

    /** Label values the counter has actually materialized, not their sum. */
    async function redeliverySuppressedCauses(): Promise<string[]> {
      const metric = getMetricsRegistry().getSingleMetric(WAKE_REDELIVERY_SUPPRESSED_METRIC);
      expect(metric, `${WAKE_REDELIVERY_SUPPRESSED_METRIC} must be registered`).toBeTruthy();
      const data = (await metric!.get()) as { values: Array<{ labels: Record<string, string> }> };
      return [...new Set(data.values.map((entry) => String(entry.labels.cause)))].sort();
    }

    it("zero-initializes every suppression cause so a quiet series is not an absent one", async () => {
      // An absent Prometheus series and a zero one read identically to a human
      // scanning a dashboard, and this metric's whole job is to be trustworthy
      // when it reads zero.
      //
      // This asserts the child EXISTS, not that it sums to zero. An earlier
      // revision asserted the sum, which a mutation sweep showed passes with
      // the zero-init loop deleted -- an un-materialized child sums to zero
      // just as happily as an initialized one, so the test could not fail.
      const causes = ["already_delivered", "claim_contended", "claim_lost", "fence_lost"];
      expect(await redeliverySuppressedCauses()).toEqual(causes);
      for (const cause of causes) {
        expect(await redeliverySuppressedCount(cause), cause).toBe(0);
      }
    });

    it("does not re-enter enqueue when acknowledgement is lost after the run commits", async () => {
      // Fails once, inside enqueueWakeup's post-commit window: the run and its
      // wake row are already durable, and only the acknowledgement is lost.
      // Before the fix this propagated into wakeupWithDispatchRetry's catch,
      // which re-ran the WHOLE enqueue -- re-evaluating every scheduling gate
      // and reporting a committed run as a failed dispatch.
      //
      // Scope note, established by running this against a control with only the
      // guard reverted: the second enqueue does NOT produce a second run today,
      // because wake coalescing merges it into the still-`queued` first run.
      // So the guard's value is not "prevents a duplicate run" in this shape --
      // it is that a committed run stops being re-driven and mislabelled. The
      // discriminating observable is therefore the coalesce counter: reverting
      // the guard bumps it, because a redundant second enqueue really happened.
      const { agentId } = await seedCompanyAndAgent();
      let injected = 0;
      const lossyHeartbeat = heartbeatService(db, {
        skipQueuedRunDispatch: true,
        failAfterQueuedRunCommitForTest: () => {
          injected += 1;
          if (injected === 1) throw new Error("simulated post-commit acknowledgement loss (BLO-25726)");
        },
      });

      const run = await lossyHeartbeat.wakeup(agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "github_pr_opened",
        payload: { taskKey: "pr_review:Blockcast/test#25726" },
      });

      expect(injected).toBe(1);
      // The wake still succeeds: the run is committed, so reporting failure
      // would be a lie that also re-drives work already done.
      expect(run).not.toBeNull();
      expect(await runsForAgent(agentId)).toHaveLength(1);

      const wakeRows = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.agentId, agentId));
      // Exactly one wake row == exactly one enqueue pass ran. Reverting the
      // guard makes this 2: the retry re-enters enqueue and the coalesce arms
      // record their own row (`status: "coalesced"`) beside the original
      // `queued` one. Counting every row rather than only the `queued` one
      // matters -- an earlier version of this assertion filtered to `queued`,
      // passed against the control, and proved nothing.
      expect(wakeRows).toHaveLength(1);
      expect(wakeRows[0]?.status).toBe("queued");
      expect(wakeRows[0]?.coalescedCount ?? 0).toBe(0);
      // Nothing was recorded as needing recovery -- there is nothing to recover.
      expect(wakeRows.some((r) => r.status === "dispatch_failed")).toBe(false);
    });

    it("dispatches once when two concurrent reconciler passes race over one dispatch_failed row", async () => {
      // The heartbeat scheduler is not leader-elected and is not gated on
      // paperclipNodeRole, so it runs on every replica (paperclip-api is
      // deployed at 2). Before the claim CAS, both replicas selected the same
      // due row and both re-dispatched it.
      //
      // The interleaving is forced rather than hoped for: `Promise.all` over two
      // passes does NOT reproduce this, because the first pass reliably finishes
      // before the second one runs its select, so such a test passes with the
      // claim deleted. `beforeWakeDispatchClaimForTest` pins the ordering --
      // pass A has already selected the row, and pass B then runs to completion
      // before A attempts its claim.
      const { agentId, companyId } = await seedCompanyAndAgent();
      const now = new Date();
      await db.insert(agentWakeupRequests).values({
        id: randomUUID(),
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "github_pr_opened",
        payload: {
          dispatchRetry: {
            attempts: 1,
            nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
            originalOpts: {
              source: "automation",
              triggerDetail: "system",
              reason: "github_pr_opened",
              payload: { taskKey: "pr_review:Blockcast/test#25726-race" },
            },
          },
        },
        status: "dispatch_failed",
      });

      // Pass B: an ordinary reconciler, standing in for the other replica.
      const passB = heartbeatService(db, { skipQueuedRunDispatch: true });
      let interleaved = 0;
      let passBResult: Awaited<ReturnType<typeof passB.reconcileFailedWakeDispatches>> | null = null;
      const passA = heartbeatService(db, {
        skipQueuedRunDispatch: true,
        beforeWakeDispatchClaimForTest: async () => {
          if (interleaved > 0) return;
          interleaved += 1;
          passBResult = await passB.reconcileFailedWakeDispatches(now);
        },
      });

      const passAResult = await passA.reconcileFailedWakeDispatches(now);

      expect(interleaved).toBe(1);
      // Both passes saw the row as due; exactly one of them owned it.
      expect(passBResult!.recovered).toBe(1);
      expect(passAResult.recovered).toBe(0);
      expect(await runsForAgent(agentId)).toHaveLength(1);
      // One re-dispatch == one new wake row beside the original marker.
      const wakeRows = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.agentId, agentId));
      expect(wakeRows).toHaveLength(2);
      // The losing pass is observable, not merely silent. Its only other trace
      // is a logger.DEBUG line, which production does not emit -- so without
      // this counter AC3's guard firing is invisible in the field. Asserting
      // the specific cause (not a total) is what keeps this from passing if the
      // inc were wired to one of the other three guards.
      expect(await redeliverySuppressedCount("claim_contended")).toBe(1);
      expect(await redeliverySuppressedCount("already_delivered")).toBe(0);
    });

    it("returns the already-delivered run instead of a second one when a redelivery repeats an idempotency key", async () => {
      // The crash-after-commit window: a prior reconciler pass committed a run
      // and died before retiring its row, so the row is still selectable. The
      // claim lease deliberately re-selects such a row rather than stranding
      // it, which makes the enqueue-time key check the thing that has to stop
      // the duplicate.
      const { agentId, companyId } = await seedCompanyAndAgent();
      const now = new Date();
      const idempotencyKey = "detached_queued_run_recovery:blo-25726-fixture";
      // Explicit timestamps, because the claim is bounded by them and insert
      // order must not be what the assertion secretly depends on. Real
      // ordering: the marker is recorded when the attempt first fails (markerAt),
      // and the run that leaked out of a later pass is recorded after it.
      const markerAt = new Date(now.getTime() - 5 * 60_000);
      const deliveredAt = new Date(now.getTime() - 60_000);
      const staleMarkerId = randomUUID();

      const deliveredRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: deliveredRunId,
        companyId,
        agentId,
        invocationSource: "automation",
        triggerDetail: "system",
        status: "queued",
        responsibleUserId: "responsible-user",
      });
      // The prior delivery, still live (`queued`) and pointing at that run.
      // Stamped with the marker's id, because that is what an earlier pass over
      // THIS marker writes -- the claim matches on delivery identity, not on a
      // time window (Ally review on #1313, Important 1).
      //
      // A row written before that stamp existed carries no token and so will
      // not match, which during a rolling deploy degrades to the pre-existing
      // bounded over-wake (one extra run) rather than to under-wake.
      await db.insert(agentWakeupRequests).values({
        id: randomUUID(),
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "issue_assigned",
        status: "queued",
        idempotencyKey,
        runId: deliveredRunId,
        payload: { __wakeRedeliveryOf: staleMarkerId },
        requestedAt: deliveredAt,
      });
      // The un-retired marker the reconciler will now re-drive.
      await db.insert(agentWakeupRequests).values({
        id: staleMarkerId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: {
          dispatchRetry: {
            attempts: 1,
            nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
            originalOpts: {
              source: "automation",
              triggerDetail: "system",
              reason: "issue_assigned",
              idempotencyKey,
              payload: GITHUB_REVIEW_PAYLOAD,
            },
          },
        },
        status: "dispatch_failed",
        idempotencyKey,
        requestedAt: markerAt,
      });

      const result = await heartbeat.reconcileFailedWakeDispatches(now);

      // Recovered, because the wake genuinely IS delivered -- just by the
      // earlier attempt. The marker must be retired either way, or it is
      // re-driven forever.
      expect(result.recovered).toBe(1);
      const [marker] = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, staleMarkerId));
      expect(marker?.status).toBe("dispatch_recovered");
      // The whole point: still one run, and it is the original.
      const runs = await runsForAgent(agentId);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.id).toBe(deliveredRunId);
      // ...and the delivery is not counted a second time. The row is genuinely
      // recovered, but its `queued` was counted when the earlier attempt
      // delivered it; counting again would push `queued` past `received` and
      // break the funnel invariant BLO-18859 relies on.
      expect(await deliveryCount("queued")).toBe(0);
      // The suppression itself is the observable. `recovered: 1` above cannot
      // carry it -- a genuine re-dispatch reports `recovered: 1` too.
      expect(await redeliverySuppressedCount("already_delivered")).toBe(1);
      expect(await redeliverySuppressedCount("claim_contended")).toBe(0);
    });

    it("does NOT suppress a recurring key whose earlier delivery predates this marker", async () => {
      // Guards the deliberate scoping of the claim, in the dimension that is
      // easy to get wrong. `issues.ts` mints
      // `blockers_resolved:<blockerId>:<dependentId>` with no event-instance or
      // time component, so that exact key legitimately recurs every time the
      // blocker is re-added and re-resolved. An unscoped claim would match the
      // FIRST delivery's long-completed row and suppress the second, real wake
      // forever -- under-wake, which is worse than the bounded over-wake this
      // issue removes.
      //
      // The scoping mechanism is the delivery token, not a time window: the old
      // row below is nobody's redelivery and so carries no token. The sibling
      // case where the unrelated delivery is NEWER than the marker -- which a
      // time window got wrong -- is covered separately below.
      const { agentId, companyId } = await seedCompanyAndAgent();
      const now = new Date();
      const recurringKey = "blockers_resolved:blocker-1:dependent-1";

      // An old, completed delivery under the same key.
      const oldRunId = randomUUID();
      const longAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      await db.insert(heartbeatRuns).values({
        id: oldRunId,
        companyId,
        agentId,
        invocationSource: "automation",
        triggerDetail: "system",
        status: "completed",
        responsibleUserId: "responsible-user",
      });
      await db.insert(agentWakeupRequests).values({
        id: randomUUID(),
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "issue_blockers_resolved",
        status: "completed",
        idempotencyKey: recurringKey,
        runId: oldRunId,
        requestedAt: longAgo,
      });

      // A NEW delivery of the same key that failed and is now being re-driven.
      const markerId = randomUUID();
      await db.insert(agentWakeupRequests).values({
        id: markerId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "issue_blockers_resolved",
        payload: {
          dispatchRetry: {
            attempts: 1,
            nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
            originalOpts: {
              source: "automation",
              triggerDetail: "system",
              reason: "issue_blockers_resolved",
              idempotencyKey: recurringKey,
              payload: { taskKey: "issue:BLO-25726-recurring" },
            },
          },
        },
        status: "dispatch_failed",
        idempotencyKey: recurringKey,
        requestedAt: now,
      });

      const result = await heartbeat.reconcileFailedWakeDispatches(now);
      expect(result.recovered).toBe(1);

      // A genuinely new run, not the 30-day-old one.
      const runs = await runsForAgent(agentId);
      expect(runs).toHaveLength(2);
      expect(runs.some((r) => r.id !== oldRunId && r.status === "queued")).toBe(true);
      // Negative control for the counter: a legitimate recurrence must leave
      // every cause at zero. Without this the counter's assertions are all
      // one-directional and a mis-wired inc that fired on every redelivery
      // would pass them.
      for (const cause of ["claim_contended", "claim_lost", "already_delivered", "fence_lost"]) {
        expect(await redeliverySuppressedCount(cause), cause).toBe(0);
      }
    });

    it("leaves a live claim alone but reclaims an expired one, and only one stealer wins", async () => {
      // The claim is a lease, not a lock: an unexpiring claim would turn a crash
      // mid-dispatch into permanent stranding (the due-rows fast path only looks
      // at `dispatch_failed`), which is worse than the duplicate being closed.
      // Both halves of that lease are asserted here, plus the race on the steal.
      const { agentId, companyId } = await seedCompanyAndAgent();
      const now = new Date();
      const seedClaimed = async (claimedAt: Date) => {
        const id = randomUUID();
        await db.insert(agentWakeupRequests).values({
          id,
          companyId,
          agentId,
          source: "automation",
          triggerDetail: "system",
          reason: "github_pr_opened",
          payload: {
            dispatchRetry: {
              attempts: 1,
              nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
              originalOpts: {
                source: "automation",
                triggerDetail: "system",
                reason: "github_pr_opened",
                payload: { taskKey: `pr_review:Blockcast/test#25726-${claimedAt.getTime()}` },
              },
            },
          },
          status: "dispatch_retrying",
          claimedAt,
        });
        return id;
      };

      // A peer claimed this one seconds ago: still working, hands off.
      const liveId = await seedClaimed(new Date(now.getTime() - 30_000));
      expect((await heartbeat.reconcileFailedWakeDispatches(now)).recovered).toBe(0);
      expect(await runsForAgent(agentId)).toHaveLength(0);
      const [live] = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, liveId));
      expect(live?.status).toBe("dispatch_retrying");

      // A peer claimed this one an hour ago and never came back: reclaim it,
      // but exactly once even when two passes both see it as expired.
      const expiredId = await seedClaimed(new Date(now.getTime() - 60 * 60_000));
      const stealerB = heartbeatService(db, { skipQueuedRunDispatch: true });
      let interleaved = 0;
      let stealerBRecovered: number | null = null;
      const stealerA = heartbeatService(db, {
        skipQueuedRunDispatch: true,
        beforeWakeDispatchClaimForTest: async (row) => {
          if (interleaved > 0 || row.id !== expiredId) return;
          interleaved += 1;
          stealerBRecovered = (await stealerB.reconcileFailedWakeDispatches(now)).recovered;
        },
      });

      const stealerAResult = await stealerA.reconcileFailedWakeDispatches(now);

      expect(interleaved).toBe(1);
      expect(stealerBRecovered).toBe(1);
      expect(stealerAResult.recovered).toBe(0);
      // One reclaim == one run, not two.
      expect(await runsForAgent(agentId)).toHaveLength(1);
      // Stealer A lost at the claim CAS -- the peer had already moved the row's
      // status by the time A tried -- so this is `claim_contended`, the same
      // guard as the two-replica race above and NOT the mid-enqueue
      // `claim_lost`. Measured, not assumed: an earlier revision asserted
      // `claim_lost` here on the reasoning that an expired-lease steal must
      // fail later, and it read zero.
      expect(await redeliverySuppressedCount("claim_contended")).toBe(1);
      expect(await redeliverySuppressedCount("claim_lost")).toBe(0);
    });

    it("dispatches its own wake when a LATER independent delivery reuses the recurring key", async () => {
      // Ally review on #1313, Important 1. The claim was first scoped by a
      // LOWER bound on the marker's `requestedAt`, which is wrong in the
      // harmful direction: given an old retryable marker M and a later, wholly
      // unrelated recurrence of the same key, M matched the NEWER row, marked
      // itself `dispatch_recovered`, and its own wake was never dispatched at
      // all -- silent under-wake.
      //
      // The delivery token fixes it by identity: only a row M's own redelivery
      // stamped can satisfy M.
      const { agentId, companyId } = await seedCompanyAndAgent();
      const now = new Date();
      const recurringKey = "blockers_resolved:blocker-2:dependent-2";

      // M: failed 10 minutes ago, due now.
      const markerId = randomUUID();
      await db.insert(agentWakeupRequests).values({
        id: markerId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "issue_blockers_resolved",
        payload: {
          dispatchRetry: {
            attempts: 1,
            nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
            originalOpts: {
              source: "automation",
              triggerDetail: "system",
              reason: "issue_blockers_resolved",
              idempotencyKey: recurringKey,
              payload: { taskKey: "issue:BLO-25726-later-recurrence" },
            },
          },
        },
        status: "dispatch_failed",
        idempotencyKey: recurringKey,
        requestedAt: new Date(now.getTime() - 10 * 60_000),
      });

      // A later, INDEPENDENT delivery of the same recurring key -- the blocker
      // was re-added and re-resolved. It is `queued` with a live run, and its
      // requestedAt is AFTER M's, so the old lower-bound predicate matched it.
      // It carries no redelivery token, because it is nobody's redelivery.
      const unrelatedRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: unrelatedRunId,
        companyId,
        agentId,
        invocationSource: "automation",
        triggerDetail: "system",
        status: "queued",
        responsibleUserId: "responsible-user",
      });
      await db.insert(agentWakeupRequests).values({
        id: randomUUID(),
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "issue_blockers_resolved",
        status: "queued",
        idempotencyKey: recurringKey,
        runId: unrelatedRunId,
        requestedAt: new Date(now.getTime() - 60_000),
      });

      const result = await heartbeat.reconcileFailedWakeDispatches(now);
      expect(result.recovered).toBe(1);

      // The discriminating assertion: M produced a run of its OWN. With the
      // lower bound restored this is 1 -- M silently adopts the unrelated
      // delivery's run and its wake is lost.
      const runs = await runsForAgent(agentId);
      expect(runs).toHaveLength(2);
      expect(runs.some((r) => r.id !== unrelatedRunId)).toBe(true);
    });

    it("treats an already-`claimed` delivery as delivered rather than queueing a second run", async () => {
      // Ally review on #1313, Important 3. A wake moves `queued` -> `claimed`
      // when a worker picks its run up. With `claimed` missing from the
      // delivered-status set, a reconciler that crashed between claiming the
      // delivery and retiring its marker found no delivered row on the next
      // pass and queued a SECOND run -- for a wake that was not merely
      // delivered but already executing.
      const { agentId, companyId } = await seedCompanyAndAgent();
      const now = new Date();
      const key = "wake_redelivery:BLO-25726-claimed";

      const markerId = randomUUID();
      await db.insert(agentWakeupRequests).values({
        id: markerId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "github_pr_opened",
        payload: {
          dispatchRetry: {
            attempts: 1,
            nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
            originalOpts: {
              source: "automation",
              triggerDetail: "system",
              reason: "github_pr_opened",
              idempotencyKey: key,
              payload: { taskKey: "pr_review:Blockcast/test#25726-claimed" },
            },
          },
        },
        status: "dispatch_failed",
        idempotencyKey: key,
        requestedAt: new Date(now.getTime() - 10 * 60_000),
      });

      // The delivery a previous pass over THIS marker committed (hence the
      // token) before dying without retiring it. A worker has since picked the
      // run up, so the wake row is `claimed`, not `queued`.
      const deliveredRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: deliveredRunId,
        companyId,
        agentId,
        invocationSource: "automation",
        triggerDetail: "system",
        status: "running",
        responsibleUserId: "responsible-user",
      });
      await db.insert(agentWakeupRequests).values({
        id: randomUUID(),
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "github_pr_opened",
        status: "claimed",
        idempotencyKey: key,
        runId: deliveredRunId,
        claimedAt: new Date(now.getTime() - 5 * 60_000),
        payload: { __wakeRedeliveryOf: markerId },
        requestedAt: new Date(now.getTime() - 9 * 60_000),
      });

      const result = await heartbeat.reconcileFailedWakeDispatches(now);
      expect(result.recovered).toBe(1);

      // Exactly one run, and it is the one already executing. With `claimed`
      // absent from the delivered set this is 2.
      const runs = await runsForAgent(agentId);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.id).toBe(deliveredRunId);

      const [marker] = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, markerId));
      expect(marker?.status).toBe("dispatch_recovered");
    });

    it("discards its outcome when its claim expired and was reclaimed mid-dispatch", async () => {
      // Ally review on #1313, Important 2. The claim was only half a lease:
      // every terminal and re-arm write matched on `id` alone, so a pass that
      // ran past its ten-minute lease could stamp its outcome over the state of
      // whoever had legitimately reclaimed the row -- reopening the concurrent
      // redelivery the claim exists to prevent.
      const { agentId, companyId } = await seedCompanyAndAgent();
      const now = new Date();
      const markerId = randomUUID();
      await db.insert(agentWakeupRequests).values({
        id: markerId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "github_pr_opened",
        payload: {
          dispatchRetry: {
            attempts: 1,
            nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
            originalOpts: {
              source: "automation",
              triggerDetail: "system",
              reason: "github_pr_opened",
              payload: { taskKey: "pr_review:Blockcast/test#25726-fence" },
            },
          },
        },
        status: "dispatch_failed",
        requestedAt: new Date(now.getTime() - 10 * 60_000),
      });

      // Simulate the lease lapsing DURING this pass's dispatch: by the time it
      // comes to record its outcome, a new owner holds the row under a fresh
      // claim. Injected after the run commits, which is exactly where a slow
      // pass would lose its lease.
      const stolenClaimAt = new Date(now.getTime() + 60_000);
      let stolen = 0;
      const slowPass = heartbeatService(db, {
        skipQueuedRunDispatch: true,
        beforeQueuedRunDispatchForTest: async () => {
          if (stolen > 0) return;
          stolen += 1;
          await db
            .update(agentWakeupRequests)
            .set({ status: "dispatch_retrying", claimedAt: stolenClaimAt })
            .where(eq(agentWakeupRequests.id, markerId));
        },
      });

      const result = await slowPass.reconcileFailedWakeDispatches(now);
      expect(stolen).toBe(1);

      // It must not report an outcome it no longer owned. Without the fence
      // this is 1.
      expect(result.recovered).toBe(0);

      // And the new owner's claim must survive intact. Without the fence the
      // row reads `dispatch_recovered` with a null claim, so the new owner's
      // own write later lands on a row someone else already retired.
      const [marker] = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, markerId));
      expect(marker?.status).toBe("dispatch_retrying");
      expect(marker?.claimedAt?.getTime()).toBe(stolenClaimAt.getTime());
      // Ally review on #2415: this pass DID deliver -- the run committed before
      // the lease lapsed -- so the fence discarded only bookkeeping. Nothing was
      // declined, and counting it would report a suppression that did not
      // happen. The counted shape is the next test.
      expect(await runsForAgent(agentId)).toHaveLength(1);
      expect(await redeliverySuppressedCount("fence_lost")).toBe(0);
    });

    it("counts fence_lost when a pass that did NOT deliver loses its lease before re-arming", async () => {
      // The genuinely-suppressed shape: the re-dispatch failed, and by the time
      // this pass re-arms the row a new owner holds it. A stale re-arm would
      // hand the row back to the due-rows query while the new owner is still
      // dispatching it, so the fence declining it is a real suppression.
      const { agentId, companyId } = await seedCompanyAndAgent();
      const now = new Date();
      const markerId = randomUUID();
      await db.insert(agentWakeupRequests).values({
        id: markerId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "github_pr_opened",
        payload: {
          dispatchRetry: {
            attempts: 1,
            nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
            originalOpts: {
              source: "automation",
              triggerDetail: "system",
              reason: "github_pr_opened",
              payload: { taskKey: "pr_review:Blockcast/test#25726-fence-undelivered" },
            },
          },
        },
        status: "dispatch_failed",
      });

      // Every insert fails, so the enqueue transaction throws a non-HttpError
      // (the re-arm path). The steal runs after that transaction rolls back --
      // it holds the marker FOR UPDATE, so stealing inside it would deadlock.
      const failing = dbWithFailingInserts(db, Number.MAX_SAFE_INTEGER);
      const stolenClaimAt = new Date(now.getTime() + 60_000);
      let stolen = 0;
      const stealingDb = new Proxy(failing as unknown as object, {
        get(target, prop) {
          const value = (target as Record<PropertyKey, unknown>)[prop];
          if (prop !== "transaction") return value;
          return async (...args: unknown[]) => {
            try {
              return await (value as (...a: unknown[]) => Promise<unknown>)(...args);
            } catch (err) {
              if (stolen === 0) {
                stolen += 1;
                await db
                  .update(agentWakeupRequests)
                  .set({ status: "dispatch_retrying", claimedAt: stolenClaimAt })
                  .where(eq(agentWakeupRequests.id, markerId));
              }
              throw err;
            }
          };
        },
      }) as unknown as typeof db;

      const result = await heartbeatService(stealingDb, { skipQueuedRunDispatch: true })
        .reconcileFailedWakeDispatches(now);

      expect(stolen).toBe(1);
      expect(result.stillFailing).toBe(0);
      expect(await runsForAgent(agentId)).toHaveLength(0);
      const [marker] = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, markerId));
      expect(marker?.status).toBe("dispatch_retrying");
      expect(marker?.claimedAt?.getTime()).toBe(stolenClaimAt.getTime());
      expect(await redeliverySuppressedCount("fence_lost")).toBe(1);
    });

    it("does not commit a run after its retry-marker lease is reclaimed before enqueue", async () => {
      // A completion fence alone is too late: a stale reconciler could commit a
      // replacement run and only then discover it no longer owned the marker.
      // The enqueue transaction must validate the claim before either insert.
      const { agentId, companyId } = await seedCompanyAndAgent();
      const now = new Date();
      const markerId = randomUUID();
      await db.insert(agentWakeupRequests).values({
        id: markerId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "github_pr_opened",
        payload: {
          dispatchRetry: {
            attempts: 1,
            nextAttemptAt: new Date(now.getTime() - 1000).toISOString(),
            originalOpts: {
              source: "automation",
              triggerDetail: "system",
              reason: "github_pr_opened",
              payload: { taskKey: "pr_review:Blockcast/test#25726-stale-enqueue" },
            },
          },
        },
        status: "dispatch_failed",
      });

      const replacementClaimAt = new Date(now.getTime() + 60_000);
      let reclaimed = 0;
      const stalePass = heartbeatService(db, {
        skipQueuedRunDispatch: true,
        beforeWakeRedeliveryEnqueueForTest: async (row) => {
          if (reclaimed > 0 || row.id !== markerId) return;
          reclaimed += 1;
          await db
            .update(agentWakeupRequests)
            .set({ status: "dispatch_retrying", claimedAt: replacementClaimAt })
            .where(eq(agentWakeupRequests.id, markerId));
        },
      });

      const result = await stalePass.reconcileFailedWakeDispatches(now);

      expect(reclaimed).toBe(1);
      expect(result.recovered).toBe(0);
      expect(await runsForAgent(agentId)).toHaveLength(0);
      const [marker] = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, markerId));
      expect(marker?.status).toBe("dispatch_retrying");
      expect(marker?.claimedAt?.getTime()).toBe(replacementClaimAt.getTime());
      expect(await redeliverySuppressedCount("claim_lost")).toBe(1);
    });
  });
});
