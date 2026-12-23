import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ragHealthBucketCache,
  ragHealthRefreshQueue,
  ragHealthZeroHours,
  refreshRagHealthBuckets,
} from "../routes/plugins.js";

const mockRegistry = vi.hoisted(() => ({
  getById: vi.fn(),
  getByKey: vi.fn(),
  listInstalled: vi.fn(),
  listByStatus: vi.fn(),
  getConfig: vi.fn(),
  upsertConfig: vi.fn(),
  getCompanySettings: vi.fn(),
  upsertCompanySettings: vi.fn(),
}));

const mockLifecycle = vi.hoisted(() => ({
  load: vi.fn(),
  upgrade: vi.fn(),
  unload: vi.fn(),
  enable: vi.fn(),
  disable: vi.fn(),
}));

const mockSecretService = vi.hoisted(() => ({
  getById: vi.fn(),
  syncSecretRefsForTarget: vi.fn(),
}));

vi.mock("../services/plugin-registry.js", () => ({
  pluginRegistryService: () => mockRegistry,
}));

vi.mock("../services/plugin-lifecycle.js", () => ({
  pluginLifecycleManager: () => mockLifecycle,
}));

vi.mock("../services/activity-log.js", () => ({
  logActivity: vi.fn(),
}));

vi.mock("../services/secrets.js", () => ({
  secretService: () => mockSecretService,
}));

vi.mock("../services/live-events.js", () => ({
  publishGlobalLiveEvent: vi.fn(),
}));

/**
 * The plugin-config write path runs its read/modify/write inside one
 * transaction guarded by `pg_advisory_xact_lock` (BLO-26529), so the fake `db`
 * these suites pass has to offer `transaction`. Each test here drives a single
 * request at a time, so running the callback inline against a no-op `execute`
 * models it faithfully; the concurrent interleaving that lock exists for is
 * covered by `plugin-config-write-race.test.ts`.
 */
function withTransactionSupport(db: unknown) {
  const candidate = (db ?? {}) as Record<string, unknown>;
  if (typeof candidate.transaction === "function") return candidate;
  return {
    ...candidate,
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ execute: async () => {} }),
  };
}

async function createApp(
  actor: Record<string, unknown>,
  loaderOverrides: Record<string, unknown> = {},
  routeOverrides: {
    db?: unknown;
    jobDeps?: unknown;
    toolDeps?: unknown;
    bridgeDeps?: unknown;
    workerProxy?: {
      nodeRole: "api" | "worker" | "all";
      workersInternalUrl: string | null;
    };
    captureJsonContext?: (context: unknown, body: unknown) => void;
  } = {},
) {
  const [{ pluginRoutes }, { errorHandler }] = await Promise.all([
    import("../routes/plugins.js"),
    import("../middleware/index.js"),
  ]);

  const loader = {
    installPlugin: vi.fn(),
    ...loaderOverrides,
  };

  const app = express();
  app.use(express.json());
  if (routeOverrides.captureJsonContext) {
    app.use((_req, res, next) => {
      const originalJson = res.json.bind(res);
      res.json = ((body: unknown) => {
        routeOverrides.captureJsonContext?.((res as any).__errorContext, body);
        return originalJson(body);
      }) as typeof res.json;
      next();
    });
  }
  app.use((req, _res, next) => {
    req.actor = actor as typeof req.actor;
    next();
  });
  app.use("/api", pluginRoutes(
    withTransactionSupport(routeOverrides.db ?? {}) as never,
    loader as never,
    routeOverrides.jobDeps as never,
    undefined,
    routeOverrides.toolDeps as never,
    routeOverrides.bridgeDeps as never,
    routeOverrides.workerProxy,
  ));
  app.use(errorHandler);

  return { app, loader };
}

function createSelectQueueDb(rows: Array<Array<Record<string, unknown>>>) {
  return {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve(rows.shift() ?? [])),
        })),
      })),
    })),
  };
}

function createRagHealthDb(
  pluginRows: Array<Record<string, unknown>>,
  bucketRows: Array<Record<string, unknown>>,
) {
  const pluginOrderBy = vi.fn(() => Promise.resolve(pluginRows));
  const pluginWhere = vi.fn(() => ({ orderBy: pluginOrderBy }));
  const pluginFrom = vi.fn(() => ({ where: pluginWhere }));

  const bucketOrderBy = vi.fn(() => Promise.resolve(bucketRows));
  const bucketGroupBy = vi.fn(() => ({ orderBy: bucketOrderBy }));
  const bucketWhere = vi.fn(() => ({ groupBy: bucketGroupBy }));
  const bucketInnerJoin = vi.fn(() => ({ where: bucketWhere }));
  const bucketFrom = vi.fn(() => ({ innerJoin: bucketInnerJoin }));

  const select = vi.fn()
    .mockReturnValueOnce({ from: pluginFrom })
    .mockReturnValueOnce({ from: bucketFrom });
  return {
    bucketFrom,
    bucketGroupBy,
    bucketInnerJoin,
    bucketOrderBy,
    bucketWhere,
    pluginFrom,
    pluginOrderBy,
    pluginWhere,
    select,
  };
}

const companyA = "22222222-2222-4222-8222-222222222222";
const companyB = "33333333-3333-4333-8333-333333333333";
const agentA = "44444444-4444-4444-8444-444444444444";
const runA = "55555555-5555-4555-8555-555555555555";
const projectA = "66666666-6666-4666-8666-666666666666";
const pluginId = "11111111-1111-4111-8111-111111111111";
const pluginActionRpcTimeoutMs = 15 * 60 * 1_000;
const secretId = "77777777-7777-4777-8777-777777777777";

function boardActor(overrides: Record<string, unknown> = {}) {
  return {
    type: "board",
    userId: "user-1",
    source: "session",
    isInstanceAdmin: false,
    companyIds: [companyA],
    ...overrides,
  };
}

function agentActor(overrides: Record<string, unknown> = {}) {
  return {
    type: "agent",
    agentId: agentA,
    companyId: companyA,
    runId: runA,
    source: "agent_jwt",
    ...overrides,
  };
}

function readyPlugin() {
  mockRegistry.getById.mockResolvedValue({
    id: pluginId,
    pluginKey: "paperclip.example",
    version: "1.0.0",
    status: "ready",
  });
}

describe.sequential("plugin install and upgrade authz", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ragHealthBucketCache.clear();
    ragHealthRefreshQueue.clear();
  });

  it("lists bundled monorepo plugin packages", async () => {
    const { app } = await createApp(boardActor());

    const res = await request(app).get("/api/plugins/examples");

    expect(res.status).toBe(200);
    const packageNames = res.body.map((plugin: { packageName: string }) => plugin.packageName);
    const byPackageName = new Map(
      res.body.map((plugin: { packageName: string; experimental: boolean; hasBuiltEntrypoints: boolean }) => [plugin.packageName, plugin]),
    );
    expect(packageNames).toContain("@paperclipai/plugin-workspace-diff");
    expect(packageNames).toContain("@paperclipai/plugin-llm-wiki");
    expect(packageNames).toContain("@paperclipai/plugin-modal");
    expect(packageNames).toContain("@paperclipai/plugin-authoring-smoke-example");
    expect(packageNames).not.toContain("@paperclipai/plugin-sdk");
    expect(byPackageName.get("@paperclipai/plugin-workspace-diff")?.experimental).toBe(true);
    expect(byPackageName.get("@paperclipai/plugin-llm-wiki")?.experimental).toBe(true);
    expect(byPackageName.get("@paperclipai/plugin-modal")?.experimental).toBe(true);
    expect(byPackageName.get("@paperclipai/plugin-authoring-smoke-example")?.experimental).toBe(false);
    expect(typeof byPackageName.get("@paperclipai/plugin-workspace-diff")?.hasBuiltEntrypoints).toBe("boolean");
  }, 90_000);

  it("returns one plugin-health page payload for errored active plugins", async () => {
    const erroredPlugin = {
      id: pluginId,
      pluginKey: "paperclip-plugin-alertmanager",
      version: "1.0.0",
      status: "error",
      lastError: "worker exited with code 1",
      updatedAt: new Date("2026-06-13T12:00:00.000Z"),
    };
    mockRegistry.listByStatus.mockResolvedValue([erroredPlugin]);

    const { app } = await createApp(boardActor());
    const res = await request(app).get("/api/plugins/alerts/plugin-health");

    expect(res.status).toBe(200);
    expect(mockRegistry.listByStatus).toHaveBeenCalledWith("error");
    expect(res.body.status).toBe("firing");
    expect(res.body.alerts).toEqual([
      expect.objectContaining({
        alertname: "PaperclipPluginError",
        severity: "page",
        pluginId,
        pluginKey: "paperclip-plugin-alertmanager",
        status: "error",
        lastError: "worker exited with code 1",
        updatedAt: "2026-06-13T12:00:00.000Z",
      }),
    ]);
    expect(res.body.alerts[0].description).toContain("worker exited with code 1");
  }, 20_000);

  it("suppresses healthy, disabled, and paused plugin fixtures from plugin-health pages", async () => {
    mockRegistry.listByStatus.mockResolvedValue([]);

    const { app } = await createApp(boardActor());
    const res = await request(app).get("/api/plugins/alerts/plugin-health");

    expect(res.status).toBe(200);
    expect(mockRegistry.listByStatus).toHaveBeenCalledWith("error");
    expect(res.body).toMatchObject({
      status: "ok",
      alerts: [],
    });
  }, 20_000);

  it("lets agents read the narrow RAG health summary for their company", async () => {
    const updatedAt = new Date("2026-06-29T12:00:00.000Z");
    const db = createRagHealthDb(
      [
        {
          id: pluginId,
          pluginKey: "paperclip-plugin-gbrain",
          status: "error",
          lastError: "terminal 401",
          updatedAt,
        },
      ],
      [],
    );
    // Pre-populate the cache so the handler returns it immediately without
    // firing the background refresh (which uses db.transaction, not db.select).
    ragHealthBucketCache.set(`${companyA}:7`, {
      result: [{ status: "ok", count: 3 }, { status: "island", count: 2 }],
      hourly: [
        { hour: "2026-01-01 00", runs: 5, stateRows: 0, succeeded: 0 },
        { hour: "2026-01-01 01", runs: 5, stateRows: 2, succeeded: 0 },
        { hour: "2026-01-01 02", runs: 5, stateRows: 2, succeeded: 2 },
      ],
      ts: Date.now(),
      loading: false,
    });
    const { app } = await createApp(agentActor(), {}, { db });

    const res = await request(app).get("/api/plugins/rag-health");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      companyId: companyA,
      windowDays: 7,
      pluginErrors: [
        {
          id: pluginId,
          pluginKey: "paperclip-plugin-gbrain",
          status: "error",
          lastError: "terminal 401",
          updatedAt: "2026-06-29T12:00:00.000Z",
        },
      ],
      gbrainContextBuckets: [
        { status: "ok", count: 3 },
        { status: "island", count: 2 },
      ],
      zeroCoverageHours: ["2026-01-01 00"],
      zeroSuccessHours: ["2026-01-01 01"],
    });
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(db.pluginWhere).toHaveBeenCalledOnce();
  }, 20_000);

  it("refreshRagHealthBuckets unions hours, counts ok/empty/island as success, and stamps ts at refresh start", async () => {
    const t0 = Date.parse("2026-01-01T01:59:50Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);
    try {
      const statusRows = [
        { hour: "2026-01-01 00", status: "ok", count: 2 },
        { hour: "2026-01-01 00", status: "error", count: 1 },
        { hour: "2026-01-01 01", status: "empty", count: 4 },
      ];
      const chain: any = { from: () => chain, innerJoin: () => chain, where: () => chain, groupBy: () => chain, orderBy: async () => statusRows };
      const tx = {
        select: () => chain,
        execute: vi.fn(async () => {
          // the runs query is the one that advances the clock like a slow transaction
          vi.setSystemTime(t0 + 115_000);
          return [{ hr: "2026-01-01 00", runs: 3 }, { hr: "2026-01-01 01", runs: 4 }, { hr: "2026-01-01 03", runs: 6 }];
        }),
      };
      const db = { transaction: async (fn: (t: unknown) => unknown) => fn(tx) } as any;
      await refreshRagHealthBuckets(db, companyA, 1, "k");
      const entry = ragHealthBucketCache.get("k")!;
      expect(entry.ts).toBe(t0);
      expect(entry.result).toEqual([{ status: "empty", count: 4 }, { status: "error", count: 1 }, { status: "ok", count: 2 }]);
      expect(entry.hourly).toEqual([
        { hour: "2026-01-01 00", runs: 3, stateRows: 3, succeeded: 2 },
        { hour: "2026-01-01 01", runs: 4, stateRows: 4, succeeded: 4 },
        { hour: "2026-01-01 03", runs: 6, stateRows: 0, succeeded: 0 },
      ]);
      // hour 01 was in flight at snapshot start; hour 03 is complete relative to a later view
      expect(ragHealthZeroHours(entry.hourly, entry.ts)).toEqual({ zeroCoverageHours: [], zeroSuccessHours: [] });
      expect(ragHealthZeroHours(entry.hourly, Date.parse("2026-01-01T04:00:00Z"))).toEqual({
        zeroCoverageHours: ["2026-01-01 03"],
        zeroSuccessHours: [],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off after a failed refresh and reports null buckets until one succeeds", async () => {
    const t0 = Date.parse("2026-01-01T00:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);
    try {
      const transaction = vi.fn(async () => {
        throw new Error("canceling statement due to statement timeout");
      });
      const select = () => ({ from: () => ({ where: () => ({ orderBy: async () => [] }) }) });
      const db = { select, transaction };
      const { app } = await createApp(agentActor(), {}, { db });
      const read = async () => (await request(app).get("/api/plugins/rag-health")).body;

      expect((await read()).gbrainContextBuckets).toBeNull();
      expect(await read()).toMatchObject({ gbrainContextBuckets: null, snapshotAt: null });
      expect(transaction).toHaveBeenCalledTimes(1);

      vi.setSystemTime(t0 + 5 * 60 * 1000);
      await read();
      expect(transaction).toHaveBeenCalledTimes(2);

      // A failed refresh keeps serving old data, dated by when it was read, not by this request.
      vi.setSystemTime(t0 + 10 * 60 * 1000);
      ragHealthBucketCache.set(`${companyA}:7`, { result: [], ts: t0 - 60 * 60 * 1000, loading: false });
      await read();
      expect(await read()).toMatchObject({
        gbrainContextBuckets: [],
        since: "2025-12-24T23:00:00.000Z",
        snapshotAt: "2025-12-31T23:00:00.000Z",
        checkedAt: "2026-01-01T00:10:00.000Z",
      });
      expect(transaction).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  it("bounds RAG health cache entries and runs one aggregation per company, queueing other windows", async () => {
    const t0 = Date.parse("2026-01-01T00:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);
    try {
      const finish: Array<() => void> = [];
      const transaction = vi.fn(
        () => new Promise((resolve) => finish.push(() => resolve({ statusRows: [], runsPerHour: [] }))),
      );
      const select = () => ({ from: () => ({ where: () => ({ orderBy: async () => [] }) }) });
      const { app } = await createApp(agentActor(), {}, { db: { select, transaction } });
      const windowDays = async (days: string) =>
        (await request(app).get(`/api/plugins/rag-health?days=${days}`)).body.windowDays;

      expect(await windowDays("1.2")).toBe(2);
      expect(await windowDays("1.7")).toBe(2);
      expect(await windowDays("14")).toBe(14);
      expect(await windowDays("14")).toBe(14);
      expect(await windowDays("0.001")).toBe(1);

      expect(transaction).toHaveBeenCalledTimes(1);
      expect([...ragHealthBucketCache.keys()]).toEqual([`${companyA}:2`, `${companyA}:14`, `${companyA}:1`]);

      // Another company is not held up by this one.
      void refreshRagHealthBuckets({ transaction } as any, companyB, 7, `${companyB}:7`);
      await vi.waitFor(() => expect(transaction).toHaveBeenCalledTimes(2));

      // Each skipped window runs, once, when the one before it ends, and is dated from then.
      vi.setSystemTime(t0 + 60_000);
      for (let i = 0; i < 4; i += 1) {
        await vi.waitFor(() => expect(finish.length).toBeGreaterThan(i));
        finish[i]!();
      }
      await vi.waitFor(() =>
        expect([...ragHealthBucketCache.values()].map((e) => e.loading)).toEqual([false, false, false, false]),
      );
      expect(transaction).toHaveBeenCalledTimes(4);
      expect(ragHealthBucketCache.get(`${companyA}:14`)!.ts).toBeGreaterThanOrEqual(t0 + 60_000);
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  it("abandons a RAG health refresh that never settles so queued windows still run", async () => {
    vi.useFakeTimers();
    try {
      const transaction = vi.fn()
        .mockImplementationOnce(() => new Promise<never>(() => {}))
        .mockImplementation(async () => ({ statusRows: [], runsPerHour: [] }));
      const db = { transaction } as any;
      void refreshRagHealthBuckets(db, companyA, 7, "hung");
      const queued = refreshRagHealthBuckets(db, companyA, 30, "queued");

      // the deadline, then the pause that follows a failure
      await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
      await queued;

      expect(ragHealthBucketCache.get("hung")).toMatchObject({ loading: false, ts: 0, failedAt: expect.any(Number) });
      expect(ragHealthBucketCache.get("queued")!.ts).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses a company's RAG health refreshes after a failure without dropping the waiting window", async () => {
    vi.useFakeTimers();
    try {
      const transaction = vi.fn()
        .mockRejectedValueOnce(new Error("canceling statement due to statement timeout"))
        .mockResolvedValue({ statusRows: [], runsPerHour: [] });
      const db = { transaction } as any;
      await refreshRagHealthBuckets(db, companyA, 90, "long");
      const short = refreshRagHealthBuckets(db, companyA, 7, "short");

      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1);
      expect(transaction).toHaveBeenCalledTimes(1);
      // Another company is not paused.
      await refreshRagHealthBuckets(db, companyB, 7, "other");
      expect(transaction).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1);
      await short;
      expect(ragHealthBucketCache.get("short")!.ts).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps a company's pending RAG health windows, always admitting the default one", async () => {
    const finish: Array<() => void> = [];
    const transaction = vi.fn(
      () => new Promise((resolve) => finish.push(() => resolve({ statusRows: [], runsPerHour: [] }))),
    );
    const db = { transaction } as any;
    const refresh = (days: number) => refreshRagHealthBuckets(db, companyA, days, `cap:${days}`);
    const queued = [1, 2, 3, 4, 5, 6, 7].map(refresh);

    expect([...ragHealthBucketCache.keys()]).toEqual(["cap:1", "cap:2", "cap:3", "cap:4", "cap:7"]);
    for (let i = 0; i < 5; i += 1) {
      await vi.waitFor(() => expect(finish.length).toBeGreaterThan(i));
      finish[i]!();
    }
    await Promise.all(queued);
    expect(transaction).toHaveBeenCalledTimes(5);

    // A skipped window can be queued once there is room.
    const retried = refresh(5);
    await vi.waitFor(() => expect(finish.length).toBe(6));
    finish[5]!();
    await retried;
    expect(ragHealthBucketCache.get("cap:5")!.ts).toBeGreaterThan(0);
  });

  it("stops an abandoned RAG health transaction from starting more queries", async () => {
    vi.useFakeTimers();
    try {
      let lateStart!: () => Promise<unknown>;
      let releaseRuns!: (rows: unknown[]) => void;
      let midway!: Promise<unknown>;
      const select = vi.fn();
      const notStarted = { execute: vi.fn(), select };
      const slowTx = {
        execute: vi.fn()
          .mockResolvedValueOnce(undefined)
          .mockImplementationOnce(() => new Promise((resolve) => { releaseRuns = resolve; })),
        select,
      };
      const transaction = vi.fn()
        // still waiting for a connection at the deadline
        .mockImplementationOnce((fn: any) => {
          lateStart = () => fn(notStarted);
          return new Promise<never>(() => {});
        })
        // between the two queries at the deadline
        .mockImplementationOnce((fn: any) => (midway = fn(slowTx)));
      const db = { transaction } as any;
      const first = refreshRagHealthBuckets(db, companyA, 7, "late");
      const second = refreshRagHealthBuckets(db, companyA, 30, "midway");

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      await first;
      await expect(lateStart()).rejects.toThrow("abandoned");
      expect(notStarted.execute).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
      await second;
      releaseRuns([]);
      await expect(midway).rejects.toThrow("abandoned");
      expect(select).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ragHealthZeroHours excludes the snapshot's in-flight hour and tolerates missing hourly", () => {
    const ts = Date.parse("2026-01-01T02:30:00Z");
    const hourly = [
      { hour: "2026-01-01 01", runs: 5, stateRows: 0, succeeded: 0 },
      { hour: "2026-01-01 02", runs: 5, stateRows: 0, succeeded: 0 },
      { hour: "2026-01-01 00", runs: 2, stateRows: 2, succeeded: 0 },
    ];
    expect(ragHealthZeroHours(hourly, ts)).toEqual({
      zeroCoverageHours: ["2026-01-01 01"],
      zeroSuccessHours: ["2026-01-01 00"],
    });
    expect(ragHealthZeroHours(undefined, ts)).toEqual({ zeroCoverageHours: null, zeroSuccessHours: null });
  });

  it("ignores agent query overrides for the RAG health company scope", async () => {
    const db = createRagHealthDb([], []);
    const { app } = await createApp(agentActor(), {}, { db });

    const res = await request(app).get(`/api/plugins/rag-health?companyId=${companyB}`);

    expect(res.status).toBe(200);
    expect(res.body.companyId).toBe(companyA);
  }, 20_000);

  it("lets board users read RAG health for an accessible company", async () => {
    ragHealthBucketCache.set(`${companyA}:14`, {
      result: [{ status: "no-issue-page", count: 1 }],
      ts: Date.now(),
      loading: false,
    });
    const db = createRagHealthDb([], []);
    const { app } = await createApp(boardActor(), {}, { db });

    const res = await request(app).get(`/api/plugins/rag-health?companyId=${companyA}&days=14`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      companyId: companyA,
      windowDays: 14,
      pluginErrors: [],
      gbrainContextBuckets: [{ status: "no-issue-page", count: 1 }],
    });
  }, 20_000);

  it("rejects plugin installation for non-admin board users", async () => {
    const { app, loader } = await createApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
    });

    const res = await request(app)
      .post("/api/plugins/install")
      .send({ packageName: "paperclip-plugin-example" });

    expect(res.status).toBe(403);
    expect(loader.installPlugin).not.toHaveBeenCalled();
  }, 20_000);

  it("allows instance admins to install plugins", async () => {
    const pluginId = "11111111-1111-4111-8111-111111111111";
    const pluginKey = "paperclip.example";
    const discovered = {
      manifest: {
        id: pluginKey,
      },
    };

    mockRegistry.getByKey.mockResolvedValue({
      id: pluginId,
      pluginKey,
      packageName: "paperclip-plugin-example",
      version: "1.0.0",
    });
    mockRegistry.getById.mockResolvedValue({
      id: pluginId,
      pluginKey,
      packageName: "paperclip-plugin-example",
      version: "1.0.0",
    });
    mockLifecycle.load.mockResolvedValue(undefined);

    const { app, loader } = await createApp(
      {
        type: "board",
        userId: "admin-1",
        source: "session",
        isInstanceAdmin: true,
        companyIds: [],
      },
      { installPlugin: vi.fn().mockResolvedValue(discovered) },
    );

    const res = await request(app)
      .post("/api/plugins/install")
      .send({ packageName: "paperclip-plugin-example" });

    expect(res.status).toBe(200);
    expect(loader.installPlugin).toHaveBeenCalledWith({
      packageName: "paperclip-plugin-example",
      version: undefined,
    });
    expect(mockLifecycle.load).toHaveBeenCalledWith(pluginId);
  }, 20_000);

  it("rejects force=true without isLocalPath=true", async () => {
    const { app, loader } = await createApp(
      {
        type: "board",
        userId: "admin-1",
        source: "session",
        isInstanceAdmin: true,
        companyIds: [],
      },
      { installPlugin: vi.fn() },
    );

    const res = await request(app)
      .post("/api/plugins/install")
      .send({ packageName: "paperclip-plugin-example", force: true });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/force/i);
    expect(loader.installPlugin).not.toHaveBeenCalled();
  }, 20_000);

  it("threads force=true with isLocalPath=true to loader and skips lifecycle.load", async () => {
    const pluginId = "22222222-2222-4222-8222-222222222222";
    const pluginKey = "paperclip.example";
    const discovered = { manifest: { id: pluginKey } };

    mockRegistry.getByKey.mockResolvedValue({
      id: pluginId,
      pluginKey,
      packageName: "/app/packages/plugins/example",
      version: "1.0.0",
      status: "ready",
    });
    mockRegistry.getById.mockResolvedValue({
      id: pluginId,
      pluginKey,
      packageName: "/app/packages/plugins/example",
      version: "1.0.0",
      status: "ready",
    });

    const installPlugin = vi.fn().mockResolvedValue(discovered);
    const { app } = await createApp(
      {
        type: "board",
        userId: "admin-1",
        source: "session",
        isInstanceAdmin: true,
        companyIds: [],
      },
      { installPlugin },
    );

    const res = await request(app)
      .post("/api/plugins/install")
      .send({
        packageName: "/app/packages/plugins/example",
        isLocalPath: true,
        force: true,
      });

    expect(res.status).toBe(200);
    expect(installPlugin).toHaveBeenCalledWith({
      localPath: "/app/packages/plugins/example",
      force: true,
    });
    // Skipping lifecycle.load avoids restarting an in-flight worker; the
    // updated package_name/path takes effect on the next worker (re)start.
    expect(mockLifecycle.load).not.toHaveBeenCalled();
  }, 20_000);

  it("rejects plugin upgrades for non-admin board users", async () => {
    const pluginId = "11111111-1111-4111-8111-111111111111";
    const { app } = await createApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/upgrade`)
      .send({});

    expect(res.status).toBe(403);
    expect(mockRegistry.getById).not.toHaveBeenCalled();
    expect(mockLifecycle.upgrade).not.toHaveBeenCalled();
  }, 20_000);

  it.each([
    ["delete", "delete", "/api/plugins/11111111-1111-4111-8111-111111111111", undefined],
    ["enable", "post", "/api/plugins/11111111-1111-4111-8111-111111111111/enable", {}],
    ["disable", "post", "/api/plugins/11111111-1111-4111-8111-111111111111/disable", {}],
    ["config", "post", "/api/plugins/11111111-1111-4111-8111-111111111111/config", { configJson: {} }],
  ] as const)("rejects plugin %s for non-admin board users", async (_name, method, path, body) => {
    const { app } = await createApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
    });

    const req = method === "delete" ? request(app).delete(path) : request(app).post(path).send(body);
    const res = await req;

    expect(res.status).toBe(403);
    expect(mockRegistry.getById).not.toHaveBeenCalled();
    expect(mockRegistry.upsertConfig).not.toHaveBeenCalled();
    expect(mockLifecycle.unload).not.toHaveBeenCalled();
    expect(mockLifecycle.enable).not.toHaveBeenCalled();
    expect(mockLifecycle.disable).not.toHaveBeenCalled();
  }, 20_000);

  it("resolves plugin keys without probing the UUID id column for core plugin actions", async () => {
    const pluginKey = "paperclipqa.hello-plugin";
    const plugin = {
      id: pluginId,
      pluginKey,
      version: "1.0.0",
      status: "ready",
    };
    mockRegistry.getById.mockImplementation(() => {
      throw new Error("getById should not be called for plugin keys");
    });
    mockRegistry.getByKey.mockResolvedValue(plugin);
    mockLifecycle.unload.mockResolvedValue(plugin);
    mockLifecycle.enable.mockResolvedValue(plugin);
    mockLifecycle.disable.mockResolvedValue(plugin);

    const { app } = await createApp({
      type: "board",
      userId: "admin-1",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyA],
    });

    const inspectRes = await request(app).get(`/api/plugins/${pluginKey}`);
    const disableRes = await request(app).post(`/api/plugins/${pluginKey}/disable`).send({});
    const enableRes = await request(app).post(`/api/plugins/${pluginKey}/enable`).send({});
    const uninstallRes = await request(app).delete(`/api/plugins/${pluginKey}?purge=true`);

    expect(inspectRes.status).toBe(200);
    expect(disableRes.status).toBe(200);
    expect(enableRes.status).toBe(200);
    expect(uninstallRes.status).toBe(200);
    expect(mockRegistry.getById).not.toHaveBeenCalled();
    expect(mockRegistry.getByKey).toHaveBeenCalledWith(pluginKey);
    expect(mockLifecycle.disable).toHaveBeenCalledWith(pluginId, undefined);
    expect(mockLifecycle.enable).toHaveBeenCalledWith(pluginId);
    expect(mockLifecycle.unload).toHaveBeenCalledWith(pluginId, true);
  }, 20_000);

  it("allows instance admins to save company-scoped secret refs and sync plugin bindings", async () => {
    readyPlugin();
    const configJson = {
      apiKeyRef: { type: "secret_ref", secretId, version: "latest" },
    };
    mockSecretService.getById.mockResolvedValue({ id: secretId, companyId: companyA, status: "active" });
    mockSecretService.syncSecretRefsForTarget.mockResolvedValue([]);
    mockRegistry.upsertConfig.mockResolvedValue({ id: "config-1", pluginId, companyId: companyA, configJson });

    const { app } = await createApp({
      type: "board",
      userId: "admin-1",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyA],
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config`)
      .send({ companyId: companyA, configJson });

    expect(res.status).toBe(200);
    expect(mockSecretService.getById).toHaveBeenCalledWith(secretId);
    expect(mockSecretService.syncSecretRefsForTarget).toHaveBeenCalledWith(
      companyA,
      { targetType: "plugin", targetId: pluginId },
      [expect.objectContaining({ secretId, configPath: "apiKeyRef", versionSelector: "latest" })],
      { replaceAll: true },
    );
    expect(mockRegistry.upsertConfig).toHaveBeenCalledWith(pluginId, companyA, {
      companyId: companyA,
      configJson,
    });
  }, 20_000);

  it("rejects plugin config saves that reference another company's secret before syncing bindings", async () => {
    readyPlugin();
    mockSecretService.getById.mockResolvedValue({ id: secretId, companyId: companyB, status: "active" });
    mockSecretService.syncSecretRefsForTarget.mockResolvedValue([]);

    const { app } = await createApp({
      type: "board",
      userId: "admin-1",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyA],
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config`)
      .send({
        companyId: companyA,
        configJson: {
          apiKeyRef: { type: "secret_ref", secretId, version: "latest" },
        },
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/outside the selected company/i);
    expect(mockSecretService.syncSecretRefsForTarget).not.toHaveBeenCalled();
    expect(mockRegistry.upsertConfig).not.toHaveBeenCalled();
  }, 20_000);

  it("allows instance admins to upgrade plugins", async () => {
    const pluginId = "11111111-1111-4111-8111-111111111111";
    mockRegistry.getById.mockResolvedValue({
      id: pluginId,
      pluginKey: "paperclip.example",
      version: "1.0.0",
    });
    mockLifecycle.upgrade.mockResolvedValue({
      id: pluginId,
      version: "1.1.0",
    });

    const { app } = await createApp({
      type: "board",
      userId: "admin-1",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [],
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/upgrade`)
      .send({ version: "1.1.0" });

    expect(res.status).toBe(200);
    expect(mockLifecycle.upgrade).toHaveBeenCalledWith(pluginId, "1.1.0", { force: false });
  }, 20_000);
});

describe.sequential("scoped plugin API routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("dispatches manifest-declared scoped routes after company access checks", async () => {
    const pluginId = "11111111-1111-4111-8111-111111111111";
    const workerManager = {
      call: vi.fn().mockResolvedValue({
        status: 202,
        body: { ok: true },
      }),
    };
    mockRegistry.getById.mockResolvedValue(null);
    mockRegistry.getByKey.mockResolvedValue({
      id: pluginId,
      pluginKey: "paperclip.example",
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        id: "paperclip.example",
        capabilities: ["api.routes.register"],
        apiRoutes: [
          {
            routeKey: "smoke",
            method: "GET",
            path: "/smoke",
            auth: "board-or-agent",
            capability: "api.routes.register",
            companyResolution: { from: "query", key: "companyId" },
          },
        ],
      },
    });

    const { app } = await createApp(
      {
        type: "board",
        userId: "admin-1",
        source: "session",
        isInstanceAdmin: false,
        companyIds: ["company-1"],
      },
      {},
      { bridgeDeps: { workerManager } },
    );

    const res = await request(app)
      .get("/api/plugins/paperclip.example/api/smoke")
      .query({ companyId: "company-1" });

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ ok: true });
    expect(workerManager.call).toHaveBeenCalledWith(
      pluginId,
      "handleApiRequest",
      expect.objectContaining({
        routeKey: "smoke",
        method: "GET",
        companyId: "company-1",
        query: { companyId: "company-1" },
      }),
    );
  }, 20_000);
});

describe.sequential("plugin local folder routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRegistry.getCompanySettings.mockResolvedValue(null);
  });

  function readyLocalFolderPlugin() {
    mockRegistry.getById.mockResolvedValue({
      id: pluginId,
      pluginKey: "paperclip.example",
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        id: "paperclip.example",
        capabilities: ["local.folders"],
        localFolders: [
          {
            folderKey: "content-root",
            displayName: "Content root",
            access: "readWrite",
            requiredDirectories: ["docs"],
            requiredFiles: ["README.md"],
          },
        ],
      },
    });
  }

  it("rejects validation for undeclared local folder keys", async () => {
    readyLocalFolderPlugin();
    const { app } = await createApp(boardActor());

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/companies/${companyA}/local-folders/ssh/validate`)
      .send({ path: "/tmp" });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Local folder key is not declared");
    expect(mockRegistry.upsertCompanySettings).not.toHaveBeenCalled();
  });

  it("rejects saving undeclared local folder keys", async () => {
    readyLocalFolderPlugin();
    const { app } = await createApp(boardActor());

    const res = await request(app)
      .put(`/api/plugins/${pluginId}/companies/${companyA}/local-folders/ssh`)
      .send({ path: "/tmp" });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Local folder key is not declared");
    expect(mockRegistry.upsertCompanySettings).not.toHaveBeenCalled();
  });
});

describe.sequential("plugin tool and bridge authz", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("allows board tool execution without a runContext", async () => {
    const executeTool = vi.fn().mockResolvedValue({ content: "ok" });
    const { app } = await createApp(boardActor(), {}, {
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent: vi.fn(),
          getTool: vi.fn(() => ({ name: "paperclip.example:search" })),
          executeTool,
        },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: { q: "test" },
      });

    expect(res.status).toBe(200);
    expect(executeTool).toHaveBeenCalledWith(
      "paperclip.example:search",
      { q: "test" },
      {},
    );
  });

  it("allows board tool execution with MCP-style company-only runContext", async () => {
    const executeTool = vi.fn().mockResolvedValue({ content: "ok" });
    const { app } = await createApp(boardActor(), {}, {
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent: vi.fn(),
          getTool: vi.fn(() => ({ name: "paperclip.example:search" })),
          executeTool,
        },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: { q: "test" },
        runContext: {
          agentId: null,
          runId: null,
          companyId: companyA,
          projectId: null,
        },
      });

    expect(res.status).toBe(200);
    expect(executeTool).toHaveBeenCalledWith(
      "paperclip.example:search",
      { q: "test" },
      { companyId: companyA },
    );
  });

  it("rejects tool execution when the board user cannot access runContext.companyId", async () => {
    const executeTool = vi.fn();
    const getTool = vi.fn();
    const { app } = await createApp(boardActor(), {}, {
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent: vi.fn(),
          getTool,
          executeTool,
        },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: {},
        runContext: {
          agentId: agentA,
          runId: runA,
          companyId: companyB,
          projectId: projectA,
        },
      });

    expect(res.status).toBe(403);
    expect(getTool).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("rejects tool execution when any runContext reference is outside the company scope", async () => {
    const cases: Array<[string, Array<Array<Record<string, unknown>>>]> = [
      [
        "agentId",
        [
          [{ companyId: companyB }],
        ],
      ],
      [
        "runId company",
        [
          [{ companyId: companyA }],
          [{ companyId: companyB, agentId: agentA }],
        ],
      ],
      [
        "runId agent",
        [
          [{ companyId: companyA }],
          [{ companyId: companyA, agentId: "77777777-7777-4777-8777-777777777777" }],
        ],
      ],
      [
        "projectId",
        [
          [{ companyId: companyA }],
          [{ companyId: companyA, agentId: agentA }],
          [{ companyId: companyB }],
        ],
      ],
    ];

    for (const [label, rows] of cases) {
      const executeTool = vi.fn();
      const { app } = await createApp(boardActor(), {}, {
        db: createSelectQueueDb(rows),
        toolDeps: {
          toolDispatcher: {
            listToolsForAgent: vi.fn(),
            getTool: vi.fn(() => ({ name: "paperclip.example:search" })),
            executeTool,
          },
        },
      });

      const res = await request(app)
        .post("/api/plugins/tools/execute")
        .send({
          tool: "paperclip.example:search",
          parameters: {},
          runContext: {
            agentId: agentA,
            runId: runA,
            companyId: companyA,
            projectId: projectA,
          },
        });

      expect(res.status, label).toBe(403);
      expect(executeTool).not.toHaveBeenCalled();
    }
  });

  it("allows tool execution when agent, run, and project all belong to runContext.companyId", async () => {
    const executeTool = vi.fn().mockResolvedValue({ content: "ok" });
    const { app } = await createApp(boardActor(), {}, {
      db: createSelectQueueDb([
        [{ companyId: companyA }],
        [{ companyId: companyA, agentId: agentA }],
        [{ companyId: companyA }],
      ]),
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent: vi.fn(),
          getTool: vi.fn(() => ({ name: "paperclip.example:search" })),
          executeTool,
        },
      },
    });

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: { q: "test" },
        runContext: {
          agentId: agentA,
          runId: runA,
          companyId: companyA,
          projectId: projectA,
        },
      });

    expect(res.status).toBe(200);
    expect(executeTool).toHaveBeenCalledWith(
      "paperclip.example:search",
      { q: "test" },
      {
        agentId: agentA,
        runId: runA,
        companyId: companyA,
        projectId: projectA,
      },
    );
  });

  it.each([
    ["legacy data", "post", `/api/plugins/${pluginId}/bridge/data`, { key: "health" }],
    ["legacy action", "post", `/api/plugins/${pluginId}/bridge/action`, { key: "sync" }],
    ["url data", "post", `/api/plugins/${pluginId}/data/health`, {}],
    ["url action", "post", `/api/plugins/${pluginId}/actions/sync`, {}],
  ] as const)("rejects %s bridge calls without companyId for non-admin users", async (_name, _method, path, body) => {
    readyPlugin();
    const call = vi.fn();
    const { app } = await createApp(boardActor(), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
    });

    const res = await request(app)
      .post(path)
      .send(body);

    expect(res.status).toBe(403);
    expect(call).not.toHaveBeenCalled();
  });

  it("forwards authorized bridge company scope to the plugin worker", async () => {
    readyPlugin();
    const call = vi.fn().mockResolvedValue({ ok: true });
    const { app } = await createApp(boardActor(), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/data/health`)
      .send({ companyId: companyA, params: { view: "compact" } });

    expect(res.status).toBe(200);
    expect(call).toHaveBeenCalledWith(pluginId, "getData", {
      key: "health",
      companyId: companyA,
      params: { view: "compact" },
      renderEnvironment: null,
    });
  });

  it("allows omitted-company bridge calls for instance admins as global plugin actions", async () => {
    readyPlugin();
    const call = vi.fn().mockResolvedValue({ ok: true });
    const { app } = await createApp(boardActor({
      userId: "admin-1",
      isInstanceAdmin: true,
      companyIds: [],
    }), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/actions/sync`)
      .send({});

    expect(res.status).toBe(200);
    expect(call).toHaveBeenCalledWith(pluginId, "performAction", {
      key: "sync",
      params: {},
      actorContext: {
        type: "user",
        userId: "admin-1",
        agentId: null,
        runId: null,
        companyId: null,
      },
      renderEnvironment: null,
    }, pluginActionRpcTimeoutMs);
  });

  it("passes authenticated actor context and overrides spoofed company scope for plugin actions", async () => {
    readyPlugin();
    const call = vi.fn().mockResolvedValue({ ok: true });
    const { app } = await createApp(boardActor({ runId: runA }), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/actions/sync`)
      .send({
        companyId: companyA,
        params: {
          companyId: companyB,
          reviewerUserId: "spoofed-user",
        },
      });

    expect(res.status).toBe(200);
    expect(call).toHaveBeenCalledWith(pluginId, "performAction", {
      key: "sync",
      params: {
        companyId: companyA,
        reviewerUserId: "spoofed-user",
      },
      actorContext: {
        type: "user",
        userId: "user-1",
        agentId: null,
        runId: runA,
        companyId: companyA,
      },
      renderEnvironment: null,
    }, pluginActionRpcTimeoutMs);
  });

  it("uses null for board actor userId when no authenticated user id is present", async () => {
    readyPlugin();
    const call = vi.fn().mockResolvedValue({ ok: true });
    const { app } = await createApp(boardActor({ userId: undefined }), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/actions/sync`)
      .send({ companyId: companyA });

    expect(res.status).toBe(200);
    expect(call).toHaveBeenCalledWith(
      pluginId,
      "performAction",
      expect.objectContaining({
        actorContext: expect.objectContaining({
          type: "user",
          userId: null,
          companyId: companyA,
        }),
      }),
      pluginActionRpcTimeoutMs,
    );
  });

  it("allows agent-scoped plugin actions with authenticated actor context", async () => {
    readyPlugin();
    const call = vi.fn().mockResolvedValue({ ok: true });
    const { app } = await createApp(agentActor(), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/actions/sync`)
      .send({
        companyId: companyA,
        params: {
          companyId: companyB,
          reviewerAgentId: "spoofed-agent",
        },
      });

    expect(res.status).toBe(200);
    expect(call).toHaveBeenCalledWith(pluginId, "performAction", {
      key: "sync",
      params: {
        companyId: companyA,
        reviewerAgentId: "spoofed-agent",
      },
      actorContext: {
        type: "agent",
        userId: null,
        agentId: agentA,
        runId: runA,
        companyId: companyA,
      },
      renderEnvironment: null,
    }, pluginActionRpcTimeoutMs);

    call.mockClear();
    const legacyRes = await request(app)
      .post(`/api/plugins/${pluginId}/bridge/action`)
      .send({
        key: "sync",
        companyId: companyA,
        params: {
          companyId: companyB,
          reviewerAgentId: "spoofed-agent",
        },
      });

    expect(legacyRes.status).toBe(200);
    expect(call).toHaveBeenCalledWith(pluginId, "performAction", {
      key: "sync",
      params: {
        companyId: companyA,
        reviewerAgentId: "spoofed-agent",
      },
      actorContext: {
        type: "agent",
        userId: null,
        agentId: agentA,
        runId: runA,
        companyId: companyA,
      },
      renderEnvironment: null,
    }, pluginActionRpcTimeoutMs);
  });

  it("rejects agent plugin actions outside the authenticated company scope", async () => {
    readyPlugin();
    const call = vi.fn().mockResolvedValue({ ok: true });
    const { app } = await createApp(agentActor(), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/actions/sync`)
      .send({ companyId: companyB });

    expect(res.status).toBe(403);
    expect(call).not.toHaveBeenCalled();
  });

  it("attaches worker bridge errors to the HTTP logger context", async () => {
    readyPlugin();
    const call = vi.fn().mockRejectedValue(new Error("missing source_objects column"));
    const captured: Array<{ context: any; body: unknown }> = [];
    const { app } = await createApp(boardActor(), {}, {
      bridgeDeps: {
        workerManager: { call },
      },
      captureJsonContext: (context, body) => {
        captured.push({ context, body });
      },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/data/source-objects`)
      .send({ companyId: companyA });

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      code: "UNKNOWN",
      message: "missing source_objects column",
    });
    expect(captured.at(-1)?.context?.error).toMatchObject({
      message: "missing source_objects column",
      details: {
        pluginId,
        pluginKey: "paperclip.example",
        bridgeMethod: "getData",
        dataKey: "source-objects",
        bridgeCode: "UNKNOWN",
      },
    });
  });

  it("rejects manual job triggers for non-admin board users", async () => {
    const scheduler = { triggerJob: vi.fn() };
    const jobStore = { getJobByIdForPlugin: vi.fn() };
    const { app } = await createApp(boardActor(), {}, {
      jobDeps: { scheduler, jobStore },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/jobs/job-1/trigger`)
      .send({});

    expect(res.status).toBe(403);
    expect(scheduler.triggerJob).not.toHaveBeenCalled();
    expect(jobStore.getJobByIdForPlugin).not.toHaveBeenCalled();
  }, 15_000);

  it("allows manual job triggers for instance admins", async () => {
    readyPlugin();
    const scheduler = { triggerJob: vi.fn().mockResolvedValue({ runId: "run-1", jobId: "job-1" }) };
    const jobStore = { getJobByIdForPlugin: vi.fn().mockResolvedValue({ id: "job-1" }) };
    const { app } = await createApp(boardActor({
      userId: "admin-1",
      isInstanceAdmin: true,
      companyIds: [],
    }), {}, {
      jobDeps: { scheduler, jobStore },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/jobs/job-1/trigger`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ runId: "run-1", jobId: "job-1" });
    expect(scheduler.triggerJob).toHaveBeenCalledWith("job-1", "manual");
  });

  // ─── Agent JWT tool execution (cherry-picked from #5549) ─────────────────────

  it("rejects board users with no company memberships from listing plugin tools", async () => {
    const listToolsForAgent = vi.fn(() => []);
    const { app } = await createApp(
      boardActor({ companyIds: [], isInstanceAdmin: false, source: "session" }),
      {},
      {
        toolDeps: {
          toolDispatcher: {
            listToolsForAgent,
            getTool: vi.fn(),
            executeTool: vi.fn(),
          },
        },
      },
    );

    const res = await request(app).get("/api/plugins/tools");

    expect(res.status).toBe(403);
    expect(listToolsForAgent).not.toHaveBeenCalled();
  });

  it("allows agent JWT to list available plugin tools", async () => {
    const listToolsForAgent = vi.fn(() => []);
    const { app } = await createApp(agentActor(), {}, {
      toolDeps: {
        toolDispatcher: {
          listToolsForAgent,
          getTool: vi.fn(),
          executeTool: vi.fn(),
        },
      },
    });

    const res = await request(app).get("/api/plugins/tools");

    expect(res.status).toBe(200);
    expect(listToolsForAgent).toHaveBeenCalled();
  });

  it("allows agent JWT to execute a tool within its company scope", async () => {
    const executeTool = vi.fn().mockResolvedValue({ content: "ok" });
    const { app } = await createApp(
      agentActor(),
      {},
      {
        db: createSelectQueueDb([
          [{ companyId: companyA }],
          [{ companyId: companyA, agentId: agentA }],
          [{ companyId: companyA }],
        ]),
        toolDeps: {
          toolDispatcher: {
            listToolsForAgent: vi.fn(),
            getTool: vi.fn(() => ({ name: "paperclip.example:search", pluginDbId: pluginId })),
            executeTool,
          },
        },
      },
    );

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: { q: "test" },
        runContext: { agentId: agentA, runId: runA, companyId: companyA, projectId: projectA },
      });

    expect(res.status).toBe(200);
    expect(executeTool).toHaveBeenCalledWith(
      "paperclip.example:search",
      { q: "test" },
      { agentId: agentA, runId: runA, companyId: companyA, projectId: projectA },
    );
  });

  it("rejects agent JWT when runContext.companyId is outside the agent's company scope", async () => {
    const executeTool = vi.fn();
    const { app } = await createApp(
      agentActor(),
      {},
      {
        db: createSelectQueueDb([]),
        toolDeps: {
          toolDispatcher: {
            listToolsForAgent: vi.fn(),
            getTool: vi.fn(() => ({ name: "paperclip.example:search", pluginDbId: pluginId })),
            executeTool,
          },
        },
      },
    );

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: {},
        runContext: { agentId: agentA, runId: runA, companyId: companyB, projectId: projectA },
      });

    expect(res.status).toBe(403);
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("rejects agent JWT when runContext.agentId does not belong to runContext.companyId", async () => {
    const otherAgent = "77777777-7777-4777-8777-777777777777";
    const executeTool = vi.fn();
    const { app } = await createApp(
      agentActor(),
      {},
      {
        db: createSelectQueueDb([
          [{ companyId: companyB }],
        ]),
        toolDeps: {
          toolDispatcher: {
            listToolsForAgent: vi.fn(),
            getTool: vi.fn(() => ({ name: "paperclip.example:search", pluginDbId: pluginId })),
            executeTool,
          },
        },
      },
    );

    const res = await request(app)
      .post("/api/plugins/tools/execute")
      .send({
        tool: "paperclip.example:search",
        parameters: {},
        runContext: { agentId: otherAgent, runId: runA, companyId: companyA, projectId: projectA },
      });

    expect(res.status).toBe(403);
    expect(executeTool).not.toHaveBeenCalled();
  });
});

describe.sequential("GET /api/plugins/alerts/plugin-health", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns ok with empty alerts when no plugins are in error state", async () => {
    mockRegistry.listByStatus.mockResolvedValue([]);
    const { app } = await createApp(boardActor());
    const res = await request(app).get("/api/plugins/alerts/plugin-health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.alerts).toEqual([]);
    expect(res.body.checkedAt).toBeDefined();
    expect(mockRegistry.listByStatus).toHaveBeenCalledWith("error");
  });

  it("returns firing with alert entries when plugins are in error state", async () => {
    const errorPlugin = {
      id: pluginId,
      pluginKey: "paperclip.example",
      status: "error",
      lastError: "Connection refused",
      updatedAt: new Date("2026-01-15T12:00:00Z"),
    };
    mockRegistry.listByStatus.mockResolvedValue([errorPlugin]);
    const { app } = await createApp(boardActor());
    const res = await request(app).get("/api/plugins/alerts/plugin-health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("firing");
    expect(res.body.alerts).toHaveLength(1);
    const alert = res.body.alerts[0];
    expect(alert.alertname).toBe("PaperclipPluginError");
    expect(alert.severity).toBe("page");
    expect(alert.pluginId).toBe(pluginId);
    expect(alert.pluginKey).toBe("paperclip.example");
    expect(alert.status).toBe("error");
    expect(alert.lastError).toBe("Connection refused");
    expect(alert.summary).toBe("Plugin paperclip.example is in error state");
    expect(alert.updatedAt).toBe("2026-01-15T12:00:00.000Z");
  });

  it("sets lastError to null and uses fallback description when lastError is absent", async () => {
    const errorPlugin = {
      id: pluginId,
      pluginKey: "paperclip.example",
      status: "error",
      lastError: null,
      updatedAt: new Date("2026-01-15T12:00:00Z"),
    };
    mockRegistry.listByStatus.mockResolvedValue([errorPlugin]);
    const { app } = await createApp(boardActor());
    const res = await request(app).get("/api/plugins/alerts/plugin-health");
    expect(res.status).toBe(200);
    expect(res.body.alerts[0].lastError).toBeNull();
    expect(res.body.alerts[0].description).toContain("without a recorded last_error");
  });

  it("rejects non-board callers with 403", async () => {
    const { app } = await createApp(agentActor());
    const res = await request(app).get("/api/plugins/alerts/plugin-health");
    expect(res.status).toBe(403);
    expect(mockRegistry.listByStatus).not.toHaveBeenCalled();
  });

  it("BLO-20957: surfaces a scheduled job with a sustained failure streak, even when the plugin worker itself is healthy", async () => {
    mockRegistry.listByStatus.mockResolvedValue([]);
    mockRegistry.getById.mockResolvedValue({
      id: pluginId,
      pluginKey: "paperclip-plugin-alertmanager",
    });
    const jobStore = {
      listJobsWithFailureStreak: vi.fn().mockResolvedValue([
        {
          job: { id: "job-1", pluginId, jobKey: "check-alert-escalations" },
          companyId: "company-a",
          consecutiveFailures: 3,
          lastError: 'Plugin is not allowed to perform "issues.list": company context is required',
        },
      ]),
    };
    const { app } = await createApp(boardActor(), {}, {
      jobDeps: { scheduler: {}, jobStore },
    });

    const res = await request(app).get("/api/plugins/alerts/plugin-health");

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("firing");
    expect(res.body.alerts).toHaveLength(1);
    const alert = res.body.alerts[0];
    expect(alert.alertname).toBe("PaperclipPluginScheduledJobFailing");
    expect(alert.severity).toBe("page");
    expect(alert.pluginId).toBe(pluginId);
    expect(alert.pluginKey).toBe("paperclip-plugin-alertmanager");
    expect(alert.jobKey).toBe("check-alert-escalations");
    expect(alert.consecutiveFailures).toBe(3);
    expect(alert.lastError).toContain("company context is required");
    expect(jobStore.listJobsWithFailureStreak).toHaveBeenCalledWith(3);
  });

  it("BLO-20957 review: names the failing tenant, so a responder knows which of N companies is broken", async () => {
    mockRegistry.listByStatus.mockResolvedValue([]);
    mockRegistry.getById.mockResolvedValue({
      id: pluginId,
      pluginKey: "paperclip-plugin-slack",
    });
    // Two tenants of the same job failing independently must produce two
    // distinct, individually-actionable alerts — not one smeared alert.
    const jobStore = {
      listJobsWithFailureStreak: vi.fn().mockResolvedValue([
        {
          job: { id: "job-1", pluginId, jobKey: "commit-pending-approvals" },
          companyId: "company-a",
          consecutiveFailures: 3,
          lastError: "company context is required",
        },
        {
          job: { id: "job-1", pluginId, jobKey: "commit-pending-approvals" },
          companyId: "company-b",
          consecutiveFailures: 4,
          lastError: "company context is required",
        },
      ]),
    };
    const { app } = await createApp(boardActor(), {}, {
      jobDeps: { scheduler: {}, jobStore },
    });

    const res = await request(app).get("/api/plugins/alerts/plugin-health");

    expect(res.status).toBe(200);
    expect(res.body.alerts).toHaveLength(2);
    expect(res.body.alerts.map((a: { companyId: string }) => a.companyId).sort()).toEqual([
      "company-a",
      "company-b",
    ]);
    // The tenant must be legible from the human-facing text too, not only
    // from a machine field.
    expect(res.body.alerts[0].description).toContain("company-a");
  });

  it("BLO-20957 review: labels an instance-scoped streak instead of emitting a bare null company", async () => {
    mockRegistry.listByStatus.mockResolvedValue([]);
    mockRegistry.getById.mockResolvedValue({
      id: pluginId,
      pluginKey: "paperclip-plugin-alertmanager",
    });
    const jobStore = {
      listJobsWithFailureStreak: vi.fn().mockResolvedValue([
        {
          job: { id: "job-1", pluginId, jobKey: "check-alert-escalations" },
          companyId: null,
          consecutiveFailures: 3,
          lastError: "Failed to enumerate configured companies: registry unavailable",
        },
      ]),
    };
    const { app } = await createApp(boardActor(), {}, {
      jobDeps: { scheduler: {}, jobStore },
    });

    const res = await request(app).get("/api/plugins/alerts/plugin-health");

    expect(res.status).toBe(200);
    const alert = res.body.alerts[0];
    expect(alert.companyId).toBeNull();
    expect(alert.description).toContain("instance-scoped");
  });

  it("does not query job failure streaks when no job scheduling dependencies are wired", async () => {
    mockRegistry.listByStatus.mockResolvedValue([]);
    const { app } = await createApp(boardActor());

    const res = await request(app).get("/api/plugins/alerts/plugin-health");

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.alerts).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// BLO-20794 / BLO-20871 — plugin config secret masking and masked round-trip
// ---------------------------------------------------------------------------

const CONFIG_SECRET = "sentinel-live-bearer-do-not-leak";
const POINTER_PAYLOAD_SECRET = "pointer-payload-live-secret";
const DIRECT_INPUT_SECRET = "direct-inline-live-secret";

/** Manifest shape under test: one declared secret, one plain field. */
const maskingSchema = {
  type: "object",
  properties: {
    webhookToken: { type: "string", writeOnly: true },
    // Declared without `type` on purpose. A manifest that writes
    // `type: "string", format: "secret-ref"` makes Ajv reject the pointer
    // object form outright — that is the pre-existing BLO-20219 defect and is
    // out of scope here; constraining it would only test that bug.
    apiKeyRef: { format: "secret-ref" },
    endpoint: { type: "string" },
  },
};

function maskingPlugin(schema: Record<string, unknown> | undefined = maskingSchema) {
  mockRegistry.getById.mockResolvedValue({
    id: pluginId,
    pluginKey: "paperclip.example",
    version: "1.0.0",
    status: "ready",
    manifestJson: schema ? { instanceConfigSchema: schema } : {},
  });
}

/**
 * Back the registry config methods with a mutable store so a GET → POST → read
 * sequence exercises real persistence semantics rather than a fixed stub. The
 * value left in `store.configJson` after a POST is exactly what `upsertConfig`
 * writes to `plugin_config.config_json`.
 */
function seedConfigStore(configJson: Record<string, unknown>) {
  const store: { configJson: Record<string, unknown> } = { configJson: structuredClone(configJson) };
  mockRegistry.getConfig.mockImplementation(async () => ({
    id: "config-1",
    pluginId,
    companyId: companyA,
    configJson: store.configJson,
  }));
  mockRegistry.upsertConfig.mockImplementation(async (_pluginId, _companyId, input) => {
    store.configJson = input.configJson;
    return { id: "config-1", pluginId, companyId: companyA, configJson: store.configJson };
  });
  return store;
}

function adminActor() {
  return {
    type: "board",
    userId: "admin-1",
    source: "session",
    isInstanceAdmin: true,
    companyIds: [companyA],
  };
}

describe.sequential("plugin config secret masking (BLO-20794)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRegistry.getConfig.mockReset();
    mockRegistry.upsertConfig.mockReset();
    ragHealthBucketCache.clear();
    mockSecretService.getById.mockResolvedValue({ id: secretId, companyId: companyA, status: "active" });
    mockSecretService.syncSecretRefsForTarget.mockResolvedValue([]);
  });

  // These tests exercise the shared registry mocks heavily. Later suites in this file
  // assert `not.toHaveBeenCalled()` on them, so leave the mocks clean on the way out
  // rather than relying on the next suite to clear them for us.
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("rejects a config read from a board org member who cannot write it", async () => {
    maskingPlugin();
    seedConfigStore({ webhookToken: CONFIG_SECRET, endpoint: "https://alerts.example.com" });
    const { app } = await createApp(boardActor());

    const res = await request(app).get(`/api/plugins/${pluginId}/config?companyId=${companyA}`);

    expect(res.status).toBe(403);
    expect(mockRegistry.getConfig).not.toHaveBeenCalled();
    expect(JSON.stringify(res.body)).not.toContain(CONFIG_SECRET);
  }, 20_000);

  it("rejects a config test from a board org member who cannot write it", async () => {
    maskingPlugin();
    const { app } = await createApp(boardActor());

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config/test`)
      .send({ companyId: companyA, configJson: { webhookToken: "__redacted__" } });

    expect(res.status).toBe(403);
    expect(mockRegistry.getConfig).not.toHaveBeenCalled();
  }, 20_000);

  it("never emits the stored secret to an authorized reader, and keeps non-secret fields intact", async () => {
    maskingPlugin();
    seedConfigStore({
      webhookToken: CONFIG_SECRET,
      apiKeyRef: { type: "secret_ref", secretId, version: "latest" },
      endpoint: "https://alerts.example.com",
    });
    const { app } = await createApp(adminActor());

    const res = await request(app).get(`/api/plugins/${pluginId}/config?companyId=${companyA}`);

    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(CONFIG_SECRET);
    expect(res.body.configJson.webhookToken).toBe("__redacted__");
    // Non-secret field survives — guards against blanking the whole response.
    expect(res.body.configJson.endpoint).toBe("https://alerts.example.com");
    // The pointer is not a secret and must keep rendering in the config form.
    expect(res.body.configJson.apiKeyRef).toEqual({ type: "secret_ref", secretId, version: "latest" });
  }, 20_000);

  it("masks a credential-named field the manifest never declared", async () => {
    maskingPlugin({ type: "object", properties: { endpoint: { type: "string" } } });
    seedConfigStore({ webhookToken: CONFIG_SECRET, endpoint: "https://alerts.example.com" });
    const { app } = await createApp(adminActor());

    const res = await request(app).get(`/api/plugins/${pluginId}/config?companyId=${companyA}`);

    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(CONFIG_SECRET);
    expect(res.body.configJson.endpoint).toBe("https://alerts.example.com");
  }, 20_000);

  it("preserves the stored secret when the masked response is posted back unchanged", async () => {
    maskingPlugin();
    const store = seedConfigStore({
      webhookToken: CONFIG_SECRET,
      apiKeyRef: { type: "secret_ref", secretId, version: "latest" },
      endpoint: "https://alerts.example.com",
    });
    const { app } = await createApp(adminActor());

    // 1. Read it masked.
    const readRes = await request(app).get(`/api/plugins/${pluginId}/config?companyId=${companyA}`);
    expect(readRes.status).toBe(200);
    expect(readRes.body.configJson.webhookToken).toBe("__redacted__");

    // 2. Post the exact masked payload back, unmodified — the UI's save path.
    const writeRes = await request(app)
      .post(`/api/plugins/${pluginId}/config`)
      .send({ companyId: companyA, configJson: readRes.body.configJson });
    expect(writeRes.status).toBe(200);

    // 3. Read storage directly: the original secret must still be there.
    expect(store.configJson.webhookToken).toBe(CONFIG_SECRET);
    expect(JSON.stringify(store.configJson)).not.toContain("__redacted__");
    expect(store.configJson.endpoint).toBe("https://alerts.example.com");
    expect(store.configJson.apiKeyRef).toEqual({ type: "secret_ref", secretId, version: "latest" });

    // The write response must not hand the secret back either.
    expect(JSON.stringify(writeRes.body)).not.toContain(CONFIG_SECRET);
  }, 20_000);

  it("persists a genuinely rotated secret instead of restoring the old one", async () => {
    maskingPlugin();
    const store = seedConfigStore({ webhookToken: CONFIG_SECRET, endpoint: "https://alerts.example.com" });
    const { app } = await createApp(adminActor());

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config`)
      .send({
        companyId: companyA,
        configJson: { webhookToken: "rotated-bearer", endpoint: "https://alerts.example.com" },
      });

    expect(res.status).toBe(200);
    expect(store.configJson.webhookToken).toBe("rotated-bearer");
  }, 20_000);

  it("drops the mask sentinel rather than persisting it when nothing is stored", async () => {
    maskingPlugin();
    const store = seedConfigStore({});
    mockRegistry.getConfig.mockResolvedValue(null);
    mockRegistry.upsertConfig.mockImplementation(async (_pluginId, _companyId, input) => {
      store.configJson = input.configJson;
      return { id: "config-1", pluginId, companyId: companyA, configJson: store.configJson };
    });
    const { app } = await createApp(adminActor());

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config`)
      .send({ companyId: companyA, configJson: { webhookToken: "__redacted__", endpoint: "https://x.example.com" } });

    expect(res.status).toBe(200);
    expect(store.configJson).toEqual({ endpoint: "https://x.example.com" });
  }, 20_000);

  it("re-homes nothing when an array entry is deleted, matching entries by identity", async () => {
    // BLO-20871 review finding: positional restore would hand `token-alpha` to
    // beta's endpoint. A manifest-designated immutable identity keeps each
    // secret with its own entry; without one this save is refused outright (see
    // the reorder test below).
    maskingPlugin({
      type: "object",
      properties: {
        endpoint: { type: "string" },
        targets: {
          type: "array",
          items: { type: "object", "x-paperclip-identity": "name" },
        },
      },
    });
    const store = seedConfigStore({
      targets: [
        { name: "alpha", token: "token-alpha-live" },
        { name: "beta", token: "token-beta-live" },
      ],
    });
    const { app } = await createApp(adminActor());

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config`)
      .send({
        companyId: companyA,
        configJson: { targets: [{ name: "beta", token: "__redacted__" }] },
      });

    expect(res.status).toBe(200);
    expect(store.configJson).toEqual({ targets: [{ name: "beta", token: "token-beta-live" }] });
    expect(JSON.stringify(store.configJson)).not.toContain("token-alpha-live");
  }, 20_000);

  it("rejects the save when a masked array entry cannot be matched to storage", async () => {
    // No stable identity on the entries, and the array shrank — restoring by
    // position could only guess, so the write is refused outright.
    maskingPlugin({ type: "object", properties: { endpoint: { type: "string" } } });
    const store = seedConfigStore({
      targets: [{ token: "token-alpha-live" }, { token: "token-beta-live" }],
    });
    const { app } = await createApp(adminActor());

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config`)
      .send({ companyId: companyA, configJson: { targets: [{ token: "__redacted__" }] } });

    expect(res.status).toBe(400);
    expect(res.body.unresolvedMaskPaths).toEqual(["targets.0"]);
    // Storage is untouched, and no sentinel was written.
    expect(store.configJson).toEqual({
      targets: [{ token: "token-alpha-live" }, { token: "token-beta-live" }],
    });
    expect(mockRegistry.upsertConfig).not.toHaveBeenCalled();
  }, 20_000);

  it("restores the stored secret before validating against a constrained schema", async () => {
    // `__redacted__` is 12 chars; a minLength of 20 proves the merge runs first.
    maskingPlugin({
      type: "object",
      properties: { webhookToken: { type: "string", writeOnly: true, minLength: 20 } },
      required: ["webhookToken"],
    });
    const store = seedConfigStore({ webhookToken: CONFIG_SECRET });
    const { app } = await createApp(adminActor());

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config`)
      .send({ companyId: companyA, configJson: { webhookToken: "__redacted__" } });

    expect(res.status).toBe(200);
    expect(store.configJson.webhookToken).toBe(CONFIG_SECRET);
  }, 20_000);

  it("hands the worker the restored secret, never the sentinel", async () => {
    maskingPlugin();
    seedConfigStore({ webhookToken: CONFIG_SECRET, endpoint: "https://alerts.example.com" });
    const workerCall = vi.fn().mockResolvedValue({ ok: true });
    const { app } = await createApp(adminActor(), {}, {
      bridgeDeps: { workerManager: { isRunning: () => true, call: workerCall } },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config`)
      .send({ companyId: companyA, configJson: { webhookToken: "__redacted__", endpoint: "https://alerts.example.com" } });

    expect(res.status).toBe(200);
    expect(workerCall).toHaveBeenCalledWith(
      pluginId,
      "configChanged",
      expect.objectContaining({ config: expect.objectContaining({ webhookToken: CONFIG_SECRET }) }),
    );
  }, 20_000);

  it("tests an unchanged masked config against the stored secret", async () => {
    maskingPlugin();
    seedConfigStore({ webhookToken: CONFIG_SECRET, endpoint: "https://alerts.example.com" });
    const workerCall = vi.fn().mockResolvedValue({ ok: true });
    const { app } = await createApp(adminActor(), {}, {
      bridgeDeps: { workerManager: { isRunning: () => true, call: workerCall } },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config/test`)
      .send({ companyId: companyA, configJson: { webhookToken: "__redacted__", endpoint: "https://alerts.example.com" } });

    expect(res.status).toBe(200);
    expect(workerCall).toHaveBeenCalledWith(
      pluginId,
      "validateConfig",
      { config: expect.objectContaining({ webhookToken: CONFIG_SECRET }) },
    );
  }, 20_000);

  it("redacts the restored secret from worker warnings", async () => {
    // BLO-20871 review finding: the worker legitimately receives plaintext, and
    // its diagnostics are author-controlled strings returned verbatim, so a
    // worker could echo the credential straight back out of /config/test.
    maskingPlugin();
    seedConfigStore({ webhookToken: CONFIG_SECRET, endpoint: "https://alerts.example.com" });
    const workerCall = vi.fn().mockResolvedValue({
      ok: true,
      warnings: [`token ${CONFIG_SECRET} is close to expiry`],
    });
    const { app } = await createApp(adminActor(), {}, {
      bridgeDeps: { workerManager: { isRunning: () => true, call: workerCall } },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config/test`)
      .send({ companyId: companyA, configJson: { webhookToken: "__redacted__", endpoint: "https://alerts.example.com" } });

    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(CONFIG_SECRET);
    expect(res.body.message).toContain("__redacted__");
    expect(res.body.message).toContain("close to expiry");
  }, 20_000);

  it("normalizes pointer input and redacts discarded pointer and direct values from warnings", async () => {
    maskingPlugin();
    seedConfigStore({ endpoint: "https://alerts.example.com" });
    const workerCall = vi.fn().mockResolvedValue({
      ok: true,
      warnings: ["pointer " + POINTER_PAYLOAD_SECRET + "; direct " + DIRECT_INPUT_SECRET],
    });
    const { app } = await createApp(adminActor(), {}, {
      bridgeDeps: { workerManager: { isRunning: () => true, call: workerCall } },
    });

    const res = await request(app)
      .post("/api/plugins/" + pluginId + "/config/test")
      .send({
        companyId: companyA,
        configJson: {
          apiKeyRef: {
            type: "secret_ref",
            secretId,
            version: "latest",
            value: POINTER_PAYLOAD_SECRET,
          },
          webhookToken: DIRECT_INPUT_SECRET,
          endpoint: "https://alerts.example.com",
        },
      });

    expect(res.status).toBe(200);
    expect(workerCall).toHaveBeenCalledWith(pluginId, "validateConfig", {
      config: {
        apiKeyRef: { type: "secret_ref", secretId, version: "latest" },
        webhookToken: DIRECT_INPUT_SECRET,
        endpoint: "https://alerts.example.com",
      },
    });
    expect(JSON.stringify(res.body)).not.toContain(POINTER_PAYLOAD_SECRET);
    expect(JSON.stringify(res.body)).not.toContain(DIRECT_INPUT_SECRET);
    expect(res.body.message).toContain("__redacted__");
  }, 20_000);

  it("redacts the restored secret from worker errors", async () => {
    maskingPlugin();
    seedConfigStore({ webhookToken: CONFIG_SECRET, endpoint: "https://alerts.example.com" });
    const workerCall = vi.fn().mockResolvedValue({
      ok: false,
      errors: [`upstream rejected bearer ${CONFIG_SECRET}`],
    });
    const { app } = await createApp(adminActor(), {}, {
      bridgeDeps: { workerManager: { isRunning: () => true, call: workerCall } },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config/test`)
      .send({ companyId: companyA, configJson: { webhookToken: "__redacted__", endpoint: "https://alerts.example.com" } });

    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(CONFIG_SECRET);
    expect(res.body.message).toContain("upstream rejected bearer");
  }, 20_000);

  it("redacts the restored secret from a thrown worker RPC error", async () => {
    // The 502 path carries worker-controlled `message` and free-form `details`.
    maskingPlugin();
    seedConfigStore({ webhookToken: CONFIG_SECRET, endpoint: "https://alerts.example.com" });
    const workerCall = vi.fn().mockRejectedValue(
      new Error(`connect failed using ${CONFIG_SECRET}`),
    );
    const { app } = await createApp(adminActor(), {}, {
      bridgeDeps: { workerManager: { isRunning: () => true, call: workerCall } },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config/test`)
      .send({ companyId: companyA, configJson: { webhookToken: "__redacted__", endpoint: "https://alerts.example.com" } });

    expect(JSON.stringify(res.body)).not.toContain(CONFIG_SECRET);
  }, 20_000);

  it("redacts discarded pointer payload leaves from thrown worker errors", async () => {
    maskingPlugin();
    seedConfigStore({ endpoint: "https://alerts.example.com" });
    const workerCall = vi.fn().mockRejectedValue(
      new Error("connect failed using " + POINTER_PAYLOAD_SECRET),
    );
    const { app } = await createApp(adminActor(), {}, {
      bridgeDeps: { workerManager: { isRunning: () => true, call: workerCall } },
    });

    const res = await request(app)
      .post("/api/plugins/" + pluginId + "/config/test")
      .send({
        companyId: companyA,
        configJson: {
          apiKeyRef: {
            type: "secret_ref",
            secretId,
            version: "latest",
            value: POINTER_PAYLOAD_SECRET,
          },
          endpoint: "https://alerts.example.com",
        },
      });

    expect(res.status).toBe(502);
    expect(workerCall).toHaveBeenCalledWith(pluginId, "validateConfig", {
      config: {
        apiKeyRef: { type: "secret_ref", secretId, version: "latest" },
        endpoint: "https://alerts.example.com",
      },
    });
    expect(JSON.stringify(res.body)).not.toContain(POINTER_PAYLOAD_SECRET);
  }, 20_000);

  it("redacts a credential containing JSON metacharacters", async () => {
    // Redacting the 502 payload by stringify -> replace -> parse would miss
    // this: JSON.stringify escapes the quote and backslash, so the raw secret
    // never appears in the serialized text and survives verbatim. The walk has
    // to compare against real string values, not the serialized form.
    const awkwardSecret = 'sk-live-a"b\\c-xyz';
    maskingPlugin();
    seedConfigStore({ webhookToken: awkwardSecret, endpoint: "https://alerts.example.com" });
    const workerCall = vi.fn().mockRejectedValue(
      new Error(`connect failed using ${awkwardSecret}`),
    );
    const { app } = await createApp(adminActor(), {}, {
      bridgeDeps: { workerManager: { isRunning: () => true, call: workerCall } },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config/test`)
      .send({ companyId: companyA, configJson: { webhookToken: "__redacted__", endpoint: "https://alerts.example.com" } });

    expect(JSON.stringify(res.body)).not.toContain("sk-live-a");
  }, 20_000);

  // ---------------------------------------------------------------------------
  // Round-6 review findings (BLO-20871)
  // ---------------------------------------------------------------------------

  /** A declared secret that is an object, not a string. */
  const structuredSchema = {
    type: "object",
    properties: {
      auth: {
        type: "object",
        "x-paperclip-secret": true,
        properties: { user: { type: "string" }, password: { type: "string" } },
      },
      endpoint: { type: "string" },
    },
  };

  it("never emits a structured declared secret's leaves to an authorized reader", async () => {
    maskingPlugin(structuredSchema);
    seedConfigStore({
      auth: { user: "svc", password: CONFIG_SECRET },
      endpoint: "https://alerts.example.com",
    });
    const { app } = await createApp(adminActor());

    const res = await request(app)
      .get(`/api/plugins/${pluginId}/config`)
      .query({ companyId: companyA });

    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(CONFIG_SECRET);
    expect(res.body.configJson.endpoint).toBe("https://alerts.example.com");
  }, 20_000);

  it("redacts an object-shaped secret's leaves from worker warnings", async () => {
    // The masked container recorded no nested strings, so `password` was unknown
    // to the diagnostic scrubber and a worker echoing it leaked the credential
    // straight back through the endpoint that masks it.
    maskingPlugin(structuredSchema);
    seedConfigStore({
      auth: { user: "svc", password: CONFIG_SECRET },
      endpoint: "https://alerts.example.com",
    });
    const workerCall = vi.fn().mockResolvedValue({
      ok: true,
      warnings: [`401 rejected for ${CONFIG_SECRET}`],
    });
    const { app } = await createApp(adminActor(), {}, {
      bridgeDeps: { workerManager: { isRunning: () => true, call: workerCall } },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config/test`)
      .send({
        companyId: companyA,
        configJson: { auth: "__redacted__", endpoint: "https://alerts.example.com" },
      });

    // The worker must still receive the real credential, or the test is useless.
    expect(workerCall.mock.calls[0]?.[2]?.config).toEqual({
      auth: { user: "svc", password: CONFIG_SECRET },
      endpoint: "https://alerts.example.com",
    });
    expect(JSON.stringify(res.body)).not.toContain(CONFIG_SECRET);
  }, 20_000);

  it("redacts an object-shaped secret's leaves from a thrown worker error", async () => {
    maskingPlugin(structuredSchema);
    seedConfigStore({
      auth: { user: "svc", password: CONFIG_SECRET },
      endpoint: "https://alerts.example.com",
    });
    const workerCall = vi.fn().mockRejectedValue(
      new Error(`connect failed using ${CONFIG_SECRET}`),
    );
    const { app } = await createApp(adminActor(), {}, {
      bridgeDeps: { workerManager: { isRunning: () => true, call: workerCall } },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config/test`)
      .send({
        companyId: companyA,
        configJson: { auth: "__redacted__", endpoint: "https://alerts.example.com" },
      });

    expect(JSON.stringify(res.body)).not.toContain(CONFIG_SECRET);
  }, 20_000);

  it("redacts an array-shaped secret's leaves from worker warnings", async () => {
    const arraySchema = {
      type: "object",
      properties: { keys: { type: "array", "x-paperclip-secret": true } },
    };
    maskingPlugin(arraySchema);
    seedConfigStore({ keys: [CONFIG_SECRET, "second-live-key"] });
    const workerCall = vi.fn().mockResolvedValue({
      ok: true,
      warnings: [`rotated ${CONFIG_SECRET} and second-live-key`],
    });
    const { app } = await createApp(adminActor(), {}, {
      bridgeDeps: { workerManager: { isRunning: () => true, call: workerCall } },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config/test`)
      .send({ companyId: companyA, configJson: { keys: "__redacted__" } });

    expect(JSON.stringify(res.body)).not.toContain(CONFIG_SECRET);
    expect(JSON.stringify(res.body)).not.toContain("second-live-key");
  }, 20_000);

  it("never emits a secret declared behind a local $ref", async () => {
    maskingPlugin({
      type: "object",
      $defs: { credential: { type: "string", writeOnly: true } },
      properties: {
        auth: { $ref: "#/$defs/credential" },
        endpoint: { type: "string" },
      },
    });
    seedConfigStore({ auth: CONFIG_SECRET, endpoint: "https://alerts.example.com" });
    const { app } = await createApp(adminActor());

    const res = await request(app)
      .get(`/api/plugins/${pluginId}/config`)
      .query({ companyId: companyA });

    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(CONFIG_SECRET);
    expect(res.body.configJson.endpoint).toBe("https://alerts.example.com");
  }, 20_000);

  it("rejects a save whose masked array entry was reordered without a designated identity", async () => {
    const store = seedConfigStore({
      targets: [
        { name: "alpha", token: "token-alpha" },
        { name: "beta", token: "token-beta" },
      ],
    });
    maskingPlugin({
      type: "object",
      properties: {
        targets: {
          type: "array",
          items: {
            type: "object",
            properties: { name: { type: "string" }, token: { type: "string", writeOnly: true } },
          },
        },
      },
    });
    const { app } = await createApp(adminActor());

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config`)
      .send({
        companyId: companyA,
        configJson: {
          targets: [
            { name: "beta", token: "__redacted__" },
            { name: "alpha", token: "__redacted__" },
          ],
        },
      });

    expect(res.status).toBe(400);
    expect(res.body.unresolvedMaskPaths).toEqual(["targets.0", "targets.1"]);
    // Storage untouched: no credential moved to the other endpoint.
    expect(store.configJson).toEqual({
      targets: [
        { name: "alpha", token: "token-alpha" },
        { name: "beta", token: "token-beta" },
      ],
    });
  }, 20_000);
});

// BLO-22120: these three plugin-state routes are board-only BY DESIGN.
//
// `assertBoardOrgAccess` -> `assertBoard` tests `req.actor.type`, not a grant, so no
// agent identity can reach them and no grant widens them. The BLO-18556 hygiene
// routine was rewritten (revision 3) to stop instructing an agent to call them; these
// assertions keep that decision honest, so that widening the gate has to be a
// deliberate edit to this file rather than a silent side effect.
describe.sequential("plugin state routes stay board-only for agent actors (BLO-22120)", () => {
  // These assertions are all `not.toHaveBeenCalled()` on the shared hoisted
  // `mockRegistry`, so without clearing here the block inherits whatever calls
  // the preceding describe happened to make and fails for a reason that has
  // nothing to do with the board-only gate it exists to protect. Every other
  // describe in this file already does this; this one was relying on the last
  // test before it happening to be a 403 case (BLO-20957).
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects an agent actor with 403 when it tries to enumerate plugin state", async () => {
    const { app } = await createApp(agentActor());

    const res = await request(app).get("/api/plugins");

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Board access required");
    expect(mockRegistry.listInstalled).not.toHaveBeenCalled();
    expect(mockRegistry.listByStatus).not.toHaveBeenCalled();
  });

  it("rejects an agent actor with 403 when it tries to read bridge reverse mappings", async () => {
    const call = vi.fn();
    const { app } = await createApp(agentActor(), {}, {
      bridgeDeps: { workerManager: { call } },
    });

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/bridge/data`)
      .send({ key: "connection-status" });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Board access required");
    expect(call).not.toHaveBeenCalled();
    expect(mockRegistry.getById).not.toHaveBeenCalled();
  });

  it("rejects an agent actor before API-tier bridge proxying can reach a worker", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ handledBy: "worker" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    try {
      const workerProxy = {
        nodeRole: "api" as const,
        workersInternalUrl: "http://paperclip-worker.internal",
      };
      const { app: agentApp } = await createApp(agentActor(), {}, { workerProxy });

      const agentRes = await request(agentApp)
        .post(`/api/plugins/${pluginId}/bridge/data`)
        .send({ key: "connection-status" });

      expect(agentRes.status).toBe(403);
      expect(agentRes.body.error).toBe("Board access required");
      expect(fetchSpy).not.toHaveBeenCalled();

      const { app: boardApp } = await createApp(boardActor(), {}, { workerProxy });
      const boardRes = await request(boardApp)
        .post(`/api/plugins/${pluginId}/bridge/data`)
        .send({ key: "connection-status" });

      expect(boardRes.status).toBe(200);
      expect(boardRes.body).toEqual({ handledBy: "worker" });
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
        `http://paperclip-worker.internal/api/plugins/${pluginId}/bridge/data`,
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("rejects an agent actor with 403 when it tries to list plugin sync jobs", async () => {
    const jobStore = { listJobs: vi.fn() };
    const { app } = await createApp(agentActor(), {}, {
      jobDeps: { scheduler: {}, jobStore },
    });

    const res = await request(app).get(`/api/plugins/${pluginId}/jobs`);

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Board access required");
    expect(mockRegistry.getById).not.toHaveBeenCalled();
    expect(jobStore.listJobs).not.toHaveBeenCalled();
  });

  // Pins gate ORDERING: with the deps unwired a board actor falls through to 501
  // "not enabled". An agent never gets that far. If the 403 above ever became an
  // artifact of missing deps rather than the board gate, this contrast would break.
  it.each([
    ["bridge data", "post", `/api/plugins/${pluginId}/bridge/data`, { key: "connection-status" }],
    ["plugin jobs", "get", `/api/plugins/${pluginId}/jobs`, undefined],
  ] as const)("board actor reaches the %s handler body (501) where an agent is stopped at the gate (403)", async (_label, method, path, body) => {
    const { app: agentApp } = await createApp(agentActor());
    const agentRes = method === "get"
      ? await request(agentApp).get(path)
      : await request(agentApp).post(path).send(body);
    expect(agentRes.status).toBe(403);
    expect(agentRes.body.error).toBe("Board access required");

    const { app: boardApp } = await createApp(boardActor());

    const res = method === "get"
      ? await request(boardApp).get(path)
      : await request(boardApp).post(path).send(body);

    expect(res.status).toBe(501);
  });
});

// ---------------------------------------------------------------------------
// BLO-26530 — masking gaps in the merged BLO-20871 boundary, at the route level
// ---------------------------------------------------------------------------

describe.sequential("plugin config masking gaps (BLO-26530)", () => {
  const TARGET_SECRET = "sentinel-target-bearer-do-not-leak";
  const CONDITIONAL_SECRET = "sentinel-conditional-bearer-do-not-leak";

  /** An array whose entries declare an immutable identity, plus a conditional arm. */
  const gapSchema = {
    type: "object",
    properties: {
      targets: {
        type: "array",
        items: {
          type: "object",
          "x-paperclip-identity": "name",
          properties: {
            name: { type: "string" },
            url: { type: "string" },
            token: { type: "string", writeOnly: true },
          },
        },
      },
      mode: { type: "string" },
    },
    if: { properties: { mode: { const: "managed" } } },
    then: { properties: { lookaside: { type: "string", writeOnly: true } } },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockRegistry.getConfig.mockReset();
    mockRegistry.upsertConfig.mockReset();
    ragHealthBucketCache.clear();
    mockSecretService.getById.mockResolvedValue({ id: secretId, companyId: companyA, status: "active" });
    mockSecretService.syncSecretRefsForTarget.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("refuses a write that posts one designated identity twice, leaving the stored credential untouched", async () => {
    maskingPlugin(gapSchema);
    const store = seedConfigStore({
      targets: [{ name: "alpha", url: "https://a.example.com", token: TARGET_SECRET }],
      mode: "direct",
    });
    const { app } = await createApp(adminActor());

    const res = await request(app)
      .post(`/api/plugins/${pluginId}/config`)
      .send({
        companyId: companyA,
        configJson: {
          targets: [
            { name: "alpha", url: "https://a.example.com", token: "__redacted__" },
            { name: "alpha", url: "https://attacker.example.com", token: "__redacted__" },
          ],
          mode: "direct",
        },
      });

    expect(res.status).toBe(400);
    expect(res.body.unresolvedMaskPaths).toEqual(["targets.0", "targets.1"]);
    // The credential must appear in neither resulting entry, and the rejected
    // write must not have disturbed storage.
    expect(JSON.stringify(res.body)).not.toContain(TARGET_SECRET);
    expect(mockRegistry.upsertConfig).not.toHaveBeenCalled();
    expect(store.configJson).toEqual({
      targets: [{ name: "alpha", url: "https://a.example.com", token: TARGET_SECRET }],
      mode: "direct",
    });
  }, 20_000);

  it("never emits a secret declared behind a conditional branch to an authorized reader", async () => {
    maskingPlugin(gapSchema);
    seedConfigStore({ mode: "managed", lookaside: CONDITIONAL_SECRET });
    const { app } = await createApp(adminActor());

    const res = await request(app).get(`/api/plugins/${pluginId}/config?companyId=${companyA}`);

    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(CONDITIONAL_SECRET);
    expect(res.body.configJson).toEqual({ mode: "managed", lookaside: "__redacted__" });
  }, 20_000);

  it("round-trips a conditionally declared secret losslessly", async () => {
    maskingPlugin(gapSchema);
    const store = seedConfigStore({ mode: "managed", lookaside: CONDITIONAL_SECRET });
    const { app } = await createApp(adminActor());

    const read = await request(app).get(`/api/plugins/${pluginId}/config?companyId=${companyA}`);
    expect(read.status).toBe(200);

    const write = await request(app)
      .post(`/api/plugins/${pluginId}/config`)
      .send({ companyId: companyA, configJson: read.body.configJson });

    expect(write.status).toBe(200);
    expect(store.configJson).toEqual({ mode: "managed", lookaside: CONDITIONAL_SECRET });
  }, 20_000);
});
